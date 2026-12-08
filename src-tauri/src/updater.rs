//! In-app update engine, concurrent static feed checker, GitHub Releases fallback,
//! macOS DMG/codesign verification, detached install handoff, and What's New parser.

use crate::CommandError;
use futures_util::future::join_all;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, ACCEPT, RETRY_AFTER};
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fmt::{self, Write as FmtWrite};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{sleep, timeout, Duration, Instant};

const EMBEDDED_CHANGELOG: &str = include_str!("../../CHANGELOG.md");

const DEFAULT_FEED_URLS: [&str; 2] = [
    "https://elijah7x.github.io/beread/updates-v2.json",
    "https://raw.githubusercontent.com/elijah7x/beread/gh-pages/updates-v2.json",
];
const GITHUB_RELEASES_API_URL: &str =
    "https://api.github.com/repos/elijah7x/beread/releases?per_page=50";
const ALLOWED_GITHUB_REPO_PREFIX: &str = "https://github.com/elijah7x/beread/";
const ALLOWED_GITHUB_DOWNLOAD_PATH_PREFIX: &str = "/elijah7x/beread/releases/download/";
const EXPECTED_BUNDLE_ID: &str = "app.beread.desktop";
const APP_BUNDLE_NAME: &str = "BeRead.app";
const MIN_FEED_SCHEMA_VERSION: u32 = 1;
const MAX_FEED_SCHEMA_VERSION: u32 = 2;

const MAX_FEED_BYTES: usize = 1024 * 1024;
const MAX_GITHUB_API_BYTES: usize = 4 * 1024 * 1024;
const MAX_CHECKSUM_FILE_BYTES: usize = 64 * 1024;
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;

const FEED_SOURCE_TIMEOUT: Duration = Duration::from_secs(2);
const GITHUB_API_TIMEOUT: Duration = Duration::from_secs(10);
const DOWNLOAD_CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
const BACKGROUND_INITIAL_DELAY: Duration = Duration::from_secs(8);
const BACKGROUND_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const PROGRESS_EMIT_MIN_DELTA: f64 = 0.01;

const UPDATER_STATE_FILE: &str = "updater_state.json";
const UPDATES_DIR_NAME: &str = "Updates";
const LAST_INSTALL_ERROR_FILE: &str = "last_install_error.txt";
const UPDATER_EVENT_NAME: &str = "updater:state-changed";

const ENV_PREVIEW_UPDATE: &str = "BEREAD_PREVIEW_UPDATE";
const ENV_UPDATE_FEED_URL: &str = "BEREAD_UPDATE_FEED_URL";

static FEED_HTTP_CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
static DOWNLOAD_HTTP_CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();

fn shared_http_client() -> Result<&'static Client, String> {
    FEED_HTTP_CLIENT
        .get_or_init(|| {
            Client::builder()
                .user_agent(format!("BeRead/{}", env!("CARGO_PKG_VERSION")))
                .connect_timeout(GITHUB_API_TIMEOUT)
                .build()
                .map_err(|e| format!("初始化网络客户端失败: {e}"))
        })
        .as_ref()
        .map_err(|e| e.clone())
}

fn shared_download_http_client() -> Result<&'static Client, String> {
    DOWNLOAD_HTTP_CLIENT
        .get_or_init(|| {
            let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 10 {
                    return attempt.error("下载重定向次数过多");
                }
                let allowed_origin = custom_feed_url()
                    .as_deref()
                    .and_then(AllowedOrigin::from_https_url);
                if is_allowed_asset_redirect_url(attempt.url(), allowed_origin.as_ref()) {
                    attempt.follow()
                } else {
                    attempt.error("下载重定向目标不在允许的域名白名单内")
                }
            });

            Client::builder()
                .user_agent(format!("BeRead/{}", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(15))
                .redirect(redirect_policy)
                .build()
                .map_err(|e| format!("初始化下载客户端失败: {e}"))
        })
        .as_ref()
        .map_err(|e| e.clone())
}

// ---------------------------------------------------------------------------
// Update Channels, 4-Tier Total-Order Version Model & Per-Build Tag Parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateChannel {
    Beta,
    Preview,
    Stable,
}

impl UpdateChannel {
    pub fn rank(self) -> u8 {
        match self {
            Self::Beta => 0,
            Self::Preview => 1,
            Self::Stable => 2,
        }
    }

    /// Cumulative channel subscription set:
    /// - `Allowed(stable)  = {stable}`
    /// - `Allowed(preview) = {stable, preview}`
    /// - `Allowed(beta)    = {stable, preview, beta}`
    pub fn includes(self, candidate: UpdateChannel) -> bool {
        match self {
            Self::Stable => matches!(candidate, Self::Stable),
            Self::Preview => matches!(candidate, Self::Stable | Self::Preview),
            Self::Beta => matches!(candidate, Self::Stable | Self::Preview | Self::Beta),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Beta => "beta",
            Self::Preview => "preview",
            Self::Stable => "stable",
        }
    }
}

impl Ord for UpdateChannel {
    fn cmp(&self, other: &Self) -> Ordering {
        self.rank().cmp(&other.rank())
    }
}

impl PartialOrd for UpdateChannel {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrereleaseIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PrereleaseIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNumeric(_)) => Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PrereleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for PrereleaseIdent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Numeric(n) => write!(f, "{n}"),
            Self::AlphaNumeric(s) => f.write_str(s),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VersionChannel {
    /// Non-standard historical prerelease (accepted only by lenient local parser;
    /// always rejected for remote candidates).
    LegacyPrerelease(Vec<PrereleaseIdent>),
    /// Canonical `X.Y.Z-beta.N` (`N >= 1`).
    Beta(u64),
    /// Canonical `X.Y.Z-preview.N` (`N >= 1`).
    Preview(u64),
    /// Canonical `X.Y.Z`.
    Stable,
}

impl VersionChannel {
    fn sort_tier(&self) -> u8 {
        match self {
            Self::LegacyPrerelease(_) => 0,
            Self::Beta(_) => 1,
            Self::Preview(_) => 2,
            Self::Stable => 3,
        }
    }

    pub fn update_channel(&self) -> Option<UpdateChannel> {
        match self {
            Self::Beta(_) => Some(UpdateChannel::Beta),
            Self::Preview(_) => Some(UpdateChannel::Preview),
            Self::Stable => Some(UpdateChannel::Stable),
            Self::LegacyPrerelease(_) => None,
        }
    }

    #[allow(dead_code)]
    pub fn channel_rank(&self) -> Option<u8> {
        self.update_channel().map(UpdateChannel::rank)
    }

    #[allow(dead_code)]
    pub fn prerelease_num(&self) -> u64 {
        match self {
            Self::Beta(n) | Self::Preview(n) => *n,
            Self::Stable | Self::LegacyPrerelease(_) => 0,
        }
    }
}

impl Ord for VersionChannel {
    fn cmp(&self, other: &Self) -> Ordering {
        self.sort_tier()
            .cmp(&other.sort_tier())
            .then_with(|| match (self, other) {
                (Self::Beta(a), Self::Beta(b)) | (Self::Preview(a), Self::Preview(b)) => a.cmp(b),
                (Self::LegacyPrerelease(a), Self::LegacyPrerelease(b)) => {
                    for (ia, ib) in a.iter().zip(b.iter()) {
                        let ord = ia.cmp(ib);
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                    a.len().cmp(&b.len())
                }
                _ => Ordering::Equal,
            })
    }
}

impl PartialOrd for VersionChannel {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppVersion {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub extra4: u64,
    pub channel: VersionChannel,
    pub build: u64,
}

impl AppVersion {
    pub fn new_stable(major: u64, minor: u64, patch: u64) -> Self {
        Self {
            major,
            minor,
            patch,
            extra4: 0,
            channel: VersionChannel::Stable,
            build: 0,
        }
    }

    pub fn with_build(mut self, build: u64) -> Self {
        self.build = build;
        self
    }

    /// Formats the canonical staging directory & `staged_version` identifier, preserving
    /// positive build numbers (`<version>-b<build>`) so same-marketing-version higher builds
    /// (e.g. `0.2.0` build `104` -> `0.2.0-b105`) remain distinguishable across quit/restart.
    pub fn staged_id(&self) -> String {
        if self.build > 0 {
            format!("{self}-b{}", self.build)
        } else {
            self.to_string()
        }
    }

    /// Strict validation for remote release candidates.
    /// Accepts ONLY `X.Y.Z`, `X.Y.Z-preview.N`, and `X.Y.Z-beta.N` with `N >= 1`
    /// and no leading zeros, no `v` prefix, no `+metadata`, and no non-standard suffixes.
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        if raw.is_empty() || raw != raw.trim() {
            return Err(format!("严格版本号格式无效: {raw}"));
        }
        if raw.contains('+') {
            return Err(format!("发布版本号不允许包含构建元数据: {raw}"));
        }

        let (core, pre_part) = match raw.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (raw, None),
        };

        let mut core_parts = core.split('.');
        let major_str = core_parts
            .next()
            .ok_or_else(|| format!("无效版本号: {raw}"))?;
        let minor_str = core_parts
            .next()
            .ok_or_else(|| format!("无效版本号: {raw}"))?;
        let patch_str = core_parts
            .next()
            .ok_or_else(|| format!("无效版本号: {raw}"))?;
        if core_parts.next().is_some() {
            return Err(format!("严格版本号仅允许 3 段数字: {raw}"));
        }

        let major = parse_semver_num(major_str, raw)?;
        let minor = parse_semver_num(minor_str, raw)?;
        let patch = parse_semver_num(patch_str, raw)?;

        let channel = match pre_part {
            None => VersionChannel::Stable,
            Some(pre) => parse_canonical_prerelease(pre, raw)?,
        };

        Ok(Self {
            major,
            minor,
            patch,
            extra4: 0,
            channel,
            build: 0,
        })
    }

    /// Lenient parser for local/historical data (`updater_state.json`, `CHANGELOG.md`, `Info.plist`).
    /// Accepts optional leading `v`/`V`, ignores `+buildmeta`, accepts 2-segment (`X.Y`),
    /// 3-segment (`X.Y.Z`), and 4-segment (`X.Y.Z.W`), and preserves legacy prerelease tags.
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        let without_v = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        if without_v.is_empty() {
            return Err("版本号为空".to_string());
        }

        // Ignore optional SemVer build metadata (+...)
        let without_build = without_v.split('+').next().unwrap_or(without_v);
        let (core, pre_part) = match without_build.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (without_build, None),
        };

        let core_segments: Vec<&str> = core.split('.').collect();
        let (major, minor, patch, extra4) = match core_segments.as_slice() {
            [maj, min] => (
                parse_semver_num(maj, raw)?,
                parse_semver_num(min, raw)?,
                0,
                0,
            ),
            [maj, min, pat] => (
                parse_semver_num(maj, raw)?,
                parse_semver_num(min, raw)?,
                parse_semver_num(pat, raw)?,
                0,
            ),
            [maj, min, pat, ex4] => (
                parse_semver_num(maj, raw)?,
                parse_semver_num(min, raw)?,
                parse_semver_num(pat, raw)?,
                parse_semver_num(ex4, raw)?,
            ),
            _ => return Err(format!("无效版本号: {raw}")),
        };

        let channel = match pre_part {
            None => VersionChannel::Stable,
            Some(pre) => {
                if let Ok(canonical) = parse_canonical_prerelease(pre, raw) {
                    canonical
                } else {
                    if pre.is_empty() {
                        return Err(format!("无效预发布版本标识: {raw}"));
                    }
                    let segments: Vec<&str> = pre.split('.').collect();
                    // Explicitly reject malformed canonical channels such as `-beta.0`, `-beta.02`,
                    // `-preview.0`, `-preview.01` instead of falling back to LegacyPrerelease.
                    if segments.len() == 2
                        && matches!(segments[0], "beta" | "preview")
                        && !segments[1].is_empty()
                        && segments[1].bytes().all(|b| b.is_ascii_digit())
                    {
                        parse_positive_num(segments[1], raw)?;
                    }
                    let mut idents = Vec::new();
                    for seg in segments {
                        if seg.is_empty()
                            || !seg
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                        {
                            return Err(format!("无效预发布版本标识: {raw}"));
                        }
                        if seg.bytes().all(|b| b.is_ascii_digit()) {
                            let num = parse_semver_num(seg, raw)?;
                            idents.push(PrereleaseIdent::Numeric(num));
                        } else {
                            idents.push(PrereleaseIdent::AlphaNumeric(seg.to_string()));
                        }
                    }
                    VersionChannel::LegacyPrerelease(idents)
                }
            }
        };

        Ok(Self {
            major,
            minor,
            patch,
            extra4,
            channel,
            build: 0,
        })
    }

    pub fn is_prerelease(&self) -> bool {
        !matches!(self.channel, VersionChannel::Stable)
    }

    pub fn update_channel(&self) -> Option<UpdateChannel> {
        self.channel.update_channel()
    }

    #[allow(dead_code)]
    pub fn channel_rank(&self) -> Option<u8> {
        self.channel.channel_rank()
    }

    #[allow(dead_code)]
    pub fn prerelease_num(&self) -> u64 {
        self.channel.prerelease_num()
    }

    pub fn same_marketing_version(&self, other: &Self) -> bool {
        self.major == other.major
            && self.minor == other.minor
            && self.patch == other.patch
            && self.extra4 == other.extra4
            && self.channel == other.channel
    }
}

fn parse_semver_num(segment: &str, raw: &str) -> Result<u64, String> {
    if segment.is_empty() || !segment.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("无效版本号: {raw}"));
    }
    if segment.len() > 1 && segment.starts_with('0') {
        return Err(format!("版本号不允许前导零: {raw}"));
    }
    segment
        .parse::<u64>()
        .map_err(|_| format!("无效版本号数值: {raw}"))
}

fn parse_positive_num(segment: &str, raw: &str) -> Result<u64, String> {
    let n = parse_semver_num(segment, raw)?;
    if n == 0 {
        return Err(format!("序号/构建号必须大于等于 1: {raw}"));
    }
    Ok(n)
}

fn parse_canonical_prerelease(pre: &str, raw: &str) -> Result<VersionChannel, String> {
    let mut parts = pre.split('.');
    let label = parts
        .next()
        .ok_or_else(|| format!("无效预发布版本标识: {raw}"))?;
    let num_str = parts
        .next()
        .ok_or_else(|| format!("预发布版本缺少序号: {raw}"))?;
    if parts.next().is_some() {
        return Err(format!("规范预发布版本仅允许单个序号段: {raw}"));
    }
    let num = parse_positive_num(num_str, raw)?;
    match label {
        "beta" => Ok(VersionChannel::Beta(num)),
        "preview" => Ok(VersionChannel::Preview(num)),
        _ => Err(format!("不支持的预发布渠道标识 '{label}': {raw}")),
    }
}

/// Parses a canonical per-build Git tag `v<version>-b<build>` or legacy `v<version>` (build = 0).
/// Strictly validates `<version>` (`X.Y.Z`, `X.Y.Z-preview.N`, or `X.Y.Z-beta.N`) and
/// rejects non-standard tags (`-alpha`, `-rc`, leading zeros, `build == 0`, etc.).
pub fn parse_release_tag(tag: &str) -> Result<AppVersion, String> {
    let rest = tag
        .strip_prefix('v')
        .ok_or_else(|| format!("发布标签必须以小写 v 开头: {tag}"))?;
    if let Some((ver_part, build_part)) = rest.rsplit_once("-b") {
        if !build_part.is_empty() && build_part.bytes().all(|b| b.is_ascii_digit()) {
            let build = parse_positive_num(build_part, tag)?;
            let ver = AppVersion::parse_strict(ver_part)?;
            return Ok(ver.with_build(build));
        }
    }
    let ver = AppVersion::parse_strict(rest)?;
    Ok(ver.with_build(0))
}

fn parse_staged_identifier(raw: &str) -> Result<AppVersion, String> {
    let trimmed = raw.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    parse_release_tag(&format!("v{without_v}")).or_else(|_| AppVersion::parse(trimmed))
}

fn is_version_eligible_for_channel(
    candidate: &AppVersion,
    current_ver: &AppVersion,
    channel: UpdateChannel,
) -> bool {
    *candidate > *current_ver
        && candidate
            .update_channel()
            .map(|ch| channel.includes(ch))
            .unwrap_or(false)
}

fn is_staged_identifier_eligible(
    staged_ver_str: &str,
    current_ver: &AppVersion,
    channel: UpdateChannel,
) -> bool {
    parse_staged_identifier(staged_ver_str)
        .map(|ver| is_version_eligible_for_channel(&ver, current_ver, channel))
        .unwrap_or(false)
}

/// Enforces bidirectional symmetry between a GitHub Release's `prerelease` flag and
/// the parsed canonical version channel (`false <=> stable`, `true <=> preview | beta`).
fn validate_release_symmetry(
    prerelease_flag: bool,
    parsed: &AppVersion,
) -> Result<UpdateChannel, String> {
    let channel = parsed
        .update_channel()
        .ok_or_else(|| format!("非规范发布版本渠道: {parsed}"))?;
    let expected_prerelease = !matches!(channel, UpdateChannel::Stable);
    if prerelease_flag != expected_prerelease {
        return Err(format!(
            "发布对称性校验失败: prerelease={} 与版本渠道 {} 不一致 ({})",
            prerelease_flag,
            channel.as_str(),
            parsed
        ));
    }
    Ok(channel)
}

fn current_app_build() -> u64 {
    option_env!("BEREAD_BUILD_NUMBER")
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

impl Ord for AppVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(|| self.extra4.cmp(&other.extra4))
            .then_with(|| self.channel.cmp(&other.channel))
            .then_with(|| self.build.cmp(&other.build))
    }
}

impl PartialOrd for AppVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for AppVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.extra4 > 0 {
            write!(f, "{}.{}.{}.{}", self.major, self.minor, self.patch, self.extra4)?;
        } else {
            write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        }
        match &self.channel {
            VersionChannel::Stable => {}
            VersionChannel::Preview(n) => write!(f, "-preview.{n}")?,
            VersionChannel::Beta(n) => write!(f, "-beta.{n}")?,
            VersionChannel::LegacyPrerelease(idents) => {
                if !idents.is_empty() {
                    f.write_char('-')?;
                    for (idx, ident) in idents.iter().enumerate() {
                        if idx > 0 {
                            f.write_char('.')?;
                        }
                        write!(f, "{ident}")?;
                    }
                }
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Public IPC DTOs (camelCase)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AppEdition {
    Dev,
    Preview,
    Release,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateCheckStatus {
    NeverChecked,
    Checking,
    UpToDate,
    UpdateAvailable,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateInstallPhase {
    Idle,
    Preparing,
    Downloading,
    Verifying,
    Staging,
    Ready,
    Handoff,
    Celebrating,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUpdateInfo {
    pub version: String,
    #[serde(default)]
    pub build: u64,
    pub tag_name: String,
    pub name: String,
    pub body: String,
    pub published_at: Option<String>,
    pub release_url: String,
    pub asset_name: String,
    pub download_url: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub download_urls: Vec<String>,
    pub asset_size: u64,
    pub sha256: Option<String>,
    pub prerelease: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallProgressInfo {
    pub phase: UpdateInstallPhase,
    pub target_version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub fraction: f64,
    pub message: Option<String>,
}

impl UpdateInstallProgressInfo {
    fn idle() -> Self {
        Self {
            phase: UpdateInstallPhase::Idle,
            target_version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            fraction: 0.0,
            message: None,
        }
    }

    fn ready(version: String) -> Self {
        Self {
            phase: UpdateInstallPhase::Ready,
            target_version: Some(version),
            downloaded_bytes: 0,
            total_bytes: None,
            fraction: 1.0,
            message: Some("更新包已就绪，重启后立即安装".to_string()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhatsNewEntry {
    pub version: String,
    pub date: Option<String>,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhatsNewInfo {
    pub from_version: Option<String>,
    pub to_version: String,
    pub entries: Vec<WhatsNewEntry>,
    pub dismissed: bool,
}

fn serialize_arc<S, T>(val: &Arc<T>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
    T: Serialize,
{
    val.as_ref().serialize(serializer)
}

fn deserialize_arc<'de, D, T>(deserializer: D) -> Result<Arc<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Arc::new)
}

fn serialize_opt_arc<S, T>(val: &Option<Arc<T>>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
    T: Serialize,
{
    match val {
        Some(v) => serializer.serialize_some(v.as_ref()),
        None => serializer.serialize_none(),
    }
}

fn deserialize_opt_arc<'de, D, T>(deserializer: D) -> Result<Option<Arc<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(|opt| opt.map(Arc::new))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateSnapshot {
    pub current_version: String,
    pub current_build: u64,
    pub edition: AppEdition,
    pub running_channel: UpdateChannel,
    pub update_channel: UpdateChannel,
    pub allows_app_updates: bool,
    pub auto_update_enabled: bool,
    pub check_status: UpdateCheckStatus,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub available_update: Option<AvailableUpdateInfo>,
    pub staged_version: Option<String>,
    pub install_progress: UpdateInstallProgressInfo,
    #[serde(
        serialize_with = "serialize_opt_arc",
        deserialize_with = "deserialize_opt_arc"
    )]
    pub whats_new: Option<Arc<WhatsNewInfo>>,
    #[serde(serialize_with = "serialize_arc", deserialize_with = "deserialize_arc")]
    pub changelog_entries: Arc<Vec<WhatsNewEntry>>,
    pub open_version_page_on_launch: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsageInfo {
    pub dir_path: String,
    pub total_bytes: u64,
    pub cleanable_bytes: u64,
    pub file_count: u64,
    pub cleanable_count: u64,
}

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUpdaterState {
    #[serde(default = "default_true")]
    auto_update_enabled: bool,
    #[serde(default)]
    update_channel: Option<UpdateChannel>,
    #[serde(default)]
    last_checked_at: Option<String>,
    #[serde(default)]
    cached_update: Option<AvailableUpdateInfo>,
    #[serde(default)]
    last_installed_version: Option<String>,
    #[serde(default)]
    previous_version: Option<String>,
    #[serde(default)]
    seen_whats_new_version: Option<String>,
    #[serde(default)]
    pending_relaunch_version: Option<String>,
}

impl Default for PersistedUpdaterState {
    fn default() -> Self {
        Self {
            auto_update_enabled: true,
            update_channel: None,
            last_checked_at: None,
            cached_update: None,
            last_installed_version: None,
            previous_version: None,
            seen_whats_new_version: None,
            pending_relaunch_version: None,
        }
    }
}

struct UpdaterInner {
    current_version: String,
    current_build: u64,
    edition: AppEdition,
    allows_app_updates: bool,
    integrity_blocked: bool,
    check_status: UpdateCheckStatus,
    last_error: Option<String>,
    preview_update_override: Option<AvailableUpdateInfo>,
    staged_version: Option<String>,
    install_progress: Option<UpdateInstallProgressInfo>,
    changelog_entries: Arc<Vec<WhatsNewEntry>>,
    cached_whats_new: Option<Arc<WhatsNewInfo>>,
    open_version_page_on_launch: bool,
    persisted: PersistedUpdaterState,
    state_path: PathBuf,
    updates_dir: PathBuf,
}

#[derive(Clone)]
pub struct UpdaterState {
    inner: Arc<Mutex<UpdaterInner>>,
    check_lock: Arc<AsyncMutex<()>>,
    stage_lock: Arc<AsyncMutex<()>>,
    handoff_launched: Arc<AtomicBool>,
    foreground_progress_active: Arc<AtomicBool>,
    has_unsaved_edits: Arc<AtomicBool>,
    has_active_agent_turn: Arc<AtomicBool>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self::new()
    }
}

impl UpdaterState {
    pub fn new() -> Self {
        let current_version_str = env!("CARGO_PKG_VERSION").to_string();
        let current_build = current_app_build();
        let current_ver = AppVersion::parse(&current_version_str)
            .unwrap_or_else(|_| AppVersion::new_stable(0, 1, 0))
            .with_build(current_build);

        let edition = detect_edition(&current_ver);
        let default_channel = current_ver
            .update_channel()
            .unwrap_or(UpdateChannel::Stable);
        let preview_env = read_env_non_empty(ENV_PREVIEW_UPDATE);
        let allows_app_updates = edition != AppEdition::Dev || preview_env.is_some();

        let support_dir = crate::logging::app_support_dir();
        let state_path = support_dir.join(UPDATER_STATE_FILE);
        let updates_dir = support_dir.join(UPDATES_DIR_NAME);

        let mut persisted = load_persisted_state(&state_path);
        let mut dirty = false;

        if persisted.update_channel.is_none() {
            persisted.update_channel = Some(default_channel);
            dirty = true;
        }
        let effective_channel = persisted.update_channel.unwrap_or(default_channel);

        // Track version progression across launches
        match persisted.last_installed_version.clone() {
            None => {
                // First installation: do not mark What's New as unread
                persisted.last_installed_version = Some(current_version_str.clone());
                persisted.seen_whats_new_version = Some(current_version_str.clone());
                dirty = true;
            }
            Some(prev) if prev != current_version_str => {
                let upgraded = AppVersion::parse(&prev)
                    .map(|prev_ver| current_ver > prev_ver)
                    .unwrap_or(false);
                if upgraded {
                    persisted.previous_version = Some(prev);
                    persisted.last_installed_version = Some(current_version_str.clone());
                } else {
                    persisted.last_installed_version = Some(current_version_str.clone());
                    persisted.seen_whats_new_version = Some(current_version_str.clone());
                }
                dirty = true;
            }
            Some(_) => {}
        }

        // Prune stale or channel-incompatible cached_update <= current_version
        if let Some(ref cached) = persisted.cached_update {
            let still_eligible = parse_cached_update_version(cached)
                .map(|v| {
                    v > current_ver
                        && v.update_channel()
                            .map(|ch| effective_channel.includes(ch))
                            .unwrap_or(false)
                })
                .unwrap_or(false);
            if !still_eligible {
                persisted.cached_update = None;
                dirty = true;
            }
        }

        // Check if we just relaunched from an in-app update (success or handoff failure)
        let mut install_progress = None;
        let mut open_version_page_on_launch = false;
        let mut startup_last_error: Option<String> = consume_last_install_error(&updates_dir);
        if let Some(pending) = persisted.pending_relaunch_version.clone() {
            let matches_current = parse_staged_identifier(&pending)
                .map(|v| {
                    v.same_marketing_version(&current_ver)
                        && (v.build == 0 || current_ver.build == 0 || v.build == current_ver.build)
                })
                .unwrap_or(pending == current_version_str);
            persisted.pending_relaunch_version = None;
            dirty = true;
            if matches_current {
                startup_last_error = None;
                install_progress = Some(UpdateInstallProgressInfo {
                    phase: UpdateInstallPhase::Celebrating,
                    target_version: Some(current_version_str.clone()),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    fraction: 1.0,
                    message: Some(format!("已成功更新至 v{current_version_str}")),
                });
                open_version_page_on_launch = true;
            } else {
                let err_msg = startup_last_error
                    .clone()
                    .unwrap_or_else(|| "上次更新未能完成，请稍后重试".to_string());
                startup_last_error = Some(err_msg.clone());
                install_progress = Some(UpdateInstallProgressInfo {
                    phase: UpdateInstallPhase::Failed,
                    target_version: Some(pending),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    fraction: 0.0,
                    message: Some(err_msg),
                });
                open_version_page_on_launch = true;
            }
        } else if let Some(ref err_msg) = startup_last_error {
            install_progress = Some(UpdateInstallProgressInfo {
                phase: UpdateInstallPhase::Failed,
                target_version: None,
                downloaded_bytes: 0,
                total_bytes: None,
                fraction: 0.0,
                message: Some(err_msg.clone()),
            });
            open_version_page_on_launch = true;
        }

        if dirty {
            if let Err(err) = save_persisted_state(&state_path, &persisted) {
                log::warn!("updater: failed to persist initial state: {err}");
            }
        }

        let changelog_entries = Arc::new(parse_changelog(EMBEDDED_CHANGELOG));
        let cached_whats_new = build_whats_new(
            &changelog_entries,
            persisted.previous_version.as_deref(),
            &current_version_str,
            persisted.seen_whats_new_version.as_deref(),
        )
        .map(Arc::new);
        // Defer staged-version directory walk to start_background_loop() right after window.show()
        // so UpdaterState::new() stays lightweight during cold start.
        let staged_version = None;

        // Optional dev-mode preview update injection when BEREAD_PREVIEW_UPDATE=<semver>
        // is set without a custom feed URL
        let preview_update_override = if edition == AppEdition::Dev
            && read_env_non_empty(ENV_UPDATE_FEED_URL).is_none()
        {
            preview_env
                .as_deref()
                .and_then(|v| build_preview_override(v, &current_ver))
        } else {
            None
        };

        let check_status = if preview_update_override.is_some() || persisted.cached_update.is_some()
        {
            UpdateCheckStatus::UpdateAvailable
        } else if persisted.last_checked_at.is_some() {
            UpdateCheckStatus::UpToDate
        } else {
            UpdateCheckStatus::NeverChecked
        };

        let inner = UpdaterInner {
            current_version: current_version_str,
            current_build,
            edition,
            allows_app_updates,
            integrity_blocked: false,
            check_status,
            last_error: startup_last_error,
            preview_update_override,
            staged_version,
            install_progress,
            changelog_entries,
            cached_whats_new,
            open_version_page_on_launch,
            persisted,
            state_path,
            updates_dir,
        };

        Self {
            inner: Arc::new(Mutex::new(inner)),
            check_lock: Arc::new(AsyncMutex::new(())),
            stage_lock: Arc::new(AsyncMutex::new(())),
            handoff_launched: Arc::new(AtomicBool::new(false)),
            foreground_progress_active: Arc::new(AtomicBool::new(false)),
            has_unsaved_edits: Arc::new(AtomicBool::new(false)),
            has_active_agent_turn: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn snapshot(&self) -> AppUpdateSnapshot {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.to_snapshot()
    }
}

impl UpdaterInner {
    fn current_app_version(&self) -> AppVersion {
        AppVersion::parse(&self.current_version)
            .unwrap_or_else(|_| AppVersion::new_stable(0, 1, 0))
            .with_build(self.current_build)
    }

    fn running_channel(&self) -> UpdateChannel {
        self.current_app_version()
            .update_channel()
            .unwrap_or(UpdateChannel::Stable)
    }

    fn effective_update_channel(&self) -> UpdateChannel {
        self.persisted
            .update_channel
            .unwrap_or_else(|| self.running_channel())
    }

    fn apply_update_channel(&mut self, channel: UpdateChannel) -> AppUpdateSnapshot {
        self.persisted.update_channel = Some(channel);
        let current_ver = self.current_app_version();

        let is_info_eligible = |info: &AvailableUpdateInfo| -> bool {
            parse_cached_update_version(info)
                .map(|v| {
                    v > current_ver
                        && v.update_channel()
                            .map(|ch| channel.includes(ch))
                            .unwrap_or(false)
                })
                .unwrap_or(false)
        };

        let mut cleared_candidate = false;
        if let Some(ref cached) = self.persisted.cached_update {
            if !is_info_eligible(cached) {
                self.persisted.cached_update = None;
                cleared_candidate = true;
            }
        }
        if let Some(ref preview_override) = self.preview_update_override {
            if !is_info_eligible(preview_override) {
                self.preview_update_override = None;
                cleared_candidate = true;
            }
        }

        if let Some(ref pending) = self.persisted.pending_relaunch_version {
            if !is_staged_identifier_eligible(pending, &current_ver, channel) {
                self.persisted.pending_relaunch_version = None;
            }
        }

        let purged_staged =
            purge_incompatible_staged_artifacts(&self.updates_dir, &current_ver, channel);
        let next_staged =
            detect_staged_version_for_channel(&self.updates_dir, &current_ver, channel);
        let staged_cleared = self.staged_version.is_some() && next_staged != self.staged_version;
        self.staged_version = next_staged;

        if purged_staged || staged_cleared || cleared_candidate {
            if self.staged_version.is_none() {
                if let Some(ref progress) = self.install_progress {
                    if matches!(
                        progress.phase,
                        UpdateInstallPhase::Ready | UpdateInstallPhase::Failed
                    ) {
                        self.install_progress = None;
                    }
                }
            }
        }

        if self.effective_available_update().is_none()
            && (cleared_candidate
                || purged_staged
                || staged_cleared
                || self.check_status == UpdateCheckStatus::UpdateAvailable)
        {
            self.check_status = UpdateCheckStatus::UpToDate;
            self.last_error = None;
        }

        self.persist();
        self.to_snapshot()
    }

    fn effective_available_update(&self) -> Option<AvailableUpdateInfo> {
        self.persisted
            .cached_update
            .clone()
            .or_else(|| self.preview_update_override.clone())
    }

    fn refresh_whats_new(&mut self) {
        self.cached_whats_new = build_whats_new(
            &self.changelog_entries,
            self.persisted.previous_version.as_deref(),
            &self.current_version,
            self.persisted.seen_whats_new_version.as_deref(),
        )
        .map(Arc::new);
    }

    fn to_snapshot(&self) -> AppUpdateSnapshot {
        let install_progress = match &self.install_progress {
            Some(progress) => progress.clone(),
            None => match &self.staged_version {
                Some(staged) => UpdateInstallProgressInfo::ready(staged.clone()),
                None => UpdateInstallProgressInfo::idle(),
            },
        };
        AppUpdateSnapshot {
            current_version: self.current_version.clone(),
            current_build: self.current_build,
            edition: self.edition,
            running_channel: self.running_channel(),
            update_channel: self.effective_update_channel(),
            allows_app_updates: self.allows_app_updates,
            auto_update_enabled: self.persisted.auto_update_enabled,
            check_status: self.check_status,
            last_checked_at: self.persisted.last_checked_at.clone(),
            last_error: self.last_error.clone(),
            available_update: self.effective_available_update(),
            staged_version: self.staged_version.clone(),
            install_progress,
            whats_new: self.cached_whats_new.clone(),
            changelog_entries: Arc::clone(&self.changelog_entries),
            open_version_page_on_launch: self.open_version_page_on_launch,
        }
    }

    fn persist(&self) {
        if let Err(err) = save_persisted_state(&self.state_path, &self.persisted) {
            log::warn!("updater: failed to save updater_state.json: {err}");
        }
    }
}

fn detect_edition(current: &AppVersion) -> AppEdition {
    if cfg!(debug_assertions) {
        AppEdition::Dev
    } else if current.is_prerelease() {
        AppEdition::Preview
    } else {
        AppEdition::Release
    }
}

fn read_env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn parse_cached_update_version(cached: &AvailableUpdateInfo) -> Option<AppVersion> {
    let mut parsed = AppVersion::parse(&cached.version).ok()?;
    if cached.build > 0 {
        parsed.build = cached.build;
    } else if let Ok(tag_ver) = parse_release_tag(&cached.tag_name) {
        if tag_ver.same_marketing_version(&parsed) && tag_ver.build > 0 {
            parsed.build = tag_ver.build;
        }
    }
    Some(parsed)
}

fn build_preview_override(raw_version: &str, current: &AppVersion) -> Option<AvailableUpdateInfo> {
    let parsed = AppVersion::parse(raw_version).ok()?;
    if parsed <= *current {
        return None;
    }
    let version = parsed.to_string();
    let tag_name = format!("v{version}");
    let asset_name = format!("BeRead_{version}_aarch64.dmg");
    let download_url = format!(
        "https://github.com/elijah7x/beread/releases/download/{tag_name}/{asset_name}"
    );
    Some(AvailableUpdateInfo {
        version: version.clone(),
        build: parsed.build,
        tag_name: tag_name.clone(),
        name: format!("BeRead {version}"),
        body: format!(
            "### 联调预览版本\n- 通过环境变量 `{ENV_PREVIEW_UPDATE}={version}` 注入的测试更新。"
        ),
        published_at: Some(utc_now_iso8601()),
        release_url: format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/tag/{tag_name}"),
        asset_name,
        download_url: download_url.clone(),
        download_urls: vec![download_url],
        asset_size: 0,
        sha256: None,
        prerelease: parsed.is_prerelease(),
        source: "preview-env".to_string(),
    })
}

fn load_persisted_state(path: &Path) -> PersistedUpdaterState {
    match fs::read_to_string(path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_else(|err| {
            log::warn!("updater: failed to parse updater_state.json, resetting defaults: {err}");
            PersistedUpdaterState::default()
        }),
        Err(_) => PersistedUpdaterState::default(),
    }
}

fn save_persisted_state(path: &Path, state: &PersistedUpdaterState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let payload = serde_json::to_vec_pretty(state).map_err(|e| format!("序列化更新状态失败: {e}"))?;
    let tmp_path = path.with_extension(format!("json.tmp-{}", uuid::Uuid::new_v4()));
    fs::write(&tmp_path, &payload).map_err(|e| format!("写入临时更新状态失败: {e}"))?;
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("保存更新状态失败: {err}"));
    }
    Ok(())
}

fn detect_staged_version_for_channel(
    updates_dir: &Path,
    current_ver: &AppVersion,
    channel: UpdateChannel,
) -> Option<String> {
    let entries = fs::read_dir(updates_dir).ok()?;
    let mut best: Option<(AppVersion, String)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let Ok(ver) = parse_staged_identifier(name) else {
            continue;
        };
        if !is_version_eligible_for_channel(&ver, current_ver, channel) {
            continue;
        }
        if !path.join(APP_BUNDLE_NAME).is_dir() {
            continue;
        }
        if best.as_ref().map(|(b, _)| ver > *b).unwrap_or(true) {
            best = Some((ver, name.to_string()));
        }
    }
    best.map(|(_, s)| s)
}

fn purge_incompatible_staged_artifacts(
    updates_dir: &Path,
    current_ver: &AppVersion,
    channel: UpdateChannel,
) -> bool {
    let Ok(entries) = fs::read_dir(updates_dir) else {
        return false;
    };
    let mut purged_any = false;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name == LAST_INSTALL_ERROR_FILE || name == "install.log" {
            continue;
        }
        if path.is_dir() {
            if name.starts_with(".stage-") {
                if fs::remove_dir_all(&path).is_ok() {
                    purged_any = true;
                }
                continue;
            }
            if name.starts_with('.') {
                continue;
            }
            let eligible = is_staged_identifier_eligible(name, current_ver, channel);
            if !eligible && fs::remove_dir_all(&path).is_ok() {
                purged_any = true;
            }
        }
    }
    purged_any
}

fn emit_snapshot(app: &AppHandle, snapshot: &AppUpdateSnapshot) {
    if let Err(err) = app.emit(UPDATER_EVENT_NAME, snapshot) {
        log::debug!("updater: failed to emit {UPDATER_EVENT_NAME}: {err}");
    }
}

// ---------------------------------------------------------------------------
// CHANGELOG parsing & What's New
// ---------------------------------------------------------------------------

pub fn parse_changelog(markdown: &str) -> Vec<WhatsNewEntry> {
    let mut entries = Vec::new();
    let mut current_version: Option<String> = None;
    let mut current_date: Option<String> = None;
    let mut current_lines: Vec<&str> = Vec::new();

    for line in markdown.lines() {
        if let Some(heading) = line.strip_prefix("## ") {
            if let Some(ver) = current_version.take() {
                entries.push(WhatsNewEntry {
                    version: ver,
                    date: current_date.take(),
                    body: trim_blank_edges(&current_lines),
                });
                current_lines.clear();
            }
            if let Some((ver, date)) = parse_changelog_heading(heading) {
                current_version = Some(ver);
                current_date = date;
            }
            continue;
        }
        if current_version.is_some() {
            current_lines.push(line);
        }
    }

    if let Some(ver) = current_version.take() {
        entries.push(WhatsNewEntry {
            version: ver,
            date: current_date.take(),
            body: trim_blank_edges(&current_lines),
        });
    }

    entries
}

fn parse_changelog_heading(heading: &str) -> Option<(String, Option<String>)> {
    let trimmed = heading.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Extract first whitespace-delimited token as version (handling optional [v0.1.0])
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let raw_ver_token = parts.next()?.trim();
    let rest = parts.next().unwrap_or("").trim();

    let clean_ver = raw_ver_token
        .trim_start_matches('[')
        .trim_end_matches(']');
    let parsed_ver = AppVersion::parse(clean_ver).ok()?;

    let date = if rest.is_empty() {
        None
    } else {
        let stripped = rest
            .trim_start_matches('-')
            .trim_start_matches('–')
            .trim_start_matches('—')
            .trim()
            .trim_start_matches('(')
            .trim_end_matches(')')
            .trim();
        if stripped.is_empty() {
            None
        } else {
            Some(stripped.to_string())
        }
    };

    Some((parsed_ver.to_string(), date))
}

fn trim_blank_edges(lines: &[&str]) -> String {
    let start = lines
        .iter()
        .position(|l| !l.trim().is_empty())
        .unwrap_or(lines.len());
    let end = lines
        .iter()
        .rposition(|l| !l.trim().is_empty())
        .map(|i| i + 1)
        .unwrap_or(start);
    if start >= end {
        String::new()
    } else {
        lines[start..end].join("\n")
    }
}

fn build_whats_new(
    changelog_entries: &[WhatsNewEntry],
    previous_version: Option<&str>,
    current_version: &str,
    seen_whats_new_version: Option<&str>,
) -> Option<WhatsNewInfo> {
    let from_str = previous_version?;
    let from_ver = AppVersion::parse(from_str).ok()?;
    let current_ver = AppVersion::parse(current_version).ok()?;
    if current_ver <= from_ver {
        return None;
    }

    let mut matched: Vec<WhatsNewEntry> = changelog_entries
        .iter()
        .filter(|entry| {
            AppVersion::parse(&entry.version)
                .map(|v| v > from_ver && v <= current_ver)
                .unwrap_or(false)
        })
        .cloned()
        .collect();

    if matched.is_empty() {
        if let Some(exact) = changelog_entries.iter().find(|entry| {
            AppVersion::parse(&entry.version)
                .map(|v| v == current_ver)
                .unwrap_or(false)
        }) {
            matched.push(exact.clone());
        }
    }

    if matched.is_empty() {
        return None;
    }

    let dismissed = seen_whats_new_version
        .and_then(|seen| AppVersion::parse(seen).ok())
        .map(|seen_ver| seen_ver >= current_ver)
        .unwrap_or(false);

    Some(WhatsNewInfo {
        from_version: Some(from_str.to_string()),
        to_version: current_version.to_string(),
        entries: matched,
        dismissed,
    })
}

// ---------------------------------------------------------------------------
// URL Allowlist & Origin Validation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct AllowedOrigin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

impl AllowedOrigin {
    fn from_https_url(raw: &str) -> Option<Self> {
        let parsed = Url::parse(raw.trim()).ok()?;
        if parsed.scheme() != "https" {
            return None;
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return None;
        }
        let host = parsed.host_str()?.to_ascii_lowercase();
        Some(Self {
            scheme: "https".to_string(),
            host,
            port: parsed.port_or_known_default(),
        })
    }

    fn matches(&self, url: &Url) -> bool {
        if url.scheme() != self.scheme {
            return false;
        }
        if !url.username().is_empty() || url.password().is_some() {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        host.eq_ignore_ascii_case(&self.host) && url.port_or_known_default() == self.port
    }
}

fn custom_feed_url() -> Option<String> {
    let raw = read_env_non_empty(ENV_UPDATE_FEED_URL)?;
    if AllowedOrigin::from_https_url(&raw).is_some() {
        Some(raw)
    } else {
        log::warn!("updater: ignoring non-HTTPS {ENV_UPDATE_FEED_URL}: {raw}");
        None
    }
}

pub fn is_allowed_feed_download_url(raw_url: &str, custom_feed: Option<&str>) -> bool {
    if raw_url.contains("..") {
        return false;
    }
    let Ok(url) = Url::parse(raw_url.trim()) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };

    // Official GitHub Releases download path
    if host.eq_ignore_ascii_case("github.com")
        && url.port().is_none()
        && url.path().starts_with(ALLOWED_GITHUB_DOWNLOAD_PATH_PREFIX)
        && !url.path().contains("..")
    {
        return true;
    }

    // Same-origin HTTPS as BEREAD_UPDATE_FEED_URL
    if let Some(cf) = custom_feed {
        if let Some(origin) = AllowedOrigin::from_https_url(cf) {
            if origin.matches(&url) {
                return true;
            }
        }
    }

    false
}

fn is_allowed_asset_redirect_url(url: &Url, custom_origin: Option<&AllowedOrigin>) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();

    if url.port().is_none() {
        if host_lower == "github.com"
            && url.path().starts_with(ALLOWED_GITHUB_DOWNLOAD_PATH_PREFIX)
            && !url.path().contains("..")
        {
            return true;
        }
        if host_lower == "objects.githubusercontent.com"
            || host_lower == "release-assets.githubusercontent.com"
        {
            return true;
        }
    }

    if let Some(origin) = custom_origin {
        if origin.matches(url) {
            return true;
        }
    }

    false
}

pub fn is_allowed_release_page_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if !trimmed.starts_with(ALLOWED_GITHUB_REPO_PREFIX) || trimmed.contains("..") {
        return false;
    }
    let Ok(url) = Url::parse(trimmed) else {
        return false;
    };
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .map(|h| h.eq_ignore_ascii_case("github.com"))
            .unwrap_or(false)
        && url.path().starts_with("/elijah7x/beread/")
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

// ---------------------------------------------------------------------------
// Static Feed Schema (v2 & v1) & Multi-Source Reconciliation
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct UpdateFeedDocument {
    #[serde(alias = "schemaVersion")]
    schema_version: u32,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    latest: Option<FeedReleaseItem>,
    #[serde(default)]
    releases: Vec<FeedReleaseItem>,
    // Optional flat-v1 top-level fields
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    build: Option<u64>,
    #[allow(dead_code)]
    #[serde(default, alias = "minimumSystemVersion")]
    minimum_system_version: Option<String>,
    #[serde(default, alias = "tagName")]
    tag_name: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default, alias = "body")]
    notes: Option<String>,
    #[serde(default, alias = "publishedAt")]
    published_at: Option<String>,
    #[serde(default, alias = "releaseUrl")]
    release_url: Option<String>,
    #[serde(default, alias = "assetName")]
    asset_name: Option<String>,
    #[serde(default, alias = "downloadUrl", alias = "url")]
    download_url: Option<String>,
    #[serde(default, alias = "assetSize", alias = "asset_size")]
    size: Option<u64>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    platform: Option<String>,
    #[serde(default)]
    arch: Option<String>,
    #[serde(default)]
    prerelease: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct FeedAssetItem {
    #[serde(default, alias = "assetName")]
    name: Option<String>,
    #[serde(
        default,
        alias = "browser_download_url",
        alias = "downloadUrl",
        alias = "url"
    )]
    download_url: Option<String>,
    #[serde(default, alias = "downloadUrls")]
    download_urls: Vec<String>,
    #[serde(alias = "asset_size", alias = "assetSize")]
    size: u64,
    sha256: String,
    #[serde(default)]
    platform: Option<String>,
    #[serde(default)]
    arch: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct FeedReleaseItem {
    version: String,
    #[serde(default)]
    build: Option<u64>,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default, alias = "tagName")]
    tag_name: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default, alias = "notes")]
    body: Option<String>,
    #[serde(default, alias = "publishedAt")]
    published_at: Option<String>,
    #[serde(default, alias = "releaseUrl")]
    release_url: Option<String>,
    #[serde(default)]
    assets: Vec<FeedAssetItem>,
    #[serde(default, alias = "assetName")]
    asset_name: Option<String>,
    #[serde(default, alias = "downloadUrl", alias = "url")]
    download_url: Option<String>,
    #[serde(default, alias = "assetSize", alias = "size")]
    asset_size: Option<u64>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    platform: Option<String>,
    #[serde(default)]
    arch: Option<String>,
    #[serde(default)]
    prerelease: bool,
}

fn infer_asset_platform(asset_name: &str) -> &'static str {
    let lower = asset_name.to_ascii_lowercase();
    if lower.ends_with(".dmg") || lower.ends_with(".app.tar.gz") || lower.ends_with(".pkg") {
        "macos"
    } else if lower.ends_with(".msi") || lower.ends_with(".exe") {
        "windows"
    } else if lower.ends_with(".appimage") || lower.ends_with(".deb") || lower.ends_with(".rpm") {
        "linux"
    } else {
        "macos"
    }
}

fn normalize_arch_token(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "aarch64" | "arm64" | "apple-silicon" => Some("aarch64"),
        "x86_64" | "x64" | "amd64" | "intel" => Some("x86_64"),
        "universal" | "all" | "all-arch" => Some("universal"),
        _ => None,
    }
}

fn infer_asset_arch(asset_name: &str) -> &'static str {
    let lower = asset_name.to_ascii_lowercase();
    if lower.contains("universal") || lower.contains("all-arch") {
        "universal"
    } else if lower.contains("aarch64") || lower.contains("arm64") || lower.contains("apple-silicon")
    {
        "aarch64"
    } else if lower.contains("x86_64")
        || lower.contains("x64")
        || lower.contains("amd64")
        || lower.contains("intel")
    {
        "x86_64"
    } else {
        "universal"
    }
}

fn select_feed_asset_for_target(
    item: &FeedReleaseItem,
    norm_ver: &str,
    target_os: &str,
    target_arch: &str,
    custom_feed: Option<&str>,
    source_label: &str,
) -> Option<(String, Vec<String>, u64, String)> {
    let target_platform = match target_os {
        "macos" => "macos",
        "windows" => "windows",
        "linux" => "linux",
        other => other,
    };

    let mut pool: Vec<FeedAssetItem> = item.assets.clone();
    if pool.is_empty() {
        if let (Some(dl), Some(size), Some(sha)) = (
            item.download_url.clone(),
            item.asset_size,
            item.sha256.clone(),
        ) {
            pool.push(FeedAssetItem {
                name: item.asset_name.clone(),
                download_url: Some(dl),
                download_urls: Vec::new(),
                size,
                sha256: sha,
                platform: item.platform.clone(),
                arch: item.arch.clone(),
            });
        }
    }

    let mut best: Option<(i32, (String, Vec<String>, u64, String))> = None;
    for asset in pool {
        if asset.size == 0 {
            continue;
        }
        let sha = asset.sha256.trim().to_ascii_lowercase();
        if !is_valid_sha256_hex(&sha) {
            continue;
        }

        let mut allowed_urls: Vec<String> = Vec::new();
        for raw_url in asset
            .download_url
            .iter()
            .chain(asset.download_urls.iter())
        {
            let trimmed = raw_url.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !is_allowed_feed_download_url(trimmed, custom_feed) {
                log::warn!(
                    "updater: rejected disallowed download URL from {}: {}",
                    source_label,
                    trimmed
                );
                continue;
            }
            if !allowed_urls.iter().any(|existing| existing == trimmed) {
                allowed_urls.push(trimmed.to_string());
            }
        }
        if allowed_urls.is_empty() {
            continue;
        }

        let primary_url = &allowed_urls[0];
        let asset_name = asset
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| infer_asset_name(primary_url, norm_ver));

        let platform = asset
            .platform
            .as_deref()
            .map(|p| p.trim().to_ascii_lowercase())
            .filter(|p| !p.is_empty())
            .unwrap_or_else(|| infer_asset_platform(&asset_name).to_string());
        if platform != target_platform {
            continue;
        }

        let arch = asset
            .arch
            .as_deref()
            .and_then(normalize_arch_token)
            .unwrap_or_else(|| infer_asset_arch(&asset_name));

        let arch_score = if arch == target_arch {
            30
        } else if arch == "universal" {
            20
        } else {
            // Wrong architecture: skip
            continue;
        };

        let lower_name = asset_name.to_ascii_lowercase();
        let format_score = if lower_name.ends_with(".dmg") {
            100
        } else if lower_name.ends_with(".app.tar.gz") {
            50
        } else {
            10
        };
        let score = format_score + arch_score;

        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((score, (asset_name, allowed_urls, asset.size, sha)));
        }
    }

    best.map(|(_, selected)| selected)
}

#[derive(Debug, Clone)]
struct FeedCandidate {
    source_priority: usize,
    source_label: String,
    is_static_feed: bool,
    channel: UpdateChannel,
    parsed_version: AppVersion,
    info: AvailableUpdateInfo,
}

#[derive(Debug, PartialEq, Eq)]
enum FeedReconcileError {
    IntegrityConflict(String),
}

fn extract_build_from_download_url(raw_url: &str, expected_ver: &AppVersion) -> u64 {
    let Ok(url) = Url::parse(raw_url.trim()) else {
        return 0;
    };
    let Some(segments) = url.path_segments() else {
        return 0;
    };
    let segs: Vec<&str> = segments.collect();
    for window in segs.windows(3) {
        if window[0] == "releases" && window[1] == "download" {
            if let Ok(tag_ver) = parse_release_tag(window[2]) {
                if tag_ver.same_marketing_version(expected_ver) && tag_ver.build > 0 {
                    return tag_ver.build;
                }
            }
        }
    }
    0
}

fn parse_feed_document(
    bytes: &[u8],
    source_priority: usize,
    source_label: &str,
    custom_feed: Option<&str>,
) -> Result<Option<FeedCandidate>, String> {
    parse_feed_document_for_target(
        bytes,
        source_priority,
        source_label,
        custom_feed,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

fn parse_feed_document_for_target(
    bytes: &[u8],
    source_priority: usize,
    source_label: &str,
    custom_feed: Option<&str>,
    target_os: &str,
    target_arch: &str,
) -> Result<Option<FeedCandidate>, String> {
    let doc: UpdateFeedDocument =
        serde_json::from_slice(bytes).map_err(|e| format!("解析更新源 JSON 失败: {e}"))?;
    if doc.schema_version < MIN_FEED_SCHEMA_VERSION || doc.schema_version > MAX_FEED_SCHEMA_VERSION
    {
        return Err(format!(
            "不支持的更新源 schema_version: {}（仅支持 {}..={}）",
            doc.schema_version, MIN_FEED_SCHEMA_VERSION, MAX_FEED_SCHEMA_VERSION
        ));
    }

    if let Some(ref ch) = doc.channel {
        if !ch.trim().eq_ignore_ascii_case("stable") {
            log::warn!(
                "updater: rejecting non-stable static feed document from {} (channel={})",
                source_label,
                ch
            );
            return Ok(None);
        }
    }

    let mut items = doc.releases;
    if let Some(latest) = doc.latest {
        items.push(latest);
    }
    if items.is_empty() && doc.schema_version == 1 {
        if let Some(flat_version) = doc.version {
            items.push(FeedReleaseItem {
                version: flat_version,
                build: doc.build,
                channel: doc.channel.clone(),
                tag_name: doc.tag_name,
                name: doc.name,
                body: doc.notes,
                published_at: doc.published_at,
                release_url: doc.release_url,
                assets: Vec::new(),
                asset_name: doc.asset_name,
                download_url: doc.download_url,
                asset_size: doc.size,
                sha256: doc.sha256,
                platform: doc.platform,
                arch: doc.arch,
                prerelease: doc.prerelease,
            });
        }
    }

    let mut best: Option<FeedCandidate> = None;
    for item in items {
        let mut parsed_version = match AppVersion::parse_strict(item.version.trim()) {
            Ok(v) => v,
            Err(err) => {
                log::warn!(
                    "updater: discarding invalid version '{}' from {}: {err}",
                    item.version,
                    source_label
                );
                continue;
            }
        };

        // Static feeds strictly carry Stable releases only.
        let channel_field_non_stable = item
            .channel
            .as_deref()
            .map(|c| !c.trim().eq_ignore_ascii_case("stable"))
            .unwrap_or(false);
        if item.prerelease
            || parsed_version.update_channel() != Some(UpdateChannel::Stable)
            || channel_field_non_stable
        {
            log::warn!(
                "updater: rejecting non-stable static feed entry '{}' from {}",
                item.version,
                source_label
            );
            continue;
        }

        let explicit_tag = item
            .tag_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let tag_build = if let Some(tag) = explicit_tag {
            match parse_release_tag(tag) {
                Ok(tag_ver) if tag_ver.same_marketing_version(&parsed_version) => tag_ver.build,
                Ok(_) => {
                    log::warn!(
                        "updater: discarding static feed entry with mismatched tag '{}' for version '{}' from {}",
                        tag,
                        parsed_version,
                        source_label
                    );
                    continue;
                }
                Err(err) => {
                    log::warn!(
                        "updater: discarding static feed entry with invalid tag '{}' from {}: {err}",
                        tag,
                        source_label
                    );
                    continue;
                }
            }
        } else {
            0
        };

        let explicit_build = match item.build {
            Some(0) => {
                log::warn!(
                    "updater: discarding static feed entry '{}' with non-positive build=0 from {}",
                    parsed_version,
                    source_label
                );
                continue;
            }
            Some(b) => {
                if tag_build > 0 && b != tag_build {
                    log::warn!(
                        "updater: discarding static feed entry '{}' with conflicting build ({} vs tag {}) from {}",
                        parsed_version,
                        b,
                        tag_build,
                        source_label
                    );
                    continue;
                }
                Some(b)
            }
            None => None,
        };

        let norm_ver = parsed_version.to_string();
        let Some((asset_name, download_urls, asset_size, sha)) = select_feed_asset_for_target(
            &item,
            &norm_ver,
            target_os,
            target_arch,
            custom_feed,
            source_label,
        ) else {
            continue;
        };

        let resolved_build = if let Some(b) = explicit_build {
            b
        } else if tag_build > 0 {
            tag_build
        } else if doc.schema_version == 1 {
            extract_build_from_download_url(&download_urls[0], &parsed_version)
        } else {
            0
        };
        parsed_version.build = resolved_build;

        let tag_name = explicit_tag.map(str::to_string).unwrap_or_else(|| {
            if resolved_build > 0 {
                format!("v{norm_ver}-b{resolved_build}")
            } else {
                format!("v{norm_ver}")
            }
        });
        let release_url = item
            .release_url
            .filter(|u| is_allowed_release_page_url(u))
            .unwrap_or_else(|| format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/tag/{tag_name}"));
        let name = item
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("BeRead {norm_ver}"));
        let primary_download_url = download_urls[0].clone();

        let info = AvailableUpdateInfo {
            version: norm_ver,
            build: resolved_build,
            tag_name,
            name,
            body: item.body.unwrap_or_default(),
            published_at: item.published_at,
            release_url,
            asset_name,
            download_url: primary_download_url,
            download_urls,
            asset_size,
            sha256: Some(sha),
            prerelease: false,
            source: source_label.to_string(),
        };

        let replace = match best.as_ref() {
            None => true,
            Some(prev) => parsed_version > prev.parsed_version,
        };
        if replace {
            best = Some(FeedCandidate {
                source_priority,
                source_label: source_label.to_string(),
                is_static_feed: true,
                channel: UpdateChannel::Stable,
                parsed_version,
                info,
            });
        }
    }

    Ok(best)
}

fn infer_asset_name(download_url: &str, version: &str) -> String {
    Url::parse(download_url)
        .ok()
        .and_then(|u| {
            u.path_segments()
                .and_then(|mut s| s.next_back())
                .filter(|seg| !seg.is_empty())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| format!("BeRead_{version}.dmg"))
}

fn short_sha_prefix(sha: Option<&str>) -> &str {
    match sha {
        Some(s) if s.len() >= 8 => &s[..8],
        Some(s) if !s.is_empty() => s,
        _ => "<none>",
    }
}

fn candidates_metadata_conflict(a: &FeedCandidate, b: &FeedCandidate) -> bool {
    if a.info.asset_size != b.info.asset_size {
        return true;
    }
    match (a.info.sha256.as_deref(), b.info.sha256.as_deref()) {
        (Some(sa), Some(sb)) => !sa.eq_ignore_ascii_case(sb),
        (Some(_), None) | (None, Some(_)) => a.is_static_feed && b.is_static_feed,
        (None, None) => false,
    }
}

/// Reconcile candidates from multiple concurrent update sources (static mirrors + GitHub Releases).
///
/// Groups candidates by `(version, build)` and fails closed if two sources report the same
/// `(version, build)` with conflicting `sha256` or `asset_size`. When sources agree, merges and
/// deduplicates `download_urls` in priority order for multi-mirror download fallback.
fn reconcile_feed_candidates(
    candidates: Vec<FeedCandidate>,
) -> Result<Option<FeedCandidate>, FeedReconcileError> {
    if candidates.is_empty() {
        return Ok(None);
    }

    let mut groups: BTreeMap<AppVersion, Vec<FeedCandidate>> = BTreeMap::new();
    for cand in candidates {
        groups
            .entry(cand.parsed_version.clone())
            .or_default()
            .push(cand);
    }

    let Some((max_version, mut top)) = groups.pop_last() else {
        return Ok(None);
    };

    // If a fallback v1 static feed produced `build == 0` for the exact same marketing version as
    // the highest explicit `build > 0` candidate, verify consistency and merge or fail closed.
    if max_version.build > 0 {
        let legacy_key = max_version.clone().with_build(0);
        if let Some(legacy_group) = groups.remove(&legacy_key) {
            let reference = top[0].clone();
            for legacy in legacy_group {
                if !candidates_metadata_conflict(&reference, &legacy) {
                    top.push(legacy);
                } else if legacy.is_static_feed {
                    log::error!(
                        "updater: metadata conflict between {} (v{} b{}, sha={}..., size={}) and v1 static {} (sha={}..., size={})",
                        reference.source_label,
                        max_version,
                        max_version.build,
                        short_sha_prefix(reference.info.sha256.as_deref()),
                        reference.info.asset_size,
                        legacy.source_label,
                        short_sha_prefix(legacy.info.sha256.as_deref()),
                        legacy.info.asset_size,
                    );
                    return Err(FeedReconcileError::IntegrityConflict(format!(
                        "检测到版本 v{} (build {}) 在不同更新源中的校验值或文件大小不一致（{} vs {}），已拒绝此次更新以确保安全",
                        max_version, max_version.build, reference.source_label, legacy.source_label
                    )));
                }
            }
        }
    }

    top.sort_by_key(|c| c.source_priority);

    let canonical_idx = top
        .iter()
        .position(|c| c.info.sha256.is_some())
        .unwrap_or(0);
    let canonical = top[canonical_idx].clone();

    for other in &top {
        if candidates_metadata_conflict(&canonical, other) {
            log::error!(
                "updater: metadata conflict for v{} (build {}): {} (sha={}..., size={}) vs {} (sha={}..., size={})",
                max_version,
                max_version.build,
                canonical.source_label,
                short_sha_prefix(canonical.info.sha256.as_deref()),
                canonical.info.asset_size,
                other.source_label,
                short_sha_prefix(other.info.sha256.as_deref()),
                other.info.asset_size,
            );
            return Err(FeedReconcileError::IntegrityConflict(format!(
                "检测到版本 v{} (build {}) 在不同更新源中的校验值或文件大小不一致（{} vs {}），已拒绝此次更新以确保安全",
                max_version, max_version.build, canonical.source_label, other.source_label
            )));
        }
    }

    // Merge and deduplicate download URLs in priority order.
    let mut merged_urls: Vec<String> = Vec::new();
    for entry in &top {
        let urls = if !entry.info.download_urls.is_empty() {
            entry.info.download_urls.as_slice()
        } else {
            std::slice::from_ref(&entry.info.download_url)
        };
        for u in urls {
            let trimmed = u.trim();
            if !trimmed.is_empty() && !merged_urls.iter().any(|existing| existing == trimmed) {
                merged_urls.push(trimmed.to_string());
            }
        }
    }

    let mut winner = canonical;
    if !merged_urls.is_empty() {
        winner.info.download_url = merged_urls[0].clone();
        winner.info.download_urls = merged_urls;
    }

    Ok(Some(winner))
}

fn static_feed_probe_urls(url: &str) -> (String, Option<String>) {
    if let Some(prefix) = url.strip_suffix("/updates-v2.json") {
        (url.to_string(), Some(format!("{prefix}/updates.json")))
    } else if let Some(prefix) = url.strip_suffix("/updates.json") {
        (format!("{prefix}/updates-v2.json"), Some(url.to_string()))
    } else {
        (url.to_string(), None)
    }
}

async fn read_bounded_body(
    response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length() {
        if len > max_bytes as u64 {
            return Err(format!("响应体超过上限（{max_bytes} 字节）"));
        }
    }
    let mut buf = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| format!("读取响应流失败: {e}"))?;
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("响应体超过上限（{max_bytes} 字节）"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

enum StaticFeedOutcome {
    Candidates(Vec<FeedCandidate>),
    Empty,
    AllFailed(String),
}

async fn fetch_static_feeds(custom_feed: Option<&str>) -> StaticFeedOutcome {
    let mut sources: Vec<(usize, String, String)> = Vec::new();
    if let Some(cf) = custom_feed {
        sources.push((0, "custom-feed".to_string(), cf.to_string()));
    }
    for url in DEFAULT_FEED_URLS {
        if sources.iter().any(|(_, _, existing)| existing == url) {
            continue;
        }
        let idx = sources.len();
        sources.push((idx, "static-feed".to_string(), url.to_string()));
    }

    let client = match shared_http_client() {
        Ok(c) => c,
        Err(e) => return StaticFeedOutcome::AllFailed(e),
    };

    let custom_feed_owned = custom_feed.map(|s| s.to_string());
    let tasks = sources.into_iter().map(|(priority, label, url)| {
        let custom_ref = custom_feed_owned.clone();
        let (primary_url, fallback_url) = static_feed_probe_urls(&url);
        async move {
            let result = timeout(FEED_SOURCE_TIMEOUT, async {
                let mut active_url = primary_url.as_str();
                let mut resp = client
                    .get(active_url)
                    .header(ACCEPT, "application/json")
                    .send()
                    .await
                    .map_err(|e| format!("请求 {active_url} 失败: {e}"))?;

                if resp.status() == StatusCode::NOT_FOUND {
                    if let Some(ref fb_url) = fallback_url {
                        log::debug!(
                            "updater: static v2 feed {active_url} returned HTTP 404, falling back to {fb_url}"
                        );
                        active_url = fb_url.as_str();
                        resp = client
                            .get(active_url)
                            .header(ACCEPT, "application/json")
                            .send()
                            .await
                            .map_err(|e| format!("请求 {active_url} 失败: {e}"))?;
                    }
                }

                if !resp.status().is_success() {
                    return Err(format!("更新源 {active_url} 返回 HTTP {}", resp.status()));
                }
                let bytes = read_bounded_body(resp, MAX_FEED_BYTES).await?;
                parse_feed_document(&bytes, priority, &label, custom_ref.as_deref())
            })
            .await;

            match result {
                Ok(inner) => inner,
                Err(_) => Err(format!("请求更新源超时（2 秒）: {primary_url}")),
            }
        }
    });

    let results = join_all(tasks).await;
    let mut candidates = Vec::new();
    let mut errors = Vec::new();
    let mut any_ok = false;

    for res in results {
        match res {
            Ok(Some(cand)) => {
                any_ok = true;
                candidates.push(cand);
            }
            Ok(None) => {
                any_ok = true;
            }
            Err(err) => {
                log::debug!("updater: static feed source failed: {err}");
                errors.push(err);
            }
        }
    }

    if !any_ok {
        return StaticFeedOutcome::AllFailed(
            errors
                .into_iter()
                .next()
                .unwrap_or_else(|| "无法连接到更新服务器".to_string()),
        );
    }

    if candidates.is_empty() {
        StaticFeedOutcome::Empty
    } else {
        StaticFeedOutcome::Candidates(candidates)
    }
}

// ---------------------------------------------------------------------------
// GitHub Releases API Fallback
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    published_at: Option<String>,
    html_url: String,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

fn extract_body_meta_build(body: &str) -> Option<Result<u64, String>> {
    let marker = "<!-- beread-meta:";
    let start = body.find(marker)?;
    let after = &body[start + marker.len()..];
    let end = after.find("-->")?;
    let json_str = after[..end].trim();
    let val: serde_json::Value = match serde_json::from_str(json_str) {
        Ok(v) => v,
        Err(e) => return Some(Err(format!("beread-meta JSON 无效: {e}"))),
    };
    let build_val = val.get("build")?;
    match build_val.as_u64() {
        Some(b) if b >= 1 => Some(Ok(b)),
        _ => Some(Err("beread-meta build 必须为正整数".to_string())),
    }
}

fn select_github_release_candidate_for_arch<'a>(
    releases: &'a [GitHubRelease],
    user_channel: UpdateChannel,
    custom_feed: Option<&str>,
    target_arch: &str,
) -> Option<(AppVersion, UpdateChannel, &'a GitHubRelease, &'a GitHubAsset)> {
    let mut best_release: Option<(AppVersion, UpdateChannel, &'a GitHubRelease, &'a GitHubAsset)> =
        None;

    for rel in releases {
        if rel.draft {
            continue;
        }

        let mut parsed_ver = match parse_release_tag(&rel.tag_name) {
            Ok(v) => v,
            Err(err) => {
                log::debug!(
                    "updater: skipping non-canonical GitHub release tag '{}': {err}",
                    rel.tag_name
                );
                continue;
            }
        };

        if let Some(body) = rel.body.as_deref() {
            if let Some(meta_res) = extract_body_meta_build(body) {
                match meta_res {
                    Ok(meta_build) => {
                        if parsed_ver.build > 0 && parsed_ver.build != meta_build {
                            log::warn!(
                                "updater: discarding GitHub release '{}' with conflicting body build ({meta_build} vs tag {})",
                                rel.tag_name,
                                parsed_ver.build
                            );
                            continue;
                        }
                        if parsed_ver.build == 0 {
                            parsed_ver.build = meta_build;
                        }
                    }
                    Err(err) => {
                        log::warn!(
                            "updater: discarding GitHub release '{}' with malformed beread-meta: {err}",
                            rel.tag_name
                        );
                        continue;
                    }
                }
            }
        }

        let channel = match validate_release_symmetry(rel.prerelease, &parsed_ver) {
            Ok(ch) => ch,
            Err(err) => {
                log::warn!(
                    "updater: discarding asymmetric GitHub release '{}': {err}",
                    rel.tag_name
                );
                continue;
            }
        };

        if !user_channel.includes(channel) {
            continue;
        }

        let Some(asset) = select_macos_asset_for_arch(&rel.assets, target_arch) else {
            continue;
        };
        if asset.size == 0 || !is_allowed_feed_download_url(&asset.browser_download_url, custom_feed)
        {
            continue;
        }

        let replace = best_release
            .as_ref()
            .map(|(best_v, _, _, _)| parsed_ver > *best_v)
            .unwrap_or(true);
        if replace {
            best_release = Some((parsed_ver, channel, rel, asset));
        }
    }

    best_release
}

async fn fetch_github_releases_fallback(
    user_channel: UpdateChannel,
    custom_feed: Option<&str>,
) -> Result<Option<FeedCandidate>, String> {
    let client = shared_http_client()?;

    let resp = timeout(GITHUB_API_TIMEOUT, async {
        client
            .get(GITHUB_RELEASES_API_URL)
            .header(ACCEPT, "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
    })
    .await
    .map_err(|_| "请求 GitHub Releases 超时，请检查网络连接后重试".to_string())?
    .map_err(|e| format!("无法连接 GitHub Releases: {e}"))?;

    let status = resp.status();
    let headers = resp.headers().clone();

    if status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::FORBIDDEN {
        let body_text = read_bounded_body(resp, 64 * 1024)
            .await
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default();
        if status == StatusCode::TOO_MANY_REQUESTS
            || is_github_rate_limited(&headers, &body_text)
        {
            return Err(format_rate_limit_message(&headers));
        }
        return Err(format!("GitHub Releases 请求被拒绝（HTTP {}）", status.as_u16()));
    }

    if !status.is_success() {
        return Err(format!("GitHub Releases 返回异常状态（HTTP {}）", status.as_u16()));
    }

    let bytes = timeout(
        GITHUB_API_TIMEOUT,
        read_bounded_body(resp, MAX_GITHUB_API_BYTES),
    )
    .await
    .map_err(|_| "读取 GitHub Releases 响应超时".to_string())??;

    let releases: Vec<GitHubRelease> =
        serde_json::from_slice(&bytes).map_err(|e| format!("解析 GitHub Releases 失败: {e}"))?;

    let Some((parsed_ver, channel, rel, asset)) = select_github_release_candidate_for_arch(
        &releases,
        user_channel,
        custom_feed,
        std::env::consts::ARCH,
    ) else {
        return Ok(None);
    };

    let body = rel.body.clone().unwrap_or_default();
    let sha256 = resolve_github_asset_sha256(client, rel, asset, &body, custom_feed).await;

    let release_url = if is_allowed_release_page_url(&rel.html_url) {
        rel.html_url.clone()
    } else {
        format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/tag/{}", rel.tag_name)
    };

    let norm_ver = parsed_ver.to_string();
    let name = rel
        .name
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("BeRead {norm_ver}"));
    let download_url = asset.browser_download_url.clone();

    Ok(Some(FeedCandidate {
        source_priority: 100,
        source_label: "github-releases".to_string(),
        is_static_feed: false,
        channel,
        parsed_version: parsed_ver.clone(),
        info: AvailableUpdateInfo {
            version: norm_ver,
            build: parsed_ver.build,
            tag_name: rel.tag_name.clone(),
            name,
            body,
            published_at: rel.published_at.clone(),
            release_url,
            asset_name: asset.name.clone(),
            download_url: download_url.clone(),
            download_urls: vec![download_url],
            asset_size: asset.size,
            sha256,
            prerelease: !matches!(channel, UpdateChannel::Stable),
            source: "github-releases".to_string(),
        },
    }))
}

fn select_macos_asset_for_arch<'a>(
    assets: &'a [GitHubAsset],
    target_arch: &str,
) -> Option<&'a GitHubAsset> {
    let arch_tokens: &[&str] = match target_arch {
        "aarch64" => &["aarch64", "arm64", "apple-silicon"],
        "x86_64" => &["x86_64", "x64", "intel"],
        _ => &[],
    };

    let mut best: Option<(i32, &GitHubAsset)> = None;
    for asset in assets {
        let lower = asset.name.to_ascii_lowercase();
        let is_dmg = lower.ends_with(".dmg");
        let is_app_tar = lower.ends_with(".app.tar.gz");
        if !is_dmg && !is_app_tar {
            continue;
        }
        let mut score = if is_dmg { 100 } else { 50 };
        if arch_tokens.iter().any(|t| lower.contains(t)) {
            score += 30;
        } else if lower.contains("universal") {
            score += 20;
        } else if (target_arch == "aarch64"
            && (lower.contains("x86_64") || lower.contains("x64") || lower.contains("intel")))
            || (target_arch == "x86_64"
                && (lower.contains("aarch64") || lower.contains("arm64")))
        {
            // Wrong architecture: skip
            continue;
        }
        if best.map(|(s, _)| score > s).unwrap_or(true) {
            best = Some((score, asset));
        }
    }
    best.map(|(_, a)| a)
}

async fn resolve_github_asset_sha256(
    client: &Client,
    rel: &GitHubRelease,
    asset: &GitHubAsset,
    body: &str,
    custom_feed: Option<&str>,
) -> Option<String> {
    // 1. Native GitHub asset digest ("sha256:<hex>")
    if let Some(digest) = asset.digest.as_deref() {
        let cleaned = digest
            .trim()
            .strip_prefix("sha256:")
            .unwrap_or(digest.trim())
            .to_ascii_lowercase();
        if is_valid_sha256_hex(&cleaned) {
            return Some(cleaned);
        }
    }

    // 2. Companion checksum asset (<asset>.sha256 / SHA256SUMS / checksums.txt)
    let target_sha_name = format!("{}.sha256", asset.name).to_ascii_lowercase();
    let checksum_asset = rel.assets.iter().find(|a| {
        let lower = a.name.to_ascii_lowercase();
        lower == target_sha_name
            || lower == "sha256sums"
            || lower == "sha256sums.txt"
            || lower == "checksums.txt"
    });
    if let Some(cs_asset) = checksum_asset {
        if is_allowed_feed_download_url(&cs_asset.browser_download_url, custom_feed) {
            if let Ok(Ok(resp)) = timeout(
                Duration::from_secs(5),
                client.get(&cs_asset.browser_download_url).send(),
            )
            .await
            {
                if resp.status().is_success() {
                    if let Ok(bytes) = read_bounded_body(resp, MAX_CHECKSUM_FILE_BYTES).await {
                        let text = String::from_utf8_lossy(&bytes);
                        if let Some(hash) = extract_sha256_from_text(&text, &asset.name) {
                            return Some(hash);
                        }
                    }
                }
            }
        }
    }

    // 3. Fallback: parse explicit sha256 from release body
    extract_sha256_from_text(body, &asset.name)
}

fn extract_sha256_from_text(text: &str, asset_name: &str) -> Option<String> {
    // Prefer a line mentioning the asset name
    for line in text.lines() {
        if line.contains(asset_name) {
            if let Some(hash) = find_sha256_token(line) {
                return Some(hash);
            }
        }
    }
    // Single-file .sha256 format (e.g. just "<64-hex>")
    let trimmed = text.trim();
    if let Some(first_token) = trimmed.split_whitespace().next() {
        let cleaned = first_token.trim_matches('`').to_ascii_lowercase();
        if is_valid_sha256_hex(&cleaned) && text.lines().count() <= 2 {
            return Some(cleaned);
        }
    }
    None
}

fn find_sha256_token(line: &str) -> Option<String> {
    for raw_tok in line.split(|c: char| c.is_whitespace() || c == ':' || c == '=' || c == '`') {
        let cleaned = raw_tok.trim().to_ascii_lowercase();
        if is_valid_sha256_hex(&cleaned) {
            return Some(cleaned);
        }
    }
    None
}

fn is_github_rate_limited(headers: &HeaderMap, body: &str) -> bool {
    if headers.contains_key(RETRY_AFTER) {
        return true;
    }
    if headers
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim() == "0")
        .unwrap_or(false)
    {
        return true;
    }
    body.to_ascii_lowercase().contains("rate limit")
}

fn format_rate_limit_message(headers: &HeaderMap) -> String {
    if let Some(retry_after) = headers
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        return format!(
            "GitHub API 请求频率受限，请{}后再试",
            format_wait_duration_zh(retry_after)
        );
    }

    if let Some(reset_epoch) = headers
        .get("x-ratelimit-reset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if reset_epoch > now_secs {
            let wait_secs = reset_epoch - now_secs;
            return format!(
                "GitHub API 请求频率受限，预计{}后恢复（{}）",
                format_wait_duration_zh(wait_secs),
                unix_secs_to_iso8601(reset_epoch)
            );
        }
    }

    "GitHub API 请求频率受限，请稍后再试".to_string()
}

fn format_wait_duration_zh(secs: u64) -> String {
    if secs < 60 {
        format!("约 {} 秒", secs.max(1))
    } else if secs < 3600 {
        let mins = (secs + 59) / 60;
        format!("约 {mins} 分钟")
    } else {
        let hours = secs / 3600;
        let mins = (secs % 3600 + 59) / 60;
        if mins == 0 {
            format!("约 {hours} 小时")
        } else {
            format!("约 {hours} 小时 {mins} 分钟")
        }
    }
}

// ---------------------------------------------------------------------------
// Core Check Orchestration
// ---------------------------------------------------------------------------

async fn perform_check(app: &AppHandle, state: &UpdaterState, manual: bool) -> AppUpdateSnapshot {
    let _check_guard = state.check_lock.lock().await;

    let (_current_ver, edition, user_channel, _allows_app_updates, prev_cached) = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.allows_app_updates && !manual {
            return guard.to_snapshot();
        }
        guard.check_status = UpdateCheckStatus::Checking;
        guard.last_error = None;
        let snap = guard.to_snapshot();
        emit_snapshot(app, &snap);
        (
            guard.current_app_version(),
            guard.edition,
            guard.effective_update_channel(),
            guard.allows_app_updates,
            guard.persisted.cached_update.clone(),
        )
    };

    let custom_feed = custom_feed_url();

    // If dev preview override without custom feed, just confirm preview state
    if edition == AppEdition::Dev && custom_feed.is_none() {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.preview_update_override.is_some() {
            guard.check_status = UpdateCheckStatus::UpdateAvailable;
            guard.persisted.last_checked_at = Some(utc_now_iso8601());
            guard.persist();
            let snap = guard.to_snapshot();
            emit_snapshot(app, &snap);
            return snap;
        }
    }

    let cached_ver = prev_cached.as_ref().and_then(parse_cached_update_version);
    let mut all_candidates: Vec<FeedCandidate> = Vec::new();
    let mut static_err: Option<String> = None;
    let mut fallback_error: Option<String> = None;

    if user_channel == UpdateChannel::Stable {
        let static_outcome = fetch_static_feeds(custom_feed.as_deref()).await;
        let need_github_fallback = match static_outcome {
            StaticFeedOutcome::Candidates(cands) => {
                // Fail-closed immediately if static sources conflict with each other.
                match reconcile_feed_candidates(cands.clone()) {
                    Ok(Some(static_best)) => {
                        let behind_cache = cached_ver
                            .as_ref()
                            .map(|cv| static_best.parsed_version < *cv)
                            .unwrap_or(false);
                        all_candidates.extend(cands);
                        behind_cache
                    }
                    Ok(None) => cached_ver.is_some(),
                    Err(FeedReconcileError::IntegrityConflict(err_msg)) => {
                        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                        apply_integrity_conflict_lockdown(&mut guard, err_msg);
                        let snap = guard.to_snapshot();
                        emit_snapshot(app, &snap);
                        return snap;
                    }
                }
            }
            StaticFeedOutcome::Empty => cached_ver.is_some(),
            StaticFeedOutcome::AllFailed(err) => {
                static_err = Some(err);
                true
            }
        };

        if need_github_fallback {
            log::info!(
                "updater: falling back to GitHub Releases API (channel={}, static_candidates={})",
                user_channel.as_str(),
                all_candidates.len()
            );
            match fetch_github_releases_fallback(user_channel, custom_feed.as_deref()).await {
                Ok(Some(gh_cand)) => all_candidates.push(gh_cand),
                Ok(None) => {}
                Err(err) => {
                    log::warn!("updater: GitHub Releases fallback failed: {err}");
                    fallback_error = Some(err);
                }
            }
        }
    } else {
        // Preview / Beta channels concurrently query static feeds (Stable) and GitHub Releases API.
        let (static_outcome, gh_res) = tokio::join!(
            fetch_static_feeds(custom_feed.as_deref()),
            fetch_github_releases_fallback(user_channel, custom_feed.as_deref()),
        );

        match static_outcome {
            StaticFeedOutcome::Candidates(cands) => all_candidates.extend(cands),
            StaticFeedOutcome::Empty => {}
            StaticFeedOutcome::AllFailed(err) => static_err = Some(err),
        }

        match gh_res {
            Ok(Some(gh_cand)) => all_candidates.push(gh_cand),
            Ok(None) => {}
            Err(err) => {
                log::warn!("updater: GitHub Releases query failed: {err}");
                fallback_error = Some(err);
            }
        }
    }

    let now_iso = utc_now_iso8601();
    let snapshot = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        commit_check_candidates(
            &mut guard,
            all_candidates,
            static_err,
            fallback_error,
            manual,
            now_iso,
        )
    };

    emit_snapshot(app, &snapshot);
    snapshot
}

fn commit_check_candidates(
    inner: &mut UpdaterInner,
    all_candidates: Vec<FeedCandidate>,
    static_err: Option<String>,
    fallback_error: Option<String>,
    manual: bool,
    now_iso: String,
) -> AppUpdateSnapshot {
    // 1. Validate cross-source integrity across all fetched candidates first (fail-closed).
    if let Err(FeedReconcileError::IntegrityConflict(err_msg)) =
        reconcile_feed_candidates(all_candidates.clone())
    {
        apply_integrity_conflict_lockdown(inner, err_msg);
        return inner.to_snapshot();
    }

    // 2. Re-read the live subscribed channel under lock so an in-flight check started on
    //    Beta/Preview cannot overwrite state with an ineligible prerelease after the user
    //    switched to a more stable channel.
    let live_channel = inner.effective_update_channel();
    let current_ver = inner.current_app_version();
    let eligible_for_channel: Vec<FeedCandidate> = all_candidates
        .into_iter()
        .filter(|cand| live_channel.includes(cand.channel))
        .collect();

    let best_candidate = match reconcile_feed_candidates(eligible_for_channel) {
        Ok(winner) => winner,
        Err(FeedReconcileError::IntegrityConflict(err_msg)) => {
            apply_integrity_conflict_lockdown(inner, err_msg);
            return inner.to_snapshot();
        }
    };

    if let Some(winner) = best_candidate {
        inner.integrity_blocked = false;
        if is_version_eligible_for_channel(&winner.parsed_version, &current_ver, live_channel) {
            inner.persisted.cached_update = Some(winner.info);
            inner.check_status = UpdateCheckStatus::UpdateAvailable;
        } else {
            inner.persisted.cached_update = None;
            inner.check_status = UpdateCheckStatus::UpToDate;
        }
        inner.persisted.last_checked_at = Some(now_iso);
        inner.last_error = if manual { fallback_error } else { None };
        inner.persist();
    } else if let Some(err) = fallback_error.or(static_err) {
        // Network/API failure: preserve existing cached_update only if still eligible for live_channel!
        if let Some(ref cached) = inner.persisted.cached_update {
            let still_eligible = parse_cached_update_version(cached)
                .map(|v| is_version_eligible_for_channel(&v, &current_ver, live_channel))
                .unwrap_or(false);
            if !still_eligible {
                inner.persisted.cached_update = None;
                inner.persist();
            }
        }
        inner.check_status = UpdateCheckStatus::Failed;
        inner.last_error = Some(err);
    } else {
        inner.integrity_blocked = false;
        inner.persisted.cached_update = None;
        inner.persisted.last_checked_at = Some(now_iso);
        inner.check_status = UpdateCheckStatus::UpToDate;
        inner.last_error = None;
        inner.persist();
    }

    // Refresh staged_version against current live channel
    inner.staged_version = if inner.integrity_blocked {
        None
    } else {
        detect_staged_version_for_channel(&inner.updates_dir, &current_ver, live_channel)
    };
    inner.to_snapshot()
}

fn apply_integrity_conflict_lockdown(inner: &mut UpdaterInner, err_msg: String) {
    inner.integrity_blocked = true;
    inner.check_status = UpdateCheckStatus::Failed;
    inner.last_error = Some(err_msg);
    inner.persisted.cached_update = None;
    inner.persisted.pending_relaunch_version = None;
    inner.staged_version = None;
    inner.install_progress = None;
    inner.persist();
    purge_staged_artifacts(&inner.updates_dir);
}

fn purge_staged_artifacts(updates_dir: &Path) {
    let Ok(entries) = fs::read_dir(updates_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.file_name().and_then(|s| s.to_str()) == Some(LAST_INSTALL_ERROR_FILE) {
            continue;
        }
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

fn consume_last_install_error(updates_dir: &Path) -> Option<String> {
    let path = updates_dir.join(LAST_INSTALL_ERROR_FILE);
    let raw = fs::read(&path).ok()?;
    let _ = fs::remove_file(&path);
    let bounded = &raw[..raw.len().min(4096)];
    let text = String::from_utf8_lossy(bounded).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

// ---------------------------------------------------------------------------
// Background Scheduler
// ---------------------------------------------------------------------------

pub fn start_background_loop(app_handle: AppHandle) {
    let Some(state) = app_handle.try_state::<UpdaterState>() else {
        log::warn!("updater: UpdaterState not registered; background loop skipped");
        return;
    };
    let state = state.inner().clone();
    let (edition, updates_dir, current_ver, user_channel) = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        (
            guard.edition,
            guard.updates_dir.clone(),
            guard.current_app_version(),
            guard.effective_update_channel(),
        )
    };

    // Perform initial staged-version detection off the main thread immediately after window.show().
    {
        let detect_state = state.clone();
        let detect_app = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let detected = tokio::task::spawn_blocking(move || {
                detect_staged_version_for_channel(&updates_dir, &current_ver, user_channel)
            })
            .await
            .ok()
            .flatten();

            if let Some(staged) = detected {
                let maybe_snap = {
                    let mut guard = detect_state
                        .inner
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    let live_channel = guard.effective_update_channel();
                    let live_current = guard.current_app_version();
                    if !guard.integrity_blocked
                        && guard.staged_version.is_none()
                        && is_staged_identifier_eligible(&staged, &live_current, live_channel)
                    {
                        guard.staged_version = Some(staged);
                        Some(guard.to_snapshot())
                    } else {
                        None
                    }
                };
                if let Some(snap) = maybe_snap {
                    emit_snapshot(&detect_app, &snap);
                }
            }
        });
    }

    if edition == AppEdition::Dev {
        log::debug!("updater: background loop disabled in {edition:?} edition");
        return;
    }

    tauri::async_runtime::spawn(async move {
        sleep(BACKGROUND_INITIAL_DELAY).await;
        loop {
            let should_check = {
                let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.allows_app_updates && guard.persisted.auto_update_enabled
            };

            if should_check {
                let snapshot = perform_check(&app_handle, &state, false).await;
                let blocked = {
                    let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                    guard.integrity_blocked
                };
                if snapshot.auto_update_enabled
                    && !blocked
                    && snapshot.check_status == UpdateCheckStatus::UpdateAvailable
                {
                    if let Some(update) = snapshot.available_update {
                        let expected_staged_id = parse_cached_update_version(&update)
                            .map(|v| v.staged_id())
                            .unwrap_or_else(|| update.version.clone());
                        let already_staged = snapshot.staged_version.as_deref()
                            == Some(expected_staged_id.as_str());
                        if !already_staged && update.sha256.is_some() {
                            if let Ok(_stage_guard) = state.stage_lock.try_lock() {
                                log::info!(
                                    "updater: starting silent background staging for v{}",
                                    update.version
                                );
                                if let Err(err) =
                                    download_and_stage_update(&app_handle, &state, &update, true)
                                        .await
                                {
                                    log::warn!(
                                        "updater: silent background staging for v{} failed: {}",
                                        update.version,
                                        err
                                    );
                                }
                            }
                        }
                    }
                }
            }

            sleep(BACKGROUND_CHECK_INTERVAL).await;
        }
    });
}

// ---------------------------------------------------------------------------
// Streaming Download, SHA-256 Verification, DMG Mount & CodeSign Validation
// ---------------------------------------------------------------------------

async fn download_and_stage_update(
    app: &AppHandle,
    state: &UpdaterState,
    update: &AvailableUpdateInfo,
    silent_background: bool,
) -> Result<PathBuf, String> {
    let parsed_target = AppVersion::parse(&update.version)
        .map_err(|e| format!("目标版本号无效: {e}"))?
        .with_build(update.build);
    let expected_sha = update
        .sha256
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| is_valid_sha256_hex(s))
        .ok_or_else(|| {
            "该版本缺少有效的 SHA-256 校验值，无法安全安装，请前往发布页手动下载".to_string()
        })?;

    let custom_feed = custom_feed_url();
    let candidate_urls: Vec<String> = if !update.download_urls.is_empty() {
        update.download_urls.clone()
    } else {
        vec![update.download_url.clone()]
    };
    let allowed_urls: Vec<String> = candidate_urls
        .into_iter()
        .filter(|u| is_allowed_feed_download_url(u, custom_feed.as_deref()))
        .collect();
    if allowed_urls.is_empty() {
        return Err("更新包下载地址不在安全白名单域名内，已拒绝下载".to_string());
    }

    let updates_dir = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.updates_dir.clone()
    };
    fs::create_dir_all(&updates_dir).map_err(|e| format!("创建更新缓存目录失败: {e}"))?;

    let emit_progress = |phase: UpdateInstallPhase,
                         downloaded: u64,
                         total: Option<u64>,
                         fraction: Option<f64>,
                         message: String| {
        if silent_background
            && !state.foreground_progress_active.load(AtomicOrdering::SeqCst)
        {
            return;
        }
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.install_progress = Some(UpdateInstallProgressInfo {
            phase,
            target_version: Some(update.version.clone()),
            downloaded_bytes: downloaded,
            total_bytes: total,
            fraction: fraction.unwrap_or(0.0),
            message: Some(message),
        });
        let snap = guard.to_snapshot();
        drop(guard);
        emit_snapshot(app, &snap);
    };

    let total_hint = (update.asset_size > 0).then_some(update.asset_size);
    emit_progress(
        UpdateInstallPhase::Downloading,
        0,
        total_hint,
        Some(0.0),
        format!("正在下载 BeRead v{}…", update.version),
    );

    let client = shared_download_http_client()?;

    let mut chosen_resp: Option<reqwest::Response> = None;
    let mut last_connect_err: Option<String> = None;
    for url in &allowed_urls {
        match timeout(DOWNLOAD_CHUNK_TIMEOUT, client.get(url).send()).await {
            Ok(Ok(r)) if r.status().is_success() => {
                chosen_resp = Some(r);
                break;
            }
            Ok(Ok(r)) => {
                last_connect_err = Some(format!("下载更新包失败（HTTP {}）", r.status().as_u16()));
            }
            Ok(Err(e)) => {
                last_connect_err = Some(format!("下载更新包失败: {e}"));
            }
            Err(_) => {
                last_connect_err = Some("连接更新包下载服务器超时".to_string());
            }
        }
    }
    let resp = chosen_resp
        .ok_or_else(|| last_connect_err.unwrap_or_else(|| "下载更新包失败".to_string()))?;

    let total_bytes = resp
        .content_length()
        .filter(|&len| len > 0)
        .or(total_hint);
    if let Some(len) = total_bytes {
        if len > MAX_DOWNLOAD_BYTES {
            return Err("更新包体积超出安全上限，已中止下载".to_string());
        }
    }

    let safe_asset_name: String = update
        .asset_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let tmp_download_path =
        updates_dir.join(format!(".tmp-{}-{safe_asset_name}", uuid::Uuid::new_v4()));

    let download_res: Result<(u64, String), String> = async {
        let mut file = tokio::fs::File::create(&tmp_download_path)
            .await
            .map_err(|e| format!("创建临时下载文件失败: {e}"))?;
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut last_emit_time = Instant::now();
        let mut last_emit_fraction: f64 = 0.0;
        let mut stream = resp.bytes_stream();

        while let Some(chunk_opt) = timeout(DOWNLOAD_CHUNK_TIMEOUT, stream.next())
            .await
            .map_err(|_| "下载更新包数据流超时".to_string())?
        {
            let chunk = chunk_opt.map_err(|e| format!("下载更新包中断: {e}"))?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MAX_DOWNLOAD_BYTES {
                return Err("更新包体积超出安全上限，已中止下载".to_string());
            }
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("写入临时更新包失败: {e}"))?;
            hasher.update(&chunk);

            let fraction = total_bytes
                .filter(|&t| t > 0)
                .map(|t| (downloaded as f64 / t as f64).clamp(0.0, 1.0));
            let frac_val = fraction.unwrap_or(0.0);
            let should_emit = last_emit_time.elapsed() >= PROGRESS_EMIT_INTERVAL
                || (frac_val - last_emit_fraction).abs() >= PROGRESS_EMIT_MIN_DELTA;
            if should_emit {
                last_emit_time = Instant::now();
                last_emit_fraction = frac_val;
                emit_progress(
                    UpdateInstallPhase::Downloading,
                    downloaded,
                    total_bytes,
                    fraction,
                    format!("正在下载 BeRead v{}…", update.version),
                );
            }
        }

        file.flush()
            .await
            .map_err(|e| format!("刷新临时下载文件失败: {e}"))?;
        file.sync_all()
            .await
            .map_err(|e| format!("同步临时下载文件失败: {e}"))?;
        drop(file);

        let digest_bytes = hasher.finalize();
        let mut actual_sha = String::with_capacity(64);
        for b in digest_bytes {
            let _ = write!(&mut actual_sha, "{b:02x}");
        }
        Ok((downloaded, actual_sha))
    }
    .await;

    let (downloaded_bytes, actual_sha) = match download_res {
        Ok(ok) => ok,
        Err(err) => {
            let _ = fs::remove_file(&tmp_download_path);
            return Err(err);
        }
    };

    emit_progress(
        UpdateInstallPhase::Verifying,
        downloaded_bytes,
        total_bytes.or(Some(downloaded_bytes)),
        Some(1.0),
        "正在校验安装包完整性与签名…".to_string(),
    );

    if update.asset_size > 0 && downloaded_bytes != update.asset_size {
        let _ = fs::remove_file(&tmp_download_path);
        return Err(format!(
            "安装包大小不匹配（预期 {} 字节，实际 {} 字节），已中止安装",
            update.asset_size, downloaded_bytes
        ));
    }

    if actual_sha != expected_sha {
        let _ = fs::remove_file(&tmp_download_path);
        return Err("安装包 SHA-256 校验失败，已中止安装".to_string());
    }

    // Extract & verify macOS app bundle into a temporary staging directory first
    let norm_version = parsed_target.staged_id();
    let temp_stage_dir =
        updates_dir.join(format!(".stage-{norm_version}-{}", uuid::Uuid::new_v4()));
    let temp_staged_app = temp_stage_dir.join(APP_BUNDLE_NAME);
    fs::create_dir_all(&temp_stage_dir).map_err(|e| {
        let _ = fs::remove_file(&tmp_download_path);
        format!("创建临时暂存目录失败: {e}")
    })?;

    let extract_res =
        extract_archive_to_app(&tmp_download_path, &update.asset_name, &temp_staged_app).await;
    // Always delete temporary DMG / archive immediately after extraction
    let _ = fs::remove_file(&tmp_download_path);

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&temp_stage_dir);
        return Err(err);
    }

    if let Err(err) = verify_staged_app(&temp_staged_app, &parsed_target).await {
        let _ = fs::remove_dir_all(&temp_stage_dir);
        return Err(err);
    }

    // Atomically promote verified stage directory to Updates/<version>
    let final_stage_dir = updates_dir.join(&norm_version);
    if final_stage_dir.exists() {
        let _ = fs::remove_dir_all(&final_stage_dir);
    }
    if let Err(err) = fs::rename(&temp_stage_dir, &final_stage_dir) {
        let _ = fs::remove_dir_all(&temp_stage_dir);
        return Err(format!("提交暂存更新包失败: {err}"));
    }

    let final_staged_app = final_stage_dir.join(APP_BUNDLE_NAME);
    {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let live_channel = guard.effective_update_channel();
        let live_current = guard.current_app_version();
        if guard.integrity_blocked
            || !is_version_eligible_for_channel(&parsed_target, &live_current, live_channel)
        {
            drop(guard);
            let _ = fs::remove_dir_all(&final_stage_dir);
            return Err("更新渠道已变更或版本不兼容，已取消暂存该更新包".to_string());
        }
        guard.staged_version = Some(norm_version);
        if silent_background && !state.foreground_progress_active.load(AtomicOrdering::SeqCst) {
            guard.install_progress = None;
        }
        let snap = guard.to_snapshot();
        drop(guard);
        emit_snapshot(app, &snap);
    }

    log::info!(
        "updater: staged verified BeRead v{} at {}",
        update.version,
        final_staged_app.display()
    );
    Ok(final_staged_app)
}

#[cfg(target_os = "macos")]
async fn extract_archive_to_app(
    archive_path: &Path,
    asset_name: &str,
    dest_app: &Path,
) -> Result<(), String> {
    let lower = asset_name.to_ascii_lowercase();
    if lower.ends_with(".dmg") {
        let mount_dir = tempfile::Builder::new()
            .prefix("beread-dmg-")
            .tempdir()
            .map_err(|e| format!("创建临时挂载点失败: {e}"))?;
        let mount_path = mount_dir.path().to_path_buf();

        let attach_out = tokio::process::Command::new("/usr/bin/hdiutil")
            .args(["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint"])
            .arg(&mount_path)
            .arg(archive_path)
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("执行 hdiutil attach 失败: {e}"))?;

        if !attach_out.status.success() {
            let stderr = String::from_utf8_lossy(&attach_out.stderr);
            return Err(format!("挂载 DMG 安装包失败: {}", stderr.trim()));
        }

        let copy_res: Result<(), String> = async {
            let src_app = locate_app_bundle(&mount_path)
                .ok_or_else(|| format!("DMG 镜像中未找到 {APP_BUNDLE_NAME}"))?;
            let ditto_out = tokio::process::Command::new("/usr/bin/ditto")
                .arg(&src_app)
                .arg(dest_app)
                .stdin(Stdio::null())
                .output()
                .await
                .map_err(|e| format!("执行 ditto 复制应用包失败: {e}"))?;
            if !ditto_out.status.success() {
                let stderr = String::from_utf8_lossy(&ditto_out.stderr);
                return Err(format!("复制更新应用包失败: {}", stderr.trim()));
            }
            Ok(())
        }
        .await;

        // Always detach DMG immediately
        let detach = tokio::process::Command::new("/usr/bin/hdiutil")
            .args(["detach", "-quiet"])
            .arg(&mount_path)
            .stdin(Stdio::null())
            .output()
            .await;
        if !detach.map(|o| o.status.success()).unwrap_or(false) {
            let _ = tokio::process::Command::new("/usr/bin/hdiutil")
                .args(["detach", "-force", "-quiet"])
                .arg(&mount_path)
                .stdin(Stdio::null())
                .output()
                .await;
        }

        copy_res
    } else if lower.ends_with(".app.tar.gz") || lower.ends_with(".tar.gz") {
        let extract_dir = tempfile::Builder::new()
            .prefix("beread-tar-")
            .tempdir()
            .map_err(|e| format!("创建临时解压目录失败: {e}"))?;
        let tar_out = tokio::process::Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(archive_path)
            .arg("-C")
            .arg(extract_dir.path())
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("执行 tar 解压失败: {e}"))?;
        if !tar_out.status.success() {
            let stderr = String::from_utf8_lossy(&tar_out.stderr);
            return Err(format!("解压更新包失败: {}", stderr.trim()));
        }
        let src_app = locate_app_bundle(extract_dir.path())
            .ok_or_else(|| format!("压缩包中未找到 {APP_BUNDLE_NAME}"))?;
        let ditto_out = tokio::process::Command::new("/usr/bin/ditto")
            .arg(&src_app)
            .arg(dest_app)
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("复制更新应用包失败: {e}"))?;
        if !ditto_out.status.success() {
            let stderr = String::from_utf8_lossy(&ditto_out.stderr);
            return Err(format!("复制更新应用包失败: {}", stderr.trim()));
        }
        Ok(())
    } else {
        Err(format!("不支持的安装包格式: {asset_name}"))
    }
}

#[cfg(not(target_os = "macos"))]
async fn extract_archive_to_app(
    _archive_path: &Path,
    _asset_name: &str,
    _dest_app: &Path,
) -> Result<(), String> {
    Err("自动更新安装目前仅支持 macOS 平台".to_string())
}

#[cfg(target_os = "macos")]
fn locate_app_bundle(root: &Path) -> Option<PathBuf> {
    let direct = root.join(APP_BUNDLE_NAME);
    if direct.is_dir() {
        return Some(direct);
    }
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.eq_ignore_ascii_case(APP_BUNDLE_NAME))
                .unwrap_or(false)
            {
                return Some(path);
            }
            let nested = path.join(APP_BUNDLE_NAME);
            if nested.is_dir() {
                return Some(nested);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
struct CodeSignInfo {
    team_id: Option<String>,
    is_developer_id: bool,
}

#[cfg(target_os = "macos")]
async fn read_codesign_info(app_path: &Path) -> Result<CodeSignInfo, String> {
    let out = tokio::process::Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=4"])
        .arg(app_path)
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| format!("读取代码签名信息失败: {e}"))?;

    if !out.status.success() {
        return Ok(CodeSignInfo {
            team_id: None,
            is_developer_id: false,
        });
    }

    // `codesign -dv` prints metadata to stderr
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    Ok(parse_codesign_info(&combined))
}

#[cfg(target_os = "macos")]
fn parse_codesign_info(output: &str) -> CodeSignInfo {
    let mut team_id: Option<String> = None;
    let mut is_developer_id = false;
    for line in output.lines() {
        if let Some(val) = line.strip_prefix("TeamIdentifier=") {
            let trimmed = val.trim();
            if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("not set") {
                team_id = Some(trimmed.to_string());
            }
        } else if let Some(val) = line.strip_prefix("Authority=") {
            if val.trim().starts_with("Developer ID Application:") {
                is_developer_id = true;
            }
        }
    }
    CodeSignInfo {
        team_id,
        is_developer_id,
    }
}

#[cfg(target_os = "macos")]
async fn verify_staged_app(staged_app: &Path, expected_version: &AppVersion) -> Result<(), String> {
    // 1. Validate Info.plist CFBundleIdentifier and version
    let info_plist = staged_app.join("Contents").join("Info.plist");
    if !info_plist.is_file() {
        return Err("更新包缺少 Contents/Info.plist，已拒绝安装".to_string());
    }

    let plutil_out = tokio::process::Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(&info_plist)
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| format!("读取更新包 Info.plist 失败: {e}"))?;
    if !plutil_out.status.success() {
        let stderr = String::from_utf8_lossy(&plutil_out.stderr);
        return Err(format!("解析更新包 Info.plist 失败: {}", stderr.trim()));
    }

    let plist_json: serde_json::Value = serde_json::from_slice(&plutil_out.stdout)
        .map_err(|e| format!("解析 Info.plist JSON 失败: {e}"))?;

    let bundle_id = plist_json
        .get("CFBundleIdentifier")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if bundle_id != EXPECTED_BUNDLE_ID {
        return Err(format!(
            "更新包 Bundle ID 不匹配（预期 {EXPECTED_BUNDLE_ID}，实际 {bundle_id}），已拒绝安装"
        ));
    }

    let plist_ver_str = plist_json
        .get("CFBundleShortVersionString")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let plist_ver = AppVersion::parse(plist_ver_str)
        .map_err(|_| format!("更新包 Info.plist 版本号无效: {plist_ver_str}"))?;
    if !plist_ver.same_marketing_version(expected_version) {
        return Err(format!(
            "更新包版本不匹配（预期 v{expected_version}，实际 v{plist_ver}），已拒绝安装"
        ));
    }
    if expected_version.build > 0 {
        let plist_build = plist_json
            .get("CFBundleVersion")
            .and_then(|v| {
                v.as_str()
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .or_else(|| v.as_u64())
            })
            .unwrap_or(0);
        if plist_build != expected_version.build {
            return Err(format!(
                "更新包构建号不匹配（预期 build {}，实际 build {}），已拒绝安装",
                expected_version.build, plist_build
            ));
        }
    }

    // 2. Verify deep strict codesign
    let verify_out = tokio::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(staged_app)
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| format!("执行 codesign 校验失败: {e}"))?;
    if !verify_out.status.success() {
        let stderr = String::from_utf8_lossy(&verify_out.stderr);
        return Err(format!("更新包代码签名校验失败: {}", stderr.trim()));
    }

    // 3. If current running app is Developer ID signed, enforce matching TeamIdentifier + spctl
    if let Some(current_app) = current_app_bundle_path() {
        let current_sign = read_codesign_info(&current_app).await?;
        if current_sign.is_developer_id {
            let expected_team = current_sign.team_id.ok_or_else(|| {
                "当前应用缺少 Developer ID TeamIdentifier，无法完成签名比对".to_string()
            })?;
            let staged_sign = read_codesign_info(staged_app).await?;
            if !staged_sign.is_developer_id
                || staged_sign.team_id.as_deref() != Some(expected_team.as_str())
            {
                return Err(format!(
                    "更新包签名团队与当前应用不一致（预期 {expected_team}，实际 {:?}），已拒绝安装",
                    staged_sign.team_id
                ));
            }

            let spctl_out = tokio::process::Command::new("/usr/sbin/spctl")
                .args(["--assess", "--type", "execute", "-vv"])
                .arg(staged_app)
                .stdin(Stdio::null())
                .output()
                .await
                .map_err(|e| format!("执行 spctl 公证评估失败: {e}"))?;
            if !spctl_out.status.success() {
                let stderr = String::from_utf8_lossy(&spctl_out.stderr);
                return Err(format!(
                    "更新包未通过 macOS Gatekeeper 安全评估: {}",
                    stderr.trim()
                ));
            }
        }
    }

    Ok(())
}

#[cfg(not(target_os = "macos"))]
async fn verify_staged_app(
    _staged_app: &Path,
    _expected_version: &AppVersion,
) -> Result<(), String> {
    Err("自动更新安装目前仅支持 macOS 平台".to_string())
}

// ---------------------------------------------------------------------------
// Detached Install Handoff Script (macOS)
// ---------------------------------------------------------------------------

fn current_app_bundle_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    if app_dir.extension()?.to_str()? != "app" {
        return None;
    }
    Some(app_dir.to_path_buf())
}

fn check_target_bundle_writable(target_app: &Path) -> Result<PathBuf, String> {
    let target_str = target_app.to_string_lossy();
    if target_str.contains("/AppTranslocation/") || target_str.starts_with("/Volumes/") {
        return Err(
            "BeRead 当前位于只读位置或磁盘映像中，请先将 BeRead.app 拖入「应用程序」文件夹后再更新"
                .to_string(),
        );
    }

    let parent_dir = target_app
        .parent()
        .ok_or_else(|| "无法定位应用安装目录".to_string())?;
    let probe_path = parent_dir.join(format!(".beread-write-probe-{}", uuid::Uuid::new_v4()));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe_path);
            Ok(parent_dir.to_path_buf())
        }
        Err(err) => Err(format!(
            "无法写入应用所在目录 {}（{}），请检查权限或前往发布页手动更新",
            parent_dir.display(),
            err
        )),
    }
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(target_os = "macos")]
fn read_codesign_team_id_sync(app_path: &Path) -> Option<String> {
    let out = std::process::Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=4"])
        .arg(app_path)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    let info = parse_codesign_info(&combined);
    if info.is_developer_id {
        info.team_id
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn spawn_install_handoff_script(
    updates_dir: &Path,
    target_app: &Path,
    staged_app: &Path,
    target_version: &str,
    relaunch: bool,
) -> Result<(), String> {
    let parent_dir = check_target_bundle_writable(target_app)?;
    if !staged_app.is_dir() {
        return Err(format!("暂存更新包不存在: {}", staged_app.display()));
    }
    let stage_dir = staged_app
        .parent()
        .ok_or_else(|| "无法确定暂存目录".to_string())?;
    let app_name = target_app
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(APP_BUNDLE_NAME);
    let pid = std::process::id();
    let install_token = format!("{pid}-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let backup_app = parent_dir.join(format!(".{app_name}.updater-backup-{install_token}"));
    let incoming_app = parent_dir.join(format!(".{app_name}.updater-incoming-{install_token}"));
    let expected_team_id = read_codesign_team_id_sync(target_app).unwrap_or_default();

    fs::create_dir_all(updates_dir).map_err(|e| format!("创建更新脚本目录失败: {e}"))?;
    let script_path = updates_dir.join(format!("install-{target_version}-{pid}.sh"));
    let log_path = updates_dir.join("install.log");
    let last_error_path = updates_dir.join(LAST_INSTALL_ERROR_FILE);

    let script = format!(
        r#"#!/bin/sh
set -eu
LOG_FILE={log_file}
exec >> "$LOG_FILE" 2>&1

PID={pid}
TARGET_APP={target_app}
BACKUP_APP={backup_app}
INCOMING_APP={incoming_app}
STAGED_APP={staged_app}
STAGE_DIR={stage_dir}
RELAUNCH={relaunch}
EXPECTED_TEAM_ID={expected_team_id}
SCRIPT_PATH={script_path}
LAST_ERROR_FILE={last_error_file}
CREATED_INCOMING=0
MOVED_TO_BACKUP=0

fail_and_recover() {{
  ERR_MSG="$1"
  echo "Update handoff failed: $ERR_MSG"
  printf '%s\n' "$ERR_MSG" > "$LAST_ERROR_FILE" 2>/dev/null || true
  if [ "$CREATED_INCOMING" = "1" ] && [ -e "$INCOMING_APP" ]; then
    rm -rf "$INCOMING_APP" 2>/dev/null || true
  fi
  if [ "$MOVED_TO_BACKUP" = "1" ] && [ -e "$BACKUP_APP" ] && [ ! -e "$TARGET_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true
  fi
  if [ "$RELAUNCH" = "1" ] && [ -d "$TARGET_APP" ]; then
    /usr/bin/open -n "$TARGET_APP" || /usr/bin/open "$TARGET_APP" || true
  fi
  rm -f "$SCRIPT_PATH" 2>/dev/null || true
  exit 1
}}

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] BeRead update handoff started (pid=$PID, version={version}, relaunch=$RELAUNCH)"

# 1. Wait up to 60s for original process to exit
WAIT_COUNT=0
while kill -0 "$PID" 2>/dev/null; do
  if [ "$WAIT_COUNT" -ge 240 ]; then
    fail_and_recover "等待 BeRead 原进程退出超时，已取消本次更新"
  fi
  sleep 0.25
  WAIT_COUNT=$((WAIT_COUNT + 1))
done

# 2. Re-verify staged app bundle & signature before replacing
if [ ! -d "$STAGED_APP" ]; then
  fail_and_recover "暂存更新包丢失，已保留原版本"
fi
if ! /usr/bin/codesign --verify --deep --strict "$STAGED_APP"; then
  fail_and_recover "暂存更新包签名校验失败，已取消安装并恢复原版本"
fi
if [ -n "$EXPECTED_TEAM_ID" ]; then
  ACTUAL_TEAM_ID="$(/usr/bin/codesign -dv --verbose=4 "$STAGED_APP" 2>&1 | /usr/bin/awk -F= '/^TeamIdentifier=/{{print $2; exit}}')"
  if [ "$ACTUAL_TEAM_ID" != "$EXPECTED_TEAM_ID" ]; then
    fail_and_recover "更新包开发者签名团队不匹配，已取消安装并恢复原版本"
  fi
  if ! /usr/sbin/spctl --assess --type execute "$STAGED_APP"; then
    fail_and_recover "更新包未通过 macOS Gatekeeper 校验，已取消安装并恢复原版本"
  fi
fi

# 3. Refuse to overwrite any unexpected pre-existing path; stage into unique updater-owned paths
if [ -e "$INCOMING_APP" ] || [ -e "$BACKUP_APP" ]; then
  fail_and_recover "更新临时路径意外冲突，已取消安装并保留原版本"
fi

CREATED_INCOMING=1
if ! /usr/bin/ditto "$STAGED_APP" "$INCOMING_APP"; then
  fail_and_recover "复制更新包到应用目录失败，已保留原版本"
fi

if [ -e "$TARGET_APP" ]; then
  if ! mv "$TARGET_APP" "$BACKUP_APP"; then
    fail_and_recover "备份当前应用失败，已取消安装并保留原版本"
  fi
  MOVED_TO_BACKUP=1
fi

if mv "$INCOMING_APP" "$TARGET_APP"; then
  CREATED_INCOMING=0
  /usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true
  if [ "$MOVED_TO_BACKUP" = "1" ] && [ -e "$BACKUP_APP" ]; then
    rm -rf "$BACKUP_APP"
    MOVED_TO_BACKUP=0
  fi
  rm -rf "$STAGE_DIR"
  rm -f "$LAST_ERROR_FILE"
  echo "Successfully installed BeRead {version} at $TARGET_APP"
  if [ "$RELAUNCH" = "1" ]; then
    /usr/bin/open -n "$TARGET_APP" || /usr/bin/open "$TARGET_APP" || true
  fi
else
  rm -rf "$TARGET_APP" 2>/dev/null || true
  fail_and_recover "替换应用目录失败，已回滚到原版本"
fi

rm -f "$SCRIPT_PATH"
"#,
        log_file = shell_single_quote(&log_path.to_string_lossy()),
        pid = pid,
        target_app = shell_single_quote(&target_app.to_string_lossy()),
        backup_app = shell_single_quote(&backup_app.to_string_lossy()),
        incoming_app = shell_single_quote(&incoming_app.to_string_lossy()),
        staged_app = shell_single_quote(&staged_app.to_string_lossy()),
        stage_dir = shell_single_quote(&stage_dir.to_string_lossy()),
        relaunch = if relaunch { "1" } else { "0" },
        expected_team_id = shell_single_quote(&expected_team_id),
        script_path = shell_single_quote(&script_path.to_string_lossy()),
        last_error_file = shell_single_quote(&last_error_path.to_string_lossy()),
        version = target_version,
    );

    fs::write(&script_path, script.as_bytes()).map_err(|e| format!("写入更新安装脚本失败: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o700);
        fs::set_permissions(&script_path, perms)
            .map_err(|e| format!("设置更新脚本权限失败: {e}"))?;
    }

    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.arg(&script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid()` is async-signal-safe and detaches the updater script
        // into its own session so it survives `app.exit(0)`.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }

    cmd.spawn()
        .map_err(|e| format!("启动更新安装脚本失败: {e}"))?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn spawn_install_handoff_script(
    _updates_dir: &Path,
    _target_app: &Path,
    _staged_app: &Path,
    _target_version: &str,
    _relaunch: bool,
) -> Result<(), String> {
    Err("自动更新安装目前仅支持 macOS 平台".to_string())
}

fn should_install_staged_on_quit(
    edition: AppEdition,
    auto_update_enabled: bool,
    integrity_blocked: bool,
) -> bool {
    edition != AppEdition::Dev && auto_update_enabled && !integrity_blocked
}

/// Silently replace the app bundle on quit (`RELAUNCH=0`) when a verified staged
/// update is ready in Release or Preview editions and automatic updates remain enabled.
pub fn install_staged_on_quit(app_handle: &AppHandle) {
    let Some(state) = app_handle.try_state::<UpdaterState>() else {
        return;
    };
    if state.handoff_launched.load(AtomicOrdering::SeqCst) {
        return;
    }

    let (
        edition,
        auto_update_enabled,
        integrity_blocked,
        current_ver,
        user_channel,
        staged_version,
        updates_dir,
    ) = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        (
            guard.edition,
            guard.persisted.auto_update_enabled,
            guard.integrity_blocked,
            guard.current_app_version(),
            guard.effective_update_channel(),
            guard.staged_version.clone(),
            guard.updates_dir.clone(),
        )
    };

    if !should_install_staged_on_quit(edition, auto_update_enabled, integrity_blocked) {
        return;
    }
    let Some(staged_ver_str) = staged_version else {
        return;
    };
    if !is_staged_identifier_eligible(&staged_ver_str, &current_ver, user_channel) {
        return;
    }

    let Some(target_app) = current_app_bundle_path() else {
        return;
    };
    let staged_app = updates_dir.join(&staged_ver_str).join(APP_BUNDLE_NAME);
    if !staged_app.is_dir() {
        return;
    }

    if state
        .handoff_launched
        .compare_exchange(false, true, AtomicOrdering::SeqCst, AtomicOrdering::SeqCst)
        .is_err()
    {
        return;
    }

    match spawn_install_handoff_script(
        &updates_dir,
        &target_app,
        &staged_app,
        &staged_ver_str,
        false,
    ) {
        Ok(()) => {
            log::info!("updater: launched silent install-on-quit handoff for v{staged_ver_str}");
        }
        Err(err) => {
            state.handoff_launched.store(false, AtomicOrdering::SeqCst);
            log::warn!("updater: install-on-quit skipped: {err}");
        }
    }
}

// ---------------------------------------------------------------------------
// Cache Usage Helpers
// ---------------------------------------------------------------------------

fn compute_dir_usage(dir: &Path) -> (u64, u64) {
    if !dir.exists() {
        return (0, 0);
    }
    let mut total_bytes: u64 = 0;
    let mut file_count: u64 = 0;
    let mut stack = vec![dir.to_path_buf()];

    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                file_count += 1;
            } else if meta.is_dir() {
                stack.push(path);
            } else {
                total_bytes = total_bytes.saturating_add(meta.len());
                file_count += 1;
            }
        }
    }

    (total_bytes, file_count)
}

// ---------------------------------------------------------------------------
// UTC ISO-8601 Time Formatting (no external chrono/time crate needed)
// ---------------------------------------------------------------------------

fn utc_now_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    unix_secs_to_iso8601(secs)
}

fn unix_secs_to_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil_from_days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

// ---------------------------------------------------------------------------
// Tauri IPC Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_app_update_state(state: State<'_, UpdaterState>) -> Result<AppUpdateSnapshot, CommandError> {
    Ok(state.snapshot())
}

#[tauri::command]
pub async fn set_update_channel(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    channel: UpdateChannel,
) -> Result<AppUpdateSnapshot, CommandError> {
    let _stage_guard = state.stage_lock.try_lock().map_err(|_| {
        CommandError::new(
            "UPDATE_BUSY",
            "更新包正在下载或安装中，请完成后再切换更新渠道",
        )
    })?;

    let state_clone = state.inner().clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        let mut guard = state_clone.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.apply_update_channel(channel)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("切换更新渠道任务失败: {e}")))?;

    log::info!("updater: update_channel set to {}", channel.as_str());
    emit_snapshot(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    manual: bool,
) -> Result<AppUpdateSnapshot, CommandError> {
    log::info!("updater: check_for_updates invoked (manual={manual})");
    Ok(perform_check(&app, state.inner(), manual).await)
}

#[tauri::command]
pub async fn set_auto_update_enabled(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    enabled: bool,
) -> Result<AppUpdateSnapshot, CommandError> {
    let state_clone = state.inner().clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        let mut guard = state_clone.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.persisted.auto_update_enabled = enabled;
        guard.persist();
        guard.to_snapshot()
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("保存更新设置任务失败: {e}")))?;
    log::info!("updater: auto_update_enabled set to {enabled}");
    emit_snapshot(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub fn sync_install_blockers(
    state: State<'_, UpdaterState>,
    has_unsaved_edits: bool,
    has_active_agent_turn: bool,
) -> Result<(), CommandError> {
    state
        .has_unsaved_edits
        .store(has_unsaved_edits, AtomicOrdering::SeqCst);
    state
        .has_active_agent_turn
        .store(has_active_agent_turn, AtomicOrdering::SeqCst);
    Ok(())
}

fn check_install_blockers(
    has_unsaved_edits: bool,
    has_active_agent_turn: bool,
    after_stage: bool,
) -> Result<(), CommandError> {
    if has_unsaved_edits && has_active_agent_turn {
        return Err(CommandError::new(
            "UPDATE_BLOCKED",
            if after_stage {
                "更新包已暂存就绪，但下载期间产生了未保存的文档修改与进行中的 AI 对话，请保存并等待结束后点击「立即重启更新」"
            } else {
                "当前存在未保存的文档修改与进行中的 AI 对话，请先保存文档并等待对话结束后再安装更新"
            },
        ));
    }
    if has_unsaved_edits {
        return Err(CommandError::new(
            "UPDATE_BLOCKED",
            if after_stage {
                "更新包已暂存就绪，但下载期间产生了未保存的文档修改，请先保存后再点击「立即重启更新」"
            } else {
                "当前存在未保存的文档修改，请先保存后再安装更新"
            },
        ));
    }
    if has_active_agent_turn {
        return Err(CommandError::new(
            "UPDATE_BLOCKED",
            if after_stage {
                "更新包已暂存就绪，但当前有正在进行的 AI 对话，请等待对话结束后再点击「立即重启更新」"
            } else {
                "当前有正在进行的 AI 对话，请等待对话结束或中止后再安装更新"
            },
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn install_available_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    has_unsaved_edits: bool,
    has_active_agent_turn: bool,
) -> Result<AppUpdateSnapshot, CommandError> {
    state
        .has_unsaved_edits
        .store(has_unsaved_edits, AtomicOrdering::SeqCst);
    state
        .has_active_agent_turn
        .store(has_active_agent_turn, AtomicOrdering::SeqCst);
    check_install_blockers(has_unsaved_edits, has_active_agent_turn, false)?;

    let (allows_app_updates, integrity_blocked, current_ver, active_channel, update, updates_dir) =
        {
            let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
            (
                guard.allows_app_updates,
                guard.integrity_blocked,
                guard.current_app_version(),
                guard.effective_update_channel(),
                guard.effective_available_update(),
                guard.updates_dir.clone(),
            )
        };

    if integrity_blocked {
        return Err(CommandError::new(
            "UPDATE_INTEGRITY_BLOCKED",
            "更新源存在校验冲突，已禁止安装此更新，请稍后重新检查更新",
        ));
    }

    if !allows_app_updates {
        return Err(CommandError::new(
            "UPDATE_NOT_ALLOWED",
            "当前为开发构建，不支持应用内自动安装更新",
        ));
    }

    let update = update.ok_or_else(|| {
        CommandError::new("NO_UPDATE_AVAILABLE", "当前没有可安装的新版本")
    })?;

    let target_ver = parse_cached_update_version(&update).ok_or_else(|| {
        CommandError::new(
            "INVALID_VERSION",
            format!("目标版本号无效: {}", update.version),
        )
    })?;
    if !is_version_eligible_for_channel(&target_ver, &current_ver, active_channel) {
        return Err(CommandError::new(
            "CHANNEL_MISMATCH",
            "当前待安装版本与所选更新渠道不匹配或无需升级，请重新检查更新",
        ));
    }

    let target_app = current_app_bundle_path().ok_or_else(|| {
        CommandError::new(
            "NOT_APP_BUNDLE",
            "当前未从 .app 应用包运行，无法自动覆盖安装更新",
        )
    })?;

    // Check parent directory writability before downloading
    check_target_bundle_writable(&target_app)
        .map_err(|msg| CommandError::new("TARGET_NOT_WRITABLE", msg))?;

    // Signal foreground progress visibility even if a background stage is finishing
    state
        .foreground_progress_active
        .store(true, AtomicOrdering::SeqCst);
    let _stage_guard = state.stage_lock.lock().await;

    let norm_version = target_ver.staged_id();
    let existing_staged_app = updates_dir.join(&norm_version).join(APP_BUNDLE_NAME);

    let staged_app = if existing_staged_app.is_dir() {
        {
            let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.install_progress = Some(UpdateInstallProgressInfo {
                phase: UpdateInstallPhase::Verifying,
                target_version: Some(norm_version.clone()),
                downloaded_bytes: update.asset_size,
                total_bytes: (update.asset_size > 0).then_some(update.asset_size),
                fraction: 1.0,
                message: Some("正在校验已暂存的更新包…".to_string()),
            });
            let snap = guard.to_snapshot();
            drop(guard);
            emit_snapshot(&app, &snap);
        }

        match verify_staged_app(&existing_staged_app, &target_ver).await {
            Ok(()) => existing_staged_app,
            Err(err) => {
                log::warn!("updater: existing staged app failed verification, re-downloading: {err}");
                let _ = fs::remove_dir_all(updates_dir.join(&norm_version));
                match download_and_stage_update(&app, state.inner(), &update, false).await {
                    Ok(path) => path,
                    Err(dl_err) => {
                        state
                            .foreground_progress_active
                            .store(false, AtomicOrdering::SeqCst);
                        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                        guard.install_progress = None;
                        guard.last_error = Some(dl_err.clone());
                        let snap = guard.to_snapshot();
                        drop(guard);
                        emit_snapshot(&app, &snap);
                        return Err(CommandError::new("UPDATE_STAGE_FAILED", dl_err));
                    }
                }
            }
        }
    } else {
        match download_and_stage_update(&app, state.inner(), &update, false).await {
            Ok(path) => path,
            Err(dl_err) => {
                state
                    .foreground_progress_active
                    .store(false, AtomicOrdering::SeqCst);
                let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.install_progress = None;
                guard.last_error = Some(dl_err.clone());
                let snap = guard.to_snapshot();
                drop(guard);
                emit_snapshot(&app, &snap);
                return Err(CommandError::new("UPDATE_STAGE_FAILED", dl_err));
            }
        }
    };

    // Recheck live unsaved-edit, active-agent, and integrity blockers right before exit
    let live_unsaved = state.has_unsaved_edits.load(AtomicOrdering::SeqCst);
    let live_agent = state.has_active_agent_turn.load(AtomicOrdering::SeqCst);
    if let Err(block_err) = check_install_blockers(live_unsaved, live_agent, true) {
        state
            .foreground_progress_active
            .store(false, AtomicOrdering::SeqCst);
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.install_progress = None;
        let snap = guard.to_snapshot();
        drop(guard);
        emit_snapshot(&app, &snap);
        return Err(block_err);
    }
    {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.integrity_blocked {
            drop(guard);
            state
                .foreground_progress_active
                .store(false, AtomicOrdering::SeqCst);
            return Err(CommandError::new(
                "UPDATE_INTEGRITY_BLOCKED",
                "更新源存在校验冲突，已中止安装",
            ));
        }
        let live_channel = guard.effective_update_channel();
        let live_current = guard.current_app_version();
        if !is_version_eligible_for_channel(&target_ver, &live_current, live_channel) {
            drop(guard);
            state
                .foreground_progress_active
                .store(false, AtomicOrdering::SeqCst);
            return Err(CommandError::new(
                "CHANNEL_MISMATCH",
                "更新渠道已变更，已中止安装不兼容的更新版本",
            ));
        }
    }

    // Enter installing phase and persist pending_relaunch_version
    let snapshot = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.persisted.pending_relaunch_version = Some(norm_version.clone());
        guard.persist();
        guard.install_progress = Some(UpdateInstallProgressInfo {
            phase: UpdateInstallPhase::Handoff,
            target_version: Some(norm_version.clone()),
            downloaded_bytes: update.asset_size,
            total_bytes: (update.asset_size > 0).then_some(update.asset_size),
            fraction: 1.0,
            message: Some(format!("正在重启并安装 BeRead v{norm_version}…")),
        });
        guard.last_error = None;
        guard.to_snapshot()
    };
    emit_snapshot(&app, &snapshot);

    state.handoff_launched.store(true, AtomicOrdering::SeqCst);
    if let Err(err) = spawn_install_handoff_script(
        &updates_dir,
        &target_app,
        &staged_app,
        &norm_version,
        true,
    ) {
        state.handoff_launched.store(false, AtomicOrdering::SeqCst);
        state
            .foreground_progress_active
            .store(false, AtomicOrdering::SeqCst);
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.persisted.pending_relaunch_version = None;
        guard.persist();
        guard.install_progress = None;
        guard.last_error = Some(err.clone());
        let fail_snap = guard.to_snapshot();
        drop(guard);
        emit_snapshot(&app, &fail_snap);
        return Err(CommandError::new("UPDATE_HANDOFF_FAILED", err));
    }

    log::info!("updater: detached install handoff launched for v{norm_version}; exiting app");
    app.exit(0);
    Ok(snapshot)
}

#[tauri::command]
pub async fn dismiss_whats_new(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    version: String,
) -> Result<AppUpdateSnapshot, CommandError> {
    let state_clone = state.inner().clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        let mut guard = state_clone.inner.lock().unwrap_or_else(|e| e.into_inner());
        let target = if version.trim().is_empty() {
            guard.current_version.clone()
        } else {
            version.trim().to_string()
        };
        guard.persisted.seen_whats_new_version = Some(target);
        guard.refresh_whats_new();
        guard.open_version_page_on_launch = false;
        if guard
            .install_progress
            .as_ref()
            .map(|p| p.phase == UpdateInstallPhase::Celebrating)
            .unwrap_or(false)
        {
            guard.install_progress = None;
        }
        guard.persist();
        guard.to_snapshot()
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("更新版本提示状态任务失败: {e}")))?;
    emit_snapshot(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub async fn get_update_cache_usage(
    state: State<'_, UpdaterState>,
) -> Result<StorageUsageInfo, CommandError> {
    let updates_dir = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.updates_dir.clone()
    };
    let busy = state.stage_lock.try_lock().is_err();
    let dir_for_task = updates_dir.clone();
    let (total_bytes, file_count) =
        tokio::task::spawn_blocking(move || compute_dir_usage(&dir_for_task))
            .await
            .map_err(|e| CommandError::new("TASK_ERROR", format!("统计更新缓存任务失败: {e}")))?;
    let (cleanable_bytes, cleanable_count) = if busy {
        (0, 0)
    } else {
        (total_bytes, file_count)
    };
    Ok(StorageUsageInfo {
        dir_path: updates_dir.to_string_lossy().to_string(),
        total_bytes,
        cleanable_bytes,
        file_count,
        cleanable_count,
    })
}

#[tauri::command]
pub async fn clear_update_cache(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<StorageUsageInfo, CommandError> {
    let _stage_guard = state.stage_lock.try_lock().map_err(|_| {
        CommandError::new(
            "UPDATE_BUSY",
            "更新包正在下载或校验中，请稍后再清理更新缓存",
        )
    })?;

    let updates_dir = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.updates_dir.clone()
    };

    let dir_for_task = updates_dir.clone();
    let (total_bytes, file_count) =
        tokio::task::spawn_blocking(move || -> Result<(u64, u64), CommandError> {
            if dir_for_task.exists() {
                let entries = fs::read_dir(&dir_for_task)
                    .map_err(|e| CommandError::io("读取更新缓存目录失败", e))?;
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        fs::remove_dir_all(&path)
                            .map_err(|e| CommandError::io("删除更新缓存目录失败", e))?;
                    } else {
                        fs::remove_file(&path)
                            .map_err(|e| CommandError::io("删除更新缓存文件失败", e))?;
                    }
                }
            }
            Ok(compute_dir_usage(&dir_for_task))
        })
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("清理更新缓存任务失败: {e}")))??;

    let snapshot = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.staged_version = None;
        guard.to_snapshot()
    };
    emit_snapshot(&app, &snapshot);

    Ok(StorageUsageInfo {
        dir_path: updates_dir.to_string_lossy().to_string(),
        total_bytes,
        cleanable_bytes: total_bytes,
        file_count,
        cleanable_count: file_count,
    })
}

#[tauri::command]
pub fn open_release_page(url: String) -> Result<(), CommandError> {
    let trimmed = url.trim();
    if !is_allowed_release_page_url(trimmed) {
        return Err(CommandError::new(
            "DISALLOWED_URL",
            format!("仅允许打开 {ALLOWED_GITHUB_REPO_PREFIX} 下的发布页面"),
        ));
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg(trimmed)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| CommandError::io("打开外部发布页面失败", e))?;
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| CommandError::io("打开外部发布页面失败", e))?;
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| CommandError::io("打开外部发布页面失败", e))?;
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_candidate_with_build(
        priority: usize,
        label: &str,
        version: &str,
        build: u64,
        sha256: &str,
        size: u64,
        is_static_feed: bool,
        download_url_override: Option<&str>,
    ) -> FeedCandidate {
        let parsed = AppVersion::parse(version)
            .expect("valid test version")
            .with_build(build);
        let tag_name = if build > 0 {
            format!("v{parsed}-b{build}")
        } else {
            format!("v{parsed}")
        };
        let download_url = download_url_override
            .map(str::to_string)
            .unwrap_or_else(|| {
                format!(
                    "https://github.com/elijah7x/beread/releases/download/{tag_name}/BeRead_{parsed}_aarch64.dmg"
                )
            });
        FeedCandidate {
            source_priority: priority,
            source_label: label.to_string(),
            is_static_feed,
            channel: parsed.update_channel().unwrap_or(UpdateChannel::Stable),
            parsed_version: parsed.clone(),
            info: AvailableUpdateInfo {
                version: parsed.to_string(),
                build,
                tag_name: tag_name.clone(),
                name: format!("BeRead {parsed}"),
                body: String::new(),
                published_at: None,
                release_url: format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/tag/{tag_name}"),
                asset_name: format!("BeRead_{parsed}_aarch64.dmg"),
                download_url: download_url.clone(),
                download_urls: vec![download_url],
                asset_size: size,
                sha256: Some(sha256.to_string()),
                prerelease: parsed.is_prerelease(),
                source: label.to_string(),
            },
        }
    }

    fn sample_candidate(
        priority: usize,
        label: &str,
        version: &str,
        sha256: &str,
        size: u64,
    ) -> FeedCandidate {
        sample_candidate_with_build(priority, label, version, 0, sha256, size, true, None)
    }

    #[test]
    fn total_ordering_matrix_channels_builds_and_lenient_segments() {
        // 4-tier total order: beta(0) < preview(1) < stable(2), prerelease_num, build.
        let ordered = [
            AppVersion::parse_strict("0.2.0-beta.1").unwrap().with_build(101),
            AppVersion::parse_strict("0.2.0-beta.2").unwrap().with_build(102),
            AppVersion::parse_strict("0.2.0-beta.11").unwrap().with_build(103),
            AppVersion::parse_strict("0.2.0-preview.1").unwrap().with_build(104),
            AppVersion::parse_strict("0.2.0-preview.2").unwrap().with_build(105),
            AppVersion::parse_strict("0.2.0").unwrap().with_build(106),
            AppVersion::parse_strict("0.2.0").unwrap().with_build(107),
            AppVersion::parse_strict("0.2.1-beta.1").unwrap().with_build(108),
        ];
        for pair in ordered.windows(2) {
            assert!(
                pair[0] < pair[1],
                "expected {:?} < {:?}",
                pair[0],
                pair[1]
            );
        }

        assert_eq!(ordered[0].channel_rank(), Some(0));
        assert_eq!(ordered[3].channel_rank(), Some(1));
        assert_eq!(ordered[5].channel_rank(), Some(2));
        assert_eq!(ordered[1].prerelease_num(), 2);
        assert_eq!(ordered[5].prerelease_num(), 0);

        // Lenient 2-segment and 4-segment local/historical versions + metadata ignoring.
        let v_two = AppVersion::parse("v0.6").unwrap();
        let v_three = AppVersion::parse("0.6.0").unwrap();
        let v_four_zero = AppVersion::parse("0.6.0.0").unwrap();
        let v_three_meta = AppVersion::parse("0.6.0+20261207").unwrap();
        let v_four = AppVersion::parse("0.6.0.1").unwrap();
        let v_next_patch = AppVersion::parse("0.6.1").unwrap();
        assert_eq!(v_two, v_three);
        assert_eq!(v_three, v_four_zero);
        assert_eq!(v_three, v_three_meta);
        assert_eq!(v_four_zero.to_string(), "0.6.0");
        assert!(v_three < v_four);
        assert!(v_four < v_next_patch);
        assert_eq!(v_four.to_string(), "0.6.0.1");

        // Lenient parser still handles legacy local -alpha / -rc / bare -beta / numeric prereleases < stable,
        // and never exposes an eligible remote update_channel().
        let v_num = AppVersion::parse("1.0.0-1").unwrap();
        let v_alpha = AppVersion::parse("v1.0.0-alpha").unwrap();
        let v_alpha1 = AppVersion::parse("1.0.0-alpha.1").unwrap();
        let v_bare_beta = AppVersion::parse("1.0.0-beta").unwrap();
        let v_rc1 = AppVersion::parse("1.0.0-rc.1").unwrap();
        let v_beta1 = AppVersion::parse("1.0.0-beta.1").unwrap();
        let v_stable = AppVersion::parse("1.0.0").unwrap();
        assert!(v_num < v_alpha);
        assert!(v_alpha < v_alpha1);
        assert!(v_alpha1 < v_bare_beta);
        assert!(v_bare_beta < v_rc1);
        assert!(v_rc1 < v_beta1);
        assert!(v_beta1 < v_stable);
        assert!(v_rc1.is_prerelease());
        assert_eq!(v_alpha1.update_channel(), None);
        assert_eq!(v_rc1.update_channel(), None);
        assert_eq!(v_bare_beta.update_channel(), None);
        assert!(!v_stable.is_prerelease());
    }

    #[test]
    fn strict_and_lenient_version_validation() {
        for bad_lenient in [
            "",
            "1",
            "1.2.3.4.5",
            "01.2.3",
            "1.02.3",
            "1.2.03",
            "1.2.3.01",
            "1.2.3-",
            "1.2.3-a..b",
            "1.2.3-beta.0",
            "1.2.3-preview.0",
            "1.2.3-beta.02",
            "1.2.3-preview.01",
            "1.2.3-alpha.01",
            "abc",
        ] {
            assert!(
                AppVersion::parse(bad_lenient).is_err(),
                "expected lenient parse error for {bad_lenient:?}"
            );
        }

        for bad_strict in [
            "",
            "1.2",
            "1.2.3.4",
            "v0.2.0",
            "V0.2.0",
            "0.2.0+20261207",
            "01.2.0",
            "0.02.0",
            "0.2.00",
            "0.2.0-alpha.1",
            "0.2.0-rc.1",
            "0.2.0-nightly.1",
            "0.2.0-beta",
            "0.2.0-beta.0",
            "0.2.0-beta.01",
            "0.2.0-preview",
            "0.2.0-preview.0",
            "0.2.0-preview.01",
            "0.2.0-Beta.1",
            "0.2.0-beta.1.2",
            " 0.2.0 ",
        ] {
            assert!(
                AppVersion::parse_strict(bad_strict).is_err(),
                "expected strict parse error for {bad_strict:?}"
            );
        }

        assert_eq!(
            AppVersion::parse_strict("0.2.0").unwrap().update_channel(),
            Some(UpdateChannel::Stable)
        );
        assert_eq!(
            AppVersion::parse_strict("0.2.0-preview.12")
                .unwrap()
                .update_channel(),
            Some(UpdateChannel::Preview)
        );
        assert_eq!(
            AppVersion::parse_strict("0.2.0-beta.4")
                .unwrap()
                .update_channel(),
            Some(UpdateChannel::Beta)
        );
    }

    #[test]
    fn update_channel_cumulative_inclusion_and_persistence() {
        assert!(UpdateChannel::Stable.includes(UpdateChannel::Stable));
        assert!(!UpdateChannel::Stable.includes(UpdateChannel::Preview));
        assert!(!UpdateChannel::Stable.includes(UpdateChannel::Beta));

        assert!(UpdateChannel::Preview.includes(UpdateChannel::Stable));
        assert!(UpdateChannel::Preview.includes(UpdateChannel::Preview));
        assert!(!UpdateChannel::Preview.includes(UpdateChannel::Beta));

        assert!(UpdateChannel::Beta.includes(UpdateChannel::Stable));
        assert!(UpdateChannel::Beta.includes(UpdateChannel::Preview));
        assert!(UpdateChannel::Beta.includes(UpdateChannel::Beta));

        assert!(UpdateChannel::Beta < UpdateChannel::Preview);
        assert!(UpdateChannel::Preview < UpdateChannel::Stable);

        // Legacy persisted JSON without `updateChannel` deserializes cleanly via #[serde(default)].
        let legacy: PersistedUpdaterState =
            serde_json::from_str(r#"{"autoUpdateEnabled":true}"#).unwrap();
        assert_eq!(legacy.update_channel, None);

        let with_channel: PersistedUpdaterState =
            serde_json::from_str(r#"{"autoUpdateEnabled":true,"updateChannel":"preview"}"#)
                .unwrap();
        assert_eq!(with_channel.update_channel, Some(UpdateChannel::Preview));
    }

    #[test]
    fn release_tag_parsing_and_same_version_repackage_comparison() {
        let legacy_stable = parse_release_tag("v0.2.0").unwrap();
        assert_eq!(legacy_stable.to_string(), "0.2.0");
        assert_eq!(legacy_stable.build, 0);
        assert_eq!(legacy_stable.update_channel(), Some(UpdateChannel::Stable));

        let build_104 = parse_release_tag("v0.2.0-b104").unwrap();
        let build_105 = parse_release_tag("v0.2.0-b105").unwrap();
        assert_eq!(build_104.to_string(), "0.2.0");
        assert_eq!(build_104.build, 104);
        assert_eq!(build_105.build, 105);
        assert!(legacy_stable < build_104);
        assert!(build_104 < build_105);

        let beta_tag = parse_release_tag("v0.2.0-beta.1-b101").unwrap();
        assert_eq!(beta_tag.to_string(), "0.2.0-beta.1");
        assert_eq!(beta_tag.build, 101);
        assert_eq!(beta_tag.update_channel(), Some(UpdateChannel::Beta));

        let legacy_beta = parse_release_tag("v0.2.0-beta.1").unwrap();
        assert_eq!(legacy_beta.build, 0);
        assert!(legacy_beta < beta_tag);

        let preview_tag = parse_release_tag("v0.2.0-preview.2-b110").unwrap();
        assert_eq!(preview_tag.to_string(), "0.2.0-preview.2");
        assert_eq!(preview_tag.build, 110);
        assert!(beta_tag < preview_tag);
        assert!(preview_tag < build_104);

        for bad_tag in [
            "0.2.0-b100",
            "V0.2.0-b100",
            "v0.2.0-b0",
            "v0.2.0-b01",
            "v0.2.0-b",
            "v0.2.0-rc.1-b100",
            "v0.2.0-alpha.1",
            "v0.2.0+meta-b100",
            "v0.2.0-b100-b200",
        ] {
            assert!(
                parse_release_tag(bad_tag).is_err(),
                "expected invalid tag error for {bad_tag:?}"
            );
        }
    }

    #[test]
    fn github_releases_symmetry_draft_and_repackage_selection() {
        assert!(GITHUB_RELEASES_API_URL.contains("per_page=50"));

        let mk_rel = |tag: &str, draft: bool, prerelease: bool, body: Option<&str>| GitHubRelease {
            tag_name: tag.to_string(),
            name: Some(format!("BeRead {tag}")),
            body: body.map(str::to_string),
            draft,
            prerelease,
            published_at: None,
            html_url: format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/tag/{tag}"),
            assets: vec![GitHubAsset {
                name: format!("BeRead_{tag}_aarch64.dmg"),
                browser_download_url: format!(
                    "https://github.com/elijah7x/beread/releases/download/{tag}/BeRead_{tag}_aarch64.dmg"
                ),
                size: 4096,
                digest: Some(format!("sha256:{}", "a".repeat(64))),
            }],
        };

        let releases = vec![
            // Draft release must be ignored even if highest version
            mk_rel("v0.9.0-b900", true, false, None),
            // Asymmetric: stable tag marked prerelease=true -> discarded
            mk_rel("v0.5.0-b500", false, true, None),
            // Asymmetric: beta tag marked prerelease=false -> discarded
            mk_rel("v0.4.0-beta.1-b400", false, false, None),
            // Non-standard -rc tag -> discarded
            mk_rel("v0.3.0-rc.1-b300", false, true, None),
            // Conflicting beread-meta build vs tag build -> discarded
            mk_rel(
                "v0.2.5-b250",
                false,
                false,
                Some(r#"<!-- beread-meta: {"build": 999} -->"#),
            ),
            // Valid stable builds (same marketing version repackage: b105 > b104)
            mk_rel("v0.2.0-b104", false, false, None),
            mk_rel(
                "v0.2.0-b105",
                false,
                false,
                Some(r#"<!-- beread-meta: {"build": 105} -->"#),
            ),
            // Valid preview & beta releases for 0.2.1
            mk_rel("v0.2.1-preview.1-b110", false, true, None),
            mk_rel("v0.2.1-beta.2-b109", false, true, None),
            mk_rel("v0.2.2-beta.1-b120", false, true, None),
        ];

        // Stable channel sees only valid stable releases and picks b105 repackage over b104.
        let (st_ver, st_ch, _, _) = select_github_release_candidate_for_arch(
            &releases,
            UpdateChannel::Stable,
            None,
            "aarch64",
        )
        .expect("stable candidate expected");
        assert_eq!(st_ver.to_string(), "0.2.0");
        assert_eq!(st_ver.build, 105);
        assert_eq!(st_ch, UpdateChannel::Stable);

        // Preview channel accepts stable + preview (skips 0.2.2-beta.1).
        let (pr_ver, pr_ch, _, _) = select_github_release_candidate_for_arch(
            &releases,
            UpdateChannel::Preview,
            None,
            "aarch64",
        )
        .expect("preview candidate expected");
        assert_eq!(pr_ver.to_string(), "0.2.1-preview.1");
        assert_eq!(pr_ver.build, 110);
        assert_eq!(pr_ch, UpdateChannel::Preview);

        // Beta channel accepts stable + preview + beta and picks highest (0.2.2-beta.1).
        let (be_ver, be_ch, _, _) = select_github_release_candidate_for_arch(
            &releases,
            UpdateChannel::Beta,
            None,
            "aarch64",
        )
        .expect("beta candidate expected");
        assert_eq!(be_ver.to_string(), "0.2.2-beta.1");
        assert_eq!(be_ver.build, 120);
        assert_eq!(be_ch, UpdateChannel::Beta);
    }

    #[test]
    fn static_feed_v2_and_v1_parsing_and_stable_only_enforcement() {
        // Probe order: updates-v2.json first, fallback to updates.json on HTTP 404.
        assert_eq!(
            static_feed_probe_urls("https://elijah7x.github.io/beread/updates-v2.json"),
            (
                "https://elijah7x.github.io/beread/updates-v2.json".to_string(),
                Some("https://elijah7x.github.io/beread/updates.json".to_string())
            )
        );
        assert_eq!(
            static_feed_probe_urls("https://elijah7x.github.io/beread/updates.json"),
            (
                "https://elijah7x.github.io/beread/updates-v2.json".to_string(),
                Some("https://elijah7x.github.io/beread/updates.json".to_string())
            )
        );

        let sha_v2 = "c".repeat(64);
        let feed_v2 = format!(
            r#"{{
              "schema_version": 2,
              "format": "beread-v2",
              "channel": "stable",
              "latest": {{
                "version": "0.2.0",
                "build": 111,
                "channel": "stable",
                "tag_name": "v0.2.0-b111",
                "prerelease": false,
                "assets": [
                  {{
                    "name": "BeRead_0.2.0_aarch64.dmg",
                    "platform": "macos",
                    "arch": "aarch64",
                    "size": 8192,
                    "sha256": "{sha_v2}",
                    "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_aarch64.dmg",
                    "download_urls": [
                      "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_aarch64.dmg"
                    ]
                  }}
                ]
              }},
              "releases": [
                {{
                  "version": "0.3.0-beta.1",
                  "build": 120,
                  "channel": "beta",
                  "tag_name": "v0.3.0-beta.1-b120",
                  "prerelease": true,
                  "assets": [
                    {{
                      "name": "BeRead_0.3.0-beta.1_aarch64.dmg",
                      "platform": "macos",
                      "arch": "aarch64",
                      "size": 8192,
                      "sha256": "{sha_v2}",
                      "download_url": "https://github.com/elijah7x/beread/releases/download/v0.3.0-beta.1-b120/BeRead_0.3.0-beta.1_aarch64.dmg"
                    }}
                  ]
                }}
              ]
            }}"#
        );

        let v2_pick = parse_feed_document_for_target(
            feed_v2.as_bytes(),
            0,
            "static-feed",
            None,
            "macos",
            "aarch64",
        )
        .unwrap()
        .expect("v2 stable entry expected");
        assert_eq!(v2_pick.parsed_version.to_string(), "0.2.0");
        assert_eq!(v2_pick.parsed_version.build, 111);
        assert_eq!(v2_pick.info.build, 111);
        assert_eq!(v2_pick.channel, UpdateChannel::Stable);
        assert_eq!(v2_pick.info.download_urls.len(), 1);

        // v1 fallback feed extracts build from download URL tag `v0.2.0-b111`.
        let feed_v1 = format!(
            r#"{{
              "schema_version": 1,
              "latest": {{
                "version": "0.2.0",
                "assets": [
                  {{
                    "name": "BeRead_0.2.0_aarch64.dmg",
                    "platform": "macos",
                    "arch": "aarch64",
                    "size": 8192,
                    "sha256": "{sha_v2}",
                    "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_aarch64.dmg"
                  }}
                ]
              }}
            }}"#
        );
        let v1_pick = parse_feed_document_for_target(
            feed_v1.as_bytes(),
            1,
            "static-feed",
            None,
            "macos",
            "aarch64",
        )
        .unwrap()
        .expect("v1 fallback entry expected");
        assert_eq!(v1_pick.parsed_version.build, 111);

        // flat-v1 static feed JSON (Stable-only) parses top-level fields cleanly.
        let flat_v1 = format!(
            r####"{{
              "schema_version": 1,
              "version": "0.2.5",
              "build": 125,
              "minimum_system_version": "13.0",
              "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.5-b125/BeRead_0.2.5_aarch64.dmg",
              "sha256": "{sha_v2}",
              "size": 16384,
              "notes": "### 简体中文\n#### 新功能\n- 扁平静态源支持",
              "published_at": "2026-12-08T00:00:00Z",
              "channel": "stable"
            }}"####
        );
        let flat_pick = parse_feed_document_for_target(
            flat_v1.as_bytes(),
            0,
            "static-feed",
            None,
            "macos",
            "aarch64",
        )
        .unwrap()
        .expect("flat-v1 stable entry expected");
        assert_eq!(flat_pick.parsed_version.to_string(), "0.2.5");
        assert_eq!(flat_pick.parsed_version.build, 125);
        assert_eq!(flat_pick.info.build, 125);
        assert_eq!(flat_pick.info.asset_size, 16384);
        assert_eq!(flat_pick.info.sha256.as_deref(), Some(sha_v2.as_str()));
        assert!(flat_pick.info.body.contains("扁平静态源支持"));
        assert_eq!(
            flat_pick.info.published_at.as_deref(),
            Some("2026-12-08T00:00:00Z")
        );
        assert_eq!(flat_pick.channel, UpdateChannel::Stable);

        // flat-v1 with prerelease version or non-stable channel is rejected.
        let flat_v1_beta = format!(
            r#"{{
              "schema_version": 1,
              "version": "0.2.6-beta.1",
              "build": 126,
              "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.6-beta.1-b126/BeRead_0.2.6-beta.1_aarch64.dmg",
              "sha256": "{sha_v2}",
              "size": 16384,
              "channel": "stable"
            }}"#
        );
        assert!(parse_feed_document_for_target(
            flat_v1_beta.as_bytes(),
            0,
            "static-feed",
            None,
            "macos",
            "aarch64",
        )
        .unwrap()
        .is_none());

        // Non-stable top-level channel on static feed is rejected.
        let non_stable_doc = format!(
            r#"{{
              "schema_version": 2,
              "channel": "preview",
              "latest": {{
                "version": "0.2.0",
                "build": 111,
                "assets": [
                  {{
                    "name": "BeRead_0.2.0_aarch64.dmg",
                    "platform": "macos",
                    "arch": "aarch64",
                    "size": 8192,
                    "sha256": "{sha_v2}",
                    "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_aarch64.dmg"
                  }}
                ]
              }}
            }}"#
        );
        assert!(parse_feed_document_for_target(
            non_stable_doc.as_bytes(),
            0,
            "static-feed",
            None,
            "macos",
            "aarch64"
        )
        .unwrap()
        .is_none());

        // Unsupported schema_version (0 or 3) returns an error.
        assert!(parse_feed_document_for_target(
            br#"{"schema_version": 3, "releases": []}"#,
            0,
            "static-feed",
            None,
            "macos",
            "aarch64"
        )
        .is_err());
    }

    #[test]
    fn feed_reconcile_rejects_sha256_and_size_conflicts() {
        let hash_a = "a".repeat(64);
        let hash_b = "b".repeat(64);

        // Matching highest (version, build) -> succeeds, picks highest priority, merges URLs.
        let ok = reconcile_feed_candidates(vec![
            sample_candidate_with_build(
                1,
                "mirror",
                "0.2.0",
                111,
                &hash_a,
                1024,
                true,
                Some("https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/mirror.dmg"),
            ),
            sample_candidate_with_build(
                0,
                "primary",
                "0.2.0",
                111,
                &hash_a,
                1024,
                true,
                Some("https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/primary.dmg"),
            ),
        ])
        .expect("matching hashes should succeed")
        .expect("should have winner");
        assert_eq!(ok.source_label, "primary");
        assert_eq!(ok.info.download_urls.len(), 2);

        // Conflicting sha256 for same (version, build) -> fail closed
        let sha_conflict = reconcile_feed_candidates(vec![
            sample_candidate_with_build(0, "primary", "0.2.0", 111, &hash_a, 1024, true, None),
            sample_candidate_with_build(1, "github", "0.2.0", 111, &hash_b, 1024, false, None),
        ]);
        assert!(matches!(
            sha_conflict,
            Err(FeedReconcileError::IntegrityConflict(_))
        ));

        // Conflicting size for same (version, build) -> fail closed
        let size_conflict = reconcile_feed_candidates(vec![
            sample_candidate_with_build(0, "primary", "0.2.0", 111, &hash_a, 1024, true, None),
            sample_candidate_with_build(1, "mirror", "0.2.0", 111, &hash_a, 2048, true, None),
        ]);
        assert!(matches!(
            size_conflict,
            Err(FeedReconcileError::IntegrityConflict(_))
        ));

        // Different builds of same marketing version -> newer build wins without conflict
        let repackage_wins = reconcile_feed_candidates(vec![
            sample_candidate_with_build(0, "primary", "0.2.0", 105, &hash_b, 4096, true, None),
            sample_candidate_with_build(1, "mirror", "0.2.0", 104, &hash_a, 1024, true, None),
        ])
        .expect("different builds should not conflict")
        .expect("should have winner");
        assert_eq!(repackage_wins.parsed_version.build, 105);

        // Fallback v1 static feed (build=0) conflicting with v2 (build=105) -> fail closed
        let v1_v2_conflict = reconcile_feed_candidates(vec![
            sample_candidate_with_build(0, "v2-primary", "0.2.0", 105, &hash_a, 1024, true, None),
            sample_candidate_with_build(1, "v1-mirror", "0.2.0", 0, &hash_b, 1024, true, None),
        ]);
        assert!(matches!(
            v1_v2_conflict,
            Err(FeedReconcileError::IntegrityConflict(_))
        ));

        // Stale mirror behind newer primary -> newer version wins without conflict
        let newer_wins = reconcile_feed_candidates(vec![
            sample_candidate(0, "primary", "0.3.0", &hash_b, 4096),
            sample_candidate(1, "mirror", "0.2.0", &hash_a, 1024),
        ])
        .expect("different versions should not conflict")
        .expect("should have winner");
        assert_eq!(newer_wins.info.version, "0.3.0");
    }

    #[test]
    fn url_allowlist_checks_feed_redirects_and_release_pages() {
        let official_dl =
            "https://github.com/elijah7x/beread/releases/download/v0.2.0/BeRead_0.2.0.dmg";
        assert!(is_allowed_feed_download_url(official_dl, None));

        // Disallow HTTP, wrong repo, traversal, arbitrary hosts
        assert!(!is_allowed_feed_download_url(
            "http://github.com/elijah7x/beread/releases/download/v0.2.0/BeRead.dmg",
            None
        ));
        assert!(!is_allowed_feed_download_url(
            "https://github.com/other/beread/releases/download/v0.2.0/BeRead.dmg",
            None
        ));
        assert!(!is_allowed_feed_download_url(
            "https://github.com/elijah7x/beread/releases/download/../../evil/BeRead.dmg",
            None
        ));
        assert!(!is_allowed_feed_download_url(
            "https://evil.example/BeRead.dmg",
            None
        ));

        // Custom feed same-origin HTTPS allowed; different host or HTTP rejected
        let custom_feed = "https://updates.example.com:8443/beread/updates.json";
        assert!(is_allowed_feed_download_url(
            "https://updates.example.com:8443/artifacts/BeRead.dmg",
            Some(custom_feed)
        ));
        assert!(!is_allowed_feed_download_url(
            "https://updates.example.com/artifacts/BeRead.dmg",
            Some(custom_feed)
        ));
        assert!(!is_allowed_feed_download_url(
            "http://updates.example.com:8443/artifacts/BeRead.dmg",
            Some(custom_feed)
        ));

        // Asset redirect allowlist
        let custom_origin = AllowedOrigin::from_https_url(custom_feed);
        assert!(is_allowed_asset_redirect_url(
            &Url::parse("https://objects.githubusercontent.com/github-production-release-asset/1").unwrap(),
            custom_origin.as_ref()
        ));
        assert!(is_allowed_asset_redirect_url(
            &Url::parse("https://release-assets.githubusercontent.com/item").unwrap(),
            custom_origin.as_ref()
        ));
        assert!(!is_allowed_asset_redirect_url(
            &Url::parse("https://raw.githubusercontent.com/elijah7x/beread/main/a.dmg").unwrap(),
            custom_origin.as_ref()
        ));

        // Release page allowlist
        assert!(is_allowed_release_page_url(
            "https://github.com/elijah7x/beread/releases/tag/v0.2.0"
        ));
        assert!(!is_allowed_release_page_url(
            "http://github.com/elijah7x/beread/releases/tag/v0.2.0"
        ));
        assert!(!is_allowed_release_page_url(
            "https://github.com/other/beread/releases/tag/v0.2.0"
        ));
        assert!(!is_allowed_release_page_url(
            "https://github.com@evil.example/elijah7x/beread/releases"
        ));
    }

    #[test]
    fn changelog_parsing_and_whats_new_range() {
        let embedded = parse_changelog(EMBEDDED_CHANGELOG);
        assert!(
            !embedded.is_empty(),
            "embedded CHANGELOG.md should contain at least 0.1.0"
        );
        assert_eq!(embedded[0].version, "0.1.0");
        assert_eq!(embedded[0].date.as_deref(), Some("2026-12-01"));
        assert!(!embedded[0].body.is_empty());

        let sample = r#"# Changelog

## Unreleased
- WIP item

## 0.3.0 - 2026-12-10
### 新功能
- 特性 C

## [0.2.0] - 2026-12-01
### 新功能
- 特性 B

## v0.1.0 (2026-11-24)
### 新功能
- 初始版本
"#;
        let entries = parse_changelog(sample);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].version, "0.3.0");
        assert_eq!(entries[0].date.as_deref(), Some("2026-12-10"));
        assert_eq!(entries[1].version, "0.2.0");
        assert_eq!(entries[1].date.as_deref(), Some("2026-12-01"));
        assert_eq!(entries[2].version, "0.1.0");
        assert_eq!(entries[2].date.as_deref(), Some("2026-11-24"));

        // First install (previous_version = None) -> no What's New
        assert!(build_whats_new(&entries, None, "0.3.0", Some("0.3.0")).is_none());

        // Upgrade 0.1.0 -> 0.3.0 includes 0.3.0 and 0.2.0, unread when seen < 0.3.0
        let whats_new =
            build_whats_new(&entries, Some("0.1.0"), "0.3.0", Some("0.1.0")).unwrap();
        assert_eq!(whats_new.from_version.as_deref(), Some("0.1.0"));
        assert_eq!(whats_new.to_version, "0.3.0");
        assert!(!whats_new.dismissed);
        let versions: Vec<&str> = whats_new
            .entries
            .iter()
            .map(|e| e.version.as_str())
            .collect();
        assert_eq!(versions, vec!["0.3.0", "0.2.0"]);

        // Dismissed once seen_whats_new_version == 0.3.0
        let dismissed =
            build_whats_new(&entries, Some("0.1.0"), "0.3.0", Some("0.3.0")).unwrap();
        assert!(dismissed.dismissed);
    }

    #[test]
    fn static_feed_selects_matching_arch_and_rejects_wrong_arch() {
        let arm_sha = "1".repeat(64);
        let intel_sha = "2".repeat(64);
        let feed_json = format!(
            r#"{{
              "schema_version": 1,
              "releases": [
                {{
                  "version": "0.2.0",
                  "tag_name": "v0.2.0",
                  "assets": [
                    {{
                      "name": "BeRead_0.2.0_aarch64.dmg",
                      "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.0/BeRead_0.2.0_aarch64.dmg",
                      "size": 1000,
                      "sha256": "{arm_sha}",
                      "platform": "macos",
                      "arch": "aarch64"
                    }},
                    {{
                      "name": "BeRead_0.2.0_x86_64.dmg",
                      "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.0/BeRead_0.2.0_x86_64.dmg",
                      "size": 2000,
                      "sha256": "{intel_sha}",
                      "platform": "macos",
                      "arch": "x86_64"
                    }}
                  ]
                }}
              ]
            }}"#
        );

        let arm_pick = parse_feed_document_for_target(
            feed_json.as_bytes(),
            0,
            "static-feed",
            None,
            "macos",
            "aarch64",
        )
        .unwrap()
        .expect("should select aarch64 asset");
        assert_eq!(arm_pick.info.asset_name, "BeRead_0.2.0_aarch64.dmg");
        assert_eq!(arm_pick.info.sha256.as_deref(), Some(arm_sha.as_str()));

        let intel_pick = parse_feed_document_for_target(
            feed_json.as_bytes(),
            0,
            "static-feed",
            None,
            "macos",
            "x86_64",
        )
        .unwrap()
        .expect("should select x86_64 asset");
        assert_eq!(intel_pick.info.asset_name, "BeRead_0.2.0_x86_64.dmg");
        assert_eq!(intel_pick.info.sha256.as_deref(), Some(intel_sha.as_str()));

        // Wrong-platform / wrong-arch only feed yields None
        let linux_pick = parse_feed_document_for_target(
            feed_json.as_bytes(),
            0,
            "static-feed",
            None,
            "linux",
            "x86_64",
        )
        .unwrap();
        assert!(linux_pick.is_none());
    }

    #[test]
    fn integrity_conflict_clears_cache_and_blocks_quit_install() {
        let tmp = tempfile::TempDir::new().unwrap();
        let updates_dir = tmp.path().join("Updates");
        let staged_dir = updates_dir.join("0.2.0").join(APP_BUNDLE_NAME);
        fs::create_dir_all(&staged_dir).unwrap();

        let mut inner = UpdaterInner {
            current_version: "0.1.0".to_string(),
            current_build: 0,
            edition: AppEdition::Release,
            allows_app_updates: true,
            integrity_blocked: false,
            check_status: UpdateCheckStatus::UpdateAvailable,
            last_error: None,
            preview_update_override: None,
            staged_version: Some("0.2.0".to_string()),
            install_progress: None,
            changelog_entries: Arc::new(Vec::new()),
            cached_whats_new: None,
            open_version_page_on_launch: false,
            persisted: PersistedUpdaterState {
                auto_update_enabled: true,
                cached_update: Some(sample_candidate(0, "p", "0.2.0", &"a".repeat(64), 1024).info),
                ..PersistedUpdaterState::default()
            },
            state_path: tmp.path().join("updater_state.json"),
            updates_dir: updates_dir.clone(),
        };

        apply_integrity_conflict_lockdown(&mut inner, "hash conflict".to_string());
        assert!(inner.integrity_blocked);
        assert!(inner.persisted.cached_update.is_none());
        assert!(inner.staged_version.is_none());
        assert!(!staged_dir.exists());
        assert!(!should_install_staged_on_quit(
            AppEdition::Release,
            true,
            inner.integrity_blocked
        ));
        assert!(!should_install_staged_on_quit(
            AppEdition::Release,
            false,
            false
        ));
        assert!(should_install_staged_on_quit(
            AppEdition::Release,
            true,
            false
        ));
        assert!(should_install_staged_on_quit(
            AppEdition::Preview,
            true,
            false
        ));
        assert!(!should_install_staged_on_quit(
            AppEdition::Dev,
            true,
            false
        ));
    }

    #[test]
    fn set_update_channel_enforces_non_downgrade_and_purges_incompatible_staged() {
        let tmp = tempfile::TempDir::new().unwrap();
        let updates_dir = tmp.path().join("Updates");
        let beta_staged = updates_dir.join("0.2.0-beta.2").join(APP_BUNDLE_NAME);
        fs::create_dir_all(&beta_staged).unwrap();

        let state_path = tmp.path().join("updater_state.json");
        let beta_update =
            sample_candidate_with_build(0, "github", "0.2.0-beta.2", 202, &"a".repeat(64), 2048, false, None)
                .info;

        let mut inner = UpdaterInner {
            current_version: "0.2.0-beta.1".to_string(),
            current_build: 201,
            edition: AppEdition::Preview,
            allows_app_updates: true,
            integrity_blocked: false,
            check_status: UpdateCheckStatus::UpdateAvailable,
            last_error: None,
            preview_update_override: None,
            staged_version: Some("0.2.0-beta.2".to_string()),
            install_progress: Some(UpdateInstallProgressInfo::ready("0.2.0-beta.2".to_string())),
            changelog_entries: Arc::new(Vec::new()),
            cached_whats_new: None,
            open_version_page_on_launch: false,
            persisted: PersistedUpdaterState {
                auto_update_enabled: true,
                update_channel: Some(UpdateChannel::Beta),
                cached_update: Some(beta_update),
                ..PersistedUpdaterState::default()
            },
            state_path: state_path.clone(),
            updates_dir: updates_dir.clone(),
        };

        // Switching from Beta -> Stable while running 0.2.0-beta.1 clears beta candidate and staged bundle.
        let snap = inner.apply_update_channel(UpdateChannel::Stable);
        assert_eq!(snap.update_channel, UpdateChannel::Stable);
        assert_eq!(snap.running_channel, UpdateChannel::Beta);
        assert_eq!(snap.current_build, 201);
        assert!(snap.available_update.is_none());
        assert!(snap.staged_version.is_none());
        assert_eq!(snap.check_status, UpdateCheckStatus::UpToDate);
        assert_eq!(snap.install_progress.phase, UpdateInstallPhase::Idle);
        assert!(!beta_staged.exists());

        // Persisted state file records the new channel.
        let reloaded = load_persisted_state(&state_path);
        assert_eq!(reloaded.update_channel, Some(UpdateChannel::Stable));

        // JSON snapshot serializes camelCase keys cleanly.
        let json = serde_json::to_value(&snap).unwrap();
        assert_eq!(json["updateChannel"], "stable");
        assert_eq!(json["runningChannel"], "beta");
        assert_eq!(json["currentBuild"], 201);

        // Graduation: a newer Stable candidate (0.2.0 > 0.2.0-beta.1) stays eligible when switching Preview -> Stable.
        let stable_staged = updates_dir.join("0.2.0").join(APP_BUNDLE_NAME);
        fs::create_dir_all(&stable_staged).unwrap();
        inner.persisted.update_channel = Some(UpdateChannel::Preview);
        inner.persisted.cached_update = Some(
            sample_candidate_with_build(0, "static", "0.2.0", 210, &"b".repeat(64), 4096, true, None)
                .info,
        );
        inner.staged_version = Some("0.2.0".to_string());
        inner.check_status = UpdateCheckStatus::UpdateAvailable;

        let grad_snap = inner.apply_update_channel(UpdateChannel::Stable);
        assert_eq!(grad_snap.update_channel, UpdateChannel::Stable);
        assert_eq!(
            grad_snap.available_update.as_ref().map(|u| u.version.as_str()),
            Some("0.2.0")
        );
        assert_eq!(
            grad_snap.available_update.as_ref().map(|u| u.build),
            Some(210)
        );
        assert_eq!(grad_snap.staged_version.as_deref(), Some("0.2.0"));
        assert!(stable_staged.exists());
    }

    #[test]
    fn staged_id_retains_build_for_same_marketing_version_updates_and_channel_race_is_rejected() {
        let tmp = tempfile::TempDir::new().unwrap();
        let updates_dir = tmp.path().join("Updates");
        let state_path = tmp.path().join("updater_state.json");

        // Running 0.2.0 build 104 with staged 0.2.0-b105 (build 105) and stale 0.2.0-b104:
        let current_104 = AppVersion::parse_strict("0.2.0").unwrap().with_build(104);
        let target_105 = AppVersion::parse_strict("0.2.0").unwrap().with_build(105);
        assert_eq!(target_105.staged_id(), "0.2.0-b105");

        fs::create_dir_all(updates_dir.join("0.2.0-b104").join(APP_BUNDLE_NAME)).unwrap();
        fs::create_dir_all(updates_dir.join("0.2.0-b105").join(APP_BUNDLE_NAME)).unwrap();

        let detected =
            detect_staged_version_for_channel(&updates_dir, &current_104, UpdateChannel::Stable);
        assert_eq!(detected.as_deref(), Some("0.2.0-b105"));
        assert!(is_staged_identifier_eligible(
            "0.2.0-b105",
            &current_104,
            UpdateChannel::Stable
        ));
        assert!(!is_staged_identifier_eligible(
            "0.2.0-b104",
            &current_104,
            UpdateChannel::Stable
        ));
        assert!(!is_staged_identifier_eligible(
            "0.2.0",
            &current_104,
            UpdateChannel::Stable
        ));

        // Simulate in-flight Beta check finishing AFTER user switched Beta -> Stable:
        let beta_cand = sample_candidate_with_build(
            0,
            "github",
            "0.2.0-beta.2",
            202,
            &"c".repeat(64),
            2048,
            false,
            None,
        );
        let mut inner = UpdaterInner {
            current_version: "0.1.0".to_string(),
            current_build: 100,
            edition: AppEdition::Release,
            allows_app_updates: true,
            integrity_blocked: false,
            check_status: UpdateCheckStatus::Checking,
            last_error: None,
            preview_update_override: None,
            staged_version: None,
            install_progress: None,
            changelog_entries: Arc::new(Vec::new()),
            cached_whats_new: None,
            open_version_page_on_launch: false,
            persisted: PersistedUpdaterState {
                auto_update_enabled: true,
                update_channel: Some(UpdateChannel::Beta),
                ..PersistedUpdaterState::default()
            },
            state_path,
            updates_dir,
        };

        // User switches to Stable while Beta check HTTP request is still in flight
        inner.apply_update_channel(UpdateChannel::Stable);
        let post_check_snap = commit_check_candidates(
            &mut inner,
            vec![beta_cand],
            None,
            None,
            true,
            "2026-12-08T08:00:00Z".to_string(),
        );
        assert_eq!(post_check_snap.update_channel, UpdateChannel::Stable);
        assert!(post_check_snap.available_update.is_none());
        assert_eq!(post_check_snap.check_status, UpdateCheckStatus::UpToDate);
    }
}
