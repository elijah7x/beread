//! Rolling file logging, log level persistence, in-memory ring buffer, and redacted diagnostics for BeRead.
//!
//! Directory layout:
//! - macOS:
//!   - Support / config: `~/Library/Application Support/<BeRead|BeRead Dev>/logging.json`
//!   - Logs:             `~/Library/Logs/<BeRead|BeRead Dev>/beread.log` (+ `beread.log.1`)
//! - Other platforms:
//!   - Support / config: `$HOME/.local/share/<BeRead|BeRead Dev>/logging.json`
//!   - Logs:             `<app_support_dir>/logs/beread.log` (+ `beread.log.1`)
//!
//! Security & retention policy:
//! - Directories are created with `0o700` permissions; symlinked target paths are refused.
//! - Log files and `logging.json` are created with `0o600` permissions (`O_NOFOLLOW` on Unix).
//! - All log targets and messages pass through pre-write redaction (`redact_log_message`) before hitting disk.
//! - `beread.log` atomically rotates to single backup `beread.log.1` at 1 MiB (`1_048_576` bytes),
//!   enforcing a strict `<= 2 MiB` cap (`1 MiB x 2`). Legacy `beread-*.log` files are pruned during
//!   housekeeping while symlinks and unrelated non-BeRead files are preserved.
//! - A bounded 256-entry in-memory ring buffer retains redacted log lines (including `debug` events
//!   in release builds when disk level is `info`) for diagnostics export and inspection.

use crate::CommandError;
use log::{Level, LevelFilter, Log, Metadata, Record};
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, TryLockError};
use std::time::{SystemTime, UNIX_EPOCH};

const CURRENT_LOG_FILENAME: &str = "beread.log";
const BACKUP_LOG_FILENAME: &str = "beread.log.1";
const LOG_CONFIG_FILENAME: &str = "logging.json";
const LOG_WRITER_BUF_BYTES: usize = 8 * 1024;
const MAX_LOG_FILE_BYTES: u64 = 1_048_576;
#[allow(dead_code)]
const MAX_ROTATED_FILES: usize = 1;
const MAX_TOTAL_LOG_BYTES: u64 = 2 * MAX_LOG_FILE_BYTES;
const MEMORY_RING_CAPACITY: usize = 256;
const DEFAULT_RECENT_LINES: usize = 200;
const MAX_RECENT_LINES: usize = 1000;
const MAX_FRONTEND_MESSAGE_BYTES: usize = 4096;
const MAX_CONFIG_FILE_BYTES: u64 = 64 * 1024;
const DIAGNOSTICS_MAX_LOG_LINES: usize = 80;

/// Returns the application directory name used under macOS Library or XDG share paths.
pub fn app_library_name() -> &'static str {
    if cfg!(debug_assertions) {
        "BeRead Dev"
    } else {
        "BeRead"
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Returns the application support directory (`~/Library/Application Support/<name>` on macOS,
/// `$HOME/.local/share/<name>` on other platforms).
pub fn app_support_dir() -> PathBuf {
    let base = home_dir().unwrap_or_else(std::env::temp_dir);
    #[cfg(target_os = "macos")]
    {
        base.join("Library")
            .join("Application Support")
            .join(app_library_name())
    }
    #[cfg(not(target_os = "macos"))]
    {
        base.join(".local").join("share").join(app_library_name())
    }
}

/// Returns the rolling log directory (`~/Library/Logs/<name>` on macOS,
/// `<app_support_dir>/logs` on other platforms).
pub fn log_dir_path() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        let base = home_dir().unwrap_or_else(std::env::temp_dir);
        base.join("Library").join("Logs").join(app_library_name())
    }
    #[cfg(not(target_os = "macos"))]
    {
        app_support_dir().join("logs")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogInfo {
    pub log_dir: String,
    pub current_log_path: String,
    pub level: String,
    pub total_bytes: u64,
    pub cleanable_bytes: u64,
    pub file_count: usize,
    pub cleanable_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub timestamp: String,
    pub level: String,
    pub target: String,
    pub message: String,
    pub raw: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLogConfig {
    level: String,
}

struct LogWriter {
    log_dir: PathBuf,
    current_log_path: PathBuf,
    file: Option<BufWriter<File>>,
    current_size: u64,
    mirror_stderr: bool,
    disabled_reason: Option<String>,
    ring: VecDeque<String>,
}

/// Managed Tauri state holding log paths, persisted level, and synchronized file writer.
#[derive(Clone)]
pub struct LogState {
    log_dir: PathBuf,
    current_log_path: PathBuf,
    config_path: PathBuf,
    level: Arc<Mutex<String>>,
    disk_level: Arc<AtomicU8>,
    writer: Arc<Mutex<LogWriter>>,
}

struct BeReadLogger {
    writer: Arc<Mutex<LogWriter>>,
    disk_level: Arc<AtomicU8>,
}

fn level_filter_to_u8(filter: LevelFilter) -> u8 {
    match filter {
        LevelFilter::Off => 0,
        LevelFilter::Error => 1,
        LevelFilter::Warn => 2,
        LevelFilter::Info => 3,
        LevelFilter::Debug => 4,
        LevelFilter::Trace => 5,
    }
}

fn u8_to_level_filter(raw: u8) -> LevelFilter {
    match raw {
        0 => LevelFilter::Off,
        1 => LevelFilter::Error,
        2 => LevelFilter::Warn,
        3 => LevelFilter::Info,
        4 => LevelFilter::Debug,
        _ => LevelFilter::Trace,
    }
}

fn effective_max_level(disk_filter: LevelFilter) -> LevelFilter {
    if disk_filter < LevelFilter::Debug {
        LevelFilter::Debug
    } else {
        disk_filter
    }
}

fn is_app_target(target: &str) -> bool {
    target == "beread"
        || target.starts_with("beread::")
        || target.starts_with("beread_lib")
        || target.starts_with("frontend::")
        || target == "app"
}

impl Log for BeReadLogger {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        let disk = u8_to_level_filter(self.disk_level.load(Ordering::Relaxed));
        if metadata.level() <= disk {
            return true;
        }
        metadata.level() == Level::Debug && is_app_target(metadata.target())
    }

    fn log(&self, record: &Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let disk = u8_to_level_filter(self.disk_level.load(Ordering::Relaxed));
        let write_to_disk = record.level() <= disk;
        let redacted_target = redact_log_message(record.target());
        let raw_msg = record.args().to_string();
        let redacted_msg = redact_log_message(&raw_msg);
        let line = format_log_line(
            SystemTime::now(),
            record.level(),
            &redacted_target,
            &redacted_msg,
        );
        let mut guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.record_formatted_line(&line, record.level(), write_to_disk);
    }

    fn flush(&self) {
        if let Ok(mut guard) = self.writer.lock() {
            guard.flush();
        }
    }
}

fn default_log_level() -> &'static str {
    if cfg!(debug_assertions) {
        "debug"
    } else {
        "info"
    }
}

fn parse_configurable_level(raw: &str) -> Option<(&'static str, LevelFilter)> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "error" => Some(("error", LevelFilter::Error)),
        "warn" => Some(("warn", LevelFilter::Warn)),
        "info" => Some(("info", LevelFilter::Info)),
        "debug" => Some(("debug", LevelFilter::Debug)),
        "trace" => Some(("trace", LevelFilter::Trace)),
        _ => None,
    }
}

fn parse_event_level(raw: &str) -> Option<Level> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "error" => Some(Level::Error),
        "warn" | "warning" => Some(Level::Warn),
        "info" => Some(Level::Info),
        "debug" => Some(Level::Debug),
        "trace" => Some(Level::Trace),
        _ => None,
    }
}

fn level_severity_rank(raw: &str) -> Option<u8> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "trace" => Some(0),
        "debug" => Some(1),
        "info" => Some(2),
        "warn" | "warning" => Some(3),
        "error" => Some(4),
        _ => None,
    }
}

/// Converts a Unix timestamp (seconds since 1970-01-01T00:00:00Z) into UTC
/// `(year, month, day, hour, minute, second)` using Howard Hinnant's civil-from-days algorithm.
fn unix_secs_to_utc_parts(total_secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (total_secs / 86_400) as i64;
    let rem = total_secs % 86_400;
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

fn format_utc_iso_millis(time: SystemTime) -> String {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let (year, month, day, hour, minute, second) = unix_secs_to_utc_parts(dur.as_secs());
    let millis = dur.subsec_millis();
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn format_utc_date(time: SystemTime) -> String {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let (year, month, day, _, _, _) = unix_secs_to_utc_parts(dur.as_secs());
    format!("{year:04}-{month:02}-{day:02}")
}

fn sanitize_target(target: &str) -> String {
    let mut out = String::with_capacity(target.len());
    for ch in target.trim().chars() {
        if ch.is_control() || ch == '[' || ch == ']' || ch.is_whitespace() {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    if out.is_empty() {
        "app".to_string()
    } else {
        out
    }
}

fn sanitize_frontend_target(target: &str) -> String {
    let trimmed = target.trim();
    let without_prefix = trimmed.strip_prefix("frontend::").unwrap_or(trimmed);
    let clean = sanitize_target(without_prefix);
    format!("frontend::{clean}")
}

fn sanitize_single_line_message(message: &str) -> String {
    let mut out = String::with_capacity(message.len());
    let mut chars = message.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("\\n");
            }
            '\n' => out.push_str("\\n"),
            '\0' => out.push(' '),
            c if c.is_control() && c != '\t' => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let suffix = "...";
    if max_bytes <= suffix.len() {
        let mut end = max_bytes;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        return s[..end].to_string();
    }
    let mut end = max_bytes - suffix.len();
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + suffix.len());
    out.push_str(&s[..end]);
    out.push_str(suffix);
    out
}

fn format_log_line(time: SystemTime, level: Level, target: &str, message: &str) -> String {
    let ts = format_utc_iso_millis(time);
    let redacted_target = redact_log_message(target);
    let clean_target = sanitize_target(&redacted_target);
    let clean_msg = sanitize_single_line_message(message);
    format!("{ts} [{}] [{clean_target}] {clean_msg}", level.as_str())
}

fn looks_like_iso_timestamp(ts: &str) -> bool {
    if !ts.is_ascii() || ts.len() != 24 {
        return false;
    }
    let b = ts.as_bytes();
    b[0..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
        && b[10] == b'T'
        && b[11..13].iter().all(u8::is_ascii_digit)
        && b[13] == b':'
        && b[14..16].iter().all(u8::is_ascii_digit)
        && b[16] == b':'
        && b[17..19].iter().all(u8::is_ascii_digit)
        && b[19] == b'.'
        && b[20..23].iter().all(u8::is_ascii_digit)
        && b[23] == b'Z'
}

fn parse_log_line(raw: &str) -> LogEntry {
    if let Some((ts, rest)) = raw.split_once(' ') {
        if looks_like_iso_timestamp(ts) {
            if let Some(after_l1) = rest.strip_prefix('[') {
                if let Some((lvl_raw, rest2)) = after_l1.split_once("] [") {
                    if let Some((target, rest3)) = rest2.split_once(']') {
                        let message = rest3.strip_prefix(' ').unwrap_or(rest3).to_string();
                        return LogEntry {
                            timestamp: ts.to_string(),
                            level: lvl_raw.trim().to_ascii_lowercase(),
                            target: target.to_string(),
                            message,
                            raw: raw.to_string(),
                        };
                    }
                }
            }
        }
    }

    LogEntry {
        timestamp: String::new(),
        level: "info".to_string(),
        target: String::new(),
        message: raw.to_string(),
        raw: raw.to_string(),
    }
}

fn is_legacy_log_filename(name: &str) -> bool {
    name != CURRENT_LOG_FILENAME
        && name != BACKUP_LOG_FILENAME
        && name.is_ascii()
        && name.starts_with("beread-")
        && name.ends_with(".log")
}

fn is_rotated_log_filename(name: &str) -> bool {
    name == BACKUP_LOG_FILENAME || is_legacy_log_filename(name)
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to use symlinked directory: {}",
                dir.display()
            ));
        }
        if !meta.is_dir() {
            return Err(format!(
                "Expected directory but found non-directory: {}",
                dir.display()
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        }
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(dir)
            .map_err(|e| format!("Failed to create directory {}: {e}", dir.display()))?;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }

    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)
            .map_err(|e| format!("Failed to create directory {}: {e}", dir.display()))?;
    }

    let meta = fs::symlink_metadata(dir)
        .map_err(|e| format!("Failed to inspect directory {}: {e}", dir.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "Unsafe directory state after creation: {}",
            dir.display()
        ));
    }
    Ok(())
}

fn open_current_log_file(path: &Path) -> Result<(File, u64), String> {
    if let Some(parent) = path.parent() {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to open log file in symlinked directory: {}",
                    parent.display()
                ));
            }
        }
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to open symlinked log file: {}",
                path.display()
            ));
        }
        if !meta.is_file() {
            return Err(format!("Log path is not a regular file: {}", path.display()));
        }
    }

    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }

    let file = opts
        .open(path)
        .map_err(|e| format!("Failed to open log file {}: {e}", path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }

    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    Ok((file, size))
}

fn open_log_file_for_read(path: &Path) -> Result<Option<File>, CommandError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_LOG_PATH",
                    "Refusing to read symlinked log file",
                ));
            }
            if !meta.is_file() {
                return Err(CommandError::new(
                    "INVALID_LOG_PATH",
                    "Current log path is not a regular file",
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect current log file", e)),
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }

    opts.open(path)
        .map(Some)
        .map_err(|e| CommandError::io("Failed to open current log file for reading", e))
}

fn safe_remove_regular_file(path: &Path) -> bool {
    if path.file_name().and_then(|n| n.to_str()) == Some(CURRENT_LOG_FILENAME) {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return false;
    }
    fs::remove_file(path).is_ok()
}

fn truncate_current_log_file(path: &Path) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to truncate log file in symlinked directory: {}",
                    parent.display()
                ));
            }
        }
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to truncate symlinked log file: {}",
                path.display()
            ));
        }
        if !meta.is_file() {
            return Err(format!("Log path is not a regular file: {}", path.display()));
        }
    }

    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }

    let file = opts
        .open(path)
        .map_err(|e| format!("Failed to truncate log file {}: {e}", path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }

    Ok(file)
}

struct RotatedLogEntry {
    path: PathBuf,
    name: String,
    size: u64,
    mtime: SystemTime,
}

fn collect_rotated_logs(log_dir: &Path) -> Vec<RotatedLogEntry> {
    let Ok(rd) = fs::read_dir(log_dir) else {
        return Vec::new();
    };
    let mut rotated = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_rotated_log_filename(&name) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
        rotated.push(RotatedLogEntry {
            path,
            name,
            size: meta.len(),
            mtime,
        });
    }
    // Sort `beread.log.1` first (newest backup), `beread-current.log` second (active pre-upgrade log),
    // then legacy timestamped rotated files newest-first by mtime/name.
    rotated.sort_by(|a, b| {
        let tier = |name: &str| -> u8 {
            if name == BACKUP_LOG_FILENAME {
                2
            } else if name == "beread-current.log" {
                1
            } else {
                0
            }
        };
        tier(&b.name)
            .cmp(&tier(&a.name))
            .then_with(|| b.mtime.cmp(&a.mtime))
            .then_with(|| b.name.cmp(&a.name))
    });
    rotated
}

fn read_line_aligned_tail_bytes(path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
    if max_bytes == 0 {
        return Some(Vec::new());
    }
    let mut file = open_log_file_for_read(path).ok().flatten()?;
    let len = file.metadata().ok()?.len();
    if len == 0 {
        return Some(Vec::new());
    }
    if len <= max_bytes as u64 {
        let mut buf = Vec::with_capacity(len as usize);
        file.read_to_end(&mut buf).ok()?;
        return Some(buf);
    }
    let offset = len - max_bytes as u64;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = Vec::with_capacity(max_bytes);
    std::io::Read::by_ref(&mut file)
        .take(max_bytes as u64)
        .read_to_end(&mut buf)
        .ok()?;
    if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
        if pos + 1 < buf.len() {
            return Some(buf[pos + 1..].to_vec());
        }
    }
    // Ensure valid UTF-8 boundary if a single line spans the whole slice.
    let start = (0..4.min(buf.len()))
        .find(|&i| std::str::from_utf8(&buf[i..]).is_ok())
        .unwrap_or(0);
    Some(buf[start..].to_vec())
}

fn write_private_log_bytes(dest: &Path, bytes: &[u8]) -> bool {
    let Ok(mut file) = truncate_current_log_file(dest) else {
        return false;
    };
    file.write_all(bytes).is_ok() && file.flush().is_ok()
}

fn rename_to_private_log_slot(src: &Path, dest: &Path) -> bool {
    if let Ok(dest_meta) = fs::symlink_metadata(dest) {
        if dest_meta.file_type().is_symlink() || !dest_meta.is_file() {
            return false;
        }
    }
    if fs::rename(src, dest).is_err() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dest, fs::Permissions::from_mode(0o600));
    }
    true
}

/// Migrates recent pre-upgrade logs (`beread-current.log` and newest `beread-*.log` files)
/// into vacant `beread.log` and `beread.log.1` slots within the `1 MiB x 2` (`<= 2 MiB`) budget
/// so upgrading never discards recent diagnostic records.
fn migrate_legacy_logs_if_needed(log_dir: &Path, current_log_path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(log_dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return;
        }
    } else {
        return;
    }

    if let Ok(meta) = fs::symlink_metadata(current_log_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return;
        }
    }
    let backup_path = log_dir.join(BACKUP_LOG_FILENAME);
    if let Ok(meta) = fs::symlink_metadata(&backup_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return;
        }
    }

    let mut current_exists = fs::symlink_metadata(current_log_path).is_ok();
    let mut backup_exists = fs::symlink_metadata(&backup_path).is_ok();
    if current_exists && backup_exists {
        return;
    }

    let legacy: Vec<RotatedLogEntry> = collect_rotated_logs(log_dir)
        .into_iter()
        .filter(|e| e.name != BACKUP_LOG_FILENAME)
        .collect();
    if legacy.is_empty() {
        return;
    }

    let mut next_idx = 0usize;

    // 1. Populate `beread.log` on first launch after upgrade when it does not exist yet.
    if !current_exists {
        let newest = &legacy[0];
        next_idx = 1;
        if newest.size < MAX_LOG_FILE_BYTES {
            if rename_to_private_log_slot(&newest.path, current_log_path) {
                current_exists = true;
            }
        } else if !backup_exists {
            // Legacy active log is >= 1 MiB (old cap was 2 MiB): split its tail across
            // `beread.log.1` (older <= 1 MiB) and `beread.log` (newest < 1 MiB).
            if let Some(tail) =
                read_line_aligned_tail_bytes(&newest.path, MAX_TOTAL_LOG_BYTES as usize)
            {
                let max_file = MAX_LOG_FILE_BYTES as usize;
                if tail.len() >= max_file {
                    let desired_curr = (max_file / 2).min(tail.len());
                    let tentative_split = tail.len() - desired_curr;
                    let split_at = tail[tentative_split..]
                        .iter()
                        .position(|&b| b == b'\n')
                        .map(|p| tentative_split + p + 1)
                        .filter(|&idx| idx < tail.len() && idx <= max_file)
                        .unwrap_or_else(|| tail.len().saturating_sub(max_file - 1).min(max_file));
                    let older_part = &tail[..split_at.min(max_file)];
                    let newer_part = &tail[split_at..];
                    if !older_part.is_empty() && write_private_log_bytes(&backup_path, older_part) {
                        backup_exists = true;
                    }
                    if write_private_log_bytes(current_log_path, newer_part) {
                        current_exists = true;
                    }
                } else if write_private_log_bytes(current_log_path, &tail) {
                    current_exists = true;
                }
                if current_exists {
                    let _ = safe_remove_regular_file(&newest.path);
                }
            }
        } else if let Some(tail) =
            read_line_aligned_tail_bytes(&newest.path, (MAX_LOG_FILE_BYTES - 1) as usize)
        {
            if write_private_log_bytes(current_log_path, &tail) {
                let _ = safe_remove_regular_file(&newest.path);
                current_exists = true;
            }
        }
    }

    // 2. Populate `beread.log.1` from the newest remaining legacy logs within the <= 2 MiB budget.
    if !backup_exists && next_idx < legacy.len() {
        let current_size = if current_exists {
            fs::symlink_metadata(current_log_path)
                .ok()
                .map(|m| m.len())
                .unwrap_or(0)
        } else {
            0
        };
        let backup_budget = MAX_TOTAL_LOG_BYTES
            .saturating_sub(current_size)
            .min(MAX_LOG_FILE_BYTES) as usize;

        if backup_budget > 0 {
            let remaining = &legacy[next_idx..];
            if remaining.len() == 1 && remaining[0].size <= backup_budget as u64 {
                let _ = rename_to_private_log_slot(&remaining[0].path, &backup_path);
            } else {
                // Take as many newest legacy files as needed to fill `backup_budget`, then
                // concatenate them in chronological (oldest -> newest) order.
                let mut selected_indices = Vec::new();
                let mut gathered = 0usize;
                for (offset, entry) in remaining.iter().enumerate() {
                    if entry.size == 0 {
                        continue;
                    }
                    selected_indices.push(next_idx + offset);
                    gathered = gathered.saturating_add(entry.size as usize);
                    if gathered >= backup_budget {
                        break;
                    }
                }
                let mut combined = Vec::new();
                for &idx in selected_indices.iter().rev() {
                    if let Some(mut chunk) =
                        read_line_aligned_tail_bytes(&legacy[idx].path, backup_budget)
                    {
                        if !combined.is_empty() && !combined.ends_with(b"\n") {
                            combined.push(b'\n');
                        }
                        combined.append(&mut chunk);
                    }
                }
                let slice_to_write: &[u8] = if combined.len() <= backup_budget {
                    &combined
                } else {
                    let raw_tail = &combined[combined.len() - backup_budget..];
                    if let Some(pos) = raw_tail.iter().position(|&b| b == b'\n') {
                        if pos + 1 < raw_tail.len() {
                            &raw_tail[pos + 1..]
                        } else {
                            raw_tail
                        }
                    } else {
                        let start = (0..4.min(raw_tail.len()))
                            .find(|&i| std::str::from_utf8(&raw_tail[i..]).is_ok())
                            .unwrap_or(0);
                        &raw_tail[start..]
                    }
                };
                if !slice_to_write.is_empty() && write_private_log_bytes(&backup_path, slice_to_write)
                {
                    for &idx in &selected_indices {
                        let _ = safe_remove_regular_file(&legacy[idx].path);
                    }
                }
            }
        }
    }
}

fn prune_rotated_logs(log_dir: &Path, current_log_path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(log_dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return;
        }
    } else {
        return;
    }

    // Migrate recent legacy logs into vacant `beread.log` / `beread.log.1` slots before pruning.
    migrate_legacy_logs_if_needed(log_dir, current_log_path);

    let current_size = fs::symlink_metadata(current_log_path)
        .ok()
        .filter(|m| !m.file_type().is_symlink() && m.is_file())
        .map(|m| m.len())
        .unwrap_or(0);

    let rotated = collect_rotated_logs(log_dir);
    let mut backup: Option<RotatedLogEntry> = None;

    // 1. Prune all legacy `beread-*.log` files (preserving symlinks and unrelated non-beread files).
    for item in rotated {
        if item.name == BACKUP_LOG_FILENAME {
            backup = Some(item);
        } else {
            let _ = safe_remove_regular_file(&item.path);
        }
    }

    // 2. Enforce strict <= 2 MiB total cap across `beread.log` + `beread.log.1`.
    if let Some(backup_item) = backup {
        if current_size.saturating_add(backup_item.size) > MAX_TOTAL_LOG_BYTES {
            let _ = safe_remove_regular_file(&backup_item.path);
        }
    }
}

impl LogWriter {
    fn new(log_dir: PathBuf, current_log_path: PathBuf, mirror_stderr: bool) -> Self {
        let mut writer = Self {
            log_dir,
            current_log_path,
            file: None,
            current_size: 0,
            mirror_stderr,
            disabled_reason: None,
            ring: VecDeque::with_capacity(MEMORY_RING_CAPACITY),
        };
        if let Err(err) = ensure_private_dir(&writer.log_dir) {
            let _ = writeln!(std::io::stderr(), "[beread::logging] {err}");
            writer.disabled_reason = Some(err);
            return writer;
        }
        writer.startup_housekeeping();
        writer
    }

    fn push_ring(&mut self, line: &str) {
        if self.ring.len() >= MEMORY_RING_CAPACITY {
            self.ring.pop_front();
        }
        self.ring.push_back(line.to_string());
    }

    fn startup_housekeeping(&mut self) {
        migrate_legacy_logs_if_needed(&self.log_dir, &self.current_log_path);
        if let Ok(meta) = fs::symlink_metadata(&self.current_log_path) {
            if meta.file_type().is_symlink() {
                let err = format!(
                    "Refusing to use symlinked log file: {}",
                    self.current_log_path.display()
                );
                let _ = writeln!(std::io::stderr(), "[beread::logging] {err}");
                self.disabled_reason = Some(err);
                return;
            }
            if meta.is_file() && meta.len() >= MAX_LOG_FILE_BYTES {
                self.rotate_now(false);
            }
        }
        // Rotated/legacy log pruning is deferred out of synchronous init()
        // via `spawn_background_prune` after setup/window.show().
        match open_current_log_file(&self.current_log_path) {
            Ok((file, size)) => {
                self.file = Some(BufWriter::with_capacity(LOG_WRITER_BUF_BYTES, file));
                self.current_size = size;
            }
            Err(err) => {
                let _ = writeln!(std::io::stderr(), "[beread::logging] {err}");
                self.disabled_reason = Some(err);
            }
        }
    }

    fn rotate_now(&mut self, prune: bool) {
        if let Some(mut f) = self.file.take() {
            let _ = f.flush();
        }
        if let Ok(dir_meta) = fs::symlink_metadata(&self.log_dir) {
            if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
                self.disabled_reason = Some(format!(
                    "Refusing to rotate logs in unsafe directory: {}",
                    self.log_dir.display()
                ));
                return;
            }
        }
        let Ok(meta) = fs::symlink_metadata(&self.current_log_path) else {
            self.current_size = 0;
            return;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            self.disabled_reason = Some(format!(
                "Refusing to rotate unsafe log path: {}",
                self.current_log_path.display()
            ));
            return;
        }

        let backup_path = self.log_dir.join(BACKUP_LOG_FILENAME);
        if let Ok(backup_meta) = fs::symlink_metadata(&backup_path) {
            if backup_meta.file_type().is_symlink() || !backup_meta.is_file() {
                self.disabled_reason = Some(format!(
                    "Refusing to overwrite unsafe backup log path: {}",
                    backup_path.display()
                ));
                return;
            }
            #[cfg(windows)]
            {
                let _ = fs::remove_file(&backup_path);
            }
        }

        if let Err(err) = fs::rename(&self.current_log_path, &backup_path) {
            let _ = writeln!(
                std::io::stderr(),
                "[beread::logging] Failed to rotate log file: {err}"
            );
            return;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&backup_path, fs::Permissions::from_mode(0o600));
        }
        self.current_size = 0;
        if prune {
            prune_rotated_logs(&self.log_dir, &self.current_log_path);
        }
    }

    fn record_formatted_line(&mut self, line: &str, level: Level, write_to_disk: bool) {
        self.push_ring(line);
        if !write_to_disk {
            return;
        }
        if self.mirror_stderr {
            let _ = writeln!(std::io::stderr(), "{line}");
        }
        if self.disabled_reason.is_some() {
            return;
        }

        let incoming = line.len() as u64 + 1;
        if self.file.is_none() {
            match open_current_log_file(&self.current_log_path) {
                Ok((file, size)) => {
                    self.file = Some(BufWriter::with_capacity(LOG_WRITER_BUF_BYTES, file));
                    self.current_size = size;
                }
                Err(_) => return,
            }
        }

        if self.current_size >= MAX_LOG_FILE_BYTES
            || (self.current_size > 0
                && self.current_size.saturating_add(incoming) > MAX_LOG_FILE_BYTES)
        {
            self.rotate_now(true);
            if self.disabled_reason.is_some() {
                return;
            }
            match open_current_log_file(&self.current_log_path) {
                Ok((file, size)) => {
                    self.file = Some(BufWriter::with_capacity(LOG_WRITER_BUF_BYTES, file));
                    self.current_size = size;
                }
                Err(_) => return,
            }
        }

        if let Some(file) = self.file.as_mut() {
            let mut framed = Vec::with_capacity(line.len() + 1);
            framed.extend_from_slice(line.as_bytes());
            framed.push(b'\n');
            if file.write_all(&framed).is_ok() {
                if matches!(level, Level::Error | Level::Warn) {
                    let _ = file.flush();
                }
                self.current_size = self.current_size.saturating_add(incoming);
            }
        }
    }

    fn write_formatted_line(&mut self, line: &str, level: Level) {
        self.record_formatted_line(line, level, true);
    }

    fn flush(&mut self) {
        if let Some(file) = self.file.as_mut() {
            let _ = file.flush();
        }
        if self.mirror_stderr {
            let _ = std::io::stderr().flush();
        }
    }
}

impl Drop for LogWriter {
    fn drop(&mut self) {
        self.flush();
    }
}

fn read_persisted_level(config_path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(config_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_CONFIG_FILE_BYTES {
        return None;
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }

    let mut file = opts.open(config_path).ok()?;
    let mut raw = String::new();
    file.read_to_string(&mut raw).ok()?;
    let parsed: PersistedLogConfig = serde_json::from_str(&raw).ok()?;
    let (normalized, _) = parse_configurable_level(&parsed.level)?;
    Some(normalized.to_string())
}

fn write_persisted_level(config_path: &Path, level: &str) -> Result<(), CommandError> {
    let parent = config_path.parent().ok_or_else(|| {
        CommandError::new("INVALID_CONFIG_PATH", "Logging config path has no parent")
    })?;
    ensure_private_dir(parent).map_err(|msg| CommandError::new("UNSAFE_LOG_PATH", msg))?;

    if let Ok(meta) = fs::symlink_metadata(config_path) {
        if meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "UNSAFE_LOG_PATH",
                "Refusing to overwrite symlinked logging config",
            ));
        }
    }

    let payload = serde_json::to_vec_pretty(&PersistedLogConfig {
        level: level.to_string(),
    })
    .map_err(|e| {
        CommandError::new(
            "SERIALIZE_ERROR",
            format!("Failed to serialize logging config: {e}"),
        )
    })?;

    let tmp_name = format!(
        ".logging.json.tmp.{}.{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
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
        .map_err(|e| CommandError::io("Failed to create temporary logging config", e))?;

    if let Err(e) = file.write_all(&payload).and_then(|()| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(CommandError::io(
            "Failed to write temporary logging config",
            e,
        ));
    }
    drop(file);

    if let Err(e) = fs::rename(&tmp_path, config_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(CommandError::io("Failed to save logging config", e));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(config_path, fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

fn install_panic_hook(writer: Arc<Mutex<LogWriter>>) {
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_string()
        };
        let msg = redact_log_message(&format!("panic at {location}: {payload}"));
        let line = format_log_line(SystemTime::now(), Level::Error, "beread::panic", &msg);
        match writer.try_lock() {
            Ok(mut guard) => guard.write_formatted_line(&line, Level::Error),
            Err(TryLockError::Poisoned(poisoned)) => {
                poisoned.into_inner().write_formatted_line(&line, Level::Error);
            }
            Err(TryLockError::WouldBlock) => {
                let _ = writeln!(std::io::stderr(), "{line}");
            }
        }
        prev_hook(info);
    }));
}

const SECRET_KV_KEYS: &[&str] = &[
    "primary_api_key",
    "primary-api-key",
    "primaryapikey",
    "client_secret",
    "client-secret",
    "clientsecret",
    "refresh_token",
    "refresh-token",
    "refreshtoken",
    "code_verifier",
    "code-verifier",
    "codeverifier",
    "access_token",
    "access-token",
    "accesstoken",
    "session_key",
    "session-key",
    "sessionkey",
    "private_key",
    "private-key",
    "privatekey",
    "id_token",
    "id-token",
    "idtoken",
    "password",
    "api_key",
    "api-key",
    "apikey",
    "passwd",
    "secret",
    "token",
];

fn is_json_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SECRET_KV_KEYS.contains(&lower.as_str())
        || matches!(
            lower.as_str(),
            "authorization" | "x-api-key" | "x_api_key" | "cookie" | "set-cookie"
        )
}

fn is_horizontal_ws(b: u8) -> bool {
    b == b' ' || b == b'\t'
}

fn is_line_break_at(bytes: &[u8], i: usize) -> bool {
    if i >= bytes.len() {
        return true;
    }
    if bytes[i] == b'\r' || bytes[i] == b'\n' {
        return true;
    }
    bytes[i] == b'\\' && i + 1 < bytes.len() && (bytes[i + 1] == b'n' || bytes[i + 1] == b'r')
}

fn starts_with_ignore_ascii_case(bytes: &[u8], pos: usize, needle: &[u8]) -> bool {
    pos + needle.len() <= bytes.len() && bytes[pos..pos + needle.len()].eq_ignore_ascii_case(needle)
}

fn is_already_redacted_placeholder(val: &str) -> bool {
    if !val.starts_with("[REDACTED") || !val.ends_with(']') {
        return false;
    }
    let middle = &val["[REDACTED".len()..val.len() - 1];
    middle.is_empty()
        || (middle.starts_with('_')
            && middle[1..]
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b == b'_'))
}

fn is_bearer_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'-')
}

fn is_base64url_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

fn is_kv_value_stop(bytes: &[u8], pos: usize) -> bool {
    if is_line_break_at(bytes, pos) {
        return true;
    }
    let b = bytes[pos];
    b.is_ascii_whitespace()
        || matches!(
            b,
            b'&' | b';' | b',' | b')' | b']' | b'}' | b'"' | b'\'' | b'<' | b'>'
        )
}

fn redact_http_headers_and_bearer(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        // 1. Authorization header (full line up to CR/LF)
        if (i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_'))
            && starts_with_ignore_ascii_case(bytes, i, b"authorization")
        {
            let mut j = i + "authorization".len();
            while j < len && is_horizontal_ws(bytes[j]) {
                j += 1;
            }
            if j < len && (bytes[j] == b':' || bytes[j] == b'=') {
                j += 1;
                while j < len && is_horizontal_ws(bytes[j]) {
                    j += 1;
                }
                let val_start = j;
                while j < len && !is_line_break_at(bytes, j) {
                    j += 1;
                }
                if j > val_start {
                    out.push_str("Authorization: [REDACTED_AUTH]");
                    i = j;
                    continue;
                }
            }
        }

        // 2. Set-Cookie header (full line up to CR/LF)
        if (i == 0
            || (!bytes[i - 1].is_ascii_alphanumeric()
                && bytes[i - 1] != b'_'
                && bytes[i - 1] != b'-'))
            && starts_with_ignore_ascii_case(bytes, i, b"set-cookie")
        {
            let mut j = i + "set-cookie".len();
            while j < len && is_horizontal_ws(bytes[j]) {
                j += 1;
            }
            if j < len && (bytes[j] == b':' || bytes[j] == b'=') {
                j += 1;
                while j < len && is_horizontal_ws(bytes[j]) {
                    j += 1;
                }
                let val_start = j;
                while j < len && !is_line_break_at(bytes, j) {
                    j += 1;
                }
                if j > val_start {
                    out.push_str("Set-Cookie: [REDACTED_COOKIE]");
                    i = j;
                    continue;
                }
            }
        }

        // 3. Cookie header (full line up to CR/LF so semicolon-separated cookies are fully redacted)
        if (i == 0
            || (!bytes[i - 1].is_ascii_alphanumeric()
                && bytes[i - 1] != b'_'
                && bytes[i - 1] != b'-'))
            && starts_with_ignore_ascii_case(bytes, i, b"cookie")
        {
            let mut j = i + "cookie".len();
            while j < len && is_horizontal_ws(bytes[j]) {
                j += 1;
            }
            if j < len && (bytes[j] == b':' || bytes[j] == b'=') {
                j += 1;
                while j < len && is_horizontal_ws(bytes[j]) {
                    j += 1;
                }
                let val_start = j;
                while j < len && !is_line_break_at(bytes, j) {
                    j += 1;
                }
                if j > val_start {
                    out.push_str("Cookie: [REDACTED_COOKIE]");
                    i = j;
                    continue;
                }
            }
        }

        // 4. X-API-Key header
        if (i == 0
            || (!bytes[i - 1].is_ascii_alphanumeric()
                && bytes[i - 1] != b'_'
                && bytes[i - 1] != b'-'))
            && starts_with_ignore_ascii_case(bytes, i, b"x-api-key")
        {
            let mut j = i + "x-api-key".len();
            while j < len && is_horizontal_ws(bytes[j]) {
                j += 1;
            }
            if j < len && (bytes[j] == b':' || bytes[j] == b'=') {
                j += 1;
                while j < len && is_horizontal_ws(bytes[j]) {
                    j += 1;
                }
                let val_start = j;
                while j < len && !bytes[j].is_ascii_whitespace() && !is_line_break_at(bytes, j) {
                    j += 1;
                }
                if j > val_start {
                    out.push_str("X-API-Key: [REDACTED_KEY]");
                    i = j;
                    continue;
                }
            }
        }

        // 5. Bearer <token>
        if (i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_'))
            && starts_with_ignore_ascii_case(bytes, i, b"bearer")
        {
            let mut j = i + "bearer".len();
            let ws_start = j;
            while j < len && is_horizontal_ws(bytes[j]) {
                j += 1;
            }
            if j > ws_start {
                let tok_start = j;
                while j < len && is_bearer_token_char(bytes[j]) {
                    j += 1;
                }
                while j < len && bytes[j] == b'=' {
                    j += 1;
                }
                if j > tok_start {
                    out.push_str("Bearer [REDACTED]");
                    i = j;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_cli_flag_boundary_before(bytes: &[u8], i: usize) -> bool {
    i == 0
        || bytes[i - 1].is_ascii_whitespace()
        || matches!(bytes[i - 1], b'(' | b'[' | b'{' | b'"' | b'\'' | b',' | b';')
}

fn is_cli_token_stop(bytes: &[u8], pos: usize) -> bool {
    if is_line_break_at(bytes, pos) {
        return true;
    }
    let b = bytes[pos];
    b.is_ascii_whitespace() || matches!(b, b')' | b']' | b'}' | b',' | b';' | b'"' | b'\'')
}

/// Redacts macOS `security` CLI secret flags:
/// - `-X <HEX>` / `-X=<HEX>` -> `-X <redacted-hex>` (or `-X=<redacted-hex>`)
/// - `-w <secret>` / `-w=<secret>` -> `-w <redacted>` (or `-w=<redacted>`)
fn redact_cli_security_flags(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'-'
            && i + 2 <= len
            && (bytes[i + 1] == b'X' || bytes[i + 1] == b'w')
            && is_cli_flag_boundary_before(bytes, i)
        {
            let flag = bytes[i + 1];
            let sep_pos = i + 2;
            let (sep_is_eq, val_start) = if sep_pos < len && bytes[sep_pos] == b'=' {
                (true, sep_pos + 1)
            } else if sep_pos < len && is_horizontal_ws(bytes[sep_pos]) {
                let mut j = sep_pos;
                while j < len && is_horizontal_ws(bytes[j]) {
                    j += 1;
                }
                (false, j)
            } else {
                (false, len)
            };

            if val_start < len && !is_line_break_at(bytes, val_start) {
                if flag == b'X' {
                    if bytes[val_start..].starts_with(b"<redacted-hex>") {
                        let end = val_start + "<redacted-hex>".len();
                        out.push_str(&input[i..end]);
                        i = end;
                        continue;
                    }
                    let (hex_slice, end_pos) =
                        if bytes[val_start] == b'"' || bytes[val_start] == b'\'' {
                            let q = bytes[val_start];
                            if let Some(q_end) = scan_quoted_literal_end(bytes, val_start, q) {
                                (&input[val_start + 1..q_end], q_end + 1)
                            } else {
                                ("", val_start)
                            }
                        } else {
                            let mut j = val_start;
                            while j < len && !is_cli_token_stop(bytes, j) {
                                j += 1;
                            }
                            (&input[val_start..j], j)
                        };
                    if hex_slice.len() >= 2 && hex_slice.bytes().all(|b| b.is_ascii_hexdigit()) {
                        if sep_is_eq {
                            out.push_str("-X=<redacted-hex>");
                        } else {
                            out.push_str("-X <redacted-hex>");
                        }
                        i = end_pos;
                        continue;
                    }
                } else {
                    // `-w <secret>`: skip boolean `-w` followed by another flag (`-a`, `-s`, ...)
                    if bytes[val_start..].starts_with(b"<redacted>") {
                        let end = val_start + "<redacted>".len();
                        out.push_str(&input[i..end]);
                        i = end;
                        continue;
                    }
                    let end_pos = if bytes[val_start] == b'"' || bytes[val_start] == b'\'' {
                        let q = bytes[val_start];
                        scan_quoted_literal_end(bytes, val_start, q).map(|e| e + 1)
                    } else if bytes[val_start] == b'-' {
                        None
                    } else {
                        let mut j = val_start;
                        while j < len && !is_cli_token_stop(bytes, j) {
                            j += 1;
                        }
                        (j > val_start).then_some(j)
                    };
                    if let Some(end) = end_pos {
                        if sep_is_eq {
                            out.push_str("-w=<redacted>");
                        } else {
                            out.push_str("-w <redacted>");
                        }
                        i = end;
                        continue;
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Redacts OAuth `[?&]code=<value>` query parameters while preserving surrounding URL structure.
fn redact_oauth_query_codes(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if (bytes[i] == b'?' || bytes[i] == b'&')
            && starts_with_ignore_ascii_case(bytes, i + 1, b"code=")
        {
            let val_start = i + 1 + "code=".len();
            if val_start < len && !is_line_break_at(bytes, val_start) {
                if bytes[val_start] == b'[' {
                    if let Some(close_rel) = input[val_start..].find(']') {
                        let candidate = &input[val_start..=val_start + close_rel];
                        if is_already_redacted_placeholder(candidate) {
                            out.push_str(&input[i..=val_start + close_rel]);
                            i = val_start + close_rel + 1;
                            continue;
                        }
                    }
                }
                let mut j = val_start;
                while j < len && !is_kv_value_stop(bytes, j) && bytes[j] != b'#' {
                    j += 1;
                }
                if j > val_start {
                    out.push_str(&input[i..val_start]);
                    out.push_str("[REDACTED]");
                    i = j;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn scan_quoted_literal_end(bytes: &[u8], start: usize, quote: u8) -> Option<usize> {
    let mut j = start + 1;
    let len = bytes.len();
    while j < len && bytes[j] != b'\r' && bytes[j] != b'\n' {
        if bytes[j] == b'\\' && j + 1 < len {
            j += 2;
            continue;
        }
        if bytes[j] == quote {
            return Some(j);
        }
        j += 1;
    }
    None
}

fn redact_json_and_kv_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        // 1. Quoted JSON / object key: "api_key": "..." or 'password': '...'
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let kq = bytes[i];
            let max_end = (i + 1 + 40).min(len);
            let mut k_end = i + 1;
            while k_end < max_end
                && (bytes[k_end].is_ascii_alphanumeric()
                    || bytes[k_end] == b'_'
                    || bytes[k_end] == b'-')
            {
                k_end += 1;
            }
            if k_end > i + 1
                && k_end < len
                && bytes[k_end] == kq
                && is_json_secret_key(&input[i + 1..k_end])
            {
                let mut j = k_end + 1;
                while j < len && is_horizontal_ws(bytes[j]) {
                    j += 1;
                }
                if j < len && (bytes[j] == b':' || bytes[j] == b'=') {
                    j += 1;
                    while j < len && is_horizontal_ws(bytes[j]) {
                        j += 1;
                    }
                    let val_start = j;
                    if j < len && (bytes[j] == b'"' || bytes[j] == b'\'') {
                        let vq = bytes[j];
                        if let Some(v_end) = scan_quoted_literal_end(bytes, j, vq) {
                            out.push_str(&input[i..val_start]);
                            out.push(vq as char);
                            out.push_str("[REDACTED]");
                            out.push(vq as char);
                            i = v_end + 1;
                            continue;
                        }
                    } else if j < len {
                        while j < len && !is_kv_value_stop(bytes, j) {
                            j += 1;
                        }
                        let val = &input[val_start..j];
                        if !val.is_empty()
                            && !matches!(val, "null" | "true" | "false")
                            && !is_already_redacted_placeholder(val)
                        {
                            out.push_str(&input[i..val_start]);
                            out.push_str("[REDACTED]");
                            i = j;
                            continue;
                        }
                    }
                }
            }
        }

        // 2. Unquoted key=value / key: value secrets
        if i == 0 || !bytes[i - 1].is_ascii_alphanumeric() {
            let mut matched_key: Option<&str> = None;
            for key in SECRET_KV_KEYS {
                if starts_with_ignore_ascii_case(bytes, i, key.as_bytes()) {
                    let after_key = i + key.len();
                    if after_key < len
                        && (is_horizontal_ws(bytes[after_key])
                            || bytes[after_key] == b'='
                            || bytes[after_key] == b':')
                    {
                        matched_key = Some(*key);
                        break;
                    }
                }
            }

            if let Some(key) = matched_key {
                let mut j = i + key.len();
                while j < len && is_horizontal_ws(bytes[j]) {
                    j += 1;
                }
                if j < len && (bytes[j] == b'=' || bytes[j] == b':') {
                    j += 1;
                    while j < len && is_horizontal_ws(bytes[j]) {
                        j += 1;
                    }
                    let val_start = j;
                    if j < len && (bytes[j] == b'"' || bytes[j] == b'\'') {
                        let vq = bytes[j];
                        if let Some(v_end) = scan_quoted_literal_end(bytes, j, vq) {
                            out.push_str(&input[i..val_start]);
                            out.push(vq as char);
                            out.push_str("[REDACTED]");
                            out.push(vq as char);
                            i = v_end + 1;
                            continue;
                        }
                    } else if j < len {
                        // Preserve already-redacted placeholders such as [REDACTED] or [REDACTED_KEY].
                        let mut already_placeholder = false;
                        if bytes[j] == b'[' {
                            if let Some(close_rel) = input[j..].find(']') {
                                let candidate = &input[j..=j + close_rel];
                                if is_already_redacted_placeholder(candidate) {
                                    already_placeholder = true;
                                    out.push_str(&input[i..=j + close_rel]);
                                    i = j + close_rel + 1;
                                }
                            }
                        }
                        if already_placeholder {
                            continue;
                        }

                        while j < len && !is_kv_value_stop(bytes, j) {
                            j += 1;
                        }
                        let val = &input[val_start..j];
                        if !val.is_empty() && !matches!(val, "null" | "true" | "false") {
                            out.push_str(&input[i..val_start]);
                            out.push_str("[REDACTED]");
                            i = j;
                            continue;
                        }
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_jwts(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if (i == 0 || !is_base64url_char(bytes[i - 1]))
            && i + 3 <= len
            && &bytes[i..i + 3] == b"eyJ"
        {
            let mut j = i + 3;
            while j < len && is_base64url_char(bytes[j]) {
                j += 1;
            }
            if j - (i + 3) >= 6
                && j + 4 <= len
                && bytes[j] == b'.'
                && &bytes[j + 1..j + 4] == b"eyJ"
            {
                let p2_start = j + 4;
                let mut k = p2_start;
                while k < len && is_base64url_char(bytes[k]) {
                    k += 1;
                }
                if k - p2_start >= 6 && k < len && bytes[k] == b'.' {
                    let p3_start = k + 1;
                    let mut m = p3_start;
                    while m < len && is_base64url_char(bytes[m]) {
                        m += 1;
                    }
                    let sig_len = m - p3_start;
                    while m < len && bytes[m] == b'=' {
                        m += 1;
                    }
                    if sig_len >= 6 {
                        out.push_str("[REDACTED_JWT]");
                        i = m;
                        continue;
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn match_secret_prefix_end(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    if start > 0
        && (bytes[start - 1].is_ascii_alphanumeric()
            || bytes[start - 1] == b'_'
            || bytes[start - 1] == b'-')
    {
        return None;
    }

    let rest = &bytes[start..];

    // Ordered longest-prefix first so sk-ant- and sk-proj- match before generic sk-.
    let rules: &[(&[u8], usize, fn(u8) -> bool, bool)] = &[
        (
            b"sk-ant-",
            16,
            |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
            false,
        ),
        (
            b"sk-proj-",
            16,
            |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
            false,
        ),
        (
            b"sk-",
            16,
            |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
            false,
        ),
        (
            b"ya29.",
            16,
            |b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-',
            true,
        ),
        (
            b"GOCSPX-",
            12,
            |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
            false,
        ),
        (
            b"github_pat_",
            20,
            |b| b.is_ascii_alphanumeric() || b == b'_',
            false,
        ),
        (b"ghp_", 20, |b| b.is_ascii_alphanumeric(), false),
        (b"gho_", 20, |b| b.is_ascii_alphanumeric(), false),
        (b"ghu_", 20, |b| b.is_ascii_alphanumeric(), false),
        (b"ghs_", 20, |b| b.is_ascii_alphanumeric(), false),
        (b"ghr_", 20, |b| b.is_ascii_alphanumeric(), false),
        (
            b"sess-",
            12,
            |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
            false,
        ),
        (
            b"1//",
            12,
            |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.',
            true,
        ),
        (
            b"AIza",
            20,
            |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
            false,
        ),
    ];

    for &(prefix, min_tail, is_body, trim_trailing_dot) in rules {
        if rest.starts_with(prefix) {
            let mut end = start + prefix.len();
            while end < len && is_body(bytes[end]) {
                end += 1;
            }
            if trim_trailing_dot {
                while end > start + prefix.len() && bytes[end - 1] == b'.' {
                    end -= 1;
                }
            }
            if end - (start + prefix.len()) >= min_tail {
                return Some(end);
            }
        }
    }

    None
}

fn redact_secret_prefixes(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if let Some(end) = match_secret_prefix_end(bytes, i) {
            out.push_str("[REDACTED_KEY]");
            i = end;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_email_local_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_email_domain_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'.' || b == b'-'
}

fn is_valid_email_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.starts_with('.') || domain.ends_with('.') {
        return false;
    }
    let mut count = 0usize;
    let mut last = "";
    for label in domain.split('.') {
        if label.is_empty() || label.starts_with('-') || label.ends_with('-') {
            return false;
        }
        count += 1;
        last = label;
    }
    count >= 2 && last.len() >= 2 && last.bytes().all(|b| b.is_ascii_alphabetic())
}

fn redact_emails(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if (i == 0 || !is_email_local_char(bytes[i - 1])) && is_email_local_char(bytes[i]) {
            let mut local_start = i;
            while local_start < len && bytes[local_start] == b'.' {
                local_start += 1;
            }
            let mut local_end = local_start;
            while local_end < len && is_email_local_char(bytes[local_end]) {
                local_end += 1;
            }
            if local_end > local_start && local_end < len && bytes[local_end] == b'@' {
                let domain_start = local_end + 1;
                let mut domain_end = domain_start;
                while domain_end < len && is_email_domain_char(bytes[domain_end]) {
                    domain_end += 1;
                }
                while domain_end > domain_start && bytes[domain_end - 1] == b'.' {
                    domain_end -= 1;
                }
                if is_valid_email_domain(&input[domain_start..domain_end]) {
                    out.push_str(&input[i..local_start]);
                    out.push_str("[REDACTED_EMAIL]");
                    i = domain_end;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_path_prefix_boundary_before(bytes: &[u8], i: usize) -> bool {
    i == 0
        || (!bytes[i - 1].is_ascii_alphanumeric()
            && bytes[i - 1] != b'_'
            && bytes[i - 1] != b'-'
            && bytes[i - 1] != b'.')
}

fn is_path_prefix_boundary_after(bytes: &[u8], pos: usize) -> bool {
    if pos >= bytes.len() {
        return true;
    }
    let b = bytes[pos];
    b == b'/'
        || b == b'\\'
        || b.is_ascii_whitespace()
        || matches!(b, b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}' | b':')
}

fn collapse_exact_home_prefix(input: &str, home_prefix: &str) -> String {
    let trimmed = home_prefix.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed == "/" || trimmed.len() < 2 {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let needle = trimmed.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if is_path_prefix_boundary_before(bytes, i)
            && i + needle.len() <= len
            && &bytes[i..i + needle.len()] == needle
            && is_path_prefix_boundary_after(bytes, i + needle.len())
        {
            out.push('~');
            i += needle.len();
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn collapse_unix_home_prefixes(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if is_path_prefix_boundary_before(bytes, i) {
            let prefix_len = if bytes[i..].starts_with(b"/private/Users/") {
                Some("/private/Users/".len())
            } else if bytes[i..].starts_with(b"/Users/") {
                Some("/Users/".len())
            } else if bytes[i..].starts_with(b"/home/") {
                Some("/home/".len())
            } else {
                None
            };

            if let Some(plen) = prefix_len {
                let name_start = i + plen;
                let mut j = name_start;
                while j < len
                    && (bytes[j].is_ascii_alphanumeric()
                        || bytes[j] == b'.'
                        || bytes[j] == b'_'
                        || bytes[j] == b'-')
                {
                    j += 1;
                }
                let username = &input[name_start..j];
                if !username.is_empty()
                    && username != "."
                    && username != ".."
                    && is_path_prefix_boundary_after(bytes, j)
                {
                    out.push('~');
                    i = j;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_home_paths(input: &str) -> String {
    let step1 = if let Some(home) = home_dir() {
        let home_str = home.to_string_lossy();
        collapse_exact_home_prefix(input, home_str.as_ref())
    } else {
        input.to_string()
    };
    collapse_unix_home_prefixes(&step1)
}

/// Applies pre-write log redaction rules (idempotent):
/// - Full-line HTTP `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, and `Bearer` headers
/// - macOS `security` CLI `-X <HEX>` and `-w <secret>` secret flags
/// - OAuth `[?&]code=` query parameters
/// - Case-insensitive JSON and `key=value` secret fields (`primaryApiKey`, `code_verifier`, `session_key`, etc.)
/// - 3-part Base64URL JWTs (`eyJ...`)
/// - Common API/OAuth/session/GitHub/Google secret prefixes (`sk-`, `sess-`, `1//`, `ya29.`, `ghp_`, etc.)
/// - Email addresses
/// - User `$HOME`, `/private/Users/<name>`, `/Users/<name>`, and `/home/<name>` path prefixes collapsed to `~`
pub fn redact_log_message(input: &str) -> String {
    let s = redact_http_headers_and_bearer(input);
    let s = redact_cli_security_flags(&s);
    let s = redact_oauth_query_codes(&s);
    let s = redact_json_and_kv_secrets(&s);
    let s = redact_jwts(&s);
    let s = redact_secret_prefixes(&s);
    let s = redact_emails(&s);
    redact_home_paths(&s)
}

fn matches_min_level(entry_level: &str, min_rank: Option<u8>) -> bool {
    let Some(required) = min_rank else {
        return true;
    };
    let rank = level_severity_rank(entry_level).unwrap_or(2);
    rank >= required
}

fn read_tail_entries_from_file(
    path: &Path,
    limit: usize,
    min_rank: Option<u8>,
    matched_rev: &mut Vec<LogEntry>,
) -> Result<(), CommandError> {
    if matched_rev.len() >= limit {
        return Ok(());
    }
    let Some(mut file) = open_log_file_for_read(path)? else {
        return Ok(());
    };
    let file_len = file
        .metadata()
        .map_err(|e| CommandError::io("Failed to read log file metadata", e))?
        .len();
    if file_len == 0 {
        return Ok(());
    }

    const CHUNK_SIZE: u64 = 64 * 1024;
    let mut pos = file_len;
    let mut carry: Vec<u8> = Vec::new();

    while pos > 0 && matched_rev.len() < limit {
        let read_len = pos.min(CHUNK_SIZE) as usize;
        pos -= read_len as u64;
        file.seek(SeekFrom::Start(pos))
            .map_err(|e| CommandError::io("Failed to seek log file", e))?;
        let mut buf = vec![0u8; read_len];
        file.read_exact(&mut buf)
            .map_err(|e| CommandError::io("Failed to read log file", e))?;
        if !carry.is_empty() {
            buf.extend_from_slice(&carry);
            carry.clear();
        }

        let slice_start = if pos > 0 {
            if let Some(first_nl) = buf.iter().position(|&b| b == b'\n') {
                carry.extend_from_slice(&buf[..first_nl]);
                first_nl + 1
            } else {
                carry = buf;
                continue;
            }
        } else {
            0
        };

        let region = &buf[slice_start..];
        for raw_bytes in region.rsplit(|&b| b == b'\n') {
            let raw_bytes = raw_bytes.strip_suffix(b"\r").unwrap_or(raw_bytes);
            if raw_bytes.is_empty() {
                continue;
            }
            let line = String::from_utf8_lossy(raw_bytes);
            let entry = parse_log_line(&line);
            if matches_min_level(&entry.level, min_rank) {
                matched_rev.push(entry);
                if matched_rev.len() >= limit {
                    break;
                }
            }
        }
    }

    if pos == 0 && !carry.is_empty() && matched_rev.len() < limit {
        let raw_bytes = carry.strip_suffix(b"\r").unwrap_or(&carry);
        if !raw_bytes.is_empty() {
            let line = String::from_utf8_lossy(raw_bytes);
            let entry = parse_log_line(&line);
            if matches_min_level(&entry.level, min_rank) {
                matched_rev.push(entry);
            }
        }
    }

    Ok(())
}

impl LogState {
    fn new_with_paths(
        log_dir: PathBuf,
        config_path: PathBuf,
        initial_level: String,
        mirror_stderr: bool,
    ) -> Self {
        let (_, initial_filter) =
            parse_configurable_level(&initial_level).unwrap_or(("info", LevelFilter::Info));
        let current_log_path = log_dir.join(CURRENT_LOG_FILENAME);
        let writer = Arc::new(Mutex::new(LogWriter::new(
            log_dir.clone(),
            current_log_path.clone(),
            mirror_stderr,
        )));
        Self {
            log_dir,
            current_log_path,
            config_path,
            level: Arc::new(Mutex::new(initial_level)),
            disk_level: Arc::new(AtomicU8::new(level_filter_to_u8(initial_filter))),
            writer,
        }
    }

    /// Flushes any buffered log bytes to the underlying log file.
    pub fn flush(&self) {
        let mut guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.flush();
    }

    fn current_level(&self) -> String {
        self.level
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    fn snapshot_ring_lines(&self) -> Vec<String> {
        let guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.ring.iter().cloned().collect()
    }

    fn get_log_info_internal(&self) -> Result<LogInfo, CommandError> {
        if let Ok(meta) = fs::symlink_metadata(&self.log_dir) {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_LOG_PATH",
                    "Refusing to inspect symlinked log directory",
                ));
            }
        }

        let mut guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.flush();

        let (current_exists, current_bytes) = match fs::symlink_metadata(&self.current_log_path) {
            Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => (true, meta.len()),
            _ => (false, 0),
        };

        let rotated = collect_rotated_logs(&self.log_dir);
        let rotated_bytes: u64 = rotated.iter().map(|r| r.size).sum();
        let file_count = rotated.len() + usize::from(current_exists);
        let total_bytes = rotated_bytes.saturating_add(current_bytes);
        let cleanable_bytes = total_bytes;
        let cleanable_count = rotated.len() + usize::from(current_bytes > 0);

        Ok(LogInfo {
            log_dir: self.log_dir.to_string_lossy().into_owned(),
            current_log_path: self.current_log_path.to_string_lossy().into_owned(),
            level: self.current_level(),
            total_bytes,
            cleanable_bytes,
            file_count,
            cleanable_count,
        })
    }

    fn set_log_level_internal(&self, level: &str) -> Result<LogInfo, CommandError> {
        let Some((normalized, filter)) = parse_configurable_level(level) else {
            return Err(CommandError::new(
                "INVALID_LOG_LEVEL",
                format!(
                    "Unsupported log level '{level}'; expected one of: error, warn, info, debug, trace"
                ),
            ));
        };

        write_persisted_level(&self.config_path, normalized)?;
        {
            let mut guard = self
                .level
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = normalized.to_string();
        }
        self.disk_level
            .store(level_filter_to_u8(filter), Ordering::Relaxed);
        log::set_max_level(effective_max_level(filter));
        self.get_log_info_internal()
    }

    fn read_recent_logs_internal(
        &self,
        max_lines: Option<usize>,
        min_level: Option<&str>,
    ) -> Result<Vec<LogEntry>, CommandError> {
        let limit = match max_lines {
            Some(0) => return Ok(Vec::new()),
            Some(n) => n.min(MAX_RECENT_LINES),
            None => DEFAULT_RECENT_LINES,
        };

        let min_rank = match min_level.map(str::trim).filter(|s| !s.is_empty()) {
            Some(lvl) => Some(level_severity_rank(lvl).ok_or_else(|| {
                CommandError::new(
                    "INVALID_LOG_LEVEL",
                    format!(
                        "Unsupported min_level '{lvl}'; expected error, warn, info, debug, or trace"
                    ),
                )
            })?),
            None => None,
        };

        if let Ok(meta) = fs::symlink_metadata(&self.log_dir) {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_LOG_PATH",
                    "Refusing to read from symlinked log directory",
                ));
            }
        }

        // Flush any buffered writes before reading the tail.
        self.flush();

        let mut matched_rev: Vec<LogEntry> = Vec::with_capacity(limit.min(256));
        read_tail_entries_from_file(&self.current_log_path, limit, min_rank, &mut matched_rev)?;

        if matched_rev.len() < limit {
            let rotated = collect_rotated_logs(&self.log_dir);
            for item in rotated {
                if matched_rev.len() >= limit {
                    break;
                }
                let _ = read_tail_entries_from_file(&item.path, limit, min_rank, &mut matched_rev);
            }
        }

        matched_rev.reverse();

        // Merge ring-only entries (such as debug events retained in memory when disk level is info).
        let ring_lines = self.snapshot_ring_lines();
        if !ring_lines.is_empty() {
            let mut seen: HashSet<String> =
                matched_rev.iter().map(|entry| entry.raw.clone()).collect();
            let mut added_from_ring = false;
            for raw_line in ring_lines {
                if seen.contains(&raw_line) {
                    continue;
                }
                let entry = parse_log_line(&raw_line);
                if matches_min_level(&entry.level, min_rank) {
                    seen.insert(raw_line);
                    matched_rev.push(entry);
                    added_from_ring = true;
                }
            }
            if added_from_ring {
                matched_rev.sort_by(|a, b| {
                    b.timestamp
                        .is_empty()
                        .cmp(&a.timestamp.is_empty())
                        .then_with(|| a.timestamp.cmp(&b.timestamp))
                });
                if matched_rev.len() > limit {
                    let drop_count = matched_rev.len() - limit;
                    matched_rev.drain(0..drop_count);
                }
            }
        }

        Ok(matched_rev)
    }

    fn clear_old_logs_internal(&self) -> Result<(usize, u64, LogInfo), CommandError> {
        if let Ok(meta) = fs::symlink_metadata(&self.log_dir) {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_LOG_PATH",
                    "Refusing to clear logs in symlinked log directory",
                ));
            }
        }

        let (removed_count, removed_bytes) = {
            let mut guard = self
                .writer
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(mut f) = guard.file.take() {
                let _ = f.flush();
            }

            let rotated = collect_rotated_logs(&self.log_dir);
            let mut count = 0usize;
            let mut bytes = 0u64;
            for item in rotated {
                if safe_remove_regular_file(&item.path) {
                    count += 1;
                    bytes = bytes.saturating_add(item.size);
                }
            }

            if let Ok(meta) = fs::symlink_metadata(&self.current_log_path) {
                if meta.file_type().is_symlink() {
                    return Err(CommandError::new(
                        "UNSAFE_LOG_PATH",
                        "Refusing to clear symlinked log file",
                    ));
                }
                if meta.is_file() {
                    if meta.len() > 0 {
                        count += 1;
                        bytes = bytes.saturating_add(meta.len());
                    }
                    let file = truncate_current_log_file(&self.current_log_path)
                        .map_err(|msg| CommandError::new("IO_ERROR", msg))?;
                    guard.file = Some(BufWriter::with_capacity(LOG_WRITER_BUF_BYTES, file));
                    guard.current_size = 0;
                }
            }

            guard.ring.clear();
            (count, bytes)
        };

        let info = self.get_log_info_internal()?;
        Ok((removed_count, removed_bytes, info))
    }

    fn build_diagnostics_summary(&self, app_version: &str) -> Result<String, CommandError> {
        self.flush();
        let info = self.get_log_info_internal()?;
        let recent = self.read_recent_logs_internal(Some(DIAGNOSTICS_MAX_LOG_LINES), None)?;
        let build_mode = if cfg!(debug_assertions) {
            "debug"
        } else {
            "release"
        };
        let redacted_dir = redact_log_message(&info.log_dir);

        let mut out = String::new();
        out.push_str("=== BeRead Diagnostics ===\n");
        out.push_str(&format!("Version: {app_version} ({build_mode})\n"));
        out.push_str(&format!(
            "Platform: {} / {}\n",
            std::env::consts::OS,
            std::env::consts::ARCH
        ));
        out.push_str(&format!("Log Directory: {redacted_dir}\n"));
        out.push_str(&format!("Log Level: {}\n", info.level));
        out.push_str(&format!(
            "Log Storage: total={} bytes ({} files), cleanable={} bytes ({} files)\n",
            info.total_bytes, info.file_count, info.cleanable_bytes, info.cleanable_count
        ));
        out.push_str(&format!("\n--- Recent Logs (last {}) ---\n", recent.len()));
        if recent.is_empty() {
            out.push_str("(no log entries)\n");
        } else {
            for entry in recent {
                out.push_str(&redact_log_message(&entry.raw));
                out.push('\n');
            }
        }
        Ok(out)
    }

    fn build_redacted_diagnostics_export(&self, app_version: &str) -> Result<String, CommandError> {
        self.flush();
        let info = self.get_log_info_internal()?;
        let ring_lines = self.snapshot_ring_lines();
        let build_mode = if cfg!(debug_assertions) {
            "debug"
        } else {
            "release"
        };
        let redacted_dir = redact_log_message(&info.log_dir);

        let mut out = String::new();
        out.push_str("=== BeRead Redacted Diagnostics Export ===\n");
        out.push_str(&format!("Version: {app_version} ({build_mode})\n"));
        out.push_str(&format!(
            "Platform: {} / {}\n",
            std::env::consts::OS,
            std::env::consts::ARCH
        ));
        out.push_str(&format!("Log Directory: {redacted_dir}\n"));
        out.push_str(&format!("Log Level: {}\n", info.level));
        out.push_str(&format!(
            "Log Storage: total={} bytes ({} files, 1 MiB x 2 cap)\n",
            info.total_bytes, info.file_count
        ));

        let append_redacted_file = |out: &mut String, label: &str, path: &Path| {
            let Ok(Some(mut file)) = open_log_file_for_read(path) else {
                return;
            };
            let mut raw = Vec::new();
            let max_read = (MAX_LOG_FILE_BYTES as usize).saturating_add(64 * 1024);
            let mut limited = std::io::Read::by_ref(&mut file).take(max_read as u64);
            if limited.read_to_end(&mut raw).is_err() || raw.is_empty() {
                return;
            }
            let text = String::from_utf8_lossy(&raw);
            out.push_str(&format!("\n--- {label} ---\n"));
            for line in text.lines() {
                out.push_str(&redact_log_message(line));
                out.push('\n');
            }
        };

        let backup_path = self.log_dir.join(BACKUP_LOG_FILENAME);
        append_redacted_file(&mut out, BACKUP_LOG_FILENAME, &backup_path);
        append_redacted_file(&mut out, CURRENT_LOG_FILENAME, &self.current_log_path);

        out.push_str(&format!(
            "\n--- In-Memory Ring Buffer ({} entries) ---\n",
            ring_lines.len()
        ));
        if ring_lines.is_empty() {
            out.push_str("(no buffered entries)\n");
        } else {
            for line in ring_lines {
                out.push_str(&redact_log_message(&line));
                out.push('\n');
            }
        }

        Ok(out)
    }

    fn export_redacted_diagnostics_to_path(
        &self,
        app_version: &str,
        dest: &Path,
    ) -> Result<String, CommandError> {
        if let Ok(meta) = fs::symlink_metadata(dest) {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_EXPORT_PATH",
                    "Refusing to overwrite symlinked export destination",
                ));
            }
            if meta.is_dir() {
                return Err(CommandError::new(
                    "INVALID_PATH",
                    "Export destination is a directory",
                ));
            }
        }

        let payload = self.build_redacted_diagnostics_export(app_version)?;

        if let Some(parent) = dest.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| CommandError::io("Failed to create export directory", e))?;
            }
        }

        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }

        let mut file = opts
            .open(dest)
            .map_err(|e| CommandError::io("Failed to open diagnostics export file", e))?;
        file.write_all(payload.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| CommandError::io("Failed to write diagnostics export file", e))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }

        Ok(dest.to_string_lossy().into_owned())
    }
}

/// Initializes BeRead's rolling file logger, loads persisted/env log level, installs
/// the panic hook, performs lightweight startup rotation if needed, and returns managed `LogState`.
/// Directory-wide pruning of legacy/oversized logs is deferred to `spawn_background_prune`.
pub fn init() -> LogState {
    let support_dir = app_support_dir();
    let config_path = support_dir.join(LOG_CONFIG_FILENAME);
    let log_dir = log_dir_path();

    let mut level_str = default_log_level().to_string();
    if let Some(saved) = read_persisted_level(&config_path) {
        level_str = saved;
    }
    if let Ok(env_level) = std::env::var("BEREAD_LOG") {
        if let Some((normalized, _)) = parse_configurable_level(&env_level) {
            level_str = normalized.to_string();
        }
    }

    let (_, level_filter) =
        parse_configurable_level(&level_str).unwrap_or(("info", LevelFilter::Info));

    let state =
        LogState::new_with_paths(log_dir, config_path, level_str.clone(), cfg!(debug_assertions));
    let logger = BeReadLogger {
        writer: Arc::clone(&state.writer),
        disk_level: Arc::clone(&state.disk_level),
    };

    let _ = log::set_boxed_logger(Box::new(logger));
    log::set_max_level(effective_max_level(level_filter));

    install_panic_hook(Arc::clone(&state.writer));

    log::info!(
        "BeRead logging initialized (level={}, build={})",
        level_str,
        if cfg!(debug_assertions) {
            "debug"
        } else {
            "release"
        }
    );

    state
}

/// Runs rotated-log retention pruning on a background blocking thread after window setup
/// so cold start never synchronously scans the log directory on the main thread.
pub fn spawn_background_prune(state: &LogState) {
    let writer = Arc::clone(&state.writer);
    let log_dir = state.log_dir.clone();
    let current_log_path = state.current_log_path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        prune_rotated_logs(&log_dir, &current_log_path);
    });
}

async fn run_blocking<F, T>(f: F) -> Result<T, CommandError>
where
    F: FnOnce() -> Result<T, CommandError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Blocking log task failed: {e}")))?
}

#[tauri::command]
pub fn log_frontend_event(
    level: String,
    target: String,
    message: String,
) -> Result<(), CommandError> {
    let Some(log_level) = parse_event_level(&level) else {
        return Err(CommandError::new(
            "INVALID_LOG_LEVEL",
            format!("Unsupported frontend log level: {level}"),
        ));
    };

    let redacted_target = redact_log_message(&target);
    let full_target = sanitize_frontend_target(&redacted_target);
    let truncated = truncate_utf8_bytes(&message, MAX_FRONTEND_MESSAGE_BYTES);
    let redacted = redact_log_message(&truncated);
    let sanitized = sanitize_single_line_message(&redacted);
    let final_msg = truncate_utf8_bytes(&sanitized, MAX_FRONTEND_MESSAGE_BYTES);

    log::log!(target: &full_target, log_level, "{final_msg}");
    Ok(())
}

#[tauri::command]
pub async fn get_log_info(state: tauri::State<'_, LogState>) -> Result<LogInfo, CommandError> {
    let state = state.inner().clone();
    run_blocking(move || state.get_log_info_internal()).await
}

#[tauri::command]
pub async fn set_log_level(
    state: tauri::State<'_, LogState>,
    level: String,
) -> Result<LogInfo, CommandError> {
    let state = state.inner().clone();
    let info = run_blocking(move || state.set_log_level_internal(&level)).await?;
    log::info!("Log level updated to {}", info.level);
    Ok(info)
}

#[tauri::command]
pub async fn read_recent_logs(
    state: tauri::State<'_, LogState>,
    max_lines: Option<usize>,
    min_level: Option<String>,
) -> Result<Vec<LogEntry>, CommandError> {
    let state = state.inner().clone();
    run_blocking(move || state.read_recent_logs_internal(max_lines, min_level.as_deref())).await
}

#[tauri::command]
pub fn open_log_dir(state: tauri::State<'_, LogState>) -> Result<(), CommandError> {
    ensure_private_dir(&state.log_dir).map_err(|msg| CommandError::new("UNSAFE_LOG_PATH", msg))?;

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&state.log_dir)
            .spawn()
            .map_err(|e| CommandError::io("Failed to open log directory", e))?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&state.log_dir)
            .spawn()
            .map_err(|e| CommandError::io("Failed to open log directory", e))?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&state.log_dir)
            .spawn()
            .map_err(|e| CommandError::io("Failed to open log directory", e))?;
        Ok(())
    }
}

#[tauri::command]
pub async fn clear_old_logs(state: tauri::State<'_, LogState>) -> Result<LogInfo, CommandError> {
    let state = state.inner().clone();
    let (_removed_count, _removed_bytes, info) =
        run_blocking(move || state.clear_old_logs_internal()).await?;
    Ok(info)
}

#[tauri::command]
pub async fn get_diagnostics_summary(
    app: tauri::AppHandle,
    state: tauri::State<'_, LogState>,
) -> Result<String, CommandError> {
    let version = app.package_info().version.to_string();
    let state = state.inner().clone();
    run_blocking(move || state.build_diagnostics_summary(&version)).await
}

#[tauri::command]
pub async fn export_diagnostics_log(
    app: tauri::AppHandle,
    state: tauri::State<'_, LogState>,
    dest_path: Option<String>,
) -> Result<Option<String>, CommandError> {
    let version = app.package_info().version.to_string();
    let state = state.inner().clone();
    let explicit_dest = dest_path
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());

    run_blocking(move || {
        let dest = if let Some(path_str) = explicit_dest {
            PathBuf::from(path_str)
        } else {
            use tauri_plugin_dialog::DialogExt;

            let default_name = format!(
                "beread-diagnostics-{}.log",
                format_utc_date(SystemTime::now())
            );
            let picked = app
                .dialog()
                .file()
                .set_file_name(default_name.as_str())
                .add_filter("Log File", &["log", "txt"])
                .blocking_save_file();

            let Some(file_path) = picked else {
                return Ok(None);
            };
            file_path.into_path().map_err(|e| {
                CommandError::new("INVALID_PATH", format!("Invalid export destination path: {e}"))
            })?
        };

        let saved = state.export_redacted_diagnostics_to_path(&version, &dest)?;
        Ok(Some(saved))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tempfile::TempDir;

    #[test]
    fn formats_and_parses_log_lines_and_sanitizes_newlines() {
        let ts = UNIX_EPOCH + Duration::from_millis(1_795_485_312_345);
        let formatted = format_log_line(
            ts,
            Level::Warn,
            "beread_lib::fs",
            "Conflict on note.md\r\nsecond line\nthird",
        );
        assert!(!formatted.contains('\n'));
        assert!(!formatted.contains('\r'));
        assert!(formatted.contains(" [WARN] [beread_lib::fs] "));

        let parsed = parse_log_line(&formatted);
        assert_eq!(parsed.timestamp.len(), 24);
        assert!(parsed.timestamp.ends_with(".345Z"));
        assert_eq!(parsed.level, "warn");
        assert_eq!(parsed.target, "beread_lib::fs");
        assert_eq!(parsed.message, "Conflict on note.md\\nsecond line\\nthird");
        assert_eq!(parsed.raw, formatted);

        assert_eq!(sanitize_frontend_target("editor"), "frontend::editor");
        assert_eq!(
            sanitize_frontend_target("frontend::editor"),
            "frontend::editor"
        );

        let long_cjk = "测试".repeat(2000);
        let truncated = truncate_utf8_bytes(&long_cjk, MAX_FRONTEND_MESSAGE_BYTES);
        assert!(truncated.len() <= MAX_FRONTEND_MESSAGE_BYTES);
        assert!(truncated.ends_with("..."));
    }

    #[test]
    fn rotates_current_log_at_1_mib_with_single_backup_cap() {
        assert_eq!(CURRENT_LOG_FILENAME, "beread.log");
        assert_eq!(BACKUP_LOG_FILENAME, "beread.log.1");
        assert_eq!(MAX_LOG_FILE_BYTES, 1_048_576);
        assert_eq!(MAX_ROTATED_FILES, 1);
        assert_eq!(MAX_TOTAL_LOG_BYTES, 2 * 1_048_576);

        // 1. Startup rotation when pre-existing beread.log exceeds 1 MiB.
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        ensure_private_dir(&log_dir).unwrap();

        let current_path = log_dir.join(CURRENT_LOG_FILENAME);
        let backup_path = log_dir.join(BACKUP_LOG_FILENAME);
        let oversized = vec![b'a'; (MAX_LOG_FILE_BYTES + 128) as usize];
        fs::write(&current_path, &oversized).unwrap();

        let state = LogState::new_with_paths(log_dir.clone(), config_path, "info".to_string(), false);
        let line = format_log_line(SystemTime::now(), Level::Info, "beread::test", "after rotate");
        state
            .writer
            .lock()
            .unwrap()
            .write_formatted_line(&line, Level::Info);
        state.flush();

        assert!(backup_path.exists());
        let rotated = collect_rotated_logs(&log_dir);
        assert_eq!(rotated.len(), 1);
        assert_eq!(rotated[0].name, BACKUP_LOG_FILENAME);
        assert_eq!(rotated[0].size, MAX_LOG_FILE_BYTES + 128);

        let current_content = fs::read_to_string(&current_path).unwrap();
        assert!(current_content.contains("after rotate"));
        assert!((current_content.len() as u64) < MAX_LOG_FILE_BYTES);

        // 2. Runtime rotation when writing a new line would push beread.log past 1 MiB;
        //    a second rotation overwrites beread.log.1 so total stays <= 2 MiB.
        let dir2 = TempDir::new().unwrap();
        let log_dir2 = dir2.path().join("logs");
        let config_path2 = dir2.path().join("support").join(LOG_CONFIG_FILENAME);
        ensure_private_dir(&log_dir2).unwrap();

        let current_path2 = log_dir2.join(CURRENT_LOG_FILENAME);
        let backup_path2 = log_dir2.join(BACKUP_LOG_FILENAME);
        let near_limit = vec![b'b'; (MAX_LOG_FILE_BYTES - 16) as usize];
        fs::write(&current_path2, &near_limit).unwrap();

        let state2 =
            LogState::new_with_paths(log_dir2.clone(), config_path2, "info".to_string(), false);
        assert!(collect_rotated_logs(&log_dir2).is_empty());

        let line2 = format_log_line(
            SystemTime::now(),
            Level::Info,
            "beread::test",
            "runtime rotate trigger",
        );
        state2
            .writer
            .lock()
            .unwrap()
            .write_formatted_line(&line2, Level::Info);
        state2.flush();

        let rotated2 = collect_rotated_logs(&log_dir2);
        assert_eq!(rotated2.len(), 1);
        assert_eq!(rotated2[0].name, BACKUP_LOG_FILENAME);
        assert_eq!(rotated2[0].size, MAX_LOG_FILE_BYTES - 16);
        let current_content2 = fs::read_to_string(&current_path2).unwrap();
        assert!(current_content2.contains("runtime rotate trigger"));
        assert!((current_content2.len() as u64) < MAX_LOG_FILE_BYTES);
        let total2 =
            fs::metadata(&current_path2).unwrap().len() + fs::metadata(&backup_path2).unwrap().len();
        assert!(total2 <= MAX_TOTAL_LOG_BYTES);
    }

    #[test]
    fn prunes_legacy_logs_and_enforces_2_mib_cap() {
        // 1. Legacy beread-*.log files are pruned while beread.log, beread.log.1, symlinks, and unrelated files survive.
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        ensure_private_dir(&log_dir).unwrap();
        let current = log_dir.join(CURRENT_LOG_FILENAME);
        let backup = log_dir.join(BACKUP_LOG_FILENAME);
        let unrelated = log_dir.join("unrelated.log");
        fs::write(&current, "current\n").unwrap();
        fs::write(&backup, "backup\n").unwrap();
        fs::write(&unrelated, "keep\n").unwrap();
        fs::write(log_dir.join("beread-current.log"), "legacy-current\n").unwrap();

        for day in 1u32..=4 {
            let name = format!("beread-2026-11-{day:02}T01-00-00Z.log");
            fs::write(log_dir.join(name), "legacy-rotated\n").unwrap();
        }

        #[cfg(unix)]
        let symlink_path = {
            let target = dir.path().join("outside.txt");
            fs::write(&target, "keep").unwrap();
            let link = log_dir.join("beread-2020-01-01T00-00-00Z.log");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            link
        };

        prune_rotated_logs(&log_dir, &current);
        assert!(current.exists());
        assert!(backup.exists());
        assert!(unrelated.exists());
        assert!(!log_dir.join("beread-current.log").exists());
        let remaining = collect_rotated_logs(&log_dir);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].name, BACKUP_LOG_FILENAME);

        #[cfg(unix)]
        assert!(fs::symlink_metadata(&symlink_path).is_ok());

        // 2. Oversized backup pushing total > 2 MiB is pruned so directory stays <= 2 MiB.
        let dir2 = TempDir::new().unwrap();
        let log_dir2 = dir2.path().join("logs");
        ensure_private_dir(&log_dir2).unwrap();
        let current2 = log_dir2.join(CURRENT_LOG_FILENAME);
        let backup2 = log_dir2.join(BACKUP_LOG_FILENAME);
        fs::write(&current2, vec![b'c'; MAX_LOG_FILE_BYTES as usize]).unwrap();
        fs::write(&backup2, vec![b'r'; (MAX_LOG_FILE_BYTES + 1024) as usize]).unwrap();

        prune_rotated_logs(&log_dir2, &current2);
        assert!(current2.exists());
        assert!(!backup2.exists());
        let total = fs::metadata(&current2).unwrap().len()
            + collect_rotated_logs(&log_dir2)
                .iter()
                .map(|r| r.size)
                .sum::<u64>();
        assert!(total <= MAX_TOTAL_LOG_BYTES);

        // 3. Upgrade migration: when beread.log / beread.log.1 do not exist yet, startup & pruning
        //    migrate beread-current.log -> beread.log and newest rotated logs -> beread.log.1
        //    within the <= 2 MiB budget instead of deleting pre-upgrade diagnostics.
        let dir3 = TempDir::new().unwrap();
        let log_dir3 = dir3.path().join("logs");
        let cfg3 = dir3.path().join("support").join(LOG_CONFIG_FILENAME);
        ensure_private_dir(&log_dir3).unwrap();
        fs::write(
            log_dir3.join("beread-2026-12-01T00-00-00Z.log"),
            "2026-12-01T00:00:00.000Z [INFO] [beread] old-rotated-1\n",
        )
        .unwrap();
        fs::write(
            log_dir3.join("beread-2026-12-07T00-00-00Z.log"),
            "2026-12-07T00:00:00.000Z [INFO] [beread] recent-rotated-2\n",
        )
        .unwrap();
        fs::write(
            log_dir3.join("beread-current.log"),
            "2026-12-08T00:00:00.000Z [WARN] [beread] pre-upgrade-active\n",
        )
        .unwrap();

        let state3 = LogState::new_with_paths(log_dir3.clone(), cfg3, "info".to_string(), false);
        prune_rotated_logs(&log_dir3, &state3.current_log_path);

        let migrated_curr = fs::read_to_string(log_dir3.join(CURRENT_LOG_FILENAME)).unwrap();
        let migrated_bak = fs::read_to_string(log_dir3.join(BACKUP_LOG_FILENAME)).unwrap();
        assert!(migrated_curr.contains("pre-upgrade-active"));
        assert!(migrated_bak.contains("recent-rotated-2"));
        assert!(!log_dir3.join("beread-current.log").exists());
        assert!(!log_dir3.join("beread-2026-12-07T00-00-00Z.log").exists());

        // 4. Oversized (> 1 MiB) legacy beread-current.log splits line-aligned across beread.log.1 + beread.log <= 2 MiB.
        let dir4 = TempDir::new().unwrap();
        let log_dir4 = dir4.path().join("logs");
        let cfg4 = dir4.path().join("support").join(LOG_CONFIG_FILENAME);
        ensure_private_dir(&log_dir4).unwrap();
        let line_100b = format!(
            "2026-12-08T01:00:00.000Z [INFO] [beread] {}\n",
            "x".repeat(54)
        );
        let mut big_legacy = String::with_capacity(1_500_000);
        for i in 0..14_500usize {
            big_legacy.push_str(&line_100b);
            if i == 14_499 {
                big_legacy.push_str("2026-12-08T01:59:59.000Z [ERROR] [beread] latest-tail-marker\n");
            }
        }
        fs::write(log_dir4.join("beread-current.log"), big_legacy).unwrap();

        let state4 = LogState::new_with_paths(log_dir4.clone(), cfg4, "info".to_string(), false);
        prune_rotated_logs(&log_dir4, &state4.current_log_path);

        let curr4 = fs::read_to_string(log_dir4.join(CURRENT_LOG_FILENAME)).unwrap();
        let bak4 = fs::read_to_string(log_dir4.join(BACKUP_LOG_FILENAME)).unwrap();
        assert!(curr4.contains("latest-tail-marker"));
        assert!(!bak4.is_empty());
        assert!((curr4.len() as u64) <= MAX_LOG_FILE_BYTES);
        assert!((bak4.len() as u64) <= MAX_LOG_FILE_BYTES);
        assert!(((curr4.len() + bak4.len()) as u64) <= MAX_TOTAL_LOG_BYTES);
        assert!(!log_dir4.join("beread-current.log").exists());
    }

    #[test]
    fn clear_old_logs_clears_rotated_current_and_ring_buffer() {
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        let state = LogState::new_with_paths(log_dir.clone(), config_path, "debug".to_string(), false);

        {
            let mut w = state.writer.lock().unwrap();
            for (lvl, msg) in [
                (Level::Debug, "debug-1"),
                (Level::Info, "info-1"),
                (Level::Warn, "warn-1"),
                (Level::Error, "error-1"),
            ] {
                let line = format_log_line(SystemTime::now(), lvl, "beread::test", msg);
                w.write_formatted_line(&line, lvl);
            }
        }

        fs::write(log_dir.join(BACKUP_LOG_FILENAME), "old-backup\n").unwrap();
        fs::write(log_dir.join("beread-2026-11-21T01-00-00Z.log"), "old-legacy\n").unwrap();
        fs::write(log_dir.join("unrelated.log"), "keep\n").unwrap();

        let warn_and_above = state
            .read_recent_logs_internal(Some(10), Some("warn"))
            .unwrap();
        assert_eq!(warn_and_above.len(), 2);
        assert_eq!(warn_and_above[0].level, "warn");
        assert_eq!(warn_and_above[1].level, "error");

        let before = state.get_log_info_internal().unwrap();
        assert_eq!(before.cleanable_count, 3);
        assert_eq!(before.file_count, 3);
        assert!(before.cleanable_bytes > 0);
        assert_eq!(before.total_bytes, before.cleanable_bytes);

        let (removed, _, after) = state.clear_old_logs_internal().unwrap();
        assert_eq!(removed, 3);
        assert_eq!(after.cleanable_count, 0);
        assert_eq!(after.cleanable_bytes, 0);
        assert_eq!(after.total_bytes, 0);
        assert_eq!(after.file_count, 1);
        assert!(state.current_log_path.exists());
        assert!(!log_dir.join(BACKUP_LOG_FILENAME).exists());
        assert!(!log_dir.join("beread-2026-11-21T01-00-00Z.log").exists());
        assert!(log_dir.join("unrelated.log").exists());
        assert!(state.snapshot_ring_lines().is_empty());
        assert!(state.read_recent_logs_internal(Some(10), None).unwrap().is_empty());
    }

    #[test]
    fn read_recent_logs_spans_current_backup_and_bounded_memory_ring() {
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        let state = LogState::new_with_paths(log_dir.clone(), config_path, "info".to_string(), false);
        let logger = BeReadLogger {
            writer: Arc::clone(&state.writer),
            disk_level: Arc::clone(&state.disk_level),
        };

        let backup_line = format_log_line(
            UNIX_EPOCH + Duration::from_secs(1_700_000_001),
            Level::Info,
            "beread::test",
            "from-backup",
        );
        fs::write(log_dir.join(BACKUP_LOG_FILENAME), format!("{backup_line}\n")).unwrap();

        {
            let mut w = state.writer.lock().unwrap();
            let curr_line = format_log_line(
                UNIX_EPOCH + Duration::from_secs(1_700_000_002),
                Level::Info,
                "beread::test",
                "from-current",
            );
            w.write_formatted_line(&curr_line, Level::Info);
        }

        // Debug event in info-level mode stays in memory ring without hitting disk.
        logger.log(
            &Record::builder()
                .args(format_args!("in-memory-debug-event"))
                .level(Level::Debug)
                .target("beread::test")
                .build(),
        );
        logger.flush();

        let disk_text = fs::read_to_string(log_dir.join(CURRENT_LOG_FILENAME)).unwrap();
        assert!(!disk_text.contains("in-memory-debug-event"));

        let entries = state.read_recent_logs_internal(Some(10), None).unwrap();
        let msgs: Vec<&str> = entries.iter().map(|e| e.message.as_str()).collect();
        assert_eq!(msgs, vec!["from-backup", "from-current", "in-memory-debug-event"]);

        // Export includes backup, current, and in-memory debug ring buffer (redacted).
        let export_path = dir.path().join("exported.log");
        let saved = state
            .export_redacted_diagnostics_to_path("0.1.0", &export_path)
            .unwrap();
        assert_eq!(saved, export_path.to_string_lossy());
        let exported = fs::read_to_string(&export_path).unwrap();
        assert!(exported.contains("from-backup"));
        assert!(exported.contains("from-current"));
        assert!(exported.contains("in-memory-debug-event"));

        // Ring buffer stays strictly bounded to 256 entries.
        {
            let mut w = state.writer.lock().unwrap();
            for idx in 0..300usize {
                w.record_formatted_line(&format!("ring-line-{idx}"), Level::Debug, false);
            }
        }
        let ring = state.snapshot_ring_lines();
        assert_eq!(ring.len(), MEMORY_RING_CAPACITY);
        assert_eq!(ring.first().map(String::as_str), Some("ring-line-44"));
        assert_eq!(ring.last().map(String::as_str), Some("ring-line-299"));
    }

    #[test]
    fn buffers_info_writes_and_flushes_immediately_on_warn_and_drop() {
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        let current_path = log_dir.join(CURRENT_LOG_FILENAME);

        {
            let state =
                LogState::new_with_paths(log_dir.clone(), config_path, "debug".to_string(), false);
            let info_line =
                format_log_line(SystemTime::now(), Level::Info, "beread::test", "buffered-info");
            state
                .writer
                .lock()
                .unwrap()
                .write_formatted_line(&info_line, Level::Info);

            // Info line stays buffered until flush or Warn/Error.
            assert_eq!(fs::metadata(&current_path).unwrap().len(), 0);

            let warn_line =
                format_log_line(SystemTime::now(), Level::Warn, "beread::test", "immediate-warn");
            state
                .writer
                .lock()
                .unwrap()
                .write_formatted_line(&warn_line, Level::Warn);

            let disk_after_warn = fs::read_to_string(&current_path).unwrap();
            assert!(disk_after_warn.contains("buffered-info"));
            assert!(disk_after_warn.contains("immediate-warn"));

            let tail_info =
                format_log_line(SystemTime::now(), Level::Info, "beread::test", "flushed-on-drop");
            state
                .writer
                .lock()
                .unwrap()
                .write_formatted_line(&tail_info, Level::Info);
        }

        let disk_after_drop = fs::read_to_string(&current_path).unwrap();
        assert!(disk_after_drop.contains("flushed-on-drop"));
    }

    #[test]
    fn redacts_http_headers_multi_cookies_and_bearer() {
        let multi_cookie = "Cookie: theme=dark; session=demo_session_secret; prefs=compact\nStatus: 200";
        let redacted_cookie = redact_log_message(multi_cookie);
        assert_eq!(redacted_cookie, "Cookie: [REDACTED_COOKIE]\nStatus: 200");
        assert!(!redacted_cookie.contains("demo_session_secret"));
        assert!(!redacted_cookie.contains("theme=dark"));

        let set_cookie = "Set-Cookie: sid=demo_cookie_val; Path=/; HttpOnly; SameSite=Strict\r\nOK";
        let redacted_set_cookie = redact_log_message(set_cookie);
        assert_eq!(redacted_set_cookie, "Set-Cookie: [REDACTED_COOKIE]\r\nOK");

        let auth_header = "authorization: Basic ZGVtbzpkZW1v\nHost: example.com";
        let redacted_auth = redact_log_message(auth_header);
        assert_eq!(redacted_auth, "Authorization: [REDACTED_AUTH]\nHost: example.com");

        let bearer_inline = "Upstream rejected Bearer abcDEF0123._~+/-== during sync";
        assert_eq!(
            redact_log_message(bearer_inline),
            "Upstream rejected Bearer [REDACTED] during sync"
        );

        let api_key_header = "X-API-Key: demo_header_key_value status=401";
        assert_eq!(
            redact_log_message(api_key_header),
            "X-API-Key: [REDACTED_KEY] status=401"
        );
    }

    #[test]
    fn redacts_case_insensitive_json_and_kv_secrets() {
        let json_payload = r#"{"API_KEY": "k1", "apikey": "k2", "access_token": "at", "refresh_token": "rt", "id_token": "it", "token": "t", "secret": "s", "client_secret": "cs", "password": "pw", "passwd": "pw2", "private_key": "pk", "safe": "ok"}"#;
        let redacted_json = redact_log_message(json_payload);
        for leaked in ["\"k1\"", "\"k2\"", "\"at\"", "\"rt\"", "\"it\"", "\"t\"", "\"s\"", "\"cs\"", "\"pw\"", "\"pw2\"", "\"pk\""] {
            assert!(
                !redacted_json.contains(leaked),
                "expected {leaked} to be redacted in {redacted_json}"
            );
        }
        assert!(redacted_json.contains(r#""safe": "ok""#));
        assert!(redacted_json.contains(r#""API_KEY": "[REDACTED]""#));
        assert!(redacted_json.contains(r#""client_secret": "[REDACTED]""#));

        let kv_payload = "API_KEY=val1&Access_Token=val2&refresh_token=val3&id_token=val4&token=val5&secret=val6&client_secret=val7&password=val8&passwd=val9&private_key=val10&max_tokens=2048";
        let redacted_kv = redact_log_message(kv_payload);
        for leaked in ["val1", "val2", "val3", "val4", "val5", "val6", "val7", "val8", "val9", "val10"] {
            assert!(
                !redacted_kv.contains(leaked),
                "expected {leaked} to be redacted in {redacted_kv}"
            );
        }
        assert!(redacted_kv.contains("max_tokens=2048"));
        assert!(redacted_kv.contains("API_KEY=[REDACTED]"));
        assert!(redacted_kv.contains("passwd=[REDACTED]"));
    }

    #[test]
    fn redacts_jwts_secret_prefixes_emails_and_home_paths() {
        let sample_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.demoSignaturePart123456";
        assert_eq!(
            redact_log_message(&format!("jwt={sample_jwt}")),
            "jwt=[REDACTED_JWT]"
        );

        let keys_line = [
            "sk-1234567890abcdef1234",
            "sk-proj-1234567890abcdef1234",
            "sk-ant-1234567890abcdef1234",
            "ya29.a0DemoTokenValue1234567890",
            "GOCSPX-DemoSecret123456",
            "ghp_1234567890abcdefghij1234",
            "gho_1234567890abcdefghij1234",
            "ghu_1234567890abcdefghij1234",
            "ghs_1234567890abcdefghij1234",
            "ghr_1234567890abcdefghij1234",
            "github_pat_1234567890_abcdefghij1234",
            "sess-1234567890abcdef",
            "1//0gDemoRefreshToken123456",
            "AIzaSyDemoKeyValue12345678901234",
        ]
        .join(" ");
        let redacted_keys = redact_log_message(&keys_line);
        assert_eq!(
            redacted_keys,
            vec!["[REDACTED_KEY]"; 14].join(" ")
        );

        let email_line = "Contact demo.user+tag@example.com. Scope @beread/core stays intact.";
        assert_eq!(
            redact_log_message(email_line),
            "Contact [REDACTED_EMAIL]. Scope @beread/core stays intact."
        );

        let paths_line = "Opened /private/Users/demo_user/Vault/c.md, /Users/demo_user/Notes/a.md and /home/linux_user/docs/b.md";
        assert_eq!(
            redact_log_message(paths_line),
            "Opened ~/Vault/c.md, ~/Notes/a.md and ~/docs/b.md"
        );

        let security_cmd = "security add-generic-password -U -a acct -s svc -X 48656c6c6f576f726c64 -w mySuperSecret";
        let redacted_sec = redact_log_message(security_cmd);
        assert_eq!(
            redacted_sec,
            "security add-generic-password -U -a acct -s svc -X <redacted-hex> -w <redacted>"
        );
        assert_eq!(redact_log_message(&redacted_sec), redacted_sec);

        let security_find = "security find-generic-password -w -s beread-svc";
        assert_eq!(redact_log_message(security_find), security_find);

        let oauth_and_keys = r#"GET https://example.com/cb?code=4/0AfSecretCode&state=ok&code=secondSecret {"primaryApiKey":"pk_val","code_verifier":"cv_val","session_key":"sk_val"}"#;
        let redacted_oauth = redact_log_message(oauth_and_keys);
        assert!(!redacted_oauth.contains("4/0AfSecretCode"));
        assert!(!redacted_oauth.contains("secondSecret"));
        assert!(!redacted_oauth.contains("pk_val"));
        assert!(!redacted_oauth.contains("cv_val"));
        assert!(!redacted_oauth.contains("sk_val"));
        assert!(redacted_oauth.contains("?code=[REDACTED]&state=ok&code=[REDACTED]"));
        assert!(redacted_oauth.contains(r#""primaryApiKey":"[REDACTED]""#));
        assert!(redacted_oauth.contains(r#""code_verifier":"[REDACTED]""#));
        assert!(redacted_oauth.contains(r#""session_key":"[REDACTED]""#));
        assert_eq!(redact_log_message(&redacted_oauth), redacted_oauth);

        if let Some(home) = home_dir() {
            let home_sample = format!("vault={}/Vault/note.md", home.display());
            let redacted_home = redact_log_message(&home_sample);
            assert_eq!(redacted_home, "vault=~/Vault/note.md");
        }
    }

    #[test]
    fn redaction_is_idempotent_and_applied_in_logger_and_diagnostics() {
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        let state = LogState::new_with_paths(log_dir.clone(), config_path, "trace".to_string(), false);
        let logger = BeReadLogger {
            writer: Arc::clone(&state.writer),
            disk_level: Arc::clone(&state.disk_level),
        };

        log::set_max_level(LevelFilter::Trace);
        let raw_secret = "Cookie: theme=dark; session=top_secret_val\nuser=demo@example.com path=/Users/sample/doc.md";
        let once = redact_log_message(raw_secret);
        let twice = redact_log_message(&once);
        assert_eq!(once, twice);

        // Flattened single-line log remains idempotent under second redaction pass.
        let flattened = sanitize_single_line_message(&once);
        assert_eq!(redact_log_message(&flattened), flattened);

        // BeReadLogger::log applies pre-write redaction to both target and message before hitting disk.
        logger.log(
            &Record::builder()
                .args(format_args!("{raw_secret}"))
                .level(Level::Error)
                .target("beread::/private/Users/sample/vault")
                .build(),
        );
        logger.flush();

        let disk_content = fs::read_to_string(log_dir.join(CURRENT_LOG_FILENAME)).unwrap();
        assert!(!disk_content.contains("top_secret_val"));
        assert!(!disk_content.contains("demo@example.com"));
        assert!(!disk_content.contains("/Users/sample"));
        assert!(!disk_content.contains("/private/Users/sample"));
        assert!(disk_content.contains("[beread::~/vault]"));
        assert!(disk_content.contains("Cookie: [REDACTED_COOKIE]"));
        assert!(disk_content.contains("[REDACTED_EMAIL]"));
        assert!(disk_content.contains("~/doc.md"));

        // Diagnostics summary also idempotently redacts any legacy unredacted log lines.
        {
            let mut w = state.writer.lock().unwrap();
            let legacy_line = format_log_line(
                SystemTime::now(),
                Level::Info,
                "beread::legacy",
                "Authorization: Bearer legacy_secret_token",
            );
            w.write_formatted_line(&legacy_line, Level::Info);
        }
        let summary = state.build_diagnostics_summary("0.2.0").unwrap();
        assert!(!summary.contains("legacy_secret_token"));
        assert!(summary.contains("Authorization: [REDACTED_AUTH]"));
        assert!(!summary.contains("top_secret_val"));
    }

    #[test]
    fn supports_five_level_hierarchy_including_trace() {
        assert_eq!(parse_configurable_level("error"), Some(("error", LevelFilter::Error)));
        assert_eq!(parse_configurable_level("warn"), Some(("warn", LevelFilter::Warn)));
        assert_eq!(parse_configurable_level("info"), Some(("info", LevelFilter::Info)));
        assert_eq!(parse_configurable_level("debug"), Some(("debug", LevelFilter::Debug)));
        assert_eq!(parse_configurable_level("TRACE"), Some(("trace", LevelFilter::Trace)));
        assert_eq!(parse_configurable_level("verbose"), None);

        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        let state = LogState::new_with_paths(log_dir, config_path.clone(), "info".to_string(), false);
        let updated = state.set_log_level_internal("trace").unwrap();
        assert_eq!(updated.level, "trace");
        assert_eq!(read_persisted_level(&config_path).as_deref(), Some("trace"));
    }

    #[cfg(unix)]
    #[test]
    fn enforces_unix_permissions_and_rejects_symlinks() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        let state = LogState::new_with_paths(log_dir.clone(), config_path.clone(), "info".to_string(), false);
        state.set_log_level_internal("debug").unwrap();

        let dir_mode = fs::metadata(&log_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        let file_mode = fs::metadata(log_dir.join(CURRENT_LOG_FILENAME))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file_mode, 0o600);
        let cfg_mode = fs::metadata(&config_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(cfg_mode, 0o600);

        // Symlinked log directory is refused.
        let real_dir = dir.path().join("real_dir");
        fs::create_dir_all(&real_dir).unwrap();
        let link_dir = dir.path().join("link_dir");
        std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
        assert!(ensure_private_dir(&link_dir).is_err());

        // Symlinked log file is refused for open/read.
        let outside_file = dir.path().join("outside.log");
        fs::write(&outside_file, "secret\n").unwrap();
        let link_log = log_dir.join("symlink.log");
        std::os::unix::fs::symlink(&outside_file, &link_log).unwrap();
        assert!(open_current_log_file(&link_log).is_err());
        let read_err = open_log_file_for_read(&link_log).unwrap_err();
        assert_eq!(read_err.code, "UNSAFE_LOG_PATH");
    }
}
