//! In-app update engine backed by `tauri-plugin-updater` (Minisign-verified),
//! supporting BeRead's 3-channel cumulative release model, per-build versioning,
//! background staging, install-on-quit, and embedded `CHANGELOG.md` What's New.

use crate::CommandError;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::fmt::{self, Write as FmtWrite};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
#[cfg(target_os = "macos")]
use std::sync::OnceLock;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State, Url};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{sleep, Duration, Instant};

const EMBEDDED_CHANGELOG: &str = include_str!("../../CHANGELOG.md");

const ALLOWED_GITHUB_REPO_PREFIX: &str = "https://github.com/elijah7x/beread/";
const UPDATER_STATE_FILE: &str = "updater_state.json";
const UPDATES_DIR_NAME: &str = "Updates";
const STAGED_ARCHIVE_NAME: &str = "update.tar.gz";
const UPDATER_EVENT_NAME: &str = "updater:state-changed";

const ENV_PREVIEW_UPDATE: &str = "BEREAD_PREVIEW_UPDATE";
const ENV_UPDATE_FEED_URL: &str = "BEREAD_UPDATE_FEED_URL";

const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const BACKGROUND_INITIAL_DELAY: Duration = Duration::from_secs(8);
const BACKGROUND_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const PROGRESS_EMIT_MIN_DELTA: f64 = 0.01;

const STABLE_ENDPOINTS: &[&str] = &[
    "https://elijah7x.github.io/beread/latest.json",
    "https://github.com/elijah7x/beread/releases/latest/download/latest.json",
    "https://raw.githubusercontent.com/elijah7x/beread/gh-pages/latest.json",
];
const PREVIEW_ENDPOINTS: &[&str] = &[
    "https://elijah7x.github.io/beread/latest-preview.json",
    "https://raw.githubusercontent.com/elijah7x/beread/gh-pages/latest-preview.json",
];
const BETA_ENDPOINTS: &[&str] = &[
    "https://elijah7x.github.io/beread/latest-beta.json",
    "https://raw.githubusercontent.com/elijah7x/beread/gh-pages/latest-beta.json",
];

// ---------------------------------------------------------------------------
// Update Channels & 4-Tier Total-Order Version Model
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

    /// Cumulative subscription: Stable={Stable}, Preview={Stable,Preview}, Beta={Stable,Preview,Beta}.
    pub fn includes(self, candidate: UpdateChannel) -> bool {
        candidate.rank() >= self.rank()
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
    LegacyPrerelease(Vec<PrereleaseIdent>),
    Beta(u64),
    Preview(u64),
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
}

impl Ord for VersionChannel {
    fn cmp(&self, other: &Self) -> Ordering {
        self.sort_tier().cmp(&other.sort_tier()).then_with(|| match (self, other) {
            (Self::Beta(a), Self::Beta(b)) | (Self::Preview(a), Self::Preview(b)) => a.cmp(b),
            (Self::LegacyPrerelease(a), Self::LegacyPrerelease(b)) => a.cmp(b),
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
        Self { major, minor, patch, extra4: 0, channel: VersionChannel::Stable, build: 0 }
    }

    pub fn with_build(mut self, build: u64) -> Self {
        self.build = build;
        self
    }

    pub fn staged_id(&self) -> String {
        if self.build > 0 { format!("{self}-b{}", self.build) } else { self.to_string() }
    }

    /// Strict validation for remote releases: ONLY `X.Y.Z`, `X.Y.Z-preview.N`, `X.Y.Z-beta.N` (N >= 1).
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        if raw.is_empty() || raw != raw.trim() || raw.contains('+') {
            return Err(format!("严格版本号格式无效: {raw}"));
        }
        let (core, pre_part) = raw.split_once('-').map_or((raw, None), |(c, p)| (c, Some(p)));
        let segs: Vec<&str> = core.split('.').collect();
        if segs.len() != 3 {
            return Err(format!("严格版本号仅允许 3 段数字: {raw}"));
        }
        let channel = match pre_part {
            None => VersionChannel::Stable,
            Some(pre) => parse_canonical_prerelease(pre, raw)?,
        };
        Ok(Self {
            major: parse_semver_num(segs[0], raw)?,
            minor: parse_semver_num(segs[1], raw)?,
            patch: parse_semver_num(segs[2], raw)?,
            extra4: 0,
            channel,
            build: 0,
        })
    }

    /// Lenient parser for local/historical strings (`updater_state.json`, `CHANGELOG.md`, package version).
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        let without_v = trimmed.strip_prefix(['v', 'V']).unwrap_or(trimmed);
        if without_v.is_empty() {
            return Err("版本号为空".to_string());
        }
        let without_build = without_v.split('+').next().unwrap_or(without_v);
        let (core, pre_part) =
            without_build.split_once('-').map_or((without_build, None), |(c, p)| (c, Some(p)));
        let segs: Vec<&str> = core.split('.').collect();
        let (major, minor, patch, extra4) = match segs.as_slice() {
            [a, b] => (parse_semver_num(a, raw)?, parse_semver_num(b, raw)?, 0, 0),
            [a, b, c] => (parse_semver_num(a, raw)?, parse_semver_num(b, raw)?, parse_semver_num(c, raw)?, 0),
            [a, b, c, d] => (
                parse_semver_num(a, raw)?,
                parse_semver_num(b, raw)?,
                parse_semver_num(c, raw)?,
                parse_semver_num(d, raw)?,
            ),
            _ => return Err(format!("无效版本号: {raw}")),
        };
        let channel = match pre_part {
            None => VersionChannel::Stable,
            Some(pre) => parse_canonical_prerelease(pre, raw).or_else(|_| parse_legacy_prerelease(pre, raw))?,
        };
        Ok(Self { major, minor, patch, extra4, channel, build: 0 })
    }

    pub fn is_prerelease(&self) -> bool {
        !matches!(self.channel, VersionChannel::Stable)
    }

    pub fn update_channel(&self) -> Option<UpdateChannel> {
        self.channel.update_channel()
    }

    pub fn same_marketing_version(&self, other: &Self) -> bool {
        (self.major, self.minor, self.patch, self.extra4, &self.channel)
            == (other.major, other.minor, other.patch, other.extra4, &other.channel)
    }
}

impl Ord for AppVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch, self.extra4, &self.channel, self.build).cmp(&(
            other.major,
            other.minor,
            other.patch,
            other.extra4,
            &other.channel,
            other.build,
        ))
    }
}

impl PartialOrd for AppVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for AppVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if self.extra4 > 0 {
            write!(f, ".{}", self.extra4)?;
        }
        match &self.channel {
            VersionChannel::Stable => Ok(()),
            VersionChannel::Preview(n) => write!(f, "-preview.{n}"),
            VersionChannel::Beta(n) => write!(f, "-beta.{n}"),
            VersionChannel::LegacyPrerelease(idents) if !idents.is_empty() => {
                f.write_char('-')?;
                for (i, id) in idents.iter().enumerate() {
                    if i > 0 {
                        f.write_char('.')?;
                    }
                    write!(f, "{id}")?;
                }
                Ok(())
            }
            VersionChannel::LegacyPrerelease(_) => Ok(()),
        }
    }
}

fn parse_semver_num(seg: &str, raw: &str) -> Result<u64, String> {
    if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("无效版本号: {raw}"));
    }
    if seg.len() > 1 && seg.starts_with('0') {
        return Err(format!("版本号不允许前导零: {raw}"));
    }
    seg.parse::<u64>().map_err(|_| format!("无效版本号数值: {raw}"))
}

fn parse_positive_num(seg: &str, raw: &str) -> Result<u64, String> {
    let n = parse_semver_num(seg, raw)?;
    if n == 0 {
        return Err(format!("序号/构建号必须大于等于 1: {raw}"));
    }
    Ok(n)
}

fn parse_canonical_prerelease(pre: &str, raw: &str) -> Result<VersionChannel, String> {
    let parts: Vec<&str> = pre.split('.').collect();
    let [label, num_str] = parts.as_slice() else {
        return Err(format!("规范预发布版本仅允许单个序号段: {raw}"));
    };
    let num = parse_positive_num(num_str, raw)?;
    match *label {
        "beta" => Ok(VersionChannel::Beta(num)),
        "preview" => Ok(VersionChannel::Preview(num)),
        _ => Err(format!("不支持的预发布渠道标识 '{label}': {raw}")),
    }
}

fn parse_legacy_prerelease(pre: &str, raw: &str) -> Result<VersionChannel, String> {
    if pre.is_empty() {
        return Err(format!("无效预发布版本标识: {raw}"));
    }
    let segments: Vec<&str> = pre.split('.').collect();
    if segments.len() == 2
        && matches!(segments[0], "beta" | "preview")
        && !segments[1].is_empty()
        && segments[1].bytes().all(|b| b.is_ascii_digit())
    {
        parse_positive_num(segments[1], raw)?;
    }
    let mut idents = Vec::with_capacity(segments.len());
    for seg in segments {
        if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(format!("无效预发布版本标识: {raw}"));
        }
        if seg.bytes().all(|b| b.is_ascii_digit()) {
            idents.push(PrereleaseIdent::Numeric(parse_semver_num(seg, raw)?));
        } else {
            idents.push(PrereleaseIdent::AlphaNumeric(seg.to_string()));
        }
    }
    Ok(VersionChannel::LegacyPrerelease(idents))
}

/// Parses canonical `v<version>-b<build>` or legacy `v<version>` (build = 0).
pub fn parse_release_tag(tag: &str) -> Result<AppVersion, String> {
    let rest = tag.strip_prefix('v').ok_or_else(|| format!("发布标签必须以小写 v 开头: {tag}"))?;
    if let Some((ver_part, build_part)) = rest.rsplit_once("-b") {
        if !build_part.is_empty() && build_part.bytes().all(|b| b.is_ascii_digit()) {
            let build = parse_positive_num(build_part, tag)?;
            return Ok(AppVersion::parse_strict(ver_part)?.with_build(build));
        }
    }
    Ok(AppVersion::parse_strict(rest)?.with_build(0))
}

fn parse_staged_identifier(raw: &str) -> Result<AppVersion, String> {
    let trimmed = raw.trim();
    let without_v = trimmed.strip_prefix(['v', 'V']).unwrap_or(trimmed);
    parse_release_tag(&format!("v{without_v}")).or_else(|_| AppVersion::parse(trimmed))
}

fn is_version_eligible_for_channel(
    candidate: &AppVersion,
    current_ver: &AppVersion,
    channel: UpdateChannel,
) -> bool {
    *candidate > *current_ver && candidate.update_channel().is_some_and(|ch| channel.includes(ch))
}

fn is_staged_identifier_eligible(s: &str, cur: &AppVersion, ch: UpdateChannel) -> bool {
    parse_staged_identifier(s).is_ok_and(|v| is_version_eligible_for_channel(&v, cur, ch))
}

fn is_cached_update_eligible(info: &AvailableUpdateInfo, cur: &AppVersion, ch: UpdateChannel) -> bool {
    parse_cached_update_version(info).is_some_and(|v| is_version_eligible_for_channel(&v, cur, ch))
}

fn current_app_build() -> u64 {
    option_env!("BEREAD_BUILD_NUMBER").and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Public IPC DTOs (camelCase — exact match to src/types.ts)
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
    Downloading,
    Verifying,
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
    #[serde(default)]
    pub tag_name: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub release_url: String,
    #[serde(default)]
    pub asset_name: String,
    #[serde(default)]
    pub download_url: String,
    #[serde(default)]
    pub asset_size: Option<u64>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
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
    fn simple(phase: UpdateInstallPhase, target_version: Option<String>, fraction: f64, message: Option<String>) -> Self {
        Self { phase, target_version, downloaded_bytes: 0, total_bytes: None, fraction, message }
    }

    fn with_bytes(
        phase: UpdateInstallPhase,
        target_version: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        fraction: f64,
        message: String,
    ) -> Self {
        Self { phase, target_version: Some(target_version), downloaded_bytes, total_bytes, fraction, message: Some(message) }
    }

    fn idle() -> Self {
        Self::simple(UpdateInstallPhase::Idle, None, 0.0, None)
    }

    fn ready(version: String) -> Self {
        Self::simple(UpdateInstallPhase::Ready, Some(version), 1.0, Some("更新包已就绪，重启后立即安装".to_string()))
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
    pub whats_new: Option<WhatsNewInfo>,
    pub changelog_entries: Vec<WhatsNewEntry>,
    pub open_version_page_on_launch: bool,
}

pub use crate::chat_sessions::StorageUsageInfo;

// ---------------------------------------------------------------------------
// Persisted State & Runtime State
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
    #[serde(default, alias = "lastKnownVersion")]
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
    check_status: UpdateCheckStatus,
    last_error: Option<String>,
    preview_update_override: Option<AvailableUpdateInfo>,
    staged_version: Option<String>,
    install_progress: Option<UpdateInstallProgressInfo>,
    changelog_entries: Vec<WhatsNewEntry>,
    cached_whats_new: Option<WhatsNewInfo>,
    open_version_page_on_launch: bool,
    persisted: PersistedUpdaterState,
    state_path: PathBuf,
    updates_dir: PathBuf,
}

#[derive(Clone)]
pub struct UpdaterState {
    inner: Arc<Mutex<UpdaterInner>>,
    active_update: Arc<Mutex<Option<(String, Update)>>>,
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
    fn lock_inner(&self) -> MutexGuard<'_, UpdaterInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_active_update(&self, value: Option<(String, Update)>) {
        *self.active_update.lock().unwrap_or_else(|e| e.into_inner()) = value;
    }

    fn get_active_update(&self) -> Option<(String, Update)> {
        self.active_update.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn get_active_update_matching(&self, staged_id: &str) -> Option<Update> {
        self.active_update
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .and_then(|(id, u)| (id == staged_id).then(|| u.clone()))
    }

    fn clear_active_update_if_ineligible(&self, current_ver: &AppVersion, channel: UpdateChannel) {
        let mut guard = self.active_update.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|(id, _)| !is_staged_identifier_eligible(id, current_ver, channel)) {
            *guard = None;
        }
    }

    fn update_and_emit(&self, app: &AppHandle, f: impl FnOnce(&mut UpdaterInner)) -> AppUpdateSnapshot {
        let snap = {
            let mut guard = self.lock_inner();
            f(&mut guard);
            guard.to_snapshot()
        };
        emit_snapshot(app, &snap);
        snap
    }

    pub fn new() -> Self {
        let current_version_str = env!("CARGO_PKG_VERSION").to_string();
        let current_build = current_app_build();
        let current_ver = AppVersion::parse(&current_version_str)
            .unwrap_or_else(|_| AppVersion::new_stable(0, 1, 0))
            .with_build(current_build);

        let edition = detect_edition(&current_ver);
        let default_channel = current_ver.update_channel().unwrap_or(UpdateChannel::Stable);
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

        match persisted.last_installed_version.clone() {
            None => {
                persisted.last_installed_version = Some(current_version_str.clone());
                persisted.seen_whats_new_version = Some(current_version_str.clone());
                dirty = true;
            }
            Some(prev) if prev != current_version_str => {
                if AppVersion::parse(&prev).is_ok_and(|pv| current_ver > pv) {
                    persisted.previous_version = Some(prev);
                } else {
                    persisted.seen_whats_new_version = Some(current_version_str.clone());
                }
                persisted.last_installed_version = Some(current_version_str.clone());
                dirty = true;
            }
            Some(_) => {}
        }

        if persisted.cached_update.as_ref().is_some_and(|c| !is_cached_update_eligible(c, &current_ver, effective_channel)) {
            persisted.cached_update = None;
            dirty = true;
        }

        let mut startup_last_error = None;
        let (install_progress, open_version_page_on_launch) =
            if let Some(pending) = persisted.pending_relaunch_version.take() {
                dirty = true;
                let matches = parse_staged_identifier(&pending).map_or_else(
                    |_| pending == current_version_str,
                    |v| {
                        v.same_marketing_version(&current_ver)
                            && (v.build == 0 || current_ver.build == 0 || v.build == current_ver.build)
                    },
                );
                if matches {
                    (
                        Some(UpdateInstallProgressInfo::simple(
                            UpdateInstallPhase::Celebrating,
                            Some(current_version_str.clone()),
                            1.0,
                            Some(format!("已成功更新至 v{current_version_str}")),
                        )),
                        true,
                    )
                } else {
                    let msg = "上次更新未能完成，请稍后重试".to_string();
                    startup_last_error = Some(msg.clone());
                    (
                        Some(UpdateInstallProgressInfo::simple(
                            UpdateInstallPhase::Failed,
                            Some(pending),
                            0.0,
                            Some(msg),
                        )),
                        true,
                    )
                }
            } else {
                (None, false)
            };

        if dirty {
            if let Err(err) = save_persisted_state(&state_path, &persisted) {
                log::warn!("updater: failed to persist initial state: {err}");
            }
        }

        let changelog_entries = parse_changelog(EMBEDDED_CHANGELOG);
        let cached_whats_new = build_whats_new(
            &changelog_entries,
            persisted.previous_version.as_deref(),
            &current_version_str,
            persisted.seen_whats_new_version.as_deref(),
        );
        let preview_update_override = if edition == AppEdition::Dev && custom_endpoint_url().is_none() {
            preview_env.as_deref().and_then(|v| build_preview_override(v, &current_ver))
        } else {
            None
        };
        let check_status = if preview_update_override.is_some() || persisted.cached_update.is_some() {
            UpdateCheckStatus::UpdateAvailable
        } else if persisted.last_checked_at.is_some() {
            UpdateCheckStatus::UpToDate
        } else {
            UpdateCheckStatus::NeverChecked
        };

        Self {
            inner: Arc::new(Mutex::new(UpdaterInner {
                current_version: current_version_str,
                current_build,
                edition,
                allows_app_updates,
                check_status,
                last_error: startup_last_error,
                preview_update_override,
                staged_version: None,
                install_progress,
                changelog_entries,
                cached_whats_new,
                open_version_page_on_launch,
                persisted,
                state_path,
                updates_dir,
            })),
            active_update: Arc::new(Mutex::new(None)),
            check_lock: Arc::new(AsyncMutex::new(())),
            stage_lock: Arc::new(AsyncMutex::new(())),
            handoff_launched: Arc::new(AtomicBool::new(false)),
            foreground_progress_active: Arc::new(AtomicBool::new(false)),
            has_unsaved_edits: Arc::new(AtomicBool::new(false)),
            has_active_agent_turn: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn snapshot(&self) -> AppUpdateSnapshot {
        self.lock_inner().to_snapshot()
    }
}

impl UpdaterInner {
    fn current_app_version(&self) -> AppVersion {
        AppVersion::parse(&self.current_version)
            .unwrap_or_else(|_| AppVersion::new_stable(0, 1, 0))
            .with_build(self.current_build)
    }

    fn running_channel(&self) -> UpdateChannel {
        self.current_app_version().update_channel().unwrap_or(UpdateChannel::Stable)
    }

    fn effective_update_channel(&self) -> UpdateChannel {
        self.persisted.update_channel.unwrap_or_else(|| self.running_channel())
    }

    fn apply_update_channel(&mut self, channel: UpdateChannel) -> AppUpdateSnapshot {
        self.persisted.update_channel = Some(channel);
        let current_ver = self.current_app_version();

        let mut cleared_candidate = false;
        for slot in [&mut self.persisted.cached_update, &mut self.preview_update_override] {
            if slot.as_ref().is_some_and(|u| !is_cached_update_eligible(u, &current_ver, channel)) {
                *slot = None;
                cleared_candidate = true;
            }
        }
        if self
            .persisted
            .pending_relaunch_version
            .as_deref()
            .is_some_and(|p| !is_staged_identifier_eligible(p, &current_ver, channel))
        {
            self.persisted.pending_relaunch_version = None;
        }

        let purged = purge_incompatible_staged_artifacts(&self.updates_dir, &current_ver, channel);
        let next_staged = detect_staged_version_for_channel(&self.updates_dir, &current_ver, channel);
        let staged_cleared = self.staged_version.is_some() && next_staged != self.staged_version;
        self.staged_version = next_staged;

        if (purged || staged_cleared || cleared_candidate)
            && self.staged_version.is_none()
            && self.install_progress.as_ref().is_some_and(|p| {
                matches!(p.phase, UpdateInstallPhase::Ready | UpdateInstallPhase::Failed)
            })
        {
            self.install_progress = None;
        }
        if self.effective_available_update().is_none()
            && (cleared_candidate || purged || staged_cleared || self.check_status == UpdateCheckStatus::UpdateAvailable)
        {
            self.check_status = UpdateCheckStatus::UpToDate;
            self.last_error = None;
        }

        self.persist();
        self.to_snapshot()
    }

    fn effective_available_update(&self) -> Option<AvailableUpdateInfo> {
        self.persisted.cached_update.clone().or_else(|| self.preview_update_override.clone())
    }

    fn refresh_whats_new(&mut self) {
        self.cached_whats_new = build_whats_new(
            &self.changelog_entries,
            self.persisted.previous_version.as_deref(),
            &self.current_version,
            self.persisted.seen_whats_new_version.as_deref(),
        );
    }

    fn to_snapshot(&self) -> AppUpdateSnapshot {
        let install_progress = self.install_progress.clone().unwrap_or_else(|| {
            self.staged_version
                .clone()
                .map_or_else(UpdateInstallProgressInfo::idle, UpdateInstallProgressInfo::ready)
        });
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
            changelog_entries: self.changelog_entries.clone(),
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
    std::env::var(key).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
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
    let asset_name = format!("BeRead_{version}_aarch64.app.tar.gz");
    Some(AvailableUpdateInfo {
        version: version.clone(),
        build: parsed.build,
        tag_name: tag_name.clone(),
        name: format!("BeRead {version}"),
        body: format!("### 联调预览版本\n- 通过环境变量 `{ENV_PREVIEW_UPDATE}={version}` 注入的测试更新。"),
        published_at: Some(utc_now_iso8601()),
        release_url: format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/tag/{tag_name}"),
        asset_name: asset_name.clone(),
        download_url: format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/download/{tag_name}/{asset_name}"),
        asset_size: None,
        sha256: None,
        prerelease: parsed.is_prerelease(),
        source: "preview-env".to_string(),
    })
}

fn emit_snapshot(app: &AppHandle, snapshot: &AppUpdateSnapshot) {
    if let Err(err) = app.emit(UPDATER_EVENT_NAME, snapshot) {
        log::debug!("updater: failed to emit {UPDATER_EVENT_NAME}: {err}");
    }
}

// ---------------------------------------------------------------------------
// File Persistence & Staging Directory Helpers
// ---------------------------------------------------------------------------

fn load_persisted_state(path: &Path) -> PersistedUpdaterState {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| {
            serde_json::from_str(&s)
                .map_err(|e| log::warn!("updater: failed to parse updater_state.json: {e}"))
                .ok()
        })
        .unwrap_or_default()
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!("无效更新目录路径: {}", dir.display()));
        }
    } else {
        if let Some(parent) = dir.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建更新目录父路径失败: {e}"))?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            if let Err(e) = fs::DirBuilder::new().mode(0o700).create(dir) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(format!("创建更新目录失败: {e}"));
                }
            }
        }
        #[cfg(not(unix))]
        fs::create_dir_all(dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
    }
    let meta = fs::symlink_metadata(dir).map_err(|e| format!("读取更新目录元数据失败: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!("更新目录校验失败: {}", dir.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("设置更新目录权限失败: {e}"))?;
    }
    Ok(())
}

fn write_file_atomic_mode(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    use std::io::Write as IoWrite;
    let parent = path.parent().ok_or_else(|| format!("无法确定目标文件目录: {}", path.display()))?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let tmp = parent.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4()));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;

    let res: Result<(), String> = (|| {
        let mut f = opts.open(&tmp).map_err(|e| format!("创建临时文件失败: {e}"))?;
        f.write_all(bytes).map_err(|e| format!("写入临时文件失败: {e}"))?;
        f.sync_all().map_err(|e| format!("同步临时文件失败: {e}"))?;
        drop(f);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))
                .map_err(|e| format!("设置临时文件权限失败: {e}"))?;
        }
        fs::rename(&tmp, path).map_err(|e| format!("原子替换目标文件失败: {e}"))
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

fn save_persisted_state(path: &Path, state: &PersistedUpdaterState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let payload = serde_json::to_vec_pretty(state).map_err(|e| format!("序列化更新状态失败: {e}"))?;
    if fs::read(path).ok().as_deref() == Some(payload.as_slice()) {
        return Ok(());
    }
    write_file_atomic_mode(path, &payload, 0o600).map_err(|e| format!("保存更新状态失败: {e}"))
}

fn detect_staged_version_for_channel(
    updates_dir: &Path,
    current_ver: &AppVersion,
    channel: UpdateChannel,
) -> Option<String> {
    let mut best: Option<(AppVersion, String)> = None;
    for entry in fs::read_dir(updates_dir).ok()?.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else { continue };
        if !path.is_dir() || name.starts_with('.') || !path.join(STAGED_ARCHIVE_NAME).is_file() {
            continue;
        }
        let Ok(ver) = parse_staged_identifier(name) else { continue };
        if is_version_eligible_for_channel(&ver, current_ver, channel)
            && best.as_ref().map_or(true, |(b, _)| ver > *b)
        {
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
    let Ok(entries) = fs::read_dir(updates_dir) else { return false };
    let mut purged = false;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else { continue };
        if !path.is_dir() {
            continue;
        }
        let stale = name.starts_with(".stage-")
            || (!name.starts_with('.')
                && (!path.join(STAGED_ARCHIVE_NAME).is_file()
                    || !is_staged_identifier_eligible(name, current_ver, channel)));
        if stale && fs::remove_dir_all(&path).is_ok() {
            purged = true;
        }
    }
    purged
}

// ---------------------------------------------------------------------------
// CHANGELOG Parsing & What's New
// ---------------------------------------------------------------------------

pub fn parse_changelog(markdown: &str) -> Vec<WhatsNewEntry> {
    let mut entries = Vec::new();
    let mut cur: Option<(String, Option<String>)> = None;
    let mut lines: Vec<&str> = Vec::new();
    let flush = |out: &mut Vec<WhatsNewEntry>, cur: &mut Option<(String, Option<String>)>, buf: &mut Vec<&str>| {
        if let Some((version, date)) = cur.take() {
            let start = buf.iter().position(|l| !l.trim().is_empty()).unwrap_or(buf.len());
            let end = buf.iter().rposition(|l| !l.trim().is_empty()).map_or(start, |i| i + 1);
            let body = if start >= end { String::new() } else { buf[start..end].join("\n") };
            out.push(WhatsNewEntry { version, date, body });
            buf.clear();
        }
    };
    for line in markdown.lines() {
        if let Some(heading) = line.strip_prefix("## ") {
            flush(&mut entries, &mut cur, &mut lines);
            let trimmed = heading.trim();
            let mut parts = trimmed.splitn(2, char::is_whitespace);
            cur = parts.next().and_then(|tok| {
                let ver = AppVersion::parse(tok.trim().trim_start_matches('[').trim_end_matches(']')).ok()?;
                let date = parts
                    .next()
                    .unwrap_or("")
                    .trim()
                    .trim_start_matches(['-', '–', '—'])
                    .trim()
                    .trim_start_matches('(')
                    .trim_end_matches(')')
                    .trim();
                Some((ver.to_string(), (!date.is_empty()).then(|| date.to_string())))
            });
        } else if cur.is_some() {
            lines.push(line);
        }
    }
    flush(&mut entries, &mut cur, &mut lines);
    entries
}

fn build_whats_new(
    changelog: &[WhatsNewEntry],
    previous_version: Option<&str>,
    current_version: &str,
    seen_version: Option<&str>,
) -> Option<WhatsNewInfo> {
    let from_str = previous_version?;
    let from_ver = AppVersion::parse(from_str).ok()?;
    let cur_ver = AppVersion::parse(current_version).ok()?;
    if cur_ver <= from_ver {
        return None;
    }
    let mut matched: Vec<WhatsNewEntry> = changelog
        .iter()
        .filter(|e| AppVersion::parse(&e.version).is_ok_and(|v| v > from_ver && v <= cur_ver))
        .cloned()
        .collect();
    if matched.is_empty() {
        if let Some(exact) = changelog.iter().find(|e| AppVersion::parse(&e.version).is_ok_and(|v| v == cur_ver)) {
            matched.push(exact.clone());
        }
    }
    if matched.is_empty() {
        return None;
    }
    let dismissed = seen_version.and_then(|s| AppVersion::parse(s).ok()).is_some_and(|v| v >= cur_ver);
    Some(WhatsNewInfo {
        from_version: Some(from_str.to_string()),
        to_version: current_version.to_string(),
        entries: matched,
        dismissed,
    })
}

// ---------------------------------------------------------------------------
// URL Validation, OS Version Detection & Manifest Helpers
// ---------------------------------------------------------------------------

pub fn is_allowed_release_page_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if !trimmed.starts_with(ALLOWED_GITHUB_REPO_PREFIX) || trimmed.contains("..") {
        return false;
    }
    Url::parse(trimmed).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.port().is_none()
            && u.host_str().is_some_and(|h| h.eq_ignore_ascii_case("github.com"))
            && u.path().starts_with("/elijah7x/beread/")
    })
}

fn is_allowed_custom_endpoint_url(raw: &str, allow_local_http: bool) -> Option<Url> {
    let url = Url::parse(raw.trim()).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    match url.scheme() {
        "https" => Some(url),
        "http" if allow_local_http => {
            let host = url.host_str()?;
            (host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1").then_some(url)
        }
        _ => None,
    }
}

fn custom_endpoint_url() -> Option<Url> {
    let preview_flag = read_env_non_empty(ENV_PREVIEW_UPDATE).as_deref() == Some("1");
    if !cfg!(debug_assertions) && !preview_flag {
        return None;
    }
    let raw = read_env_non_empty(ENV_UPDATE_FEED_URL)?;
    let parsed = is_allowed_custom_endpoint_url(&raw, cfg!(debug_assertions));
    if parsed.is_none() {
        log::warn!("updater: ignoring disallowed {ENV_UPDATE_FEED_URL}: {raw}");
    }
    parsed
}

fn endpoint_groups_for_channel(
    user_channel: UpdateChannel,
    custom_url: Option<Url>,
) -> Vec<(&'static str, Vec<Url>)> {
    if let Some(url) = custom_url {
        return vec![("custom-feed", vec![url])];
    }
    let parse_urls = |list: &[&str]| list.iter().filter_map(|s| Url::parse(s).ok()).collect();
    let mut groups = vec![("stable", parse_urls(STABLE_ENDPOINTS))];
    if user_channel.includes(UpdateChannel::Preview) {
        groups.push(("preview", parse_urls(PREVIEW_ENDPOINTS)));
    }
    if user_channel.includes(UpdateChannel::Beta) {
        groups.push(("beta", parse_urls(BETA_ENDPOINTS)));
    }
    groups
}

fn parse_os_version(raw: &str) -> Option<(u64, u64, u64)> {
    let parts: Vec<&str> = raw.trim().split('.').collect();
    if parts.is_empty() || parts.len() > 3 || parts[0].is_empty() {
        return None;
    }
    let mut nums = [0u64; 3];
    for (i, seg) in parts.iter().enumerate() {
        nums[i] = parse_semver_num(seg, raw).ok()?;
    }
    Some((nums[0], nums[1], nums[2]))
}

fn meets_minimum_system_version(current_os: Option<&str>, min_os: Option<&str>) -> Result<bool, String> {
    let Some(min_raw) = min_os.map(str::trim).filter(|s| !s.is_empty()) else { return Ok(true) };
    let min_ver = parse_os_version(min_raw).ok_or_else(|| format!("无效的 minimum_system_version: {min_raw}"))?;
    let Some(cur_raw) = current_os.map(str::trim).filter(|s| !s.is_empty()) else { return Ok(true) };
    let cur_ver = parse_os_version(cur_raw).ok_or_else(|| format!("无法解析当前系统版本: {cur_raw}"))?;
    Ok(cur_ver >= min_ver)
}

#[cfg(any(target_os = "macos", test))]
fn parse_system_version_plist(xml: &str) -> Option<String> {
    let ver = xml
        .split_once("<key>ProductVersion</key>")?.1
        .split_once("<string>")?.1
        .split_once("</string>")?.0
        .trim();
    parse_os_version(ver).map(|_| ver.to_string())
}

#[cfg(target_os = "macos")]
fn read_sysctl_osproductversion() -> Option<String> {
    use std::ffi::CString;
    let name = CString::new("kern.osproductversion").ok()?;
    let mut len: libc::size_t = 0;
    // SAFETY: Querying sysctl buffer length with null output buffer.
    let rc = unsafe { libc::sysctlbyname(name.as_ptr(), std::ptr::null_mut(), &mut len, std::ptr::null_mut(), 0) };
    if rc != 0 || len == 0 || len > 128 {
        return None;
    }
    let mut buf = vec![0u8; len];
    // SAFETY: `buf` has length `len` bytes for receiving `kern.osproductversion`.
    let rc = unsafe {
        libc::sysctlbyname(name.as_ptr(), buf.as_mut_ptr().cast::<libc::c_void>(), &mut len, std::ptr::null_mut(), 0)
    };
    if rc != 0 {
        return None;
    }
    buf.truncate(len);
    if buf.last() == Some(&0) {
        buf.pop();
    }
    let ver = String::from_utf8(buf).ok()?.trim().to_string();
    parse_os_version(&ver).map(|_| ver)
}

#[cfg(target_os = "macos")]
fn current_macos_version() -> Option<String> {
    static MACOS_VERSION: OnceLock<Option<String>> = OnceLock::new();
    MACOS_VERSION
        .get_or_init(|| {
            read_sysctl_osproductversion().or_else(|| {
                fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist")
                    .ok()
                    .and_then(|xml| parse_system_version_plist(&xml))
            })
        })
        .clone()
}

#[cfg(not(target_os = "macos"))]
fn current_macos_version() -> Option<String> {
    None
}

fn raw_json_str<'a>(raw: &'a serde_json::Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| raw.get(*k).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()))
}

fn extract_update_build(raw_json: &serde_json::Value, download_url: &Url, base_ver: &AppVersion) -> u64 {
    if let Some(build) = raw_json.get("build").and_then(|v| v.as_u64()).filter(|&b| b > 0) {
        return build;
    }
    if let Some(tag) = raw_json_str(raw_json, &["tag_name", "tagName"]) {
        if let Ok(v) = parse_release_tag(tag) {
            if v.same_marketing_version(base_ver) && v.build > 0 {
                return v.build;
            }
        }
    }
    if let Some(segments) = download_url.path_segments() {
        let segs: Vec<&str> = segments.collect();
        for w in segs.windows(3) {
            if w[0] == "releases" && w[1] == "download" {
                if let Ok(v) = parse_release_tag(w[2]) {
                    if v.same_marketing_version(base_ver) && v.build > 0 {
                        return v.build;
                    }
                }
            }
        }
    }
    0
}

fn is_allowed_download_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "objects.githubusercontent.com"
                    | "release-assets.githubusercontent.com"
                    | "raw.githubusercontent.com"
                    | "elijah7x.github.io"
            )
        )
}

fn accepts_manifest(raw: &serde_json::Value, version: &AppVersion, group: &str) -> bool {
    let Some(channel) = version.update_channel() else { return false };
    // latest.json is stable only. The two dedicated Tauri feeds carry prereleases.
    if group != "custom-feed" && group != channel.as_str() {
        return false;
    }
    if raw.get("channel").is_some_and(|v| v.as_str() != Some(channel.as_str()))
        || raw.get("draft").is_some_and(|v| v.as_bool() != Some(false))
    {
        return false;
    }
    // GitHub releases carry both flags. Plain Tauri manifests omit both.
    match raw.get("prerelease") {
        Some(flag) => flag.as_bool() == Some(version.is_prerelease()),
        None => raw.get("draft").is_none(),
    }
}

fn manifest_version(raw: &serde_json::Value, url: &Url, group: &str) -> Option<AppVersion> {
    let base = AppVersion::parse_strict(raw.get("version")?.as_str()?).ok()?;
    // A developer-supplied custom feed (BEREAD_UPDATE_FEED_URL) may host its
    // archive on the same trusted local/private origin it was allowed to use.
    let url_trusted = is_allowed_download_url(url)
        || (group == "custom-feed"
            && is_allowed_custom_endpoint_url(url.as_str(), cfg!(debug_assertions)).is_some());
    if !url_trusted || !accepts_manifest(raw, &base, group) {
        return None;
    }
    let tag = raw.get("tag_name").or_else(|| raw.get("tagName"));
    let mut legacy_tag = false;
    if let Some(value) = tag {
        let tagged = parse_release_tag(value.as_str()?).ok()?;
        if !tagged.same_marketing_version(&base) {
            return None;
        }
        legacy_tag = tagged.build == 0;
    }
    let build = match raw.get("build") {
        Some(value) if value.is_string() => parse_positive_num(value.as_str()?, "build").ok()?,
        // Earlier releases used zero with an unnumbered tag.
        Some(value) if value.as_u64() == Some(0) && legacy_tag => extract_update_build(raw, url, &base),
        Some(value) => value.as_u64().filter(|n| *n > 0)?,
        None => extract_update_build(raw, url, &base),
    };
    Some(base.with_build(build))
}

#[derive(Default)]
struct MirrorMetadata {
    sha256: Option<String>,
    size: Option<u64>,
    conflict: bool,
}

impl MirrorMetadata {
    fn record(&mut self, sha256: Option<&str>, size: Option<u64>) {
        // Missing fields in older manifests provide no evidence either way.
        if let Some(hash) = sha256 {
            self.conflict |= hash.len() != 64
                || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || self.sha256.as_deref().is_some_and(|old| old != hash);
            self.sha256.get_or_insert_with(|| hash.to_owned());
        }
        if let Some(n) = size {
            self.conflict |= n == 0 || self.size.is_some_and(|old| old != n);
            self.size.get_or_insert(n);
        }
    }
}

fn build_available_update_info(update: &Update, ver: &AppVersion, group_label: &str) -> AvailableUpdateInfo {
    let version = ver.to_string();
    let tag_name = raw_json_str(&update.raw_json, &["tag_name", "tagName"])
        .map(str::to_string)
        .unwrap_or_else(|| if ver.build > 0 { format!("v{version}-b{}", ver.build) } else { format!("v{version}") });
    let name = raw_json_str(&update.raw_json, &["name"])
        .map(str::to_string)
        .unwrap_or_else(|| format!("BeRead {version}"));
    let published_at = raw_json_str(&update.raw_json, &["pub_date", "published_at", "publishedAt"]).map(str::to_string);
    let release_url = raw_json_str(&update.raw_json, &["release_url", "releaseUrl"])
        .filter(|u| is_allowed_release_page_url(u))
        .map(str::to_string)
        .unwrap_or_else(|| format!("{ALLOWED_GITHUB_REPO_PREFIX}releases/tag/{tag_name}"));
    let asset_name = raw_json_str(&update.raw_json, &["asset_name", "assetName"])
        .map(str::to_string)
        .or_else(|| update.download_url.path_segments().and_then(|mut s| s.next_back()).filter(|s| !s.is_empty()).map(str::to_string))
        .unwrap_or_else(|| format!("BeRead_{version}.app.tar.gz"));
    let platform = update.raw_json.get("platforms").and_then(|p| p.as_object()).and_then(|entries| {
        entries.values().find(|entry| {
            entry.get("url").and_then(|u| u.as_str()) == Some(update.download_url.as_str())
        })
    });
    let asset_size = platform.and_then(|p| p.get("size"))
        .or_else(|| ["asset_size", "assetSize", "size"].iter().find_map(|k| update.raw_json.get(*k)))
        .map(|v| v.as_u64().unwrap_or(0));
    let sha256 = platform.and_then(|p| p.get("sha256"))
        .or_else(|| update.raw_json.get("sha256"))
        .map(|v| v.as_str().unwrap_or_default().to_owned());
    AvailableUpdateInfo {
        version,
        build: ver.build,
        tag_name,
        name,
        body: update.body.clone().unwrap_or_default(),
        published_at,
        release_url,
        asset_name,
        download_url: update.download_url.to_string(),
        asset_size,
        sha256,
        prerelease: ver.is_prerelease(),
        source: format!("tauri-updater:{group_label}"),
    }
}

#[cfg(target_os = "macos")]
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
    (app_dir.extension()?.to_str()? == "app").then(|| app_dir.to_path_buf())
}

/// Opens `bundle` once process `pid` is gone. Starting the new copy while the old one still runs
/// (what `AppHandle::restart` does) makes the Dock show a second icon next to the pinned one.
#[cfg(target_os = "macos")]
fn spawn_relaunch_after_exit(pid: u32, bundle: &Path, opener: &Path) -> std::io::Result<std::process::Child> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    const SCRIPT: &str = r#"n=0
while kill -0 "$1" 2>/dev/null && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n+1)); done
exec "$3" "$2""#;
    Command::new("/bin/sh")
        .args(["-c", SCRIPT, "beread-relaunch"])
        .arg(pid.to_string())
        .arg(bundle)
        .arg(opener)
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

#[cfg(target_os = "macos")]
fn check_target_bundle_writable(target_app: &Path) -> Result<PathBuf, String> {
    let target_str = target_app.to_string_lossy();
    if target_str.contains("/AppTranslocation/") || target_str.starts_with("/Volumes/") {
        return Err("BeRead 当前位于只读位置或磁盘映像中，请先将 BeRead.app 拖入「应用程序」文件夹后再更新".to_string());
    }
    let parent = target_app.parent().ok_or_else(|| "无法定位应用安装目录".to_string())?;
    let probe = parent.join(format!(".beread-write-probe-{}", uuid::Uuid::new_v4()));
    match fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            Ok(parent.to_path_buf())
        }
        Err(e) => Err(format!("无法写入应用所在目录 {}（{}），请检查权限或前往发布页手动更新", parent.display(), e)),
    }
}

// ---------------------------------------------------------------------------
// Channel-Aware Update Check & Minisign-Verified Staging
// ---------------------------------------------------------------------------

fn is_ignorable_channel_error(err: &tauri_plugin_updater::Error, is_optional: bool) -> bool {
    matches!(
        err,
        tauri_plugin_updater::Error::ReleaseNotFound
            | tauri_plugin_updater::Error::TargetNotFound(_)
            | tauri_plugin_updater::Error::TargetsNotFound(_)
    ) || (is_optional && err.to_string().contains("404"))
}

fn finalize_channel_query_outcome<T>(
    best: Option<T>,
    any_succeeded: bool,
    first_hard_err: Option<String>,
    last_err: Option<String>,
) -> Result<Option<T>, String> {
    if let Some(err) = first_hard_err {
        return Err(err);
    }
    if best.is_some() || any_succeeded {
        Ok(best)
    } else {
        Err(last_err.unwrap_or_else(|| "无法连接到更新服务器，请稍后重试".to_string()))
    }
}

async fn query_channel_updates(
    app: &AppHandle,
    current_ver: &AppVersion,
    user_channel: UpdateChannel,
) -> Result<Option<(AppVersion, &'static str, Update)>, String> {
    let groups = endpoint_groups_for_channel(user_channel, custom_endpoint_url());
    let current_os = current_macos_version();
    let mut candidates = Vec::new();
    let mut mirrors = std::collections::BTreeMap::<AppVersion, MirrorMetadata>::new();
    let mut any_succeeded = false;
    let mut first_hard_err = None;
    let mut last_err = None;

    for (group_label, urls) in groups {
        // A single plugin check stops at the first successful mirror.
        let mut checks = Vec::new();
        for url in urls {
            let current_no_build = current_ver.clone().with_build(0);
            let updater = app.updater_builder()
                .endpoints(vec![url])
                .map_err(|e| format!("更新源地址无效 ({group_label}): {e}"))?
                .timeout(CHECK_TIMEOUT)
                .version_comparator(move |_cur, remote| {
                    AppVersion::parse_strict(&remote.version.to_string()).is_ok_and(|candidate| {
                        candidate.update_channel().is_some_and(|ch| user_channel.includes(ch))
                            && candidate >= current_no_build
                    })
                })
                .build()
                .map_err(|e| format!("初始化更新检查器失败 ({group_label}): {e}"))?;
            checks.push(async move { updater.check().await });
        }
        let mut succeeded = false;
        let mut group_error = None;
        for result in futures_util::future::join_all(checks).await {
            let update = match result {
                Ok(update) => {
                    succeeded = true;
                    let Some(update) = update else { continue };
                    update
                }
                Err(err) => {
                    let msg = format!("检查更新失败 ({group_label}): {err}");
                    if !is_ignorable_channel_error(&err, group_label != "stable") {
                        group_error.get_or_insert_with(|| msg.clone());
                    }
                    last_err = Some(msg);
                    continue;
                }
            };
            let Some(candidate) = manifest_version(&update.raw_json, &update.download_url, group_label) else {
                continue;
            };
            if !is_version_eligible_for_channel(&candidate, current_ver, user_channel) {
                continue;
            }
            let min_os = raw_json_str(&update.raw_json, &["minimum_system_version", "minimumSystemVersion"]);
            if !meets_minimum_system_version(current_os.as_deref(), min_os).unwrap_or(false) {
                continue;
            }
            let info = build_available_update_info(&update, &candidate, group_label);
            mirrors
                .entry(candidate.clone())
                .or_default()
                .record(info.sha256.as_deref(), info.asset_size);
            candidates.push((candidate, group_label, update));
        }
        if !succeeded && group_error.is_some() {
            first_hard_err = first_hard_err.or(group_error);
        } else {
            any_succeeded = true;
        }
    }

    // Mirrors that disagree on the newest version's archive are an integrity
    // failure, not "up to date": surface it so the staged state is preserved.
    if let Some(newest) = candidates.iter().map(|(v, _, _)| v).max() {
        if mirrors[newest].conflict {
            return Err(format!("更新源对版本 {newest} 的文件校验信息不一致，已暂停本次更新，请稍后重试"));
        }
    }
    let best = candidates.into_iter().rev().max_by(|a, b| a.0.cmp(&b.0));
    finalize_channel_query_outcome(best, any_succeeded, first_hard_err, last_err)
}

async fn perform_check(app: &AppHandle, state: &UpdaterState, manual: bool) -> AppUpdateSnapshot {
    let _check_guard = state.check_lock.lock().await;
    for _attempt in 0..4 {
        let (edition, current_ver, user_channel, updates_dir) = {
            let mut guard = state.lock_inner();
            if !guard.allows_app_updates && !manual {
                return guard.to_snapshot();
            }
            guard.check_status = UpdateCheckStatus::Checking;
            guard.last_error = None;
            emit_snapshot(app, &guard.to_snapshot());
            (guard.edition, guard.current_app_version(), guard.effective_update_channel(), guard.updates_dir.clone())
        };

        if edition == AppEdition::Dev && custom_endpoint_url().is_none() {
            let preview_snap = {
                let mut g = state.lock_inner();
                g.preview_update_override.is_some().then(|| {
                    g.check_status = UpdateCheckStatus::UpdateAvailable;
                    g.persisted.last_checked_at = Some(utc_now_iso8601());
                    g.persist();
                    g.to_snapshot()
                })
            };
            if let Some(snap) = preview_snap {
                emit_snapshot(app, &snap);
                return snap;
            }
        }

        let outcome = query_channel_updates(app, &current_ver, user_channel).await;
        if state.lock_inner().effective_update_channel() != user_channel {
            log::info!(
                "updater: channel changed during check (was {}), re-running check for new channel",
                user_channel.as_str()
            );
            continue;
        }

        return match outcome {
            Ok(Some((ver, group_label, update))) => {
                let staged_id = ver.staged_id();
                let info = build_available_update_info(&update, &ver, group_label);
                let archive_exists = updates_dir.join(&staged_id).join(STAGED_ARCHIVE_NAME).is_file();
                let mut committed_snap: Option<AppUpdateSnapshot> = None;
                {
                    let mut g = state.lock_inner();
                    if g.effective_update_channel() == user_channel
                        && is_version_eligible_for_channel(&ver, &g.current_app_version(), user_channel)
                    {
                        g.persisted.cached_update = Some(info);
                        g.persisted.last_checked_at = Some(utc_now_iso8601());
                        g.check_status = UpdateCheckStatus::UpdateAvailable;
                        g.last_error = None;
                        if archive_exists {
                            g.staged_version = Some(staged_id.clone());
                        }
                        g.persist();
                        committed_snap = Some(g.to_snapshot());
                    }
                }
                if let Some(snap) = committed_snap {
                    state.set_active_update(Some((staged_id, update)));
                    emit_snapshot(app, &snap);
                    snap
                } else {
                    continue;
                }
            }
            Ok(None) => {
                let mut committed_snap: Option<AppUpdateSnapshot> = None;
                {
                    let mut g = state.lock_inner();
                    if g.effective_update_channel() == user_channel {
                        g.persisted.cached_update = None;
                        g.persisted.last_checked_at = Some(utc_now_iso8601());
                        g.check_status = UpdateCheckStatus::UpToDate;
                        g.last_error = None;
                        g.persist();
                        committed_snap = Some(g.to_snapshot());
                    }
                }
                if let Some(snap) = committed_snap {
                    state.set_active_update(None);
                    emit_snapshot(app, &snap);
                    snap
                } else {
                    continue;
                }
            }
            Err(err) => {
                let mut committed_snap: Option<AppUpdateSnapshot> = None;
                {
                    let mut g = state.lock_inner();
                    if g.effective_update_channel() == user_channel {
                        g.check_status = UpdateCheckStatus::Failed;
                        g.last_error = Some(err.clone());
                        committed_snap = Some(g.to_snapshot());
                    }
                }
                if let Some(snap) = committed_snap {
                    log::warn!("updater: check failed: {err}");
                    emit_snapshot(app, &snap);
                    snap
                } else {
                    continue;
                }
            }
        };
    }

    state.snapshot()
}

// Use the app's HTTP client so the same policy applies to every redirect.
// Keep the plugin's Minisign verification before any bytes reach staging.
async fn download_verified(
    update: &Update,
    mut on_chunk: impl FnMut(usize, Option<u64>),
    on_finish: impl FnOnce(),
) -> Result<Vec<u8>, String> {
    if !is_allowed_download_url(&update.download_url) {
        return Err("更新包下载地址不受信任".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(DOWNLOAD_TIMEOUT)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 || !is_allowed_download_url(attempt.url()) {
                attempt.error("disallowed update redirect")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client.get(update.download_url.clone())
        .header(reqwest::header::ACCEPT, "application/octet-stream")
        .send().await.and_then(reqwest::Response::error_for_status)
        .map_err(|e| e.without_url().to_string())?;
    let total = response.content_length();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.without_url().to_string())? {
        bytes.extend_from_slice(&chunk);
        on_chunk(chunk.len(), total);
    }
    on_finish();
    update.verify(&bytes).map_err(|e| e.to_string())?;
    Ok(bytes)
}

async fn stage_update_bytes(
    app: &AppHandle,
    state: &UpdaterState,
    staged_id: &str,
    update: &Update,
    silent: bool,
) -> Result<Vec<u8>, String> {
    // The channel may have changed before the caller acquired stage_lock.
    {
        let g = state.lock_inner();
        if !is_staged_identifier_eligible(staged_id, &g.current_app_version(), g.effective_update_channel()) {
            return Err("更新包不再符合当前渠道或版本要求".to_string());
        }
    }
    if !silent && state.foreground_progress_active.load(AtomicOrdering::SeqCst) {
        state.update_and_emit(app, |g| {
            g.install_progress = Some(UpdateInstallProgressInfo::with_bytes(
                UpdateInstallPhase::Downloading,
                staged_id.to_string(),
                0,
                None,
                0.0,
                format!("正在下载 BeRead v{staged_id}…"),
            ));
            g.last_error = None;
        });
    }

    let (mut downloaded, mut last_emit, mut last_fraction) = (0u64, None::<Instant>, -1.0f64);
    let (app_cb, state_cb, staged_cb) = (app.clone(), state.clone(), staged_id.to_string());
    let (app_fin, state_fin, staged_fin) = (app.clone(), state.clone(), staged_id.to_string());

    let bytes = download_verified(
            update,
            move |chunk_len, content_length| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                if silent || !state_cb.foreground_progress_active.load(AtomicOrdering::SeqCst) {
                    return;
                }
                let total = content_length.filter(|&n| n > 0);
                let fraction = total.map(|t| (downloaded as f64 / t as f64).clamp(0.0, 0.99)).unwrap_or(0.0);
                let now = Instant::now();
                if last_emit.map_or(true, |p| now.duration_since(p) >= PROGRESS_EMIT_INTERVAL)
                    || (fraction - last_fraction).abs() >= PROGRESS_EMIT_MIN_DELTA
                {
                    last_emit = Some(now);
                    last_fraction = fraction;
                    state_cb.update_and_emit(&app_cb, |g| {
                        g.install_progress = Some(UpdateInstallProgressInfo::with_bytes(
                            UpdateInstallPhase::Downloading,
                            staged_cb.clone(),
                            downloaded,
                            total,
                            fraction,
                            format!("正在下载 BeRead v{staged_cb}…"),
                        ));
                    });
                }
            },
            move || {
                if !silent && state_fin.foreground_progress_active.load(AtomicOrdering::SeqCst) {
                    state_fin.update_and_emit(&app_fin, |g| {
                        let (dl, tot) = g
                            .install_progress
                            .as_ref()
                            .map(|p| (p.downloaded_bytes, p.total_bytes))
                            .unwrap_or((0, None));
                        g.install_progress = Some(UpdateInstallProgressInfo::with_bytes(
                            UpdateInstallPhase::Verifying,
                            staged_fin.clone(),
                            dl,
                            tot,
                            1.0,
                            "正在校验更新包签名…".to_string(),
                        ));
                    });
                }
            },
        )
        .await
        .map_err(|e| format!("下载或校验更新包失败: {e}"))?;

    let updates_dir = state.lock_inner().updates_dir.clone();
    let staged_for_io = staged_id.to_string();
    let bytes_for_io = bytes.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        ensure_private_dir(&updates_dir)?;
        let stage_dir = updates_dir.join(&staged_for_io);
        ensure_private_dir(&stage_dir)?;
        write_file_atomic_mode(&stage_dir.join(STAGED_ARCHIVE_NAME), &bytes_for_io, 0o600)?;
        if let Ok(entries) = fs::read_dir(&updates_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.file_name().and_then(|s| s.to_str()) == Some(staged_for_io.as_str()) {
                    continue;
                }
                let _ = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("暂存更新包任务失败: {e}"))??;

    let archive_size = bytes.len() as u64;
    let mut became_ineligible_dir: Option<PathBuf> = None;
    state.update_and_emit(app, |g| {
        if !is_staged_identifier_eligible(staged_id, &g.current_app_version(), g.effective_update_channel()) {
            became_ineligible_dir = Some(g.updates_dir.join(staged_id));
            return;
        }
        g.staged_version = Some(staged_id.to_string());
        if let Some(cached) = &mut g.persisted.cached_update {
            if cached.asset_size.is_none() {
                cached.asset_size = Some(archive_size);
                g.persist();
            }
        }
    });
    if let Some(stale_dir) = became_ineligible_dir {
        let _ = fs::remove_dir_all(stale_dir);
        return Err("更新渠道已变更，已放弃旧渠道暂存包".to_string());
    }
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// Background Scheduler & Install-on-Quit
// ---------------------------------------------------------------------------

pub fn start_background_loop(app_handle: AppHandle) {
    let Some(state) = app_handle.try_state::<UpdaterState>() else { return };
    let state = state.inner().clone();
    let (allows_app_updates, updates_dir, current_ver, user_channel) = {
        let g = state.lock_inner();
        (g.allows_app_updates, g.updates_dir.clone(), g.current_app_version(), g.effective_update_channel())
    };

    let (detect_state, detect_app) = (state.clone(), app_handle.clone());
    tauri::async_runtime::spawn(async move {
        let detected = tokio::task::spawn_blocking(move || {
            detect_staged_version_for_channel(&updates_dir, &current_ver, user_channel)
        })
        .await
        .ok()
        .flatten();
        if let Some(staged) = detected {
            let snap = {
                let mut g = detect_state.lock_inner();
                let (ch, cur) = (g.effective_update_channel(), g.current_app_version());
                if g.staged_version.is_none() && is_staged_identifier_eligible(&staged, &cur, ch) {
                    g.staged_version = Some(staged);
                    Some(g.to_snapshot())
                } else {
                    None
                }
            };
            if let Some(s) = snap {
                emit_snapshot(&detect_app, &s);
            }
        }
    });

    if !allows_app_updates {
        return;
    }

    tauri::async_runtime::spawn(async move {
        sleep(BACKGROUND_INITIAL_DELAY).await;
        loop {
            let should_check = {
                let g = state.lock_inner();
                g.allows_app_updates && g.persisted.auto_update_enabled
            };
            if should_check {
                let snapshot = perform_check(&app_handle, &state, false).await;
                if snapshot.auto_update_enabled && snapshot.check_status == UpdateCheckStatus::UpdateAvailable {
                    if let Some((staged_id, update)) = state.get_active_update() {
                        let still_eligible = {
                            let g = state.lock_inner();
                            g.persisted.auto_update_enabled
                                && is_staged_identifier_eligible(
                                    &staged_id,
                                    &g.current_app_version(),
                                    g.effective_update_channel(),
                                )
                        };
                        if still_eligible && snapshot.staged_version.as_deref() != Some(staged_id.as_str()) {
                            if let Ok(_guard) = state.stage_lock.try_lock() {
                                match stage_update_bytes(&app_handle, &state, &staged_id, &update, true).await {
                                    Ok(_) => log::info!("updater: silently staged BeRead v{staged_id}"),
                                    Err(e) => log::warn!("updater: silent background staging failed: {e}"),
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

pub fn install_staged_on_quit(app_handle: &AppHandle) {
    let Some(state) = app_handle.try_state::<UpdaterState>() else { return };
    if state.handoff_launched.load(AtomicOrdering::SeqCst)
        || state.has_unsaved_edits.load(AtomicOrdering::SeqCst)
        || state.has_active_agent_turn.load(AtomicOrdering::SeqCst)
    {
        return;
    }

    let (allows_app_updates, auto_enabled, current_ver, user_channel, staged_version, updates_dir) = {
        let g = state.lock_inner();
        (
            g.allows_app_updates,
            g.persisted.auto_update_enabled,
            g.current_app_version(),
            g.effective_update_channel(),
            g.staged_version.clone(),
            g.updates_dir.clone(),
        )
    };
    if !allows_app_updates || !auto_enabled {
        return;
    }
    let Some(staged_id) = staged_version else { return };
    if !is_staged_identifier_eligible(&staged_id, &current_ver, user_channel) {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        let Some(target_app) = current_app_bundle_path() else { return };
        if check_target_bundle_writable(&target_app).is_err() {
            return;
        }
    }

    let Some(update) = state.get_active_update_matching(&staged_id) else { return };
    let archive_path = updates_dir.join(&staged_id).join(STAGED_ARCHIVE_NAME);
    if !archive_path.is_file() {
        return;
    }
    if state
        .handoff_launched
        .compare_exchange(false, true, AtomicOrdering::SeqCst, AtomicOrdering::SeqCst)
        .is_err()
    {
        return;
    }

    match fs::read(&archive_path)
        .map_err(|e| format!("读取暂存包失败: {e}"))
        .and_then(|bytes| update.install(&bytes).map_err(|e| e.to_string()))
    {
        Ok(()) => {
            {
                let mut g = state.lock_inner();
                g.persisted.pending_relaunch_version = Some(staged_id.clone());
                g.staged_version = None;
                g.persist();
            }
            let _ = fs::remove_dir_all(updates_dir.join(&staged_id));
            log::info!("updater: installed staged update v{staged_id} on quit");
        }
        Err(err) => {
            state.handoff_launched.store(false, AtomicOrdering::SeqCst);
            log::warn!("updater: install-on-quit failed: {err}");
        }
    }
}

// ---------------------------------------------------------------------------
// Cache Usage, Time Formatting & Tauri IPC Commands (10 commands)
// ---------------------------------------------------------------------------

fn compute_dir_usage(dir: &Path) -> (u64, u64) {
    if !dir.exists() {
        return (0, 0);
    }
    let (mut bytes, mut files) = (0u64, 0u64);
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = fs::read_dir(&cur) else { continue };
        for entry in entries.flatten() {
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else { continue };
            if meta.file_type().is_symlink() {
                files += 1;
            } else if meta.is_dir() {
                stack.push(p);
            } else {
                bytes = bytes.saturating_add(meta.len());
                files += 1;
            }
        }
    }
    (bytes, files)
}

fn utc_now_iso8601() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    let (hour, minute, second) = (rem / 3_600, (rem % 3_600) / 60, rem % 60);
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

async fn run_blocking_state_update(
    app: &AppHandle,
    state: &UpdaterState,
    err_label: &'static str,
    f: impl FnOnce(&mut UpdaterInner) -> AppUpdateSnapshot + Send + 'static,
) -> Result<AppUpdateSnapshot, CommandError> {
    let st = state.clone();
    let snap = tokio::task::spawn_blocking(move || {
        let mut g = st.lock_inner();
        f(&mut g)
    })
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("{err_label}: {e}")))?;
    emit_snapshot(app, &snap);
    Ok(snap)
}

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
    let _stage_guard = state
        .stage_lock
        .try_lock()
        .map_err(|_| CommandError::new("UPDATE_BUSY", "更新包正在下载或安装中，请完成后再切换更新渠道"))?;
    let current_ver = state.lock_inner().current_app_version();
    state.clear_active_update_if_ineligible(&current_ver, channel);
    let snap = run_blocking_state_update(&app, state.inner(), "切换更新渠道任务失败", move |g| {
        g.apply_update_channel(channel)
    })
    .await?;
    log::info!("updater: update_channel set to {}", channel.as_str());
    drop(_stage_guard);
    if snap.allows_app_updates {
        let app_bg = app.clone();
        let st_bg = state.inner().clone();
        tauri::async_runtime::spawn(async move {
            let snap = perform_check(&app_bg, &st_bg, false).await;
            if snap.auto_update_enabled && snap.check_status == UpdateCheckStatus::UpdateAvailable {
                if let Some((staged_id, update)) = st_bg.get_active_update() {
                    let still_eligible = {
                        let g = st_bg.lock_inner();
                        g.persisted.auto_update_enabled
                            && is_staged_identifier_eligible(
                                &staged_id,
                                &g.current_app_version(),
                                g.effective_update_channel(),
                            )
                    };
                    if still_eligible && snap.staged_version.as_deref() != Some(staged_id.as_str()) {
                        if let Ok(_guard) = st_bg.stage_lock.try_lock() {
                            let _ = stage_update_bytes(&app_bg, &st_bg, &staged_id, &update, true).await;
                        }
                    }
                }
            }
        });
    }
    Ok(snap)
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
    let snap = run_blocking_state_update(&app, state.inner(), "保存更新设置任务失败", move |g| {
        g.persisted.auto_update_enabled = enabled;
        g.persist();
        g.to_snapshot()
    })
    .await?;
    log::info!("updater: auto_update_enabled set to {enabled}");
    Ok(snap)
}

#[tauri::command]
pub fn sync_install_blockers(
    state: State<'_, UpdaterState>,
    has_unsaved_edits: bool,
    has_active_agent_turn: bool,
) -> Result<(), CommandError> {
    state.has_unsaved_edits.store(has_unsaved_edits, AtomicOrdering::SeqCst);
    state.has_active_agent_turn.store(has_active_agent_turn, AtomicOrdering::SeqCst);
    Ok(())
}

fn check_install_blockers(has_unsaved: bool, has_agent: bool, after_stage: bool) -> Result<(), CommandError> {
    let msg = match (has_unsaved, has_agent, after_stage) {
        (true, true, true) => "更新包已暂存就绪，但下载期间产生了未保存的文档修改与进行中的 AI 对话，请保存并等待结束后点击「立即重启更新」",
        (true, true, false) => "当前存在未保存的文档修改与进行中的 AI 对话，请先保存文档并等待对话结束后再安装更新",
        (true, false, true) => "更新包已暂存就绪，但下载期间产生了未保存的文档修改，请先保存后再点击「立即重启更新」",
        (true, false, false) => "当前存在未保存的文档修改，请先保存后再安装更新",
        (false, true, true) => "更新包已暂存就绪，但当前有正在进行的 AI 对话，请等待对话结束后再点击「立即重启更新」",
        (false, true, false) => "当前有正在进行的 AI 对话，请等待对话结束或中止后再安装更新",
        (false, false, _) => return Ok(()),
    };
    Err(CommandError::new("UPDATE_BLOCKED", msg))
}

fn fail_foreground_stage(app: &AppHandle, state: &UpdaterState, code: &str, err: String) -> CommandError {
    state.foreground_progress_active.store(false, AtomicOrdering::SeqCst);
    state.update_and_emit(app, |g| {
        g.install_progress = None;
        g.last_error = Some(err.clone());
    });
    CommandError::new(code, err)
}

#[tauri::command]
pub async fn install_available_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    has_unsaved_edits: bool,
    has_active_agent_turn: bool,
) -> Result<AppUpdateSnapshot, CommandError> {
    state.has_unsaved_edits.store(has_unsaved_edits, AtomicOrdering::SeqCst);
    state.has_active_agent_turn.store(has_active_agent_turn, AtomicOrdering::SeqCst);
    check_install_blockers(has_unsaved_edits, has_active_agent_turn, false)?;

    let (allows_app_updates, current_ver, active_channel, cached_update, updates_dir) = {
        let g = state.lock_inner();
        (
            g.allows_app_updates,
            g.current_app_version(),
            g.effective_update_channel(),
            g.effective_available_update(),
            g.updates_dir.clone(),
        )
    };
    if !allows_app_updates {
        return Err(CommandError::new("UPDATE_NOT_ALLOWED", "当前为开发构建，不支持应用内自动安装更新"));
    }
    let cached = cached_update.ok_or_else(|| CommandError::new("NO_UPDATE_AVAILABLE", "当前没有可安装的新版本"))?;
    let init_ver = parse_cached_update_version(&cached)
        .ok_or_else(|| CommandError::new("INVALID_VERSION", format!("目标版本号无效: {}", cached.version)))?;
    if !is_version_eligible_for_channel(&init_ver, &current_ver, active_channel) {
        return Err(CommandError::new("CHANNEL_MISMATCH", "当前待安装版本与所选更新渠道不匹配或无需升级，请重新检查更新"));
    }
    #[cfg(target_os = "macos")]
    {
        let target_app = current_app_bundle_path()
            .ok_or_else(|| CommandError::new("NOT_APP_BUNDLE", "当前未从 .app 应用包运行，无法自动覆盖安装更新"))?;
        check_target_bundle_writable(&target_app).map_err(|m| CommandError::new("TARGET_NOT_WRITABLE", m))?;
    }

    state.foreground_progress_active.store(true, AtomicOrdering::SeqCst);
    let _stage_guard = state.stage_lock.lock().await;

    let init_id = init_ver.staged_id();
    let (staged_id, update, target_ver) = if let Some(u) = state.get_active_update_matching(&init_id) {
        (init_id, u, init_ver)
    } else {
        let refreshed = perform_check(&app, state.inner(), true).await;
        if refreshed.check_status == UpdateCheckStatus::Failed {
            let err = refreshed.last_error.unwrap_or_else(|| "重新获取更新信息失败".to_string());
            return Err(fail_foreground_stage(&app, state.inner(), "UPDATE_CHECK_FAILED", err));
        }
        let Some((fresh_id, fresh_u)) = state.get_active_update() else {
            state.foreground_progress_active.store(false, AtomicOrdering::SeqCst);
            return Err(CommandError::new("NO_UPDATE_AVAILABLE", "当前没有可安装的新版本"));
        };
        let fresh_ver = parse_staged_identifier(&fresh_id).unwrap_or(init_ver);
        (fresh_id, fresh_u, fresh_ver)
    };

    let staged_archive = updates_dir.join(&staged_id).join(STAGED_ARCHIVE_NAME);
    let cached_bytes = if staged_archive.is_file() {
        state.update_and_emit(&app, |g| {
            g.install_progress = Some(UpdateInstallProgressInfo::with_bytes(
                UpdateInstallPhase::Verifying,
                staged_id.clone(),
                0,
                None,
                1.0,
                "正在校验已暂存的更新包…".to_string(),
            ));
        });
        let (path_io, verify_u) = (staged_archive.clone(), update.clone());
        match tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
            let b = fs::read(&path_io).map_err(|e| format!("读取暂存更新包失败: {e}"))?;
            verify_u.verify(&b).map_err(|e| format!("暂存更新包签名校验失败: {e}"))?;
            Ok(b)
        })
        .await
        .map_err(|e| format!("校验任务失败: {e}"))
        .and_then(|r| r)
        {
            Ok(b) => Some(b),
            Err(e) => {
                log::warn!("updater: cached staged archive invalid, re-downloading: {e}");
                let _ = fs::remove_dir_all(updates_dir.join(&staged_id));
                None
            }
        }
    } else {
        None
    };

    let bytes = match cached_bytes {
        Some(b) => b,
        None => stage_update_bytes(&app, state.inner(), &staged_id, &update, false)
            .await
            .map_err(|e| fail_foreground_stage(&app, state.inner(), "UPDATE_STAGE_FAILED", e))?,
    };

    let live_unsaved = state.has_unsaved_edits.load(AtomicOrdering::SeqCst);
    let live_agent = state.has_active_agent_turn.load(AtomicOrdering::SeqCst);
    if let Err(err) = check_install_blockers(live_unsaved, live_agent, true) {
        state.foreground_progress_active.store(false, AtomicOrdering::SeqCst);
        state.update_and_emit(&app, |g| g.install_progress = None);
        return Err(err);
    }
    let still_eligible = {
        let g = state.lock_inner();
        is_version_eligible_for_channel(&target_ver, &g.current_app_version(), g.effective_update_channel())
    };
    if !still_eligible {
        state.foreground_progress_active.store(false, AtomicOrdering::SeqCst);
        state.update_and_emit(&app, |g| g.install_progress = None);
        return Err(CommandError::new("CHANNEL_MISMATCH", "更新渠道已变更，已中止安装不兼容的更新版本"));
    }

    let total_len = bytes.len() as u64;
    state.update_and_emit(&app, |g| {
        g.install_progress = Some(UpdateInstallProgressInfo::with_bytes(
            UpdateInstallPhase::Handoff,
            staged_id.clone(),
            total_len,
            Some(total_len),
            1.0,
            format!("正在安装并重启 BeRead v{staged_id}…"),
        ));
        g.last_error = None;
    });

    let install_u = update.clone();
    let install_res = tokio::task::spawn_blocking(move || install_u.install(&bytes))
        .await
        .map_err(|e| format!("安装更新任务异常中断: {e}"))
        .and_then(|r| r.map_err(|e| format!("安装更新包失败: {e}")));
    if let Err(err) = install_res {
        return Err(fail_foreground_stage(&app, state.inner(), "UPDATE_INSTALL_FAILED", err));
    }

    state.update_and_emit(&app, |g| {
        g.persisted.pending_relaunch_version = Some(staged_id.clone());
        g.staged_version = None;
        g.persist();
    });
    let _ = fs::remove_dir_all(updates_dir.join(&staged_id));
    state.handoff_launched.store(true, AtomicOrdering::SeqCst);
    log::info!("updater: installed BeRead v{staged_id}; restarting app");
    #[cfg(target_os = "macos")]
    if let Some(bundle) = current_app_bundle_path() {
        match spawn_relaunch_after_exit(std::process::id(), &bundle, Path::new("/usr/bin/open")) {
            Ok(_) => {
                app.exit(0);
                return Ok(state.lock_inner().to_snapshot());
            }
            Err(err) => log::warn!("updater: relaunch helper failed, restarting directly: {err}"),
        }
    }
    app.restart()
}

#[tauri::command]
pub async fn dismiss_whats_new(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    version: String,
) -> Result<AppUpdateSnapshot, CommandError> {
    run_blocking_state_update(&app, state.inner(), "更新版本提示状态任务失败", move |g| {
        let target = if version.trim().is_empty() { g.current_version.clone() } else { version.trim().to_string() };
        g.persisted.seen_whats_new_version = Some(target);
        g.refresh_whats_new();
        g.open_version_page_on_launch = false;
        if g.install_progress.as_ref().is_some_and(|p| p.phase == UpdateInstallPhase::Celebrating) {
            g.install_progress = None;
        }
        g.persist();
        g.to_snapshot()
    })
    .await
}

fn cache_usage_info(updates_dir: &Path, total_bytes: u64, file_count: u64, busy: bool) -> StorageUsageInfo {
    let (cleanable_bytes, cleanable_count) = if busy { (0, 0) } else { (total_bytes, file_count) };
    StorageUsageInfo {
        dir_path: updates_dir.to_string_lossy().to_string(),
        total_bytes,
        cleanable_bytes,
        file_count,
        cleanable_count,
    }
}

#[tauri::command]
pub async fn get_update_cache_usage(state: State<'_, UpdaterState>) -> Result<StorageUsageInfo, CommandError> {
    let updates_dir = state.lock_inner().updates_dir.clone();
    let busy = state.stage_lock.try_lock().is_err();
    let dir_io = updates_dir.clone();
    let (bytes, files) = tokio::task::spawn_blocking(move || compute_dir_usage(&dir_io))
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("统计更新缓存任务失败: {e}")))?;
    Ok(cache_usage_info(&updates_dir, bytes, files, busy))
}

#[tauri::command]
pub async fn clear_update_cache(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<StorageUsageInfo, CommandError> {
    let _stage_guard = state
        .stage_lock
        .try_lock()
        .map_err(|_| CommandError::new("UPDATE_BUSY", "更新包正在下载或校验中，请稍后再清理更新缓存"))?;
    let updates_dir = state.lock_inner().updates_dir.clone();
    let dir_io = updates_dir.clone();
    let (bytes, files) = tokio::task::spawn_blocking(move || -> Result<(u64, u64), CommandError> {
        if dir_io.exists() {
            for entry in fs::read_dir(&dir_io).map_err(|e| CommandError::io("读取更新缓存目录失败", e))?.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    fs::remove_dir_all(&p).map_err(|e| CommandError::io("删除更新缓存目录失败", e))?;
                } else {
                    fs::remove_file(&p).map_err(|e| CommandError::io("删除更新缓存文件失败", e))?;
                }
            }
        }
        Ok(compute_dir_usage(&dir_io))
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("清理更新缓存任务失败: {e}")))??;

    state.update_and_emit(&app, |g| {
        g.staged_version = None;
        if g.install_progress.as_ref().is_some_and(|p| p.phase == UpdateInstallPhase::Ready) {
            g.install_progress = None;
        }
    });
    Ok(cache_usage_info(&updates_dir, bytes, files, false))
}

#[tauri::command]
pub fn open_release_page(app: AppHandle, url: String) -> Result<(), CommandError> {
    let trimmed = url.trim();
    if !is_allowed_release_page_url(trimmed) {
        return Err(CommandError::new("DISALLOWED_URL", format!("仅允许打开 {ALLOWED_GITHUB_REPO_PREFIX} 下的发布页面")));
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| CommandError::new("OPEN_FAILED", format!("打开外部发布页面失败: {e}")))
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_strict_vectors() {
        for (version, build, valid) in [
            ("0.1.0", "1", true),
            ("0.6.0", "5", true),
            ("1.2.3", "42", true),
            ("0.7.0-preview.1", "10", true),
            ("0.7.0-beta.1", "9", true),
            ("2.0.0-beta.12", "100", true),
            ("0.6", "5", false),
            ("1.2.3.4", "1", false),
            ("01.2.3", "1", false),
            ("1.02.3", "1", false),
            ("1.2.03", "1", false),
            ("1.2.3-preview.0", "1", false),
            ("1.2.3-beta.0", "1", false),
            ("1.2.3-preview.01", "1", false),
            ("1.2.3-beta.02", "1", false),
            ("1.2.3-alpha.1", "1", false),
            ("1.2.3-rc.1", "1", false),
            ("v1.2.3", "1", false),
            ("1.2.3+20261207", "1", false),
            ("1.2.3", "0", false),
            ("1.2.3", "05", false),
            ("1.2.3", "-3", false),
            ("1.2.3", "abc", false),
        ] {
            assert_eq!(parse_release_tag(&format!("v{version}-b{build}")).is_ok(), valid, "{version} {build}");
        }
    }

    #[test]
    fn ordering_vectors() {
        for (left, lb, right, rb, expected) in [
            ("0.6", 5, "0.6.0", 5, Ordering::Equal),
            ("0.6", 5, "0.6.0", 6, Ordering::Less),
            ("0.6.0", 10, "0.6", 2, Ordering::Greater),
            ("0.6.0-beta.1", 1, "0.6.0-preview.1", 1, Ordering::Less),
            ("0.6.0-beta.9", 99, "0.6.0-preview.1", 1, Ordering::Less),
            ("0.6.0-preview.1", 1, "0.6.0", 1, Ordering::Less),
            ("0.6.0-preview.9", 99, "0.6.0", 1, Ordering::Less),
            ("0.6.0-beta.1", 50, "0.6.0", 1, Ordering::Less),
            ("0.6.0", 1, "0.6.0-preview.1", 50, Ordering::Greater),
            ("0.6.0-beta.2", 5, "0.6.0-beta.10", 5, Ordering::Less),
            ("0.6.0-preview.10", 5, "0.6.0-preview.2", 5, Ordering::Greater),
            ("0.6.0", 2, "0.6.0", 10, Ordering::Less),
            ("0.6.0", 10, "0.6.0", 2, Ordering::Greater),
            ("0.6.0-beta.1", 2, "0.6.0-beta.1", 10, Ordering::Less),
            ("0.9.0", 99, "0.10.0", 1, Ordering::Less),
            ("0.6.1-beta.1", 1, "0.6.0", 999, Ordering::Greater),
            ("1.0.0-beta.1", 1, "0.9.9", 500, Ordering::Greater),
            ("0.6.0-preview.2", 7, "0.6.0-preview.2", 7, Ordering::Equal),
        ] {
            let lhs = AppVersion::parse(left).unwrap().with_build(lb);
            let rhs = AppVersion::parse(right).unwrap().with_build(rb);
            assert_eq!(lhs.cmp(&rhs), expected, "{left} {lb} vs {right} {rb}");
        }
    }

    #[test]
    fn channel_push_vectors() {
        use UpdateChannel::{Beta, Preview, Stable};
        for (installed, ib, candidate, cb, flag, channel, expected) in [
            ("1.0.0", 5, "1.1.0", 6, Some(false), Stable, true),
            ("1.0.0", 5, "1.1.0-preview.1", 6, Some(true), Stable, false),
            ("1.0.0", 5, "1.1.0-beta.1", 6, Some(true), Stable, false),
            ("1.0.0", 5, "1.1.0", 6, Some(false), Preview, true),
            ("1.0.0", 5, "1.1.0-preview.1", 6, Some(true), Preview, true),
            ("1.0.0", 5, "1.1.0-beta.1", 6, Some(true), Preview, false),
            ("1.0.0", 5, "1.1.0", 6, Some(false), Beta, true),
            ("1.0.0", 5, "1.1.0-preview.1", 6, Some(true), Beta, true),
            ("1.0.0", 5, "1.1.0-beta.1", 6, Some(true), Beta, true),
            ("1.0.0", 5, "1.0.0", 5, None, Stable, false),
            ("0.6", 5, "0.6.0", 5, None, Stable, false),
            ("1.1.0", 10, "1.0.0", 12, None, Stable, false),
            ("1.0.0", 10, "1.0.0-preview.2", 11, Some(true), Preview, false),
            ("1.0.0-preview.1", 8, "1.0.0-beta.5", 9, Some(true), Beta, false),
            ("1.0.0", 10, "1.0.0", 9, None, Stable, false),
            ("1.0.0", 9, "1.0.0", 10, None, Stable, true),
            ("1.0.0-beta.2", 4, "1.0.0-preview.1", 5, Some(true), Beta, true),
            ("1.0.0-preview.2", 5, "1.0.0", 6, None, Preview, true),
            ("1.0.0", 5, "1.1.0", 6, None, Stable, true),
            ("1.0.0-beta.1", 3, "1.0.0", 6, None, Beta, true),
            ("1.0.0", 5, "1.1.0-preview.1", 6, None, Stable, false),
            ("1.0.0", 5, "1.1.0-preview.1", 6, None, Preview, false),
            ("1.0.0", 5, "1.1.0-beta.1", 6, None, Beta, false),
            ("1.0.0", 5, "1.1.0", 6, Some(true), Stable, false),
            ("1.0.0", 5, "1.1.0", 6, Some(true), Preview, false),
            ("1.0.0", 5, "1.1.0", 6, Some(true), Beta, false),
            ("1.0.0", 5, "1.1.0-preview.1", 6, Some(false), Stable, false),
            ("1.0.0", 5, "1.1.0-preview.1", 6, Some(false), Preview, false),
            ("1.0.0", 5, "1.1.0-preview.1", 6, Some(false), Beta, false),
            ("1.0.0", 5, "1.1.0-beta.1", 6, Some(false), Stable, false),
            ("1.0.0", 5, "1.1.0-beta.1", 6, Some(false), Preview, false),
            ("1.0.0", 5, "1.1.0-beta.1", 6, Some(false), Beta, false),
            ("1.0.0", 5, "1.1.0-alpha.1", 6, Some(true), Beta, false),
            ("1.0.0", 5, "1.1.0-rc.1", 6, Some(true), Preview, false),
            ("1.0.0", 5, "1.1.0-beta.0", 6, Some(true), Beta, false),
        ] {
            let current = AppVersion::parse(installed).unwrap().with_build(ib);
            let (group, raw) = match flag {
                Some(value) => ("custom-feed", serde_json::json!({"prerelease": value})),
                None => ("stable", serde_json::json!({})),
            };
            let offered = AppVersion::parse_strict(candidate).is_ok_and(|version| {
                accepts_manifest(&raw, &version, group)
                    && is_version_eligible_for_channel(&version.with_build(cb), &current, channel)
            });
            assert_eq!(offered, expected, "{installed} -> {candidate} on {channel:?}");
        }
    }

    #[test]
    fn manifest_channel_and_legacy_build() {
        let url = Url::parse("https://github.com/elijah7x/beread/releases/download/v1.1.0-beta.1/app").unwrap();
        let mut raw = serde_json::json!({"version":"1.1.0-beta.1", "tag_name":"v1.1.0-beta.1", "build":0});
        assert_eq!(manifest_version(&raw, &url, "beta").unwrap().build, 0);
        assert!(manifest_version(&raw, &url, "preview").is_none());
        raw["build"] = serde_json::json!("05");
        assert!(manifest_version(&raw, &url, "beta").is_none());
        raw["build"] = serde_json::json!("10");
        assert_eq!(manifest_version(&raw, &url, "beta").unwrap().build, 10);
        for extra in [
            serde_json::json!({"channel":"stable"}),
            serde_json::json!({"draft":true, "prerelease":true}),
            serde_json::json!({"draft":false}),
            serde_json::json!({"prerelease":"true"}),
        ] {
            let mut manifest = raw.clone();
            manifest.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            assert!(manifest_version(&manifest, &url, "beta").is_none());
        }
    }

    #[test]
    fn download_and_redirect_allowlist() {
        for (url, allowed) in [
            ("https://github.com:443/app", true),
            ("https://release-assets.githubusercontent.com/app", true),
            ("https://objects.githubusercontent.com/app", true),
            ("https://raw.githubusercontent.com/app", true),
            ("https://elijah7x.github.io/app", true),
            ("http://github.com/app", false),
            ("https://github.com:8443/app", false),
            ("https://github.com.example.org/app", false),
            ("https://user@github.com/app", false),
        ] {
            assert_eq!(is_allowed_download_url(&Url::parse(url).unwrap()), allowed, "{url}");
        }
    }

    #[test]
    fn mirror_conflicts_are_sticky() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        for (hash, size) in [(&a, 43), (&b, 42)] {
            let mut metadata = MirrorMetadata::default();
            metadata.record(None, Some(42));
            metadata.record(Some(&a), Some(42));
            assert!(!metadata.conflict);
            metadata.record(Some(hash), Some(size));
            metadata.record(Some(&a), Some(42));
            assert!(metadata.conflict);
        }
    }

    #[test]
    fn switching_to_stable_purges_incompatible_stages() {
        let dir = tempfile::tempdir().unwrap();
        let current = AppVersion::parse_strict("1.0.0-beta.2").unwrap().with_build(4);
        for id in ["0.9.9-b500", "1.1.0-beta.1-b6", "1.0.0-b6"] {
            let path = dir.path().join(id);
            fs::create_dir(&path).unwrap();
            fs::write(path.join(STAGED_ARCHIVE_NAME), b"archive").unwrap();
        }
        assert!(purge_incompatible_staged_artifacts(dir.path(), &current, UpdateChannel::Stable));
        assert!(!dir.path().join("0.9.9-b500").exists());
        assert!(!dir.path().join("1.1.0-beta.1-b6").exists());
        assert!(dir.path().join("1.0.0-b6").exists());
    }

    #[test]
    fn four_tier_version_ordering_and_strict_parsing() {
        let legacy = AppVersion::parse("0.2.0-alpha.1").unwrap();
        let beta1 = AppVersion::parse_strict("0.2.0-beta.1").unwrap();
        let beta2 = AppVersion::parse_strict("0.2.0-beta.2").unwrap();
        let beta2_b5 = beta2.clone().with_build(5);
        let preview1 = AppVersion::parse_strict("0.2.0-preview.1").unwrap();
        let stable = AppVersion::parse_strict("0.2.0").unwrap();
        let stable_b2 = stable.clone().with_build(2);
        let stable_b10 = stable.clone().with_build(10);

        assert!(legacy < beta1 && beta1 < beta2 && beta2 < beta2_b5);
        assert!(beta2_b5 < preview1 && preview1 < stable && stable < stable_b2 && stable_b2 < stable_b10);
        assert_eq!(stable.staged_id(), "0.2.0");
        assert_eq!(stable_b10.staged_id(), "0.2.0-b10");
        assert_eq!(beta2_b5.staged_id(), "0.2.0-beta.2-b5");

        for bad in ["0.2.0-alpha.1", "0.2.0-beta.0", "0.2.0-preview.01", "0.2.0.1", "0.2.0+build.1", "v0.2.0"] {
            assert!(AppVersion::parse_strict(bad).is_err(), "expected strict rejection for {bad}");
        }
        assert_eq!(AppVersion::parse("v0.2.0.1").unwrap().extra4, 1);
        assert!(AppVersion::parse("0.2.0-rc.1").unwrap().update_channel().is_none());
    }

    #[test]
    fn cumulative_update_channel_includes() {
        assert!(UpdateChannel::Stable.includes(UpdateChannel::Stable));
        assert!(!UpdateChannel::Stable.includes(UpdateChannel::Preview));
        assert!(!UpdateChannel::Stable.includes(UpdateChannel::Beta));
        assert!(UpdateChannel::Preview.includes(UpdateChannel::Stable));
        assert!(UpdateChannel::Preview.includes(UpdateChannel::Preview));
        assert!(!UpdateChannel::Preview.includes(UpdateChannel::Beta));
        assert!(UpdateChannel::Beta.includes(UpdateChannel::Stable));
        assert!(UpdateChannel::Beta.includes(UpdateChannel::Preview));
        assert!(UpdateChannel::Beta.includes(UpdateChannel::Beta));

        assert_eq!(endpoint_groups_for_channel(UpdateChannel::Stable, None).len(), 1);
        assert_eq!(endpoint_groups_for_channel(UpdateChannel::Preview, None).len(), 2);
        assert_eq!(endpoint_groups_for_channel(UpdateChannel::Beta, None).len(), 3);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn relaunch_waits_until_the_old_process_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("Be Read's.app");
        let mut old = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let mut helper = spawn_relaunch_after_exit(old.id(), &marker, Path::new("/usr/bin/touch")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(400));
        assert!(!marker.exists(), "opened while the old process was still running");
        old.kill().unwrap();
        old.wait().unwrap();
        assert!(helper.wait().unwrap().success());
        assert!(marker.exists());
    }

    #[test]
    fn tag_and_build_extraction() {
        let tagged = parse_release_tag("v0.3.1-preview.2-b42").unwrap();
        assert_eq!(tagged.to_string(), "0.3.1-preview.2");
        assert_eq!(tagged.build, 42);
        assert_eq!(tagged.staged_id(), "0.3.1-preview.2-b42");
        assert_eq!(parse_release_tag("v0.3.1").unwrap().build, 0);
        assert!(parse_release_tag("0.3.1").is_err());
        assert!(parse_release_tag("v0.3.1-b0").is_err());

        let base = AppVersion::parse_strict("0.3.1").unwrap();
        let url_build = Url::parse("https://github.com/elijah7x/beread/releases/download/v0.3.1-b17/BeRead.app.tar.gz").unwrap();
        let url_plain = Url::parse("https://github.com/elijah7x/beread/releases/download/v0.3.1/BeRead.app.tar.gz").unwrap();
        assert_eq!(extract_update_build(&serde_json::json!({ "build": 99, "tag_name": "v0.3.1-b5" }), &url_build, &base), 99);
        assert_eq!(extract_update_build(&serde_json::json!({ "tag_name": "v0.3.1-b5" }), &url_build, &base), 5);
        assert_eq!(extract_update_build(&serde_json::json!({}), &url_build, &base), 17);
        assert_eq!(extract_update_build(&serde_json::json!({}), &url_plain, &base), 0);
    }

    #[test]
    fn minimum_system_version_filtering_and_plist_parsing() {
        assert_eq!(meets_minimum_system_version(Some("14.5"), Some("13.0")), Ok(true));
        assert_eq!(meets_minimum_system_version(Some("13.0"), Some("13.0.0")), Ok(true));
        assert_eq!(meets_minimum_system_version(Some("12.7.6"), Some("13.0")), Ok(false));
        assert_eq!(meets_minimum_system_version(Some("14.5"), None), Ok(true));
        assert_eq!(meets_minimum_system_version(None, Some("13.0")), Ok(true));
        assert!(meets_minimum_system_version(Some("14.5"), Some("invalid")).is_err());

        let plist = "<plist><dict><key>ProductVersion</key><string>15.3.1</string></dict></plist>";
        assert_eq!(parse_system_version_plist(plist).as_deref(), Some("15.3.1"));
    }

    #[test]
    fn changelog_and_whats_new_range_parsing() {
        let md = "# Changelog\n\n## [0.3.0] - 2026-05-01\n- Added Minisign updater\n\n## v0.2.0 (2026-04-01)\n- Added tabs\n\n## 0.1.0 - 2026-03-01\n- Initial release\n";
        let entries = parse_changelog(md);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].version, "0.3.0");
        assert_eq!(entries[0].date.as_deref(), Some("2026-05-01"));

        let wn = build_whats_new(&entries, Some("0.1.0"), "0.3.0", Some("0.1.0")).unwrap();
        assert_eq!(wn.entries.len(), 2);
        assert!(!wn.dismissed);
        assert!(build_whats_new(&entries, Some("0.1.0"), "0.3.0", Some("0.3.0")).unwrap().dismissed);
        assert!(build_whats_new(&entries, Some("0.3.0"), "0.3.0", None).is_none());
    }

    #[test]
    fn url_validation_release_page_and_custom_endpoint() {
        assert!(is_allowed_release_page_url("https://github.com/elijah7x/beread/releases/tag/v0.2.0"));
        assert!(!is_allowed_release_page_url("https://github.com/other/beread/releases"));
        assert!(!is_allowed_release_page_url("http://github.com/elijah7x/beread/releases"));
        assert!(!is_allowed_release_page_url("https://github.com/elijah7x/beread/../other"));
        assert!(!is_allowed_release_page_url("https://user@github.com/elijah7x/beread/releases"));

        assert!(is_allowed_custom_endpoint_url("https://example.com/latest.json", false).is_some());
        assert!(is_allowed_custom_endpoint_url("http://127.0.0.1:8080/latest.json", true).is_some());
        assert!(is_allowed_custom_endpoint_url("http://localhost:8080/latest.json", true).is_some());
        assert!(is_allowed_custom_endpoint_url("http://127.0.0.1:8080/latest.json", false).is_none());
        assert!(is_allowed_custom_endpoint_url("http://example.com/latest.json", true).is_none());
    }

    #[test]
    fn updater_state_persistence_and_backward_compatibility() {
        let tmp = tempfile::tempdir().unwrap();
        let state_path = tmp.path().join(UPDATER_STATE_FILE);
        let legacy_json = r#"{
            "autoUpdateEnabled": false,
            "updateChannel": "preview",
            "lastKnownVersion": "0.1.0",
            "cachedUpdate": {
                "version": "0.2.0-preview.1",
                "tagName": "v0.2.0-preview.1",
                "assetSize": 1024,
                "downloadUrls": ["https://github.com/elijah7x/beread/releases/download/v0.2.0-preview.1/BeRead.dmg"]
            }
        }"#;
        fs::write(&state_path, legacy_json).unwrap();

        let mut loaded = load_persisted_state(&state_path);
        assert!(!loaded.auto_update_enabled);
        assert_eq!(loaded.update_channel, Some(UpdateChannel::Preview));
        assert_eq!(loaded.last_installed_version.as_deref(), Some("0.1.0"));
        assert_eq!(loaded.cached_update.as_ref().and_then(|u| u.asset_size), Some(1024));

        loaded.pending_relaunch_version = Some("0.2.0-preview.1-b3".to_string());
        save_persisted_state(&state_path, &loaded).unwrap();
        assert_eq!(load_persisted_state(&state_path).pending_relaunch_version.as_deref(), Some("0.2.0-preview.1-b3"));

        fs::write(&state_path, "{invalid json").unwrap();
        let fallback = load_persisted_state(&state_path);
        assert!(fallback.auto_update_enabled);
        assert!(fallback.cached_update.is_none());
    }

    #[test]
    fn channel_query_outcome_fails_when_any_subscribed_channel_has_hard_error() {
        // Stable succeeded with no update, but subscribed Beta/Preview had a hard HTTP/network error -> must report Err
        let res: Result<Option<&str>, String> = finalize_channel_query_outcome(
            None,
            true,
            Some("检查更新失败 (beta): 502 Bad Gateway".to_string()),
            Some("检查更新失败 (beta): 502 Bad Gateway".to_string()),
        );
        assert_eq!(res.unwrap_err(), "检查更新失败 (beta): 502 Bad Gateway");

        // Even if Stable found an older candidate, a hard failure on Beta prevents knowing the highest subscribed release
        let res_with_lower: Result<Option<&str>, String> = finalize_channel_query_outcome(
            Some("0.2.0"),
            true,
            Some("检查更新失败 (beta): timeout".to_string()),
            Some("检查更新失败 (beta): timeout".to_string()),
        );
        assert_eq!(res_with_lower.unwrap_err(), "检查更新失败 (beta): timeout");

        // Optional Beta 404 (ignorable -> first_hard_err is None) with Stable up-to-date -> Ok(None)
        let ok_none: Result<Option<&str>, String> =
            finalize_channel_query_outcome(None, true, None, Some("检查更新失败 (beta): 404".to_string()));
        assert_eq!(ok_none, Ok(None));
    }
}
