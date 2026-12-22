//! Pure-Rust S3-compatible Vault Sync engine, secure credential store,
//! smart-paste & `bereadsync1:`/`bereadsync2:` pairing codec, lock-free 3-way sync protocol v1,
//! and zero-knowledge end-to-end encrypted sync protocol v2.
//!
//! Design commitments:
//! - Local plain `.md` and media files remain the single source of truth on disk.
//! - Lock-free, `If-Match`-free cross-platform protocol compatible with macOS and future iOS clients:
//!   - `<prefix>beread-vault.json`: lightweight vault metadata (and v2 authenticated header).
//!   - `<prefix>keys/passphrase.json` & `<prefix>keys/recovery.json`: v2 wrapped VMK envelopes.
//!   - `<prefix>blobs/<2hex>/<sha256|blob_id>`: immutable content-addressed blobs with integrity verification.
//!   - `<prefix>devices/<device_id>.json`: per-device LWW manifest with ETag-cached reads and zero-PUT idle sync.
//! - Conflict safety: Modify always beats Delete; concurrent Modify-vs-Modify never injects conflict
//!   markers into documents and instead preserves both versions side-by-side via `.conflict-*.<ext>`.

use crate::fs::{
    atomic_write_bytes, normalize_rel_path, sha256_hex, should_skip_entry_name, system_time_to_ms,
    VaultState,
};
use crate::logging::{app_support_dir, redact_sensitive_text};
use crate::s3_crypto::{
    compute_vault_header_mac, decrypt_blob_stream, decrypt_manifest_json, decrypt_vault_name,
    derive_blob_id, derive_vault_keys, encrypt_blob_bytes, encrypt_manifest_json,
    encrypt_vault_name, encrypted_blob_len, generate_recovery_key, unwrap_local_device_vmk,
    unwrap_vmk_with_passphrase, unwrap_vmk_with_recovery_key, validate_new_passphrase,
    verify_vault_header_mac, wrap_local_device_vmk, wrap_vmk_with_passphrase,
    wrap_vmk_with_recovery_key, Argon2ParamsDto, EncryptedManifestEnvelopeV2, KeyEnvelopeV2,
    S3EncryptionMode, S3RemoteEncryptionState, VaultCryptoKeys, VaultMasterKey, CIPHER_SUITE_V2,
    SYNC_SCHEMA_VERSION_V2,
};
use zeroize::Zeroizing;
use crate::watcher::SuppressionRegistry;
use crate::CommandError;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE, DATE, ETAG, HOST, LOCATION,
};
use reqwest::{Method, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self as std_fs, File, OpenOptions};
use std::io::{BufWriter, Cursor, Read, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

const SYNC_SCHEMA_VERSION: u32 = 1;
const CREDENTIALS_STORE_VERSION: u32 = 1;
const KEYSTORE_VERSION: u32 = 1;
const SYNC_KEY_VERSION: u32 = 1;
const SYNC_KEY_VERSION_V2: u32 = 2;
const SYNC_KEY_PREFIX: &str = "bereadsync1:";
const SYNC_KEY_PREFIX_V2: &str = "bereadsync2:";
const VAULT_META_FILENAME: &str = "beread-vault.json";
const MIGRATION_BEACON_FILENAME: &str = "beread-migration.beacon";
const DEVICE_KEY_FILENAME: &str = "device-key.bin";
const KEYSTORE_FILENAME: &str = "keystore.json";
const TOMBSTONE_RETENTION_MS: u64 = 90 * 24 * 3600 * 1000;
const CLOCK_SKEW_THRESHOLD_SECS: i64 = 240;
const MAX_VAULT_SCAN_DEPTH: usize = 64;
const MAX_SYNC_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_STORE_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PROBE_MANIFESTS: usize = 20;
const DIRECT_PUT_MAX_BYTES: usize = 65_536;
const MAX_CONCURRENT_TRANSFERS: usize = 8;
const STAT_CACHE_RACILY_CLEAN_MS: u64 = 2_000;
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

static STORE_IO_LOCK: OnceLock<StdMutex<()>> = OnceLock::new();
static SHARED_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

static E2EE_VMK_CACHE: OnceLock<RwLock<HashMap<String, VaultMasterKey>>> = OnceLock::new();
static E2EE_LOCK_EPOCHS: OnceLock<RwLock<HashMap<String, u64>>> = OnceLock::new();

fn default_true() -> bool {
    true
}

fn default_kdf_params() -> Argon2ParamsDto {
    #[cfg(test)]
    {
        crate::s3_crypto::fast_test_argon2_params()
    }
    #[cfg(not(test))]
    {
        Argon2ParamsDto::default()
    }
}

fn store_io_lock() -> &'static StdMutex<()> {
    STORE_IO_LOCK.get_or_init(|| StdMutex::new(()))
}

fn e2ee_vmk_cache() -> &'static RwLock<HashMap<String, VaultMasterKey>> {
    E2EE_VMK_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn e2ee_lock_epochs() -> &'static RwLock<HashMap<String, u64>> {
    E2EE_LOCK_EPOCHS.get_or_init(|| RwLock::new(HashMap::new()))
}

fn shared_http_client() -> Result<reqwest::Client, CommandError> {
    if let Some(client) = SHARED_HTTP_CLIENT.get() {
        return Ok(client.clone());
    }
    let builder = reqwest::Client::builder()
        .use_rustls_tls()
        .tcp_nodelay(true)
        .pool_idle_timeout(Duration::from_secs(90))
        .pool_max_idle_per_host(16)
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(format!("BeRead/{}", env!("CARGO_PKG_VERSION")));
    // Follow the user's proxy and its exception list (env or macOS system settings).
    let built = crate::proxy_rules::configure(builder).build().map_err(|e| {
        CommandError::new(
            "HTTP_CLIENT_ERROR",
            format!("Failed to initialize HTTP client: {e}"),
        )
    })?;
    let _ = SHARED_HTTP_CLIENT.set(built.clone());
    Ok(SHARED_HTTP_CLIENT.get().cloned().unwrap_or(built))
}

// ============================================================================
// Public Serde DTOs (camelCase / kebab-case frontend contract)
// ============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum S3ProviderPreset {
    CloudflareR2,
    AliyunOss,
    TencentCos,
    AwsS3,
    BackblazeB2,
    Custom,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum S3AddressingStyle {
    #[default]
    Auto,
    Path,
    VirtualHosted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3VaultConfigInput {
    pub provider: S3ProviderPreset,
    pub endpoint: String,
    #[serde(default)]
    pub region: Option<String>,
    pub bucket: String,
    #[serde(default)]
    pub prefix: Option<String>,
    #[serde(default)]
    pub addressing_style: Option<S3AddressingStyle>,
    pub access_key_id: String,
    #[serde(default)]
    pub secret_access_key: Option<String>,
    #[serde(default)]
    pub use_existing_secret: Option<bool>,
    #[serde(default)]
    pub auto_sync_enabled: Option<bool>,
    #[serde(default)]
    pub allow_existing_remote_vault: Option<bool>,
    #[serde(default)]
    pub encryption_mode: Option<S3EncryptionMode>,
    #[serde(default)]
    pub e2ee_passphrase: Option<String>,
    #[serde(default)]
    pub e2ee_recovery_key: Option<String>,
    #[serde(default)]
    pub remember_device_key: Option<bool>,
}

/// Public view of a vault's S3 sync configuration.
///
/// Security invariant: `secret_access_key` is NEVER included in this struct.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3VaultConfigView {
    pub configured: bool,
    pub provider: S3ProviderPreset,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub addressing_style: S3AddressingStyle,
    pub access_key_id: String,
    pub access_key_id_preview: String,
    pub has_secret_key: bool,
    pub auto_sync_enabled: bool,
    pub device_id: String,
    pub device_name: String,
    pub last_synced_at_ms: Option<u64>,
    pub tracked_file_count: usize,
    pub encryption_mode: S3EncryptionMode,
    pub e2ee_unlocked: bool,
    pub remember_device_key: bool,
    pub vault_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_recovery_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_plaintext_prefix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3BucketDiscoveryInput {
    pub provider: S3ProviderPreset,
    pub endpoint: String,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub addressing_style: Option<S3AddressingStyle>,
    pub access_key_id: String,
    #[serde(default)]
    pub secret_access_key: Option<String>,
    #[serde(default)]
    pub vault_path: Option<String>,
    #[serde(default)]
    pub use_existing_secret: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3ConnectionProbeResult {
    pub ok: bool,
    pub resolved_endpoint: String,
    pub resolved_region: String,
    pub resolved_addressing_style: S3AddressingStyle,
    pub bucket: String,
    pub prefix: String,
    pub latency_ms: u64,
    pub existing_vault_id: Option<String>,
    pub existing_vault_name: Option<String>,
    pub remote_file_count: usize,
    pub message: String,
    pub remote_encryption: S3RemoteEncryptionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passphrase_verified: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct S3ParsedPasteResult {
    pub matched: bool,
    pub source_kind: String,
    pub provider: Option<S3ProviderPreset>,
    pub endpoint: Option<String>,
    pub region: Option<String>,
    pub bucket: Option<String>,
    pub prefix: Option<String>,
    pub addressing_style: Option<S3AddressingStyle>,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    pub auto_sync_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encryption_mode: Option<S3EncryptionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3VaultStatusInfo {
    pub configured: bool,
    pub provider: Option<S3ProviderPreset>,
    pub bucket: String,
    pub prefix: String,
    pub auto_sync_enabled: bool,
    pub last_synced_at_ms: Option<u64>,
    pub tracked_file_count: usize,
    pub encryption_mode: S3EncryptionMode,
    pub e2ee_unlocked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3SyncResult {
    pub uploaded_count: usize,
    pub downloaded_count: usize,
    pub deleted_local_count: usize,
    pub deleted_remote_count: usize,
    pub conflict_count: usize,
    pub conflict_paths: Vec<String>,
    pub modified_local_paths: Vec<String>,
    #[serde(default)]
    pub modified_local_shas: BTreeMap<String, String>,
    pub deleted_local_paths: Vec<String>,
    pub last_synced_at_ms: u64,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3E2eeMigrationResult {
    pub config: S3VaultConfigView,
    pub previous_prefix: String,
    pub new_prefix: String,
    pub recovery_key: String,
    pub sync_result: S3SyncResult,
}

/// Manages per-vault async mutexes so concurrent sync requests for the same vault
/// serialize cleanly without interleaving disk or manifest updates.
#[derive(Default)]
pub struct S3SyncManager {
    vault_locks: StdMutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>,
}

impl S3SyncManager {
    pub fn lock_for_vault(&self, canon_vault: &Path) -> Arc<AsyncMutex<()>> {
        let mut map = self
            .vault_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.entry(canon_vault.to_path_buf())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }
}

// ============================================================================
// Pure-Rust Crypto, Time, URI & Base64URL Primitives
// ============================================================================

/// Computes RFC 2104 HMAC-SHA256 using `sha2::Sha256`.
fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut k_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let mut h = Sha256::new();
        h.update(key);
        let digest = h.finalize();
        k_block[..32].copy_from_slice(&digest);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn current_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// Converts a signed Unix timestamp (seconds) into UTC `(year, month, day, hour, minute, second)`
/// using Howard Hinnant's civil-from-days algorithm.
fn unix_secs_to_utc_parts(unix_secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = unix_secs.div_euclid(86_400);
    let rem = unix_secs.rem_euclid(86_400) as u64;
    let hour = (rem / 3_600) as u32;
    let minute = ((rem % 3_600) / 60) as u32;
    let second = (rem % 60) as u32;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if month <= 2 { 1 } else { 0 };

    (year, month, day, hour, minute, second)
}

/// Converts UTC `(year, month, day, hour, minute, second)` into Unix seconds
/// using Howard Hinnant's days-from-civil algorithm.
fn utc_parts_to_unix_secs(
    year: i64,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> Option<i64> {
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m_adj = if month > 2 { month - 3 } else { month + 9 } as u64;
    let doy = (153 * m_adj + 2) / 5 + day as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    let secs = days
        .checked_mul(86_400)?
        .checked_add((hour as i64) * 3_600 + (minute as i64) * 60 + (second as i64))?;
    Some(secs)
}

fn format_amz_timestamps(unix_secs: i64) -> (String, String) {
    let (y, m, d, hh, mm, ss) = unix_secs_to_utc_parts(unix_secs);
    let date_stamp = format!("{y:04}{m:02}{d:02}");
    let amz_date = format!("{date_stamp}T{hh:02}{mm:02}{ss:02}Z");
    (amz_date, date_stamp)
}

fn format_conflict_timestamp(unix_ms: u64) -> String {
    let secs = (unix_ms / 1000) as i64;
    let (y, m, d, hh, mm, ss) = unix_secs_to_utc_parts(secs);
    format!("{y:04}{m:02}{d:02}-{hh:02}{mm:02}{ss:02}")
}

/// Parses ISO-8601 UTC timestamps (`2026-12-08T12:34:56Z`, `2026-12-08T12:34:56.789Z`,
/// or SigV4 compact `20261208T123456Z`) into Unix seconds.
fn parse_iso8601_utc_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if !s.is_ascii() {
        return None;
    }
    let b = s.as_bytes();
    if b.len() >= 19 && b[4] == b'-' && b[7] == b'-' && (b[10] == b'T' || b[10] == b' ') {
        let year = s[0..4].parse::<i64>().ok()?;
        let month = s[5..7].parse::<u32>().ok()?;
        let day = s[8..10].parse::<u32>().ok()?;
        let hour = s[11..13].parse::<u32>().ok()?;
        let minute = s[14..16].parse::<u32>().ok()?;
        let second = s[17..19].parse::<u32>().ok()?;
        return utc_parts_to_unix_secs(year, month, day, hour, minute, second);
    }
    if b.len() == 16 && b[8] == b'T' && b[15] == b'Z' {
        let year = s[0..4].parse::<i64>().ok()?;
        let month = s[4..6].parse::<u32>().ok()?;
        let day = s[6..8].parse::<u32>().ok()?;
        let hour = s[9..11].parse::<u32>().ok()?;
        let minute = s[11..13].parse::<u32>().ok()?;
        let second = s[13..15].parse::<u32>().ok()?;
        return utc_parts_to_unix_secs(year, month, day, hour, minute, second);
    }
    None
}

/// Parses IMF-fixdate / RFC 1123 HTTP `Date` headers such as `Fri, 24 May 2013 00:00:00 GMT`.
fn parse_http_date_secs(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let after_comma = trimmed.split_once(',').map(|(_, r)| r.trim()).unwrap_or(trimmed);
    let parts: Vec<&str> = after_comma.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let day = parts[0].parse::<u32>().ok()?;
    let month = match parts[1].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year = parts[2].parse::<i64>().ok()?;
    let time_parts: Vec<&str> = parts[3].split(':').collect();
    if time_parts.len() != 3 {
        return None;
    }
    let hour = time_parts[0].parse::<u32>().ok()?;
    let minute = time_parts[1].parse::<u32>().ok()?;
    let second = time_parts[2].parse::<u32>().ok()?;
    utc_parts_to_unix_secs(year, month, day, hour, minute, second)
}

/// RFC 3986 percent-encoding as required by AWS SigV4.
fn aws_uri_encode(input: &str, encode_slash: bool) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let is_unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if is_unreserved || (!encode_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn base64url_encode_no_pad(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((bytes.len() * 4).div_ceil(3));
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | (bytes[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
    }
    out
}

fn base64_decode_flexible(input: &str) -> Result<Vec<u8>, CommandError> {
    let mut vals: Vec<u8> = Vec::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b == b'=' || b.is_ascii_whitespace() {
            continue;
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => {
                return Err(CommandError::new(
                    "INVALID_SYNC_KEY",
                    "Sync key contains invalid base64 characters",
                ));
            }
        };
        vals.push(v);
    }
    if vals.len() % 4 == 1 {
        return Err(CommandError::new(
            "INVALID_SYNC_KEY",
            "Sync key has truncated base64 payload",
        ));
    }

    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= vals.len() {
        let n = ((vals[i] as u32) << 18)
            | ((vals[i + 1] as u32) << 12)
            | ((vals[i + 2] as u32) << 6)
            | (vals[i + 3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
        i += 4;
    }
    let rem = vals.len() - i;
    if rem == 2 {
        let n = ((vals[i] as u32) << 18) | ((vals[i + 1] as u32) << 12);
        out.push(((n >> 16) & 0xff) as u8);
    } else if rem == 3 {
        let n =
            ((vals[i] as u32) << 18) | ((vals[i + 1] as u32) << 12) | ((vals[i + 2] as u32) << 6);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
    }
    Ok(out)
}

// ============================================================================
// Endpoint Normalization, Region Inference, Security & Prefix Helpers
// ============================================================================

fn is_hex_32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_ip_host(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    bare.parse::<IpAddr>().is_ok()
}

/// Returns `true` only for loopback, RFC 1918 private LAN, Tailscale CGNAT (`100.64.0.0/10`),
/// IPv6 loopback/ULA/link-local, and `.local` / `.lan` hosts where plaintext `http://` is allowed.
fn is_private_or_local_host(host: &str) -> bool {
    let lower = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".lan")
    {
        return true;
    }
    let bare = lower.trim_start_matches('[').trim_end_matches(']');
    match bare.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => {
            let [a, b, _, _] = v4.octets();
            a == 127
                || a == 10
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 100 && (b & 0b1100_0000) == 64)
        }
        Ok(IpAddr::V6(v6)) => {
            let seg0 = v6.segments()[0];
            v6.is_loopback() || (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80
        }
        Err(_) => false,
    }
}

fn infer_provider_from_host(host: &str) -> Option<S3ProviderPreset> {
    let lower = host.to_ascii_lowercase();
    if lower.ends_with(".r2.cloudflarestorage.com") {
        Some(S3ProviderPreset::CloudflareR2)
    } else if lower.ends_with(".aliyuncs.com") {
        Some(S3ProviderPreset::AliyunOss)
    } else if lower.ends_with(".myqcloud.com") {
        Some(S3ProviderPreset::TencentCos)
    } else if lower.ends_with(".amazonaws.com") || lower.ends_with(".amazonaws.com.cn") {
        Some(S3ProviderPreset::AwsS3)
    } else if lower.ends_with(".backblazeb2.com") {
        Some(S3ProviderPreset::BackblazeB2)
    } else {
        None
    }
}

fn infer_region_from_host(host: &str, provider: S3ProviderPreset) -> Option<String> {
    let lower = host.to_ascii_lowercase();

    // Cloudflare R2
    if lower.ends_with(".r2.cloudflarestorage.com") || provider == S3ProviderPreset::CloudflareR2 {
        return Some("auto".to_string());
    }

    // Aliyun OSS: oss-cn-hangzhou.aliyuncs.com or <bucket>.oss-cn-hangzhou-internal.aliyuncs.com
    if lower.ends_with(".aliyuncs.com") {
        for label in lower.split('.') {
            if label.starts_with("oss-") && label.len() > 4 {
                let region = label.strip_suffix("-internal").unwrap_or(label);
                return Some(region.to_string());
            }
        }
    }

    // Tencent COS: cos.<region>.myqcloud.com or <bucket>.cos.<region>.myqcloud.com
    if lower.ends_with(".myqcloud.com") {
        let labels: Vec<&str> = lower.split('.').collect();
        for w in labels.windows(2) {
            if w[0] == "cos" && !w[1].is_empty() && w[1] != "myqcloud" {
                return Some(w[1].to_string());
            }
        }
    }

    // Backblaze B2: s3.<region>.backblazeb2.com
    if lower.ends_with(".backblazeb2.com") {
        let labels: Vec<&str> = lower.split('.').collect();
        for w in labels.windows(2) {
            if w[0] == "s3" && !w[1].is_empty() && w[1] != "backblazeb2" {
                return Some(w[1].to_string());
            }
        }
    }

    // AWS S3: s3.<region>.amazonaws.com, s3-<region>.amazonaws.com,
    // s3.dualstack.<region>.amazonaws.com, s3.fips.<region>.amazonaws.com, s3.amazonaws.com
    if lower.ends_with(".amazonaws.com") || lower.ends_with(".amazonaws.com.cn") {
        let labels: Vec<&str> = lower.split('.').collect();
        for (idx, &label) in labels.iter().enumerate() {
            if let Some(rest) = label.strip_prefix("s3-") {
                if !rest.is_empty() && rest != "accelerate" && rest != "control" {
                    return Some(rest.to_string());
                }
            }
            if label == "s3" {
                if let Some(&next) = labels.get(idx + 1) {
                    if matches!(next, "dualstack" | "fips") {
                        if let Some(&reg) = labels.get(idx + 2) {
                            if reg != "amazonaws" {
                                return Some(reg.to_string());
                            }
                        }
                    } else if next == "amazonaws" {
                        return Some("us-east-1".to_string());
                    } else if next != "accelerate" {
                        return Some(next.to_string());
                    }
                }
            }
        }
    }

    None
}

fn resolve_region(
    explicit: Option<&str>,
    normalized: &NormalizedEndpoint,
    provider: S3ProviderPreset,
) -> String {
    let trimmed = explicit.map(str::trim).unwrap_or("");
    if !trimmed.is_empty() {
        if trimmed.eq_ignore_ascii_case("auto") && provider != S3ProviderPreset::CloudflareR2 {
            if let Some(inferred) = normalized
                .inferred_region
                .clone()
                .or_else(|| infer_region_from_host(&normalized.host, provider))
            {
                return inferred;
            }
        }
        return trimmed.to_string();
    }
    if let Some(inferred) = normalized
        .inferred_region
        .clone()
        .or_else(|| infer_region_from_host(&normalized.host, provider))
    {
        return inferred;
    }
    if provider == S3ProviderPreset::CloudflareR2 {
        "auto".to_string()
    } else {
        "us-east-1".to_string()
    }
}

fn resolve_initial_addressing_style(
    requested: S3AddressingStyle,
    provider: S3ProviderPreset,
    host: &str,
    bucket: &str,
) -> S3AddressingStyle {
    match requested {
        S3AddressingStyle::Path => S3AddressingStyle::Path,
        S3AddressingStyle::VirtualHosted => S3AddressingStyle::VirtualHosted,
        S3AddressingStyle::Auto => {
            if is_ip_host(host) || host.eq_ignore_ascii_case("localhost") {
                return S3AddressingStyle::Path;
            }
            let effective_provider = infer_provider_from_host(host).unwrap_or(provider);
            match effective_provider {
                S3ProviderPreset::AliyunOss | S3ProviderPreset::TencentCos => {
                    S3AddressingStyle::VirtualHosted
                }
                S3ProviderPreset::AwsS3 => {
                    if bucket.contains('.') {
                        S3AddressingStyle::Path
                    } else {
                        S3AddressingStyle::VirtualHosted
                    }
                }
                S3ProviderPreset::CloudflareR2
                | S3ProviderPreset::BackblazeB2
                | S3ProviderPreset::Custom => S3AddressingStyle::Path,
            }
        }
    }
}

#[derive(Debug, Clone)]
struct NormalizedEndpoint {
    url: Url,
    endpoint_str: String,
    host: String,
    port: Option<u16>,
    inferred_provider: Option<S3ProviderPreset>,
    inferred_region: Option<String>,
}

fn format_url_origin_and_path(url: &Url) -> String {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or("");
    let port_suffix = match (scheme, url.port()) {
        ("https", Some(443)) | ("http", Some(80)) | (_, None) => String::new(),
        (_, Some(p)) => format!(":{p}"),
    };
    let path = url.path().trim_end_matches('/');
    if path.is_empty() {
        format!("{scheme}://{host}{port_suffix}")
    } else {
        format!("{scheme}://{host}{port_suffix}{path}")
    }
}

/// Normalizes an S3 endpoint:
/// - Expands bare 32-hex Cloudflare Account ID into `https://<id>.r2.cloudflarestorage.com`.
/// - Prepends `https://` (or `http://` only for local/private LAN hosts) when scheme is omitted.
/// - Enforces `https://` for all public hosts.
/// - Strips accidental duplicate `<bucket>.` host prefix or `/<bucket>` path suffix.
fn normalize_endpoint(
    raw_endpoint: &str,
    provider: S3ProviderPreset,
    bucket: &str,
) -> Result<NormalizedEndpoint, CommandError> {
    let trimmed = raw_endpoint.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "INVALID_ENDPOINT",
            "S3 endpoint URL (or Cloudflare Account ID) is required",
        ));
    }

    let expanded = if is_hex_32(trimmed) {
        format!(
            "https://{}.r2.cloudflarestorage.com",
            trimmed.to_ascii_lowercase()
        )
    } else if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        let host_probe = trimmed.split('/').next().unwrap_or(trimmed);
        let host_only = if host_probe.starts_with('[') {
            host_probe
                .split(']')
                .next()
                .map(|s| format!("{s}]"))
                .unwrap_or_else(|| host_probe.to_string())
        } else {
            host_probe.split(':').next().unwrap_or(host_probe).to_string()
        };
        if is_private_or_local_host(&host_only) {
            format!("http://{trimmed}")
        } else {
            format!("https://{trimmed}")
        }
    };

    let mut url = Url::parse(&expanded).map_err(|e| {
        CommandError::new("INVALID_ENDPOINT", format!("Invalid S3 endpoint URL: {e}"))
    })?;

    if !matches!(url.scheme(), "https" | "http") {
        return Err(CommandError::new(
            "INVALID_ENDPOINT",
            "S3 endpoint URL must use https:// (or http:// for localhost/LAN)",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(CommandError::new(
            "INVALID_ENDPOINT",
            "S3 endpoint URL must not embed credentials",
        ));
    }
    url.set_query(None);
    url.set_fragment(None);

    let mut host = url
        .host_str()
        .ok_or_else(|| CommandError::new("INVALID_ENDPOINT", "S3 endpoint is missing a host"))?
        .to_ascii_lowercase();

    if url.scheme() == "http" && !is_private_or_local_host(&host) {
        return Err(CommandError::new(
            "INSECURE_ENDPOINT",
            format!(
                "Plaintext http:// is only allowed for localhost or private LAN hosts; use https:// for {host}"
            ),
        ));
    }

    // Strip accidental duplicate `<bucket>.` host prefix copied from cloud consoles.
    let bucket_trimmed = bucket.trim();
    if !bucket_trimmed.is_empty() {
        let bucket_dot = format!("{}.", bucket_trimmed.to_ascii_lowercase());
        if let Some(rest) = host.strip_prefix(&bucket_dot) {
            if rest.contains('.') {
                host = rest.to_string();
                let _ = url.set_host(Some(&host));
            }
        }
    }

    // Strip accidental `/<bucket>` or `/<bucket>/` path suffix copied from cloud consoles.
    let raw_path = url.path().trim_end_matches('/').to_string();
    if !bucket_trimmed.is_empty() {
        let bucket_path = format!("/{bucket_trimmed}");
        if raw_path.eq_ignore_ascii_case(&bucket_path) {
            url.set_path("");
        } else if let Some(stripped) = raw_path.strip_suffix(&bucket_path) {
            if stripped.is_empty() || stripped.ends_with('/') {
                url.set_path(stripped);
            }
        } else {
            url.set_path(&raw_path);
        }
    } else {
        url.set_path(&raw_path);
    }

    let endpoint_str = format_url_origin_and_path(&url);
    let inferred_provider = infer_provider_from_host(&host);
    let effective_provider = inferred_provider.unwrap_or(provider);
    let inferred_region = infer_region_from_host(&host, effective_provider);
    let port = url.port_or_known_default();

    Ok(NormalizedEndpoint {
        url,
        endpoint_str,
        host,
        port,
        inferred_provider,
        inferred_region,
    })
}

fn slugify_vault_name(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace()) && !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    if !trimmed.is_empty() {
        trimmed.chars().take(48).collect()
    } else {
        let hash = sha256_hex(name.as_bytes());
        format!("vault-{}", &hash[..8])
    }
}

fn short_vault_id_suffix(vault_id: &str) -> String {
    let mut out = String::with_capacity(8);
    for ch in vault_id.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            if out.len() == 8 {
                return out;
            }
        }
    }
    let hash = sha256_hex(vault_id.as_bytes());
    hash[..8].to_string()
}

fn default_prefix_for_vault(vault_root: &Path, vault_id: &str) -> String {
    let folder_name = vault_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("vault");
    let slug = slugify_vault_name(folder_name);
    let suffix = short_vault_id_suffix(vault_id);
    format!("beread/{slug}-{suffix}/")
}

fn normalize_prefix(
    raw_prefix: Option<&str>,
    vault_root: Option<&Path>,
    vault_id: Option<&str>,
) -> Result<String, CommandError> {
    let fallback = || match (vault_root, vault_id) {
        (Some(root), Some(vid)) if !vid.trim().is_empty() => default_prefix_for_vault(root, vid),
        (Some(root), _) => {
            let path_hash = sha256_hex(root.to_string_lossy().as_bytes());
            default_prefix_for_vault(root, &path_hash[..8])
        }
        (None, Some(vid)) if !vid.trim().is_empty() => {
            format!("beread/vault-{}/", short_vault_id_suffix(vid))
        }
        (None, _) => "beread/vault/".to_string(),
    };

    let raw = raw_prefix.map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return Ok(fallback());
    }
    if raw.contains('\0') || raw.chars().any(|c| c.is_control()) {
        return Err(CommandError::new(
            "INVALID_PREFIX",
            "S3 prefix must not contain control characters",
        ));
    }
    let replaced = raw.replace('\\', "/");
    let mut segments = Vec::new();
    for seg in replaced.split('/') {
        let s = seg.trim();
        if s.is_empty() || s == "." {
            continue;
        }
        if s == ".." {
            return Err(CommandError::new(
                "INVALID_PREFIX",
                "S3 prefix must not contain '..' path segments",
            ));
        }
        segments.push(s);
    }
    if segments.is_empty() {
        return Ok(fallback());
    }
    Ok(format!("{}/", segments.join("/")))
}

fn prefixes_overlap(a: &str, b: &str) -> bool {
    let norm_a = if a.is_empty() || a.ends_with('/') {
        a.to_string()
    } else {
        format!("{a}/")
    };
    let norm_b = if b.is_empty() || b.ends_with('/') {
        b.to_string()
    } else {
        format!("{b}/")
    };
    norm_a.is_empty()
        || norm_b.is_empty()
        || norm_a == norm_b
        || norm_a.starts_with(&norm_b)
        || norm_b.starts_with(&norm_a)
}

fn mask_access_key_id(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        let head: String = chars.iter().take(2).collect();
        return format!("{head}****");
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}...{tail}")
}

fn validate_bucket_name(raw: &str) -> Result<String, CommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "INVALID_BUCKET",
            "S3 bucket name is required",
        ));
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(CommandError::new(
            "INVALID_BUCKET",
            format!("Invalid S3 bucket name: {trimmed}"),
        ));
    }
    Ok(trimmed.to_string())
}

// ============================================================================
// Lightweight XML Parser (with Single-Pass XML Entity Decoding)
// ============================================================================

fn xml_unescape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        if let Some(semi_idx) = after_amp.find(';') {
            let entity = &after_amp[..semi_idx];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after_amp[semi_idx + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    out
}

fn strip_cdata_and_unescape(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed
        .strip_prefix("<![CDATA[")
        .and_then(|s| s.strip_suffix("]]>"))
    {
        return inner.to_string();
    }
    xml_unescape(raw)
}

/// Extracts all inner substrings for `<tag ...>...</tag>` elements (supports optional attributes
/// and namespace prefixes such as `<s3:Key>`).
fn extract_xml_blocks(xml: &str, tag: &str) -> Vec<String> {
    let mut results = Vec::new();
    let bytes = xml.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if bytes[i] == b'<' {
            let open_start = i + 1;
            if open_start < len && bytes[open_start] != b'/' && bytes[open_start] != b'!' && bytes[open_start] != b'?' {
                let mut name_end = open_start;
                while name_end < len
                    && !bytes[name_end].is_ascii_whitespace()
                    && bytes[name_end] != b'>'
                    && bytes[name_end] != b'/'
                {
                    name_end += 1;
                }
                let raw_name = &xml[open_start..name_end];
                let local_name = raw_name.rsplit_once(':').map(|(_, r)| r).unwrap_or(raw_name);
                if local_name == tag {
                    if let Some(gt_rel) = xml[name_end..].find('>') {
                        let open_gt = name_end + gt_rel;
                        if open_gt > name_end && bytes[open_gt - 1] == b'/' {
                            results.push(String::new());
                            i = open_gt + 1;
                            continue;
                        }
                        let body_start = open_gt + 1;
                        let close_marker = format!("</{raw_name}>");
                        if let Some(close_rel) = xml[body_start..].find(&close_marker) {
                            let body_end = body_start + close_rel;
                            results.push(xml[body_start..body_end].to_string());
                            i = body_end + close_marker.len();
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    results
}

fn extract_xml_tag_text(xml: &str, tag: &str) -> Option<String> {
    extract_xml_blocks(xml, tag)
        .into_iter()
        .next()
        .map(|s| strip_cdata_and_unescape(&s))
}

#[derive(Debug, Clone)]
struct S3ObjectSummary {
    key: String,
    etag: String,
}

#[derive(Debug, Clone)]
struct ListObjectsPage {
    objects: Vec<S3ObjectSummary>,
    is_truncated: bool,
    next_continuation_token: Option<String>,
}

fn parse_list_objects_v2_xml(xml: &str) -> ListObjectsPage {
    let url_encoded = extract_xml_tag_text(xml, "EncodingType")
        .map(|v| v.eq_ignore_ascii_case("url"))
        .unwrap_or(false);
    let is_truncated = extract_xml_tag_text(xml, "IsTruncated")
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let next_continuation_token = extract_xml_tag_text(xml, "NextContinuationToken")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut objects = Vec::new();
    for block in extract_xml_blocks(xml, "Contents") {
        let Some(raw_key) = extract_xml_tag_text(&block, "Key") else {
            continue;
        };
        let key = if url_encoded {
            percent_decode(&raw_key)
        } else {
            raw_key
        };
        let etag = extract_xml_tag_text(&block, "ETag")
            .unwrap_or_default()
            .trim()
            .trim_matches('"')
            .to_string();
        objects.push(S3ObjectSummary { key, etag });
    }

    ListObjectsPage {
        objects,
        is_truncated,
        next_continuation_token,
    }
}

fn parse_list_buckets_xml(xml: &str) -> Vec<String> {
    let mut names = Vec::new();
    for block in extract_xml_blocks(xml, "Bucket") {
        if let Some(name) = extract_xml_tag_text(&block, "Name") {
            let trimmed = name.trim().to_string();
            if !trimmed.is_empty() && !names.contains(&trimmed) {
                names.push(trimmed);
            }
        }
    }
    names.sort();
    names
}

#[derive(Debug, Clone, Default)]
struct S3ErrorXml {
    code: Option<String>,
    message: Option<String>,
    region: Option<String>,
    server_time: Option<String>,
}

fn parse_s3_error_xml(xml: &str) -> S3ErrorXml {
    S3ErrorXml {
        code: extract_xml_tag_text(xml, "Code").filter(|s| !s.is_empty()),
        message: extract_xml_tag_text(xml, "Message").filter(|s| !s.is_empty()),
        region: extract_xml_tag_text(xml, "Region").filter(|s| !s.is_empty()),
        server_time: extract_xml_tag_text(xml, "ServerTime").filter(|s| !s.is_empty()),
    }
}

// ============================================================================
// Pure-Rust SigV4 Signer & Self-Healing S3 Client
// ============================================================================

#[derive(Debug, Clone)]
struct SigV4SignedHeaders {
    amz_date: String,
    payload_hash: String,
    authorization: String,
    #[cfg(test)]
    signature: String,
}

fn canonical_query_string(query: &[(String, String)]) -> String {
    if query.is_empty() {
        return String::new();
    }
    let mut encoded: Vec<(String, String)> = query
        .iter()
        .map(|(k, v)| (aws_uri_encode(k, true), aws_uri_encode(v, true)))
        .collect();
    encoded.sort();
    encoded
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// Computes AWS Signature Version 4 headers for an S3 HTTP request using actual SHA-256
/// payload signing (`x-amz-content-sha256`).
fn sign_sigv4_request(
    method: &str,
    canonical_uri: &str,
    query: &[(String, String)],
    host_header: &str,
    extra_headers: &[(&str, &str)],
    payload: &[u8],
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
    unix_secs: i64,
) -> SigV4SignedHeaders {
    let (amz_date, date_stamp) = format_amz_timestamps(unix_secs);
    let payload_hash = sha256_hex(payload);

    let mut headers_map: BTreeMap<String, String> = BTreeMap::new();
    headers_map.insert("host".to_string(), host_header.trim().to_string());
    headers_map.insert("x-amz-content-sha256".to_string(), payload_hash.clone());
    headers_map.insert("x-amz-date".to_string(), amz_date.clone());
    for &(k, v) in extra_headers {
        let lower_k = k.trim().to_ascii_lowercase();
        let trimmed_v = v.trim().to_string();
        headers_map.insert(lower_k, trimmed_v);
    }

    let mut canonical_headers = String::new();
    let mut signed_header_names = Vec::with_capacity(headers_map.len());
    for (k, v) in &headers_map {
        canonical_headers.push_str(k);
        canonical_headers.push(':');
        canonical_headers.push_str(v);
        canonical_headers.push('\n');
        signed_header_names.push(k.as_str());
    }
    let signed_headers = signed_header_names.join(";");
    let canonical_query = canonical_query_string(query);

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let canonical_request_hash = sha256_hex(canonical_request.as_bytes());
    let credential_scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign =
        format!("AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{canonical_request_hash}");

    let k_secret = format!("AWS4{secret_access_key}");
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex_encode_lower(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );

    SigV4SignedHeaders {
        amz_date,
        payload_hash,
        authorization,
        #[cfg(test)]
        signature,
    }
}

struct S3HttpResponse {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

/// Returns `true` when an S3-compatible provider signals that conditional `PUT`
/// (`If-None-Match: *`) is unsupported—either via HTTP `501 Not Implemented` or
/// via a non-success HTTP status (such as Aliyun OSS's `400 Bad Request`) carrying
/// an XML `<Code>NotImplemented</Code>` error.
fn is_conditional_put_not_implemented(resp: &S3HttpResponse) -> bool {
    if resp.status == StatusCode::NOT_IMPLEMENTED {
        return true;
    }
    if resp.status.is_success() {
        return false;
    }
    let body_str = String::from_utf8_lossy(&resp.body);
    parse_s3_error_xml(&body_str)
        .code
        .as_deref()
        .map(|c| c.trim().eq_ignore_ascii_case("NotImplemented"))
        .unwrap_or(false)
}

#[derive(Clone)]
struct S3Client {
    http: reqwest::Client,
    endpoint_url: Url,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    region: Arc<RwLock<String>>,
    addressing_style: Arc<RwLock<S3AddressingStyle>>,
    allow_style_flip: bool,
    clock_offset_secs: Arc<AtomicI64>,
}

impl S3Client {
    fn new(
        normalized: &NormalizedEndpoint,
        provider: S3ProviderPreset,
        bucket: String,
        region: String,
        requested_style: S3AddressingStyle,
        access_key_id: String,
        secret_access_key: String,
    ) -> Result<Self, CommandError> {
        let http = shared_http_client()?;

        let initial_style =
            resolve_initial_addressing_style(requested_style, provider, &normalized.host, &bucket);

        Ok(Self {
            http,
            endpoint_url: normalized.url.clone(),
            bucket,
            access_key_id,
            secret_access_key,
            region: Arc::new(RwLock::new(region)),
            addressing_style: Arc::new(RwLock::new(initial_style)),
            allow_style_flip: requested_style == S3AddressingStyle::Auto,
            clock_offset_secs: Arc::new(AtomicI64::new(0)),
        })
    }

    fn current_region(&self) -> String {
        self.region
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn current_addressing_style(&self) -> S3AddressingStyle {
        *self
            .addressing_style
            .read()
            .unwrap_or_else(|p| p.into_inner())
    }

    fn build_target(
        &self,
        use_bucket: bool,
        key: &str,
        style: S3AddressingStyle,
    ) -> Result<(String, String, String), CommandError> {
        let scheme = self.endpoint_url.scheme();
        let base_host = self
            .endpoint_url
            .host_str()
            .ok_or_else(|| CommandError::new("INVALID_ENDPOINT", "Missing endpoint host"))?;
        let port_suffix = match (scheme, self.endpoint_url.port()) {
            ("https", Some(443)) | ("http", Some(80)) | (_, None) => String::new(),
            (_, Some(p)) => format!(":{p}"),
        };
        let base_path = self.endpoint_url.path().trim_end_matches('/');

        let encoded_key = if key.is_empty() {
            String::new()
        } else {
            aws_uri_encode(key.trim_start_matches('/'), false)
        };

        if !use_bucket || self.bucket.is_empty() {
            let host_header = format!("{base_host}{port_suffix}");
            let canonical_uri = if base_path.is_empty() {
                if encoded_key.is_empty() {
                    "/".to_string()
                } else {
                    format!("/{encoded_key}")
                }
            } else if encoded_key.is_empty() {
                format!("{base_path}/")
            } else {
                format!("{base_path}/{encoded_key}")
            };
            let full_base = format!("{scheme}://{host_header}{canonical_uri}");
            return Ok((host_header, canonical_uri, full_base));
        }

        let effective_style = if style == S3AddressingStyle::VirtualHosted
            && (is_ip_host(base_host) || base_host.eq_ignore_ascii_case("localhost"))
        {
            S3AddressingStyle::Path
        } else {
            style
        };

        match effective_style {
            S3AddressingStyle::VirtualHosted => {
                let host_header = format!("{}.{base_host}{port_suffix}", self.bucket);
                let canonical_uri = if base_path.is_empty() {
                    if encoded_key.is_empty() {
                        "/".to_string()
                    } else {
                        format!("/{encoded_key}")
                    }
                } else if encoded_key.is_empty() {
                    format!("{base_path}/")
                } else {
                    format!("{base_path}/{encoded_key}")
                };
                let full_base = format!("{scheme}://{host_header}{canonical_uri}");
                Ok((host_header, canonical_uri, full_base))
            }
            S3AddressingStyle::Path | S3AddressingStyle::Auto => {
                let host_header = format!("{base_host}{port_suffix}");
                let enc_bucket = aws_uri_encode(&self.bucket, true);
                let canonical_uri = if encoded_key.is_empty() {
                    if base_path.is_empty() {
                        format!("/{enc_bucket}")
                    } else {
                        format!("{base_path}/{enc_bucket}")
                    }
                } else if base_path.is_empty() {
                    format!("/{enc_bucket}/{encoded_key}")
                } else {
                    format!("{base_path}/{enc_bucket}/{encoded_key}")
                };
                let full_base = format!("{scheme}://{host_header}{canonical_uri}");
                Ok((host_header, canonical_uri, full_base))
            }
        }
    }

    fn try_adjust_clock_offset(&self, headers: &HeaderMap, err_xml: &S3ErrorXml, sent_unix: i64) -> bool {
        let server_secs = err_xml
            .server_time
            .as_deref()
            .and_then(parse_iso8601_utc_secs)
            .or_else(|| {
                headers
                    .get(DATE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_http_date_secs)
            });

        let Some(server_secs) = server_secs else {
            return false;
        };

        let is_skew_code = err_xml
            .code
            .as_deref()
            .map(|c| c.eq_ignore_ascii_case("RequestTimeTooSkewed"))
            .unwrap_or(false);
        let skew = (server_secs - sent_unix).abs();
        if is_skew_code || skew > CLOCK_SKEW_THRESHOLD_SECS {
            let new_offset = server_secs - current_unix_secs();
            self.clock_offset_secs.store(new_offset, Ordering::Relaxed);
            log::warn!(
                "S3 clock skew detected (delta={}s); adjusting signing clock offset and retrying",
                server_secs - sent_unix
            );
            return true;
        }
        false
    }

    fn try_adjust_region_or_style(
        &self,
        status: StatusCode,
        headers: &HeaderMap,
        err_xml: &S3ErrorXml,
        use_bucket: bool,
    ) -> bool {
        if !matches!(
            status,
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::BAD_REQUEST
        ) {
            return false;
        }

        let mut adjusted = false;

        let hinted_region = headers
            .get("x-amz-bucket-region")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| err_xml.region.clone());

        if let Some(new_region) = hinted_region {
            let mut guard = self.region.write().unwrap_or_else(|p| p.into_inner());
            if *guard != new_region {
                log::info!("S3 auto-healed signing region from '{}' to '{}'", *guard, new_region);
                *guard = new_region;
                adjusted = true;
            }
        }

        if use_bucket && self.allow_style_flip {
            let base_host = self.endpoint_url.host_str().unwrap_or("");
            let can_virtual = !is_ip_host(base_host) && !base_host.eq_ignore_ascii_case("localhost");
            let code_hints_style = err_xml
                .code
                .as_deref()
                .map(|c| {
                    matches!(
                        c,
                        "PermanentRedirect"
                            | "TemporaryRedirect"
                            | "SecondLevelDomainForbidden"
                            | "InvalidRequest"
                            | "AuthorizationHeaderMalformed"
                    )
                })
                .unwrap_or(false);
            let msg_hints_style = err_xml
                .message
                .as_deref()
                .map(|m| {
                    let l = m.to_ascii_lowercase();
                    l.contains("virtual")
                        || l.contains("path-style")
                        || l.contains("second level domain")
                        || l.contains("specified endpoint")
                })
                .unwrap_or(false);
            let location_present = headers.get(LOCATION).is_some();

            if !adjusted && (code_hints_style || msg_hints_style || location_present || status.is_redirection()) {
                let mut guard = self
                    .addressing_style
                    .write()
                    .unwrap_or_else(|p| p.into_inner());
                let next_style = match *guard {
                    S3AddressingStyle::Path if can_virtual => Some(S3AddressingStyle::VirtualHosted),
                    S3AddressingStyle::VirtualHosted => Some(S3AddressingStyle::Path),
                    _ => None,
                };
                if let Some(next) = next_style {
                    log::info!(
                        "S3 auto-healed addressing style from {:?} to {:?}",
                        *guard,
                        next
                    );
                    *guard = next;
                    adjusted = true;
                }
            }
        }

        adjusted
    }

    async fn send_signed(
        &self,
        method: Method,
        use_bucket: bool,
        key: &str,
        query: &[(String, String)],
        body: Vec<u8>,
        content_type: Option<&str>,
    ) -> Result<S3HttpResponse, CommandError> {
        self.send_signed_with_precondition(method, use_bucket, key, query, body, content_type, false)
            .await
    }

    async fn send_signed_with_precondition(
        &self,
        method: Method,
        use_bucket: bool,
        key: &str,
        query: &[(String, String)],
        body: Vec<u8>,
        content_type: Option<&str>,
        if_none_match_star: bool,
    ) -> Result<S3HttpResponse, CommandError> {
        const MAX_ATTEMPTS: usize = 3;

        for attempt in 0..MAX_ATTEMPTS {
            let region = self.current_region();
            let style = self.current_addressing_style();
            let (host_header, canonical_uri, base_url) =
                self.build_target(use_bucket, key, style)?;
            let query_str = canonical_query_string(query);
            let full_url = if query_str.is_empty() {
                base_url
            } else {
                format!("{base_url}?{query_str}")
            };

            let sent_unix = current_unix_secs() + self.clock_offset_secs.load(Ordering::Relaxed);
            let mut extra_headers: Vec<(&str, &str)> = Vec::new();
            if let Some(ct) = content_type {
                extra_headers.push(("content-type", ct));
            }
            if if_none_match_star {
                extra_headers.push(("if-none-match", "*"));
            }

            let signed = sign_sigv4_request(
                method.as_str(),
                &canonical_uri,
                query,
                &host_header,
                &extra_headers,
                &body,
                &region,
                &self.access_key_id,
                &self.secret_access_key,
                sent_unix,
            );

            let mut req_headers = HeaderMap::new();
            req_headers.insert(
                HOST,
                HeaderValue::from_str(&host_header).map_err(|e| {
                    CommandError::new("INVALID_HEADER", format!("Invalid Host header: {e}"))
                })?,
            );
            req_headers.insert(
                HeaderName::from_static("x-amz-date"),
                HeaderValue::from_str(&signed.amz_date).map_err(|e| {
                    CommandError::new("INVALID_HEADER", format!("Invalid x-amz-date header: {e}"))
                })?,
            );
            req_headers.insert(
                HeaderName::from_static("x-amz-content-sha256"),
                HeaderValue::from_str(&signed.payload_hash).map_err(|e| {
                    CommandError::new(
                        "INVALID_HEADER",
                        format!("Invalid x-amz-content-sha256 header: {e}"),
                    )
                })?,
            );
            req_headers.insert(
                HeaderName::from_static("authorization"),
                HeaderValue::from_str(&signed.authorization).map_err(|e| {
                    CommandError::new(
                        "INVALID_HEADER",
                        format!("Invalid Authorization header: {e}"),
                    )
                })?,
            );
            if let Some(ct) = content_type {
                req_headers.insert(
                    CONTENT_TYPE,
                    HeaderValue::from_str(ct).map_err(|e| {
                        CommandError::new(
                            "INVALID_HEADER",
                            format!("Invalid Content-Type header: {e}"),
                        )
                    })?,
                );
            }
            if if_none_match_star {
                req_headers.insert(
                    HeaderName::from_static("if-none-match"),
                    HeaderValue::from_static("*"),
                );
            }

            if matches!(method, Method::PUT | Method::POST) || !body.is_empty() {
                req_headers.insert(CONTENT_LENGTH, HeaderValue::from(body.len()));
            }

            let response = match self
                .http
                .request(method.clone(), &full_url)
                .headers(req_headers)
                .body(body.clone())
                .send()
                .await
            {
                Ok(resp) => resp,
                Err(e) => {
                    let is_transient = e.is_connect() || e.is_timeout() || e.is_request();
                    if is_transient && attempt + 1 < MAX_ATTEMPTS {
                        let backoff_ms = 150 * (attempt as u64 + 1);
                        let safe_err = redact_sensitive_text(&e.to_string());
                        log::warn!(
                            "Transient S3 transport error on attempt {}/{MAX_ATTEMPTS} ({safe_err}); retrying after {backoff_ms}ms",
                            attempt + 1
                        );
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                        continue;
                    }
                    let safe_err = redact_sensitive_text(&e.to_string());
                    return Err(CommandError::new(
                        "S3_NETWORK_ERROR",
                        format!("S3 request failed: {safe_err}"),
                    ));
                }
            };

            let status = response.status();
            let resp_headers = response.headers().clone();
            let resp_bytes = match response.bytes().await {
                Ok(b) => b,
                Err(e) => {
                    let is_transient =
                        e.is_connect() || e.is_timeout() || e.is_request() || e.is_body();
                    if is_transient && attempt + 1 < MAX_ATTEMPTS {
                        let backoff_ms = 150 * (attempt as u64 + 1);
                        let safe_err = redact_sensitive_text(&e.to_string());
                        log::warn!(
                            "Transient S3 response read error on attempt {}/{MAX_ATTEMPTS} ({safe_err}); retrying after {backoff_ms}ms",
                            attempt + 1
                        );
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                        continue;
                    }
                    let safe_err = redact_sensitive_text(&e.to_string());
                    return Err(CommandError::new(
                        "S3_NETWORK_ERROR",
                        format!("Failed to read S3 response body: {safe_err}"),
                    ));
                }
            };

            if attempt + 1 < MAX_ATTEMPTS {
                if status == StatusCode::FORBIDDEN {
                    let xml_text = String::from_utf8_lossy(&resp_bytes);
                    let err_xml = parse_s3_error_xml(&xml_text);
                    if self.try_adjust_clock_offset(&resp_headers, &err_xml, sent_unix) {
                        continue;
                    }
                }
                if matches!(
                    status,
                    StatusCode::MOVED_PERMANENTLY
                        | StatusCode::TEMPORARY_REDIRECT
                        | StatusCode::BAD_REQUEST
                ) {
                    let xml_text = String::from_utf8_lossy(&resp_bytes);
                    let err_xml = parse_s3_error_xml(&xml_text);
                    if self.try_adjust_region_or_style(status, &resp_headers, &err_xml, use_bucket) {
                        continue;
                    }
                }
                if status == StatusCode::TOO_MANY_REQUESTS
                    || (status.is_server_error() && status != StatusCode::NOT_IMPLEMENTED)
                {
                    tokio::time::sleep(Duration::from_millis(200 * (attempt as u64 + 1))).await;
                    continue;
                }
            }

            return Ok(S3HttpResponse {
                status,
                headers: resp_headers,
                body: resp_bytes.to_vec(),
            });
        }

        Err(CommandError::new(
            "S3_REQUEST_FAILED",
            "S3 request exhausted retry attempts",
        ))
    }

    fn format_http_error(context: &str, resp: &S3HttpResponse) -> CommandError {
        let body_str = String::from_utf8_lossy(&resp.body);
        let parsed = parse_s3_error_xml(&body_str);
        let code = parsed
            .code
            .unwrap_or_else(|| format!("HTTP_{}", resp.status.as_u16()));
        let detail = parsed
            .message
            .map(|m| redact_sensitive_text(&m))
            .unwrap_or_else(|| format!("HTTP {}", resp.status));
        CommandError::new("S3_HTTP_ERROR", format!("{context} ({code}): {detail}"))
    }

    async fn list_buckets(&self) -> Result<Vec<String>, CommandError> {
        let resp = self
            .send_signed(Method::GET, false, "", &[], Vec::new(), None)
            .await?;
        if resp.status == StatusCode::FORBIDDEN {
            return Err(CommandError::new(
                "S3_LIST_BUCKETS_DENIED",
                "This access key does not have permission to list all buckets. Enter the bucket name directly.",
            ));
        }
        if !resp.status.is_success() {
            return Err(Self::format_http_error("Failed to list S3 buckets", &resp));
        }
        let xml = String::from_utf8_lossy(&resp.body);
        Ok(parse_list_buckets_xml(&xml))
    }

    async fn list_objects_v2(&self, prefix: &str) -> Result<Vec<S3ObjectSummary>, CommandError> {
        let mut all_objects = Vec::new();
        let mut continuation_token: Option<String> = None;

        for _page in 0..500 {
            let mut query = vec![("list-type".to_string(), "2".to_string())];
            if !prefix.is_empty() {
                query.push(("prefix".to_string(), prefix.to_string()));
            }
            if let Some(ref token) = continuation_token {
                query.push(("continuation-token".to_string(), token.clone()));
            }

            let resp = self
                .send_signed(Method::GET, true, "", &query, Vec::new(), None)
                .await?;
            if !resp.status.is_success() {
                return Err(Self::format_http_error("Failed to list S3 objects", &resp));
            }
            let xml = String::from_utf8_lossy(&resp.body);
            let page = parse_list_objects_v2_xml(&xml);
            all_objects.extend(page.objects);

            if page.is_truncated {
                if let Some(next_token) = page.next_continuation_token {
                    continuation_token = Some(next_token);
                    continue;
                }
            }
            break;
        }

        Ok(all_objects)
    }

    async fn head_object(&self, key: &str) -> Result<Option<String>, CommandError> {
        Ok(self.head_object_with_len(key).await?.map(|(etag, _)| etag))
    }

    async fn head_object_with_len(
        &self,
        key: &str,
    ) -> Result<Option<(String, Option<u64>)>, CommandError> {
        let resp = self
            .send_signed(Method::HEAD, true, key, &[], Vec::new(), None)
            .await?;
        if resp.status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status.is_success() {
            return Err(Self::format_http_error(
                &format!("HEAD failed for {key}"),
                &resp,
            ));
        }
        let etag = resp
            .headers
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim()
            .trim_matches('"')
            .to_string();
        let content_len = resp
            .headers
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());
        Ok(Some((etag, content_len)))
    }

    async fn get_object(&self, key: &str) -> Result<Option<(Vec<u8>, Option<String>)>, CommandError> {
        let resp = self
            .send_signed(Method::GET, true, key, &[], Vec::new(), None)
            .await?;
        if resp.status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status.is_success() {
            return Err(Self::format_http_error(
                &format!("GET failed for {key}"),
                &resp,
            ));
        }
        let etag = resp
            .headers
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty());
        Ok(Some((resp.body, etag)))
    }

    async fn put_object(
        &self,
        key: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> Result<Option<String>, CommandError> {
        let resp = self
            .send_signed(Method::PUT, true, key, &[], body, Some(content_type))
            .await?;
        if !resp.status.is_success() {
            return Err(Self::format_http_error(
                &format!("PUT failed for {key}"),
                &resp,
            ));
        }
        let etag = resp
            .headers
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty());
        Ok(etag)
    }

    async fn put_object_create_only(
        &self,
        key: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> Result<Option<String>, CommandError> {
        let resp = self
            .send_signed_with_precondition(
                Method::PUT,
                true,
                key,
                &[],
                body.clone(),
                Some(content_type),
                true,
            )
            .await?;
        if resp.status == StatusCode::PRECONDITION_FAILED || resp.status == StatusCode::CONFLICT {
            return Err(CommandError::new(
                "E2EE_CONCURRENT_INIT_CONFLICT",
                format!(
                    "Remote object '{key}' already exists (concurrent vault initialization detected); aborting to protect existing keys."
                ),
            ));
        }
        if is_conditional_put_not_implemented(&resp) {
            return self
                .put_object_create_only_via_fenced_claim(key, body, content_type)
                .await;
        }
        if !resp.status.is_success() {
            return Err(Self::format_http_error(
                &format!("Conditional PUT failed for {key}"),
                &resp,
            ));
        }
        let etag = resp
            .headers
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty());
        Ok(etag)
    }

    async fn put_object_create_only_via_fenced_claim(
        &self,
        key: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> Result<Option<String>, CommandError> {
        if self.head_object(key).await?.is_some() {
            return Err(CommandError::new(
                "E2EE_CONCURRENT_INIT_CONFLICT",
                format!(
                    "Remote object '{key}' already exists (concurrent vault initialization detected); aborting to protect existing keys."
                ),
            ));
        }

        // Fencing protocol for S3-compatible providers (e.g. Aliyun OSS over SigV4) that do not
        // implement `If-None-Match: *`: write a unique immutable claim object first, then run
        // `LIST(<key>.init-claim.)` strictly before `HEAD(<key>)`, and only delete the claim
        // AFTER `PUT(<key>)` completes. Under strong read-after-write consistency, any concurrent
        // or stalled peer MUST observe either our active claim in `LIST` or the committed `key`
        // in `HEAD`, preventing late unconditional overwrites of an initialized vault's keys.
        let claim_prefix = format!("{key}.init-claim.");
        let claim_key = format!("{claim_prefix}{}", uuid::Uuid::new_v4());
        self.put_object(
            &claim_key,
            b"{\"claim\":1}".to_vec(),
            "application/json; charset=utf-8",
        )
        .await?;

        let fence_check: Result<(), CommandError> = async {
            let claims = self.list_objects_v2(&claim_prefix).await?;
            let exclusive_claim = claims.len() == 1 && claims[0].key == claim_key;
            if !exclusive_claim || self.head_object(key).await?.is_some() {
                return Err(CommandError::new(
                    "E2EE_CONCURRENT_INIT_CONFLICT",
                    format!(
                        "Remote object '{key}' already exists or is being initialized concurrently; aborting to protect existing keys."
                    ),
                ));
            }
            Ok(())
        }
        .await;

        if let Err(err) = fence_check {
            let _ = self.delete_object(&claim_key).await;
            return Err(err);
        }

        let put_result = self.put_object(key, body, content_type).await;
        let _ = self.delete_object(&claim_key).await;
        put_result
    }

    async fn delete_object(&self, key: &str) -> Result<(), CommandError> {
        let resp = self
            .send_signed(Method::DELETE, true, key, &[], Vec::new(), None)
            .await?;
        if resp.status == StatusCode::NOT_FOUND || resp.status.is_success() {
            return Ok(());
        }
        Err(Self::format_http_error(
            &format!("DELETE failed for {key}"),
            &resp,
        ))
    }
}

// ============================================================================
// Secure Local Storage (`<app_support_dir>/s3-sync/`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialsStoreFile {
    #[allow(dead_code)]
    version: u32,
    vaults: BTreeMap<String, StoredVaultCredential>,
}

impl Default for CredentialsStoreFile {
    fn default() -> Self {
        Self {
            version: CREDENTIALS_STORE_VERSION,
            vaults: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredVaultCredential {
    provider: S3ProviderPreset,
    endpoint: String,
    region: String,
    bucket: String,
    prefix: String,
    addressing_style: S3AddressingStyle,
    access_key_id: String,
    secret_access_key: String,
    auto_sync_enabled: bool,
    #[serde(default)]
    encryption_mode: S3EncryptionMode,
    #[serde(default = "default_true")]
    remember_device_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    legacy_plaintext_prefix: Option<String>,
    #[allow(dead_code)]
    updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalKeystoreFile {
    version: u32,
    vaults: BTreeMap<String, StoredWrappedVmk>,
}

impl Default for LocalKeystoreFile {
    fn default() -> Self {
        Self {
            version: KEYSTORE_VERSION,
            vaults: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredWrappedVmk {
    wrapped_vmk_b64: String,
    updated_at_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SchemaVersionProbe {
    #[serde(default)]
    schema_version: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceIdentity {
    device_id: String,
    device_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ManifestEntry {
    sha256: String,
    #[allow(dead_code)]
    size: u64,
    modified_ms: u64,
    deleted: bool,
    rev_ms: u64,
    writer_device_id: String,
    #[serde(default)]
    clock: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteDeviceManifest {
    schema_version: u32,
    #[allow(dead_code)]
    device_id: String,
    #[allow(dead_code)]
    device_name: String,
    #[allow(dead_code)]
    platform: String,
    #[allow(dead_code)]
    updated_at_ms: u64,
    entries: BTreeMap<String, ManifestEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteVaultMeta {
    schema_version: u32,
    #[serde(default)]
    vault_id: Option<String>,
    #[serde(default)]
    vault_name: String,
    #[allow(dead_code)]
    #[serde(default)]
    created_at_ms: u64,
    #[allow(dead_code)]
    #[serde(default)]
    updated_at_ms: u64,
    #[allow(dead_code)]
    #[serde(default)]
    last_writer_device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encryption: Option<S3EncryptionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cipher_suite: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encrypted_vault_name_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    header_mac_b64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeMigrationBeacon {
    schema_version: u32,
    target_mode: S3EncryptionMode,
    from_prefix: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from_vault_id: Option<String>,
    to_prefix: String,
    to_vault_id: String,
    migrated_at_ms: u64,
    migrated_by_device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedRemoteDevice {
    etag: String,
    manifest: RemoteDeviceManifest,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CachedFileStat {
    size: u64,
    modified_ms: u64,
    sha256: String,
    #[serde(default)]
    dev: Option<u64>,
    #[serde(default)]
    ino: Option<u64>,
    #[serde(default)]
    mtime_nsec: Option<i64>,
    #[serde(default)]
    ctime_sec: Option<i64>,
    #[serde(default)]
    ctime_nsec: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalSyncState {
    #[allow(dead_code)]
    schema_version: u32,
    #[allow(dead_code)]
    vault_path: String,
    #[serde(default)]
    vault_id: String,
    #[serde(default)]
    bound_remote_vault_id: Option<String>,
    #[serde(default)]
    encryption_mode: Option<S3EncryptionMode>,
    device_id: String,
    device_name: String,
    #[serde(default)]
    manifest_published: bool,
    #[serde(default)]
    last_synced_at_ms: Option<u64>,
    #[serde(default)]
    base_entries: BTreeMap<String, ManifestEntry>,
    #[serde(default)]
    remote_device_etags: BTreeMap<String, CachedRemoteDevice>,
    #[serde(default)]
    observed_remote_manifest_ms: BTreeMap<String, u64>,
    #[serde(default)]
    stat_cache: BTreeMap<String, CachedFileStat>,
    #[serde(default)]
    legacy_beacon_checked: bool,
    #[serde(default)]
    pending_legacy_beacon_publish: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_beacon_from_vault_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_follow_to_prefix: Option<String>,
}

fn default_s3_store_dir() -> PathBuf {
    app_support_dir().join("s3-sync")
}

fn credentials_path(store_dir: &Path) -> PathBuf {
    store_dir.join("credentials.json")
}

fn device_identity_path(store_dir: &Path) -> PathBuf {
    store_dir.join("device.json")
}

fn device_key_path(store_dir: &Path) -> PathBuf {
    store_dir.join(DEVICE_KEY_FILENAME)
}

fn keystore_path(store_dir: &Path) -> PathBuf {
    store_dir.join(KEYSTORE_FILENAME)
}

fn vault_state_path(store_dir: &Path, canon_vault: &Path) -> PathBuf {
    let vault_key = canon_vault.to_string_lossy();
    let hash = sha256_hex(vault_key.as_bytes());
    store_dir.join("state").join(format!("{}.json", &hash[..32]))
}

fn s3_sync_snapshots_base_dir(store_dir: &Path) -> PathBuf {
    if store_dir == default_s3_store_dir() {
        app_support_dir().join("s3-sync-snapshots")
    } else {
        store_dir.join("s3-sync-snapshots")
    }
}

#[cfg(test)]
fn s3_sync_vault_snapshots_dir(store_dir: &Path, canon_vault: &Path) -> PathBuf {
    let vault_key = canon_vault.to_string_lossy();
    let hash = sha256_hex(vault_key.as_bytes());
    s3_sync_snapshots_base_dir(store_dir).join(&hash[..16])
}

fn ensure_private_dir(dir: &Path) -> Result<(), CommandError> {
    if let Ok(meta) = std_fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "UNSAFE_STORAGE_PATH",
                format!("Refusing to use symlinked directory: {}", dir.display()),
            ));
        }
        if !meta.is_dir() {
            return Err(CommandError::new(
                "UNSAFE_STORAGE_PATH",
                format!("Expected directory but found file: {}", dir.display()),
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std_fs::set_permissions(dir, std_fs::Permissions::from_mode(0o700));
        }
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let mut builder = std_fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(dir)
            .map_err(|e| CommandError::io("Failed to create S3 sync storage directory", e))?;
        let _ = std_fs::set_permissions(dir, std_fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        std_fs::create_dir_all(dir)
            .map_err(|e| CommandError::io("Failed to create S3 sync storage directory", e))?;
    }

    let meta = std_fs::symlink_metadata(dir)
        .map_err(|e| CommandError::io("Failed to verify S3 sync storage directory", e))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(CommandError::new(
            "UNSAFE_STORAGE_PATH",
            format!("Unsafe S3 storage directory state: {}", dir.display()),
        ));
    }
    Ok(())
}

fn read_private_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, CommandError> {
    match std_fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_STORAGE_PATH",
                    format!("Refusing to read symlinked file: {}", path.display()),
                ));
            }
            if !meta.is_file() {
                return Err(CommandError::new(
                    "UNSAFE_STORAGE_PATH",
                    format!("Expected regular file: {}", path.display()),
                ));
            }
            if meta.len() > MAX_STORE_FILE_BYTES {
                return Err(CommandError::new(
                    "STORAGE_LIMIT_EXCEEDED",
                    format!("Storage file exceeds size limit: {}", path.display()),
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect S3 storage file", e)),
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }

    let mut file: File = opts
        .open(path)
        .map_err(|e| CommandError::io("Failed to open S3 storage file", e))?;
    let mut raw = String::new();
    file.read_to_string(&mut raw)
        .map_err(|e| CommandError::io("Failed to read S3 storage file", e))?;
    let parsed = serde_json::from_str(&raw).map_err(|e| {
        CommandError::new(
            "DESERIALIZE_ERROR",
            format!("Failed to parse S3 storage JSON: {e}"),
        )
    })?;
    Ok(Some(parsed))
}

fn write_private_json<T: Serialize>(path: &Path, value: &T) -> Result<(), CommandError> {
    let parent = path.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Storage file path has no parent directory")
    })?;
    ensure_private_dir(parent)?;

    if let Ok(meta) = std_fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "UNSAFE_STORAGE_PATH",
                format!("Refusing to overwrite symlinked file: {}", path.display()),
            ));
        }
        if !meta.is_file() {
            return Err(CommandError::new(
                "UNSAFE_STORAGE_PATH",
                format!("Target storage path is not a file: {}", path.display()),
            ));
        }
    }

    let bytes = serde_json::to_vec_pretty(value).map_err(|e| {
        CommandError::new(
            "SERIALIZE_ERROR",
            format!("Failed to serialize S3 storage JSON: {e}"),
        )
    })?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("store.json");
    let tmp_name = format!(
        ".{file_name}.tmp.{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }

    let mut file = opts
        .open(&tmp_path)
        .map_err(|e| CommandError::io("Failed to create temporary S3 storage file", e))?;
    if let Err(e) = file.write_all(&bytes).and_then(|()| file.sync_all()) {
        let _ = std_fs::remove_file(&tmp_path);
        return Err(CommandError::io("Failed to write temporary S3 storage file", e));
    }
    drop(file);

    if let Err(e) = std_fs::rename(&tmp_path, path) {
        let _ = std_fs::remove_file(&tmp_path);
        return Err(CommandError::io("Failed to persist S3 storage file", e));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std_fs::set_permissions(path, std_fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

fn detect_device_name() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: `gethostname` writes a NUL-terminated hostname into `buf` up to `buf.len()`.
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            let raw = String::from_utf8_lossy(&buf[..end]).trim().to_string();
            let clean = raw.strip_suffix(".local").unwrap_or(&raw).trim();
            if !clean.is_empty() {
                return clean.to_string();
            }
        }
    }

    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .map(|s| s.trim().trim_end_matches(".local").to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "BeRead Device".to_string())
}

fn current_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

fn load_or_create_device_identity(store_dir: &Path) -> Result<DeviceIdentity, CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = device_identity_path(store_dir);
    if let Some(existing) = read_private_json::<DeviceIdentity>(&path)? {
        if !existing.device_id.trim().is_empty() {
            return Ok(existing);
        }
    }
    let identity = DeviceIdentity {
        device_id: uuid::Uuid::new_v4().to_string(),
        device_name: detect_device_name(),
    };
    write_private_json(&path, &identity)?;
    Ok(identity)
}

fn load_credentials_store(store_dir: &Path) -> Result<CredentialsStoreFile, CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(read_private_json::<CredentialsStoreFile>(&credentials_path(store_dir))?
        .unwrap_or_default())
}

fn save_vault_credential(
    store_dir: &Path,
    vault_key: &str,
    cred: StoredVaultCredential,
) -> Result<Option<StoredVaultCredential>, CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = credentials_path(store_dir);
    let mut store = read_private_json::<CredentialsStoreFile>(&path)?.unwrap_or_default();
    store.version = CREDENTIALS_STORE_VERSION;
    let prev = store.vaults.insert(vault_key.to_string(), cred);
    write_private_json(&path, &store)?;
    Ok(prev)
}

fn delete_vault_credential(store_dir: &Path, vault_key: &str) -> Result<(), CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = credentials_path(store_dir);
    if let Some(mut store) = read_private_json::<CredentialsStoreFile>(&path)? {
        if store.vaults.remove(vault_key).is_some() {
            write_private_json(&path, &store)?;
        }
    }
    Ok(())
}

fn load_local_sync_state(
    store_dir: &Path,
    canon_vault: &Path,
) -> Result<LocalSyncState, CommandError> {
    let identity = load_or_create_device_identity(store_dir)?;
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = vault_state_path(store_dir, canon_vault);
    if let Some(mut state) = read_private_json::<LocalSyncState>(&path)? {
        let mut dirty = false;
        if state.vault_id.trim().is_empty() {
            state.vault_id = uuid::Uuid::new_v4().to_string();
            dirty = true;
        }
        if state.device_id.trim().is_empty() {
            state.device_id = identity.device_id;
            dirty = true;
        }
        if state.device_name.trim().is_empty() {
            state.device_name = identity.device_name;
            dirty = true;
        }
        if dirty {
            write_private_json(&path, &state)?;
        }
        return Ok(state);
    }
    let state = LocalSyncState {
        schema_version: SYNC_SCHEMA_VERSION,
        vault_path: canon_vault.to_string_lossy().into_owned(),
        vault_id: uuid::Uuid::new_v4().to_string(),
        bound_remote_vault_id: None,
        encryption_mode: None,
        device_id: identity.device_id,
        device_name: identity.device_name,
        manifest_published: false,
        last_synced_at_ms: None,
        base_entries: BTreeMap::new(),
        remote_device_etags: BTreeMap::new(),
        observed_remote_manifest_ms: BTreeMap::new(),
        stat_cache: BTreeMap::new(),
        legacy_beacon_checked: false,
        pending_legacy_beacon_publish: false,
        pending_beacon_from_vault_id: None,
        pending_follow_to_prefix: None,
    };
    write_private_json(&path, &state)?;
    Ok(state)
}

fn vmk_cache_key(store_dir: &Path, vault_key: &str) -> String {
    format!("{}::{}", store_dir.display(), vault_key)
}

fn current_vmk_lock_epoch(store_dir: &Path, vault_key: &str) -> u64 {
    let guard = e2ee_lock_epochs()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .get(&vmk_cache_key(store_dir, vault_key))
        .copied()
        .unwrap_or(0)
}

fn bump_vmk_lock_epoch(store_dir: &Path, vault_key: &str) -> u64 {
    let mut guard = e2ee_lock_epochs()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = guard.entry(vmk_cache_key(store_dir, vault_key)).or_insert(0);
    *entry = entry.saturating_add(1);
    *entry
}

fn ensure_vmk_epoch_unchanged(
    store_dir: &Path,
    vault_key: &str,
    expected_epoch: u64,
) -> Result<(), CommandError> {
    if current_vmk_lock_epoch(store_dir, vault_key) != expected_epoch {
        return Err(CommandError::new(
            "E2EE_KEY_LOCKED",
            "Encrypted vault was locked while an operation was in progress.",
        ));
    }
    Ok(())
}

fn cache_vmk_in_memory(store_dir: &Path, vault_key: &str, vmk: &VaultMasterKey) {
    let mut guard = e2ee_vmk_cache()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(vmk_cache_key(store_dir, vault_key), vmk.clone());
}

fn get_cached_vmk_in_memory(store_dir: &Path, vault_key: &str) -> Option<VaultMasterKey> {
    let guard = e2ee_vmk_cache()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get(&vmk_cache_key(store_dir, vault_key)).cloned()
}

fn remove_cached_vmk_in_memory(store_dir: &Path, vault_key: &str) {
    let mut guard = e2ee_vmk_cache()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.remove(&vmk_cache_key(store_dir, vault_key));
}

fn invalidate_vmk_in_memory_and_bump_epoch(store_dir: &Path, vault_key: &str) {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    bump_vmk_lock_epoch(store_dir, vault_key);
    remove_cached_vmk_in_memory(store_dir, vault_key);
}

fn generate_random_device_key_bytes() -> [u8; 32] {
    let mut hasher = Sha256::new();
    for _ in 0..4 {
        hasher.update(uuid::Uuid::new_v4().as_bytes());
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn read_existing_device_key_unlocked(store_dir: &Path) -> Result<Option<[u8; 32]>, CommandError> {
    let path = device_key_path(store_dir);
    match std_fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CommandError::new(
                    "UNSAFE_STORAGE_PATH",
                    format!("Refusing non-regular device key file: {}", path.display()),
                ));
            }
            if meta.len() != 32 {
                return Err(CommandError::new(
                    "CORRUPT_DEVICE_KEY",
                    "Local device wrapping key has invalid length",
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect local device key", e)),
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts
        .open(&path)
        .map_err(|e| CommandError::io("Failed to open local device key", e))?;
    let mut key = [0u8; 32];
    file.read_exact(&mut key)
        .map_err(|e| CommandError::io("Failed to read local device key", e))?;
    Ok(Some(key))
}

fn load_or_create_device_key_unlocked(store_dir: &Path) -> Result<[u8; 32], CommandError> {
    if let Some(existing) = read_existing_device_key_unlocked(store_dir)? {
        return Ok(existing);
    }
    ensure_private_dir(store_dir)?;
    let path = device_key_path(store_dir);
    let key = generate_random_device_key_bytes();
    let tmp_name = format!(
        ".{DEVICE_KEY_FILENAME}.tmp.{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    );
    let tmp_path = store_dir.join(tmp_name);

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts
        .open(&tmp_path)
        .map_err(|e| CommandError::io("Failed to create temporary local device key", e))?;
    if let Err(e) = file.write_all(&key).and_then(|()| file.sync_all()) {
        let _ = std_fs::remove_file(&tmp_path);
        return Err(CommandError::io("Failed to write temporary local device key", e));
    }
    drop(file);

    if let Err(e) = std_fs::rename(&tmp_path, &path) {
        let _ = std_fs::remove_file(&tmp_path);
        return Err(CommandError::io("Failed to persist local device key", e));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std_fs::set_permissions(&path, std_fs::Permissions::from_mode(0o600));
    }

    Ok(key)
}

fn remove_persisted_vmk_unlocked(store_dir: &Path, vault_key: &str) -> Result<(), CommandError> {
    let path = keystore_path(store_dir);
    if let Some(mut ks) = read_private_json::<LocalKeystoreFile>(&path)? {
        if ks.vaults.remove(vault_key).is_some() {
            write_private_json(&path, &ks)?;
        }
    }
    Ok(())
}

fn store_local_vmk_checked(
    store_dir: &Path,
    vault_key: &str,
    vmk: &VaultMasterKey,
    remember_device_key: bool,
    expected_epoch: Option<u64>,
) -> Result<(), CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(exp) = expected_epoch {
        ensure_vmk_epoch_unchanged(store_dir, vault_key, exp)?;
    }
    cache_vmk_in_memory(store_dir, vault_key, vmk);
    if remember_device_key {
        let device_key = load_or_create_device_key_unlocked(store_dir)?;
        let wrapped_vmk_b64 =
            wrap_local_device_vmk(&device_key, "local-keystore", vault_key, vmk).map_err(|e| {
                CommandError::new(
                    "E2EE_KEYSTORE_ERROR",
                    format!("Failed to wrap local device encryption key: {e}"),
                )
            })?;
        let path = keystore_path(store_dir);
        let mut ks = read_private_json::<LocalKeystoreFile>(&path)?.unwrap_or_default();
        ks.version = KEYSTORE_VERSION;
        ks.vaults.insert(
            vault_key.to_string(),
            StoredWrappedVmk {
                wrapped_vmk_b64,
                updated_at_ms: current_unix_ms(),
            },
        );
        write_private_json(&path, &ks)?;
    } else {
        remove_persisted_vmk_unlocked(store_dir, vault_key)?;
    }
    Ok(())
}

fn clear_local_vmk(store_dir: &Path, vault_key: &str) -> Result<(), CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    bump_vmk_lock_epoch(store_dir, vault_key);
    remove_cached_vmk_in_memory(store_dir, vault_key);
    remove_persisted_vmk_unlocked(store_dir, vault_key)
}

fn load_local_vmk(store_dir: &Path, vault_key: &str) -> Result<Option<VaultMasterKey>, CommandError> {
    Ok(load_local_vmk_with_epoch(store_dir, vault_key)?.0)
}

fn load_local_vmk_with_epoch(
    store_dir: &Path,
    vault_key: &str,
) -> Result<(Option<VaultMasterKey>, u64), CommandError> {
    let (start_epoch, wrapped_entry) = {
        let _guard = store_io_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let epoch = current_vmk_lock_epoch(store_dir, vault_key);
        if let Some(vmk) = get_cached_vmk_in_memory(store_dir, vault_key) {
            return Ok((Some(vmk), epoch));
        }
        let Some(ks) = read_private_json::<LocalKeystoreFile>(&keystore_path(store_dir))? else {
            return Ok((None, epoch));
        };
        let Some(entry) = ks.vaults.get(vault_key).cloned() else {
            return Ok((None, epoch));
        };
        let Some(device_key) = read_existing_device_key_unlocked(store_dir)? else {
            return Ok((None, epoch));
        };
        (epoch, (device_key, entry.wrapped_vmk_b64))
    };
    let (device_key, wrapped_b64) = wrapped_entry;
    match unwrap_local_device_vmk(&device_key, "local-keystore", vault_key, &wrapped_b64) {
        Ok(vmk) => {
            let _guard = store_io_lock()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let cur_epoch = current_vmk_lock_epoch(store_dir, vault_key);
            if cur_epoch != start_epoch {
                return Ok((None, cur_epoch));
            }
            cache_vmk_in_memory(store_dir, vault_key, &vmk);
            Ok((Some(vmk), cur_epoch))
        }
        Err(err) => {
            log::warn!("Failed to unwrap persisted local device VMK for vault; re-unlock required: {err}");
            Ok((None, current_vmk_lock_epoch(store_dir, vault_key)))
        }
    }
}

fn has_local_vmk(store_dir: &Path, vault_key: &str) -> bool {
    load_local_vmk(store_dir, vault_key).ok().flatten().is_some()
}

fn save_local_sync_state(
    store_dir: &Path,
    canon_vault: &Path,
    state: &LocalSyncState,
) -> Result<(), CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = vault_state_path(store_dir, canon_vault);
    write_private_json(&path, state)
}

fn delete_local_sync_state(store_dir: &Path, canon_vault: &Path) -> Result<(), CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = vault_state_path(store_dir, canon_vault);
    match std_fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CommandError::new(
                    "UNSAFE_STORAGE_PATH",
                    "Refusing to remove non-regular S3 sync state path",
                ));
            }
            std_fs::remove_file(&path)
                .map_err(|e| CommandError::io("Failed to delete S3 sync state", e))?;
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CommandError::io("Failed to inspect S3 sync state", e)),
    }
}

/// Resolves the Secret Access Key from either explicit input or the stored vault profile.
///
/// Security guard: when `use_existing_secret == Some(true)`, reuses the saved secret ONLY if
/// both the normalized endpoint host/port and `access_key_id` match the saved profile for that
/// vault. This prevents exfiltrating a saved secret to a modified endpoint host.
fn resolve_secret_with_ssrf_guard(
    store_dir: &Path,
    canon_vault: Option<&Path>,
    normalized_endpoint: &NormalizedEndpoint,
    access_key_id: &str,
    secret_access_key: Option<&str>,
    use_existing_secret: Option<bool>,
) -> Result<String, CommandError> {
    let explicit = secret_access_key.map(str::trim).unwrap_or("");
    if !explicit.is_empty() {
        return Ok(explicit.to_string());
    }

    if use_existing_secret != Some(true) {
        return Err(CommandError::new(
            "SECRET_REQUIRED",
            "Secret Access Key is required",
        ));
    }

    let Some(vault) = canon_vault else {
        return Err(CommandError::new(
            "SECRET_REQUIRED",
            "Cannot reuse saved Secret Access Key without a vault path; please enter Secret Access Key",
        ));
    };

    let vault_key = vault.to_string_lossy();
    let store = load_credentials_store(store_dir)?;
    let Some(saved) = store.vaults.get(vault_key.as_ref()) else {
        return Err(CommandError::new(
            "SECRET_REQUIRED",
            "No saved Secret Access Key found for this vault; please enter Secret Access Key",
        ));
    };

    let saved_ep = normalize_endpoint(&saved.endpoint, saved.provider, &saved.bucket)?;
    let host_matches = saved_ep.host.eq_ignore_ascii_case(&normalized_endpoint.host)
        && saved_ep.port == normalized_endpoint.port;
    let key_matches = saved.access_key_id == access_key_id.trim();

    if !host_matches || !key_matches {
        return Err(CommandError::new(
            "SECRET_REENTRY_REQUIRED",
            "Endpoint host or Access Key ID changed. For security, please re-enter your Secret Access Key.",
        ));
    }

    if saved.secret_access_key.trim().is_empty() {
        return Err(CommandError::new(
            "SECRET_REQUIRED",
            "Saved Secret Access Key is empty; please re-enter Secret Access Key",
        ));
    }

    Ok(saved.secret_access_key.clone())
}

// ============================================================================
// Pairing Codec (`bereadsync1:` & `bereadsync2:`) & Smart Paste Parser
// ============================================================================

fn default_sync_key_version() -> u32 {
    SYNC_KEY_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncKeyPayloadV1 {
    #[serde(alias = "v", default = "default_sync_key_version")]
    version: u32,
    provider: S3ProviderPreset,
    endpoint: String,
    region: String,
    bucket: String,
    prefix: String,
    #[serde(default)]
    addressing_style: S3AddressingStyle,
    access_key_id: String,
    secret_access_key: String,
    #[serde(default)]
    auto_sync_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncKeyPayloadV2 {
    #[serde(alias = "v")]
    version: u32,
    provider: S3ProviderPreset,
    endpoint: String,
    region: String,
    bucket: String,
    prefix: String,
    #[serde(default)]
    addressing_style: S3AddressingStyle,
    access_key_id: String,
    secret_access_key: String,
    #[serde(default)]
    auto_sync_enabled: bool,
    encryption_mode: S3EncryptionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vault_id: Option<String>,
}

#[derive(Debug, Clone)]
struct DecodedSyncKey {
    provider: S3ProviderPreset,
    endpoint: String,
    region: String,
    bucket: String,
    prefix: String,
    addressing_style: S3AddressingStyle,
    access_key_id: String,
    secret_access_key: String,
    auto_sync_enabled: bool,
    encryption_mode: S3EncryptionMode,
    vault_id: Option<String>,
}

fn encode_sync_key(cred: &StoredVaultCredential) -> Result<String, CommandError> {
    let payload = SyncKeyPayloadV1 {
        version: SYNC_KEY_VERSION,
        provider: cred.provider,
        endpoint: cred.endpoint.clone(),
        region: cred.region.clone(),
        bucket: cred.bucket.clone(),
        prefix: cred.prefix.clone(),
        addressing_style: cred.addressing_style,
        access_key_id: cred.access_key_id.clone(),
        secret_access_key: cred.secret_access_key.clone(),
        auto_sync_enabled: cred.auto_sync_enabled,
    };
    let json_bytes = serde_json::to_vec(&payload).map_err(|e| {
        CommandError::new(
            "SERIALIZE_ERROR",
            format!("Failed to encode sync key JSON: {e}"),
        )
    })?;
    Ok(format!(
        "{SYNC_KEY_PREFIX}{}",
        base64url_encode_no_pad(&json_bytes)
    ))
}

fn encode_sync_key_for_vault(
    cred: &StoredVaultCredential,
    vault_id: Option<&str>,
) -> Result<String, CommandError> {
    if cred.encryption_mode == S3EncryptionMode::E2ee {
        let payload = SyncKeyPayloadV2 {
            version: SYNC_KEY_VERSION_V2,
            provider: cred.provider,
            endpoint: cred.endpoint.clone(),
            region: cred.region.clone(),
            bucket: cred.bucket.clone(),
            prefix: cred.prefix.clone(),
            addressing_style: cred.addressing_style,
            access_key_id: cred.access_key_id.clone(),
            secret_access_key: cred.secret_access_key.clone(),
            auto_sync_enabled: cred.auto_sync_enabled,
            encryption_mode: S3EncryptionMode::E2ee,
            vault_id: vault_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
        };
        let json_bytes = serde_json::to_vec(&payload).map_err(|e| {
            CommandError::new(
                "SERIALIZE_ERROR",
                format!("Failed to encode v2 sync key JSON: {e}"),
            )
        })?;
        return Ok(format!(
            "{SYNC_KEY_PREFIX_V2}{}",
            base64url_encode_no_pad(&json_bytes)
        ));
    }
    encode_sync_key(cred)
}

fn extract_sync_key_token(raw: &str) -> Option<String> {
    // Check `beread://sync?key=...` deep links first (supports both bereadsync1: and bereadsync2:).
    if let Some(pos) = raw.to_ascii_lowercase().find("beread://") {
        let slice = &raw[pos..];
        let end = slice
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')'))
            .unwrap_or(slice.len());
        if let Ok(url) = Url::parse(&slice[..end]) {
            for (k, v) in url.query_pairs() {
                let lower_v = v.to_ascii_lowercase();
                if k.eq_ignore_ascii_case("key")
                    && (lower_v.starts_with(SYNC_KEY_PREFIX)
                        || lower_v.starts_with(SYNC_KEY_PREFIX_V2))
                {
                    return Some(v.into_owned());
                }
            }
        }
    }

    // Check bare `bereadsync1:...` or `bereadsync2:...` anywhere in text (pick earliest match).
    let lower = raw.to_ascii_lowercase();
    let best = [SYNC_KEY_PREFIX, SYNC_KEY_PREFIX_V2]
        .iter()
        .filter_map(|&pfx| lower.find(pfx).map(|pos| (pos, pfx)))
        .min_by_key(|(pos, _)| *pos)?;
    let (pos, matched_prefix) = best;
    let start = pos + matched_prefix.len();
    let bytes = raw.as_bytes();
    let mut end = start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric()
            || matches!(bytes[end], b'_' | b'+' | b'=' | b'/' | b'-'))
    {
        end += 1;
    }
    if end > start {
        Some(format!("{matched_prefix}{}", &raw[start..end]))
    } else {
        None
    }
}

fn decode_sync_key_token(token: &str) -> Result<DecodedSyncKey, CommandError> {
    let trimmed = token.trim();
    if trimmed
        .as_bytes()
        .get(..SYNC_KEY_PREFIX_V2.len())
        .map(|b| b.eq_ignore_ascii_case(SYNC_KEY_PREFIX_V2.as_bytes()))
        .unwrap_or(false)
    {
        let encoded = &trimmed[SYNC_KEY_PREFIX_V2.len()..];
        let json_bytes = base64_decode_flexible(encoded)?;
        let payload: SyncKeyPayloadV2 = serde_json::from_slice(&json_bytes).map_err(|e| {
            CommandError::new(
                "INVALID_SYNC_KEY",
                format!("Invalid v2 sync key JSON payload: {e}"),
            )
        })?;
        if payload.version != SYNC_KEY_VERSION_V2 {
            return Err(CommandError::new(
                "UNSUPPORTED_SYNC_KEY_VERSION",
                format!("Unsupported v2 sync key version: {}", payload.version),
            ));
        }
        return Ok(DecodedSyncKey {
            provider: payload.provider,
            endpoint: payload.endpoint,
            region: payload.region,
            bucket: payload.bucket,
            prefix: payload.prefix,
            addressing_style: payload.addressing_style,
            access_key_id: payload.access_key_id,
            secret_access_key: payload.secret_access_key,
            auto_sync_enabled: payload.auto_sync_enabled,
            encryption_mode: payload.encryption_mode,
            vault_id: payload.vault_id,
        });
    }

    let encoded = if trimmed
        .as_bytes()
        .get(..SYNC_KEY_PREFIX.len())
        .map(|b| b.eq_ignore_ascii_case(SYNC_KEY_PREFIX.as_bytes()))
        .unwrap_or(false)
    {
        &trimmed[SYNC_KEY_PREFIX.len()..]
    } else {
        return Err(CommandError::new(
            "INVALID_SYNC_KEY",
            "Missing bereadsync1: or bereadsync2: prefix",
        ));
    };
    let json_bytes = base64_decode_flexible(encoded)?;
    let payload: SyncKeyPayloadV1 = serde_json::from_slice(&json_bytes).map_err(|e| {
        CommandError::new(
            "INVALID_SYNC_KEY",
            format!("Invalid sync key JSON payload: {e}"),
        )
    })?;
    if payload.version != SYNC_KEY_VERSION {
        return Err(CommandError::new(
            "UNSUPPORTED_SYNC_KEY_VERSION",
            format!("Unsupported sync key version: {}", payload.version),
        ));
    }
    Ok(DecodedSyncKey {
        provider: payload.provider,
        endpoint: payload.endpoint,
        region: payload.region,
        bucket: payload.bucket,
        prefix: payload.prefix,
        addressing_style: payload.addressing_style,
        access_key_id: payload.access_key_id,
        secret_access_key: payload.secret_access_key,
        auto_sync_enabled: payload.auto_sync_enabled,
        encryption_mode: S3EncryptionMode::Standard,
        vault_id: None,
    })
}

fn strip_wrapping_quotes(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(',').trim_end_matches(';').trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
            || (trimmed.starts_with('`') && trimmed.ends_with('`')))
    {
        trimmed[1..trimmed.len() - 1].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn extract_bucket_and_endpoint_from_url(
    raw_url: &str,
) -> Option<(Option<S3ProviderPreset>, String, Option<String>, Option<String>, Option<String>)> {
    let candidate = if is_hex_32(raw_url.trim()) {
        format!(
            "https://{}.r2.cloudflarestorage.com",
            raw_url.trim().to_ascii_lowercase()
        )
    } else if raw_url.contains("://") {
        raw_url.trim().to_string()
    } else {
        return None;
    };

    let url = Url::parse(&candidate).ok()?;
    if !matches!(url.scheme(), "https" | "http") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let provider = infer_provider_from_host(&host);
    let mut bucket: Option<String> = None;
    let mut cleaned_host = host.clone();

    // Detect virtual-hosted bucket prefix on known cloud endpoints.
    if host.ends_with(".aliyuncs.com") {
        let labels: Vec<&str> = host.split('.').collect();
        if labels.len() >= 4 && !labels[0].starts_with("oss-") && labels[1].starts_with("oss-") {
            bucket = Some(labels[0].to_string());
            cleaned_host = labels[1..].join(".");
        }
    } else if host.ends_with(".myqcloud.com") {
        let labels: Vec<&str> = host.split('.').collect();
        if labels.len() >= 5 && labels[1] == "cos" {
            bucket = Some(labels[0].to_string());
            cleaned_host = labels[1..].join(".");
        }
    } else if host.ends_with(".amazonaws.com") || host.ends_with(".amazonaws.com.cn") {
        let labels: Vec<&str> = host.split('.').collect();
        if labels.len() >= 4
            && labels[0] != "s3"
            && !labels[0].starts_with("s3-")
            && (labels[1] == "s3" || labels[1].starts_with("s3-"))
        {
            bucket = Some(labels[0].to_string());
            cleaned_host = labels[1..].join(".");
        }
    } else if host.ends_with(".backblazeb2.com") {
        let labels: Vec<&str> = host.split('.').collect();
        if labels.len() >= 5 && labels[1] == "s3" {
            bucket = Some(labels[0].to_string());
            cleaned_host = labels[1..].join(".");
        }
    } else if host.ends_with(".r2.cloudflarestorage.com") {
        let labels: Vec<&str> = host.split('.').collect();
        if labels.len() >= 5 && is_hex_32(labels[1]) {
            bucket = Some(labels[0].to_string());
            cleaned_host = labels[1..].join(".");
        }
    }

    let path_segs: Vec<&str> = url
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let mut prefix: Option<String> = None;
    if bucket.is_none() && !path_segs.is_empty() {
        bucket = Some(path_segs[0].to_string());
        if path_segs.len() > 1 {
            prefix = Some(format!("{}/", path_segs[1..].join("/")));
        }
    } else if bucket.is_some() && !path_segs.is_empty() {
        prefix = Some(format!("{}/", path_segs.join("/")));
    }

    let port_suffix = match (url.scheme(), url.port()) {
        ("https", Some(443)) | ("http", Some(80)) | (_, None) => String::new(),
        (_, Some(p)) => format!(":{p}"),
    };
    let endpoint = format!("{}://{cleaned_host}{port_suffix}", url.scheme());
    let region = infer_region_from_host(&cleaned_host, provider.unwrap_or(S3ProviderPreset::Custom));

    Some((provider, endpoint, region, bucket, prefix))
}

fn find_first_http_url(text: &str) -> Option<String> {
    for scheme in ["https://", "http://"] {
        if let Some(pos) = text.find(scheme) {
            let slice = &text[pos..];
            let end = slice
                .find(|c: char| {
                    c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']' | ',' | ';')
                })
                .unwrap_or(slice.len());
            if end > scheme.len() {
                return Some(slice[..end].to_string());
            }
        }
    }
    None
}

fn canonical_paste_key(raw: &str) -> String {
    let cleaned = strip_wrapping_quotes(raw);
    let mut out = String::with_capacity(cleaned.len());
    for ch in cleaned.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        }
    }
    out
}

pub(crate) fn parse_smart_paste(raw: &str) -> S3ParsedPasteResult {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return S3ParsedPasteResult {
            matched: false,
            source_kind: "none".to_string(),
            provider: None,
            endpoint: None,
            region: None,
            bucket: None,
            prefix: None,
            addressing_style: None,
            access_key_id: None,
            secret_access_key: None,
            auto_sync_enabled: None,
            encryption_mode: None,
            vault_id: None,
            summary: "Paste a bereadsync1:/bereadsync2: key, cloud console URL, or .env snippet."
                .to_string(),
        };
    }

    // 1. Check `bereadsync1:...`, `bereadsync2:...`, or `beread://sync?key=...`
    if let Some(token) = extract_sync_key_token(trimmed) {
        match decode_sync_key_token(&token) {
            Ok(payload) => {
                let normalized_ep = normalize_endpoint(&payload.endpoint, payload.provider, &payload.bucket)
                    .map(|n| n.endpoint_str)
                    .unwrap_or(payload.endpoint);
                let summary = if payload.encryption_mode == S3EncryptionMode::E2ee {
                    format!(
                        "Decoded encrypted BeRead sync key for bucket '{}' (passphrase required to unlock)",
                        payload.bucket
                    )
                } else {
                    format!("Decoded BeRead sync key for bucket '{}'", payload.bucket)
                };
                return S3ParsedPasteResult {
                    matched: true,
                    source_kind: "sync-key".to_string(),
                    provider: Some(payload.provider),
                    endpoint: Some(normalized_ep),
                    region: Some(payload.region),
                    bucket: Some(payload.bucket),
                    prefix: Some(payload.prefix),
                    addressing_style: Some(payload.addressing_style),
                    access_key_id: Some(payload.access_key_id),
                    secret_access_key: Some(payload.secret_access_key),
                    auto_sync_enabled: Some(payload.auto_sync_enabled),
                    encryption_mode: Some(payload.encryption_mode),
                    vault_id: payload.vault_id,
                    summary,
                };
            }
            Err(err) => {
                return S3ParsedPasteResult {
                    matched: false,
                    source_kind: "none".to_string(),
                    provider: None,
                    endpoint: None,
                    region: None,
                    bucket: None,
                    prefix: None,
                    addressing_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    auto_sync_enabled: None,
                    encryption_mode: None,
                    vault_id: None,
                    summary: err.message,
                };
            }
        }
    }

    // 2. Parse .env / shell exports / JSON / console key-value snippets
    let mut provider: Option<S3ProviderPreset> = None;
    let mut endpoint: Option<String> = None;
    let mut region: Option<String> = None;
    let mut bucket: Option<String> = None;
    let mut prefix: Option<String> = None;
    let mut addressing_style: Option<S3AddressingStyle> = None;
    let mut access_key_id: Option<String> = None;
    let mut secret_access_key: Option<String> = None;
    let mut auto_sync_enabled: Option<bool> = None;
    let mut kv_hits = 0usize;

    for raw_line in trimmed.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        if let Some(rest) = line.strip_prefix("export ") {
            line = rest.trim();
        } else if let Some(rest) = line.strip_prefix("set ") {
            line = rest.trim();
        }

        // Split on `=` or `:` (prefer `=` unless `:` appears before `://` and no `=` precedes it).
        let split_pair = if let Some(eq_idx) = line.find('=') {
            let colon_before = line[..eq_idx].find(':');
            if let Some(c_idx) = colon_before {
                if !line[c_idx..].starts_with("://") {
                    Some((&line[..c_idx], &line[c_idx + 1..]))
                } else {
                    Some((&line[..eq_idx], &line[eq_idx + 1..]))
                }
            } else {
                Some((&line[..eq_idx], &line[eq_idx + 1..]))
            }
        } else if let Some(c_idx) = line.find(':') {
            if !line[c_idx..].starts_with("://") {
                Some((&line[..c_idx], &line[c_idx + 1..]))
            } else {
                None
            }
        } else {
            None
        };

        let Some((raw_k, raw_v)) = split_pair else {
            continue;
        };
        let key = canonical_paste_key(raw_k);
        let val = strip_wrapping_quotes(raw_v);
        if key.is_empty() || val.is_empty() {
            continue;
        }

        match key.as_str() {
            "awsaccesskeyid"
            | "r2accesskeyid"
            | "ossaccesskeyid"
            | "s3accesskeyid"
            | "accesskeyid"
            | "cossecretid"
            | "tencentsecretid"
            | "secretid"
            | "b2applicationkeyid"
            | "applicationkeyid"
            | "keyid" => {
                access_key_id = Some(val);
                kv_hits += 1;
            }
            "awssecretaccesskey"
            | "r2secretaccesskey"
            | "ossaccesskeysecret"
            | "osssecretaccesskey"
            | "s3secretaccesskey"
            | "secretaccesskey"
            | "accesskeysecret"
            | "cossecretkey"
            | "tencentsecretkey"
            | "secretkey"
            | "b2applicationkey"
            | "applicationkey" => {
                secret_access_key = Some(val);
                kv_hits += 1;
            }
            "s3endpoint"
            | "awsendpointurl"
            | "awsendpointurls3"
            | "r2endpoint"
            | "ossendpoint"
            | "cosendpoint"
            | "b2endpoint"
            | "endpoint"
            | "endpointurl" => {
                if let Some((p, ep, reg, bkt, pfx)) = extract_bucket_and_endpoint_from_url(&val) {
                    if provider.is_none() {
                        provider = p;
                    }
                    endpoint = Some(ep);
                    if region.is_none() {
                        region = reg;
                    }
                    if bucket.is_none() {
                        bucket = bkt;
                    }
                    if prefix.is_none() {
                        prefix = pfx;
                    }
                } else {
                    endpoint = Some(val);
                }
                kv_hits += 1;
            }
            "r2accountid" | "cloudflareaccountid" | "accountid" => {
                if is_hex_32(&val) {
                    provider = Some(S3ProviderPreset::CloudflareR2);
                    endpoint = Some(format!(
                        "https://{}.r2.cloudflarestorage.com",
                        val.to_ascii_lowercase()
                    ));
                    if region.is_none() {
                        region = Some("auto".to_string());
                    }
                    kv_hits += 1;
                }
            }
            "awsregion"
            | "awsdefaultregion"
            | "s3region"
            | "ossregion"
            | "cosregion"
            | "b2region"
            | "region" => {
                region = Some(val);
                kv_hits += 1;
            }
            "s3bucket"
            | "awsbucket"
            | "awss3bucket"
            | "r2bucket"
            | "ossbucket"
            | "cosbucket"
            | "b2bucket"
            | "bucket"
            | "bucketname" => {
                bucket = Some(val);
                kv_hits += 1;
            }
            "s3prefix" | "bereads3prefix" | "prefix" | "keyprefix" => {
                prefix = Some(val);
                kv_hits += 1;
            }
            "addressingstyle" | "s3addressingstyle" => {
                match val.to_ascii_lowercase().as_str() {
                    "auto" => {
                        addressing_style = Some(S3AddressingStyle::Auto);
                        kv_hits += 1;
                    }
                    "path" => {
                        addressing_style = Some(S3AddressingStyle::Path);
                        kv_hits += 1;
                    }
                    "virtual-hosted" | "virtualhosted" | "virtual" => {
                        addressing_style = Some(S3AddressingStyle::VirtualHosted);
                        kv_hits += 1;
                    }
                    _ => {}
                }
            }
            "autosyncenabled" => {
                match val.to_ascii_lowercase().as_str() {
                    "true" | "1" | "yes" => {
                        auto_sync_enabled = Some(true);
                        kv_hits += 1;
                    }
                    "false" | "0" | "no" => {
                        auto_sync_enabled = Some(false);
                        kv_hits += 1;
                    }
                    _ => {}
                }
            }
            "provider" | "s3provider" => {
                let parsed = match val.to_ascii_lowercase().as_str() {
                    "cloudflare-r2" | "r2" | "cloudflare" => Some(S3ProviderPreset::CloudflareR2),
                    "aliyun-oss" | "oss" | "aliyun" => Some(S3ProviderPreset::AliyunOss),
                    "tencent-cos" | "cos" | "tencent" => Some(S3ProviderPreset::TencentCos),
                    "aws-s3" | "aws" | "s3" => Some(S3ProviderPreset::AwsS3),
                    "backblaze-b2" | "b2" | "backblaze" => Some(S3ProviderPreset::BackblazeB2),
                    "custom" => Some(S3ProviderPreset::Custom),
                    _ => None,
                };
                if parsed.is_some() {
                    provider = parsed;
                    kv_hits += 1;
                }
            }
            _ => {}
        }
    }

    // 3. Fallback URL / bare Cloudflare Account ID extraction
    let mut url_hit = false;
    if endpoint.is_none() {
        if let Some(url_str) = find_first_http_url(trimmed) {
            if let Some((p, ep, reg, bkt, pfx)) = extract_bucket_and_endpoint_from_url(&url_str) {
                if provider.is_none() {
                    provider = p;
                }
                endpoint = Some(ep);
                if region.is_none() {
                    region = reg;
                }
                if bucket.is_none() {
                    bucket = bkt;
                }
                if prefix.is_none() {
                    prefix = pfx;
                }
                url_hit = true;
            }
        } else if is_hex_32(trimmed) {
            provider = Some(S3ProviderPreset::CloudflareR2);
            endpoint = Some(format!(
                "https://{}.r2.cloudflarestorage.com",
                trimmed.to_ascii_lowercase()
            ));
            region = Some("auto".to_string());
            url_hit = true;
        }
    }

    // Infer provider & region from endpoint host if not yet set.
    if let Some(ref ep) = endpoint {
        if let Ok(parsed_url) = Url::parse(ep) {
            if let Some(host) = parsed_url.host_str() {
                if provider.is_none() {
                    provider = infer_provider_from_host(host);
                }
                if region.is_none() {
                    region = infer_region_from_host(
                        host,
                        provider.unwrap_or(S3ProviderPreset::Custom),
                    );
                }
            }
        }
    }

    let matched = kv_hits > 0 || url_hit;
    let source_kind = if kv_hits > 0 {
        "env-or-snippet"
    } else if url_hit {
        "url-only"
    } else {
        "none"
    };

    let mut found_parts = Vec::new();
    if endpoint.is_some() {
        found_parts.push("endpoint");
    }
    if bucket.is_some() {
        found_parts.push("bucket");
    }
    if region.is_some() {
        found_parts.push("region");
    }
    if access_key_id.is_some() {
        found_parts.push("access key");
    }
    if secret_access_key.is_some() {
        found_parts.push("secret key");
    }
    if prefix.is_some() {
        found_parts.push("prefix");
    }

    let summary = if !matched {
        "No S3 endpoint, sync key, or credential fields recognized.".to_string()
    } else if found_parts.is_empty() {
        "Parsed S3 configuration snippet.".to_string()
    } else {
        format!("Detected: {}", found_parts.join(", "))
    };

    S3ParsedPasteResult {
        matched,
        source_kind: source_kind.to_string(),
        provider,
        endpoint,
        region,
        bucket,
        prefix,
        addressing_style,
        access_key_id,
        secret_access_key,
        auto_sync_enabled,
        encryption_mode: None,
        vault_id: None,
        summary,
    }
}

// ============================================================================
// Vault Path Safety, Local Scan, Content-Type & Lock-Free 3-Way Sync Engine v1
// ============================================================================

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates a POSIX relative path for sync safety:
/// rejects empty strings, leading/trailing `/`, `\`, NUL/control chars, `.` / `..`,
/// dotfiles (including `.git`, `.beread`, `.Trash`, `.DS_Store`, `.*.icloud`),
/// `node_modules`, `target`, and any `*.icloud` placeholders.
fn is_valid_sync_rel_path(rel_path: &str) -> bool {
    if rel_path.is_empty()
        || rel_path.starts_with('/')
        || rel_path.ends_with('/')
        || rel_path.contains('\\')
        || rel_path.contains('\0')
        || rel_path.chars().any(|c| c.is_control())
    {
        return false;
    }

    for (idx, seg) in rel_path.split('/').enumerate() {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
        if seg.starts_with('.') || should_skip_entry_name(seg) {
            return false;
        }
        if seg.to_ascii_lowercase().ends_with(".icloud") {
            return false;
        }
        if idx == 0 && seg.contains(':') {
            return false;
        }
    }

    true
}

fn infer_content_type(rel_path: &str) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("md" | "markdown" | "mdx") => "text/markdown; charset=utf-8",
        Some("txt" | "csv" | "tsv" | "yaml" | "yml" | "toml") => "text/plain; charset=utf-8",
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("xml") => "application/xml; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg" | "jpeg" | "jfif") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("avif") => "image/avif",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("heic") => "image/heic",
        Some("heif") => "image/heif",
        Some("tif" | "tiff") => "image/tiff",
        Some("pdf") => "application/pdf",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("ogg") => "audio/ogg",
        Some("flac") => "audio/flac",
        Some("opus") => "audio/opus",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, Clone)]
struct LocalFileSnapshot {
    sha256: String,
}

#[derive(Debug, Default)]
struct LocalVaultScan {
    files: BTreeMap<String, LocalFileSnapshot>,
    skipped_paths: HashSet<String>,
    stat_cache: BTreeMap<String, CachedFileStat>,
}

fn extract_icloud_logical_name(file_name: &str) -> Option<&str> {
    let without_dot = file_name.strip_prefix('.')?;
    let stem = if let Some(s) = without_dot.strip_suffix(".icloud") {
        s
    } else if without_dot.len() > ".icloud".len()
        && without_dot[without_dot.len() - ".icloud".len()..].eq_ignore_ascii_case(".icloud")
    {
        &without_dot[..without_dot.len() - ".icloud".len()]
    } else {
        return None;
    };
    if stem.is_empty() {
        None
    } else {
        Some(stem)
    }
}

fn scan_local_vault(
    canon_root: &Path,
    prev_stat_cache: &BTreeMap<String, CachedFileStat>,
    scan_started_ms: u64,
) -> Result<LocalVaultScan, CommandError> {
    let mut scan = LocalVaultScan::default();
    scan_local_vault_dir(
        canon_root,
        canon_root,
        0,
        prev_stat_cache,
        scan_started_ms,
        &mut scan,
    )?;
    Ok(scan)
}

fn scan_local_vault_dir(
    canon_root: &Path,
    dir: &Path,
    depth: usize,
    prev_stat_cache: &BTreeMap<String, CachedFileStat>,
    scan_started_ms: u64,
    scan: &mut LocalVaultScan,
) -> Result<(), CommandError> {
    if depth >= MAX_VAULT_SCAN_DEPTH {
        return Err(CommandError::new(
            "SCAN_DEPTH_EXCEEDED",
            format!(
                "Vault directory nesting exceeds maximum S3 sync depth ({MAX_VAULT_SCAN_DEPTH})"
            ),
        ));
    }
    let read_dir = std_fs::read_dir(dir)
        .map_err(|e| CommandError::io("Failed to scan vault directory for S3 sync", e))?;

    for entry_res in read_dir {
        let entry = entry_res.map_err(|e| {
            CommandError::io("Failed to read vault directory entry during S3 sync", e)
        })?;
        let os_name = entry.file_name();
        let name = os_name.to_string_lossy();

        // If macOS iCloud evicted `<file>` into `.<file>.icloud`, mark the logical path skipped
        // so we never propagate an evicted placeholder as a remote deletion tombstone.
        if let Some(logical_name) = extract_icloud_logical_name(&name) {
            let logical_path = dir.join(logical_name);
            let rel_path = normalize_rel_path(canon_root, &logical_path);
            if is_valid_sync_rel_path(&rel_path) {
                scan.skipped_paths.insert(rel_path);
            }
            continue;
        }

        if name.starts_with('.')
            || should_skip_entry_name(&name)
            || name.to_ascii_lowercase().ends_with(".icloud")
        {
            continue;
        }
        let path = entry.path();
        let meta = match std_fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                return Err(CommandError::io(
                    &format!("Failed to inspect vault entry {} during S3 sync", path.display()),
                    e,
                ));
            }
        };
        if meta.file_type().is_symlink() {
            let rel_path = normalize_rel_path(canon_root, &path);
            if is_valid_sync_rel_path(&rel_path) {
                scan.skipped_paths.insert(rel_path);
            }
            continue;
        }
        if meta.is_dir() {
            scan_local_vault_dir(
                canon_root,
                &path,
                depth + 1,
                prev_stat_cache,
                scan_started_ms,
                scan,
            )?;
            continue;
        }
        let rel_path = normalize_rel_path(canon_root, &path);
        if !meta.is_file() {
            if is_valid_sync_rel_path(&rel_path) {
                scan.skipped_paths.insert(rel_path);
            }
            continue;
        }
        let size = meta.len();
        if size > MAX_SYNC_FILE_BYTES {
            log::warn!(
                "Skipping oversize vault file ({} bytes > {} limit) during S3 sync: {}",
                size,
                MAX_SYNC_FILE_BYTES,
                rel_path
            );
            if is_valid_sync_rel_path(&rel_path) {
                scan.skipped_paths.insert(rel_path);
            }
            continue;
        }
        if !is_valid_sync_rel_path(&rel_path) {
            continue;
        }

        let modified_ms = meta
            .modified()
            .ok()
            .and_then(system_time_to_ms)
            .unwrap_or(0);
        let current_strong = extract_strong_file_metadata(&meta);

        if let Some(cached) = prev_stat_cache.get(&rel_path) {
            if cached_stat_matches_cleanly(
                cached,
                size,
                modified_ms,
                current_strong,
                scan_started_ms,
            ) {
                scan.files.insert(
                    rel_path.clone(),
                    LocalFileSnapshot {
                        sha256: cached.sha256.clone(),
                    },
                );
                scan.stat_cache.insert(rel_path, cached.clone());
                continue;
            }
        }

        let bytes = match std_fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                return Err(CommandError::io(
                    &format!("Failed to read vault file {} during S3 sync", rel_path),
                    e,
                ));
            }
        };
        let sha256 = sha256_hex(&bytes);
        if modified_ms > 0 && bytes.len() as u64 == size {
            scan.stat_cache.insert(
                rel_path.clone(),
                build_cached_file_stat(&meta, size, modified_ms, sha256.clone()),
            );
        }
        scan.files.insert(rel_path, LocalFileSnapshot { sha256 });
    }

    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StrongFileMetadata {
    dev: u64,
    ino: u64,
    mtime_nsec: i64,
    ctime_sec: i64,
    ctime_nsec: i64,
    ctime_ms: u64,
}

fn extract_strong_file_metadata(meta: &std_fs::Metadata) -> Option<StrongFileMetadata> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let ctime_sec = meta.ctime();
        let ctime_nsec = meta.ctime_nsec();
        if ctime_sec < 0 || ctime_nsec < 0 {
            return None;
        }
        let ctime_ms = (ctime_sec as u64)
            .checked_mul(1_000)?
            .checked_add((ctime_nsec as u64) / 1_000_000)?;
        Some(StrongFileMetadata {
            dev: meta.dev(),
            ino: meta.ino(),
            mtime_nsec: meta.mtime_nsec(),
            ctime_sec,
            ctime_nsec,
            ctime_ms,
        })
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

fn build_cached_file_stat(
    meta: &std_fs::Metadata,
    size: u64,
    modified_ms: u64,
    sha256: String,
) -> CachedFileStat {
    let strong = extract_strong_file_metadata(meta);
    CachedFileStat {
        size,
        modified_ms,
        sha256,
        dev: strong.map(|s| s.dev),
        ino: strong.map(|s| s.ino),
        mtime_nsec: strong.map(|s| s.mtime_nsec),
        ctime_sec: strong.map(|s| s.ctime_sec),
        ctime_nsec: strong.map(|s| s.ctime_nsec),
    }
}

fn cached_stat_matches_cleanly(
    cached: &CachedFileStat,
    size: u64,
    modified_ms: u64,
    current_strong: Option<StrongFileMetadata>,
    scan_started_ms: u64,
) -> bool {
    let Some(strong) = current_strong else {
        return false;
    };
    let (
        Some(c_dev),
        Some(c_ino),
        Some(c_mtime_nsec),
        Some(c_ctime_sec),
        Some(c_ctime_nsec),
    ) = (
        cached.dev,
        cached.ino,
        cached.mtime_nsec,
        cached.ctime_sec,
        cached.ctime_nsec,
    )
    else {
        return false;
    };
    cached.size == size
        && cached.modified_ms == modified_ms
        && c_dev == strong.dev
        && c_ino == strong.ino
        && c_mtime_nsec == strong.mtime_nsec
        && c_ctime_sec == strong.ctime_sec
        && c_ctime_nsec == strong.ctime_nsec
        && modified_ms > 0
        && scan_started_ms.saturating_sub(modified_ms.max(strong.ctime_ms))
            >= STAT_CACHE_RACILY_CLEAN_MS
        && is_valid_sha256_hex(&cached.sha256)
}

fn record_stat_cache_from_meta(
    stat_cache: &mut BTreeMap<String, CachedFileStat>,
    rel_path: &str,
    meta: &std_fs::Metadata,
    expected_size: u64,
    sha256: &str,
) {
    if !is_valid_sha256_hex(sha256) {
        return;
    }
    if meta.is_file() && !meta.file_type().is_symlink() && meta.len() == expected_size {
        if let Some(modified_ms) = meta.modified().ok().and_then(system_time_to_ms) {
            if modified_ms > 0 {
                stat_cache.insert(
                    rel_path.to_string(),
                    build_cached_file_stat(meta, expected_size, modified_ms, sha256.to_string()),
                );
            }
        }
    }
}

fn record_post_write_stat_cache(
    stat_cache: &mut BTreeMap<String, CachedFileStat>,
    rel_path: &str,
    abs_path: &Path,
    expected_size: u64,
    sha256: &str,
) {
    if let Ok(meta) = std_fs::symlink_metadata(abs_path) {
        record_stat_cache_from_meta(stat_cache, rel_path, &meta, expected_size, sha256);
    }
}

/// Synchronously inspects and reads a local file immediately before write/delete/upload.
/// Returns `Ok(None)` ONLY when the file does not exist (`ErrorKind::NotFound`);
/// fails closed on symlinked targets, non-regular files, oversize files, or transient I/O errors.
fn inspect_local_regular_file(
    path: &Path,
) -> Result<Option<(String, Vec<u8>, u64, std_fs::Metadata)>, CommandError> {
    let meta = match std_fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(CommandError::io(
                &format!("Failed to inspect local file {}", path.display()),
                e,
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CommandError::new(
            "UNSAFE_SYNC_PATH",
            format!("Refusing non-regular local sync target: {}", path.display()),
        ));
    }
    if meta.len() > MAX_SYNC_FILE_BYTES {
        return Err(CommandError::new(
            "FILE_TOO_LARGE",
            format!(
                "Local file exceeds S3 sync size limit ({} bytes): {}",
                MAX_SYNC_FILE_BYTES,
                path.display()
            ),
        ));
    }
    let bytes = match std_fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(CommandError::io(
                &format!("Failed to read local file {}", path.display()),
                e,
            ));
        }
    };
    let sha = sha256_hex(&bytes);
    let mtime = meta
        .modified()
        .ok()
        .and_then(system_time_to_ms)
        .unwrap_or_else(current_unix_ms);
    Ok(Some((sha, bytes, mtime, meta)))
}

const MAX_S3_SNAPSHOT_SESSIONS: usize = 20;
const MAX_S3_SNAPSHOT_AGE_SECS: u64 = 7 * 24 * 3600;
const MAX_S3_SNAPSHOT_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
const BLOB_SHA_OFFLOAD_THRESHOLD_BYTES: usize = 256 * 1024;

/// Captures pre-overwrite and pre-delete recoverable snapshots outside the vault under
/// `<app_support_dir>/s3-sync-snapshots/<vault_hash_16>/s3-sync-<timestamp>-<id>/<rel_path>`
/// (or `<store_dir>/s3-sync-snapshots/...` for isolated test stores),
/// honoring BeRead's Concurrent External-Write Safety invariant (AGENTS.md §3.4)
/// without writing plaintext copies into the vault or Git working tree.
struct S3SyncSnapshotSession {
    vault_snapshots_dir: PathBuf,
    session_id: String,
    saved_count: usize,
}

impl S3SyncSnapshotSession {
    fn new(store_dir: &Path, canon_vault: &Path, now_ms: u64) -> Self {
        Self::with_root(s3_sync_snapshots_base_dir(store_dir), canon_vault, now_ms)
    }

    fn with_root(snapshots_root: PathBuf, canon_vault: &Path, now_ms: u64) -> Self {
        let vault_key = canon_vault.to_string_lossy();
        let hash = sha256_hex(vault_key.as_bytes());
        let ts = format_conflict_timestamp(now_ms);
        let suffix = &uuid::Uuid::new_v4().to_string()[..8];
        Self {
            vault_snapshots_dir: snapshots_root.join(&hash[..16]),
            session_id: format!("s3-sync-{ts}-{suffix}"),
            saved_count: 0,
        }
    }

    fn ensure_non_symlink_dir(dir: &Path) -> Result<(), CommandError> {
        match std_fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(CommandError::new(
                        "UNSAFE_SNAPSHOT_PATH",
                        format!("Refusing symlinked or non-directory snapshot path: {}", dir.display()),
                    ));
                }
                Ok(())
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std_fs::create_dir(dir)
                    .map_err(|err| CommandError::io("Failed to create S3 recovery snapshot directory", err))?;
                let verify = std_fs::symlink_metadata(dir)
                    .map_err(|err| CommandError::io("Failed to verify S3 recovery snapshot directory", err))?;
                if verify.file_type().is_symlink() || !verify.is_dir() {
                    return Err(CommandError::new(
                        "UNSAFE_SNAPSHOT_PATH",
                        format!("Unsafe snapshot directory state: {}", dir.display()),
                    ));
                }
                Ok(())
            }
            Err(e) => Err(CommandError::io("Failed to inspect S3 recovery snapshot directory", e)),
        }
    }

    fn backup_file(
        &mut self,
        rel_path: &str,
        existing_bytes: &[u8],
        suppression: &SuppressionRegistry,
    ) -> Result<PathBuf, CommandError> {
        if !is_valid_sync_rel_path(rel_path) {
            return Err(CommandError::new(
                "UNSAFE_SYNC_PATH",
                format!("Refusing snapshot for invalid sync path: {rel_path}"),
            ));
        }
        if let Some(root) = self.vault_snapshots_dir.parent() {
            ensure_private_dir(root)?;
        }
        ensure_private_dir(&self.vault_snapshots_dir)?;
        let session_dir = self.vault_snapshots_dir.join(&self.session_id);
        Self::ensure_non_symlink_dir(&session_dir)?;

        let segments: Vec<&str> = rel_path.split('/').collect();
        let mut cursor = session_dir;
        for seg in &segments[..segments.len().saturating_sub(1)] {
            cursor.push(seg);
            Self::ensure_non_symlink_dir(&cursor)?;
        }
        let file_name = segments.last().copied().unwrap_or("backup");
        let target = cursor.join(file_name);
        if let Ok(meta) = std_fs::symlink_metadata(&target) {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CommandError::new(
                    "UNSAFE_SNAPSHOT_PATH",
                    format!("Refusing non-regular snapshot target: {}", target.display()),
                ));
            }
        }
        atomic_write_bytes(&target, existing_bytes, suppression)?;
        self.saved_count += 1;
        Ok(target)
    }

    fn dir_size_and_mtime(dir: &Path, depth: usize) -> (u64, SystemTime) {
        if depth > MAX_VAULT_SCAN_DEPTH {
            return (0, UNIX_EPOCH);
        }
        let mut total = 0u64;
        let mut newest = std_fs::symlink_metadata(dir)
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(UNIX_EPOCH);
        let Ok(entries) = std_fs::read_dir(dir) else {
            return (total, newest);
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std_fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if let Ok(mtime) = meta.modified() {
                if mtime > newest {
                    newest = mtime;
                }
            }
            if meta.is_dir() {
                let (sub_size, sub_mtime) = Self::dir_size_and_mtime(&path, depth + 1);
                total = total.saturating_add(sub_size);
                if sub_mtime > newest {
                    newest = sub_mtime;
                }
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
        (total, newest)
    }

    fn prune_old_sessions(&self) -> Result<(), CommandError> {
        let meta = match std_fs::symlink_metadata(&self.vault_snapshots_dir) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                return Err(CommandError::io(
                    "Failed to inspect S3 recovery snapshots directory",
                    e,
                ));
            }
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Ok(());
        }
        let entries = std_fs::read_dir(&self.vault_snapshots_dir).map_err(|e| {
            CommandError::io("Failed to read S3 recovery snapshots directory", e)
        })?;
        let now = SystemTime::now();
        let mut sessions: Vec<(String, PathBuf, u64, SystemTime)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("s3-sync-") {
                continue;
            }
            let path = entry.path();
            let Ok(entry_meta) = std_fs::symlink_metadata(&path) else {
                continue;
            };
            if entry_meta.file_type().is_symlink() || !entry_meta.is_dir() {
                continue;
            }
            let (size_bytes, newest_mtime) = Self::dir_size_and_mtime(&path, 0);
            sessions.push((name, path, size_bytes, newest_mtime));
        }

        sessions.sort_by(|a, b| b.3.cmp(&a.3).then_with(|| b.0.cmp(&a.0)));
        let mut kept_count = 0usize;
        let mut kept_bytes = 0u64;
        for (name, path, size_bytes, newest_mtime) in sessions {
            let is_current = name == self.session_id;
            let too_old = now
                .duration_since(newest_mtime)
                .map(|age| age.as_secs() > MAX_S3_SNAPSHOT_AGE_SECS)
                .unwrap_or(false);
            let over_count = kept_count >= MAX_S3_SNAPSHOT_SESSIONS;
            let over_bytes = kept_bytes.saturating_add(size_bytes) > MAX_S3_SNAPSHOT_TOTAL_BYTES;
            if !is_current && (too_old || over_count || over_bytes) {
                if let Err(err) = std_fs::remove_dir_all(&path) {
                    log::warn!(
                        "Failed to prune S3 recovery snapshot session '{}': {err}",
                        name
                    );
                }
            } else {
                kept_count += 1;
                kept_bytes = kept_bytes.saturating_add(size_bytes);
            }
        }
        Ok(())
    }
}

fn safe_rel_to_abs(canon_root: &Path, rel_path: &str) -> Result<PathBuf, CommandError> {
    if !is_valid_sync_rel_path(rel_path) {
        return Err(CommandError::new(
            "UNSAFE_SYNC_PATH",
            format!("Refusing unsafe sync path: {rel_path}"),
        ));
    }
    let mut cursor = canon_root.to_path_buf();
    for seg in rel_path.split('/') {
        cursor.push(seg);
        if let Ok(meta) = std_fs::symlink_metadata(&cursor) {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_SYNC_PATH",
                    format!("Refusing symlinked sync target: {rel_path}"),
                ));
            }
        }
    }
    Ok(cursor)
}

fn prune_empty_parent_dirs(canon_root: &Path, removed_file: &Path) {
    let mut cursor = removed_file.parent();
    while let Some(dir) = cursor {
        if dir == canon_root || !dir.starts_with(canon_root) {
            break;
        }
        let Ok(meta) = std_fs::symlink_metadata(dir) else {
            break;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            break;
        }
        let is_empty = std_fs::read_dir(dir)
            .ok()
            .map(|mut rd| rd.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            break;
        }
        if std_fs::remove_dir(dir).is_err() {
            break;
        }
        cursor = dir.parent();
    }
}

fn sanitize_short_device(device: &str) -> String {
    let mut out = String::new();
    for ch in device.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            if out.len() >= 8 {
                break;
            }
        }
    }
    if out.is_empty() {
        "device".to_string()
    } else {
        out
    }
}

fn make_conflict_rel_path(
    rel_path: &str,
    now_ms: u64,
    losing_device: &str,
    occupied: &HashSet<String>,
) -> String {
    let ts = format_conflict_timestamp(now_ms);
    let short_dev = sanitize_short_device(losing_device);

    let (parent_prefix, file_name) = match rel_path.rsplit_once('/') {
        Some((p, n)) => (format!("{p}/"), n),
        None => (String::new(), rel_path),
    };
    let (stem, ext) = match file_name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, format!(".{e}")),
        _ => (file_name, String::new()),
    };

    let base_candidate = format!("{parent_prefix}{stem}.conflict-{ts}-{short_dev}{ext}");
    if !occupied.contains(&base_candidate) {
        return base_candidate;
    }

    for n in 2usize..=999 {
        let candidate = format!("{parent_prefix}{stem}.conflict-{ts}-{short_dev}-{n}{ext}");
        if !occupied.contains(&candidate) {
            return candidate;
        }
    }
    format!(
        "{parent_prefix}{stem}.conflict-{ts}-{short_dev}-{}{ext}",
        &uuid::Uuid::new_v4().to_string()[..6]
    )
}

fn blob_object_key(prefix: &str, sha256: &str) -> String {
    format!("{prefix}blobs/{}/{sha256}", &sha256[..2])
}

fn device_manifest_key(prefix: &str, device_id: &str) -> String {
    format!("{prefix}devices/{device_id}.json")
}

fn vault_meta_key(prefix: &str) -> String {
    format!("{prefix}{VAULT_META_FILENAME}")
}

fn passphrase_key_envelope_key(prefix: &str) -> String {
    format!("{prefix}keys/passphrase.json")
}

fn recovery_key_envelope_key(prefix: &str) -> String {
    format!("{prefix}keys/recovery.json")
}

fn migration_beacon_key(prefix: &str) -> String {
    format!("{prefix}devices/{MIGRATION_BEACON_FILENAME}")
}

fn derive_legacy_plaintext_prefix(e2ee_prefix: &str) -> Option<String> {
    let trimmed = e2ee_prefix.trim_end_matches('/');
    let base = trimmed.strip_suffix("-e2ee")?;
    if base.is_empty() || base.ends_with('/') {
        return None;
    }
    let candidate = format!("{base}/");
    if prefixes_overlap(&candidate, e2ee_prefix) {
        return None;
    }
    Some(candidate)
}

fn validate_beacon_prefix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    let without_trailing = trimmed.trim_end_matches('/');
    if without_trailing.is_empty() {
        return None;
    }
    let mut segments = Vec::new();
    for seg in without_trailing.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        return None;
    }
    let normalized = format!("{}/", segments.join("/"));
    if normalized != trimmed && format!("{trimmed}/") != normalized {
        return None;
    }
    Some(normalized)
}

fn beacon_invalid_error() -> CommandError {
    CommandError::new(
        "E2EE_MIGRATION_BEACON_INVALID",
        "检测到端到端加密迁移信标异常，已暂停明文同步以保护数据安全",
    )
}

async fn write_migration_beacon(
    client: &S3Client,
    from_prefix: &str,
    from_vault_id: Option<String>,
    to_prefix: &str,
    to_vault_id: &str,
    migrated_by_device_id: &str,
) -> Result<(), CommandError> {
    let beacon = E2eeMigrationBeacon {
        schema_version: SYNC_SCHEMA_VERSION_V2,
        target_mode: S3EncryptionMode::E2ee,
        from_prefix: from_prefix.to_string(),
        from_vault_id: from_vault_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        to_prefix: to_prefix.to_string(),
        to_vault_id: to_vault_id.to_string(),
        migrated_at_ms: current_unix_ms(),
        migrated_by_device_id: migrated_by_device_id.to_string(),
    };
    let bytes = serde_json::to_vec(&beacon).map_err(|e| {
        CommandError::new(
            "SERIALIZE_ERROR",
            format!("Failed to serialize E2EE migration beacon: {e}"),
        )
    })?;
    let key = migration_beacon_key(from_prefix);
    client
        .put_object(&key, bytes, "application/json; charset=utf-8")
        .await?;
    Ok(())
}

async fn follow_e2ee_migration_beacon(
    store_dir: &Path,
    canon_vault: &Path,
    vault_key: &str,
    cred: &StoredVaultCredential,
    state: &mut LocalSyncState,
    client: &S3Client,
    beacon_key: &str,
) -> CommandError {
    let beacon_bytes = match client.get_object(beacon_key).await {
        Ok(Some((bytes, _))) => bytes,
        Ok(None) => return beacon_invalid_error(),
        Err(err) => return err,
    };

    let beacon: E2eeMigrationBeacon = match serde_json::from_slice(&beacon_bytes) {
        Ok(b) => b,
        Err(err) => {
            log::warn!(
                "Failed to parse E2EE migration beacon '{}': {err}",
                beacon_key
            );
            return beacon_invalid_error();
        }
    };

    if beacon.schema_version != SYNC_SCHEMA_VERSION_V2
        || beacon.target_mode != S3EncryptionMode::E2ee
    {
        log::warn!(
            "Rejected E2EE migration beacon '{}': unexpected schemaVersion={} or targetMode={:?}",
            beacon_key,
            beacon.schema_version,
            beacon.target_mode
        );
        return beacon_invalid_error();
    }

    let Some(norm_from) = validate_beacon_prefix(&beacon.from_prefix) else {
        log::warn!(
            "Rejected E2EE migration beacon '{}': invalid fromPrefix",
            beacon_key
        );
        return beacon_invalid_error();
    };
    if norm_from != cred.prefix {
        log::warn!(
            "Rejected E2EE migration beacon '{}': fromPrefix '{}' does not match current prefix '{}'",
            beacon_key,
            norm_from,
            cred.prefix
        );
        return beacon_invalid_error();
    }

    let Some(to_prefix) = validate_beacon_prefix(&beacon.to_prefix) else {
        log::warn!(
            "Rejected E2EE migration beacon '{}': invalid toPrefix",
            beacon_key
        );
        return beacon_invalid_error();
    };
    if prefixes_overlap(&to_prefix, &cred.prefix) {
        log::warn!(
            "Rejected E2EE migration beacon '{}': toPrefix '{}' overlaps current prefix '{}'",
            beacon_key,
            to_prefix,
            cred.prefix
        );
        return beacon_invalid_error();
    }

    let to_vault_id = beacon.to_vault_id.trim();
    if to_vault_id.is_empty() {
        log::warn!(
            "Rejected E2EE migration beacon '{}': empty toVaultId",
            beacon_key
        );
        return beacon_invalid_error();
    }

    if let (Some(local_vid), Some(beacon_from_vid)) = (
        state
            .bound_remote_vault_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        beacon
            .from_vault_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        if local_vid != beacon_from_vid {
            log::warn!(
                "Rejected E2EE migration beacon '{}': fromVaultId '{}' does not match bound vaultId '{}'",
                beacon_key,
                beacon_from_vid,
                local_vid
            );
            return beacon_invalid_error();
        }
    }

    let target_meta_key = vault_meta_key(&to_prefix);
    let target_meta_bytes = match client.get_object(&target_meta_key).await {
        Ok(Some((bytes, _))) => bytes,
        Ok(None) => {
            log::warn!(
                "Rejected E2EE migration beacon '{}': target metadata '{}' not found",
                beacon_key,
                target_meta_key
            );
            return beacon_invalid_error();
        }
        Err(err) => return err,
    };
    let target_meta: RemoteVaultMeta = match serde_json::from_slice(&target_meta_bytes) {
        Ok(m) => m,
        Err(err) => {
            log::warn!(
                "Rejected E2EE migration beacon '{}': target metadata '{}' invalid: {err}",
                beacon_key,
                target_meta_key
            );
            return beacon_invalid_error();
        }
    };
    let target_meta_vid = target_meta
        .vault_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_meta_valid = target_meta.schema_version == SYNC_SCHEMA_VERSION_V2
        && target_meta.encryption == Some(S3EncryptionMode::E2ee)
        && target_meta.cipher_suite.as_deref() == Some(CIPHER_SUITE_V2)
        && target_meta
            .header_mac_b64
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
        && target_meta_vid == Some(to_vault_id);
    if !target_meta_valid {
        log::warn!(
            "Rejected E2EE migration beacon '{}': target '{}' failed v2 E2EE metadata verification",
            beacon_key,
            target_meta_key
        );
        return beacon_invalid_error();
    }

    let has_pp = match client
        .head_object(&passphrase_key_envelope_key(&to_prefix))
        .await
    {
        Ok(res) => res.is_some(),
        Err(err) => return err,
    };
    let has_key_envelope = if has_pp {
        true
    } else {
        match client
            .head_object(&recovery_key_envelope_key(&to_prefix))
            .await
        {
            Ok(res) => res.is_some(),
            Err(err) => return err,
        }
    };
    if !has_key_envelope {
        log::warn!(
            "Rejected E2EE migration beacon '{}': target '{}' has neither passphrase.json nor recovery.json",
            beacon_key,
            to_prefix
        );
        return beacon_invalid_error();
    }

    if let Err(err) = clear_local_vmk(store_dir, vault_key) {
        return err;
    }

    // Commit via forward-recovery journal (`pending_follow_to_prefix`) in `LocalSyncState` FIRST,
    // then update `credentials.json`, and finally clear the journal marker. If the process crashes
    // or fails mid-commit, either rollback restores the pre-follow v1 state or `reconcile_pending_e2ee_follow`
    // deterministically completes the forward promotion to `(E2ee, to_prefix)` on the next access,
    // avoiding a half-switched `(cred: E2ee, state: Standard)` deadlock.
    let prev_state_backup = state.clone();
    state.schema_version = SYNC_SCHEMA_VERSION_V2;
    state.vault_id = to_vault_id.to_string();
    state.bound_remote_vault_id = Some(to_vault_id.to_string());
    state.encryption_mode = Some(S3EncryptionMode::E2ee);
    state.manifest_published = false;
    state.last_synced_at_ms = None;
    state.legacy_beacon_checked = true;
    state.pending_legacy_beacon_publish = false;
    state.pending_beacon_from_vault_id = None;
    state.pending_follow_to_prefix = Some(to_prefix.clone());
    state.base_entries.clear();
    state.remote_device_etags.clear();
    state.observed_remote_manifest_ms.clear();
    if let Err(err) = save_local_sync_state(store_dir, canon_vault, state) {
        *state = prev_state_backup;
        return err;
    }

    let mut switched_cred = cred.clone();
    switched_cred.prefix = to_prefix;
    switched_cred.encryption_mode = S3EncryptionMode::E2ee;
    switched_cred.legacy_plaintext_prefix = None;
    switched_cred.updated_at_ms = current_unix_ms();

    if let Err(err) = save_vault_credential(store_dir, vault_key, switched_cred) {
        let _ = save_local_sync_state(store_dir, canon_vault, &prev_state_backup);
        *state = prev_state_backup;
        return err;
    }

    state.pending_follow_to_prefix = None;
    let _ = save_local_sync_state(store_dir, canon_vault, state);

    CommandError::new(
        "E2EE_MIGRATION_FOLLOWED_LOCKED",
        "该工作库已在其他设备升级为端到端加密，已自动切换至加密同步，请输入加密密码完成解锁",
    )
}

fn reconcile_pending_e2ee_follow(store_dir: &Path, canon_vault: &Path) -> Result<(), CommandError> {
    let mut state = load_local_sync_state(store_dir, canon_vault)?;
    let Some(raw_target) = state.pending_follow_to_prefix.clone() else {
        return Ok(());
    };
    let Some(target_prefix) = validate_beacon_prefix(&raw_target) else {
        state.pending_follow_to_prefix = None;
        save_local_sync_state(store_dir, canon_vault, &state)?;
        return Ok(());
    };
    if state.encryption_mode != Some(S3EncryptionMode::E2ee) {
        state.pending_follow_to_prefix = None;
        save_local_sync_state(store_dir, canon_vault, &state)?;
        return Ok(());
    }

    let vault_key = canon_vault.to_string_lossy().into_owned();
    let store = load_credentials_store(store_dir)?;
    if let Some(mut cred) = store.vaults.get(&vault_key).cloned() {
        if cred.encryption_mode != S3EncryptionMode::E2ee || cred.prefix != target_prefix {
            let _ = clear_local_vmk(store_dir, &vault_key);
            cred.prefix = target_prefix;
            cred.encryption_mode = S3EncryptionMode::E2ee;
            cred.legacy_plaintext_prefix = None;
            cred.updated_at_ms = current_unix_ms();
            save_vault_credential(store_dir, &vault_key, cred)?;
        }
    }

    state.pending_follow_to_prefix = None;
    save_local_sync_state(store_dir, canon_vault, &state)?;
    Ok(())
}

async fn maybe_backfill_legacy_migration_beacon(
    store_dir: &Path,
    canon_vault: &Path,
    vault_key: &str,
    cred: &StoredVaultCredential,
    state: &mut LocalSyncState,
    client: &S3Client,
    to_vault_id: &str,
) {
    let resolved_legacy_prefix = if state.pending_legacy_beacon_publish {
        cred.legacy_plaintext_prefix
            .as_deref()
            .and_then(validate_beacon_prefix)
            .or_else(|| derive_legacy_plaintext_prefix(&cred.prefix))
    } else {
        derive_legacy_plaintext_prefix(&cred.prefix)
    };
    let Some(legacy_prefix) = resolved_legacy_prefix else {
        state.legacy_beacon_checked = true;
        state.pending_legacy_beacon_publish = false;
        state.pending_beacon_from_vault_id = None;
        if let Err(err) = save_local_sync_state(store_dir, canon_vault, state) {
            log::warn!("Failed to persist legacy_beacon_checked state: {err}");
        }
        return;
    };
    if prefixes_overlap(&cred.prefix, &legacy_prefix) {
        state.legacy_beacon_checked = true;
        state.pending_legacy_beacon_publish = false;
        state.pending_beacon_from_vault_id = None;
        let _ = save_local_sync_state(store_dir, canon_vault, state);
        return;
    }

    let check_res: Result<(), CommandError> = async {
        if state.pending_legacy_beacon_publish {
            // Retry publishing a beacon for a verified migration executed on THIS device whose
            // initial beacon write failed transiently.
            write_migration_beacon(
                client,
                &legacy_prefix,
                state.pending_beacon_from_vault_id.clone(),
                &cred.prefix,
                to_vault_id,
                &state.device_id,
            )
            .await?;
            return Ok(());
        }

        let legacy_objects = client.list_objects_v2(&legacy_prefix).await?;
        if legacy_objects.is_empty() {
            return Ok(());
        }

        let beacon_key = migration_beacon_key(&legacy_prefix);
        let beacon_exists = legacy_objects.iter().any(|o| o.key == beacon_key);
        let has_other_legacy_objects = legacy_objects.iter().any(|o| o.key != beacon_key);
        if beacon_exists && !has_other_legacy_objects {
            return Ok(());
        }

        let legacy_pp_key = passphrase_key_envelope_key(&legacy_prefix);
        let legacy_rk_key = recovery_key_envelope_key(&legacy_prefix);
        if legacy_objects
            .iter()
            .any(|o| o.key == legacy_pp_key || o.key == legacy_rk_key)
        {
            return Ok(());
        }

        // Verify causal migration provenance before writing any beacon or marking `legacy_prefix`
        // as cleanable: THIS exact device (`state.device_id`) must have previously published a
        // valid v1 device manifest under `<legacy_prefix>devices/<device_id>.json`. An unrelated
        // vault that merely shares the `<stem>` vs `<stem>-e2ee` naming pattern will not contain
        // this device's v1 manifest and is left completely untouched.
        let own_legacy_manifest_key = device_manifest_key(&legacy_prefix, &state.device_id);
        if !legacy_objects.iter().any(|o| o.key == own_legacy_manifest_key) {
            return Ok(());
        }
        let Some((own_dev_bytes, _)) = client.get_object(&own_legacy_manifest_key).await? else {
            return Ok(());
        };
        let Ok(own_dev_manifest) = serde_json::from_slice::<RemoteDeviceManifest>(&own_dev_bytes)
        else {
            return Ok(());
        };
        if own_dev_manifest.schema_version != SYNC_SCHEMA_VERSION
            || own_dev_manifest.device_id != state.device_id
        {
            return Ok(());
        }

        let legacy_meta_key = vault_meta_key(&legacy_prefix);
        let mut from_vault_id: Option<String> = None;
        if let Some((meta_bytes, _)) = client.get_object(&legacy_meta_key).await? {
            if let Ok(probe) = serde_json::from_slice::<SchemaVersionProbe>(&meta_bytes) {
                if probe
                    .schema_version
                    .is_some_and(|v| v >= SYNC_SCHEMA_VERSION_V2)
                {
                    return Ok(());
                }
            }
            let Ok(meta) = serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes) else {
                return Ok(());
            };
            if meta.schema_version != SYNC_SCHEMA_VERSION
                || meta.encryption == Some(S3EncryptionMode::E2ee)
            {
                return Ok(());
            }
            from_vault_id = meta
                .vault_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }

        if !beacon_exists {
            write_migration_beacon(
                client,
                &legacy_prefix,
                from_vault_id,
                &cred.prefix,
                to_vault_id,
                &state.device_id,
            )
            .await?;
        }

        if has_other_legacy_objects {
            let store = load_credentials_store(store_dir)?;
            if let Some(mut latest_cred) = store.vaults.get(vault_key).cloned() {
                if latest_cred.encryption_mode == S3EncryptionMode::E2ee
                    && latest_cred.prefix == cred.prefix
                    && latest_cred.legacy_plaintext_prefix.as_deref()
                        != Some(legacy_prefix.as_str())
                {
                    latest_cred.legacy_plaintext_prefix = Some(legacy_prefix);
                    latest_cred.updated_at_ms = current_unix_ms();
                    save_vault_credential(store_dir, vault_key, latest_cred)?;
                }
            }
        }

        Ok(())
    }
    .await;

    match check_res {
        Ok(()) => {
            state.legacy_beacon_checked = true;
            state.pending_legacy_beacon_publish = false;
            state.pending_beacon_from_vault_id = None;
            if let Err(err) = save_local_sync_state(store_dir, canon_vault, state) {
                log::warn!("Failed to persist legacy_beacon_checked state: {err}");
            }
        }
        Err(err) => {
            log::warn!(
                "Self-healing legacy migration beacon check for '{}' failed (will retry on next sync): {}",
                cred.prefix,
                err
            );
        }
    }
}

fn validate_new_e2ee_passphrase(passphrase: Option<&str>) -> Result<&str, CommandError> {
    let raw = passphrase.unwrap_or("");
    if raw.is_empty() {
        return Err(CommandError::new(
            "E2EE_PASSPHRASE_REQUIRED",
            "Encryption passphrase is required",
        ));
    }
    if raw.chars().count() < 8 {
        return Err(CommandError::new(
            "E2EE_PASSPHRASE_TOO_SHORT",
            "Encryption passphrase must be at least 8 characters",
        ));
    }
    validate_new_passphrase(raw).map_err(|e| {
        CommandError::new(
            "E2EE_PASSPHRASE_TOO_SHORT",
            format!("Invalid encryption passphrase: {e}"),
        )
    })?;
    Ok(raw)
}

fn verify_remote_e2ee_vault_meta(
    meta: &RemoteVaultMeta,
    expected_vault_id: Option<&str>,
    keys: &VaultCryptoKeys,
) -> Result<String, CommandError> {
    if meta.schema_version < SYNC_SCHEMA_VERSION_V2 {
        return Err(CommandError::new(
            "E2EE_DOWNGRADE_DETECTED",
            format!(
                "Remote vault metadata downgraded to schemaVersion {} (expected {})",
                meta.schema_version, SYNC_SCHEMA_VERSION_V2
            ),
        ));
    }
    if meta.schema_version > SYNC_SCHEMA_VERSION_V2 {
        return Err(CommandError::new(
            "UNSUPPORTED_SYNC_SCHEMA",
            format!(
                "Remote vault metadata uses unsupported schemaVersion {} (expected {})",
                meta.schema_version, SYNC_SCHEMA_VERSION_V2
            ),
        ));
    }
    if meta.encryption != Some(S3EncryptionMode::E2ee) {
        return Err(CommandError::new(
            "E2EE_DOWNGRADE_DETECTED",
            "Remote vault metadata is missing E2EE encryption flag",
        ));
    }
    let remote_vid = meta
        .vault_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CommandError::new(
                "E2EE_TAMPER_DETECTED",
                "Remote encrypted vault metadata is missing vaultId",
            )
        })?;
    if let Some(expected) = expected_vault_id {
        if remote_vid != expected {
            return Err(CommandError::new(
                "E2EE_TAMPER_DETECTED",
                "Remote encrypted vaultId does not match locally bound vaultId",
            ));
        }
    }
    let cipher_suite = meta.cipher_suite.as_deref().ok_or_else(|| {
        CommandError::new(
            "E2EE_TAMPER_DETECTED",
            "Remote encrypted vault metadata is missing cipherSuite",
        )
    })?;
    if cipher_suite != CIPHER_SUITE_V2 {
        return Err(CommandError::new(
            "E2EE_TAMPER_DETECTED",
            format!("Unsupported or tampered remote cipherSuite: {cipher_suite}"),
        ));
    }
    let header_mac = meta.header_mac_b64.as_deref().ok_or_else(|| {
        CommandError::new(
            "E2EE_TAMPER_DETECTED",
            "Remote encrypted vault metadata is missing headerMacB64",
        )
    })?;
    verify_vault_header_mac(
        keys,
        remote_vid,
        meta.schema_version,
        cipher_suite,
        header_mac,
    )
    .map_err(|e| {
        CommandError::new(
            "E2EE_TAMPER_DETECTED",
            format!("Remote vault header MAC verification failed: {e}"),
        )
    })?;
    if let Some(enc_name) = meta
        .encrypted_vault_name_b64
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        decrypt_vault_name(keys, remote_vid, enc_name).map_err(|e| {
            CommandError::new(
                "E2EE_TAMPER_DETECTED",
                format!("Remote encrypted vault name authentication failed: {e}"),
            )
        })?;
    }
    Ok(remote_vid.to_string())
}

async fn try_unwrap_remote_vmk(
    client: &S3Client,
    prefix: &str,
    vault_id: &str,
    passphrase: Option<&str>,
    recovery_key: Option<&str>,
) -> Result<Option<VaultMasterKey>, CommandError> {
    let pp = passphrase.filter(|s| !s.is_empty());
    let rk = recovery_key.map(str::trim).filter(|s| !s.is_empty());

    if let Some(pp_str) = pp {
        let key = passphrase_key_envelope_key(prefix);
        let Some((bytes, _)) = client.get_object(&key).await? else {
            if rk.is_none() {
                return Err(CommandError::new(
                    "E2EE_AUTH_FAILED",
                    "Remote passphrase key envelope (keys/passphrase.json) not found",
                ));
            }
            // Fall through to recovery key if supplied.
            let rk_str = rk.unwrap();
            return unwrap_remote_vmk_with_recovery(client, prefix, vault_id, rk_str)
                .await
                .map(Some);
        };
        let envelope: KeyEnvelopeV2 = serde_json::from_slice(&bytes).map_err(|e| {
            CommandError::new(
                "E2EE_TAMPER_DETECTED",
                format!("Corrupted remote passphrase key envelope: {e}"),
            )
        })?;
        let pp_owned = Zeroizing::new(pp_str.to_string());
        let vid_owned = vault_id.to_string();
        let unwrap_res = tokio::task::spawn_blocking(move || {
            unwrap_vmk_with_passphrase(&envelope, &vid_owned, pp_owned.as_str())
        })
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Passphrase unwrap task failed: {e}")))?;

        match unwrap_res {
            Ok(vmk) => return Ok(Some(vmk)),
            Err(err) => {
                if let Some(rk_str) = rk {
                    return unwrap_remote_vmk_with_recovery(client, prefix, vault_id, rk_str)
                        .await
                        .map(Some);
                }
                return Err(CommandError::new(
                    "E2EE_AUTH_FAILED",
                    format!("加密密码或恢复密钥不正确 ({err})"),
                ));
            }
        }
    }

    if let Some(rk_str) = rk {
        return unwrap_remote_vmk_with_recovery(client, prefix, vault_id, rk_str)
            .await
            .map(Some);
    }

    Ok(None)
}

async fn unwrap_remote_vmk_with_recovery(
    client: &S3Client,
    prefix: &str,
    vault_id: &str,
    recovery_key: &str,
) -> Result<VaultMasterKey, CommandError> {
    let key = recovery_key_envelope_key(prefix);
    let Some((bytes, _)) = client.get_object(&key).await? else {
        return Err(CommandError::new(
            "E2EE_AUTH_FAILED",
            "Remote recovery key envelope (keys/recovery.json) not found",
        ));
    };
    let envelope: KeyEnvelopeV2 = serde_json::from_slice(&bytes).map_err(|e| {
        CommandError::new(
            "E2EE_TAMPER_DETECTED",
            format!("Corrupted remote recovery key envelope: {e}"),
        )
    })?;
    let rk_owned = Zeroizing::new(recovery_key.to_string());
    let vid_owned = vault_id.to_string();
    tokio::task::spawn_blocking(move || {
        unwrap_vmk_with_recovery_key(&envelope, &vid_owned, rk_owned.as_str())
    })
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Recovery key unwrap task failed: {e}")))?
        .map_err(|err| {
            CommandError::new(
                "E2EE_AUTH_FAILED",
                format!("加密密码或恢复密钥不正确 ({err})"),
            )
        })
}

async fn initialize_remote_e2ee_vault(
    client: &S3Client,
    prefix: &str,
    vault_id: &str,
    vault_name: &str,
    device_id: &str,
    passphrase: &str,
) -> Result<(VaultMasterKey, String), CommandError> {
    let existing_objects = client.list_objects_v2(prefix).await?;
    if !existing_objects.is_empty() {
        return Err(CommandError::new(
            "E2EE_PREFIX_NOT_EMPTY",
            format!(
                "Cannot initialize encrypted vault: remote prefix \"{prefix}\" is not empty ({} objects found).",
                existing_objects.len()
            ),
        ));
    }

    let vid_owned = vault_id.to_string();
    let vname_owned = vault_name.to_string();
    let dev_owned = device_id.to_string();
    let pp_owned = Zeroizing::new(passphrase.to_string());
    let kdf_params = default_kdf_params();
    let now_ms = current_unix_ms();

    let (vmk, recovery_key, pp_env_bytes, rk_env_bytes, meta_bytes) =
        tokio::task::spawn_blocking(move || -> Result<_, CommandError> {
            let vmk = VaultMasterKey::generate().map_err(|e| {
                CommandError::new(
                    "E2EE_CRYPTO_ERROR",
                    format!("Failed to generate vault master key: {e}"),
                )
            })?;
            let (recovery_key, _) = generate_recovery_key().map_err(|e| {
                CommandError::new(
                    "E2EE_CRYPTO_ERROR",
                    format!("Failed to generate recovery key: {e}"),
                )
            })?;
            let pp_env = wrap_vmk_with_passphrase(
                &vmk,
                &vid_owned,
                pp_owned.as_str(),
                kdf_params,
                now_ms,
            )
            .map_err(|e| {
                CommandError::new(
                    "E2EE_CRYPTO_ERROR",
                    format!("Failed to wrap vault key with passphrase: {e}"),
                )
            })?;
            let rk_env = wrap_vmk_with_recovery_key(&vmk, &vid_owned, &recovery_key, now_ms)
                .map_err(|e| {
                    CommandError::new(
                        "E2EE_CRYPTO_ERROR",
                        format!("Failed to wrap vault key with recovery key: {e}"),
                    )
                })?;
            let keys = derive_vault_keys(&vmk, &vid_owned).map_err(|e| {
                CommandError::new(
                    "E2EE_CRYPTO_ERROR",
                    format!("Failed to derive vault subkeys: {e}"),
                )
            })?;
            let enc_name_b64 = encrypt_vault_name(&keys, &vid_owned, &vname_owned).map_err(|e| {
                CommandError::new(
                    "E2EE_CRYPTO_ERROR",
                    format!("Failed to encrypt vault name: {e}"),
                )
            })?;
            let header_mac_b64 = compute_vault_header_mac(
                &keys,
                &vid_owned,
                SYNC_SCHEMA_VERSION_V2,
                CIPHER_SUITE_V2,
            );
            let meta = RemoteVaultMeta {
                schema_version: SYNC_SCHEMA_VERSION_V2,
                vault_id: Some(vid_owned),
                vault_name: String::new(),
                created_at_ms: now_ms,
                updated_at_ms: now_ms,
                last_writer_device_id: dev_owned,
                encryption: Some(S3EncryptionMode::E2ee),
                cipher_suite: Some(CIPHER_SUITE_V2.to_string()),
                encrypted_vault_name_b64: Some(enc_name_b64),
                header_mac_b64: Some(header_mac_b64),
            };
            let pp_env_bytes = serde_json::to_vec(&pp_env).map_err(|e| {
                CommandError::new(
                    "SERIALIZE_ERROR",
                    format!("Failed to serialize passphrase key envelope: {e}"),
                )
            })?;
            let rk_env_bytes = serde_json::to_vec(&rk_env).map_err(|e| {
                CommandError::new(
                    "SERIALIZE_ERROR",
                    format!("Failed to serialize recovery key envelope: {e}"),
                )
            })?;
            let meta_bytes = serde_json::to_vec(&meta).map_err(|e| {
                CommandError::new(
                    "SERIALIZE_ERROR",
                    format!("Failed to serialize v2 vault metadata: {e}"),
                )
            })?;
            Ok((vmk, recovery_key, pp_env_bytes, rk_env_bytes, meta_bytes))
        })
        .await
        .map_err(|e| {
            CommandError::new("TASK_ERROR", format!("E2EE vault initialization task failed: {e}"))
        })??;

    // Atomically claim and publish the three initialization objects via `If-None-Match: "*"`
    // (`keys/passphrase.json` acts as the initial conditional lock claim), then read back all
    // three objects byte-for-byte to verify exclusive ownership before returning.
    let pp_key = passphrase_key_envelope_key(prefix);
    let rk_key = recovery_key_envelope_key(prefix);
    let meta_key = vault_meta_key(prefix);
    let mut created_owned: Vec<(String, Vec<u8>)> = Vec::with_capacity(3);

    let publish_and_verify: Result<(), CommandError> = async {
        client
            .put_object_create_only(
                &pp_key,
                pp_env_bytes.clone(),
                "application/json; charset=utf-8",
            )
            .await?;
        created_owned.push((pp_key.clone(), pp_env_bytes.clone()));

        client
            .put_object_create_only(
                &rk_key,
                rk_env_bytes.clone(),
                "application/json; charset=utf-8",
            )
            .await?;
        created_owned.push((rk_key.clone(), rk_env_bytes.clone()));

        client
            .put_object_create_only(
                &meta_key,
                meta_bytes.clone(),
                "application/json; charset=utf-8",
            )
            .await?;
        created_owned.push((meta_key.clone(), meta_bytes.clone()));

        for (obj_key, expected_bytes) in [
            (&pp_key, &pp_env_bytes),
            (&rk_key, &rk_env_bytes),
            (&meta_key, &meta_bytes),
        ] {
            let Some((actual_bytes, _)) = client.get_object(obj_key).await? else {
                return Err(CommandError::new(
                    "E2EE_CONCURRENT_INIT_CONFLICT",
                    format!("Remote initialization object '{obj_key}' disappeared during ownership verification"),
                ));
            };
            if &actual_bytes != expected_bytes {
                return Err(CommandError::new(
                    "E2EE_CONCURRENT_INIT_CONFLICT",
                    format!("Concurrent initialization race detected on '{obj_key}'; refusing to publish split-key vault"),
                ));
            }
        }
        Ok(())
    }
    .await;

    if let Err(err) = publish_and_verify {
        for (obj_key, expected_bytes) in created_owned.into_iter().rev() {
            if let Ok(Some((remote_bytes, _))) = client.get_object(&obj_key).await {
                if remote_bytes == expected_bytes {
                    let _ = client.delete_object(&obj_key).await;
                }
            }
        }
        return Err(err);
    }

    Ok((vmk, recovery_key))
}

async fn cleanup_failed_migration_prefix(
    client: &S3Client,
    target_prefix: &str,
    expected_vault_id: &str,
) -> Result<(), String> {
    if target_prefix.trim().is_empty() {
        return Err("refusing to clean empty target prefix".to_string());
    }
    let meta_key = vault_meta_key(target_prefix);
    match client.get_object(&meta_key).await {
        Ok(Some((bytes, _))) => match serde_json::from_slice::<RemoteVaultMeta>(&bytes) {
            Ok(meta) => {
                if meta.vault_id.as_deref() != Some(expected_vault_id) {
                    return Err(format!(
                        "remote vaultId mismatch on {meta_key}; skipping cleanup to protect foreign vault"
                    ));
                }
            }
            Err(e) => {
                return Err(format!("failed to parse {meta_key} before cleanup: {e}"));
            }
        },
        Ok(None) => {}
        Err(e) => {
            return Err(format!("failed to inspect {meta_key} before cleanup: {}", e.message));
        }
    }

    let objects = client
        .list_objects_v2(target_prefix)
        .await
        .map_err(|e| format!("list_objects_v2({target_prefix}): {}", e.message))?;

    let mut errors = Vec::new();
    // Delete `beread-vault.json` first so the prefix is never mistaken for an active vault, then delete remaining objects.
    if objects.iter().any(|o| o.key == meta_key) {
        if let Err(e) = client.delete_object(&meta_key).await {
            errors.push(format!("{meta_key}: {}", e.message));
        }
    }
    for obj in objects {
        if obj.key == meta_key || !obj.key.starts_with(target_prefix) {
            continue;
        }
        if let Err(e) = client.delete_object(&obj.key).await {
            errors.push(format!("{}: {}", obj.key, e.message));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

fn effective_clock(entry: &ManifestEntry) -> BTreeMap<String, u64> {
    if !entry.clock.is_empty() {
        return entry.clock.clone();
    }
    let mut fallback = BTreeMap::new();
    let key = if entry.writer_device_id.trim().is_empty() {
        "legacy".to_string()
    } else {
        entry.writer_device_id.clone()
    };
    fallback.insert(key, entry.rev_ms.max(1));
    fallback
}

/// Returns `true` iff version vector `a` causally dominates (or equals) `b` (`a >= b`).
fn clock_dominates(a: &BTreeMap<String, u64>, b: &BTreeMap<String, u64>) -> bool {
    for (dev, &cnt_b) in b {
        if a.get(dev).copied().unwrap_or(0) < cnt_b {
            return false;
        }
    }
    true
}

fn merge_clocks_max(a: &mut BTreeMap<String, u64>, b: &BTreeMap<String, u64>) {
    for (dev, &cnt) in b {
        a.entry(dev.clone())
            .and_modify(|cur| *cur = (*cur).max(cnt))
            .or_insert(cnt);
    }
}

fn advance_clock(self_device_id: &str, ancestors: &[&ManifestEntry]) -> BTreeMap<String, u64> {
    let mut merged = BTreeMap::new();
    for anc in ancestors {
        merge_clocks_max(&mut merged, &effective_clock(anc));
    }
    let next_self = merged
        .get(self_device_id)
        .copied()
        .unwrap_or(0)
        .saturating_add(1);
    merged.insert(self_device_id.to_string(), next_self);
    merged
}

fn next_rev_ms_from_ancestors(now_ms: u64, ancestors: &[&ManifestEntry]) -> u64 {
    let max_prev = ancestors.iter().map(|e| e.rev_ms).max().unwrap_or(0);
    now_ms.max(max_prev.saturating_add(1))
}

fn entry_beats(candidate: &ManifestEntry, current: &ManifestEntry) -> bool {
    (
        candidate.rev_ms,
        candidate.writer_device_id.as_str(),
        !candidate.deleted,
        candidate.sha256.as_str(),
    ) > (
        current.rev_ms,
        current.writer_device_id.as_str(),
        !current.deleted,
        current.sha256.as_str(),
    )
}

#[derive(Debug, Clone)]
struct MergedRemoteEntry {
    winner: ManifestEntry,
    /// Distinct undominated live versions concurrent with `winner` (`sha256 != winner.sha256`).
    concurrent_live: Vec<ManifestEntry>,
    /// Full undominated causal frontier (including any tombstone superseded by a live sibling).
    frontier_all: Vec<ManifestEntry>,
    /// True when a concurrent tombstone and a concurrent live version coexisted in the frontier.
    had_superseded_tombstone: bool,
}

fn merge_remote_manifests(
    manifests: &[&RemoteDeviceManifest],
) -> (BTreeMap<String, MergedRemoteEntry>, HashSet<String>) {
    let mut per_path: BTreeMap<String, Vec<ManifestEntry>> = BTreeMap::new();
    let mut live_somewhere: HashSet<String> = HashSet::new();

    for manifest in manifests {
        for (rel_path, entry) in &manifest.entries {
            if !is_valid_sync_rel_path(rel_path) {
                log::warn!("Ignoring unsafe remote manifest path: {rel_path}");
                continue;
            }
            if !entry.deleted && !is_valid_sha256_hex(&entry.sha256) {
                log::warn!("Ignoring remote entry with invalid SHA-256 for path: {rel_path}");
                continue;
            }
            if !entry.deleted {
                live_somewhere.insert(rel_path.clone());
            }
            per_path
                .entry(rel_path.clone())
                .or_default()
                .push(entry.clone());
        }
    }

    let mut merged: BTreeMap<String, MergedRemoteEntry> = BTreeMap::new();
    for (rel_path, entries) in per_path {
        let clocks: Vec<BTreeMap<String, u64>> = entries.iter().map(effective_clock).collect();

        // Keep only causally maximal (undominated) entries across all device manifests.
        let mut maximal: Vec<ManifestEntry> = Vec::new();
        for (i, cand) in entries.iter().enumerate() {
            let mut strictly_dominated = false;
            for (j, other) in entries.iter().enumerate() {
                if i == j {
                    continue;
                }
                let other_ge_cand = clock_dominates(&clocks[j], &clocks[i]);
                let cand_ge_other = clock_dominates(&clocks[i], &clocks[j]);
                if other_ge_cand && !cand_ge_other {
                    strictly_dominated = true;
                    break;
                }
                if other_ge_cand && cand_ge_other && entry_beats(other, cand) {
                    strictly_dominated = true;
                    break;
                }
            }
            if !strictly_dominated {
                maximal.push(cand.clone());
            }
        }

        // Collapse concurrent entries that converged to the exact same state (same SHA or both deleted),
        // merging their causal clocks so no false conflict is raised on identical content.
        maximal.sort_by(|a, b| {
            if entry_beats(a, b) {
                std::cmp::Ordering::Less
            } else if entry_beats(b, a) {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        });

        let mut dedup_frontier: Vec<ManifestEntry> = Vec::new();
        for item in maximal {
            let item_clock = effective_clock(&item);
            if let Some(existing) = dedup_frontier
                .iter_mut()
                .find(|e| entries_same_state(Some(*e), Some(&item)))
            {
                let mut combined = effective_clock(existing);
                merge_clocks_max(&mut combined, &item_clock);
                existing.clock = combined;
            } else {
                let mut normalized_item = item;
                if normalized_item.clock.is_empty() {
                    normalized_item.clock = item_clock;
                }
                dedup_frontier.push(normalized_item);
            }
        }

        if dedup_frontier.is_empty() {
            continue;
        }

        let any_live = dedup_frontier.iter().any(|e| !e.deleted);
        let any_deleted = dedup_frontier.iter().any(|e| e.deleted);
        let had_superseded_tombstone = any_live && any_deleted;

        if any_live {
            let mut live_entries: Vec<ManifestEntry> = dedup_frontier
                .iter()
                .filter(|e| !e.deleted)
                .cloned()
                .collect();
            let winner = live_entries.remove(0);
            merged.insert(
                rel_path,
                MergedRemoteEntry {
                    winner,
                    concurrent_live: live_entries,
                    frontier_all: dedup_frontier,
                    had_superseded_tombstone,
                },
            );
        } else {
            let winner = dedup_frontier[0].clone();
            merged.insert(
                rel_path,
                MergedRemoteEntry {
                    winner,
                    concurrent_live: Vec::new(),
                    frontier_all: dedup_frontier,
                    had_superseded_tombstone: false,
                },
            );
        }
    }

    (merged, live_somewhere)
}

fn entry_matches_local(
    entry: Option<&ManifestEntry>,
    local: Option<&LocalFileSnapshot>,
) -> bool {
    match (entry, local) {
        (Some(e), Some(l)) if !e.deleted => e.sha256 == l.sha256,
        (None, None) => true,
        (Some(e), None) if e.deleted => true,
        _ => false,
    }
}

fn entries_same_state(a: Option<&ManifestEntry>, b: Option<&ManifestEntry>) -> bool {
    let a_live = a.filter(|e| !e.deleted);
    let b_live = b.filter(|e| !e.deleted);
    match (a_live, b_live) {
        (Some(x), Some(y)) => x.sha256 == y.sha256,
        (None, None) => true,
        _ => false,
    }
}

async fn upload_blob_bytes(
    client: &S3Client,
    prefix: &str,
    rel_path: &str,
    sha256: &str,
    bytes: Vec<u8>,
) -> Result<(), CommandError> {
    let key = blob_object_key(prefix, sha256);
    if bytes.len() > DIRECT_PUT_MAX_BYTES && client.head_object(&key).await?.is_some() {
        return Ok(());
    }
    let ct = infer_content_type(rel_path);
    client.put_object(&key, bytes, ct).await?;
    Ok(())
}

async fn upload_e2ee_blob_bytes(
    client: &S3Client,
    prefix: &str,
    vault_id: &str,
    sha256: &str,
    bytes: Vec<u8>,
    keys: Arc<VaultCryptoKeys>,
) -> Result<(), CommandError> {
    let blob_id = derive_blob_id(&keys, sha256).map_err(|e| {
        CommandError::new(
            "E2EE_CRYPTO_ERROR",
            format!("Failed to derive E2EE blob ID: {e}"),
        )
    })?;
    if blob_id.len() < 2 {
        return Err(CommandError::new(
            "E2EE_CRYPTO_ERROR",
            "Derived E2EE blob ID is invalid",
        ));
    }
    let key = blob_object_key(prefix, &blob_id);
    if bytes.len() > DIRECT_PUT_MAX_BYTES {
        let expected_ct_len = encrypted_blob_len(bytes.len()) as u64;
        if let Some((_, Some(remote_len))) = client.head_object_with_len(&key).await? {
            if remote_len == expected_ct_len {
                return Ok(());
            }
        }
    }
    let vid_owned = vault_id.to_string();
    let blob_id_owned = blob_id.clone();
    let ciphertext = tokio::task::spawn_blocking(move || {
        encrypt_blob_bytes(&keys, &vid_owned, &blob_id_owned, &bytes).map_err(|e| {
            CommandError::new(
                "E2EE_CRYPTO_ERROR",
                format!("Failed to encrypt blob payload: {e}"),
            )
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Blob encryption task failed: {e}")))??;
    client
        .put_object(&key, ciphertext, "application/octet-stream")
        .await?;
    Ok(())
}

#[allow(dead_code)]
async fn ensure_blob_uploaded(
    client: &S3Client,
    prefix: &str,
    rel_path: &str,
    sha256: &str,
    bytes: Vec<u8>,
    known_remote_blobs: &mut HashSet<String>,
) -> Result<(), CommandError> {
    if known_remote_blobs.contains(sha256) {
        return Ok(());
    }
    upload_blob_bytes(client, prefix, rel_path, sha256, bytes).await?;
    known_remote_blobs.insert(sha256.to_string());
    Ok(())
}

struct QueuedBlobUpload {
    rel_path: String,
    bytes: Arc<Vec<u8>>,
}

fn enqueue_blob_upload(
    queued_uploads: &mut BTreeMap<String, QueuedBlobUpload>,
    known_remote_blobs: &HashSet<String>,
    rel_path: &str,
    sha256: &str,
    bytes: Arc<Vec<u8>>,
) {
    if known_remote_blobs.contains(sha256) || queued_uploads.contains_key(sha256) {
        return;
    }
    queued_uploads.insert(
        sha256.to_string(),
        QueuedBlobUpload {
            rel_path: rel_path.to_string(),
            bytes,
        },
    );
}

async fn download_and_verify_blob(
    client: &S3Client,
    prefix: &str,
    rel_path: &str,
    expected_sha256: &str,
) -> Result<Vec<u8>, CommandError> {
    if !is_valid_sha256_hex(expected_sha256) {
        return Err(CommandError::new(
            "INVALID_BLOB_HASH",
            format!("Invalid SHA-256 digest for {rel_path}"),
        ));
    }
    let key = blob_object_key(prefix, expected_sha256);
    let Some((bytes, _)) = client.get_object(&key).await? else {
        return Err(CommandError::new(
            "BLOB_NOT_FOUND",
            format!("Remote blob missing for {rel_path}"),
        ));
    };
    let (bytes, actual_sha) = if bytes.len() > BLOB_SHA_OFFLOAD_THRESHOLD_BYTES {
        tokio::task::spawn_blocking(move || {
            let digest = sha256_hex(&bytes);
            (bytes, digest)
        })
        .await
        .map_err(|e| {
            CommandError::new(
                "TASK_ERROR",
                format!("Blocking SHA-256 verification task failed: {e}"),
            )
        })?
    } else {
        let digest = sha256_hex(&bytes);
        (bytes, digest)
    };
    if actual_sha != expected_sha256 {
        return Err(CommandError::new(
            "BLOB_HASH_MISMATCH",
            format!("SHA-256 verification failed for downloaded file {rel_path}"),
        ));
    }
    Ok(bytes)
}

async fn download_and_verify_e2ee_blob_to_spool(
    client: &S3Client,
    prefix: &str,
    vault_id: &str,
    rel_path: &str,
    expected_sha256: &str,
    keys: Arc<VaultCryptoKeys>,
    spool: Arc<DownloadedBlobSpool>,
) -> Result<(), CommandError> {
    if !is_valid_sha256_hex(expected_sha256) {
        return Err(CommandError::new(
            "INVALID_BLOB_HASH",
            format!("Invalid SHA-256 digest for {rel_path}"),
        ));
    }
    let blob_id = derive_blob_id(&keys, expected_sha256).map_err(|e| {
        CommandError::new(
            "E2EE_CRYPTO_ERROR",
            format!("Failed to derive E2EE blob ID for {rel_path}: {e}"),
        )
    })?;
    if blob_id.len() < 2 {
        return Err(CommandError::new(
            "E2EE_CRYPTO_ERROR",
            "Derived E2EE blob ID is invalid",
        ));
    }
    let key = blob_object_key(prefix, &blob_id);
    let Some((ciphertext, _)) = client.get_object(&key).await? else {
        return Err(CommandError::new(
            "BLOB_NOT_FOUND",
            format!("Remote encrypted blob missing for {rel_path}"),
        ));
    };
    let vid_owned = vault_id.to_string();
    let expected_owned = expected_sha256.to_string();
    let rel_owned = rel_path.to_string();
    tokio::task::spawn_blocking(move || {
        spool.decrypt_and_verify_e2ee_blob(
            &keys,
            &vid_owned,
            &blob_id,
            &expected_owned,
            &rel_owned,
            ciphertext,
        )
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Blob decryption task failed: {e}")))??;
    Ok(())
}

/// RAII private temporary directory spool for verified downloaded S3 blobs.
///
/// Bounding downloaded blobs to disk during Phase 3a keeps peak memory proportional to
/// `MAX_CONCURRENT_TRANSFERS` rather than total vault attachment size, and `Drop` guarantees
/// cleanup of the per-pull directory when reconciliation finishes or fails.
struct DownloadedBlobSpool {
    dir: PathBuf,
}

impl DownloadedBlobSpool {
    fn new(store_dir: &Path) -> Result<Self, CommandError> {
        let spool_root = store_dir.join("spool");
        ensure_private_dir(&spool_root)?;
        let dir = spool_root.join(format!(
            "pull-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        ensure_private_dir(&dir)?;
        Ok(Self { dir })
    }

    fn write_verified_blob(&self, sha256: &str, bytes: &[u8]) -> Result<(), CommandError> {
        if !is_valid_sha256_hex(sha256) {
            return Err(CommandError::new(
                "INVALID_BLOB_HASH",
                format!("Invalid SHA-256 digest for spooled blob: {sha256}"),
            ));
        }
        let target = self.dir.join(sha256);
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = match opts.open(&target) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(()),
            Err(e) => {
                return Err(CommandError::io(
                    "Failed to create spooled S3 blob file",
                    e,
                ));
            }
        };
        if let Err(e) = file.write_all(bytes) {
            drop(file);
            let _ = std_fs::remove_file(&target);
            return Err(CommandError::io(
                "Failed to write spooled S3 blob file",
                e,
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(std_fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn decrypt_and_verify_e2ee_blob(
        &self,
        keys: &VaultCryptoKeys,
        vault_id: &str,
        blob_id: &str,
        expected_sha256: &str,
        rel_path: &str,
        ciphertext: Vec<u8>,
    ) -> Result<(), CommandError> {
        if !is_valid_sha256_hex(expected_sha256) {
            return Err(CommandError::new(
                "INVALID_BLOB_HASH",
                format!("Invalid SHA-256 digest for spooled blob: {expected_sha256}"),
            ));
        }
        let target = self.dir.join(expected_sha256);
        let tmp_path = self.dir.join(format!(
            ".dec-{expected_sha256}-{}.tmp",
            uuid::Uuid::new_v4()
        ));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let file = opts.open(&tmp_path).map_err(|e| {
            CommandError::io("Failed to create temporary E2EE decrypt spool file", e)
        })?;
        let mut writer = BufWriter::new(file);
        let actual_sha256 = match decrypt_blob_stream(
            keys,
            vault_id,
            blob_id,
            Cursor::new(ciphertext),
            &mut writer,
        ) {
            Ok(sha) => sha,
            Err(err) => {
                drop(writer);
                let _ = std_fs::remove_file(&tmp_path);
                return Err(CommandError::new(
                    "E2EE_TAMPER_DETECTED",
                    format!("Failed to decrypt remote blob for {rel_path}: {err}"),
                ));
            }
        };
        if let Err(e) = writer.flush() {
            drop(writer);
            let _ = std_fs::remove_file(&tmp_path);
            return Err(CommandError::io(
                "Failed to flush decrypted E2EE spool file",
                e,
            ));
        }
        drop(writer);

        if actual_sha256 != expected_sha256 {
            let _ = std_fs::remove_file(&tmp_path);
            return Err(CommandError::new(
                "E2EE_TAMPER_DETECTED",
                format!("Decrypted plaintext SHA-256 mismatch for {rel_path}"),
            ));
        }

        if target.exists() {
            let _ = std_fs::remove_file(&tmp_path);
            return Ok(());
        }
        if let Err(e) = std_fs::rename(&tmp_path, &target) {
            let _ = std_fs::remove_file(&tmp_path);
            if target.exists() {
                return Ok(());
            }
            return Err(CommandError::io("Failed to finalize decrypted E2EE spool file", e));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std_fs::set_permissions(&target, std_fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn read_verified_blob(&self, sha256: &str) -> Result<Vec<u8>, CommandError> {
        if !is_valid_sha256_hex(sha256) {
            return Err(CommandError::new(
                "INVALID_BLOB_HASH",
                format!("Invalid SHA-256 digest for spooled blob: {sha256}"),
            ));
        }
        let target = self.dir.join(sha256);
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = opts.open(&target).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                CommandError::new(
                    "BLOB_NOT_FOUND",
                    format!("Spooled remote blob missing for digest {sha256}"),
                )
            } else {
                CommandError::io("Failed to open spooled S3 blob file", e)
            }
        })?;
        let meta = file
            .metadata()
            .map_err(|e| CommandError::io("Failed to inspect spooled S3 blob file", e))?;
        if !meta.is_file() {
            return Err(CommandError::new(
                "UNSAFE_STORAGE_PATH",
                format!(
                    "Spooled S3 blob path is not a regular file: {}",
                    target.display()
                ),
            ));
        }
        if meta.len() > MAX_SYNC_FILE_BYTES {
            return Err(CommandError::new(
                "FILE_TOO_LARGE",
                format!(
                    "Spooled S3 blob exceeds size limit ({} bytes): {}",
                    MAX_SYNC_FILE_BYTES,
                    target.display()
                ),
            ));
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.read_to_end(&mut bytes)
            .map_err(|e| CommandError::io("Failed to read spooled S3 blob file", e))?;
        if sha256_hex(&bytes) != sha256 {
            return Err(CommandError::new(
                "BLOB_HASH_MISMATCH",
                format!("SHA-256 verification failed for spooled blob {sha256}"),
            ));
        }
        Ok(bytes)
    }
}

impl Drop for DownloadedBlobSpool {
    fn drop(&mut self) {
        let _ = std_fs::remove_dir_all(&self.dir);
    }
}

fn read_spooled_remote_blob(
    spool: Option<&Arc<DownloadedBlobSpool>>,
    spooled_blobs: &HashSet<String>,
    sha256: &str,
    rel_path: &str,
) -> Result<Vec<u8>, CommandError> {
    if !spooled_blobs.contains(sha256) {
        return Err(CommandError::new(
            "BLOB_NOT_FOUND",
            format!("Pre-fetched remote blob missing for {rel_path}"),
        ));
    }
    let spool = spool.ok_or_else(|| {
        CommandError::new(
            "BLOB_NOT_FOUND",
            format!("Pre-fetched remote blob spool missing for {rel_path}"),
        )
    })?;
    spool.read_verified_blob(sha256)
}

struct LiveCandidate {
    sha256: String,
    bytes: Arc<Vec<u8>>,
    modified_ms: u64,
    rev_ms: u64,
    writer_device_id: String,
    needs_upload: bool,
}

async fn sync_vault_with_store(
    store_dir: &Path,
    canon_vault: &Path,
    suppression: &SuppressionRegistry,
    protected_snapshot_turns: Option<&HashSet<String>>,
) -> Result<S3SyncResult, CommandError> {
    reconcile_pending_e2ee_follow(store_dir, canon_vault)?;
    let vault_key = canon_vault.to_string_lossy().into_owned();
    let store = load_credentials_store(store_dir)?;
    let cred = store.vaults.get(&vault_key).cloned().ok_or_else(|| {
        CommandError::new(
            "S3_NOT_CONFIGURED",
            "S3 sync is not configured for this vault",
        )
    })?;

    let normalized = normalize_endpoint(&cred.endpoint, cred.provider, &cred.bucket)?;
    let client = S3Client::new(
        &normalized,
        cred.provider,
        cred.bucket.clone(),
        cred.region.clone(),
        cred.addressing_style,
        cred.access_key_id.clone(),
        cred.secret_access_key.clone(),
    )?;

    let mut state = load_local_sync_state(store_dir, canon_vault)?;
    let prefix = cred.prefix.clone();

    // 0. Mode downgrade guard & E2EE v2 key / authenticated header verification
    let is_e2ee = match (cred.encryption_mode, state.encryption_mode) {
        (S3EncryptionMode::E2ee, Some(S3EncryptionMode::Standard))
        | (S3EncryptionMode::Standard, Some(S3EncryptionMode::E2ee)) => {
            return Err(CommandError::new(
                "E2EE_DOWNGRADE_DETECTED",
                "Encryption mode conflict between saved credentials and local sync state; refusing to sync to prevent downgrade.",
            ));
        }
        (S3EncryptionMode::E2ee, _) => true,
        (S3EncryptionMode::Standard, _) => false,
    };

    let meta_key = vault_meta_key(&prefix);
    let mut prefetched_v1_meta: Option<Option<RemoteVaultMeta>> = None;
    let mut sync_lock_epoch: Option<u64> = None;
    let e2ee_ctx: Option<(String, Arc<VaultCryptoKeys>)> = if is_e2ee {
        let (vmk_opt, epoch) = load_local_vmk_with_epoch(store_dir, &vault_key)?;
        sync_lock_epoch = Some(epoch);
        let vmk = vmk_opt.ok_or_else(|| {
            CommandError::new(
                "E2EE_KEY_LOCKED",
                "Encrypted vault is locked. Please unlock with your passphrase or recovery key before syncing.",
            )
        })?;
        let expected_vault_id = state
            .bound_remote_vault_id
            .clone()
            .unwrap_or_else(|| state.vault_id.clone());
        let keys = Arc::new(
            derive_vault_keys(&vmk, &expected_vault_id).map_err(|e| {
                CommandError::new(
                    "E2EE_CRYPTO_ERROR",
                    format!("Failed to derive vault subkeys: {e}"),
                )
            })?,
        );

        let Some((meta_bytes, _)) = client.get_object(&meta_key).await? else {
            return Err(CommandError::new(
                "E2EE_DOWNGRADE_DETECTED",
                "Remote beread-vault.json is missing for encrypted vault; aborting sync.",
            ));
        };
        if let Ok(probe) = serde_json::from_slice::<SchemaVersionProbe>(&meta_bytes) {
            if let Some(ver) = probe.schema_version {
                if ver < SYNC_SCHEMA_VERSION_V2 {
                    return Err(CommandError::new(
                        "E2EE_DOWNGRADE_DETECTED",
                        format!(
                            "Remote beread-vault.json downgraded to schemaVersion {ver} (expected {SYNC_SCHEMA_VERSION_V2})"
                        ),
                    ));
                }
                if ver > SYNC_SCHEMA_VERSION_V2 {
                    return Err(CommandError::new(
                        "UNSUPPORTED_SYNC_SCHEMA",
                        format!(
                            "Remote beread-vault.json uses unsupported schemaVersion {ver} (expected {SYNC_SCHEMA_VERSION_V2})"
                        ),
                    ));
                }
            }
        }
        let remote_meta = serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes).map_err(|e| {
            CommandError::new(
                "E2EE_TAMPER_DETECTED",
                format!("Remote encrypted beread-vault.json is corrupted or tampered: {e}"),
            )
        })?;
        let verified_vid =
            verify_remote_e2ee_vault_meta(&remote_meta, Some(&expected_vault_id), &keys)?;
        state.bound_remote_vault_id = Some(verified_vid.clone());
        Some((verified_vid, keys))
    } else {
        // For first-time v1 syncs (not yet bound), inspect `beread-vault.json` up front so a v1
        // client fails closed with UNSUPPORTED_SYNC_SCHEMA before uploading any plaintext to a v2 bucket.
        if state.bound_remote_vault_id.is_none() {
            if let Some((meta_bytes, _)) = client.get_object(&meta_key).await? {
                if let Ok(probe) = serde_json::from_slice::<SchemaVersionProbe>(&meta_bytes) {
                    if let Some(ver) = probe.schema_version {
                        if ver != SYNC_SCHEMA_VERSION {
                            return Err(CommandError::new(
                                "UNSUPPORTED_SYNC_SCHEMA",
                                format!(
                                    "Remote vault metadata uses unsupported schemaVersion {ver} (expected {SYNC_SCHEMA_VERSION}); please update BeRead or enable E2EE mode before syncing"
                                ),
                            ));
                        }
                    }
                }
                prefetched_v1_meta = Some(serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes).ok());
            } else {
                prefetched_v1_meta = Some(None);
            }
        }
        None
    };

    // 1. ETag-cached remote device manifest listing & bounded parallel fail-closed fetch
    let devices_prefix = format!("{prefix}devices/");
    let device_objects = client.list_objects_v2(&devices_prefix).await?;
    if !is_e2ee {
        let beacon_key = migration_beacon_key(&prefix);
        if device_objects.iter().any(|o| o.key == beacon_key) {
            return Err(follow_e2ee_migration_beacon(
                store_dir,
                canon_vault,
                &vault_key,
                &cred,
                &mut state,
                &client,
                &beacon_key,
            )
            .await);
        }
    }
    let mut next_remote_etags: BTreeMap<String, CachedRemoteDevice> = BTreeMap::new();
    let mut next_observed_manifest_ms: BTreeMap<String, u64> =
        state.observed_remote_manifest_ms.clone();
    let own_manifest_key = device_manifest_key(&prefix, &state.device_id);
    let mut own_manifest_exists_remotely = false;
    let mut seen_remote_device_ids: HashSet<String> = HashSet::new();
    let mut uncached_device_objects: Vec<(S3ObjectSummary, String)> = Vec::new();

    for obj in device_objects {
        if !obj.key.starts_with(&devices_prefix) || !obj.key.ends_with(".json") {
            continue;
        }
        let rel_device_key = &obj.key[devices_prefix.len()..];
        if rel_device_key.contains('/') {
            continue;
        }
        let expected_device_id = rel_device_key
            .strip_suffix(".json")
            .unwrap_or("")
            .trim()
            .to_string();
        if expected_device_id.is_empty() {
            continue;
        }
        seen_remote_device_ids.insert(expected_device_id.clone());
        if obj.key == own_manifest_key {
            own_manifest_exists_remotely = true;
        }

        if !obj.etag.is_empty() {
            if let Some(cached) = state.remote_device_etags.get(&obj.key) {
                let cache_valid_for_mode = if is_e2ee {
                    cached.manifest.schema_version == SYNC_SCHEMA_VERSION_V2
                        && cached.manifest.device_id == expected_device_id
                } else {
                    cached.manifest.schema_version == SYNC_SCHEMA_VERSION
                };
                if cached.etag == obj.etag && cache_valid_for_mode {
                    if is_e2ee {
                        let prev_ms = state
                            .observed_remote_manifest_ms
                            .get(&expected_device_id)
                            .copied()
                            .unwrap_or(0);
                        if cached.manifest.updated_at_ms < prev_ms {
                            return Err(CommandError::new(
                                "E2EE_MANIFEST_ROLLBACK_DETECTED",
                                format!(
                                    "Cached remote manifest rollback detected for device {expected_device_id}"
                                ),
                            ));
                        }
                        next_observed_manifest_ms.insert(
                            expected_device_id,
                            cached.manifest.updated_at_ms.max(prev_ms),
                        );
                    }
                    next_remote_etags.insert(obj.key.clone(), cached.clone());
                    continue;
                }
            }
        }

        uncached_device_objects.push((obj, expected_device_id));
    }

    if is_e2ee {
        for (known_dev_id, &prev_ms) in &state.observed_remote_manifest_ms {
            let must_exist =
                prev_ms > 0 && (known_dev_id != &state.device_id || state.manifest_published);
            if must_exist && !seen_remote_device_ids.contains(known_dev_id) {
                return Err(CommandError::new(
                    "E2EE_MANIFEST_ROLLBACK_DETECTED",
                    format!(
                        "Previously observed encrypted manifest for device {known_dev_id} is missing from remote listing; aborting sync to prevent rollback or hidden updates."
                    ),
                ));
            }
        }
    }

    if !uncached_device_objects.is_empty() {
        let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_TRANSFERS));
        let mut handles = Vec::with_capacity(uncached_device_objects.len());

        for (obj, expected_device_id) in uncached_device_objects {
            let sem_clone = Arc::clone(&sem);
            let client_clone = client.clone();
            let ctx_clone = e2ee_ctx.clone();
            handles.push(tokio::spawn(async move {
                let _permit = sem_clone.acquire_owned().await.map_err(|_| {
                    CommandError::new(
                        "TASK_ERROR",
                        "S3 manifest transfer semaphore closed unexpectedly",
                    )
                })?;

                let Some((bytes, resp_etag)) = client_clone.get_object(&obj.key).await? else {
                    return Err(CommandError::new(
                        "INCOMPLETE_REMOTE_VIEW",
                        format!(
                            "Remote device manifest {} disappeared while syncing; aborting to prevent incomplete reconciliation",
                            obj.key
                        ),
                    ));
                };

                let manifest = if let Some((e2ee_vid, keys)) = ctx_clone {
                    if let Ok(probe) = serde_json::from_slice::<SchemaVersionProbe>(&bytes) {
                        if let Some(ver) = probe.schema_version {
                            if ver < SYNC_SCHEMA_VERSION_V2 {
                                return Err(CommandError::new(
                                    "E2EE_DOWNGRADE_DETECTED",
                                    format!(
                                        "Remote device manifest {} downgraded to schemaVersion {ver} (expected {SYNC_SCHEMA_VERSION_V2})",
                                        obj.key
                                    ),
                                ));
                            }
                            if ver > SYNC_SCHEMA_VERSION_V2 {
                                return Err(CommandError::new(
                                    "UNSUPPORTED_SYNC_SCHEMA",
                                    format!(
                                        "Remote device manifest {} uses unsupported schemaVersion {ver} (expected {SYNC_SCHEMA_VERSION_V2})",
                                        obj.key
                                    ),
                                ));
                            }
                        }
                    }
                    let envelope =
                        serde_json::from_slice::<EncryptedManifestEnvelopeV2>(&bytes).map_err(
                            |e| {
                                CommandError::new(
                                    "E2EE_TAMPER_DETECTED",
                                    format!(
                                        "Remote encrypted manifest {} is malformed or tampered: {e}",
                                        obj.key
                                    ),
                                )
                            },
                        )?;
                    let plaintext_json =
                        decrypt_manifest_json(&keys, &e2ee_vid, &expected_device_id, &envelope)
                            .map_err(|e| {
                                CommandError::new(
                                    "E2EE_TAMPER_DETECTED",
                                    format!(
                                        "Failed to authenticate/decrypt remote manifest {}: {e}",
                                        obj.key
                                    ),
                                )
                            })?;
                    let manifest = serde_json::from_slice::<RemoteDeviceManifest>(&plaintext_json)
                        .map_err(|e| {
                            CommandError::new(
                                "E2EE_TAMPER_DETECTED",
                                format!(
                                    "Decrypted remote manifest {} contains invalid JSON: {e}",
                                    obj.key
                                ),
                            )
                        })?;
                    if manifest.schema_version < SYNC_SCHEMA_VERSION_V2 {
                        return Err(CommandError::new(
                            "E2EE_DOWNGRADE_DETECTED",
                            format!(
                                "Decrypted remote manifest {} downgraded to schemaVersion {}",
                                obj.key, manifest.schema_version
                            ),
                        ));
                    }
                    if manifest.schema_version > SYNC_SCHEMA_VERSION_V2 {
                        return Err(CommandError::new(
                            "UNSUPPORTED_SYNC_SCHEMA",
                            format!(
                                "Decrypted remote manifest {} uses unsupported schemaVersion {}",
                                obj.key, manifest.schema_version
                            ),
                        ));
                    }
                    if manifest.device_id != expected_device_id {
                        return Err(CommandError::new(
                            "E2EE_TAMPER_DETECTED",
                            format!(
                                "Remote manifest {} deviceId '{}' does not match object key '{}'",
                                obj.key, manifest.device_id, expected_device_id
                            ),
                        ));
                    }
                    manifest
                } else {
                    if let Ok(probe) = serde_json::from_slice::<SchemaVersionProbe>(&bytes) {
                        if let Some(ver) = probe.schema_version {
                            if ver != SYNC_SCHEMA_VERSION {
                                return Err(CommandError::new(
                                    "UNSUPPORTED_SYNC_SCHEMA",
                                    format!(
                                        "Remote device manifest {} uses unsupported schemaVersion {ver} (expected {SYNC_SCHEMA_VERSION}); please update BeRead before syncing",
                                        obj.key
                                    ),
                                ));
                            }
                        }
                    }
                    let manifest =
                        serde_json::from_slice::<RemoteDeviceManifest>(&bytes).map_err(|e| {
                            CommandError::new(
                                "CORRUPT_REMOTE_MANIFEST",
                                format!(
                                    "Remote device manifest {} is corrupted or unreadable ({e}); aborting sync to protect local files",
                                    obj.key
                                ),
                            )
                        })?;
                    if manifest.schema_version != SYNC_SCHEMA_VERSION {
                        return Err(CommandError::new(
                            "UNSUPPORTED_SYNC_SCHEMA",
                            format!(
                                "Remote device manifest {} uses unsupported schemaVersion {} (expected {}); please update BeRead before syncing",
                                obj.key, manifest.schema_version, SYNC_SCHEMA_VERSION
                            ),
                        ));
                    }
                    manifest
                };

                let effective_etag = resp_etag
                    .filter(|e| !e.is_empty())
                    .unwrap_or_else(|| obj.etag.clone());
                Ok::<(String, String, CachedRemoteDevice), CommandError>((
                    obj.key,
                    expected_device_id,
                    CachedRemoteDevice {
                        etag: effective_etag,
                        manifest,
                    },
                ))
            }));
        }

        let mut iter = handles.into_iter();
        while let Some(handle) = iter.next() {
            match handle.await {
                Ok(Ok((key, expected_device_id, cached))) => {
                    if is_e2ee {
                        let prev_ms = state
                            .observed_remote_manifest_ms
                            .get(&expected_device_id)
                            .copied()
                            .unwrap_or(0);
                        if cached.manifest.updated_at_ms < prev_ms {
                            for remaining in iter {
                                remaining.abort();
                            }
                            return Err(CommandError::new(
                                "E2EE_MANIFEST_ROLLBACK_DETECTED",
                                format!(
                                    "Remote manifest rollback detected for device {expected_device_id}: {} < {prev_ms}",
                                    cached.manifest.updated_at_ms
                                ),
                            ));
                        }
                        next_observed_manifest_ms
                            .insert(expected_device_id, cached.manifest.updated_at_ms);
                    }
                    next_remote_etags.insert(key, cached);
                }
                Ok(Err(err)) => {
                    for remaining in iter {
                        remaining.abort();
                    }
                    return Err(err);
                }
                Err(join_err) => {
                    for remaining in iter {
                        remaining.abort();
                    }
                    return Err(CommandError::new(
                        "TASK_ERROR",
                        format!("Remote device manifest fetch task failed: {join_err}"),
                    ));
                }
            }
        }
    }

    let manifest_refs: Vec<&RemoteDeviceManifest> = next_remote_etags
        .values()
        .map(|c| &c.manifest)
        .collect();
    let (merged_remote, live_somewhere) = merge_remote_manifests(&manifest_refs);

    if let Some(exp_epoch) = sync_lock_epoch {
        ensure_vmk_epoch_unchanged(store_dir, &vault_key, exp_epoch)?;
    }

    // 2. Fail-closed scan of local vault files on disk (with 2s racily-clean stat cache)
    let scan_root = canon_vault.to_path_buf();
    let prev_stat_cache = state.stat_cache.clone();
    let scan_started_ms = current_unix_ms();
    let local_scan = tokio::task::spawn_blocking(move || {
        scan_local_vault(&scan_root, &prev_stat_cache, scan_started_ms)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Local vault scan failed: {e}")))??;
    let local_files = local_scan.files;
    let skipped_paths = local_scan.skipped_paths;
    let mut next_stat_cache = local_scan.stat_cache;

    // 3. 3-way causal merge across Base, LocalDisk, and MergedRemote
    let now_ms = current_unix_ms();
    let mut snapshot_session = S3SyncSnapshotSession::new(store_dir, canon_vault, now_ms);
    let mut all_paths: HashSet<String> = HashSet::new();
    for k in state.base_entries.keys() {
        if is_valid_sync_rel_path(k) {
            all_paths.insert(k.clone());
        }
    }
    for k in local_files.keys() {
        all_paths.insert(k.clone());
    }
    for k in merged_remote.keys() {
        all_paths.insert(k.clone());
    }
    let mut sorted_paths: Vec<String> = all_paths.iter().cloned().collect();
    sorted_paths.sort();

    let mut occupied_paths: HashSet<String> = all_paths;
    let mut next_base: BTreeMap<String, ManifestEntry> = BTreeMap::new();
    let mut known_remote_blobs: HashSet<String> = HashSet::new();
    for group in merged_remote.values() {
        for entry in &group.frontier_all {
            if !entry.deleted && is_valid_sha256_hex(&entry.sha256) {
                known_remote_blobs.insert(entry.sha256.clone());
            }
        }
    }

    // 3a. Pre-collect deduplicated remote blob SHA-256 digests needed by Branch 2 & Branch 4
    //     and download + SHA-256-verify them concurrently before entering synchronous disk reconciliation.
    let mut blobs_to_download: BTreeMap<String, String> = BTreeMap::new();
    for rel_path in &sorted_paths {
        if skipped_paths.contains(rel_path) {
            continue;
        }
        let base = state.base_entries.get(rel_path);
        let local = local_files.get(rel_path);
        let remote_group = merged_remote.get(rel_path);
        let remote = remote_group.map(|g| &g.winner);
        let remote_has_concurrency = remote_group
            .is_some_and(|g| !g.concurrent_live.is_empty() || g.had_superseded_tombstone);
        let remote_dominates_base = match (remote, base) {
            (_, None) => true,
            (Some(r), Some(b)) => clock_dominates(&effective_clock(r), &effective_clock(b)),
            (None, Some(_)) => false,
        };
        let local_eq_remote = entry_matches_local(remote, local);
        let local_eq_base = entry_matches_local(base, local);
        let remote_eq_base = entries_same_state(base, remote);

        if !remote_has_concurrency && local_eq_remote && remote_dominates_base {
            continue;
        }
        if !remote_has_concurrency && local_eq_base && remote_dominates_base {
            if let Some(r) = remote.filter(|r| !r.deleted) {
                blobs_to_download
                    .entry(r.sha256.clone())
                    .or_insert_with(|| rel_path.clone());
            }
            continue;
        }
        if !remote_has_concurrency && remote_eq_base && remote_dominates_base {
            continue;
        }
        if let Some(group) = remote_group {
            if !group.winner.deleted {
                blobs_to_download
                    .entry(group.winner.sha256.clone())
                    .or_insert_with(|| rel_path.clone());
            }
            for sib in &group.concurrent_live {
                if !sib.deleted {
                    blobs_to_download
                        .entry(sib.sha256.clone())
                        .or_insert_with(|| rel_path.clone());
                }
            }
        }
    }

    let mut spooled_blobs: HashSet<String> = HashSet::with_capacity(blobs_to_download.len());
    let blob_spool: Option<Arc<DownloadedBlobSpool>> = if !blobs_to_download.is_empty() {
        let spool = Arc::new(DownloadedBlobSpool::new(store_dir)?);
        let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_TRANSFERS));
        let mut handles = Vec::with_capacity(blobs_to_download.len());

        for (sha256, rel_path) in blobs_to_download {
            let sem_clone = Arc::clone(&sem);
            let client_clone = client.clone();
            let prefix_clone = prefix.clone();
            let spool_clone = Arc::clone(&spool);
            let ctx_clone = e2ee_ctx.clone();
            let store_for_epoch = store_dir.to_path_buf();
            let vk_for_epoch = vault_key.clone();
            handles.push(tokio::spawn(async move {
                let _permit = sem_clone.acquire_owned().await.map_err(|_| {
                    CommandError::new(
                        "TASK_ERROR",
                        "S3 download semaphore closed unexpectedly",
                    )
                })?;
                if let Some(exp_epoch) = sync_lock_epoch {
                    ensure_vmk_epoch_unchanged(&store_for_epoch, &vk_for_epoch, exp_epoch)?;
                }
                if let Some((e2ee_vid, keys)) = ctx_clone {
                    download_and_verify_e2ee_blob_to_spool(
                        &client_clone,
                        &prefix_clone,
                        &e2ee_vid,
                        &rel_path,
                        &sha256,
                        keys,
                        spool_clone,
                    )
                    .await?;
                } else {
                    let bytes =
                        download_and_verify_blob(&client_clone, &prefix_clone, &rel_path, &sha256)
                            .await?;
                    let sha_for_spool = sha256.clone();
                    tokio::task::spawn_blocking(move || {
                        spool_clone.write_verified_blob(&sha_for_spool, &bytes)
                    })
                    .await
                    .map_err(|e| {
                        CommandError::new(
                            "TASK_ERROR",
                            format!("Blob spool write task failed: {e}"),
                        )
                    })??;
                }
                Ok::<String, CommandError>(sha256)
            }));
        }

        let mut iter = handles.into_iter();
        while let Some(handle) = iter.next() {
            match handle.await {
                Ok(Ok(sha256)) => {
                    spooled_blobs.insert(sha256);
                }
                Ok(Err(err)) => {
                    for remaining in iter {
                        remaining.abort();
                    }
                    return Err(err);
                }
                Err(join_err) => {
                    for remaining in iter {
                        remaining.abort();
                    }
                    return Err(CommandError::new(
                        "TASK_ERROR",
                        format!("Remote blob download task failed: {join_err}"),
                    ));
                }
            }
        }
        Some(spool)
    } else {
        None
    };

    if let Some(exp_epoch) = sync_lock_epoch {
        ensure_vmk_epoch_unchanged(store_dir, &vault_key, exp_epoch)?;
    }

    // 3b. Strictly synchronous per-path disk reconciliation (zero `.await` between local inspection & disk writes)
    let mut queued_uploads: BTreeMap<String, QueuedBlobUpload> = BTreeMap::new();
    let mut uploaded_count = 0usize;
    let mut downloaded_count = 0usize;
    let mut deleted_local_count = 0usize;
    let mut deleted_remote_count = 0usize;
    let mut conflict_count = 0usize;
    let mut conflict_paths: Vec<String> = Vec::new();
    let mut modified_local_paths: Vec<String> = Vec::new();
    let mut modified_local_shas: BTreeMap<String, String> = BTreeMap::new();
    let mut deleted_local_paths: Vec<String> = Vec::new();
    let mut needs_manifest_publish = !state.manifest_published || !own_manifest_exists_remotely;

    for rel_path in sorted_paths {
        // Never propagate skipped local paths (oversize >256 MiB, symlinks, evicted `.icloud`)
        // as deletions or overwrite them from remote.
        if skipped_paths.contains(&rel_path) {
            if let Some(b) = state.base_entries.get(&rel_path) {
                next_base.insert(rel_path, b.clone());
            }
            continue;
        }

        let base = state.base_entries.get(&rel_path);
        let local = local_files.get(&rel_path);
        let remote_group = merged_remote.get(&rel_path);
        let remote = remote_group.map(|g| &g.winner);
        let remote_has_concurrency = remote_group
            .is_some_and(|g| !g.concurrent_live.is_empty() || g.had_superseded_tombstone);
        let remote_dominates_base = match (remote, base) {
            (_, None) => true,
            (Some(r), Some(b)) => clock_dominates(&effective_clock(r), &effective_clock(b)),
            (None, Some(_)) => false,
        };

        let local_eq_remote = entry_matches_local(remote, local);
        let local_eq_base = entry_matches_local(base, local);
        let remote_eq_base = entries_same_state(base, remote);

        // Branch 1: Cleanly in sync (no unresolved multi-device causal concurrency)
        if !remote_has_concurrency && local_eq_remote && remote_dominates_base {
            if let Some(r) = remote {
                if !r.deleted
                    || now_ms.saturating_sub(r.rev_ms) <= TOMBSTONE_RETENTION_MS
                    || live_somewhere.contains(&rel_path)
                {
                    next_base.insert(rel_path, r.clone());
                }
            } else if let Some(b) = base {
                if b.deleted
                    && (now_ms.saturating_sub(b.rev_ms) <= TOMBSTONE_RETENTION_MS
                        || live_somewhere.contains(&rel_path))
                {
                    next_base.insert(rel_path, b.clone());
                }
            }
            continue;
        }

        // Branch 2: Fast-forward remote pull (Remote causally dominates Base, no concurrent siblings, Local == Base)
        if !remote_has_concurrency && local_eq_base && remote_dominates_base {
            let remote_live = remote.filter(|r| !r.deleted);
            match remote_live {
                None => {
                    // Remote deleted; synchronously re-verify local file & save recovery snapshot before removing
                    let abs_target = safe_rel_to_abs(canon_vault, &rel_path)?;
                    if let Some((cur_sha, cur_bytes, cur_mtime, cur_meta)) =
                        inspect_local_regular_file(&abs_target)?
                    {
                        let changed_mid_sync = local
                            .map(|prev| cur_sha != prev.sha256)
                            .unwrap_or(true);
                        if changed_mid_sync {
                            // Local file changed/created mid-sync: Modify beats Delete!
                            let cur_len = cur_bytes.len() as u64;
                            record_stat_cache_from_meta(
                                &mut next_stat_cache,
                                &rel_path,
                                &cur_meta,
                                cur_len,
                                &cur_sha,
                            );
                            enqueue_blob_upload(
                                &mut queued_uploads,
                                &known_remote_blobs,
                                &rel_path,
                                &cur_sha,
                                Arc::new(cur_bytes),
                            );
                            let mut ancs: Vec<&ManifestEntry> = Vec::new();
                            if let Some(b) = base {
                                ancs.push(b);
                            }
                            if let Some(r) = remote {
                                ancs.push(r);
                            }
                            let rev_ms = next_rev_ms_from_ancestors(now_ms, &ancs);
                            let clock = advance_clock(&state.device_id, &ancs);
                            next_base.insert(
                                rel_path,
                                ManifestEntry {
                                    sha256: cur_sha,
                                    size: cur_len,
                                    modified_ms: cur_mtime,
                                    deleted: false,
                                    rev_ms,
                                    writer_device_id: state.device_id.clone(),
                                    clock,
                                },
                            );
                            uploaded_count += 1;
                            needs_manifest_publish = true;
                            continue;
                        }
                        snapshot_session.backup_file(&rel_path, &cur_bytes, suppression)?;
                        std_fs::remove_file(&abs_target).map_err(|e| {
                            CommandError::io(
                                &format!("Failed to delete synced file {rel_path}"),
                                e,
                            )
                        })?;
                        prune_empty_parent_dirs(canon_vault, &abs_target);
                        next_stat_cache.remove(&rel_path);
                        deleted_local_count += 1;
                        deleted_local_paths.push(rel_path.clone());
                    } else {
                        next_stat_cache.remove(&rel_path);
                    }
                    if let Some(r) = remote {
                        next_base.insert(rel_path, r.clone());
                    }
                }
                Some(r) => {
                    // Read pre-fetched & SHA-256-verified remote bytes from spool on demand; perform synchronous TOCTOU check + snapshot + write
                    let remote_bytes = read_spooled_remote_blob(
                        blob_spool.as_ref(),
                        &spooled_blobs,
                        &r.sha256,
                        &rel_path,
                    )?;
                    let abs_target = safe_rel_to_abs(canon_vault, &rel_path)?;

                    let mid_sync_local = inspect_local_regular_file(&abs_target)?;
                    let changed_mid_sync = match (local, &mid_sync_local) {
                        (Some(prev), Some((cur_sha, _, _, _))) => {
                            *cur_sha != prev.sha256 && *cur_sha != r.sha256
                        }
                        (None, Some((cur_sha, _, _, _))) => *cur_sha != r.sha256,
                        _ => false,
                    };

                    if changed_mid_sync {
                        if let Some((cur_sha, cur_bytes, cur_mtime, _)) = mid_sync_local {
                            snapshot_session.backup_file(&rel_path, &cur_bytes, suppression)?;
                            let conflict_rel = make_conflict_rel_path(
                                &rel_path,
                                now_ms,
                                &state.device_id,
                                &occupied_paths,
                            );
                            occupied_paths.insert(conflict_rel.clone());
                            let conflict_abs = safe_rel_to_abs(canon_vault, &conflict_rel)?;
                            // Back-to-back atomic local writes with zero `.await` window
                            atomic_write_bytes(&conflict_abs, &cur_bytes, suppression)?;
                            atomic_write_bytes(&abs_target, remote_bytes.as_slice(), suppression)?;
                            let cur_len = cur_bytes.len() as u64;
                            record_post_write_stat_cache(
                                &mut next_stat_cache,
                                &conflict_rel,
                                &conflict_abs,
                                cur_len,
                                &cur_sha,
                            );
                            record_post_write_stat_cache(
                                &mut next_stat_cache,
                                &rel_path,
                                &abs_target,
                                remote_bytes.len() as u64,
                                &r.sha256,
                            );

                            enqueue_blob_upload(
                                &mut queued_uploads,
                                &known_remote_blobs,
                                &conflict_rel,
                                &cur_sha,
                                Arc::new(cur_bytes),
                            );
                            let mut ancs: Vec<&ManifestEntry> = vec![r];
                            if let Some(b) = base {
                                ancs.push(b);
                            }
                            let winning_rev = next_rev_ms_from_ancestors(now_ms, &ancs);
                            let merged_clock = advance_clock(&state.device_id, &ancs);
                            next_base.insert(
                                rel_path.clone(),
                                ManifestEntry {
                                    sha256: r.sha256.clone(),
                                    size: remote_bytes.len() as u64,
                                    modified_ms: r.modified_ms,
                                    deleted: false,
                                    rev_ms: winning_rev,
                                    writer_device_id: state.device_id.clone(),
                                    clock: merged_clock,
                                },
                            );
                            next_base.insert(
                                conflict_rel.clone(),
                                ManifestEntry {
                                    sha256: cur_sha.clone(),
                                    size: cur_len,
                                    modified_ms: cur_mtime,
                                    deleted: false,
                                    rev_ms: winning_rev,
                                    writer_device_id: state.device_id.clone(),
                                    clock: advance_clock(&state.device_id, &[]),
                                },
                            );
                            conflict_count += 1;
                            uploaded_count += 1;
                            downloaded_count += 1;
                            conflict_paths.push(conflict_rel.clone());
                            modified_local_paths.push(rel_path.clone());
                            modified_local_shas.insert(rel_path.clone(), r.sha256.clone());
                            modified_local_paths.push(conflict_rel.clone());
                            modified_local_shas.insert(conflict_rel, cur_sha);
                            needs_manifest_publish = true;
                            continue;
                        }
                    }

                    if let Some((cur_sha, cur_bytes, _, _)) = mid_sync_local {
                        if cur_sha != r.sha256 {
                            snapshot_session.backup_file(&rel_path, &cur_bytes, suppression)?;
                        }
                    }
                    atomic_write_bytes(&abs_target, remote_bytes.as_slice(), suppression)?;
                    record_post_write_stat_cache(
                        &mut next_stat_cache,
                        &rel_path,
                        &abs_target,
                        remote_bytes.len() as u64,
                        &r.sha256,
                    );
                    downloaded_count += 1;
                    modified_local_paths.push(rel_path.clone());
                    modified_local_shas.insert(rel_path.clone(), r.sha256.clone());
                    next_base.insert(rel_path, r.clone());
                }
            }
            continue;
        }

        // Branch 3: Fast-forward local push (Remote == Base, no concurrent siblings, Local changed)
        if !remote_has_concurrency && remote_eq_base && remote_dominates_base {
            let abs_target = safe_rel_to_abs(canon_vault, &rel_path)?;
            let mut ancs: Vec<&ManifestEntry> = Vec::new();
            if let Some(b) = base {
                ancs.push(b);
            }
            if let Some(r) = remote {
                ancs.push(r);
            }
            let rev_ms = next_rev_ms_from_ancestors(now_ms, &ancs);
            let clock = advance_clock(&state.device_id, &ancs);

            match inspect_local_regular_file(&abs_target)? {
                None => {
                    needs_manifest_publish = true;
                    next_stat_cache.remove(&rel_path);
                    next_base.insert(
                        rel_path,
                        ManifestEntry {
                            sha256: String::new(),
                            size: 0,
                            modified_ms: now_ms,
                            deleted: true,
                            rev_ms,
                            writer_device_id: state.device_id.clone(),
                            clock,
                        },
                    );
                    deleted_remote_count += 1;
                }
                Some((cur_sha, cur_bytes, cur_mtime, cur_meta)) => {
                    needs_manifest_publish = true;
                    let cur_len = cur_bytes.len() as u64;
                    record_stat_cache_from_meta(
                        &mut next_stat_cache,
                        &rel_path,
                        &cur_meta,
                        cur_len,
                        &cur_sha,
                    );
                    enqueue_blob_upload(
                        &mut queued_uploads,
                        &known_remote_blobs,
                        &rel_path,
                        &cur_sha,
                        Arc::new(cur_bytes),
                    );
                    next_base.insert(
                        rel_path,
                        ManifestEntry {
                            sha256: cur_sha,
                            size: cur_len,
                            modified_ms: cur_mtime,
                            deleted: false,
                            rev_ms,
                            writer_device_id: state.device_id.clone(),
                            clock,
                        },
                    );
                    uploaded_count += 1;
                }
            }
            continue;
        }

        // Branch 4: Multi-version causal concurrency
        // Covers:
        //   - Local != Base && Remote != Base
        //   - Concurrent device manifests pushed from a shared baseline (Finding 1)
        //   - Remote winner not causally dominating Base
        needs_manifest_publish = true;
        let abs_target = safe_rel_to_abs(canon_vault, &rel_path)?;

        // 4.1 Collect pre-fetched & verified remote frontier candidates on demand from spool BEFORE final local inspection.
        let mut downloaded_remotes: Vec<(ManifestEntry, Arc<Vec<u8>>)> = Vec::new();
        if let Some(group) = remote_group {
            if !group.winner.deleted {
                let bytes = Arc::new(read_spooled_remote_blob(
                    blob_spool.as_ref(),
                    &spooled_blobs,
                    &group.winner.sha256,
                    &rel_path,
                )?);
                downloaded_remotes.push((group.winner.clone(), bytes));
            }
            for sib in &group.concurrent_live {
                if !sib.deleted {
                    let bytes = if let Some((_, existing)) = downloaded_remotes
                        .iter()
                        .find(|(entry, _)| entry.sha256 == sib.sha256)
                    {
                        Arc::clone(existing)
                    } else {
                        Arc::new(read_spooled_remote_blob(
                            blob_spool.as_ref(),
                            &spooled_blobs,
                            &sib.sha256,
                            &rel_path,
                        )?)
                    };
                    downloaded_remotes.push((sib.clone(), bytes));
                }
            }
        }

        // 4.2 Synchronously inspect current local file immediately before atomic disk writes (zero `.await` window).
        let fresh_local = inspect_local_regular_file(&abs_target)?
            .map(|(sha, bytes, mtime, meta)| (sha, Arc::new(bytes), mtime, meta));
        let local_modified_since_base = match (&fresh_local, base) {
            (Some((l_sha, _, _, _)), Some(b)) => b.deleted || *l_sha != b.sha256,
            (Some(_), None) => true,
            (None, _) => false,
        };

        let mut candidates: Vec<LiveCandidate> = Vec::new();
        for (r_entry, r_bytes) in downloaded_remotes {
            // If this device locally modified `base -> fresh_local`, any remote entry already
            // causally dominated by `base` (e.g. our own prior manifest) is superseded by `fresh_local`.
            if local_modified_since_base {
                if let Some(b) = base {
                    if clock_dominates(&effective_clock(b), &effective_clock(&r_entry)) {
                        continue;
                    }
                }
            }
            if !candidates.iter().any(|c| c.sha256 == r_entry.sha256) {
                candidates.push(LiveCandidate {
                    sha256: r_entry.sha256,
                    bytes: r_bytes,
                    modified_ms: r_entry.modified_ms,
                    rev_ms: r_entry.rev_ms,
                    writer_device_id: r_entry.writer_device_id,
                    needs_upload: false,
                });
            }
        }

        if let Some((ref l_sha, ref l_bytes, l_mtime, _)) = fresh_local {
            if !candidates.iter().any(|c| c.sha256 == *l_sha) {
                let local_effective_rev = if local_modified_since_base {
                    l_mtime.max(
                        base.map(|b| b.rev_ms.saturating_add(1))
                            .unwrap_or(l_mtime),
                    )
                } else {
                    base.map(|b| b.rev_ms).unwrap_or(l_mtime)
                };
                candidates.push(LiveCandidate {
                    sha256: l_sha.clone(),
                    bytes: Arc::clone(l_bytes),
                    modified_ms: l_mtime,
                    rev_ms: local_effective_rev,
                    writer_device_id: state.device_id.clone(),
                    needs_upload: true,
                });
            }
        }

        let mut all_ancestors: Vec<&ManifestEntry> = Vec::new();
        if let Some(b) = base {
            all_ancestors.push(b);
        }
        if let Some(group) = remote_group {
            for f in &group.frontier_all {
                all_ancestors.push(f);
            }
        }
        let winning_rev = next_rev_ms_from_ancestors(now_ms, &all_ancestors);
        let merged_clock = advance_clock(&state.device_id, &all_ancestors);

        if candidates.is_empty() {
            // All concurrent branches deleted the file.
            next_stat_cache.remove(&rel_path);
            next_base.insert(
                rel_path,
                ManifestEntry {
                    sha256: String::new(),
                    size: 0,
                    modified_ms: now_ms,
                    deleted: true,
                    rev_ms: winning_rev,
                    writer_device_id: state.device_id.clone(),
                    clock: merged_clock,
                },
            );
            continue;
        }

        candidates.sort_by(|a, b| {
            (b.rev_ms, b.writer_device_id.as_str(), b.sha256.as_str())
                .cmp(&(a.rev_ms, a.writer_device_id.as_str(), a.sha256.as_str()))
        });

        let primary = &candidates[0];
        let local_differs_from_primary = match &fresh_local {
            Some((l_sha, _, _, _)) => *l_sha != primary.sha256,
            None => true,
        };

        // Save pre-overwrite recovery snapshot BEFORE mutating `<rel_path>` on disk.
        if let Some((ref l_sha, ref l_bytes, _, _)) = fresh_local {
            if *l_sha != primary.sha256 {
                snapshot_session.backup_file(&rel_path, l_bytes.as_slice(), suppression)?;
            }
        }

        let mut materialized_conflicts: Vec<(String, &LiveCandidate)> = Vec::new();
        for loser in &candidates[1..] {
            let conflict_rel = make_conflict_rel_path(
                &rel_path,
                now_ms,
                &loser.writer_device_id,
                &occupied_paths,
            );
            occupied_paths.insert(conflict_rel.clone());
            let conflict_abs = safe_rel_to_abs(canon_vault, &conflict_rel)?;
            atomic_write_bytes(&conflict_abs, loser.bytes.as_slice(), suppression)?;
            record_post_write_stat_cache(
                &mut next_stat_cache,
                &conflict_rel,
                &conflict_abs,
                loser.bytes.len() as u64,
                &loser.sha256,
            );
            materialized_conflicts.push((conflict_rel, loser));
        }

        if local_differs_from_primary {
            atomic_write_bytes(&abs_target, primary.bytes.as_slice(), suppression)?;
            record_post_write_stat_cache(
                &mut next_stat_cache,
                &rel_path,
                &abs_target,
                primary.bytes.len() as u64,
                &primary.sha256,
            );
            modified_local_paths.push(rel_path.clone());
            modified_local_shas.insert(rel_path.clone(), primary.sha256.clone());
        } else if primary.needs_upload {
            if let Some((_, _, _, ref l_meta)) = fresh_local {
                record_stat_cache_from_meta(
                    &mut next_stat_cache,
                    &rel_path,
                    l_meta,
                    primary.bytes.len() as u64,
                    &primary.sha256,
                );
            }
        }

        // 4.3 Queue locally authored blobs for parallel upload BEFORE publishing updated device manifest.
        if primary.needs_upload {
            enqueue_blob_upload(
                &mut queued_uploads,
                &known_remote_blobs,
                &rel_path,
                &primary.sha256,
                Arc::clone(&primary.bytes),
            );
            uploaded_count += 1;
        } else if local_differs_from_primary {
            downloaded_count += 1;
        }

        next_base.insert(
            rel_path.clone(),
            ManifestEntry {
                sha256: primary.sha256.clone(),
                size: primary.bytes.len() as u64,
                modified_ms: primary.modified_ms,
                deleted: false,
                rev_ms: winning_rev,
                writer_device_id: state.device_id.clone(),
                clock: merged_clock,
            },
        );

        for (conflict_rel, loser) in materialized_conflicts {
            if loser.needs_upload {
                enqueue_blob_upload(
                    &mut queued_uploads,
                    &known_remote_blobs,
                    &conflict_rel,
                    &loser.sha256,
                    Arc::clone(&loser.bytes),
                );
                uploaded_count += 1;
            } else {
                downloaded_count += 1;
            }
            next_base.insert(
                conflict_rel.clone(),
                ManifestEntry {
                    sha256: loser.sha256.clone(),
                    size: loser.bytes.len() as u64,
                    modified_ms: loser.modified_ms,
                    deleted: false,
                    rev_ms: winning_rev,
                    writer_device_id: state.device_id.clone(),
                    clock: advance_clock(&state.device_id, &[]),
                },
            );
            conflict_count += 1;
            conflict_paths.push(conflict_rel.clone());
            modified_local_paths.push(conflict_rel.clone());
            modified_local_shas.insert(conflict_rel, loser.sha256.clone());
        }
    }

    drop(blob_spool);

    // 3c. Bounded parallel batch upload of all queued outgoing blobs BEFORE publishing `devices/<device_id>.json`.
    if !queued_uploads.is_empty() {
        if let Some(exp_epoch) = sync_lock_epoch {
            ensure_vmk_epoch_unchanged(store_dir, &vault_key, exp_epoch)?;
        }
        let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_TRANSFERS));
        let mut handles = Vec::with_capacity(queued_uploads.len());

        for (sha256, item) in queued_uploads {
            let sem_clone = Arc::clone(&sem);
            let client_clone = client.clone();
            let prefix_clone = prefix.clone();
            let ctx_clone = e2ee_ctx.clone();
            let store_for_epoch = store_dir.to_path_buf();
            let vk_for_epoch = vault_key.clone();
            handles.push(tokio::spawn(async move {
                let _permit = sem_clone.acquire_owned().await.map_err(|_| {
                    CommandError::new(
                        "TASK_ERROR",
                        "S3 upload semaphore closed unexpectedly",
                    )
                })?;
                if let Some(exp_epoch) = sync_lock_epoch {
                    ensure_vmk_epoch_unchanged(&store_for_epoch, &vk_for_epoch, exp_epoch)?;
                }
                let body = match Arc::try_unwrap(item.bytes) {
                    Ok(vec) => vec,
                    Err(arc) => (*arc).clone(),
                };
                if let Some((e2ee_vid, keys)) = ctx_clone {
                    upload_e2ee_blob_bytes(&client_clone, &prefix_clone, &e2ee_vid, &sha256, body, keys)
                        .await?;
                } else {
                    upload_blob_bytes(&client_clone, &prefix_clone, &item.rel_path, &sha256, body)
                        .await?;
                }
                Ok::<String, CommandError>(sha256)
            }));
        }

        let mut iter = handles.into_iter();
        while let Some(handle) = iter.next() {
            match handle.await {
                Ok(Ok(sha256)) => {
                    known_remote_blobs.insert(sha256);
                }
                Ok(Err(err)) => {
                    for remaining in iter {
                        remaining.abort();
                    }
                    return Err(err);
                }
                Err(join_err) => {
                    for remaining in iter {
                        remaining.abort();
                    }
                    return Err(CommandError::new(
                        "TASK_ERROR",
                        format!("Blob upload task failed: {join_err}"),
                    ));
                }
            }
        }
    }

    // 4. Verify or initialize `beread-vault.json` and publish `devices/<device_id>.json` when needed.
    if !is_e2ee {
        if state.bound_remote_vault_id.is_none() {
            let existing_meta = match prefetched_v1_meta {
                Some(meta_opt) => meta_opt,
                None => {
                    if let Some((meta_bytes, _)) = client.get_object(&meta_key).await? {
                        serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes).ok()
                    } else {
                        None
                    }
                }
            };
            if let Some(remote_meta) = existing_meta {
                if let Some(remote_vid) = remote_meta.vault_id {
                    state.bound_remote_vault_id = Some(remote_vid);
                }
            } else if needs_manifest_publish {
                let vault_name = canon_vault
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("BeRead Vault")
                    .to_string();
                let meta = RemoteVaultMeta {
                    schema_version: SYNC_SCHEMA_VERSION,
                    vault_id: Some(state.vault_id.clone()),
                    vault_name,
                    created_at_ms: now_ms,
                    updated_at_ms: now_ms,
                    last_writer_device_id: state.device_id.clone(),
                    encryption: None,
                    cipher_suite: None,
                    encrypted_vault_name_b64: None,
                    header_mac_b64: None,
                };
                let meta_bytes = serde_json::to_vec(&meta).map_err(|e| {
                    CommandError::new(
                        "SERIALIZE_ERROR",
                        format!("Failed to serialize vault metadata: {e}"),
                    )
                })?;
                client
                    .put_object(&meta_key, meta_bytes, "application/json; charset=utf-8")
                    .await?;
                state.bound_remote_vault_id = Some(state.vault_id.clone());
            }
        } else if needs_manifest_publish
            && !state.manifest_published
            && client.head_object(&meta_key).await?.is_none()
        {
            let vault_name = canon_vault
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("BeRead Vault")
                .to_string();
            let reuse_vid = state
                .bound_remote_vault_id
                .clone()
                .unwrap_or_else(|| state.vault_id.clone());
            let meta = RemoteVaultMeta {
                schema_version: SYNC_SCHEMA_VERSION,
                vault_id: Some(reuse_vid),
                vault_name,
                created_at_ms: now_ms,
                updated_at_ms: now_ms,
                last_writer_device_id: state.device_id.clone(),
                encryption: None,
                cipher_suite: None,
                encrypted_vault_name_b64: None,
                header_mac_b64: None,
            };
            let meta_bytes = serde_json::to_vec(&meta).map_err(|e| {
                CommandError::new(
                    "SERIALIZE_ERROR",
                    format!("Failed to serialize vault metadata: {e}"),
                )
            })?;
            client
                .put_object(&meta_key, meta_bytes, "application/json; charset=utf-8")
                .await?;
        }
    }

    if needs_manifest_publish {
        if let Some(exp_epoch) = sync_lock_epoch {
            ensure_vmk_epoch_unchanged(store_dir, &vault_key, exp_epoch)?;
        }
        if let Some((ref e2ee_vid, ref keys)) = e2ee_ctx {
            let prev_own_ms = next_observed_manifest_ms
                .get(&state.device_id)
                .copied()
                .unwrap_or(0);
            let publish_ms = if now_ms <= prev_own_ms {
                prev_own_ms.saturating_add(1)
            } else {
                now_ms
            };
            let manifest = RemoteDeviceManifest {
                schema_version: SYNC_SCHEMA_VERSION_V2,
                device_id: state.device_id.clone(),
                device_name: state.device_name.clone(),
                platform: current_platform_name().to_string(),
                updated_at_ms: publish_ms,
                entries: next_base.clone(),
            };
            let plaintext_bytes = serde_json::to_vec(&manifest).map_err(|e| {
                CommandError::new(
                    "SERIALIZE_ERROR",
                    format!("Failed to serialize encrypted device manifest: {e}"),
                )
            })?;
            let envelope =
                encrypt_manifest_json(keys, e2ee_vid, &state.device_id, &plaintext_bytes).map_err(
                    |e| {
                        CommandError::new(
                            "E2EE_CRYPTO_ERROR",
                            format!("Failed to encrypt device manifest: {e}"),
                        )
                    },
                )?;
            let envelope_bytes = serde_json::to_vec(&envelope).map_err(|e| {
                CommandError::new(
                    "SERIALIZE_ERROR",
                    format!("Failed to serialize encrypted manifest envelope: {e}"),
                )
            })?;
            let put_etag = client
                .put_object(
                    &own_manifest_key,
                    envelope_bytes,
                    "application/json; charset=utf-8",
                )
                .await?;
            next_observed_manifest_ms.insert(state.device_id.clone(), publish_ms);
            if let Some(etag) = put_etag {
                next_remote_etags.insert(
                    own_manifest_key,
                    CachedRemoteDevice { etag, manifest },
                );
            }
            state.manifest_published = true;
        } else {
            let manifest = RemoteDeviceManifest {
                schema_version: SYNC_SCHEMA_VERSION,
                device_id: state.device_id.clone(),
                device_name: state.device_name.clone(),
                platform: current_platform_name().to_string(),
                updated_at_ms: now_ms,
                entries: next_base.clone(),
            };
            let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| {
                CommandError::new(
                    "SERIALIZE_ERROR",
                    format!("Failed to serialize device manifest: {e}"),
                )
            })?;
            let put_etag = client
                .put_object(
                    &own_manifest_key,
                    manifest_bytes,
                    "application/json; charset=utf-8",
                )
                .await?;

            if let Some(etag) = put_etag {
                next_remote_etags.insert(
                    own_manifest_key,
                    CachedRemoteDevice { etag, manifest },
                );
            }
            state.manifest_published = true;
        }
    }

    state.base_entries = next_base;
    state.remote_device_etags = next_remote_etags;
    state.observed_remote_manifest_ms = next_observed_manifest_ms;
    state.stat_cache = next_stat_cache;
    state.last_synced_at_ms = Some(now_ms);
    if is_e2ee {
        state.schema_version = SYNC_SCHEMA_VERSION_V2;
        state.encryption_mode = Some(S3EncryptionMode::E2ee);
    } else if state.encryption_mode.is_none() {
        state.encryption_mode = Some(S3EncryptionMode::Standard);
    }
    if let Some(exp_epoch) = sync_lock_epoch {
        ensure_vmk_epoch_unchanged(store_dir, &vault_key, exp_epoch)?;
    }
    save_local_sync_state(store_dir, canon_vault, &state)?;

    if let Some((ref e2ee_vid, _)) = e2ee_ctx {
        if (cred.prefix.ends_with("-e2ee/") && !state.legacy_beacon_checked)
            || state.pending_legacy_beacon_publish
        {
            maybe_backfill_legacy_migration_beacon(
                store_dir,
                canon_vault,
                &vault_key,
                &cred,
                &mut state,
                &client,
                e2ee_vid,
            )
            .await;
        }
    }

    if snapshot_session.saved_count > 0 {
        if let Err(err) = snapshot_session.prune_old_sessions() {
            log::warn!("S3 recovery snapshot pruning warning: {err}");
        }
        if let Err(err) =
            crate::snapshots::prune_disk_snapshots(canon_vault, protected_snapshot_turns)
        {
            log::warn!("Legacy vault snapshot pruning warning: {err}");
        }
    }

    let summary = build_sync_summary(
        uploaded_count,
        downloaded_count,
        deleted_local_count,
        deleted_remote_count,
        conflict_count,
    );

    Ok(S3SyncResult {
        uploaded_count,
        downloaded_count,
        deleted_local_count,
        deleted_remote_count,
        conflict_count,
        conflict_paths,
        modified_local_paths,
        modified_local_shas,
        deleted_local_paths,
        last_synced_at_ms: now_ms,
        summary,
    })
}

fn build_sync_summary(
    uploaded: usize,
    downloaded: usize,
    deleted_local: usize,
    deleted_remote: usize,
    conflicts: usize,
) -> String {
    if uploaded == 0
        && downloaded == 0
        && deleted_local == 0
        && deleted_remote == 0
        && conflicts == 0
    {
        return "Already up to date".to_string();
    }
    let mut parts = Vec::new();
    if uploaded > 0 {
        parts.push(format!("{uploaded} uploaded"));
    }
    if downloaded > 0 {
        parts.push(format!("{downloaded} downloaded"));
    }
    if deleted_local > 0 {
        parts.push(format!("{deleted_local} removed locally"));
    }
    if deleted_remote > 0 {
        parts.push(format!("{deleted_remote} removed remotely"));
    }
    if conflicts > 0 {
        parts.push(format!("{conflicts} conflict copy preserved"));
    }
    parts.join(", ")
}

// ============================================================================
// Vault Path Resolution & Config View Helpers
// ============================================================================

fn resolve_target_vault_root(
    vault_path: Option<&str>,
    active_root: Option<PathBuf>,
) -> Result<PathBuf, CommandError> {
    if let Some(raw) = vault_path.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(raw);
        let canon = std_fs::canonicalize(&path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                CommandError::new("NOT_FOUND", format!("Vault directory not found: {raw}"))
            } else {
                CommandError::io("Failed to resolve vault path", e)
            }
        })?;
        if !canon.is_dir() {
            return Err(CommandError::new(
                "NOT_A_DIRECTORY",
                format!("Vault path is not a directory: {raw}"),
            ));
        }
        return Ok(canon);
    }

    active_root.ok_or_else(|| CommandError::new("NO_VAULT", "No vault directory is currently open"))
}

fn resolve_optional_vault_root(
    vault_path: Option<&str>,
    active_root: Option<PathBuf>,
) -> Option<PathBuf> {
    resolve_target_vault_root(vault_path, active_root).ok()
}

fn build_vault_config_view(
    store_dir: &Path,
    canon_vault: &Path,
) -> Result<S3VaultConfigView, CommandError> {
    reconcile_pending_e2ee_follow(store_dir, canon_vault)?;
    let vault_key = canon_vault.to_string_lossy().into_owned();
    let store = load_credentials_store(store_dir)?;
    let state = load_local_sync_state(store_dir, canon_vault)?;
    let tracked_file_count = state.base_entries.values().filter(|e| !e.deleted).count();
    let effective_vault_id = state
        .bound_remote_vault_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.vault_id.clone());

    if let Some(cred) = store.vaults.get(&vault_key) {
        let e2ee_unlocked = cred.encryption_mode == S3EncryptionMode::E2ee
            && has_local_vmk(store_dir, &vault_key);
        Ok(S3VaultConfigView {
            configured: true,
            provider: cred.provider,
            endpoint: cred.endpoint.clone(),
            region: cred.region.clone(),
            bucket: cred.bucket.clone(),
            prefix: cred.prefix.clone(),
            addressing_style: cred.addressing_style,
            access_key_id: cred.access_key_id.clone(),
            access_key_id_preview: mask_access_key_id(&cred.access_key_id),
            has_secret_key: !cred.secret_access_key.trim().is_empty(),
            auto_sync_enabled: cred.auto_sync_enabled,
            device_id: state.device_id,
            device_name: state.device_name,
            last_synced_at_ms: state.last_synced_at_ms,
            tracked_file_count,
            encryption_mode: cred.encryption_mode,
            e2ee_unlocked,
            remember_device_key: cred.remember_device_key,
            vault_id: effective_vault_id,
            generated_recovery_key: None,
            legacy_plaintext_prefix: cred.legacy_plaintext_prefix.clone(),
        })
    } else {
        Ok(S3VaultConfigView {
            configured: false,
            provider: S3ProviderPreset::CloudflareR2,
            endpoint: String::new(),
            region: "auto".to_string(),
            bucket: String::new(),
            prefix: default_prefix_for_vault(canon_vault, &state.vault_id),
            addressing_style: S3AddressingStyle::Auto,
            access_key_id: String::new(),
            access_key_id_preview: String::new(),
            has_secret_key: false,
            auto_sync_enabled: false,
            device_id: state.device_id,
            device_name: state.device_name,
            last_synced_at_ms: None,
            tracked_file_count: 0,
            encryption_mode: S3EncryptionMode::Standard,
            e2ee_unlocked: false,
            remember_device_key: true,
            vault_id: effective_vault_id,
            generated_recovery_key: None,
            legacy_plaintext_prefix: None,
        })
    }
}

fn delete_vault_config_with_store(
    store_dir: &Path,
    canon_vault: &Path,
) -> Result<(), CommandError> {
    let vault_key = canon_vault.to_string_lossy().into_owned();
    clear_local_vmk(store_dir, &vault_key)?;
    delete_vault_credential(store_dir, &vault_key)?;
    delete_local_sync_state(store_dir, canon_vault)?;
    Ok(())
}

fn save_vault_config_with_store(
    store_dir: &Path,
    canon_vault: &Path,
    input: S3VaultConfigInput,
) -> Result<S3VaultConfigView, CommandError> {
    let bucket = validate_bucket_name(&input.bucket)?;
    let access_key_id = input.access_key_id.trim().to_string();
    if access_key_id.is_empty() {
        return Err(CommandError::new(
            "INVALID_CREDENTIALS",
            "Access Key ID is required",
        ));
    }

    let normalized = normalize_endpoint(&input.endpoint, input.provider, &bucket)?;
    let secret_access_key = resolve_secret_with_ssrf_guard(
        store_dir,
        Some(canon_vault),
        &normalized,
        &access_key_id,
        input.secret_access_key.as_deref(),
        input.use_existing_secret,
    )?;

    let local_state = load_local_sync_state(store_dir, canon_vault)?;
    let effective_provider = if input.provider == S3ProviderPreset::Custom {
        normalized.inferred_provider.unwrap_or(input.provider)
    } else {
        input.provider
    };
    let region = resolve_region(input.region.as_deref(), &normalized, effective_provider);
    let prefix = normalize_prefix(
        input.prefix.as_deref(),
        Some(canon_vault),
        Some(&local_state.vault_id),
    )?;
    let addressing_style = input.addressing_style.unwrap_or_default();
    let auto_sync_enabled = input.auto_sync_enabled.unwrap_or(false);

    let vault_key = canon_vault.to_string_lossy().into_owned();
    let existing_cred = load_credentials_store(store_dir)?
        .vaults
        .get(&vault_key)
        .cloned();
    let same_target = existing_cred.as_ref().is_some_and(|old| {
        old.endpoint == normalized.endpoint_str && old.bucket == bucket && old.prefix == prefix
    });
    let encryption_mode = input.encryption_mode.unwrap_or_else(|| {
        if same_target {
            existing_cred
                .as_ref()
                .map(|c| c.encryption_mode)
                .unwrap_or(S3EncryptionMode::Standard)
        } else {
            S3EncryptionMode::Standard
        }
    });
    let remember_device_key = input.remember_device_key.unwrap_or_else(|| {
        if same_target {
            existing_cred
                .as_ref()
                .map(|c| c.remember_device_key)
                .unwrap_or(true)
        } else {
            true
        }
    });

    let legacy_plaintext_prefix = if same_target && encryption_mode == S3EncryptionMode::E2ee {
        existing_cred
            .as_ref()
            .and_then(|c| c.legacy_plaintext_prefix.clone())
    } else {
        None
    };

    let next_cred = StoredVaultCredential {
        provider: effective_provider,
        endpoint: normalized.endpoint_str.clone(),
        region,
        bucket: bucket.clone(),
        prefix: prefix.clone(),
        addressing_style,
        access_key_id,
        secret_access_key,
        auto_sync_enabled,
        encryption_mode,
        remember_device_key,
        legacy_plaintext_prefix,
        updated_at_ms: current_unix_ms(),
    };

    let prev = save_vault_credential(store_dir, &vault_key, next_cred)?;

    // If the remote target (endpoint, bucket, or prefix) changed, reset cached sync state
    // and clear any cached VMK from the previous target so the next sync reconciles cleanly.
    if let Some(old) = prev {
        if old.endpoint != normalized.endpoint_str || old.bucket != bucket || old.prefix != prefix {
            clear_local_vmk(store_dir, &vault_key)?;
            let mut state = load_local_sync_state(store_dir, canon_vault)?;
            state.manifest_published = false;
            state.bound_remote_vault_id = None;
            state.encryption_mode = None;
            state.base_entries.clear();
            state.remote_device_etags.clear();
            state.observed_remote_manifest_ms.clear();
            state.last_synced_at_ms = None;
            state.legacy_beacon_checked = false;
            state.pending_legacy_beacon_publish = false;
            state.pending_beacon_from_vault_id = None;
            state.pending_follow_to_prefix = None;
            save_local_sync_state(store_dir, canon_vault, &state)?;
        }
    }

    if !remember_device_key {
        let _guard = store_io_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        remove_persisted_vmk_unlocked(store_dir, &vault_key)?;
    }

    build_vault_config_view(store_dir, canon_vault)
}

async fn verify_and_save_vault_config_with_store(
    store_dir: &Path,
    canon_vault: &Path,
    mut cfg: S3VaultConfigInput,
    verify: bool,
) -> Result<S3VaultConfigView, CommandError> {
    let vault_key = canon_vault.to_string_lossy().into_owned();
    let save_start_epoch = current_vmk_lock_epoch(store_dir, &vault_key);
    let prev_store = load_credentials_store(store_dir)?;
    let prev_cred = prev_store.vaults.get(&vault_key).cloned();

    let requested_mode = cfg.encryption_mode.unwrap_or_else(|| {
        prev_cred
            .as_ref()
            .map(|c| c.encryption_mode)
            .unwrap_or(S3EncryptionMode::Standard)
    });

    let mut confirmed_remote_vault_id: Option<String> = None;
    let mut e2ee_vmk_to_store: Option<(VaultMasterKey, bool)> = None;
    let mut generated_recovery_key: Option<String> = None;
    let mut target_encryption_mode: Option<S3EncryptionMode> = None;

    if verify || requested_mode == S3EncryptionMode::E2ee {
        let probe =
            test_connection_with_store(store_dir, Some(canon_vault), cfg.clone()).await?;

        // Check hard transport/bucket failures before mode checks (note: an E2EE vault probed
        // with a wrong passphrase has remote_encryption == E2eeV2 and ok == false, which must
        // map to E2EE_AUTH_FAILED / E2EE_MODE_MISMATCH below instead of S3_CONNECTION_FAILED).
        if !probe.ok && probe.remote_encryption == S3RemoteEncryptionState::None {
            return Err(CommandError::new("S3_CONNECTION_FAILED", probe.message));
        }

        if requested_mode == S3EncryptionMode::Standard
            && probe.remote_encryption == S3RemoteEncryptionState::E2eeV2
        {
            return Err(CommandError::new(
                "E2EE_MODE_MISMATCH",
                "远端前缀已启用端到端加密（v2），无法以标准明文模式连接。请切换为端到端加密模式并输入加密密码。",
            ));
        }

        if requested_mode == S3EncryptionMode::E2ee
            && probe.remote_encryption == S3RemoteEncryptionState::StandardV1
        {
            return Err(CommandError::new(
                "E2EE_PREFIX_HAS_PLAINTEXT_V1",
                "远端前缀已存在明文（v1）同步数据，禁止在同一前缀下混写密文与明文。请使用新的空白路径前缀或执行加密迁移。",
            ));
        }

        let already_same_target = prev_cred.as_ref().is_some_and(|old| {
            old.endpoint == probe.resolved_endpoint
                && old.bucket == probe.bucket
                && old.prefix == probe.prefix
        });
        let local_state = load_local_sync_state(store_dir, canon_vault)?;

        if requested_mode == S3EncryptionMode::Standard {
            if !probe.ok {
                return Err(CommandError::new("S3_CONNECTION_FAILED", probe.message));
            }
            let remote_occupied_by_other = probe
                .existing_vault_id
                .as_deref()
                .is_some_and(|rvid| rvid != local_state.vault_id)
                || (probe.existing_vault_id.is_none()
                    && (probe.existing_vault_name.is_some() || probe.remote_file_count > 0));

            if !already_same_target
                && remote_occupied_by_other
                && cfg.allow_existing_remote_vault != Some(true)
            {
                let name_hint = probe
                    .existing_vault_name
                    .as_deref()
                    .map(|n| format!("「{n}」"))
                    .unwrap_or_default();
                return Err(CommandError::new(
                    "EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED",
                    format!(
                        "远端前缀 \"{}\" 已存在知识库{}（含 {} 个已同步文件）。确认连接后将与当前本地目录合并同步，或请在高级选项中修改路径前缀以使用独立空间。",
                        probe.prefix, name_hint, probe.remote_file_count
                    ),
                ));
            }

            confirmed_remote_vault_id = probe.existing_vault_id.clone();
            target_encryption_mode = Some(S3EncryptionMode::Standard);
        } else {
            // E2EE v2 configuration flow (joining existing E2EE vault or initializing brand new one)
            let bucket = validate_bucket_name(&cfg.bucket)?;
            let access_key_id = cfg.access_key_id.trim().to_string();
            let normalized = normalize_endpoint(&cfg.endpoint, cfg.provider, &bucket)?;
            let secret_access_key = resolve_secret_with_ssrf_guard(
                store_dir,
                Some(canon_vault),
                &normalized,
                &access_key_id,
                cfg.secret_access_key.as_deref(),
                cfg.use_existing_secret,
            )?;
            let effective_provider = if cfg.provider == S3ProviderPreset::Custom {
                normalized.inferred_provider.unwrap_or(cfg.provider)
            } else {
                cfg.provider
            };
            let client = S3Client::new(
                &normalized,
                effective_provider,
                bucket,
                probe.resolved_region.clone(),
                probe.resolved_addressing_style,
                access_key_id,
                secret_access_key,
            )?;

            let remember = cfg.remember_device_key.unwrap_or_else(|| {
                if already_same_target {
                    prev_cred
                        .as_ref()
                        .map(|c| c.remember_device_key)
                        .unwrap_or(true)
                } else {
                    true
                }
            });
            cfg.encryption_mode = Some(S3EncryptionMode::E2ee);
            cfg.remember_device_key = Some(remember);
            cfg.prefix = Some(probe.prefix.clone());

            match probe.remote_encryption {
                S3RemoteEncryptionState::E2eeV2 => {
                    let Some((meta_bytes, _)) =
                        client.get_object(&vault_meta_key(&probe.prefix)).await?
                    else {
                        return Err(CommandError::new(
                            "E2EE_TAMPER_DETECTED",
                            "Remote encrypted beread-vault.json not found",
                        ));
                    };
                    let remote_meta =
                        serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes).map_err(|e| {
                            CommandError::new(
                                "E2EE_TAMPER_DETECTED",
                                format!("Corrupted remote encrypted vault metadata: {e}"),
                            )
                        })?;
                    let remote_vid = remote_meta
                        .vault_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            CommandError::new(
                                "E2EE_TAMPER_DETECTED",
                                "Remote encrypted vault metadata is missing vaultId",
                            )
                        })?
                        .to_string();

                    let supplied_pp = cfg.e2ee_passphrase.as_deref().filter(|s| !s.is_empty());
                    let supplied_rk = cfg
                        .e2ee_recovery_key
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());

                    let vmk = if supplied_pp.is_some() || supplied_rk.is_some() {
                        try_unwrap_remote_vmk(
                            &client,
                            &probe.prefix,
                            &remote_vid,
                            supplied_pp,
                            supplied_rk,
                        )
                        .await?
                        .ok_or_else(|| {
                            CommandError::new(
                                "E2EE_PASSPHRASE_REQUIRED",
                                "请输入加密密码或恢复密钥以解锁远端知识库",
                            )
                        })?
                    } else if already_same_target {
                        load_local_vmk(store_dir, &vault_key)?.ok_or_else(|| {
                            CommandError::new(
                                "E2EE_PASSPHRASE_REQUIRED",
                                "当前设备未解锁此加密知识库，请输入加密密码或恢复密钥",
                            )
                        })?
                    } else {
                        return Err(CommandError::new(
                            "E2EE_PASSPHRASE_REQUIRED",
                            "远端已存在端到端加密知识库，请输入加密密码或恢复密钥进行连接",
                        ));
                    };

                    let keys = derive_vault_keys(&vmk, &remote_vid).map_err(|e| {
                        CommandError::new(
                            "E2EE_CRYPTO_ERROR",
                            format!("Failed to derive vault subkeys: {e}"),
                        )
                    })?;
                    verify_remote_e2ee_vault_meta(&remote_meta, Some(&remote_vid), &keys)?;

                    if !already_same_target && cfg.allow_existing_remote_vault != Some(true) {
                        let decrypted_name = remote_meta
                            .encrypted_vault_name_b64
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .and_then(|enc| decrypt_vault_name(&keys, &remote_vid, enc).ok())
                            .or_else(|| probe.existing_vault_name.clone());
                        let name_hint = decrypted_name
                            .as_deref()
                            .map(|n| format!("「{n}」"))
                            .unwrap_or_default();
                        return Err(CommandError::new(
                            "EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED",
                            format!(
                                "远端前缀 \"{}\" 已存在端到端加密知识库{}（含 {} 个已同步文件）。确认连接后将与当前本地目录合并同步，或请在高级选项中修改路径前缀以使用独立空间。",
                                probe.prefix, name_hint, probe.remote_file_count
                            ),
                        ));
                    }

                    confirmed_remote_vault_id = Some(remote_vid);
                    target_encryption_mode = Some(S3EncryptionMode::E2ee);
                    e2ee_vmk_to_store = Some((vmk, remember));
                    generated_recovery_key = None;
                }
                S3RemoteEncryptionState::None => {
                    let passphrase =
                        validate_new_e2ee_passphrase(cfg.e2ee_passphrase.as_deref())?;
                    let local_vid = local_state.vault_id.clone();
                    let vault_name = canon_vault
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("BeRead Vault")
                        .to_string();

                    let (vmk, rk) = initialize_remote_e2ee_vault(
                        &client,
                        &probe.prefix,
                        &local_vid,
                        &vault_name,
                        &local_state.device_id,
                        passphrase,
                    )
                    .await?;

                    confirmed_remote_vault_id = Some(local_vid);
                    target_encryption_mode = Some(S3EncryptionMode::E2ee);
                    e2ee_vmk_to_store = Some((vmk, remember));
                    generated_recovery_key = Some(rk);
                }
                S3RemoteEncryptionState::StandardV1 => {
                    return Err(CommandError::new(
                        "E2EE_PREFIX_HAS_PLAINTEXT_V1",
                        "远端前缀已存在明文（v1）同步数据，禁止在同一前缀下混写密文与明文。",
                    ));
                }
            }
        }

        if cfg
            .region
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
            && !probe.resolved_region.trim().is_empty()
        {
            cfg.region = Some(probe.resolved_region);
        }
    }

    let store_owned = store_dir.to_path_buf();
    let vault_owned = canon_vault.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let vault_key_owned = vault_owned.to_string_lossy().into_owned();
        if e2ee_vmk_to_store.is_some() {
            ensure_vmk_epoch_unchanged(&store_owned, &vault_key_owned, save_start_epoch)?;
        }
        let mut view = save_vault_config_with_store(&store_owned, &vault_owned, cfg)?;

        if confirmed_remote_vault_id.is_some() || target_encryption_mode.is_some() {
            let mut state = load_local_sync_state(&store_owned, &vault_owned)?;
            if let Some(remote_vid) = confirmed_remote_vault_id {
                state.bound_remote_vault_id = Some(remote_vid);
            }
            if let Some(mode) = target_encryption_mode {
                state.encryption_mode = Some(mode);
                if mode == S3EncryptionMode::E2ee {
                    state.schema_version = SYNC_SCHEMA_VERSION_V2;
                }
            }
            save_local_sync_state(&store_owned, &vault_owned, &state)?;
            view = build_vault_config_view(&store_owned, &vault_owned)?;
        }

        if let Some((vmk, remember)) = e2ee_vmk_to_store {
            let post_save_epoch = current_vmk_lock_epoch(&store_owned, &vault_key_owned);
            store_local_vmk_checked(
                &store_owned,
                &vault_key_owned,
                &vmk,
                remember,
                Some(post_save_epoch),
            )?;
            view = build_vault_config_view(&store_owned, &vault_owned)?;
        }

        view.generated_recovery_key = generated_recovery_key;
        Ok(view)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Failed to save S3 config: {e}")))?
}

async fn test_connection_with_store(
    store_dir: &Path,
    canon_vault: Option<&Path>,
    input: S3VaultConfigInput,
) -> Result<S3ConnectionProbeResult, CommandError> {
    let bucket = validate_bucket_name(&input.bucket)?;
    let access_key_id = input.access_key_id.trim().to_string();
    if access_key_id.is_empty() {
        return Err(CommandError::new(
            "INVALID_CREDENTIALS",
            "Access Key ID is required",
        ));
    }

    let normalized = normalize_endpoint(&input.endpoint, input.provider, &bucket)?;
    let secret_access_key = resolve_secret_with_ssrf_guard(
        store_dir,
        canon_vault,
        &normalized,
        &access_key_id,
        input.secret_access_key.as_deref(),
        input.use_existing_secret,
    )?;

    let local_vault_id = match canon_vault {
        Some(v) => Some(load_local_sync_state(store_dir, v)?.vault_id),
        None => None,
    };

    let effective_provider = if input.provider == S3ProviderPreset::Custom {
        normalized.inferred_provider.unwrap_or(input.provider)
    } else {
        input.provider
    };
    let region = resolve_region(input.region.as_deref(), &normalized, effective_provider);
    let prefix = normalize_prefix(
        input.prefix.as_deref(),
        canon_vault,
        local_vault_id.as_deref(),
    )?;
    let requested_style = input.addressing_style.unwrap_or_default();

    let client = S3Client::new(
        &normalized,
        effective_provider,
        bucket.clone(),
        region,
        requested_style,
        access_key_id,
        secret_access_key,
    )?;

    let started = Instant::now();
    let devices_prefix = format!("{prefix}devices/");
    let device_objects = match client.list_objects_v2(&devices_prefix).await {
        Ok(objs) => objs,
        Err(err) => {
            return Ok(S3ConnectionProbeResult {
                ok: false,
                resolved_endpoint: normalized.endpoint_str,
                resolved_region: client.current_region(),
                resolved_addressing_style: client.current_addressing_style(),
                bucket,
                prefix,
                latency_ms: started.elapsed().as_millis() as u64,
                existing_vault_id: None,
                existing_vault_name: None,
                remote_file_count: 0,
                message: redact_sensitive_text(&err.message),
                remote_encryption: S3RemoteEncryptionState::None,
                passphrase_verified: None,
            });
        }
    };

    let meta_opt: Option<RemoteVaultMeta> =
        match client.get_object(&vault_meta_key(&prefix)).await {
            Ok(Some((bytes, _))) => match serde_json::from_slice::<RemoteVaultMeta>(&bytes) {
                Ok(parsed) => Some(parsed),
                Err(parse_err) => {
                    return Ok(S3ConnectionProbeResult {
                        ok: false,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix,
                        latency_ms: started.elapsed().as_millis() as u64,
                        existing_vault_id: None,
                        existing_vault_name: None,
                        remote_file_count: 0,
                        message: format!(
                            "远端 beread-vault.json 元数据已损坏或无法解析，已拒绝覆盖初始化 ({})",
                            redact_sensitive_text(&parse_err.to_string())
                        ),
                        remote_encryption: S3RemoteEncryptionState::None,
                        passphrase_verified: None,
                    });
                }
            },
            Ok(None) => None,
            Err(err) => {
                return Ok(S3ConnectionProbeResult {
                    ok: false,
                    resolved_endpoint: normalized.endpoint_str,
                    resolved_region: client.current_region(),
                    resolved_addressing_style: client.current_addressing_style(),
                    bucket,
                    prefix,
                    latency_ms: started.elapsed().as_millis() as u64,
                    existing_vault_id: None,
                    existing_vault_name: None,
                    remote_file_count: 0,
                    message: redact_sensitive_text(&err.message),
                    remote_encryption: S3RemoteEncryptionState::None,
                    passphrase_verified: None,
                });
            }
        };

    // Determine remote encryption state from `beread-vault.json`, `devices/*.json`, and key envelopes.
    let mut remote_encryption = if let Some(ref meta) = meta_opt {
        if meta.schema_version == SYNC_SCHEMA_VERSION_V2
            || meta.encryption == Some(S3EncryptionMode::E2ee)
        {
            S3RemoteEncryptionState::E2eeV2
        } else if meta.schema_version == SYNC_SCHEMA_VERSION {
            S3RemoteEncryptionState::StandardV1
        } else {
            return Ok(S3ConnectionProbeResult {
                ok: false,
                resolved_endpoint: normalized.endpoint_str,
                resolved_region: client.current_region(),
                resolved_addressing_style: client.current_addressing_style(),
                bucket,
                prefix,
                latency_ms: started.elapsed().as_millis() as u64,
                existing_vault_id: meta.vault_id.clone(),
                existing_vault_name: None,
                remote_file_count: 0,
                message: format!(
                    "Remote vault uses unsupported schemaVersion {}",
                    meta.schema_version
                ),
                remote_encryption: S3RemoteEncryptionState::None,
                passphrase_verified: None,
            });
        }
    } else {
        S3RemoteEncryptionState::None
    };

    if remote_encryption == S3RemoteEncryptionState::None {
        if let Some(first_dev) = device_objects.iter().find(|o| o.key.ends_with(".json")) {
            match client.get_object(&first_dev.key).await {
                Ok(Some((bytes, _))) => match serde_json::from_slice::<SchemaVersionProbe>(&bytes) {
                    Ok(probe) if probe.schema_version == Some(SYNC_SCHEMA_VERSION_V2) => {
                        remote_encryption = S3RemoteEncryptionState::E2eeV2;
                    }
                    Ok(probe) if probe.schema_version == Some(SYNC_SCHEMA_VERSION) => {
                        remote_encryption = S3RemoteEncryptionState::StandardV1;
                    }
                    Ok(probe) => {
                        return Ok(S3ConnectionProbeResult {
                            ok: false,
                            resolved_endpoint: normalized.endpoint_str,
                            resolved_region: client.current_region(),
                            resolved_addressing_style: client.current_addressing_style(),
                            bucket,
                            prefix,
                            latency_ms: started.elapsed().as_millis() as u64,
                            existing_vault_id: None,
                            existing_vault_name: None,
                            remote_file_count: 0,
                            message: format!(
                                "Remote device manifest {} uses unrecognized schemaVersion {:?}",
                                first_dev.key, probe.schema_version
                            ),
                            remote_encryption: S3RemoteEncryptionState::None,
                            passphrase_verified: None,
                        });
                    }
                    Err(parse_err) => {
                        return Ok(S3ConnectionProbeResult {
                            ok: false,
                            resolved_endpoint: normalized.endpoint_str,
                            resolved_region: client.current_region(),
                            resolved_addressing_style: client.current_addressing_style(),
                            bucket,
                            prefix,
                            latency_ms: started.elapsed().as_millis() as u64,
                            existing_vault_id: None,
                            existing_vault_name: None,
                            remote_file_count: 0,
                            message: format!(
                                "远端设备清单 {} 已损坏或无法解析，已拒绝覆盖初始化 ({})",
                                first_dev.key,
                                redact_sensitive_text(&parse_err.to_string())
                            ),
                            remote_encryption: S3RemoteEncryptionState::None,
                            passphrase_verified: None,
                        });
                    }
                },
                Ok(None) => {
                    return Ok(S3ConnectionProbeResult {
                        ok: false,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix,
                        latency_ms: started.elapsed().as_millis() as u64,
                        existing_vault_id: None,
                        existing_vault_name: None,
                        remote_file_count: 0,
                        message: format!(
                            "Remote device manifest {} disappeared during connection probe; please retry.",
                            first_dev.key
                        ),
                        remote_encryption: S3RemoteEncryptionState::None,
                        passphrase_verified: None,
                    });
                }
                Err(err) => {
                    return Ok(S3ConnectionProbeResult {
                        ok: false,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix,
                        latency_ms: started.elapsed().as_millis() as u64,
                        existing_vault_id: None,
                        existing_vault_name: None,
                        remote_file_count: 0,
                        message: redact_sensitive_text(&err.message),
                        remote_encryption: S3RemoteEncryptionState::None,
                        passphrase_verified: None,
                    });
                }
            }
        } else {
            let pp_head = match client
                .head_object(&passphrase_key_envelope_key(&prefix))
                .await
            {
                Ok(res) => res,
                Err(err) => {
                    return Ok(S3ConnectionProbeResult {
                        ok: false,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix,
                        latency_ms: started.elapsed().as_millis() as u64,
                        existing_vault_id: None,
                        existing_vault_name: None,
                        remote_file_count: 0,
                        message: redact_sensitive_text(&err.message),
                        remote_encryption: S3RemoteEncryptionState::None,
                        passphrase_verified: None,
                    });
                }
            };
            let rk_head = match client
                .head_object(&recovery_key_envelope_key(&prefix))
                .await
            {
                Ok(res) => res,
                Err(err) => {
                    return Ok(S3ConnectionProbeResult {
                        ok: false,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix,
                        latency_ms: started.elapsed().as_millis() as u64,
                        existing_vault_id: None,
                        existing_vault_name: None,
                        remote_file_count: 0,
                        message: redact_sensitive_text(&err.message),
                        remote_encryption: S3RemoteEncryptionState::None,
                        passphrase_verified: None,
                    });
                }
            };
            if pp_head.is_some() || rk_head.is_some() {
                remote_encryption = S3RemoteEncryptionState::E2eeV2;
            }
        }
    }

    if remote_encryption == S3RemoteEncryptionState::None {
        match client.list_objects_v2(&prefix).await {
            Ok(all_objs) => {
                if !all_objs.is_empty() {
                    return Ok(S3ConnectionProbeResult {
                        ok: false,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix: prefix.clone(),
                        latency_ms: started.elapsed().as_millis() as u64,
                        existing_vault_id: None,
                        existing_vault_name: None,
                        remote_file_count: 0,
                        message: format!(
                            "远端前缀 \"{prefix}\" 非空（存在 {} 个未识别或残缺对象），已拒绝初始化以保护现有数据。",
                            all_objs.len()
                        ),
                        remote_encryption: S3RemoteEncryptionState::None,
                        passphrase_verified: None,
                    });
                }
            }
            Err(err) => {
                return Ok(S3ConnectionProbeResult {
                    ok: false,
                    resolved_endpoint: normalized.endpoint_str,
                    resolved_region: client.current_region(),
                    resolved_addressing_style: client.current_addressing_style(),
                    bucket,
                    prefix,
                    latency_ms: started.elapsed().as_millis() as u64,
                    existing_vault_id: None,
                    existing_vault_name: None,
                    remote_file_count: 0,
                    message: redact_sensitive_text(&err.message),
                    remote_encryption: S3RemoteEncryptionState::None,
                    passphrase_verified: None,
                });
            }
        }
    }

    if remote_encryption == S3RemoteEncryptionState::E2eeV2 {
        let existing_vault_id = meta_opt
            .as_ref()
            .and_then(|m| m.vault_id.clone())
            .filter(|s| !s.trim().is_empty());

        let supplied_pp = input.e2ee_passphrase.as_deref().filter(|s| !s.is_empty());
        let supplied_rk = input
            .e2ee_recovery_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let local_same_target_vmk = if supplied_pp.is_none() && supplied_rk.is_none() {
            canon_vault.and_then(|vault| {
                let vk = vault.to_string_lossy();
                load_credentials_store(store_dir).ok().and_then(|st| {
                    st.vaults.get(vk.as_ref()).and_then(|old| {
                        if old.endpoint == normalized.endpoint_str
                            && old.bucket == bucket
                            && old.prefix == prefix
                        {
                            load_local_vmk(store_dir, vk.as_ref()).ok().flatten()
                        } else {
                            None
                        }
                    })
                })
            })
        } else {
            None
        };

        if supplied_pp.is_some() || supplied_rk.is_some() || local_same_target_vmk.is_some() {
            let Some(ref meta) = meta_opt else {
                return Ok(S3ConnectionProbeResult {
                    ok: false,
                    resolved_endpoint: normalized.endpoint_str,
                    resolved_region: client.current_region(),
                    resolved_addressing_style: client.current_addressing_style(),
                    bucket,
                    prefix,
                    latency_ms: started.elapsed().as_millis() as u64,
                    existing_vault_id,
                    existing_vault_name: None,
                    remote_file_count: 0,
                    message: "检测到端到端加密库，但远端缺少 beread-vault.json 元数据。".to_string(),
                    remote_encryption: S3RemoteEncryptionState::E2eeV2,
                    passphrase_verified: Some(false),
                });
            };
            let Some(ref remote_vid) = existing_vault_id else {
                return Ok(S3ConnectionProbeResult {
                    ok: false,
                    resolved_endpoint: normalized.endpoint_str,
                    resolved_region: client.current_region(),
                    resolved_addressing_style: client.current_addressing_style(),
                    bucket,
                    prefix,
                    latency_ms: started.elapsed().as_millis() as u64,
                    existing_vault_id: None,
                    existing_vault_name: None,
                    remote_file_count: 0,
                    message: "远端端到端加密库缺少 vaultId。".to_string(),
                    remote_encryption: S3RemoteEncryptionState::E2eeV2,
                    passphrase_verified: Some(false),
                });
            };

            let vmk_res = if let Some(local_vmk) = local_same_target_vmk {
                Ok(Some(local_vmk))
            } else {
                try_unwrap_remote_vmk(&client, &prefix, remote_vid, supplied_pp, supplied_rk).await
            };

            match vmk_res {
                Ok(Some(vmk)) => {
                    let keys = match derive_vault_keys(&vmk, remote_vid) {
                        Ok(k) => k,
                        Err(err) => {
                            return Ok(S3ConnectionProbeResult {
                                ok: false,
                                resolved_endpoint: normalized.endpoint_str,
                                resolved_region: client.current_region(),
                                resolved_addressing_style: client.current_addressing_style(),
                                bucket,
                                prefix,
                                latency_ms: started.elapsed().as_millis() as u64,
                                existing_vault_id,
                                existing_vault_name: None,
                                remote_file_count: 0,
                                message: format!("Failed to derive vault keys: {err}"),
                                remote_encryption: S3RemoteEncryptionState::E2eeV2,
                                passphrase_verified: Some(false),
                            });
                        }
                    };
                    if let Err(mac_err) =
                        verify_remote_e2ee_vault_meta(meta, Some(remote_vid), &keys)
                    {
                        return Ok(S3ConnectionProbeResult {
                            ok: false,
                            resolved_endpoint: normalized.endpoint_str,
                            resolved_region: client.current_region(),
                            resolved_addressing_style: client.current_addressing_style(),
                            bucket,
                            prefix,
                            latency_ms: started.elapsed().as_millis() as u64,
                            existing_vault_id,
                            existing_vault_name: None,
                            remote_file_count: 0,
                            message: mac_err.message,
                            remote_encryption: S3RemoteEncryptionState::E2eeV2,
                            passphrase_verified: Some(false),
                        });
                    }

                    let existing_vault_name = meta
                        .encrypted_vault_name_b64
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .and_then(|enc| decrypt_vault_name(&keys, remote_vid, enc).ok())
                        .filter(|n| !n.trim().is_empty());

                    let mut manifests = Vec::new();
                    for obj in device_objects
                        .iter()
                        .filter(|o| o.key.starts_with(&devices_prefix) && o.key.ends_with(".json"))
                        .take(MAX_PROBE_MANIFESTS)
                    {
                        let rel_key = &obj.key[devices_prefix.len()..];
                        if rel_key.contains('/') {
                            continue;
                        }
                        let Some(dev_id) = rel_key.strip_suffix(".json") else {
                            continue;
                        };
                        if let Ok(Some((bytes, _))) = client.get_object(&obj.key).await {
                            if let Ok(env) =
                                serde_json::from_slice::<EncryptedManifestEnvelopeV2>(&bytes)
                            {
                                if let Ok(plain) =
                                    decrypt_manifest_json(&keys, remote_vid, dev_id, &env)
                                {
                                    if let Ok(manifest) =
                                        serde_json::from_slice::<RemoteDeviceManifest>(&plain)
                                    {
                                        if manifest.schema_version == SYNC_SCHEMA_VERSION_V2
                                            && manifest.device_id == dev_id
                                        {
                                            manifests.push(manifest);
                                        }
                                    }
                                }
                            }
                        }
                    }

                    let refs: Vec<&RemoteDeviceManifest> = manifests.iter().collect();
                    let (merged, _) = merge_remote_manifests(&refs);
                    let remote_file_count = merged.values().filter(|e| !e.winner.deleted).count();
                    let latency_ms = started.elapsed().as_millis() as u64;

                    let message = if let Some(ref vault_name) = existing_vault_name {
                        format!(
                            "已连接并验证端到端加密知识库「{vault_name}」（含 {remote_file_count} 个已同步文件）"
                        )
                    } else {
                        format!(
                            "已连接并验证端到端加密知识库（含 {remote_file_count} 个已同步文件）"
                        )
                    };

                    return Ok(S3ConnectionProbeResult {
                        ok: true,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix,
                        latency_ms,
                        existing_vault_id,
                        existing_vault_name,
                        remote_file_count,
                        message,
                        remote_encryption: S3RemoteEncryptionState::E2eeV2,
                        passphrase_verified: Some(true),
                    });
                }
                Ok(None) => {}
                Err(_) => {
                    return Ok(S3ConnectionProbeResult {
                        ok: false,
                        resolved_endpoint: normalized.endpoint_str,
                        resolved_region: client.current_region(),
                        resolved_addressing_style: client.current_addressing_style(),
                        bucket,
                        prefix,
                        latency_ms: started.elapsed().as_millis() as u64,
                        existing_vault_id,
                        existing_vault_name: None,
                        remote_file_count: 0,
                        message: "加密密码或恢复密钥不正确，无法解锁远端端到端加密知识库。"
                            .to_string(),
                        remote_encryption: S3RemoteEncryptionState::E2eeV2,
                        passphrase_verified: Some(false),
                    });
                }
            }
        }

        // E2EE v2 vault detected, but no passphrase/recovery key provided yet.
        return Ok(S3ConnectionProbeResult {
            ok: true,
            resolved_endpoint: normalized.endpoint_str,
            resolved_region: client.current_region(),
            resolved_addressing_style: client.current_addressing_style(),
            bucket,
            prefix,
            latency_ms: started.elapsed().as_millis() as u64,
            existing_vault_id,
            existing_vault_name: None,
            remote_file_count: 0,
            message: "连接成功，检测到端到端加密知识库，请输入加密密码或恢复密钥以解锁。"
                .to_string(),
            remote_encryption: S3RemoteEncryptionState::E2eeV2,
            passphrase_verified: None,
        });
    }

    // Standard v1 or empty remote prefix
    let (existing_vault_id, existing_vault_name) = match meta_opt
        .filter(|m| m.schema_version == SYNC_SCHEMA_VERSION)
    {
        Some(meta) => {
            let vid = meta.vault_id.filter(|s| !s.trim().is_empty());
            let vname = Some(meta.vault_name).filter(|n| !n.trim().is_empty());
            (vid, vname)
        }
        None => (None, None),
    };

    let mut manifests = Vec::new();
    for obj in device_objects
        .iter()
        .filter(|o| o.key.ends_with(".json"))
        .take(MAX_PROBE_MANIFESTS)
    {
        if let Ok(Some((bytes, _))) = client.get_object(&obj.key).await {
            if let Ok(manifest) = serde_json::from_slice::<RemoteDeviceManifest>(&bytes) {
                if manifest.schema_version == SYNC_SCHEMA_VERSION {
                    manifests.push(manifest);
                }
            }
        }
    }
    let refs: Vec<&RemoteDeviceManifest> = manifests.iter().collect();
    let (merged, _) = merge_remote_manifests(&refs);
    let remote_file_count = merged.values().filter(|e| !e.winner.deleted).count();
    let latency_ms = started.elapsed().as_millis() as u64;

    if remote_encryption == S3RemoteEncryptionState::None && remote_file_count > 0 {
        remote_encryption = S3RemoteEncryptionState::StandardV1;
    }

    let message = if let Some(ref vault_name) = existing_vault_name {
        format!(
            "Connected to existing BeRead vault '{vault_name}' ({remote_file_count} files)"
        )
    } else if remote_file_count > 0 {
        format!("Connected to bucket '{bucket}' ({remote_file_count} synced files found)")
    } else {
        format!("Connected to bucket '{bucket}' (ready to initialize sync)")
    };

    Ok(S3ConnectionProbeResult {
        ok: true,
        resolved_endpoint: normalized.endpoint_str,
        resolved_region: client.current_region(),
        resolved_addressing_style: client.current_addressing_style(),
        bucket,
        prefix,
        latency_ms,
        existing_vault_id,
        existing_vault_name,
        remote_file_count,
        message,
        remote_encryption,
        passphrase_verified: None,
    })
}

async fn unlock_e2ee_vault_with_store(
    store_dir: &Path,
    canon_vault: &Path,
    passphrase: Option<String>,
    recovery_key: Option<String>,
    remember_device_key: Option<bool>,
) -> Result<S3VaultConfigView, CommandError> {
    reconcile_pending_e2ee_follow(store_dir, canon_vault)?;
    let vault_key = canon_vault.to_string_lossy().into_owned();
    let unlock_start_epoch = current_vmk_lock_epoch(store_dir, &vault_key);
    let store = load_credentials_store(store_dir)?;
    let mut cred = store.vaults.get(&vault_key).cloned().ok_or_else(|| {
        CommandError::new(
            "S3_NOT_CONFIGURED",
            "S3 sync is not configured for this vault",
        )
    })?;
    if cred.encryption_mode != S3EncryptionMode::E2ee {
        return Err(CommandError::new(
            "E2EE_MODE_MISMATCH",
            "End-to-end encryption is not enabled for this vault",
        ));
    }

    let pp = passphrase.as_deref().filter(|s| !s.is_empty());
    let rk = recovery_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if pp.is_none() && rk.is_none() {
        return Err(CommandError::new(
            "E2EE_PASSPHRASE_REQUIRED",
            "Encryption passphrase or recovery key is required to unlock this vault",
        ));
    }

    let normalized = normalize_endpoint(&cred.endpoint, cred.provider, &cred.bucket)?;
    let client = S3Client::new(
        &normalized,
        cred.provider,
        cred.bucket.clone(),
        cred.region.clone(),
        cred.addressing_style,
        cred.access_key_id.clone(),
        cred.secret_access_key.clone(),
    )?;

    let mut state = load_local_sync_state(store_dir, canon_vault)?;
    let Some((meta_bytes, _)) = client.get_object(&vault_meta_key(&cred.prefix)).await? else {
        return Err(CommandError::new(
            "E2EE_DOWNGRADE_DETECTED",
            "Remote beread-vault.json is missing for encrypted vault",
        ));
    };
    let remote_meta = serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes).map_err(|e| {
        CommandError::new(
            "E2EE_TAMPER_DETECTED",
            format!("Remote encrypted vault metadata is corrupted: {e}"),
        )
    })?;
    let remote_vid = remote_meta
        .vault_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CommandError::new(
                "E2EE_TAMPER_DETECTED",
                "Remote encrypted vault metadata is missing vaultId",
            )
        })?
        .to_string();
    if let Some(ref bound_vid) = state.bound_remote_vault_id {
        if bound_vid != &remote_vid {
            return Err(CommandError::new(
                "E2EE_TAMPER_DETECTED",
                "Remote encrypted vaultId does not match locally bound vaultId",
            ));
        }
    }

    let vmk = try_unwrap_remote_vmk(&client, &cred.prefix, &remote_vid, pp, rk)
        .await?
        .ok_or_else(|| {
            CommandError::new(
                "E2EE_PASSPHRASE_REQUIRED",
                "Encryption passphrase or recovery key is required",
            )
        })?;

    let keys = derive_vault_keys(&vmk, &remote_vid).map_err(|e| {
        CommandError::new(
            "E2EE_CRYPTO_ERROR",
            format!("Failed to derive vault subkeys: {e}"),
        )
    })?;
    verify_remote_e2ee_vault_meta(&remote_meta, Some(&remote_vid), &keys)?;

    ensure_vmk_epoch_unchanged(store_dir, &vault_key, unlock_start_epoch)?;
    let remember = remember_device_key.unwrap_or(cred.remember_device_key);
    if remember != cred.remember_device_key {
        cred.remember_device_key = remember;
        cred.updated_at_ms = current_unix_ms();
        save_vault_credential(store_dir, &vault_key, cred)?;
    }

    if state.bound_remote_vault_id.as_deref() != Some(remote_vid.as_str())
        || state.encryption_mode != Some(S3EncryptionMode::E2ee)
    {
        state.bound_remote_vault_id = Some(remote_vid);
        state.encryption_mode = Some(S3EncryptionMode::E2ee);
        state.schema_version = SYNC_SCHEMA_VERSION_V2;
        save_local_sync_state(store_dir, canon_vault, &state)?;
    }

    store_local_vmk_checked(
        store_dir,
        &vault_key,
        &vmk,
        remember,
        Some(unlock_start_epoch),
    )?;
    build_vault_config_view(store_dir, canon_vault)
}

fn lock_e2ee_vault_with_store(
    store_dir: &Path,
    canon_vault: &Path,
) -> Result<S3VaultConfigView, CommandError> {
    let vault_key = canon_vault.to_string_lossy().into_owned();
    clear_local_vmk(store_dir, &vault_key)?;
    build_vault_config_view(store_dir, canon_vault)
}

async fn change_e2ee_passphrase_with_store(
    store_dir: &Path,
    canon_vault: &Path,
    current_passphrase: Option<String>,
    recovery_key: Option<String>,
    new_passphrase: &str,
) -> Result<S3VaultConfigView, CommandError> {
    let validated_new = Zeroizing::new(validate_new_e2ee_passphrase(Some(new_passphrase))?.to_string());

    let cur_pp = current_passphrase.as_deref().filter(|s| !s.is_empty());
    let cur_rk = recovery_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if cur_pp.is_none() && cur_rk.is_none() {
        return Err(CommandError::new(
            "E2EE_PASSPHRASE_REQUIRED",
            "Current passphrase or recovery key is required to change encryption passphrase",
        ));
    }

    let vault_key = canon_vault.to_string_lossy().into_owned();
    let change_start_epoch = current_vmk_lock_epoch(store_dir, &vault_key);
    let store = load_credentials_store(store_dir)?;
    let cred = store.vaults.get(&vault_key).cloned().ok_or_else(|| {
        CommandError::new(
            "S3_NOT_CONFIGURED",
            "S3 sync is not configured for this vault",
        )
    })?;
    if cred.encryption_mode != S3EncryptionMode::E2ee {
        return Err(CommandError::new(
            "E2EE_MODE_MISMATCH",
            "End-to-end encryption is not enabled for this vault",
        ));
    }

    let normalized = normalize_endpoint(&cred.endpoint, cred.provider, &cred.bucket)?;
    let client = S3Client::new(
        &normalized,
        cred.provider,
        cred.bucket.clone(),
        cred.region.clone(),
        cred.addressing_style,
        cred.access_key_id.clone(),
        cred.secret_access_key.clone(),
    )?;

    let state = load_local_sync_state(store_dir, canon_vault)?;
    let Some((meta_bytes, _)) = client.get_object(&vault_meta_key(&cred.prefix)).await? else {
        return Err(CommandError::new(
            "E2EE_DOWNGRADE_DETECTED",
            "Remote beread-vault.json is missing for encrypted vault",
        ));
    };
    let remote_meta = serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes).map_err(|e| {
        CommandError::new(
            "E2EE_TAMPER_DETECTED",
            format!("Remote encrypted vault metadata is corrupted: {e}"),
        )
    })?;
    let remote_vid = remote_meta
        .vault_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CommandError::new(
                "E2EE_TAMPER_DETECTED",
                "Remote encrypted vault metadata is missing vaultId",
            )
        })?
        .to_string();
    if let Some(ref bound_vid) = state.bound_remote_vault_id {
        if bound_vid != &remote_vid {
            return Err(CommandError::new(
                "E2EE_TAMPER_DETECTED",
                "Remote encrypted vaultId does not match locally bound vaultId",
            ));
        }
    }

    let vmk = try_unwrap_remote_vmk(&client, &cred.prefix, &remote_vid, cur_pp, cur_rk)
        .await?
        .ok_or_else(|| {
            CommandError::new(
                "E2EE_PASSPHRASE_REQUIRED",
                "Current passphrase or recovery key is required",
            )
        })?;
    let keys = derive_vault_keys(&vmk, &remote_vid).map_err(|e| {
        CommandError::new(
            "E2EE_CRYPTO_ERROR",
            format!("Failed to derive vault subkeys: {e}"),
        )
    })?;
    verify_remote_e2ee_vault_meta(&remote_meta, Some(&remote_vid), &keys)?;

    // Re-wrap the exact same VMK under the new passphrase (zero blob re-uploads; recovery.json untouched).
    let vmk_for_wrap = vmk.clone();
    let vid_for_wrap = remote_vid.clone();
    let kdf_params = default_kdf_params();
    let now_ms = current_unix_ms();
    let new_env_bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, CommandError> {
        let new_env = wrap_vmk_with_passphrase(
            &vmk_for_wrap,
            &vid_for_wrap,
            validated_new.as_str(),
            kdf_params,
            now_ms,
        )
        .map_err(|e| {
            CommandError::new(
                "E2EE_CRYPTO_ERROR",
                format!("Failed to wrap vault key with new passphrase: {e}"),
            )
        })?;
        serde_json::to_vec(&new_env).map_err(|e| {
            CommandError::new(
                "SERIALIZE_ERROR",
                format!("Failed to serialize new passphrase key envelope: {e}"),
            )
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Passphrase re-wrap task failed: {e}")))??;

    client
        .put_object(
            &passphrase_key_envelope_key(&cred.prefix),
            new_env_bytes,
            "application/json; charset=utf-8",
        )
        .await?;

    if current_vmk_lock_epoch(store_dir, &vault_key) == change_start_epoch {
        let _ = store_local_vmk_checked(
            store_dir,
            &vault_key,
            &vmk,
            cred.remember_device_key,
            Some(change_start_epoch),
        );
    }
    build_vault_config_view(store_dir, canon_vault)
}

fn format_skipped_migration_error(skipped_paths: &HashSet<String>) -> CommandError {
    let mut skipped_list: Vec<String> = skipped_paths.iter().cloned().collect();
    skipped_list.sort();
    let preview: Vec<&str> = skipped_list.iter().take(5).map(String::as_str).collect();
    let suffix = if skipped_list.len() > 5 {
        format!(" 等共 {} 个文件", skipped_list.len())
    } else {
        format!("（共 {} 个文件）", skipped_list.len())
    };
    CommandError::new(
        "E2EE_MIGRATION_SKIPPED_FILES",
        format!(
            "加密迁移已中止：本地存在无法纳入同步的文件{}：{}（超过 256 MiB 上限、符号链接或未下载的 iCloud 占位文件）。请先处理或移出这些文件后再执行迁移，以确保新加密库完整包含全部内容。",
            suffix,
            preview.join(", ")
        ),
    )
}

async fn migrate_vault_to_e2ee_with_store(
    store_dir: &Path,
    canon_vault: &Path,
    passphrase: &str,
    remember_device_key: Option<bool>,
    new_prefix: Option<String>,
    suppression: &SuppressionRegistry,
    protected_snapshot_turns: Option<&HashSet<String>>,
) -> Result<S3E2eeMigrationResult, CommandError> {
    let validated_pp = Zeroizing::new(validate_new_e2ee_passphrase(Some(passphrase))?.to_string());

    let vault_key = canon_vault.to_string_lossy().into_owned();
    let store = load_credentials_store(store_dir)?;
    let old_cred = store.vaults.get(&vault_key).cloned().ok_or_else(|| {
        CommandError::new(
            "S3_NOT_CONFIGURED",
            "S3 sync is not configured for this vault",
        )
    })?;
    if old_cred.encryption_mode == S3EncryptionMode::E2ee {
        return Err(CommandError::new(
            "E2EE_ALREADY_ENABLED",
            "This vault is already using end-to-end encryption",
        ));
    }

    let previous_prefix = old_cred.prefix.clone();
    let target_prefix = if let Some(raw) = new_prefix.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        normalize_prefix(Some(raw), Some(canon_vault), None)?
    } else {
        let trimmed_old = previous_prefix.trim_end_matches('/');
        let derived = if trimmed_old.is_empty() {
            "beread/vault-e2ee/".to_string()
        } else {
            format!("{trimmed_old}-e2ee/")
        };
        normalize_prefix(Some(&derived), Some(canon_vault), None)?
    };

    if prefixes_overlap(&target_prefix, &previous_prefix) {
        let code = if target_prefix == previous_prefix {
            "E2EE_PREFIX_HAS_PLAINTEXT_V1"
        } else {
            "E2EE_PREFIX_OVERLAP"
        };
        return Err(CommandError::new(
            code,
            format!(
                "加密迁移目标前缀 \"{target_prefix}\" 不能与原明文前缀 \"{previous_prefix}\" 相同或存在父子嵌套关系，否则后续清理旧明文前缀时会误删加密数据。"
            ),
        ));
    }

    let normalized = normalize_endpoint(&old_cred.endpoint, old_cred.provider, &old_cred.bucket)?;
    let client = S3Client::new(
        &normalized,
        old_cred.provider,
        old_cred.bucket.clone(),
        old_cred.region.clone(),
        old_cred.addressing_style,
        old_cred.access_key_id.clone(),
        old_cred.secret_access_key.clone(),
    )?;

    // 1. Ensure target prefix is completely empty before doing any migration work.
    let existing_under_target = client.list_objects_v2(&target_prefix).await?;
    if !existing_under_target.is_empty() {
        return Err(CommandError::new(
            "E2EE_MIGRATION_TARGET_NOT_EMPTY",
            format!(
                "目标前缀 \"{target_prefix}\" 非空（已有 {} 个远端对象），请指定一个新的空白路径前缀进行加密迁移。",
                existing_under_target.len()
            ),
        ));
    }

    // 2. Reconcile the existing v1 prefix first so any changes present only on other v1 devices
    //    are pulled onto disk and included in the migrated v2 vault before cutover.
    sync_vault_with_store(store_dir, canon_vault, suppression, protected_snapshot_turns).await?;

    // 3. Reload reconciled v1 state & fail migration up front if local scan skips any files
    //    (>256 MiB, symlinks, or evicted `.icloud` placeholders) so migration never silently omits files.
    let mut state = load_local_sync_state(store_dir, canon_vault)?;
    let preflight_root = canon_vault.to_path_buf();
    let preflight_stat_cache = state.stat_cache.clone();
    let preflight_started_ms = current_unix_ms();
    let preflight_scan = tokio::task::spawn_blocking(move || {
        scan_local_vault(&preflight_root, &preflight_stat_cache, preflight_started_ms)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Migration preflight scan failed: {e}")))??;
    if !preflight_scan.skipped_paths.is_empty() {
        return Err(format_skipped_migration_error(&preflight_scan.skipped_paths));
    }

    let mig_start_epoch = current_vmk_lock_epoch(store_dir, &vault_key);
    let rollback_cred = old_cred.clone();
    let rollback_state = state.clone();
    let new_vault_id = uuid::Uuid::new_v4().to_string();
    let vault_name = canon_vault
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("BeRead Vault")
        .to_string();

    let (vmk, recovery_key) = initialize_remote_e2ee_vault(
        &client,
        &target_prefix,
        &new_vault_id,
        &vault_name,
        &state.device_id,
        validated_pp.as_str(),
    )
    .await?;

    let remember = remember_device_key.unwrap_or(true);
    let mut migrated_cred = StoredVaultCredential {
        provider: old_cred.provider,
        endpoint: old_cred.endpoint,
        region: old_cred.region,
        bucket: old_cred.bucket,
        prefix: target_prefix.clone(),
        addressing_style: old_cred.addressing_style,
        access_key_id: old_cred.access_key_id,
        secret_access_key: old_cred.secret_access_key,
        auto_sync_enabled: old_cred.auto_sync_enabled,
        encryption_mode: S3EncryptionMode::E2ee,
        remember_device_key: remember,
        legacy_plaintext_prefix: None,
        updated_at_ms: current_unix_ms(),
    };

    state.schema_version = SYNC_SCHEMA_VERSION_V2;
    state.vault_id = new_vault_id.clone();
    state.bound_remote_vault_id = Some(new_vault_id.clone());
    state.encryption_mode = Some(S3EncryptionMode::E2ee);
    state.manifest_published = false;
    state.last_synced_at_ms = None;
    state.legacy_beacon_checked = true;
    state.base_entries.clear();
    state.remote_device_etags.clear();
    state.observed_remote_manifest_ms.clear();

    let switch_and_sync_res: Result<S3SyncResult, CommandError> = async {
        save_vault_credential(store_dir, &vault_key, migrated_cred.clone())?;
        save_local_sync_state(store_dir, canon_vault, &state)?;
        store_local_vmk_checked(
            store_dir,
            &vault_key,
            &vmk,
            remember,
            Some(mig_start_epoch),
        )?;
        let res =
            sync_vault_with_store(store_dir, canon_vault, suppression, protected_snapshot_turns)
                .await?;

        // Re-verify post-push completeness so any file skipped mid-migration (>256 MiB / symlink / `.icloud`)
        // rolls back instead of presenting an incomplete v2 vault as migrated.
        let post_state = load_local_sync_state(store_dir, canon_vault)?;
        let post_root = canon_vault.to_path_buf();
        let post_stat_cache = post_state.stat_cache;
        let post_started_ms = current_unix_ms();
        let post_scan = tokio::task::spawn_blocking(move || {
            scan_local_vault(&post_root, &post_stat_cache, post_started_ms)
        })
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Migration post-sync scan failed: {e}")))??;
        if !post_scan.skipped_paths.is_empty() {
            return Err(format_skipped_migration_error(&post_scan.skipped_paths));
        }
        Ok(res)
    }
    .await;

    let mut sync_result = match switch_and_sync_res {
        Ok(res) => res,
        Err(err) => {
            let mut rb_errors: Vec<String> = Vec::new();
            if let Err(e) = clear_local_vmk(store_dir, &vault_key) {
                rb_errors.push(format!("clear_local_vmk: {}", e.message));
            }
            if let Err(e) = save_local_sync_state(store_dir, canon_vault, &rollback_state) {
                rb_errors.push(format!("restore_sync_state: {}", e.message));
            }
            if let Err(e) = save_vault_credential(store_dir, &vault_key, rollback_cred) {
                rb_errors.push(format!("restore_credentials: {}", e.message));
            }
            if let Err(clean_err) =
                cleanup_failed_migration_prefix(&client, &target_prefix, &new_vault_id).await
            {
                log::warn!(
                    "Failed to clean up partial remote E2EE migration objects under '{}': {}",
                    target_prefix,
                    clean_err
                );
                rb_errors.push(format!("cleanup_remote_target: {clean_err}"));
            }
            if !rb_errors.is_empty() {
                let joined = rb_errors.join("; ");
                log::error!(
                    "E2EE migration rollback encountered errors after sync failure ({}): {}",
                    err.code,
                    joined
                );
                return Err(CommandError::new(
                    "E2EE_MIGRATION_ROLLBACK_FAILED",
                    format!(
                        "{} (additionally, migration rollback/cleanup encountered errors: {})",
                        err.message, joined
                    ),
                ));
            }
            return Err(err);
        }
    };

    migrated_cred.legacy_plaintext_prefix = Some(previous_prefix.clone());
    migrated_cred.updated_at_ms = current_unix_ms();
    save_vault_credential(store_dir, &vault_key, migrated_cred)?;

    let mut post_commit_state = load_local_sync_state(store_dir, canon_vault)?;
    let from_vault_id = rollback_state
        .bound_remote_vault_id
        .clone()
        .filter(|s| !s.trim().is_empty());
    match write_migration_beacon(
        &client,
        &previous_prefix,
        from_vault_id.clone(),
        &target_prefix,
        &new_vault_id,
        &post_commit_state.device_id,
    )
    .await
    {
        Ok(()) => {
            post_commit_state.legacy_beacon_checked = true;
            post_commit_state.pending_legacy_beacon_publish = false;
            post_commit_state.pending_beacon_from_vault_id = None;
            save_local_sync_state(store_dir, canon_vault, &post_commit_state)?;
        }
        Err(beacon_err) => {
            log::warn!(
                "E2EE migration succeeded for '{}', but failed to write migration beacon at '{}' (queued for retry): {}",
                target_prefix,
                migration_beacon_key(&previous_prefix),
                beacon_err
            );
            post_commit_state.legacy_beacon_checked = false;
            post_commit_state.pending_legacy_beacon_publish = true;
            post_commit_state.pending_beacon_from_vault_id = from_vault_id;
            save_local_sync_state(store_dir, canon_vault, &post_commit_state)?;
            sync_result.summary = format!(
                "{}（注意：旧目录迁移信标暂未写入成功，下次同步将自动重试；在此之前其他设备暂未收到自动切换通知）",
                sync_result.summary
            );
        }
    }

    let mut config = build_vault_config_view(store_dir, canon_vault)?;
    config.generated_recovery_key = Some(recovery_key.clone());

    Ok(S3E2eeMigrationResult {
        config,
        previous_prefix,
        new_prefix: target_prefix,
        recovery_key,
        sync_result,
    })
}

async fn cleanup_legacy_plaintext_with_store(
    store_dir: &Path,
    canon_vault: &Path,
) -> Result<S3VaultConfigView, CommandError> {
    reconcile_pending_e2ee_follow(store_dir, canon_vault)?;
    let vault_key = canon_vault.to_string_lossy().into_owned();
    let store = load_credentials_store(store_dir)?;
    let mut cred = store.vaults.get(&vault_key).cloned().ok_or_else(|| {
        CommandError::new(
            "S3_NOT_CONFIGURED",
            "S3 sync is not configured for this vault",
        )
    })?;
    if cred.encryption_mode != S3EncryptionMode::E2ee {
        return Err(CommandError::new(
            "E2EE_MODE_MISMATCH",
            "End-to-end encryption is not enabled for this vault",
        ));
    }
    let (vmk_opt, start_epoch) = load_local_vmk_with_epoch(store_dir, &vault_key)?;
    if vmk_opt.is_none() {
        return Err(CommandError::new(
            "E2EE_KEY_LOCKED",
            "Encrypted vault is locked. Please unlock with your passphrase or recovery key before cleaning up legacy plaintext files.",
        ));
    }

    let raw_old_prefix = cred
        .legacy_plaintext_prefix
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CommandError::new("S3_NO_LEGACY_PREFIX", "没有需要清理的旧版明文同步副本")
        })?;
    let old_prefix = validate_beacon_prefix(raw_old_prefix).ok_or_else(|| {
        CommandError::new(
            "INVALID_PREFIX",
            format!("无效的旧版明文前缀: {raw_old_prefix}"),
        )
    })?;
    if prefixes_overlap(&cred.prefix, &old_prefix) {
        return Err(CommandError::new(
            "E2EE_PREFIX_OVERLAP",
            format!(
                "旧明文前缀 \"{old_prefix}\" 与当前加密前缀 \"{}\" 重叠，已拒绝清理以保护加密数据。",
                cred.prefix
            ),
        ));
    }

    let normalized = normalize_endpoint(&cred.endpoint, cred.provider, &cred.bucket)?;
    let client = S3Client::new(
        &normalized,
        cred.provider,
        cred.bucket.clone(),
        cred.region.clone(),
        cred.addressing_style,
        cred.access_key_id.clone(),
        cred.secret_access_key.clone(),
    )?;

    let old_meta_key = vault_meta_key(&old_prefix);
    let mut from_vault_id: Option<String> = None;
    if let Some((meta_bytes, _)) = client.get_object(&old_meta_key).await? {
        if let Ok(probe) = serde_json::from_slice::<SchemaVersionProbe>(&meta_bytes) {
            if probe
                .schema_version
                .is_some_and(|v| v >= SYNC_SCHEMA_VERSION_V2)
            {
                return Err(CommandError::new(
                    "E2EE_LEGACY_CLEANUP_REFUSED",
                    format!(
                        "目标前缀 \"{old_prefix}\" 检测到端到端加密库元数据，已拒绝清理以防误删。"
                    ),
                ));
            }
        }
        if let Ok(meta) = serde_json::from_slice::<RemoteVaultMeta>(&meta_bytes) {
            if meta.schema_version >= SYNC_SCHEMA_VERSION_V2
                || meta.encryption == Some(S3EncryptionMode::E2ee)
            {
                return Err(CommandError::new(
                    "E2EE_LEGACY_CLEANUP_REFUSED",
                    format!(
                        "目标前缀 \"{old_prefix}\" 检测到端到端加密库元数据，已拒绝清理以防误删。"
                    ),
                ));
            }
            from_vault_id = meta
                .vault_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
    }

    let objects = client.list_objects_v2(&old_prefix).await?;

    let old_pp_key = passphrase_key_envelope_key(&old_prefix);
    let old_rk_key = recovery_key_envelope_key(&old_prefix);
    if objects
        .iter()
        .any(|o| o.key == old_pp_key || o.key == old_rk_key)
    {
        return Err(CommandError::new(
            "E2EE_LEGACY_CLEANUP_REFUSED",
            format!(
                "目标前缀 \"{old_prefix}\" 检测到端到端加密密钥文件，已拒绝清理以防误删。"
            ),
        ));
    }

    let beacon_key = migration_beacon_key(&old_prefix);
    if from_vault_id.is_none() && objects.iter().any(|o| o.key == beacon_key) {
        if let Ok(Some((existing_beacon_bytes, _))) = client.get_object(&beacon_key).await {
            if let Ok(existing_beacon) =
                serde_json::from_slice::<E2eeMigrationBeacon>(&existing_beacon_bytes)
            {
                from_vault_id = existing_beacon
                    .from_vault_id
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
            }
        }
    }

    let state = load_local_sync_state(store_dir, canon_vault)?;
    let to_vault_id = state
        .bound_remote_vault_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(state.vault_id.as_str())
        .to_string();

    ensure_vmk_epoch_unchanged(store_dir, &vault_key, start_epoch)?;

    write_migration_beacon(
        &client,
        &old_prefix,
        from_vault_id,
        &cred.prefix,
        &to_vault_id,
        &state.device_id,
    )
    .await?;

    let keys_to_delete: Vec<String> = objects
        .into_iter()
        .map(|o| o.key)
        .filter(|k| k.starts_with(&old_prefix) && k != &beacon_key)
        .collect();

    if !keys_to_delete.is_empty() {
        let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_TRANSFERS));
        let mut handles = Vec::with_capacity(keys_to_delete.len());
        for key in keys_to_delete {
            let sem_clone = Arc::clone(&sem);
            let client_clone = client.clone();
            handles.push(tokio::spawn(async move {
                let _permit = sem_clone.acquire_owned().await.map_err(|_| {
                    CommandError::new(
                        "TASK_ERROR",
                        "S3 legacy cleanup semaphore closed unexpectedly",
                    )
                })?;
                client_clone.delete_object(&key).await.map_err(|e| {
                    CommandError::new(
                        "S3_LEGACY_CLEANUP_FAILED",
                        format!("Failed to delete legacy object {key}: {}", e.message),
                    )
                })
            }));
        }

        let mut errors: Vec<String> = Vec::new();
        for handle in handles {
            match handle.await {
                Ok(Ok(())) => {}
                Ok(Err(err)) => errors.push(err.message),
                Err(join_err) => errors.push(format!("delete task failed: {join_err}")),
            }
        }
        if !errors.is_empty() {
            let preview = errors.iter().take(3).cloned().collect::<Vec<_>>().join("; ");
            return Err(CommandError::new(
                "S3_LEGACY_CLEANUP_FAILED",
                format!(
                    "清理旧明文副本时有 {} 个对象删除失败（已保留加密迁移信标，可稍后重试）：{}",
                    errors.len(),
                    preview
                ),
            ));
        }
    }

    cred.legacy_plaintext_prefix = None;
    cred.updated_at_ms = current_unix_ms();
    save_vault_credential(store_dir, &vault_key, cred)?;
    build_vault_config_view(store_dir, canon_vault)
}

fn export_sync_key_with_store(
    store_dir: &Path,
    canon_vault: &Path,
) -> Result<String, CommandError> {
    let store = load_credentials_store(store_dir)?;
    let vault_key = canon_vault.to_string_lossy().into_owned();
    let cred = store.vaults.get(&vault_key).ok_or_else(|| {
        CommandError::new(
            "S3_NOT_CONFIGURED",
            "S3 sync is not configured for this vault",
        )
    })?;
    let state = load_local_sync_state(store_dir, canon_vault)?;
    let effective_vid = state
        .bound_remote_vault_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(state.vault_id.as_str());
    encode_sync_key_for_vault(cred, Some(effective_vid))
}

// ============================================================================
// Tauri Commands (14 commands)
// ============================================================================

#[tauri::command]
pub async fn s3_get_vault_config(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<S3VaultConfigView, CommandError> {
    let active = vault.try_get_root();
    tokio::task::spawn_blocking(move || {
        let canon_vault = resolve_target_vault_root(vault_path.as_deref(), active)?;
        build_vault_config_view(&default_s3_store_dir(), &canon_vault)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Failed to read S3 config: {e}")))?
}

#[tauri::command]
pub async fn s3_save_vault_config(
    config: Option<S3VaultConfigInput>,
    input: Option<S3VaultConfigInput>,
    vault_path: Option<String>,
    verify: Option<bool>,
    vault: State<'_, VaultState>,
    manager: State<'_, S3SyncManager>,
) -> Result<S3VaultConfigView, CommandError> {
    let cfg = config
        .or(input)
        .ok_or_else(|| CommandError::new("INVALID_INPUT", "Missing S3 vault configuration"))?;
    let active = vault.try_get_root();
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), active)?;
    let lock = manager.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    verify_and_save_vault_config_with_store(
        &default_s3_store_dir(),
        &canon_vault,
        cfg,
        verify.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn s3_delete_vault_config(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
    manager: State<'_, S3SyncManager>,
) -> Result<(), CommandError> {
    let active = vault.try_get_root();
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), active)?;
    let lock = manager.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    tokio::task::spawn_blocking(move || {
        delete_vault_config_with_store(&default_s3_store_dir(), &canon_vault)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Failed to delete S3 config: {e}")))?
}

#[tauri::command]
pub async fn s3_test_connection(
    config: Option<S3VaultConfigInput>,
    input: Option<S3VaultConfigInput>,
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<S3ConnectionProbeResult, CommandError> {
    let cfg = config
        .or(input)
        .ok_or_else(|| CommandError::new("INVALID_INPUT", "Missing S3 vault configuration"))?;
    let canon_vault = resolve_optional_vault_root(vault_path.as_deref(), vault.try_get_root());
    test_connection_with_store(&default_s3_store_dir(), canon_vault.as_deref(), cfg).await
}

#[tauri::command]
pub async fn s3_list_buckets(
    input: Option<S3BucketDiscoveryInput>,
    config: Option<S3BucketDiscoveryInput>,
    vault: State<'_, VaultState>,
) -> Result<Vec<String>, CommandError> {
    let req = input
        .or(config)
        .ok_or_else(|| CommandError::new("INVALID_INPUT", "Missing S3 bucket discovery input"))?;
    let access_key_id = req.access_key_id.trim().to_string();
    if access_key_id.is_empty() {
        return Err(CommandError::new(
            "INVALID_CREDENTIALS",
            "Access Key ID is required",
        ));
    }

    let normalized = normalize_endpoint(&req.endpoint, req.provider, "")?;
    let canon_vault = resolve_optional_vault_root(req.vault_path.as_deref(), vault.try_get_root());
    let secret_access_key = resolve_secret_with_ssrf_guard(
        &default_s3_store_dir(),
        canon_vault.as_deref(),
        &normalized,
        &access_key_id,
        req.secret_access_key.as_deref(),
        req.use_existing_secret,
    )?;

    let effective_provider = if req.provider == S3ProviderPreset::Custom {
        normalized.inferred_provider.unwrap_or(req.provider)
    } else {
        req.provider
    };
    let region = resolve_region(req.region.as_deref(), &normalized, effective_provider);
    let style = req.addressing_style.unwrap_or_default();

    let client = S3Client::new(
        &normalized,
        effective_provider,
        String::new(),
        region,
        style,
        access_key_id,
        secret_access_key,
    )?;

    client.list_buckets().await
}

#[tauri::command]
pub async fn s3_sync_vault(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
    suppression: State<'_, SuppressionRegistry>,
    snapshots: State<'_, crate::snapshots::SnapshotStore>,
    manager: State<'_, S3SyncManager>,
) -> Result<S3SyncResult, CommandError> {
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), vault.try_get_root())?;
    let protected_turns = snapshots.turn_ids_for_vault(&canon_vault);
    let lock = manager.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    sync_vault_with_store(
        &default_s3_store_dir(),
        &canon_vault,
        suppression.inner(),
        Some(&protected_turns),
    )
    .await
}

#[tauri::command]
pub async fn s3_get_vault_status(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<S3VaultStatusInfo, CommandError> {
    let active = vault.try_get_root();
    tokio::task::spawn_blocking(move || {
        let canon_vault = resolve_target_vault_root(vault_path.as_deref(), active)?;
        let store_dir = default_s3_store_dir();
        reconcile_pending_e2ee_follow(&store_dir, &canon_vault)?;
        let vault_key = canon_vault.to_string_lossy().into_owned();
        let store = load_credentials_store(&store_dir)?;
        let state = load_local_sync_state(&store_dir, &canon_vault)?;
        let tracked_file_count = state.base_entries.values().filter(|e| !e.deleted).count();

        if let Some(cred) = store.vaults.get(&vault_key) {
            let e2ee_unlocked = cred.encryption_mode == S3EncryptionMode::E2ee
                && has_local_vmk(&store_dir, &vault_key);
            Ok(S3VaultStatusInfo {
                configured: true,
                provider: Some(cred.provider),
                bucket: cred.bucket.clone(),
                prefix: cred.prefix.clone(),
                auto_sync_enabled: cred.auto_sync_enabled,
                last_synced_at_ms: state.last_synced_at_ms,
                tracked_file_count,
                encryption_mode: cred.encryption_mode,
                e2ee_unlocked,
            })
        } else {
            Ok(S3VaultStatusInfo {
                configured: false,
                provider: None,
                bucket: String::new(),
                prefix: String::new(),
                auto_sync_enabled: false,
                last_synced_at_ms: None,
                tracked_file_count: 0,
                encryption_mode: S3EncryptionMode::Standard,
                e2ee_unlocked: false,
            })
        }
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Failed to read S3 status: {e}")))?
}

#[tauri::command]
pub async fn s3_export_sync_key(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<String, CommandError> {
    let active = vault.try_get_root();
    tokio::task::spawn_blocking(move || {
        let canon_vault = resolve_target_vault_root(vault_path.as_deref(), active)?;
        export_sync_key_with_store(&default_s3_store_dir(), &canon_vault)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Failed to export S3 sync key: {e}")))?
}

#[tauri::command]
pub fn s3_parse_smart_paste(
    text: Option<String>,
    raw: Option<String>,
    raw_text: Option<String>,
    input: Option<String>,
) -> Result<S3ParsedPasteResult, CommandError> {
    let payload = text
        .or(raw)
        .or(raw_text)
        .or(input)
        .unwrap_or_default();
    Ok(parse_smart_paste(&payload))
}

#[tauri::command]
pub async fn s3_unlock_e2ee_vault(
    vault_path: Option<String>,
    passphrase: Option<String>,
    recovery_key: Option<String>,
    remember_device_key: Option<bool>,
    vault: State<'_, VaultState>,
    manager: State<'_, S3SyncManager>,
) -> Result<S3VaultConfigView, CommandError> {
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), vault.try_get_root())?;
    let lock = manager.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    unlock_e2ee_vault_with_store(
        &default_s3_store_dir(),
        &canon_vault,
        passphrase,
        recovery_key,
        remember_device_key,
    )
    .await
}

#[tauri::command]
pub async fn s3_lock_e2ee_vault(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
    manager: State<'_, S3SyncManager>,
) -> Result<S3VaultConfigView, CommandError> {
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), vault.try_get_root())?;
    let store_dir = default_s3_store_dir();
    let vault_key = canon_vault.to_string_lossy().into_owned();
    // Immediately bump the lock epoch and purge the in-memory VMK before waiting on the per-vault
    // mutex so any in-flight sync aborts at its next epoch checkpoint instead of continuing to push.
    invalidate_vmk_in_memory_and_bump_epoch(&store_dir, &vault_key);
    let lock = manager.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    tokio::task::spawn_blocking(move || lock_e2ee_vault_with_store(&store_dir, &canon_vault))
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Failed to lock E2EE vault: {e}")))?
}

#[tauri::command]
pub async fn s3_change_e2ee_passphrase(
    vault_path: Option<String>,
    current_passphrase: Option<String>,
    recovery_key: Option<String>,
    new_passphrase: String,
    vault: State<'_, VaultState>,
    manager: State<'_, S3SyncManager>,
) -> Result<S3VaultConfigView, CommandError> {
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), vault.try_get_root())?;
    let lock = manager.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    change_e2ee_passphrase_with_store(
        &default_s3_store_dir(),
        &canon_vault,
        current_passphrase,
        recovery_key,
        &new_passphrase,
    )
    .await
}

#[tauri::command]
pub async fn s3_migrate_vault_to_e2ee(
    vault_path: Option<String>,
    passphrase: String,
    remember_device_key: Option<bool>,
    new_prefix: Option<String>,
    vault: State<'_, VaultState>,
    suppression: State<'_, SuppressionRegistry>,
    snapshots: State<'_, crate::snapshots::SnapshotStore>,
    manager: State<'_, S3SyncManager>,
) -> Result<S3E2eeMigrationResult, CommandError> {
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), vault.try_get_root())?;
    let protected_turns = snapshots.turn_ids_for_vault(&canon_vault);
    let lock = manager.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    migrate_vault_to_e2ee_with_store(
        &default_s3_store_dir(),
        &canon_vault,
        &passphrase,
        remember_device_key,
        new_prefix,
        suppression.inner(),
        Some(&protected_turns),
    )
    .await
}

#[tauri::command]
pub async fn s3_cleanup_legacy_plaintext(
    app: tauri::AppHandle,
    s3: tauri::State<'_, S3SyncManager>,
    vault: tauri::State<'_, VaultState>,
    vault_path: Option<String>,
) -> Result<S3VaultConfigView, CommandError> {
    let _ = &app;
    let canon_vault = resolve_target_vault_root(vault_path.as_deref(), vault.try_get_root())?;
    let lock = s3.lock_for_vault(&canon_vault);
    let _guard = lock.lock().await;
    cleanup_legacy_plaintext_with_store(&default_s3_store_dir(), &canon_vault).await
}

// ============================================================================
// Unit & Local Mock-TCP/HTTP S3 Server Integration Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::thread::JoinHandle;
    use tempfile::TempDir;

    #[test]
    fn hmac_sha256_and_sigv4_official_vector() {
        // RFC 4231 Test Case 2
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex_encode_lower(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        // AWS S3 Official SigV4 GET Object Test Vector
        // 2013-05-24T00:00:00Z = 1_369_353_600
        let ts = utc_parts_to_unix_secs(2013, 5, 24, 0, 0, 0).unwrap();
        assert_eq!(ts, 1_369_353_600);
        let (amz_date, date_stamp) = format_amz_timestamps(ts);
        assert_eq!(amz_date, "20130524T000000Z");
        assert_eq!(date_stamp, "20130524");
        assert_eq!(parse_http_date_secs("Fri, 24 May 2013 00:00:00 GMT"), Some(ts));
        assert_eq!(parse_iso8601_utc_secs("2013-05-24T00:00:00Z"), Some(ts));

        let signed = sign_sigv4_request(
            "GET",
            "/test.txt",
            &[],
            "examplebucket.s3.amazonaws.com",
            &[("range", "bytes=0-9")],
            b"",
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            ts,
        );
        assert_eq!(
            signed.payload_hash,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            signed.signature,
            "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
        assert!(signed.authorization.contains(
            "Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request"
        ));
    }

    #[test]
    fn endpoint_normalization_presets_and_transport_security() {
        // 1. Bare 32-hex Cloudflare Account ID expands to R2 endpoint
        let r2 = normalize_endpoint(
            "0123456789abcdef0123456789abcdef",
            S3ProviderPreset::CloudflareR2,
            "my-vault",
        )
        .unwrap();
        assert_eq!(
            r2.endpoint_str,
            "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
        );
        assert_eq!(r2.inferred_region.as_deref(), Some("auto"));

        // 2. Duplicate `<bucket>.` host prefix stripped for OSS & COS
        let oss = normalize_endpoint(
            "https://my-notes.oss-cn-hangzhou.aliyuncs.com/",
            S3ProviderPreset::AliyunOss,
            "my-notes",
        )
        .unwrap();
        assert_eq!(oss.endpoint_str, "https://oss-cn-hangzhou.aliyuncs.com");
        assert_eq!(oss.inferred_region.as_deref(), Some("oss-cn-hangzhou"));

        let cos = normalize_endpoint(
            "https://vault-1250000000.cos.ap-shanghai.myqcloud.com",
            S3ProviderPreset::TencentCos,
            "vault-1250000000",
        )
        .unwrap();
        assert_eq!(cos.endpoint_str, "https://cos.ap-shanghai.myqcloud.com");
        assert_eq!(cos.inferred_region.as_deref(), Some("ap-shanghai"));

        // 3. Duplicate `/<bucket>` path suffix stripped for R2 / B2
        let r2_path = normalize_endpoint(
            "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/beread-bucket/",
            S3ProviderPreset::CloudflareR2,
            "beread-bucket",
        )
        .unwrap();
        assert_eq!(
            r2_path.endpoint_str,
            "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
        );

        let b2 = normalize_endpoint(
            "https://s3.us-west-004.backblazeb2.com/my-b2",
            S3ProviderPreset::BackblazeB2,
            "my-b2",
        )
        .unwrap();
        assert_eq!(b2.endpoint_str, "https://s3.us-west-004.backblazeb2.com");
        assert_eq!(b2.inferred_region.as_deref(), Some("us-west-004"));

        let aws = normalize_endpoint(
            "https://s3.ap-northeast-1.amazonaws.com",
            S3ProviderPreset::AwsS3,
            "notes",
        )
        .unwrap();
        assert_eq!(aws.inferred_region.as_deref(), Some("ap-northeast-1"));

        // 4. Plaintext HTTP allowed for localhost / RFC1918 / Tailscale / .local, rejected for public
        assert!(normalize_endpoint("http://127.0.0.1:9000", S3ProviderPreset::Custom, "b").is_ok());
        assert!(normalize_endpoint("http://localhost:9000", S3ProviderPreset::Custom, "b").is_ok());
        assert!(normalize_endpoint("http://192.168.1.20:9000", S3ProviderPreset::Custom, "b").is_ok());
        assert!(normalize_endpoint("http://100.88.12.5:9000", S3ProviderPreset::Custom, "b").is_ok());
        assert!(normalize_endpoint("http://nas.local:9000", S3ProviderPreset::Custom, "b").is_ok());
        assert!(normalize_endpoint("http://minio.lan:9000", S3ProviderPreset::Custom, "b").is_ok());
        let public_http =
            normalize_endpoint("http://s3.us-east-1.amazonaws.com", S3ProviderPreset::AwsS3, "b");
        assert_eq!(public_http.unwrap_err().code, "INSECURE_ENDPOINT");
    }

    #[test]
    fn sync_key_roundtrip_and_smart_paste_parsing() {
        let cred = StoredVaultCredential {
            provider: S3ProviderPreset::CloudflareR2,
            endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com".to_string(),
            region: "auto".to_string(),
            bucket: "beread-notes".to_string(),
            prefix: "beread/work/".to_string(),
            addressing_style: S3AddressingStyle::Path,
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
            secret_access_key: "super-secret-value-123".to_string(),
            auto_sync_enabled: true,
            encryption_mode: S3EncryptionMode::Standard,
            remember_device_key: true,
            legacy_plaintext_prefix: None,
            updated_at_ms: 1_700_000_000_000,
        };

        let key = encode_sync_key(&cred).unwrap();
        assert!(key.starts_with("bereadsync1:"));

        // Direct sync key paste
        let parsed = parse_smart_paste(&key);
        assert!(parsed.matched);
        assert_eq!(parsed.source_kind, "sync-key");
        assert_eq!(parsed.provider, Some(S3ProviderPreset::CloudflareR2));
        assert_eq!(parsed.endpoint.as_deref(), Some(cred.endpoint.as_str()));
        assert_eq!(parsed.region.as_deref(), Some("auto"));
        assert_eq!(parsed.bucket.as_deref(), Some("beread-notes"));
        assert_eq!(parsed.prefix.as_deref(), Some("beread/work/"));
        assert_eq!(parsed.addressing_style, Some(S3AddressingStyle::Path));
        assert_eq!(parsed.access_key_id.as_deref(), Some("AKIAIOSFODNN7EXAMPLE"));
        assert_eq!(
            parsed.secret_access_key.as_deref(),
            Some("super-secret-value-123")
        );
        assert_eq!(parsed.auto_sync_enabled, Some(true));

        // Deep link paste
        let deeplink = format!("beread://sync?key={key}");
        let parsed_dl = parse_smart_paste(&deeplink);
        assert!(parsed_dl.matched);
        assert_eq!(parsed_dl.source_kind, "sync-key");
        assert_eq!(parsed_dl.bucket.as_deref(), Some("beread-notes"));

        // .env snippet paste
        let env_snippet = r#"
export AWS_ACCESS_KEY_ID="AKIAEXAMPLEKEY123456"
export AWS_SECRET_ACCESS_KEY="env-secret-key-xyz"
S3_ENDPOINT=https://my-bucket.oss-cn-shanghai.aliyuncs.com/
S3_PREFIX=notes/team
"#;
        let parsed_env = parse_smart_paste(env_snippet);
        assert!(parsed_env.matched);
        assert_eq!(parsed_env.source_kind, "env-or-snippet");
        assert_eq!(parsed_env.provider, Some(S3ProviderPreset::AliyunOss));
        assert_eq!(
            parsed_env.endpoint.as_deref(),
            Some("https://oss-cn-shanghai.aliyuncs.com")
        );
        assert_eq!(parsed_env.region.as_deref(), Some("oss-cn-shanghai"));
        assert_eq!(parsed_env.bucket.as_deref(), Some("my-bucket"));
        assert_eq!(
            parsed_env.access_key_id.as_deref(),
            Some("AKIAEXAMPLEKEY123456")
        );
        assert_eq!(
            parsed_env.secret_access_key.as_deref(),
            Some("env-secret-key-xyz")
        );
        assert_eq!(parsed_env.prefix.as_deref(), Some("notes/team"));

        // URL-only paste
        let parsed_url =
            parse_smart_paste("https://demo-1250000000.cos.ap-guangzhou.myqcloud.com/docs/");
        assert!(parsed_url.matched);
        assert_eq!(parsed_url.source_kind, "url-only");
        assert_eq!(parsed_url.provider, Some(S3ProviderPreset::TencentCos));
        assert_eq!(
            parsed_url.endpoint.as_deref(),
            Some("https://cos.ap-guangzhou.myqcloud.com")
        );
        assert_eq!(parsed_url.region.as_deref(), Some("ap-guangzhou"));
        assert_eq!(parsed_url.bucket.as_deref(), Some("demo-1250000000"));
        assert_eq!(parsed_url.prefix.as_deref(), Some("docs/"));
    }

    #[test]
    fn use_existing_secret_enforces_ssrf_host_and_key_match() {
        let dir = TempDir::new().unwrap();
        let store_dir = dir.path().join("s3-sync");
        let vault_dir = dir.path().join("MyVault");
        std_fs::create_dir_all(&vault_dir).unwrap();
        let canon_vault = std_fs::canonicalize(&vault_dir).unwrap();

        let saved_view = save_vault_config_with_store(
            &store_dir,
            &canon_vault,
            S3VaultConfigInput {
                provider: S3ProviderPreset::CloudflareR2,
                endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
                    .to_string(),
                region: Some("auto".to_string()),
                bucket: "notes".to_string(),
                prefix: None,
                addressing_style: Some(S3AddressingStyle::Auto),
                access_key_id: "AKIA_ORIGINAL_123456".to_string(),
                secret_access_key: Some("top-secret-original".to_string()),
                use_existing_secret: None,
                auto_sync_enabled: Some(true),
                allow_existing_remote_vault: None,
                encryption_mode: None,
                e2ee_passphrase: None,
                e2ee_recovery_key: None,
                remember_device_key: None,
            },
        )
        .unwrap();
        assert!(saved_view.configured);
        assert!(saved_view.has_secret_key);
        assert!(
            saved_view.prefix.starts_with("beread/myvault-") && saved_view.prefix.ends_with('/'),
            "expected unique vault-id suffix in default prefix, got {}",
            saved_view.prefix
        );

        // Two distinct vaults with the same folder name `MyVault` MUST receive distinct default prefixes.
        let sibling_parent = dir.path().join("other");
        let second_same_named = sibling_parent.join("MyVault");
        std_fs::create_dir_all(&second_same_named).unwrap();
        let canon_second = std_fs::canonicalize(&second_same_named).unwrap();
        let second_view = build_vault_config_view(&store_dir, &canon_second).unwrap();
        assert_ne!(
            saved_view.prefix, second_view.prefix,
            "same-named vaults must not share an auto-generated default prefix"
        );

        // Same host & access_key_id with use_existing_secret=true succeeds (e.g. changing prefix/autoSync).
        let same_host = save_vault_config_with_store(
            &store_dir,
            &canon_vault,
            S3VaultConfigInput {
                provider: S3ProviderPreset::CloudflareR2,
                endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
                    .to_string(),
                region: Some("auto".to_string()),
                bucket: "notes".to_string(),
                prefix: Some("custom/prefix".to_string()),
                addressing_style: Some(S3AddressingStyle::Auto),
                access_key_id: "AKIA_ORIGINAL_123456".to_string(),
                secret_access_key: None,
                use_existing_secret: Some(true),
                auto_sync_enabled: Some(false),
                allow_existing_remote_vault: None,
                encryption_mode: None,
                e2ee_passphrase: None,
                e2ee_recovery_key: None,
                remember_device_key: None,
            },
        )
        .unwrap();
        assert_eq!(same_host.prefix, "custom/prefix/");
        assert!(!same_host.auto_sync_enabled);

        // Changing endpoint host with use_existing_secret=true MUST be rejected!
        let changed_host = save_vault_config_with_store(
            &store_dir,
            &canon_vault,
            S3VaultConfigInput {
                provider: S3ProviderPreset::Custom,
                endpoint: "https://attacker.example.com".to_string(),
                region: Some("us-east-1".to_string()),
                bucket: "notes".to_string(),
                prefix: None,
                addressing_style: Some(S3AddressingStyle::Auto),
                access_key_id: "AKIA_ORIGINAL_123456".to_string(),
                secret_access_key: None,
                use_existing_secret: Some(true),
                auto_sync_enabled: None,
                allow_existing_remote_vault: None,
                encryption_mode: None,
                e2ee_passphrase: None,
                e2ee_recovery_key: None,
                remember_device_key: None,
            },
        );
        assert_eq!(changed_host.unwrap_err().code, "SECRET_REENTRY_REQUIRED");

        // Changing access_key_id with use_existing_secret=true MUST be rejected!
        let changed_key = save_vault_config_with_store(
            &store_dir,
            &canon_vault,
            S3VaultConfigInput {
                provider: S3ProviderPreset::CloudflareR2,
                endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
                    .to_string(),
                region: Some("auto".to_string()),
                bucket: "notes".to_string(),
                prefix: None,
                addressing_style: Some(S3AddressingStyle::Auto),
                access_key_id: "AKIA_DIFFERENT_99999".to_string(),
                secret_access_key: None,
                use_existing_secret: Some(true),
                auto_sync_enabled: None,
                allow_existing_remote_vault: None,
                encryption_mode: None,
                e2ee_passphrase: None,
                e2ee_recovery_key: None,
                remember_device_key: None,
            },
        );
        assert_eq!(changed_key.unwrap_err().code, "SECRET_REENTRY_REQUIRED");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std_fs::metadata(&store_dir).unwrap().permissions().mode() & 0o777;
            let cred_mode = std_fs::metadata(credentials_path(&store_dir))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(cred_mode, 0o600);
        }
    }

    #[test]
    fn xml_parser_decodes_entities_and_validates_paths() {
        let list_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok&amp;123</NextContinuationToken>
  <Contents>
    <Key>beread/vault/a &amp; b &lt;1&gt;.md</Key>
    <ETag>&quot;abc123&quot;</ETag>
    <Size>42</Size>
  </Contents>
</ListBucketResult>"#;
        let page = parse_list_objects_v2_xml(list_xml);
        assert!(page.is_truncated);
        assert_eq!(page.next_continuation_token.as_deref(), Some("tok&123"));
        assert_eq!(page.objects.len(), 1);
        assert_eq!(page.objects[0].key, "beread/vault/a & b <1>.md");
        assert_eq!(page.objects[0].etag, "abc123");

        // Ensure `&amp;lt;` is NOT double-decoded to `<`.
        assert_eq!(xml_unescape("&amp;lt;tag&amp;gt;"), "&lt;tag&gt;");

        // Path safety checks
        assert!(is_valid_sync_rel_path("notes/hello.md"));
        assert!(is_valid_sync_rel_path("assets/img-1.png"));
        assert!(!is_valid_sync_rel_path("../escape.md"));
        assert!(!is_valid_sync_rel_path("notes/../escape.md"));
        assert!(!is_valid_sync_rel_path("/abs/path.md"));
        assert!(!is_valid_sync_rel_path("win\\path.md"));
        assert!(!is_valid_sync_rel_path("notes/null\0byte.md"));
        assert!(!is_valid_sync_rel_path(".git/config"));
        assert!(!is_valid_sync_rel_path(".beread/state.json"));
        assert!(!is_valid_sync_rel_path("node_modules/pkg/index.js"));
        assert!(!is_valid_sync_rel_path("target/debug/app"));
        assert!(!is_valid_sync_rel_path(".Trash/old.md"));
        assert!(!is_valid_sync_rel_path(".hidden.md"));
        assert!(!is_valid_sync_rel_path("notes/.draft.md.icloud"));
    }

    // ------------------------------------------------------------------------
    // Minimal in-process TCP/HTTP mock S3 server for integration tests
    // ------------------------------------------------------------------------

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum MockConditionalPutMode {
        Supported,
        Reject400NotImplemented,
        Reject501NotImplemented,
    }

    struct MockS3State {
        objects: StdMutex<BTreeMap<String, (Vec<u8>, String)>>,
        content_types: StdMutex<BTreeMap<String, String>>,
        put_count: AtomicUsize,
        conditional_put_count: AtomicUsize,
        get_count: AtomicUsize,
        head_count: AtomicUsize,
        list_count: AtomicUsize,
        simulated_server_offset_secs: AtomicI64,
        skew_rejections: AtomicUsize,
        conditional_put_mode: StdMutex<MockConditionalPutMode>,
    }

    impl MockS3State {
        fn new() -> Self {
            Self {
                objects: StdMutex::new(BTreeMap::new()),
                content_types: StdMutex::new(BTreeMap::new()),
                put_count: AtomicUsize::new(0),
                conditional_put_count: AtomicUsize::new(0),
                get_count: AtomicUsize::new(0),
                head_count: AtomicUsize::new(0),
                list_count: AtomicUsize::new(0),
                simulated_server_offset_secs: AtomicI64::new(0),
                skew_rejections: AtomicUsize::new(0),
                conditional_put_mode: StdMutex::new(MockConditionalPutMode::Supported),
            }
        }
    }

    struct MockS3Server {
        addr: String,
        state: Arc<MockS3State>,
        shutdown: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl MockS3Server {
        fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = format!("127.0.0.1:{}", listener.local_addr().unwrap().port());
            let state = Arc::new(MockS3State::new());
            let shutdown = Arc::new(AtomicBool::new(false));
            let s_clone = Arc::clone(&state);
            let sd_clone = Arc::clone(&shutdown);

            let handle = std::thread::spawn(move || {
                for incoming in listener.incoming() {
                    if sd_clone.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Ok(stream) = incoming {
                        let st = Arc::clone(&s_clone);
                        std::thread::spawn(move || {
                            let _ = handle_mock_s3_conn(stream, &st);
                        });
                    }
                }
            });

            Self {
                addr,
                state,
                shutdown,
                handle: Some(handle),
            }
        }

        fn endpoint(&self) -> String {
            format!("http://{}", self.addr)
        }
    }

    impl Drop for MockS3Server {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::Relaxed);
            let _ = TcpStream::connect(&self.addr);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn xml_escape(s: &str) -> String {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    }

    fn handle_mock_s3_conn(mut stream: TcpStream, state: &MockS3State) -> std::io::Result<()> {
        let mut reader = BufReader::new(stream.try_clone()?);
        let mut request_line = String::new();
        if reader.read_line(&mut request_line)? == 0 {
            return Ok(());
        }
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let raw_target = parts.next().unwrap_or("/");

        let mut content_length: usize = 0;
        let mut content_type: Option<String> = None;
        let mut amz_date: Option<String> = None;
        let mut if_none_match: Option<String> = None;
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line)?;
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse::<usize>().unwrap_or(0);
                } else if k.eq_ignore_ascii_case("content-type") {
                    content_type = Some(v.trim().to_string());
                } else if k.eq_ignore_ascii_case("x-amz-date") {
                    amz_date = Some(v.trim().to_string());
                } else if k.eq_ignore_ascii_case("if-none-match") {
                    if_none_match = Some(v.trim().to_string());
                }
            }
        }

        let mut body = vec![0u8; content_length];
        if content_length > 0 {
            reader.read_exact(&mut body)?;
        }

        // Simulated server clock skew check
        let server_offset = state.simulated_server_offset_secs.load(Ordering::Relaxed);
        if server_offset != 0 {
            let server_now = current_unix_secs() + server_offset;
            if let Some(client_secs) = amz_date.as_deref().and_then(parse_iso8601_utc_secs) {
                if (server_now - client_secs).abs() > CLOCK_SKEW_THRESHOLD_SECS {
                    state.skew_rejections.fetch_add(1, Ordering::Relaxed);
                    let (y, m, d, hh, mm, ss) = unix_secs_to_utc_parts(server_now);
                    let server_iso = format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z");
                    let err_xml = format!(
                        "<Error><Code>RequestTimeTooSkewed</Code><Message>Clock skew</Message><ServerTime>{server_iso}</ServerTime></Error>"
                    );
                    let resp = format!(
                        "HTTP/1.1 403 Forbidden\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_xml}",
                        err_xml.len()
                    );
                    stream.write_all(resp.as_bytes())?;
                    return Ok(());
                }
            }
        }

        let (raw_path, raw_query) = raw_target
            .split_once('?')
            .unwrap_or((raw_target, ""));
        let mut query_map: HashMap<String, String> = HashMap::new();
        for pair in raw_query.split('&').filter(|s| !s.is_empty()) {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            query_map.insert(percent_decode(k), percent_decode(v));
        }

        let trimmed_path = raw_path.trim_start_matches('/');
        let (bucket, raw_key) = match trimmed_path.split_once('/') {
            Some((b, k)) => (percent_decode(b), percent_decode(k)),
            None => (percent_decode(trimmed_path), String::new()),
        };

        // ListBuckets: GET /
        if method == "GET" && bucket.is_empty() {
            let xml = "<ListAllMyBucketsResult><Buckets><Bucket><Name>test-bucket</Name></Bucket></Buckets></ListAllMyBucketsResult>";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                xml.len()
            );
            stream.write_all(resp.as_bytes())?;
            return Ok(());
        }

        // ListObjectsV2: GET /<bucket>?list-type=2
        if method == "GET" && raw_key.is_empty() && query_map.get("list-type").map(String::as_str) == Some("2") {
            state.list_count.fetch_add(1, Ordering::Relaxed);
            let prefix = query_map.get("prefix").cloned().unwrap_or_default();
            let store = state.objects.lock().unwrap();
            let mut contents_xml = String::new();
            for (k, (data, etag)) in store.iter() {
                if k.starts_with(&prefix) {
                    contents_xml.push_str(&format!(
                        "<Contents><Key>{}</Key><ETag>&quot;{}&quot;</ETag><Size>{}</Size></Contents>",
                        xml_escape(k),
                        xml_escape(etag),
                        data.len()
                    ));
                }
            }
            let xml = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><IsTruncated>false</IsTruncated>{contents_xml}</ListBucketResult>"
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                xml.len()
            );
            stream.write_all(resp.as_bytes())?;
            return Ok(());
        }

        match method {
            "PUT" => {
                state.put_count.fetch_add(1, Ordering::Relaxed);
                if if_none_match.as_deref() == Some("*") {
                    state.conditional_put_count.fetch_add(1, Ordering::Relaxed);
                    let mode = *state.conditional_put_mode.lock().unwrap();
                    match mode {
                        MockConditionalPutMode::Supported => {}
                        MockConditionalPutMode::Reject400NotImplemented => {
                            let err_xml = "<Error><Code>NotImplemented</Code><Message>A header you provided implies functionality that is not implemented.</Message></Error>";
                            let resp = format!(
                                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_xml}",
                                err_xml.len()
                            );
                            stream.write_all(resp.as_bytes())?;
                            return Ok(());
                        }
                        MockConditionalPutMode::Reject501NotImplemented => {
                            let err_xml = "<Error><Code>NotImplemented</Code><Message>A header you provided implies functionality that is not implemented.</Message></Error>";
                            let resp = format!(
                                "HTTP/1.1 501 Not Implemented\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_xml}",
                                err_xml.len()
                            );
                            stream.write_all(resp.as_bytes())?;
                            return Ok(());
                        }
                    }
                }
                let etag = sha256_hex(&body)[..32].to_string();
                {
                    let mut objs = state.objects.lock().unwrap();
                    if if_none_match.as_deref() == Some("*") && objs.contains_key(&raw_key) {
                        let err_xml = "<Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>";
                        let resp = format!(
                            "HTTP/1.1 412 Precondition Failed\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_xml}",
                            err_xml.len()
                        );
                        stream.write_all(resp.as_bytes())?;
                        return Ok(());
                    }
                    objs.insert(raw_key.clone(), (body, etag.clone()));
                }
                if let Some(ct) = content_type {
                    state
                        .content_types
                        .lock()
                        .unwrap()
                        .insert(raw_key, ct);
                }
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nETag: \"{etag}\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(resp.as_bytes())?;
            }
            "DELETE" => {
                state.objects.lock().unwrap().remove(&raw_key);
                state.content_types.lock().unwrap().remove(&raw_key);
                stream.write_all(
                    b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )?;
            }
            "HEAD" => {
                state.head_count.fetch_add(1, Ordering::Relaxed);
                let store = state.objects.lock().unwrap();
                if let Some((data, etag)) = store.get(&raw_key) {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nETag: \"{etag}\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    stream.write_all(resp.as_bytes())?;
                } else {
                    stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )?;
                }
            }
            "GET" => {
                state.get_count.fetch_add(1, Ordering::Relaxed);
                let found = state.objects.lock().unwrap().get(&raw_key).cloned();
                if let Some((data, etag)) = found {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nETag: \"{etag}\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    stream.write_all(header.as_bytes())?;
                    stream.write_all(&data)?;
                } else {
                    let err_xml = "<Error><Code>NoSuchKey</Code><Message>Not Found</Message></Error>";
                    let resp = format!(
                        "HTTP/1.1 404 Not Found\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_xml}",
                        err_xml.len()
                    );
                    stream.write_all(resp.as_bytes())?;
                }
            }
            _ => {
                stream.write_all(
                    b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )?;
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn clock_skew_403_auto_retries_against_mock_s3() {
        let server = MockS3Server::start();
        // Simulate server clock 900 seconds ahead of local clock.
        server
            .state
            .simulated_server_offset_secs
            .store(900, Ordering::Relaxed);

        let dir = TempDir::new().unwrap();
        let store_dir = dir.path().join("s3-sync");

        let probe = test_connection_with_store(
            &store_dir,
            None,
            S3VaultConfigInput {
                provider: S3ProviderPreset::Custom,
                endpoint: server.endpoint(),
                region: Some("us-east-1".to_string()),
                bucket: "test-bucket".to_string(),
                prefix: Some("beread/skew-test/".to_string()),
                addressing_style: Some(S3AddressingStyle::Path),
                access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
                secret_access_key: Some("secret-key-for-test".to_string()),
                use_existing_secret: None,
                auto_sync_enabled: None,
                allow_existing_remote_vault: None,
                encryption_mode: None,
                e2ee_passphrase: None,
                e2ee_recovery_key: None,
                remember_device_key: None,
            },
        )
        .await
        .unwrap();

        assert!(probe.ok, "expected clock-skew auto-retry to succeed: {}", probe.message);
        assert!(
            server.state.skew_rejections.load(Ordering::Relaxed) >= 1,
            "expected at least one 403 RequestTimeTooSkewed rejection before retry"
        );
    }

    #[tokio::test]
    async fn two_device_full_sync_zero_put_idle_delete_and_conflict_preservation() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();

        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("vault-a");
        let vault_b = tmp.path().join("vault-b");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();

        let make_cfg = || S3VaultConfigInput {
            provider: S3ProviderPreset::Custom,
            endpoint: server.endpoint(),
            region: Some("us-east-1".to_string()),
            bucket: "test-bucket".to_string(),
            prefix: Some("beread/shared/".to_string()),
            addressing_style: Some(S3AddressingStyle::Path),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
            secret_access_key: Some("secret-key-for-test".to_string()),
            use_existing_secret: None,
            auto_sync_enabled: Some(true),
            allow_existing_remote_vault: Some(true),
            encryption_mode: None,
            e2ee_passphrase: None,
            e2ee_recovery_key: None,
            remember_device_key: None,
        };
        save_vault_config_with_store(&store_a, &canon_a, make_cfg()).unwrap();
        save_vault_config_with_store(&store_b, &canon_b, make_cfg()).unwrap();

        let suppression = SuppressionRegistry::default();

        // 1. Device A creates a note + an asset and syncs.
        std_fs::create_dir_all(canon_a.join("notes")).unwrap();
        std_fs::write(canon_a.join("notes/welcome.md"), "# Hello\n\nFrom A.\n").unwrap();
        std_fs::write(canon_a.join("notes/obsolete.md"), "To be deleted.\n").unwrap();

        let res_a1 = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a1.uploaded_count, 2);
        assert_eq!(res_a1.downloaded_count, 0);
        assert_eq!(res_a1.conflict_count, 0);

        // 2. Device B pulls everything from S3.
        let res_b1 = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b1.downloaded_count, 2);
        assert_eq!(res_b1.uploaded_count, 0);
        assert_eq!(
            std_fs::read_to_string(canon_b.join("notes/welcome.md")).unwrap(),
            "# Hello\n\nFrom A.\n"
        );
        assert_eq!(
            std_fs::read_to_string(canon_b.join("notes/obsolete.md")).unwrap(),
            "To be deleted.\n"
        );

        // 3. Zero-PUT & ETag-cached idle sync on Device B.
        let puts_before_idle = server.state.put_count.load(Ordering::Relaxed);
        let gets_before_idle = server.state.get_count.load(Ordering::Relaxed);
        let res_b_idle = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b_idle.uploaded_count, 0);
        assert_eq!(res_b_idle.downloaded_count, 0);
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed),
            puts_before_idle,
            "idle sync must perform ZERO PUT requests"
        );
        assert_eq!(
            server.state.get_count.load(Ordering::Relaxed),
            gets_before_idle,
            "ETag-cached idle sync must perform ZERO GET requests"
        );

        // 4. Device A deletes `notes/obsolete.md` -> Device B pulls deletion (zero PUTs on pure pull,
        //    and creates a recoverable pre-delete snapshot outside the vault under app data).
        std_fs::remove_file(canon_a.join("notes/obsolete.md")).unwrap();
        let res_a_del = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a_del.deleted_remote_count, 1);

        let puts_before_pull = server.state.put_count.load(Ordering::Relaxed);
        let res_b_del = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b_del.deleted_local_count, 1);
        assert_eq!(res_b_del.deleted_local_paths, vec!["notes/obsolete.md"]);
        assert!(!canon_b.join("notes/obsolete.md").exists());
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed),
            puts_before_pull,
            "pure pull must perform ZERO PUT requests"
        );
        // Verify pre-delete recoverable snapshot stays outside the vault (never in `.beread/snapshots/`)
        assert!(
            !canon_b.join(".beread").exists(),
            "S3 recovery snapshots must not be written inside the vault"
        );
        let snap_dirs_b: Vec<PathBuf> =
            std_fs::read_dir(s3_sync_vault_snapshots_dir(&store_b, &canon_b))
                .unwrap()
                .filter_map(|e| e.ok().map(|x| x.path()))
                .collect();
        assert!(
            snap_dirs_b
                .iter()
                .any(|d| d.join("notes/obsolete.md").is_file()),
            "expected recoverable pre-delete snapshot in app-data s3-sync-snapshots"
        );

        // 5. Concurrent Modify-vs-Modify on `notes/welcome.md`:
        //    NEVER injects conflict markers; preserves both versions side-by-side as `.conflict-*.md`.
        std_fs::write(canon_a.join("notes/welcome.md"), "# Hello\n\nEdited on Device A.\n")
            .unwrap();
        std_fs::write(canon_b.join("notes/welcome.md"), "# Hello\n\nEdited on Device B.\n")
            .unwrap();

        let res_a_edit = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a_edit.uploaded_count, 1);

        let res_b_conflict = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b_conflict.conflict_count, 1);
        assert_eq!(res_b_conflict.conflict_paths.len(), 1);
        let conflict_rel = &res_b_conflict.conflict_paths[0];
        assert!(
            conflict_rel.starts_with("notes/welcome.conflict-") && conflict_rel.ends_with(".md"),
            "unexpected conflict filename: {conflict_rel}"
        );

        let main_text = std_fs::read_to_string(canon_b.join("notes/welcome.md")).unwrap();
        let conflict_text = std_fs::read_to_string(canon_b.join(conflict_rel)).unwrap();
        assert!(!main_text.contains("<<<<<<<"));
        assert!(!conflict_text.contains("<<<<<<<"));
        let mut versions = vec![main_text, conflict_text];
        versions.sort();
        assert_eq!(
            versions,
            vec![
                "# Hello\n\nEdited on Device A.\n".to_string(),
                "# Hello\n\nEdited on Device B.\n".to_string(),
            ]
        );

        // Device A syncs and receives the conflict copy too so both vaults converge cleanly.
        let res_a_converge = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert!(res_a_converge.downloaded_count >= 1);
        assert!(canon_a.join(conflict_rel).exists());
    }

    #[tokio::test]
    async fn simultaneous_dual_manifest_publish_preserves_causal_conflict_and_guards_existing_vault() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();

        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("Notes");
        let vault_b = tmp.path().join("other/Notes");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let suppression = SuppressionRegistry::default();

        let make_shared_cfg = |allow_existing: Option<bool>| S3VaultConfigInput {
            provider: S3ProviderPreset::Custom,
            endpoint: server.endpoint(),
            region: Some("us-east-1".to_string()),
            bucket: "test-bucket".to_string(),
            prefix: Some("beread/team-shared/".to_string()),
            addressing_style: Some(S3AddressingStyle::Path),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
            secret_access_key: Some("secret-key-for-test".to_string()),
            use_existing_secret: None,
            auto_sync_enabled: Some(true),
            allow_existing_remote_vault: allow_existing,
            encryption_mode: None,
            e2ee_passphrase: None,
            e2ee_recovery_key: None,
            remember_device_key: None,
        };

        // Vault A initializes the remote vault.
        verify_and_save_vault_config_with_store(&store_a, &canon_a, make_shared_cfg(None), true)
            .await
            .unwrap();
        std_fs::write(canon_a.join("shared.md"), "Base v0\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        // Finding 7: Connecting Vault B to the already-populated prefix with verify=true
        // MUST require explicit confirmation until `allow_existing_remote_vault = Some(true)`.
        let unconfirmed = verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_shared_cfg(None),
            true,
        )
        .await;
        assert_eq!(
            unconfirmed.unwrap_err().code,
            "EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED"
        );
        verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_shared_cfg(Some(true)),
            true,
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            std_fs::read_to_string(canon_b.join("shared.md")).unwrap(),
            "Base v0\n"
        );

        // Finding 1: Simulate BOTH devices publishing concurrently from `Base v0` before seeing each other!
        let state_a_id = load_local_sync_state(&store_a, &canon_a).unwrap().device_id;
        let manifest_key_a = format!("beread/team-shared/devices/{state_a_id}.json");
        let baseline_manifest_a = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&manifest_key_a)
            .cloned()
            .unwrap();

        std_fs::write(canon_a.join("shared.md"), "Concurrent edit A\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        let published_manifest_a = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&manifest_key_a)
            .cloned()
            .unwrap();

        // Temporarily restore A's baseline manifest so B also sees only `Base v0` when B publishes!
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(manifest_key_a.clone(), baseline_manifest_a);
        std_fs::write(canon_b.join("shared.md"), "Concurrent edit B\n").unwrap();
        sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        // Now restore A's published manifest so BOTH concurrent manifests exist in S3 simultaneously!
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(manifest_key_a.clone(), published_manifest_a);

        // Now Device A syncs (`Local_A == Base_A == "Concurrent edit A\n"`), while Device B's manifest
        // has a higher timestamp. Causal version vectors MUST detect concurrency and preserve a conflict copy!
        let res_a_causal = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            res_a_causal.conflict_count, 1,
            "simultaneous dual-device publish must preserve conflict copy instead of overwriting"
        );
        let conflict_rel = &res_a_causal.conflict_paths[0];
        let mut versions_on_a = vec![
            std_fs::read_to_string(canon_a.join("shared.md")).unwrap(),
            std_fs::read_to_string(canon_a.join(conflict_rel)).unwrap(),
        ];
        versions_on_a.sort();
        assert_eq!(
            versions_on_a,
            vec!["Concurrent edit A\n".to_string(), "Concurrent edit B\n".to_string()]
        );

        // Device B syncs next and converges cleanly without generating a duplicate conflict copy!
        let res_b_converge = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b_converge.conflict_count, 0);
        assert!(canon_b.join(conflict_rel).exists());

        // Finding 4: Corrupting a remote manifest MUST fail closed rather than deleting local files!
        let state_b_id = load_local_sync_state(&store_b, &canon_b).unwrap().device_id;
        let manifest_key_b = format!("beread/team-shared/devices/{state_b_id}.json");
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(manifest_key_b, (b"{not-valid-json".to_vec(), "corrupt-etag".to_string()));
        let corrupt_err = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(corrupt_err.code, "CORRUPT_REMOTE_MANIFEST");
        assert!(canon_a.join("shared.md").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unreadable_or_evicted_files_never_propagate_as_remote_deletions() {
        use std::os::unix::fs::PermissionsExt;

        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let vault_a = tmp.path().join("vault-a");
        std_fs::create_dir_all(&vault_a).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let suppression = SuppressionRegistry::default();

        save_vault_config_with_store(
            &store_a,
            &canon_a,
            S3VaultConfigInput {
                provider: S3ProviderPreset::Custom,
                endpoint: server.endpoint(),
                region: Some("us-east-1".to_string()),
                bucket: "test-bucket".to_string(),
                prefix: Some("beread/scan-safety/".to_string()),
                addressing_style: Some(S3AddressingStyle::Path),
                access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
                secret_access_key: Some("secret-key-for-test".to_string()),
                use_existing_secret: None,
                auto_sync_enabled: Some(true),
                allow_existing_remote_vault: None,
                encryption_mode: None,
                e2ee_passphrase: None,
                e2ee_recovery_key: None,
                remember_device_key: None,
            },
        )
        .unwrap();

        let note_path = canon_a.join("important.md");
        std_fs::write(&note_path, "Do not delete me\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        // Simulate an evicted iCloud placeholder `.important.md.icloud` while `important.md` is absent:
        // must NOT publish a deletion tombstone!
        std_fs::remove_file(&note_path).unwrap();
        let icloud_placeholder = canon_a.join(".important.md.icloud");
        std_fs::write(&icloud_placeholder, b"bplist00").unwrap();
        let res_evicted = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            res_evicted.deleted_remote_count, 0,
            "evicted .icloud placeholder must not propagate as deletion"
        );
        std_fs::remove_file(&icloud_placeholder).unwrap();
        std_fs::write(&note_path, "Do not delete me\n").unwrap();

        // Simulate transient chmod 0000 unreadable file (when not running as root): must abort scan!
        if unsafe { libc::geteuid() } != 0 {
            std_fs::set_permissions(&note_path, std_fs::Permissions::from_mode(0o000)).unwrap();
            let scan_res = sync_vault_with_store(&store_a, &canon_a, &suppression, None).await;
            std_fs::set_permissions(&note_path, std_fs::Permissions::from_mode(0o644)).unwrap();
            assert!(
                scan_res.is_err(),
                "unreadable tracked file must abort sync instead of publishing deletion"
            );
        }
    }

    #[tokio::test]
    async fn incremental_single_note_push_takes_three_requests_with_zero_heads() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let vault_a = tmp.path().join("vault-a");
        std_fs::create_dir_all(&vault_a).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let suppression = SuppressionRegistry::default();

        save_vault_config_with_store(
            &store_a,
            &canon_a,
            S3VaultConfigInput {
                provider: S3ProviderPreset::Custom,
                endpoint: server.endpoint(),
                region: Some("us-east-1".to_string()),
                bucket: "test-bucket".to_string(),
                prefix: Some("beread/fast-push/".to_string()),
                addressing_style: Some(S3AddressingStyle::Path),
                access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
                secret_access_key: Some("secret-key-for-test".to_string()),
                use_existing_secret: None,
                auto_sync_enabled: Some(true),
                allow_existing_remote_vault: Some(true),
                encryption_mode: None,
                e2ee_passphrase: None,
                e2ee_recovery_key: None,
                remember_device_key: None,
            },
        )
        .unwrap();

        std_fs::create_dir_all(canon_a.join("notes")).unwrap();
        std_fs::write(canon_a.join("notes/doc.md"), "# Initial\n").unwrap();
        let res1 = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res1.uploaded_count, 1);

        // Incremental 1-note edit (<= 64 KiB) after initial sync:
        // must take ONLY 3 HTTP requests total (1 ListObjectsV2 + 1 PUT blob + 1 PUT device manifest) and 0 HEADs.
        std_fs::write(canon_a.join("notes/doc.md"), "# Initial\n\nEdited paragraph.\n").unwrap();
        let lists_before = server.state.list_count.load(Ordering::Relaxed);
        let gets_before = server.state.get_count.load(Ordering::Relaxed);
        let heads_before = server.state.head_count.load(Ordering::Relaxed);
        let puts_before = server.state.put_count.load(Ordering::Relaxed);

        let res2 = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res2.uploaded_count, 1);
        assert_eq!(
            server.state.list_count.load(Ordering::Relaxed) - lists_before,
            1,
            "incremental push must issue exactly 1 ListObjectsV2"
        );
        assert_eq!(
            server.state.get_count.load(Ordering::Relaxed) - gets_before,
            0,
            "ETag-cached incremental push must issue 0 GET requests"
        );
        assert_eq!(
            server.state.head_count.load(Ordering::Relaxed) - heads_before,
            0,
            "<= 64 KiB incremental push must issue 0 HEAD requests"
        );
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed) - puts_before,
            2,
            "incremental push must issue exactly 2 PUTs (1 blob + 1 device manifest)"
        );

        // Large blobs (> 64 KiB) still execute HEAD-before-PUT deduplication.
        std_fs::create_dir_all(canon_a.join("assets")).unwrap();
        std_fs::write(
            canon_a.join("assets/large.bin"),
            vec![b'x'; DIRECT_PUT_MAX_BYTES + 1024],
        )
        .unwrap();
        let heads_before_large = server.state.head_count.load(Ordering::Relaxed);
        let puts_before_large = server.state.put_count.load(Ordering::Relaxed);
        let res3 = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res3.uploaded_count, 1);
        assert_eq!(
            server.state.head_count.load(Ordering::Relaxed) - heads_before_large,
            1,
            "> 64 KiB blob upload must keep HEAD-before-PUT deduplication"
        );
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed) - puts_before_large,
            2
        );
    }

    #[test]
    fn stat_cache_reuses_hash_past_racily_clean_window_and_invalidates_on_change() {
        let tmp = TempDir::new().unwrap();
        let vault_dir = tmp.path().join("vault");
        std_fs::create_dir_all(vault_dir.join("notes")).unwrap();
        let canon = std_fs::canonicalize(&vault_dir).unwrap();

        let note_path = canon.join("notes/cached.md");
        let initial_bytes = b"actual disk content\n";
        std_fs::write(&note_path, initial_bytes).unwrap();
        let real_sha = sha256_hex(initial_bytes);

        let meta = std_fs::metadata(&note_path).unwrap();
        let size = meta.len();
        let mtime = system_time_to_ms(meta.modified().unwrap()).unwrap();
        assert!(mtime > 0);
        let baseline_ms = extract_strong_file_metadata(&meta)
            .map(|s| mtime.max(s.ctime_ms))
            .unwrap_or(mtime);

        let sentinel_sha = "a".repeat(64);
        assert_ne!(sentinel_sha, real_sha);

        let mut prev_cache = BTreeMap::new();
        prev_cache.insert(
            "notes/cached.md".to_string(),
            build_cached_file_stat(&meta, size, mtime, sentinel_sha.clone()),
        );

        // Within the 2-second racily-clean window: must re-read disk and ignore cached sentinel.
        let scan_racy = scan_local_vault(&canon, &prev_cache, baseline_ms + 500).unwrap();
        assert_eq!(
            scan_racy.files["notes/cached.md"].sha256, real_sha,
            "files modified within 2s must bypass stat_cache (racily-clean guard)"
        );

        // Past the 2-second window with matching strong metadata:
        // on Unix must reuse cached SHA-256 without reading disk; on non-Unix must re-hash.
        let scan_hit = scan_local_vault(&canon, &prev_cache, baseline_ms + 2_500).unwrap();
        #[cfg(unix)]
        {
            assert_eq!(
                scan_hit.files["notes/cached.md"].sha256, sentinel_sha,
                "files older than 2s with matching strong metadata must reuse stat_cache"
            );
            assert_eq!(scan_hit.stat_cache["notes/cached.md"].sha256, sentinel_sha);
        }
        #[cfg(not(unix))]
        {
            assert_eq!(
                scan_hit.files["notes/cached.md"].sha256, real_sha,
                "non-Unix platforms without strong metadata must always re-hash"
            );
        }

        // Legacy cache entry lacking Unix inode/ctime fields must fail closed and re-hash.
        let mut legacy_cache = BTreeMap::new();
        legacy_cache.insert(
            "notes/cached.md".to_string(),
            CachedFileStat {
                size,
                modified_ms: mtime,
                sha256: sentinel_sha.clone(),
                dev: None,
                ino: None,
                mtime_nsec: None,
                ctime_sec: None,
                ctime_nsec: None,
            },
        );
        let scan_legacy = scan_local_vault(&canon, &legacy_cache, baseline_ms + 5_000).unwrap();
        assert_eq!(
            scan_legacy.files["notes/cached.md"].sha256, real_sha,
            "legacy stat_cache entry without strong metadata must re-hash"
        );

        // Changing content/size invalidates the cache and triggers re-hashing.
        let updated_bytes = b"updated longer content!\n";
        std_fs::write(&note_path, updated_bytes).unwrap();
        let updated_sha = sha256_hex(updated_bytes);
        let scan_size_changed = scan_local_vault(&canon, &prev_cache, baseline_ms + 5_000).unwrap();
        assert_eq!(
            scan_size_changed.files["notes/cached.md"].sha256, updated_sha,
            "size change must invalidate stat_cache and re-hash"
        );

        // Mismatched mtime with matching size also invalidates the cache and triggers re-hashing.
        let new_meta = std_fs::metadata(&note_path).unwrap();
        let new_mtime = system_time_to_ms(new_meta.modified().unwrap()).unwrap();
        let new_baseline_ms = extract_strong_file_metadata(&new_meta)
            .map(|s| new_mtime.max(s.ctime_ms))
            .unwrap_or(new_mtime);
        let mut stale_mtime_cache = BTreeMap::new();
        stale_mtime_cache.insert(
            "notes/cached.md".to_string(),
            build_cached_file_stat(
                &new_meta,
                new_meta.len(),
                new_mtime.saturating_sub(1_000),
                sentinel_sha,
            ),
        );
        let scan_mtime_changed =
            scan_local_vault(&canon, &stale_mtime_cache, new_baseline_ms + 5_000).unwrap();
        assert_eq!(
            scan_mtime_changed.files["notes/cached.md"].sha256, updated_sha,
            "mtime change must invalidate stat_cache and re-hash"
        );
    }

    #[tokio::test]
    async fn preserved_mtime_same_length_external_edit_detected_and_uploaded() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("vault-a");
        let vault_b = tmp.path().join("vault-b");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let suppression = SuppressionRegistry::default();

        let make_cfg = || S3VaultConfigInput {
            provider: S3ProviderPreset::Custom,
            endpoint: server.endpoint(),
            region: Some("us-east-1".to_string()),
            bucket: "test-bucket".to_string(),
            prefix: Some("beread/preserved-mtime/".to_string()),
            addressing_style: Some(S3AddressingStyle::Path),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
            secret_access_key: Some("secret-key-for-test".to_string()),
            use_existing_secret: None,
            auto_sync_enabled: Some(true),
            allow_existing_remote_vault: Some(true),
            encryption_mode: None,
            e2ee_passphrase: None,
            e2ee_recovery_key: None,
            remember_device_key: None,
        };
        save_vault_config_with_store(&store_a, &canon_a, make_cfg()).unwrap();
        save_vault_config_with_store(&store_b, &canon_b, make_cfg()).unwrap();

        std_fs::create_dir_all(canon_a.join("notes")).unwrap();
        let note_path = canon_a.join("notes/preserved.md");
        let v1_bytes = b"exact-same-len-01\n";
        let v2_bytes = b"exact-same-len-02\n";
        assert_eq!(v1_bytes.len(), v2_bytes.len());
        let old_mtime = UNIX_EPOCH + Duration::from_secs(1_700_000_000);

        std_fs::write(&note_path, v1_bytes).unwrap();
        OpenOptions::new()
            .write(true)
            .open(&note_path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        let meta_before = std_fs::metadata(&note_path).unwrap();

        let res_a1 = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a1.uploaded_count, 1);

        let state_a = load_local_sync_state(&store_a, &canon_a).unwrap();
        let cached_entry = &state_a.stat_cache["notes/preserved.md"];
        assert_eq!(cached_entry.sha256, sha256_hex(v1_bytes));
        #[cfg(unix)]
        {
            assert!(cached_entry.dev.is_some());
            assert!(cached_entry.ino.is_some());
            assert!(cached_entry.mtime_nsec.is_some());
            assert!(cached_entry.ctime_sec.is_some());
            assert!(cached_entry.ctime_nsec.is_some());
        }

        // Ensure kernel ctime advances before the external preserved-mtime edit.
        std::thread::sleep(Duration::from_millis(15));

        std_fs::write(&note_path, v2_bytes).unwrap();
        OpenOptions::new()
            .write(true)
            .open(&note_path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        let meta_after = std_fs::metadata(&note_path).unwrap();
        assert_eq!(meta_after.len(), meta_before.len());
        assert_eq!(
            system_time_to_ms(meta_after.modified().unwrap()),
            system_time_to_ms(meta_before.modified().unwrap())
        );

        // Even well past the 2-second racily-clean window, scan_local_vault must detect the
        // ctime/ino mismatch and re-hash the updated bytes.
        let future_scan =
            scan_local_vault(&canon_a, &state_a.stat_cache, current_unix_ms() + 60_000).unwrap();
        assert_eq!(
            future_scan.files["notes/preserved.md"].sha256,
            sha256_hex(v2_bytes),
            "preserved-mtime same-length edit must invalidate stat_cache via ctime/ino mismatch"
        );

        let res_a2 = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            res_a2.uploaded_count, 1,
            "sync_vault must rehash and upload preserved-mtime same-length edit"
        );

        let res_b = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b.downloaded_count, 1);
        assert_eq!(std_fs::read(canon_b.join("notes/preserved.md")).unwrap(), v2_bytes);
        assert_eq!(
            res_b.modified_local_shas.get("notes/preserved.md").map(String::as_str),
            Some(sha256_hex(v2_bytes).as_str())
        );
    }

    #[tokio::test]
    async fn multi_blob_pull_uses_spool_exposes_modified_shas_and_cleans_up() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("vault-a");
        let vault_b = tmp.path().join("vault-b");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let suppression = SuppressionRegistry::default();

        let make_cfg = || S3VaultConfigInput {
            provider: S3ProviderPreset::Custom,
            endpoint: server.endpoint(),
            region: Some("us-east-1".to_string()),
            bucket: "test-bucket".to_string(),
            prefix: Some("beread/spool-pull/".to_string()),
            addressing_style: Some(S3AddressingStyle::Path),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
            secret_access_key: Some("secret-key-for-test".to_string()),
            use_existing_secret: None,
            auto_sync_enabled: Some(true),
            allow_existing_remote_vault: Some(true),
            encryption_mode: None,
            e2ee_passphrase: None,
            e2ee_recovery_key: None,
            remember_device_key: None,
        };
        save_vault_config_with_store(&store_a, &canon_a, make_cfg()).unwrap();
        save_vault_config_with_store(&store_b, &canon_b, make_cfg()).unwrap();

        std_fs::create_dir_all(canon_a.join("notes")).unwrap();
        std_fs::create_dir_all(canon_a.join("assets")).unwrap();
        for i in 0..10usize {
            std_fs::write(
                canon_a.join(format!("notes/doc-{i:02}.md")),
                format!("# Document {i}\n\nSpooled pull payload {i}.\n"),
            )
            .unwrap();
        }
        let shared_note = "# Shared Spooled Note\n\nDeduplicated content.\n";
        std_fs::write(canon_a.join("notes/dup-a.md"), shared_note).unwrap();
        std_fs::write(canon_a.join("notes/dup-b.md"), shared_note).unwrap();
        let large_asset = vec![0x5Au8; DIRECT_PUT_MAX_BYTES + 2048];
        std_fs::write(canon_a.join("assets/photo.bin"), &large_asset).unwrap();
        let small_asset = vec![0xA5u8; 4096];
        std_fs::write(canon_a.join("assets/icon.bin"), &small_asset).unwrap();

        let res_a = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a.uploaded_count, 14);

        let res_b = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b.downloaded_count, 14);
        assert_eq!(res_b.uploaded_count, 0);
        assert_eq!(res_b.modified_local_paths.len(), 14);
        assert_eq!(res_b.modified_local_shas.len(), 14);

        for rel_path in &res_b.modified_local_paths {
            let expected_bytes = std_fs::read(canon_a.join(rel_path)).unwrap();
            let actual_bytes = std_fs::read(canon_b.join(rel_path)).unwrap();
            assert_eq!(actual_bytes, expected_bytes, "mismatch for {rel_path}");
            assert_eq!(
                res_b.modified_local_shas.get(rel_path),
                Some(&sha256_hex(&actual_bytes)),
                "modified_local_shas must record exact SHA-256 written for {rel_path}"
            );
        }

        let assert_no_residual_spool_dirs = |store: &Path| {
            let spool_root = store.join("spool");
            if spool_root.exists() {
                let residual: Vec<String> = std_fs::read_dir(&spool_root)
                    .unwrap()
                    .filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|name| name.starts_with("pull-"))
                    .collect();
                assert!(
                    residual.is_empty(),
                    "expected zero residual pull-* spool directories, found: {residual:?}"
                );
            }
        };
        assert_no_residual_spool_dirs(&store_b);

        // Also exercise Branch 4 conflict reconciliation through DownloadedBlobSpool and verify
        // modified_local_shas + spool cleanup.
        std_fs::write(canon_a.join("notes/doc-00.md"), "# Document 0\n\nEdit A.\n").unwrap();
        std_fs::write(canon_b.join("notes/doc-00.md"), "# Document 0\n\nEdit B.\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        let res_b_conflict = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b_conflict.conflict_count, 1);
        assert!(!res_b_conflict.modified_local_paths.is_empty());
        for rel_path in &res_b_conflict.modified_local_paths {
            let disk_sha = sha256_hex(&std_fs::read(canon_b.join(rel_path)).unwrap());
            assert_eq!(
                res_b_conflict.modified_local_shas.get(rel_path),
                Some(&disk_sha),
                "Branch 4 must record exact written SHA-256 for {rel_path}"
            );
        }
        assert_no_residual_spool_dirs(&store_b);

        // Direct unit verification of DownloadedBlobSpool invariants (idempotent write, tamper detection, RAII drop).
        let spool = DownloadedBlobSpool::new(&store_b).unwrap();
        let spool_dir = spool.dir.clone();
        assert!(spool_dir.is_dir());
        assert!(spool_dir
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("pull-"));
        let sample_bytes = b"spooled verification payload";
        let sample_sha = sha256_hex(sample_bytes);
        spool.write_verified_blob(&sample_sha, sample_bytes).unwrap();
        spool.write_verified_blob(&sample_sha, sample_bytes).unwrap();
        assert_eq!(spool.read_verified_blob(&sample_sha).unwrap(), sample_bytes);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std_fs::metadata(&spool_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = std_fs::metadata(spool_dir.join(&sample_sha))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }
        assert_eq!(
            spool.write_verified_blob("../escape", sample_bytes).unwrap_err().code,
            "INVALID_BLOB_HASH"
        );
        std_fs::write(spool_dir.join(&sample_sha), b"tampered bytes").unwrap();
        assert_eq!(
            spool.read_verified_blob(&sample_sha).unwrap_err().code,
            "BLOB_HASH_MISMATCH"
        );
        drop(spool);
        assert!(!spool_dir.exists(), "Drop must remove pull-* spool directory");
        assert_no_residual_spool_dirs(&store_b);
    }

    #[tokio::test]
    async fn parallel_batch_transfer_deduplicates_identical_blobs_across_two_devices() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("vault-a");
        let vault_b = tmp.path().join("vault-b");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let suppression = SuppressionRegistry::default();

        let make_cfg = || S3VaultConfigInput {
            provider: S3ProviderPreset::Custom,
            endpoint: server.endpoint(),
            region: Some("us-east-1".to_string()),
            bucket: "test-bucket".to_string(),
            prefix: Some("beread/batch-parallel/".to_string()),
            addressing_style: Some(S3AddressingStyle::Path),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
            secret_access_key: Some("secret-key-for-test".to_string()),
            use_existing_secret: None,
            auto_sync_enabled: Some(true),
            allow_existing_remote_vault: Some(true),
            encryption_mode: None,
            e2ee_passphrase: None,
            e2ee_recovery_key: None,
            remember_device_key: None,
        };
        save_vault_config_with_store(&store_a, &canon_a, make_cfg()).unwrap();
        save_vault_config_with_store(&store_b, &canon_b, make_cfg()).unwrap();

        // Create 20 files on Device A: 16 unique + 4 sharing identical content (17 distinct SHA-256 digests).
        std_fs::create_dir_all(canon_a.join("notes")).unwrap();
        for i in 0..16usize {
            std_fs::write(
                canon_a.join(format!("notes/unique-{i:02}.md")),
                format!("# Note {i}\n\nUnique body {i}.\n"),
            )
            .unwrap();
        }
        let shared_body = "# Shared Template\n\nIdentical body across 4 notes.\n";
        for i in 0..4usize {
            std_fs::write(canon_a.join(format!("notes/shared-{i}.md")), shared_body).unwrap();
        }

        let puts_before_a = server.state.put_count.load(Ordering::Relaxed);
        let heads_before_a = server.state.head_count.load(Ordering::Relaxed);
        let res_a = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a.uploaded_count, 20);
        assert_eq!(
            server.state.head_count.load(Ordering::Relaxed) - heads_before_a,
            0,
            "all <= 64 KiB batch uploads must bypass HEAD"
        );
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed) - puts_before_a,
            19,
            "expected 17 deduplicated blob PUTs + 1 beread-vault.json PUT + 1 device manifest PUT"
        );

        // Device B pulls all 20 files concurrently and deduplicates identical content hashes to 17 blob GETs.
        let gets_before_b = server.state.get_count.load(Ordering::Relaxed);
        let res_b = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b.downloaded_count, 20);
        assert_eq!(res_b.uploaded_count, 0);
        assert_eq!(
            server.state.get_count.load(Ordering::Relaxed) - gets_before_b,
            19,
            "expected 1 device manifest GET + 17 deduplicated blob GETs + 1 beread-vault.json GET"
        );

        for i in 0..16usize {
            assert_eq!(
                std_fs::read_to_string(canon_b.join(format!("notes/unique-{i:02}.md"))).unwrap(),
                format!("# Note {i}\n\nUnique body {i}.\n")
            );
        }
        for i in 0..4usize {
            assert_eq!(
                std_fs::read_to_string(canon_b.join(format!("notes/shared-{i}.md"))).unwrap(),
                shared_body
            );
        }

        // Verify post-download stat_cache was populated for all 20 downloaded files.
        let state_b = load_local_sync_state(&store_b, &canon_b).unwrap();
        assert_eq!(state_b.stat_cache.len(), 20);
        assert_eq!(
            state_b.stat_cache["notes/shared-0.md"].sha256,
            sha256_hex(shared_body.as_bytes())
        );
        assert_eq!(
            state_b.stat_cache["notes/unique-00.md"].sha256,
            sha256_hex(b"# Note 0\n\nUnique body 0.\n")
        );
    }

    // ------------------------------------------------------------------------
    // S3 Sync v2 End-to-End Encryption Integration Tests
    // ------------------------------------------------------------------------

    fn make_test_e2ee_input(
        endpoint: &str,
        prefix: &str,
        mode: S3EncryptionMode,
        passphrase: Option<&str>,
        recovery_key: Option<&str>,
        allow_existing: Option<bool>,
        remember_device_key: Option<bool>,
    ) -> S3VaultConfigInput {
        S3VaultConfigInput {
            provider: S3ProviderPreset::Custom,
            endpoint: endpoint.to_string(),
            region: Some("us-east-1".to_string()),
            bucket: "test-bucket".to_string(),
            prefix: Some(prefix.to_string()),
            addressing_style: Some(S3AddressingStyle::Path),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".to_string(),
            secret_access_key: Some("secret-key-for-test".to_string()),
            use_existing_secret: None,
            auto_sync_enabled: Some(true),
            allow_existing_remote_vault: allow_existing,
            encryption_mode: Some(mode),
            e2ee_passphrase: passphrase.map(ToOwned::to_owned),
            e2ee_recovery_key: recovery_key.map(ToOwned::to_owned),
            remember_device_key,
        }
    }

    #[tokio::test]
    async fn e2ee_two_device_full_sync_hides_plaintext_and_uses_octet_stream() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("SecretVaultA");
        let vault_b = tmp.path().join("SecretVaultB");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let suppression = SuppressionRegistry::default();

        let prefix = "beread/e2ee-two-dev/";
        let passphrase = "correct-horse-battery-staple";

        // 1. Device A initializes a brand new E2EE v2 vault -> receives one-time recovery key.
        let view_a = verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        assert_eq!(view_a.encryption_mode, S3EncryptionMode::E2ee);
        assert!(view_a.e2ee_unlocked);
        assert!(view_a.remember_device_key);
        let rk = view_a
            .generated_recovery_key
            .clone()
            .expect("first E2EE initialization must return generated_recovery_key");
        assert!(rk.starts_with(crate::s3_crypto::RECOVERY_KEY_PREFIX));

        // Subsequent config reads must NEVER re-expose generated_recovery_key.
        let reread_a = build_vault_config_view(&store_a, &canon_a).unwrap();
        assert!(reread_a.generated_recovery_key.is_none());
        assert!(reread_a.e2ee_unlocked);

        // 2. Device A writes secret Markdown note and >64 KiB binary asset and pushes.
        std_fs::create_dir_all(canon_a.join("diary")).unwrap();
        std_fs::create_dir_all(canon_a.join("assets")).unwrap();
        let secret_note = "# Top Secret Plan\n\nClassified needle: ZEBRA-OMEGA-9981.\n";
        std_fs::write(canon_a.join("diary/secret-diary.md"), secret_note).unwrap();
        let large_asset = vec![0x42u8; DIRECT_PUT_MAX_BYTES + 4096];
        std_fs::write(canon_a.join("assets/large-secret.bin"), &large_asset).unwrap();

        let res_a1 = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a1.uploaded_count, 2);
        assert_eq!(res_a1.downloaded_count, 0);

        // 3. Zero-knowledge bucket inspection: NO plaintext filenames, NO plaintext content,
        //    NO plaintext vault name, and every blob uses `application/octet-stream`.
        {
            let objects = server.state.objects.lock().unwrap();
            let content_types = server.state.content_types.lock().unwrap();
            assert!(objects.contains_key(&passphrase_key_envelope_key(prefix)));
            assert!(objects.contains_key(&recovery_key_envelope_key(prefix)));
            assert!(objects.contains_key(&vault_meta_key(prefix)));

            let mut blob_count = 0usize;
            for (key, (bytes, _)) in objects.iter() {
                assert!(
                    !key.contains("secret-diary") && !key.contains("large-secret"),
                    "bucket object key must not leak plaintext filename: {key}"
                );
                let lossy = String::from_utf8_lossy(bytes);
                assert!(
                    !lossy.contains("ZEBRA-OMEGA-9981")
                        && !lossy.contains("secret-diary.md")
                        && !lossy.contains("SecretVaultA"),
                    "bucket object {key} leaked plaintext metadata or content"
                );
                if key.starts_with(&format!("{prefix}blobs/")) {
                    blob_count += 1;
                    assert_eq!(
                        content_types.get(key).map(String::as_str),
                        Some("application/octet-stream"),
                        "encrypted blob {key} must be uploaded as application/octet-stream"
                    );
                }
            }
            assert_eq!(blob_count, 2);
        }

        // 4. Device B probes without passphrase -> ok=true, E2eeV2, passphrase_verified=None.
        let probe_no_pp = test_connection_with_store(
            &store_b,
            Some(&canon_b),
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                None,
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(probe_no_pp.ok);
        assert_eq!(probe_no_pp.remote_encryption, S3RemoteEncryptionState::E2eeV2);
        assert_eq!(probe_no_pp.passphrase_verified, None);
        assert!(probe_no_pp.existing_vault_name.is_none());

        // Device B probes with wrong passphrase -> ok=false, passphrase_verified=Some(false).
        let probe_wrong_pp = test_connection_with_store(
            &store_b,
            Some(&canon_b),
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some("wrong-passphrase-123"),
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(!probe_wrong_pp.ok);
        assert_eq!(
            probe_wrong_pp.remote_encryption,
            S3RemoteEncryptionState::E2eeV2
        );
        assert_eq!(probe_wrong_pp.passphrase_verified, Some(false));

        // Device B probes with correct passphrase -> decrypts vault name & remote file count!
        let probe_ok = test_connection_with_store(
            &store_b,
            Some(&canon_b),
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(probe_ok.ok);
        assert_eq!(probe_ok.remote_encryption, S3RemoteEncryptionState::E2eeV2);
        assert_eq!(probe_ok.passphrase_verified, Some(true));
        assert_eq!(
            probe_ok.existing_vault_name.as_deref(),
            Some("SecretVaultA")
        );
        assert_eq!(probe_ok.remote_file_count, 2);

        // Standard mode against E2EE v2 remote must be rejected with E2EE_MODE_MISMATCH.
        let mismatch = verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                Some(true),
                None,
            ),
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(mismatch.code, "E2EE_MODE_MISMATCH");

        // Joining existing E2EE vault without confirmation requires EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED.
        let need_confirm = verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(need_confirm.code, "EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED");

        // Confirmed join on Device B succeeds with generated_recovery_key=None.
        let view_b = verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                Some(true),
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        assert_eq!(view_b.encryption_mode, S3EncryptionMode::E2ee);
        assert!(view_b.e2ee_unlocked);
        assert!(view_b.generated_recovery_key.is_none());
        assert_eq!(view_b.vault_id, view_a.vault_id);

        // 5. Device B pulls & decrypts everything cleanly.
        let res_b1 = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b1.downloaded_count, 2);
        assert_eq!(res_b1.uploaded_count, 0);
        assert_eq!(
            std_fs::read_to_string(canon_b.join("diary/secret-diary.md")).unwrap(),
            secret_note
        );
        assert_eq!(
            std_fs::read(canon_b.join("assets/large-secret.bin")).unwrap(),
            large_asset
        );

        // 6. Idle sync on Device B performs zero PUTs.
        let puts_before_idle = server.state.put_count.load(Ordering::Relaxed);
        let res_b_idle = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b_idle.uploaded_count, 0);
        assert_eq!(res_b_idle.downloaded_count, 0);
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed),
            puts_before_idle,
            "E2EE idle sync must issue zero PUTs"
        );

        // 7. Device B edits note -> Device A pulls updated decrypted content.
        let updated_note = "# Top Secret Plan\n\nUpdated from Device B.\n";
        std_fs::write(canon_b.join("diary/secret-diary.md"), updated_note).unwrap();
        let res_b_push = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b_push.uploaded_count, 1);

        let res_a_pull = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_a_pull.downloaded_count, 1);
        assert_eq!(
            std_fs::read_to_string(canon_a.join("diary/secret-diary.md")).unwrap(),
            updated_note
        );
    }

    #[tokio::test]
    async fn e2ee_lock_unlock_passphrase_change_zero_reupload_and_recovery_reset() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let vault_a = tmp.path().join("VaultLock");
        std_fs::create_dir_all(&vault_a).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let suppression = SuppressionRegistry::default();

        let prefix = "beread/e2ee-lock/";
        let pass1 = "initial-passphrase-1";
        let pass2 = "rotated-passphrase-2";
        let pass3 = "recovered-passphrase-3";

        let init_view = verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some(pass1),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        let recovery_key = init_view.generated_recovery_key.clone().unwrap();

        std_fs::write(canon_a.join("note.md"), "Private content\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dk_mode = std_fs::metadata(device_key_path(&store_a))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let ks_mode = std_fs::metadata(keystore_path(&store_a))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dk_mode, 0o600);
            assert_eq!(ks_mode, 0o600);
        }

        // Simulate app restart (clear in-memory cache only): persisted keystore auto-unlocks silently!
        let vault_key = canon_a.to_string_lossy().into_owned();
        remove_cached_vmk_in_memory(&store_a, &vault_key);
        assert!(has_local_vmk(&store_a, &vault_key));
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        // Explicit lock clears BOTH memory and keystore.json; sync fails closed with E2EE_KEY_LOCKED.
        let locked_view = lock_e2ee_vault_with_store(&store_a, &canon_a).unwrap();
        assert!(!locked_view.e2ee_unlocked);
        let locked_err = sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(locked_err.code, "E2EE_KEY_LOCKED");

        // Wrong passphrase unlock fails with E2EE_AUTH_FAILED.
        let wrong_unlock = unlock_e2ee_vault_with_store(
            &store_a,
            &canon_a,
            Some("totally-wrong-pass".to_string()),
            None,
            Some(true),
        )
        .await
        .unwrap_err();
        assert_eq!(wrong_unlock.code, "E2EE_AUTH_FAILED");

        // Correct passphrase unlocks again.
        let unlocked = unlock_e2ee_vault_with_store(
            &store_a,
            &canon_a,
            Some(pass1.to_string()),
            None,
            Some(true),
        )
        .await
        .unwrap();
        assert!(unlocked.e2ee_unlocked);

        // Change passphrase: MUST issue ONLY 1 PUT (`keys/passphrase.json`) and ZERO blob re-uploads!
        let puts_before_change = server.state.put_count.load(Ordering::Relaxed);
        change_e2ee_passphrase_with_store(
            &store_a,
            &canon_a,
            Some(pass1.to_string()),
            None,
            pass2,
        )
        .await
        .unwrap();
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed) - puts_before_change,
            1,
            "changing E2EE passphrase must only PUT keys/passphrase.json with zero blob re-uploads"
        );

        // Lock -> old passphrase rejected -> new passphrase works!
        lock_e2ee_vault_with_store(&store_a, &canon_a).unwrap();
        assert_eq!(
            unlock_e2ee_vault_with_store(
                &store_a,
                &canon_a,
                Some(pass1.to_string()),
                None,
                Some(false),
            )
            .await
            .unwrap_err()
            .code,
            "E2EE_AUTH_FAILED"
        );
        let unlocked_new = unlock_e2ee_vault_with_store(
            &store_a,
            &canon_a,
            Some(pass2.to_string()),
            None,
            Some(false),
        )
        .await
        .unwrap();
        assert!(unlocked_new.e2ee_unlocked);
        assert!(!unlocked_new.remember_device_key);

        // With remember_device_key == false, clearing in-memory cache leaves vault locked.
        remove_cached_vmk_in_memory(&store_a, &vault_key);
        assert!(!has_local_vmk(&store_a, &vault_key));

        // Recovery key remains valid after passphrase change and can reset passphrase to pass3!
        let puts_before_reset = server.state.put_count.load(Ordering::Relaxed);
        change_e2ee_passphrase_with_store(
            &store_a,
            &canon_a,
            None,
            Some(recovery_key.clone()),
            pass3,
        )
        .await
        .unwrap();
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed) - puts_before_reset,
            1
        );

        lock_e2ee_vault_with_store(&store_a, &canon_a).unwrap();
        let unlocked_recovered = unlock_e2ee_vault_with_store(
            &store_a,
            &canon_a,
            Some(pass3.to_string()),
            None,
            Some(true),
        )
        .await
        .unwrap();
        assert!(unlocked_recovered.e2ee_unlocked);
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        // Deleting config clears both memory cache and keystore entry.
        delete_vault_config_with_store(&store_a, &canon_a).unwrap();
        assert!(!has_local_vmk(&store_a, &vault_key));
    }

    #[tokio::test]
    async fn e2ee_tamper_downgrade_rollback_and_v1_client_fail_closed() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let store_v1 = tmp.path().join("store-v1");
        let vault_a = tmp.path().join("VaultA");
        let vault_b = tmp.path().join("VaultB");
        let vault_v1 = tmp.path().join("VaultV1");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        std_fs::create_dir_all(&vault_v1).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let canon_v1 = std_fs::canonicalize(&vault_v1).unwrap();
        let suppression = SuppressionRegistry::default();

        let prefix = "beread/e2ee-security/";
        let passphrase = "security-test-passphrase";

        verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_a.join("doc.md"), "Version 1\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        // 1. Old v1 (Standard) client pointing to a v2 E2EE bucket MUST fail closed with UNSUPPORTED_SYNC_SCHEMA!
        save_vault_config_with_store(
            &store_v1,
            &canon_v1,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                Some(true),
                None,
            ),
        )
        .unwrap();
        let v1_err = sync_vault_with_store(&store_v1, &canon_v1, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(v1_err.code, "UNSUPPORTED_SYNC_SCHEMA");

        // Join Device B cleanly.
        verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_test_e2ee_input(
                &server.endpoint(),
                prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                Some(true),
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();

        let state_a_id = load_local_sync_state(&store_a, &canon_a).unwrap().device_id;
        let manifest_key_a = device_manifest_key(prefix, &state_a_id);
        let manifest_t1 = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&manifest_key_a)
            .cloned()
            .unwrap();

        // 2. Device A publishes Version 2; tamper the newly uploaded blob ciphertext -> E2EE_TAMPER_DETECTED!
        std_fs::write(canon_a.join("doc.md"), "Version 2 fresh content\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        let v2_sha = sha256_hex(b"Version 2 fresh content\n");
        let vmk_a = load_local_vmk(&store_a, &canon_a.to_string_lossy())
            .unwrap()
            .unwrap();
        let vid = load_local_sync_state(&store_a, &canon_a)
            .unwrap()
            .bound_remote_vault_id
            .unwrap();
        let keys = derive_vault_keys(&vmk_a, &vid).unwrap();
        let v2_blob_key = blob_object_key(prefix, &derive_blob_id(&keys, &v2_sha).unwrap());
        let original_blob = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&v2_blob_key)
            .cloned()
            .unwrap();
        {
            let mut tampered = original_blob.0.clone();
            let last = tampered.len() - 1;
            tampered[last] ^= 0xff;
            server
                .state
                .objects
                .lock()
                .unwrap()
                .insert(v2_blob_key.clone(), (tampered, "tampered-blob-etag".to_string()));
        }
        let blob_tamper_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(blob_tamper_err.code, "E2EE_TAMPER_DETECTED");

        // Restore valid blob so Device B advances its manifest ratchet to t2.
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(v2_blob_key, original_blob);
        sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            std_fs::read_to_string(canon_b.join("doc.md")).unwrap(),
            "Version 2 fresh content\n"
        );

        let manifest_t2 = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&manifest_key_a)
            .cloned()
            .unwrap();

        // 3. Rollback attack: server serves Device A's older manifest t1 -> E2EE_MANIFEST_ROLLBACK_DETECTED!
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(manifest_key_a.clone(), manifest_t1);
        let rollback_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(rollback_err.code, "E2EE_MANIFEST_ROLLBACK_DETECTED");

        // 4. Tampered manifest ciphertext -> E2EE_TAMPER_DETECTED!
        let mut tampered_manifest_val: serde_json::Value =
            serde_json::from_slice(&manifest_t2.0).unwrap();
        if let Some(obj) = tampered_manifest_val.as_object_mut() {
            if let Some((_, longest_val)) = obj
                .iter_mut()
                .filter(|(_, v)| v.is_string())
                .max_by_key(|(_, v)| v.as_str().map(str::len).unwrap_or(0))
            {
                let orig = longest_val.as_str().unwrap().to_string();
                let mut chars: Vec<char> = orig.chars().collect();
                let flip_idx = chars.len() / 2;
                chars[flip_idx] = if chars[flip_idx] == 'A' { 'B' } else { 'A' };
                *longest_val = serde_json::Value::String(chars.into_iter().collect());
            }
        }
        server.state.objects.lock().unwrap().insert(
            manifest_key_a.clone(),
            (
                serde_json::to_vec(&tampered_manifest_val).unwrap(),
                "tampered-manifest-etag".to_string(),
            ),
        );
        let manifest_tamper_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(manifest_tamper_err.code, "E2EE_TAMPER_DETECTED");

        // Restore valid manifest t2.
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(manifest_key_a, manifest_t2);

        // 5. Downgrade `beread-vault.json` to schemaVersion 1 -> E2EE_DOWNGRADE_DETECTED!
        let meta_key = vault_meta_key(prefix);
        let original_meta = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&meta_key)
            .cloned()
            .unwrap();
        server.state.objects.lock().unwrap().insert(
            meta_key.clone(),
            (
                br#"{"schemaVersion":1,"vaultId":"x","vaultName":"downgraded"}"#.to_vec(),
                "downgrade-meta-etag".to_string(),
            ),
        );
        let downgrade_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(downgrade_err.code, "E2EE_DOWNGRADE_DETECTED");

        // 6. Tamper header MAC in `beread-vault.json` -> E2EE_TAMPER_DETECTED!
        let mut tampered_meta: RemoteVaultMeta =
            serde_json::from_slice(&original_meta.0).unwrap();
        tampered_meta.header_mac_b64 = Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_string());
        server.state.objects.lock().unwrap().insert(
            meta_key.clone(),
            (
                serde_json::to_vec(&tampered_meta).unwrap(),
                "tampered-mac-etag".to_string(),
            ),
        );
        let mac_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(mac_err.code, "E2EE_TAMPER_DETECTED");

        // 7. Missing `beread-vault.json` -> E2EE_DOWNGRADE_DETECTED!
        server.state.objects.lock().unwrap().remove(&meta_key);
        let missing_meta_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(missing_meta_err.code, "E2EE_DOWNGRADE_DETECTED");

        // Restore valid meta & verify local cred downgrade triggers E2EE_DOWNGRADE_DETECTED.
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(meta_key, original_meta);
        let mut store_b_creds = load_credentials_store(&store_b).unwrap();
        let vk_b = canon_b.to_string_lossy().into_owned();
        store_b_creds
            .vaults
            .get_mut(&vk_b)
            .unwrap()
            .encryption_mode = S3EncryptionMode::Standard;
        save_vault_credential(
            &store_b,
            &vk_b,
            store_b_creds.vaults.get(&vk_b).unwrap().clone(),
        )
        .unwrap();
        let local_downgrade_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(local_downgrade_err.code, "E2EE_DOWNGRADE_DETECTED");
    }

    #[tokio::test]
    async fn e2ee_bereadsync2_export_smart_paste_and_v1_to_v2_migration() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("LegacyVault");
        let vault_b = tmp.path().join("NewDeviceVault");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let suppression = SuppressionRegistry::default();

        let old_prefix = "beread/plain-vault/";
        let passphrase = "migration-passphrase-2026";

        // 1. Set up Standard v1 vault & sync plaintext notes.
        verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::create_dir_all(canon_a.join("notes")).unwrap();
        std_fs::write(canon_a.join("notes/legacy.md"), "# Legacy Note\n\nKeep me safe.\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        let v1_key = export_sync_key_with_store(&store_a, &canon_a).unwrap();
        assert!(v1_key.starts_with("bereadsync1:"));

        // Refusing to enable E2EE directly on a prefix that already has plaintext v1 data.
        let mixed_err = verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                Some(true),
                Some(true),
            ),
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(mixed_err.code, "E2EE_PREFIX_HAS_PLAINTEXT_V1");

        let old_prefix_keys_before: Vec<String> = server
            .state
            .objects
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.starts_with(old_prefix))
            .cloned()
            .collect();
        assert!(!old_prefix_keys_before.is_empty());

        // 2. Migrate v1 -> v2 E2EE on a fresh derived prefix (`beread/plain-vault-e2ee/`).
        let mig = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            passphrase,
            Some(true),
            None,
            &suppression,
            None,
        )
        .await
        .unwrap();
        assert_eq!(mig.previous_prefix, old_prefix);
        assert_eq!(mig.new_prefix, "beread/plain-vault-e2ee/");
        assert_eq!(mig.config.encryption_mode, S3EncryptionMode::E2ee);
        assert!(mig.config.e2ee_unlocked);
        assert!(mig.recovery_key.starts_with(crate::s3_crypto::RECOVERY_KEY_PREFIX));
        assert_eq!(mig.sync_result.uploaded_count, 1);

        // Old plaintext v1 prefix objects MUST remain intact (never deleted during migration).
        {
            let objects = server.state.objects.lock().unwrap();
            for k in &old_prefix_keys_before {
                assert!(
                    objects.contains_key(k),
                    "migration must preserve old v1 object {k}"
                );
            }
            assert!(objects.contains_key(&vault_meta_key(&mig.new_prefix)));
            assert!(objects.contains_key(&passphrase_key_envelope_key(&mig.new_prefix)));
            assert!(objects.contains_key(&recovery_key_envelope_key(&mig.new_prefix)));
        }

        // 3. Export `bereadsync2:` sync key and verify it contains NO passphrase/VMK/recovery key.
        let v2_key = export_sync_key_with_store(&store_a, &canon_a).unwrap();
        assert!(v2_key.starts_with("bereadsync2:"));
        let raw_b64 = v2_key.strip_prefix("bereadsync2:").unwrap();
        let decoded_json = String::from_utf8(base64_decode_flexible(raw_b64).unwrap()).unwrap();
        assert!(!decoded_json.contains(passphrase));
        assert!(!decoded_json.contains(&mig.recovery_key));
        assert!(decoded_json.contains("\"encryptionMode\":\"e2ee\""));

        // 4. Smart Paste parses both bare `bereadsync2:` and `beread://sync?key=bereadsync2:...`.
        let parsed_v2 = parse_smart_paste(&v2_key);
        assert!(parsed_v2.matched);
        assert_eq!(parsed_v2.source_kind, "sync-key");
        assert_eq!(parsed_v2.encryption_mode, Some(S3EncryptionMode::E2ee));
        assert_eq!(parsed_v2.vault_id.as_deref(), Some(mig.config.vault_id.as_str()));
        assert_eq!(parsed_v2.prefix.as_deref(), Some("beread/plain-vault-e2ee/"));

        let parsed_dl = parse_smart_paste(&format!("beread://sync?key={v2_key}"));
        assert!(parsed_dl.matched);
        assert_eq!(parsed_dl.encryption_mode, Some(S3EncryptionMode::E2ee));
        assert_eq!(parsed_dl.prefix.as_deref(), Some("beread/plain-vault-e2ee/"));

        // 5. Device B pairs using parsed `bereadsync2:` fields + passphrase and pulls migrated note!
        verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            S3VaultConfigInput {
                provider: parsed_v2.provider.unwrap(),
                endpoint: parsed_v2.endpoint.unwrap(),
                region: parsed_v2.region,
                bucket: parsed_v2.bucket.unwrap(),
                prefix: parsed_v2.prefix,
                addressing_style: parsed_v2.addressing_style,
                access_key_id: parsed_v2.access_key_id.unwrap(),
                secret_access_key: parsed_v2.secret_access_key,
                use_existing_secret: None,
                auto_sync_enabled: parsed_v2.auto_sync_enabled,
                allow_existing_remote_vault: Some(true),
                encryption_mode: parsed_v2.encryption_mode,
                e2ee_passphrase: Some(passphrase.to_string()),
                e2ee_recovery_key: None,
                remember_device_key: Some(true),
            },
            true,
        )
        .await
        .unwrap();
        let res_b = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(res_b.downloaded_count, 1);
        assert_eq!(
            std_fs::read_to_string(canon_b.join("notes/legacy.md")).unwrap(),
            "# Legacy Note\n\nKeep me safe.\n"
        );

        // 6. Hiding/deleting a previously observed peer device manifest MUST fail closed!
        let state_a_id = load_local_sync_state(&store_a, &canon_a).unwrap().device_id;
        let manifest_key_a = device_manifest_key(&mig.new_prefix, &state_a_id);
        let removed_a = server
            .state
            .objects
            .lock()
            .unwrap()
            .remove(&manifest_key_a)
            .unwrap();
        let hidden_peer_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(hidden_peer_err.code, "E2EE_MANIFEST_ROLLBACK_DETECTED");
        // Local file on Device B remains completely untouched!
        assert_eq!(
            std_fs::read_to_string(canon_b.join("notes/legacy.md")).unwrap(),
            "# Legacy Note\n\nKeep me safe.\n"
        );
        server
            .state
            .objects
            .lock()
            .unwrap()
            .insert(manifest_key_a, removed_a);
    }

    #[tokio::test]
    async fn e2ee_migration_rolls_back_v1_baseline_on_initial_sync_failure() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-rollback");
        let store_peer = tmp.path().join("store-peer");
        let vault_a = tmp.path().join("RollbackVault");
        let vault_peer = tmp.path().join("PeerVault");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_peer).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_peer = std_fs::canonicalize(&vault_peer).unwrap();
        let suppression = SuppressionRegistry::default();

        let old_prefix = "beread/v1-safe/";
        verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_a.join("important.md"), "# Keep Baseline\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        let v1_state_before = load_local_sync_state(&store_a, &canon_a).unwrap();
        assert_eq!(v1_state_before.base_entries.len(), 1);

        // 1. Overlapping ancestor/descendant migration prefixes MUST be rejected (Finding 4).
        let descendant_err = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            "migration-rollback-pass",
            Some(true),
            Some("beread/v1-safe/encrypted/".to_string()),
            &suppression,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(descendant_err.code, "E2EE_PREFIX_OVERLAP");

        let ancestor_err = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            "migration-rollback-pass",
            Some(true),
            Some("beread/".to_string()),
            &suppression,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(ancestor_err.code, "E2EE_PREFIX_OVERLAP");

        // 2. Evicted `.icloud` placeholder (skipped file) MUST fail migration before cutover (Finding 7).
        let icloud_placeholder = canon_a.join(".oversize-video.mp4.icloud");
        std_fs::write(&icloud_placeholder, b"placeholder").unwrap();
        let skipped_err = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            "migration-rollback-pass",
            Some(true),
            None,
            &suppression,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(skipped_err.code, "E2EE_MIGRATION_SKIPPED_FILES");
        std_fs::remove_file(&icloud_placeholder).unwrap();

        // 3. Make a tracked file unreadable so v1 reconciliation fails closed before touching target,
        //    and also verify mid-cutover target cleanup + retry on the default derived `-e2ee/` prefix (Finding 5).
        let derived_default_target = "beread/v1-safe-e2ee/";
        let norm = normalize_endpoint(
            &server.endpoint(),
            S3ProviderPreset::Custom,
            "test-bucket",
        )
        .unwrap();
        let direct_client = S3Client::new(
            &norm,
            S3ProviderPreset::Custom,
            "test-bucket".to_string(),
            "us-east-1".to_string(),
            S3AddressingStyle::Path,
            "AKIAIOSFODNN7EXAMPLE".to_string(),
            "secret-key-for-test".to_string(),
        )
        .unwrap();

        // Verify conditional creation conflict on `initialize_remote_e2ee_vault` / `put_object_create_only` (Finding 3).
        direct_client
            .put_object_create_only(
                "beread/race-test/keys/passphrase.json",
                b"{\"first\":true}".to_vec(),
                "application/json; charset=utf-8",
            )
            .await
            .unwrap();
        let race_err = direct_client
            .put_object_create_only(
                "beread/race-test/keys/passphrase.json",
                b"{\"second\":true}".to_vec(),
                "application/json; charset=utf-8",
            )
            .await
            .unwrap_err();
        assert_eq!(race_err.code, "E2EE_CONCURRENT_INIT_CONFLICT");

        // Verify corrupt metadata & non-empty stray prefix fail closed in `test_connection_with_store` (Finding 2).
        direct_client
            .put_object(
                "beread/corrupt-probe/beread-vault.json",
                b"{not-valid-json".to_vec(),
                "application/json",
            )
            .await
            .unwrap();
        let corrupt_probe = test_connection_with_store(
            &store_a,
            None,
            make_test_e2ee_input(
                &server.endpoint(),
                "beread/corrupt-probe/",
                S3EncryptionMode::E2ee,
                Some("valid-passphrase-123"),
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(!corrupt_probe.ok, "corrupt beread-vault.json must fail closed");

        direct_client
            .put_object(
                "beread/stray-probe/blobs/aa/orphan",
                b"ciphertext".to_vec(),
                "application/octet-stream",
            )
            .await
            .unwrap();
        let stray_probe = test_connection_with_store(
            &store_a,
            None,
            make_test_e2ee_input(
                &server.endpoint(),
                "beread/stray-probe/",
                S3EncryptionMode::E2ee,
                Some("valid-passphrase-123"),
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(!stray_probe.ok, "non-empty unrecognized prefix must fail closed");

        // Simulate partial remote migration failure + cleanup verification on `derived_default_target` (Finding 5):
        let fake_failed_vid = uuid::Uuid::new_v4().to_string();
        initialize_remote_e2ee_vault(
            &direct_client,
            derived_default_target,
            &fake_failed_vid,
            "RollbackVault",
            &v1_state_before.device_id,
            "migration-rollback-pass",
        )
        .await
        .unwrap();
        assert!(
            !direct_client
                .list_objects_v2(derived_default_target)
                .await
                .unwrap()
                .is_empty()
        );
        cleanup_failed_migration_prefix(&direct_client, derived_default_target, &fake_failed_vid)
            .await
            .unwrap();
        assert!(
            direct_client
                .list_objects_v2(derived_default_target)
                .await
                .unwrap()
                .is_empty(),
            "cleanup_failed_migration_prefix must leave derived target completely empty for UI retry"
        );

        // Also test full local rollback when readable failure occurs during migration:
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std_fs::set_permissions(
                canon_a.join("important.md"),
                std_fs::Permissions::from_mode(0o000),
            )
            .unwrap();
        }
        let mig_res = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            "migration-rollback-pass",
            Some(true),
            None,
            &suppression,
            None,
        )
        .await;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std_fs::set_permissions(
                canon_a.join("important.md"),
                std_fs::Permissions::from_mode(0o644),
            )
            .unwrap();
        }
        assert!(mig_res.is_err(), "migration must fail when file is unreadable");
        let restored_view = build_vault_config_view(&store_a, &canon_a).unwrap();
        assert_eq!(restored_view.encryption_mode, S3EncryptionMode::Standard);
        assert_eq!(restored_view.prefix, old_prefix);
        let restored_state = load_local_sync_state(&store_a, &canon_a).unwrap();
        assert_eq!(restored_state.schema_version, SYNC_SCHEMA_VERSION);
        assert_eq!(restored_state.vault_id, v1_state_before.vault_id);
        assert_eq!(restored_state.base_entries, v1_state_before.base_entries);
        assert!(!has_local_vmk(&store_a, &canon_a.to_string_lossy()));

        // 4. Peer v1 device pushes a remote-only note BEFORE Device A migrates; migration MUST
        //    reconcile v1 first and carry `peer-only.md` into the new v2 vault on the default `-e2ee/` prefix (Findings 1 & 5).
        verify_and_save_vault_config_with_store(
            &store_peer,
            &canon_peer,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                Some(true),
                None,
            ),
            true,
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_peer, &canon_peer, &suppression, None)
            .await
            .unwrap();
        std_fs::write(canon_peer.join("peer-only.md"), "# From Peer v1\n").unwrap();
        sync_vault_with_store(&store_peer, &canon_peer, &suppression, None)
            .await
            .unwrap();
        assert!(!canon_a.join("peer-only.md").exists());

        let mig_ok = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            "migration-rollback-pass",
            Some(true),
            None,
            &suppression,
            None,
        )
        .await
        .unwrap();
        assert_eq!(mig_ok.new_prefix, derived_default_target);
        assert_eq!(
            std_fs::read_to_string(canon_a.join("peer-only.md")).unwrap(),
            "# From Peer v1\n"
        );
        assert_eq!(mig_ok.sync_result.uploaded_count, 2);

        // 5. Lock epoch invalidation MUST reject stale key stores after a concurrent lock (Finding 6).
        let vk_a = canon_a.to_string_lossy().into_owned();
        let stale_epoch = current_vmk_lock_epoch(&store_a, &vk_a);
        let loaded_vmk = load_local_vmk(&store_a, &vk_a).unwrap().unwrap();
        lock_e2ee_vault_with_store(&store_a, &canon_a).unwrap();
        assert!(!has_local_vmk(&store_a, &vk_a));
        let stale_store_err =
            store_local_vmk_checked(&store_a, &vk_a, &loaded_vmk, true, Some(stale_epoch))
                .unwrap_err();
        assert_eq!(stale_store_err.code, "E2EE_KEY_LOCKED");
        assert!(!has_local_vmk(&store_a, &vk_a));
    }

    #[tokio::test]
    async fn conditional_put_fallback_for_aliyun_oss_400_not_implemented() {
        // Unit-check the helper across status/body variants.
        assert!(is_conditional_put_not_implemented(&S3HttpResponse {
            status: StatusCode::NOT_IMPLEMENTED,
            headers: HeaderMap::new(),
            body: Vec::new(),
        }));
        assert!(is_conditional_put_not_implemented(&S3HttpResponse {
            status: StatusCode::BAD_REQUEST,
            headers: HeaderMap::new(),
            body: b"<Error><Code>NotImplemented</Code><Message>A header you provided implies functionality that is not implemented.</Message></Error>".to_vec(),
        }));
        assert!(is_conditional_put_not_implemented(&S3HttpResponse {
            status: StatusCode::BAD_REQUEST,
            headers: HeaderMap::new(),
            body: b"<Error><Code>notimplemented</Code></Error>".to_vec(),
        }));
        assert!(!is_conditional_put_not_implemented(&S3HttpResponse {
            status: StatusCode::BAD_REQUEST,
            headers: HeaderMap::new(),
            body: b"<Error><Code>InvalidArgument</Code><Message>Bad request</Message></Error>".to_vec(),
        }));
        assert!(!is_conditional_put_not_implemented(&S3HttpResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: b"<Error><Code>NotImplemented</Code></Error>".to_vec(),
        }));

        let server = MockS3Server::start();
        *server.state.conditional_put_mode.lock().unwrap() =
            MockConditionalPutMode::Reject400NotImplemented;

        let norm = normalize_endpoint(
            &server.endpoint(),
            S3ProviderPreset::Custom,
            "test-bucket",
        )
        .unwrap();
        let client = S3Client::new(
            &norm,
            S3ProviderPreset::Custom,
            "test-bucket".to_string(),
            "us-east-1".to_string(),
            S3AddressingStyle::Path,
            "AKIAIOSFODNN7EXAMPLE".to_string(),
            "secret-key-for-test".to_string(),
        )
        .unwrap();

        // 1. Key absent: 400 NotImplemented triggers fenced claim + LIST + HEAD + PUT + claim DELETE and succeeds.
        let key = "beread/oss-400/keys/passphrase.json";
        let first_payload = b"{\"creator\":\"device-a\"}".to_vec();
        let etag = client
            .put_object_create_only(key, first_payload.clone(), "application/json; charset=utf-8")
            .await
            .unwrap();
        assert!(etag.is_some());
        assert_eq!(server.state.conditional_put_count.load(Ordering::Relaxed), 1);
        assert_eq!(server.state.head_count.load(Ordering::Relaxed), 2);
        assert_eq!(server.state.put_count.load(Ordering::Relaxed), 3);
        let (stored, _) = client.get_object(key).await.unwrap().unwrap();
        assert_eq!(stored, first_payload);
        assert!(
            client
                .list_objects_v2("beread/oss-400/keys/passphrase.json.init-claim.")
                .await
                .unwrap()
                .is_empty(),
            "temporary claim object must be cleaned up after create-only completes"
        );

        // 2. Key already exists: initial HEAD check detects conflict immediately without creating a claim or overwriting.
        let conflict_err = client
            .put_object_create_only(
                key,
                b"{\"creator\":\"device-b\"}".to_vec(),
                "application/json; charset=utf-8",
            )
            .await
            .unwrap_err();
        assert_eq!(conflict_err.code, "E2EE_CONCURRENT_INIT_CONFLICT");
        assert_eq!(server.state.conditional_put_count.load(Ordering::Relaxed), 2);
        assert_eq!(server.state.head_count.load(Ordering::Relaxed), 3);
        assert_eq!(server.state.put_count.load(Ordering::Relaxed), 4);
        let (still_first, _) = client.get_object(key).await.unwrap().unwrap();
        assert_eq!(still_first, first_payload);

        // 3. Concurrent race under 400 NotImplemented: at most one writer wins, losers abort with conflict,
        //    and a winning payload is never overwritten by a racing peer.
        let race_key = "beread/oss-400-race/keys/passphrase.json";
        let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(6));
        let mut handles = Vec::new();
        for idx in 0..6usize {
            let b = barrier.clone();
            let ep = server.endpoint();
            handles.push(tokio::spawn(async move {
                let n = normalize_endpoint(&ep, S3ProviderPreset::Custom, "test-bucket").unwrap();
                let c = S3Client::new(
                    &n,
                    S3ProviderPreset::Custom,
                    "test-bucket".to_string(),
                    "us-east-1".to_string(),
                    S3AddressingStyle::Path,
                    "AKIAIOSFODNN7EXAMPLE".to_string(),
                    "secret-key-for-test".to_string(),
                )
                .unwrap();
                let payload = format!("{{\"winner\":{idx}}}").into_bytes();
                b.wait().await;
                (
                    idx,
                    payload.clone(),
                    c.put_object_create_only(race_key, payload, "application/json; charset=utf-8")
                        .await,
                )
            }));
        }
        let mut winners = Vec::new();
        for h in handles {
            let (idx, payload, res) = h.await.unwrap();
            match res {
                Ok(_) => winners.push((idx, payload)),
                Err(err) => assert_eq!(err.code, "E2EE_CONCURRENT_INIT_CONFLICT"),
            }
        }
        assert!(
            winners.len() <= 1,
            "at most one concurrent racer may succeed without atomic server-side If-None-Match"
        );
        if let Some((_idx, winning_payload)) = winners.first() {
            let (remote_race_bytes, _) = client.get_object(race_key).await.unwrap().unwrap();
            assert_eq!(
                &remote_race_bytes, winning_payload,
                "winning initialization object must never be overwritten by a racing device"
            );
        }

        // 4. Full E2EE vault initialization succeeds end-to-end under Aliyun OSS 400 NotImplemented.
        let cond_before_init = server.state.conditional_put_count.load(Ordering::Relaxed);
        let prefix = "beread/oss-400-vault/";
        let vault_id = uuid::Uuid::new_v4().to_string();
        let (_vmk, recovery_key) = initialize_remote_e2ee_vault(
            &client,
            prefix,
            &vault_id,
            "OssVault",
            "device-oss",
            "aliyun-oss-passphrase-123",
        )
        .await
        .unwrap();
        assert!(!recovery_key.is_empty());
        assert_eq!(client.list_objects_v2(prefix).await.unwrap().len(), 3);
        assert_eq!(
            server.state.conditional_put_count.load(Ordering::Relaxed) - cond_before_init,
            3
        );
    }

    #[tokio::test]
    async fn conditional_put_fallback_for_501_not_implemented_without_retry() {
        let server = MockS3Server::start();
        *server.state.conditional_put_mode.lock().unwrap() =
            MockConditionalPutMode::Reject501NotImplemented;

        let norm = normalize_endpoint(
            &server.endpoint(),
            S3ProviderPreset::Custom,
            "test-bucket",
        )
        .unwrap();
        let client = S3Client::new(
            &norm,
            S3ProviderPreset::Custom,
            "test-bucket".to_string(),
            "us-east-1".to_string(),
            S3AddressingStyle::Path,
            "AKIAIOSFODNN7EXAMPLE".to_string(),
            "secret-key-for-test".to_string(),
        )
        .unwrap();

        // 1. Key absent: 501 MUST NOT be retried; falls back directly via fenced claim without retry.
        let key = "beread/s3-501/keys/passphrase.json";
        let first_payload = b"{\"creator\":\"device-501-a\"}".to_vec();
        let etag = client
            .put_object_create_only(key, first_payload.clone(), "application/json; charset=utf-8")
            .await
            .unwrap();
        assert!(etag.is_some());
        assert_eq!(
            server.state.conditional_put_count.load(Ordering::Relaxed),
            1,
            "501 Not Implemented must not trigger transient retries"
        );
        assert_eq!(server.state.head_count.load(Ordering::Relaxed), 2);
        assert_eq!(server.state.put_count.load(Ordering::Relaxed), 3);
        let (stored, _) = client.get_object(key).await.unwrap().unwrap();
        assert_eq!(stored, first_payload);

        // 2. Key already exists: 501 falls back to initial HEAD without retry and returns conflict.
        let conflict_err = client
            .put_object_create_only(
                key,
                b"{\"creator\":\"device-501-b\"}".to_vec(),
                "application/json; charset=utf-8",
            )
            .await
            .unwrap_err();
        assert_eq!(conflict_err.code, "E2EE_CONCURRENT_INIT_CONFLICT");
        assert_eq!(server.state.conditional_put_count.load(Ordering::Relaxed), 2);
        assert_eq!(server.state.head_count.load(Ordering::Relaxed), 3);
        assert_eq!(server.state.put_count.load(Ordering::Relaxed), 4);
        let (still_first, _) = client.get_object(key).await.unwrap().unwrap();
        assert_eq!(still_first, first_payload);

        // 3. Full E2EE vault initialization succeeds with exactly 1 conditional PUT per object (no 501 retries).
        let prefix = "beread/s3-501-vault/";
        let vault_id = uuid::Uuid::new_v4().to_string();
        let (_vmk, recovery_key) = initialize_remote_e2ee_vault(
            &client,
            prefix,
            &vault_id,
            "Vault501",
            "device-501",
            "provider-501-passphrase-123",
        )
        .await
        .unwrap();
        assert!(!recovery_key.is_empty());
        assert_eq!(client.list_objects_v2(prefix).await.unwrap().len(), 3);
        assert_eq!(server.state.conditional_put_count.load(Ordering::Relaxed), 5);
    }

    #[tokio::test]
    async fn e2ee_migration_publishes_beacon_and_sets_legacy_plaintext_prefix() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let vault_a = tmp.path().join("BeaconPubVault");
        std_fs::create_dir_all(&vault_a).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let suppression = SuppressionRegistry::default();

        let old_prefix = "beread/beacon-pub/";
        let passphrase = "beacon-pub-passphrase-2026";

        verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_a.join("alpha.md"), "# Alpha\n\nPlaintext v1 note.\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        let v1_state = load_local_sync_state(&store_a, &canon_a).unwrap();
        let expected_from_vid = v1_state
            .bound_remote_vault_id
            .clone()
            .expect("v1 sync must bind remote vault id");

        let mig = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            passphrase,
            Some(true),
            None,
            &suppression,
            None,
        )
        .await
        .unwrap();
        assert_eq!(mig.previous_prefix, old_prefix);
        assert_eq!(mig.new_prefix, "beread/beacon-pub-e2ee/");
        assert_eq!(
            mig.config.legacy_plaintext_prefix.as_deref(),
            Some(old_prefix)
        );
        let reread_view = build_vault_config_view(&store_a, &canon_a).unwrap();
        assert_eq!(
            reread_view.legacy_plaintext_prefix.as_deref(),
            Some(old_prefix)
        );
        let v2_state = load_local_sync_state(&store_a, &canon_a).unwrap();
        assert!(v2_state.legacy_beacon_checked);

        let beacon_key = migration_beacon_key(old_prefix);
        let beacon_bytes = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&beacon_key)
            .map(|(b, _)| b.clone())
            .expect("migration must write devices/beread-migration.beacon under old prefix");
        let beacon_json: serde_json::Value = serde_json::from_slice(&beacon_bytes).unwrap();
        assert_eq!(beacon_json["schemaVersion"], 2);
        assert_eq!(beacon_json["targetMode"], "e2ee");
        assert_eq!(beacon_json["fromPrefix"], old_prefix);
        assert_eq!(beacon_json["fromVaultId"], expected_from_vid);
        assert_eq!(beacon_json["toPrefix"], mig.new_prefix);
        assert_eq!(beacon_json["toVaultId"], mig.config.vault_id);
        assert_eq!(beacon_json["migratedByDeviceId"], v1_state.device_id);
        assert!(beacon_json["migratedAtMs"].as_u64().unwrap_or(0) > 0);

        // Because migration already set legacy_beacon_checked = true, a subsequent idle E2EE sync
        // issues only 1 LIST and 0 PUTs (no extra legacy prefix check).
        let lists_before = server.state.list_count.load(Ordering::Relaxed);
        let puts_before = server.state.put_count.load(Ordering::Relaxed);
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            server.state.list_count.load(Ordering::Relaxed) - lists_before,
            1
        );
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed) - puts_before,
            0
        );
    }

    #[tokio::test]
    async fn e2ee_migration_beacon_auto_follow_zero_plaintext_upload_and_lossless_merge() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let vault_a = tmp.path().join("FollowVaultA");
        let vault_b = tmp.path().join("FollowVaultB");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let suppression = SuppressionRegistry::default();

        let old_prefix = "beread/auto-follow/";
        let passphrase = "follow-passphrase-2026";

        verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_a.join("shared.md"), "Shared v1 base\n").unwrap();
        std_fs::write(canon_a.join("unchanged.md"), "Unchanged base\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                Some(true),
                None,
            ),
            true,
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        let state_b_before = load_local_sync_state(&store_b, &canon_b).unwrap();
        assert!(!state_b_before.stat_cache.is_empty());

        // Device A creates a note and upgrades to E2EE.
        std_fs::write(canon_a.join("from-a.md"), "From A before upgrade\n").unwrap();
        let mig = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            passphrase,
            Some(true),
            None,
            &suppression,
            None,
        )
        .await
        .unwrap();

        // Offline Device B (still configured on v1) creates a brand new file and edits shared.md.
        let b_new_content = "Secret B note: B-LOCAL-NEEDLE-777\n";
        let b_shared_content = "Shared B offline edit: B-SHARED-NEEDLE-888\n";
        std_fs::write(canon_b.join("from-b.md"), b_new_content).unwrap();
        std_fs::write(canon_b.join("shared.md"), b_shared_content).unwrap();

        let puts_before_b = server.state.put_count.load(Ordering::Relaxed);
        let follow_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(follow_err.code, "E2EE_MIGRATION_FOLLOWED_LOCKED");
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed),
            puts_before_b,
            "auto-following Device B must perform zero PUT requests (no plaintext upload)"
        );

        {
            let objects = server.state.objects.lock().unwrap();
            for (k, (bytes, _)) in objects.iter() {
                let lossy = String::from_utf8_lossy(bytes);
                assert!(
                    !lossy.contains("B-LOCAL-NEEDLE-777") && !lossy.contains("B-SHARED-NEEDLE-888"),
                    "object {k} leaked Device B plaintext during migration auto-follow"
                );
            }
        }

        let view_b = build_vault_config_view(&store_b, &canon_b).unwrap();
        assert_eq!(view_b.prefix, mig.new_prefix);
        assert_eq!(view_b.encryption_mode, S3EncryptionMode::E2ee);
        assert!(!view_b.e2ee_unlocked);
        assert!(view_b.legacy_plaintext_prefix.is_none());
        assert_eq!(view_b.vault_id, mig.config.vault_id);

        let state_b_after = load_local_sync_state(&store_b, &canon_b).unwrap();
        assert_eq!(state_b_after.schema_version, SYNC_SCHEMA_VERSION_V2);
        assert_eq!(state_b_after.vault_id, mig.config.vault_id);
        assert_eq!(
            state_b_after.bound_remote_vault_id.as_deref(),
            Some(mig.config.vault_id.as_str())
        );
        assert_eq!(state_b_after.encryption_mode, Some(S3EncryptionMode::E2ee));
        assert!(!state_b_after.manifest_published);
        assert!(state_b_after.last_synced_at_ms.is_none());
        assert!(state_b_after.legacy_beacon_checked);
        assert!(state_b_after.base_entries.is_empty());
        assert!(state_b_after.remote_device_etags.is_empty());
        assert!(state_b_after.observed_remote_manifest_ms.is_empty());
        assert_eq!(state_b_after.device_id, state_b_before.device_id);
        assert!(!state_b_after.stat_cache.is_empty());

        // Unlock Device B with passphrase and sync again -> lossless bidirectional merge with zero plaintext leak.
        let unlocked_b = unlock_e2ee_vault_with_store(
            &store_b,
            &canon_b,
            Some(passphrase.to_string()),
            None,
            Some(true),
        )
        .await
        .unwrap();
        assert!(unlocked_b.e2ee_unlocked);

        let res_b = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            std_fs::read_to_string(canon_b.join("from-a.md")).unwrap(),
            "From A before upgrade\n"
        );
        assert_eq!(
            std_fs::read_to_string(canon_b.join("from-b.md")).unwrap(),
            b_new_content
        );
        assert_eq!(
            std_fs::read_to_string(canon_b.join("unchanged.md")).unwrap(),
            "Unchanged base\n"
        );
        assert_eq!(
            res_b.conflict_count, 1,
            "divergent shared.md must preserve both versions side-by-side"
        );
        let shared_main_b = std_fs::read_to_string(canon_b.join("shared.md")).unwrap();
        let shared_conflict_b =
            std_fs::read_to_string(canon_b.join(&res_b.conflict_paths[0])).unwrap();
        let both_versions_b: HashSet<String> =
            [shared_main_b, shared_conflict_b].into_iter().collect();
        assert!(both_versions_b.contains("Shared v1 base\n"));
        assert!(both_versions_b.contains(b_shared_content));

        // Verify zero plaintext leakage anywhere under the new E2EE prefix (or anywhere for B's edits).
        {
            let objects = server.state.objects.lock().unwrap();
            for (k, (bytes, _)) in objects.iter() {
                let lossy = String::from_utf8_lossy(bytes);
                assert!(
                    !lossy.contains("B-LOCAL-NEEDLE-777") && !lossy.contains("B-SHARED-NEEDLE-888"),
                    "object {k} leaked Device B plaintext after E2EE unlock and sync"
                );
                if k.starts_with(&mig.new_prefix) {
                    assert!(
                        !lossy.contains("From A before upgrade")
                            && !lossy.contains("from-b.md")
                            && !lossy.contains("from-a.md"),
                        "E2EE object {k} leaked plaintext content or filename"
                    );
                }
            }
        }

        // Device A syncs and receives Device B's new file and conflict copy seamlessly.
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            std_fs::read_to_string(canon_a.join("from-b.md")).unwrap(),
            b_new_content
        );
        let shared_main_a = std_fs::read_to_string(canon_a.join("shared.md")).unwrap();
        let shared_conflict_a =
            std_fs::read_to_string(canon_a.join(&res_b.conflict_paths[0])).unwrap();
        let both_versions_a: HashSet<String> =
            [shared_main_a, shared_conflict_a].into_iter().collect();
        assert!(both_versions_a.contains("Shared v1 base\n"));
        assert!(both_versions_a.contains(b_shared_content));
    }

    #[tokio::test]
    async fn e2ee_migration_beacon_forged_or_invalid_fails_closed_without_switching_or_uploading() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_b = tmp.path().join("store-b");
        let store_target = tmp.path().join("store-target");
        let vault_a = tmp.path().join("ForgedVaultA");
        let vault_b = tmp.path().join("ForgedVaultB");
        let vault_target = tmp.path().join("RealE2eeTarget");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_b).unwrap();
        std_fs::create_dir_all(&vault_target).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_b = std_fs::canonicalize(&vault_b).unwrap();
        let canon_target = std_fs::canonicalize(&vault_target).unwrap();
        let suppression = SuppressionRegistry::default();

        let old_prefix = "beread/forged-guard/";
        let target_prefix = "beread/real-target-e2ee/";

        verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_a.join("base.md"), "Base v1\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        verify_and_save_vault_config_with_store(
            &store_b,
            &canon_b,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                Some(true),
                None,
            ),
            true,
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap();
        let state_b = load_local_sync_state(&store_b, &canon_b).unwrap();
        let valid_from_vid = state_b.bound_remote_vault_id.clone().unwrap();

        // Initialize a real v2 E2EE target vault for verifying specific anti-hijacking checks.
        let target_view = verify_and_save_vault_config_with_store(
            &store_target,
            &canon_target,
            make_test_e2ee_input(
                &server.endpoint(),
                target_prefix,
                S3EncryptionMode::E2ee,
                Some("target-passphrase-2026"),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();

        // Device B writes a local unsynced secret that must NEVER be uploaded when beacon is invalid.
        std_fs::write(
            canon_b.join("local-secret.md"),
            "FORGED-TEST-PLAINTEXT-MUST-NOT-LEAK\n",
        )
        .unwrap();
        let beacon_key = migration_beacon_key(old_prefix);

        let check_forged = |label: &str, payload: Vec<u8>| {
            server
                .state
                .objects
                .lock()
                .unwrap()
                .insert(beacon_key.clone(), (payload, format!("etag-{label}")));
        };

        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("corrupt-json", b"{not-valid-json".to_vec()),
            (
                "overlapping-prefix",
                serde_json::to_vec(&E2eeMigrationBeacon {
                    schema_version: SYNC_SCHEMA_VERSION_V2,
                    target_mode: S3EncryptionMode::E2ee,
                    from_prefix: old_prefix.to_string(),
                    from_vault_id: Some(valid_from_vid.clone()),
                    to_prefix: "beread/forged-guard/nested/".to_string(),
                    to_vault_id: target_view.vault_id.clone(),
                    migrated_at_ms: current_unix_ms(),
                    migrated_by_device_id: "attacker".to_string(),
                })
                .unwrap(),
            ),
            (
                "nonexistent-target",
                serde_json::to_vec(&E2eeMigrationBeacon {
                    schema_version: SYNC_SCHEMA_VERSION_V2,
                    target_mode: S3EncryptionMode::E2ee,
                    from_prefix: old_prefix.to_string(),
                    from_vault_id: Some(valid_from_vid.clone()),
                    to_prefix: "beread/nonexistent-e2ee/".to_string(),
                    to_vault_id: target_view.vault_id.clone(),
                    migrated_at_ms: current_unix_ms(),
                    migrated_by_device_id: "attacker".to_string(),
                })
                .unwrap(),
            ),
            (
                "mismatched-from-vault-id",
                serde_json::to_vec(&E2eeMigrationBeacon {
                    schema_version: SYNC_SCHEMA_VERSION_V2,
                    target_mode: S3EncryptionMode::E2ee,
                    from_prefix: old_prefix.to_string(),
                    from_vault_id: Some("wrong-source-vault-id".to_string()),
                    to_prefix: target_prefix.to_string(),
                    to_vault_id: target_view.vault_id.clone(),
                    migrated_at_ms: current_unix_ms(),
                    migrated_by_device_id: "attacker".to_string(),
                })
                .unwrap(),
            ),
            (
                "mismatched-to-vault-id",
                serde_json::to_vec(&E2eeMigrationBeacon {
                    schema_version: SYNC_SCHEMA_VERSION_V2,
                    target_mode: S3EncryptionMode::E2ee,
                    from_prefix: old_prefix.to_string(),
                    from_vault_id: Some(valid_from_vid.clone()),
                    to_prefix: target_prefix.to_string(),
                    to_vault_id: "wrong-target-vault-id".to_string(),
                    migrated_at_ms: current_unix_ms(),
                    migrated_by_device_id: "attacker".to_string(),
                })
                .unwrap(),
            ),
        ];

        for (label, payload) in cases {
            check_forged(label, payload);
            let puts_before = server.state.put_count.load(Ordering::Relaxed);
            let err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
                .await
                .unwrap_err();
            assert_eq!(
                err.code, "E2EE_MIGRATION_BEACON_INVALID",
                "forged beacon case '{label}' must fail closed"
            );
            assert_eq!(
                server.state.put_count.load(Ordering::Relaxed),
                puts_before,
                "forged beacon case '{label}' must issue zero PUTs"
            );
            let view_b = build_vault_config_view(&store_b, &canon_b).unwrap();
            assert_eq!(view_b.prefix, old_prefix);
            assert_eq!(view_b.encryption_mode, S3EncryptionMode::Standard);
        }

        // Case 6: Target E2EE metadata matches, but BOTH passphrase.json and recovery.json are missing.
        {
            let mut objs = server.state.objects.lock().unwrap();
            objs.remove(&passphrase_key_envelope_key(target_prefix));
            objs.remove(&recovery_key_envelope_key(target_prefix));
        }
        check_forged(
            "missing-key-envelopes",
            serde_json::to_vec(&E2eeMigrationBeacon {
                schema_version: SYNC_SCHEMA_VERSION_V2,
                target_mode: S3EncryptionMode::E2ee,
                from_prefix: old_prefix.to_string(),
                from_vault_id: Some(valid_from_vid),
                to_prefix: target_prefix.to_string(),
                to_vault_id: target_view.vault_id,
                migrated_at_ms: current_unix_ms(),
                migrated_by_device_id: "attacker".to_string(),
            })
            .unwrap(),
        );
        let puts_before = server.state.put_count.load(Ordering::Relaxed);
        let missing_keys_err = sync_vault_with_store(&store_b, &canon_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(missing_keys_err.code, "E2EE_MIGRATION_BEACON_INVALID");
        assert_eq!(server.state.put_count.load(Ordering::Relaxed), puts_before);

        let objects = server.state.objects.lock().unwrap();
        for (k, (bytes, _)) in objects.iter() {
            let lossy = String::from_utf8_lossy(bytes);
            assert!(
                !lossy.contains("FORGED-TEST-PLAINTEXT-MUST-NOT-LEAK"),
                "object {k} leaked local plaintext despite invalid migration beacon"
            );
        }
    }

    #[tokio::test]
    async fn e2ee_cleanup_legacy_plaintext_deletes_old_objects_keeps_beacon_and_offline_device_c_follows() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_a = tmp.path().join("store-a");
        let store_c = tmp.path().join("store-c");
        let store_other = tmp.path().join("store-other");
        let vault_a = tmp.path().join("CleanupVaultA");
        let vault_c = tmp.path().join("CleanupVaultC");
        let vault_other = tmp.path().join("OtherE2eeVault");
        std_fs::create_dir_all(&vault_a).unwrap();
        std_fs::create_dir_all(&vault_c).unwrap();
        std_fs::create_dir_all(&vault_other).unwrap();
        let canon_a = std_fs::canonicalize(&vault_a).unwrap();
        let canon_c = std_fs::canonicalize(&vault_c).unwrap();
        let canon_other = std_fs::canonicalize(&vault_other).unwrap();
        let suppression = SuppressionRegistry::default();

        let old_prefix = "beread/cleanup-vault/";
        let passphrase = "cleanup-passphrase-2026";

        // 1. Both Device A and Device C sync v1 on old_prefix.
        verify_and_save_vault_config_with_store(
            &store_a,
            &canon_a,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_a.join("doc.md"), "Shared initial note\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        verify_and_save_vault_config_with_store(
            &store_c,
            &canon_c,
            make_test_e2ee_input(
                &server.endpoint(),
                old_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                Some(true),
                None,
            ),
            true,
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_c, &canon_c, &suppression, None)
            .await
            .unwrap();

        // 2. Device A migrates to E2EE and adds a post-migration note.
        let mig = migrate_vault_to_e2ee_with_store(
            &store_a,
            &canon_a,
            passphrase,
            Some(true),
            None,
            &suppression,
            None,
        )
        .await
        .unwrap();
        std_fs::write(canon_a.join("a-after.md"), "Added after E2EE upgrade\n").unwrap();
        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();

        // Locked vault must refuse legacy cleanup.
        lock_e2ee_vault_with_store(&store_a, &canon_a).unwrap();
        let locked_clean_err = cleanup_legacy_plaintext_with_store(&store_a, &canon_a)
            .await
            .unwrap_err();
        assert_eq!(locked_clean_err.code, "E2EE_KEY_LOCKED");

        unlock_e2ee_vault_with_store(
            &store_a,
            &canon_a,
            Some(passphrase.to_string()),
            None,
            Some(true),
        )
        .await
        .unwrap();

        // 3. Guard check: pointing legacy_plaintext_prefix at an E2EE vault must be refused.
        let other_e2ee_prefix = "beread/other-protected-e2ee/";
        verify_and_save_vault_config_with_store(
            &store_other,
            &canon_other,
            make_test_e2ee_input(
                &server.endpoint(),
                other_e2ee_prefix,
                S3EncryptionMode::E2ee,
                Some("other-passphrase-2026"),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        let vk_a = canon_a.to_string_lossy().into_owned();
        let orig_cred_a = load_credentials_store(&store_a)
            .unwrap()
            .vaults
            .get(&vk_a)
            .cloned()
            .unwrap();
        let mut wrong_legacy_cred = orig_cred_a.clone();
        wrong_legacy_cred.legacy_plaintext_prefix = Some(other_e2ee_prefix.to_string());
        save_vault_credential(&store_a, &vk_a, wrong_legacy_cred).unwrap();
        let refuse_err = cleanup_legacy_plaintext_with_store(&store_a, &canon_a)
            .await
            .unwrap_err();
        assert_eq!(refuse_err.code, "E2EE_LEGACY_CLEANUP_REFUSED");
        assert!(
            server
                .state
                .objects
                .lock()
                .unwrap()
                .contains_key(&vault_meta_key(other_e2ee_prefix)),
            "refused cleanup must not delete any objects under E2EE prefix"
        );
        save_vault_credential(&store_a, &vk_a, orig_cred_a).unwrap();

        // 4. Real cleanup deletes all old plaintext objects under old_prefix EXCEPT the migration beacon.
        let cleaned_view = cleanup_legacy_plaintext_with_store(&store_a, &canon_a)
            .await
            .unwrap();
        assert!(cleaned_view.legacy_plaintext_prefix.is_none());

        let second_clean_err = cleanup_legacy_plaintext_with_store(&store_a, &canon_a)
            .await
            .unwrap_err();
        assert_eq!(second_clean_err.code, "S3_NO_LEGACY_PREFIX");

        {
            let objects = server.state.objects.lock().unwrap();
            let remaining_old: Vec<String> = objects
                .keys()
                .filter(|k| k.starts_with(old_prefix))
                .cloned()
                .collect();
            assert_eq!(
                remaining_old,
                vec![migration_beacon_key(old_prefix)],
                "cleanup must delete all legacy plaintext objects while keeping beread-migration.beacon"
            );
            assert!(objects.contains_key(&vault_meta_key(&mig.new_prefix)));
            assert!(objects.contains_key(&passphrase_key_envelope_key(&mig.new_prefix)));
        }

        // 5. Long-offline Device C comes back online AFTER cleanup and still auto-follows via the kept beacon!
        std_fs::write(canon_c.join("c-offline.md"), "Written offline on C\n").unwrap();
        let puts_before_c = server.state.put_count.load(Ordering::Relaxed);
        let follow_c = sync_vault_with_store(&store_c, &canon_c, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(follow_c.code, "E2EE_MIGRATION_FOLLOWED_LOCKED");
        assert_eq!(server.state.put_count.load(Ordering::Relaxed), puts_before_c);

        unlock_e2ee_vault_with_store(
            &store_c,
            &canon_c,
            Some(passphrase.to_string()),
            None,
            Some(true),
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_c, &canon_c, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            std_fs::read_to_string(canon_c.join("a-after.md")).unwrap(),
            "Added after E2EE upgrade\n"
        );
        assert_eq!(
            std_fs::read_to_string(canon_c.join("c-offline.md")).unwrap(),
            "Written offline on C\n"
        );

        sync_vault_with_store(&store_a, &canon_a, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            std_fs::read_to_string(canon_a.join("c-offline.md")).unwrap(),
            "Written offline on C\n"
        );
    }

    #[tokio::test]
    async fn e2ee_existing_suffix_vault_self_heals_missing_legacy_beacon_once() {
        let server = MockS3Server::start();
        let tmp = TempDir::new().unwrap();
        let store_v1_a = tmp.path().join("store-v1-a");
        let store_v1_b = tmp.path().join("store-v1-b");
        let store_e2ee = tmp.path().join("store-e2ee");
        let vault_v1_a = tmp.path().join("ExampleV1A");
        let vault_v1_b = tmp.path().join("ExampleV1B");
        let vault_e2ee = tmp.path().join("ExampleE2ee");
        std_fs::create_dir_all(&vault_v1_a).unwrap();
        std_fs::create_dir_all(&vault_v1_b).unwrap();
        std_fs::create_dir_all(&vault_e2ee).unwrap();
        let canon_v1_a = std_fs::canonicalize(&vault_v1_a).unwrap();
        let canon_v1_b = std_fs::canonicalize(&vault_v1_b).unwrap();
        let canon_e2ee = std_fs::canonicalize(&vault_e2ee).unwrap();
        let suppression = SuppressionRegistry::default();

        let legacy_prefix = "beread/example/";
        let e2ee_prefix = "beread/example-e2ee/";
        let passphrase = "example-e2ee-test-passphrase";

        // 1. Existing v1 plaintext vault under `beread/example/` synced by Device A and Device B.
        verify_and_save_vault_config_with_store(
            &store_v1_a,
            &canon_v1_a,
            make_test_e2ee_input(
                &server.endpoint(),
                legacy_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_v1_a.join("legacy.md"), "Example v1 content\n").unwrap();
        sync_vault_with_store(&store_v1_a, &canon_v1_a, &suppression, None)
            .await
            .unwrap();
        let legacy_vid = load_local_sync_state(&store_v1_a, &canon_v1_a)
            .unwrap()
            .bound_remote_vault_id
            .unwrap();

        verify_and_save_vault_config_with_store(
            &store_v1_b,
            &canon_v1_b,
            make_test_e2ee_input(
                &server.endpoint(),
                legacy_prefix,
                S3EncryptionMode::Standard,
                None,
                None,
                Some(true),
                None,
            ),
            true,
        )
        .await
        .unwrap();
        sync_vault_with_store(&store_v1_b, &canon_v1_b, &suppression, None)
            .await
            .unwrap();

        // 2a. An UNRELATED vault on a different device/store that merely shares `beread/example-e2ee/`
        //     naming MUST NOT write a beacon or claim `legacy_plaintext_prefix` on `beread/example/`.
        let store_unrelated = tmp.path().join("store-unrelated");
        let vault_unrelated = tmp.path().join("UnrelatedVault");
        std_fs::create_dir_all(&vault_unrelated).unwrap();
        let canon_unrelated = std_fs::canonicalize(&vault_unrelated).unwrap();
        verify_and_save_vault_config_with_store(
            &store_unrelated,
            &canon_unrelated,
            make_test_e2ee_input(
                &server.endpoint(),
                "beread/other-unrelated-e2ee/",
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        // Seed an unrelated v1 vault at `beread/other-unrelated/` owned by `store_v1_b`.
        let vault_other_v1 = tmp.path().join("OtherV1");
        std_fs::create_dir_all(&vault_other_v1).unwrap();
        let canon_other_v1 = std_fs::canonicalize(&vault_other_v1).unwrap();
        verify_and_save_vault_config_with_store(
            &store_v1_b,
            &canon_other_v1,
            make_test_e2ee_input(
                &server.endpoint(),
                "beread/other-unrelated/",
                S3EncryptionMode::Standard,
                None,
                None,
                None,
                None,
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_other_v1.join("foreign.md"), "Foreign vault\n").unwrap();
        sync_vault_with_store(&store_v1_b, &canon_other_v1, &suppression, None)
            .await
            .unwrap();
        sync_vault_with_store(&store_unrelated, &canon_unrelated, &suppression, None)
            .await
            .unwrap();
        assert!(
            !server
                .state
                .objects
                .lock()
                .unwrap()
                .contains_key(&migration_beacon_key("beread/other-unrelated/")),
            "unrelated *-e2ee/ vault must never write a beacon into a foreign plaintext prefix"
        );
        assert!(
            build_vault_config_view(&store_unrelated, &canon_unrelated)
                .unwrap()
                .legacy_plaintext_prefix
                .is_none()
        );

        // 2b. Existing upgraded `beread/example-e2ee/` vault on the SAME migrating device (`store_v1_a`,
        //     preserving `device_id` from `beread/example/devices/<device_id>.json`) created BEFORE beacon support existed
        //     (no beacon in `beread/example/devices/`, legacy_plaintext_prefix == None, legacy_beacon_checked == false).
        let _ = store_e2ee;
        let _ = canon_e2ee;
        let store_e2ee = store_v1_a.clone();
        let canon_e2ee = canon_v1_a.clone();
        let e2ee_view_init = verify_and_save_vault_config_with_store(
            &store_e2ee,
            &canon_e2ee,
            make_test_e2ee_input(
                &server.endpoint(),
                e2ee_prefix,
                S3EncryptionMode::E2ee,
                Some(passphrase),
                None,
                None,
                Some(true),
            ),
            true,
        )
        .await
        .unwrap();
        std_fs::write(canon_e2ee.join("legacy.md"), "Example v1 content\n").unwrap();

        let beacon_key = migration_beacon_key(legacy_prefix);
        assert!(
            !server.state.objects.lock().unwrap().contains_key(&beacon_key),
            "beacon must not exist prior to self-healing sync"
        );
        assert!(
            !load_local_sync_state(&store_e2ee, &canon_e2ee)
                .unwrap()
                .legacy_beacon_checked
        );

        // Pure local config read must issue zero network requests.
        let lists_before_cfg = server.state.list_count.load(Ordering::Relaxed);
        let gets_before_cfg = server.state.get_count.load(Ordering::Relaxed);
        let puts_before_cfg = server.state.put_count.load(Ordering::Relaxed);
        let cfg_before = build_vault_config_view(&store_e2ee, &canon_e2ee).unwrap();
        assert!(cfg_before.legacy_plaintext_prefix.is_none());
        assert_eq!(server.state.list_count.load(Ordering::Relaxed), lists_before_cfg);
        assert_eq!(server.state.get_count.load(Ordering::Relaxed), gets_before_cfg);
        assert_eq!(server.state.put_count.load(Ordering::Relaxed), puts_before_cfg);

        // 3. First E2EE sync self-heals the missing beacon and records legacy_plaintext_prefix.
        sync_vault_with_store(&store_e2ee, &canon_e2ee, &suppression, None)
            .await
            .unwrap();
        let beacon_bytes = server
            .state
            .objects
            .lock()
            .unwrap()
            .get(&beacon_key)
            .map(|(b, _)| b.clone())
            .expect("first E2EE sync on *-e2ee/ must backfill missing legacy migration beacon");
        let beacon: E2eeMigrationBeacon = serde_json::from_slice(&beacon_bytes).unwrap();
        assert_eq!(beacon.schema_version, SYNC_SCHEMA_VERSION_V2);
        assert_eq!(beacon.target_mode, S3EncryptionMode::E2ee);
        assert_eq!(beacon.from_prefix, legacy_prefix);
        assert_eq!(beacon.from_vault_id.as_deref(), Some(legacy_vid.as_str()));
        assert_eq!(beacon.to_prefix, e2ee_prefix);
        assert_eq!(beacon.to_vault_id, e2ee_view_init.vault_id);

        let cfg_after = build_vault_config_view(&store_e2ee, &canon_e2ee).unwrap();
        assert_eq!(
            cfg_after.legacy_plaintext_prefix.as_deref(),
            Some(legacy_prefix)
        );
        assert!(
            load_local_sync_state(&store_e2ee, &canon_e2ee)
                .unwrap()
                .legacy_beacon_checked
        );

        // 4. Second (idle) E2EE sync must NOT re-check legacy_prefix (exactly 1 LIST, 0 PUTs).
        let lists_before_second = server.state.list_count.load(Ordering::Relaxed);
        let puts_before_second = server.state.put_count.load(Ordering::Relaxed);
        sync_vault_with_store(&store_e2ee, &canon_e2ee, &suppression, None)
            .await
            .unwrap();
        assert_eq!(
            server.state.list_count.load(Ordering::Relaxed) - lists_before_second,
            1
        );
        assert_eq!(
            server.state.put_count.load(Ordering::Relaxed) - puts_before_second,
            0
        );

        // 5. Device B on old v1 prefix now automatically follows the self-healed beacon!
        let follow_b = sync_vault_with_store(&store_v1_b, &canon_v1_b, &suppression, None)
            .await
            .unwrap_err();
        assert_eq!(follow_b.code, "E2EE_MIGRATION_FOLLOWED_LOCKED");
        let view_b_after = build_vault_config_view(&store_v1_b, &canon_v1_b).unwrap();
        assert_eq!(view_b_after.prefix, e2ee_prefix);
        assert_eq!(view_b_after.encryption_mode, S3EncryptionMode::E2ee);

        // 6. Simulate mid-follow crash where `LocalSyncState` persisted `pending_follow_to_prefix`
        //    (`encryption_mode = Some(E2ee)`) while `credentials.json` was still `Standard` on `legacy_prefix`:
        //    next sync/view must deterministically complete the forward promotion instead of hitting `E2EE_DOWNGRADE_DETECTED`.
        let vk_b = canon_v1_b.to_string_lossy().into_owned();
        let mut stale_cred_b = load_credentials_store(&store_v1_b)
            .unwrap()
            .vaults
            .get(&vk_b)
            .cloned()
            .unwrap();
        stale_cred_b.prefix = legacy_prefix.to_string();
        stale_cred_b.encryption_mode = S3EncryptionMode::Standard;
        save_vault_credential(&store_v1_b, &vk_b, stale_cred_b).unwrap();
        let mut crashed_state_b = load_local_sync_state(&store_v1_b, &canon_v1_b).unwrap();
        crashed_state_b.pending_follow_to_prefix = Some(e2ee_prefix.to_string());
        save_local_sync_state(&store_v1_b, &canon_v1_b, &crashed_state_b).unwrap();

        let locked_after_recovery =
            sync_vault_with_store(&store_v1_b, &canon_v1_b, &suppression, None)
                .await
                .unwrap_err();
        assert_eq!(locked_after_recovery.code, "E2EE_KEY_LOCKED");
        let recovered_view_b = build_vault_config_view(&store_v1_b, &canon_v1_b).unwrap();
        assert_eq!(recovered_view_b.prefix, e2ee_prefix);
        assert_eq!(recovered_view_b.encryption_mode, S3EncryptionMode::E2ee);
        assert!(
            load_local_sync_state(&store_v1_b, &canon_v1_b)
                .unwrap()
                .pending_follow_to_prefix
                .is_none()
        );

        // 7. Pending beacon retry: if beacon write initially failed (`pending_legacy_beacon_publish = true`,
        //    `legacy_beacon_checked = false`), the next E2EE sync retries and republishes the beacon.
        server.state.objects.lock().unwrap().remove(&beacon_key);
        let mut pending_beacon_state = load_local_sync_state(&store_e2ee, &canon_e2ee).unwrap();
        pending_beacon_state.legacy_beacon_checked = false;
        pending_beacon_state.pending_legacy_beacon_publish = true;
        pending_beacon_state.pending_beacon_from_vault_id = Some(legacy_vid.clone());
        save_local_sync_state(&store_e2ee, &canon_e2ee, &pending_beacon_state).unwrap();

        sync_vault_with_store(&store_e2ee, &canon_e2ee, &suppression, None)
            .await
            .unwrap();
        assert!(
            server.state.objects.lock().unwrap().contains_key(&beacon_key),
            "pending_legacy_beacon_publish must retry and write the missing beacon on next sync"
        );
        let cleared_state = load_local_sync_state(&store_e2ee, &canon_e2ee).unwrap();
        assert!(cleared_state.legacy_beacon_checked);
        assert!(!cleared_state.pending_legacy_beacon_publish);
    }
}
