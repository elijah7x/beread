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
//! - All log targets and messages pass through one-pass regex redaction (`redact_log_message`)
//!   before truncation or disk writes.
//! - Disk writes run on a dedicated background thread fed by a bounded `sync_channel` (2048 entries);
//!   if the channel fills, dropped lines are counted and a single `N lines dropped` notice is written
//!   once space frees up.
//! - `beread.log` opens and rotates lazily on first write to single backup `beread.log.1` at 1 MiB
//!   (`1_048_576` bytes), enforcing a strict `<= 2 MiB` cap (`1 MiB x 2`).
//! - A bounded 256-entry in-memory ring buffer retains redacted log lines (including `debug` events
//!   in release builds when disk level is `info`) for diagnostics export and inspection.

use crate::CommandError;
use log::{Level, LevelFilter, Log, Metadata, Record};
use regex::{Captures, Regex, RegexSet};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CURRENT_LOG_FILENAME: &str = "beread.log";
const BACKUP_LOG_FILENAME: &str = "beread.log.1";
const LOG_CONFIG_FILENAME: &str = "logging.json";
const LOG_WRITER_BUF_BYTES: usize = 8 * 1024;
const LOG_CHANNEL_CAPACITY: usize = 2048;
const MAX_LOG_FILE_BYTES: u64 = 1_048_576;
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

fn cached_home_dir() -> Option<&'static Path> {
    static HOME: OnceLock<Option<PathBuf>> = OnceLock::new();
    HOME.get_or_init(|| {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    })
    .as_deref()
}

/// Returns the application support directory (`~/Library/Application Support/<name>` on macOS,
/// `$HOME/.local/share/<name>` on other platforms).
pub fn app_support_dir() -> PathBuf {
    let base = cached_home_dir()
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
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
        let base = cached_home_dir()
            .map(Path::to_path_buf)
            .unwrap_or_else(std::env::temp_dir);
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

enum WriterMsg {
    Write {
        line: String,
        level: Level,
    },
    Flush(mpsc::SyncSender<()>),
    Clear(mpsc::SyncSender<Result<(usize, u64), CommandError>>),
    Prune,
    #[cfg(test)]
    Gate {
        entered: mpsc::SyncSender<()>,
        release: mpsc::Receiver<()>,
    },
}

struct DiskLogWriter {
    log_dir: PathBuf,
    current_log_path: PathBuf,
    file: Option<BufWriter<File>>,
    current_size: u64,
    mirror_stderr: bool,
    initialized: bool,
    disabled_reason: Option<String>,
}

struct LogDispatcher {
    tx: Mutex<Option<mpsc::SyncSender<WriterMsg>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    dropped: Arc<AtomicUsize>,
    ring: Arc<Mutex<VecDeque<String>>>,
}

/// Managed Tauri state holding log paths, persisted level, and background writer dispatcher.
#[derive(Clone)]
pub struct LogState {
    log_dir: PathBuf,
    current_log_path: PathBuf,
    config_path: PathBuf,
    level: Arc<Mutex<String>>,
    disk_level: Arc<AtomicU8>,
    dispatcher: Arc<LogDispatcher>,
}

struct BeReadLogger {
    dispatcher: Arc<LogDispatcher>,
    disk_level: Arc<AtomicU8>,
}

fn push_ring_locked(ring: &Mutex<VecDeque<String>>, line: &str) {
    let mut guard = ring.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= MEMORY_RING_CAPACITY {
        guard.pop_front();
    }
    guard.push_back(line.to_string());
}

fn emit_dropped_if_any(
    writer: &mut DiskLogWriter,
    dropped: &AtomicUsize,
    ring: &Mutex<VecDeque<String>>,
) {
    let count = dropped.swap(0, Ordering::AcqRel);
    if count > 0 {
        let notice = format_log_line(
            SystemTime::now(),
            Level::Warn,
            "beread::logging",
            &format!("{count} lines dropped"),
        );
        push_ring_locked(ring, &notice);
        writer.write_line(&notice, Level::Warn);
    }
}

fn run_writer_loop(
    rx: mpsc::Receiver<WriterMsg>,
    mut writer: DiskLogWriter,
    dropped: Arc<AtomicUsize>,
    ring: Arc<Mutex<VecDeque<String>>>,
    batch_limit: usize,
) {
    let mut since_dropped_check = 0usize;
    while let Ok(first) = rx.recv() {
        let mut next = Some(first);
        while let Some(msg) = next {
            match msg {
                WriterMsg::Write { line, level } => {
                    writer.write_line(&line, level);
                    since_dropped_check += 1;
                    if since_dropped_check >= batch_limit {
                        emit_dropped_if_any(&mut writer, &dropped, &ring);
                        since_dropped_check = 0;
                    }
                }
                WriterMsg::Flush(ack) => {
                    emit_dropped_if_any(&mut writer, &dropped, &ring);
                    since_dropped_check = 0;
                    writer.flush();
                    let _ = ack.send(());
                }
                WriterMsg::Clear(ack) => {
                    dropped.store(0, Ordering::Release);
                    since_dropped_check = 0;
                    let _ = ack.send(writer.clear_logs(&ring));
                }
                WriterMsg::Prune => {
                    prune_rotated_logs(&writer.log_dir, &writer.current_log_path);
                }
                #[cfg(test)]
                WriterMsg::Gate { entered, release } => {
                    let _ = entered.send(());
                    let _ = release.recv();
                }
            }
            next = match rx.try_recv() {
                Ok(m) => Some(m),
                Err(mpsc::TryRecvError::Empty) => {
                    emit_dropped_if_any(&mut writer, &dropped, &ring);
                    since_dropped_check = 0;
                    None
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    emit_dropped_if_any(&mut writer, &dropped, &ring);
                    writer.flush();
                    return;
                }
            };
        }
    }
    emit_dropped_if_any(&mut writer, &dropped, &ring);
    writer.flush();
}

impl LogDispatcher {
    fn new(
        log_dir: PathBuf,
        current_log_path: PathBuf,
        mirror_stderr: bool,
        capacity: usize,
    ) -> Self {
        let capacity = capacity.max(1);
        let (tx, rx) = mpsc::sync_channel(capacity);
        let dropped = Arc::new(AtomicUsize::new(0));
        let ring = Arc::new(Mutex::new(VecDeque::with_capacity(MEMORY_RING_CAPACITY)));
        let writer = DiskLogWriter::new(log_dir, current_log_path, mirror_stderr);
        let worker_dropped = Arc::clone(&dropped);
        let worker_ring = Arc::clone(&ring);

        let worker = std::thread::Builder::new()
            .name("beread-logger".to_string())
            .spawn(move || run_writer_loop(rx, writer, worker_dropped, worker_ring, capacity))
            .ok();

        Self {
            tx: Mutex::new(if worker.is_some() { Some(tx) } else { None }),
            worker: Mutex::new(worker),
            dropped,
            ring,
        }
    }

    fn sender_clone(&self) -> Option<mpsc::SyncSender<WriterMsg>> {
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn enqueue_line(&self, line: String, level: Level, write_to_disk: bool) {
        push_ring_locked(&self.ring, &line);
        if !write_to_disk {
            return;
        }
        let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = guard.as_ref() {
            if let Err(mpsc::TrySendError::Full(_)) = tx.try_send(WriterMsg::Write { line, level })
            {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    fn flush_inner(&self, timeout: Option<Duration>) {
        if let Some(tx) = self.sender_clone() {
            let (ack_tx, ack_rx) = mpsc::sync_channel(1);
            if tx.send(WriterMsg::Flush(ack_tx)).is_ok() {
                match timeout {
                    Some(dur) => {
                        let _ = ack_rx.recv_timeout(dur);
                    }
                    None => {
                        let _ = ack_rx.recv();
                    }
                }
            }
        }
    }

    fn clear_logs(&self) -> Result<(usize, u64), CommandError> {
        let Some(tx) = self.sender_clone() else {
            self.ring.lock().unwrap_or_else(|e| e.into_inner()).clear();
            return Ok((0, 0));
        };
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        tx.send(WriterMsg::Clear(ack_tx))
            .map_err(|_| CommandError::new("LOG_WRITER_STOPPED", "Log writer thread stopped"))?;
        ack_rx
            .recv()
            .map_err(|_| CommandError::new("LOG_WRITER_STOPPED", "Log writer thread stopped"))?
    }

    fn schedule_prune(&self) {
        if let Some(tx) = self.sender_clone() {
            if let Err(mpsc::TrySendError::Full(_)) = tx.try_send(WriterMsg::Prune) {
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = tx.send(WriterMsg::Prune);
                });
            }
        }
    }

    fn snapshot_ring_lines(&self) -> Vec<String> {
        self.ring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .collect()
    }
}

impl Drop for LogDispatcher {
    fn drop(&mut self) {
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = handle.join();
        }
    }
}

static EXIT_DISPATCHER: OnceLock<Arc<LogDispatcher>> = OnceLock::new();

extern "C" fn flush_logger_on_exit() {
    if let Some(dispatcher) = EXIT_DISPATCHER.get() {
        dispatcher.flush_inner(Some(Duration::from_secs(1)));
    }
}

fn install_exit_flush(dispatcher: &Arc<LogDispatcher>) {
    if EXIT_DISPATCHER.set(Arc::clone(dispatcher)).is_ok() {
        unsafe {
            libc::atexit(flush_logger_on_exit);
        }
    }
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
        metadata.level() <= disk
            || (metadata.level() == Level::Debug && is_app_target(metadata.target()))
    }

    fn log(&self, record: &Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let disk = u8_to_level_filter(self.disk_level.load(Ordering::Relaxed));
        let write_to_disk = record.level() <= disk;
        let redacted_msg = redact_log_message(&record.args().to_string());
        let line = format_log_line(
            SystemTime::now(),
            record.level(),
            record.target(),
            &redacted_msg,
        );
        self.dispatcher
            .enqueue_line(line, record.level(), write_to_disk);
    }

    fn flush(&self) {
        self.dispatcher.flush_inner(None);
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
    parse_event_level(raw).map(|lvl| match lvl {
        Level::Trace => 0,
        Level::Debug => 1,
        Level::Info => 2,
        Level::Warn => 3,
        Level::Error => 4,
    })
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
    format!("frontend::{}", sanitize_target(without_prefix))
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
    let mut end = if max_bytes <= suffix.len() {
        max_bytes
    } else {
        max_bytes - suffix.len()
    };
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    if max_bytes <= suffix.len() {
        return s[..end].to_string();
    }
    let mut out = String::with_capacity(end + suffix.len());
    out.push_str(&s[..end]);
    out.push_str(suffix);
    out
}

/// Redacts secrets from a frontend log message BEFORE sanitizing and truncating to `MAX_FRONTEND_MESSAGE_BYTES`.
fn prepare_frontend_message(message: &str) -> String {
    let redacted = redact_log_message(message);
    let sanitized = sanitize_single_line_message(&redacted);
    truncate_utf8_bytes(&sanitized, MAX_FRONTEND_MESSAGE_BYTES)
}

fn format_log_line(time: SystemTime, level: Level, target: &str, message: &str) -> String {
    let ts = format_utc_iso_millis(time);
    let clean_target = sanitize_target(&redact_log_message(target));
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
            if let Some((lvl_raw, rest2)) = rest.strip_prefix('[').and_then(|s| s.split_once("] ["))
            {
                if let Some((target, rest3)) = rest2.split_once(']') {
                    return LogEntry {
                        timestamp: ts.to_string(),
                        level: lvl_raw.trim().to_ascii_lowercase(),
                        target: target.to_string(),
                        message: rest3.strip_prefix(' ').unwrap_or(rest3).to_string(),
                        raw: raw.to_string(),
                    };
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

fn is_rotated_log_filename(name: &str) -> bool {
    name == BACKUP_LOG_FILENAME
        || (name != CURRENT_LOG_FILENAME
            && name.is_ascii()
            && name.starts_with("beread-")
            && name.ends_with(".log"))
}

fn apply_unix_nofollow(opts: &mut OpenOptions, with_mode_0600: bool) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
        if with_mode_0600 {
            opts.mode(0o600);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (opts, with_mode_0600);
    }
}

fn set_path_mode_0600(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn set_file_mode_0600(file: &File) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = file;
    }
}

fn reject_symlink_dir(dir: &Path, message: &str) -> Result<(), CommandError> {
    if fs::symlink_metadata(dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(CommandError::new("UNSAFE_LOG_PATH", message));
    }
    Ok(())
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

/// Opens a regular log file with `0o600` permissions and `O_NOFOLLOW` (refusing symlinks).
/// When `truncate` is true, truncates the file and returns size 0; otherwise opens in append mode.
fn open_log_file(path: &Path, truncate: bool) -> Result<(File, u64), String> {
    if let Some(parent) = path.parent() {
        if fs::symlink_metadata(parent)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(format!(
                "Refusing to open log file in symlinked directory: {}",
                parent.display()
            ));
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
    opts.create(true);
    if truncate {
        opts.write(true).truncate(true);
    } else {
        opts.append(true);
    }
    apply_unix_nofollow(&mut opts, true);

    let file = opts
        .open(path)
        .map_err(|e| format!("Failed to open log file {}: {e}", path.display()))?;
    set_file_mode_0600(&file);

    let size = if truncate {
        0
    } else {
        file.metadata().map(|m| m.len()).unwrap_or(0)
    };
    Ok((file, size))
}

fn open_log_file_for_read(path: &Path) -> Result<Option<File>, CommandError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(CommandError::new(
                "UNSAFE_LOG_PATH",
                "Refusing to read symlinked log file",
            ));
        }
        Ok(meta) if !meta.is_file() => {
            return Err(CommandError::new(
                "INVALID_LOG_PATH",
                "Current log path is not a regular file",
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect current log file", e)),
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    apply_unix_nofollow(&mut opts, false);
    opts.open(path)
        .map(Some)
        .map_err(|e| CommandError::io("Failed to open current log file for reading", e))
}

fn safe_remove_regular_file(path: &Path) -> bool {
    if path.file_name().and_then(|n| n.to_str()) == Some(CURRENT_LOG_FILENAME) {
        return false;
    }
    fs::symlink_metadata(path)
        .ok()
        .is_some_and(|m| !m.file_type().is_symlink() && m.is_file())
        && fs::remove_file(path).is_ok()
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
        rotated.push(RotatedLogEntry {
            path,
            name,
            size: meta.len(),
            mtime: meta.modified().unwrap_or(UNIX_EPOCH),
        });
    }
    rotated.sort_by(|a, b| {
        let tier = |name: &str| match name {
            BACKUP_LOG_FILENAME => 2u8,
            "beread-current.log" => 1,
            _ => 0,
        };
        tier(&b.name)
            .cmp(&tier(&a.name))
            .then_with(|| b.mtime.cmp(&a.mtime))
            .then_with(|| b.name.cmp(&a.name))
    });
    rotated
}

/// One-time migration from legacy `beread-current.log` / `beread-*.log` files:
/// renames the newest legacy file directly into `beread.log` if absent, then cleans up the rest.
fn migrate_legacy_logs_if_needed(log_dir: &Path, current_log_path: &Path) {
    let Ok(dir_meta) = fs::symlink_metadata(log_dir) else {
        return;
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return;
    }

    let legacy: Vec<RotatedLogEntry> = collect_rotated_logs(log_dir)
        .into_iter()
        .filter(|e| e.name != BACKUP_LOG_FILENAME)
        .collect();
    if legacy.is_empty() {
        return;
    }

    let mut migrated_idx: Option<usize> = None;
    if fs::symlink_metadata(current_log_path).is_err()
        && fs::rename(&legacy[0].path, current_log_path).is_ok()
    {
        set_path_mode_0600(current_log_path);
        migrated_idx = Some(0);
    }

    for (idx, item) in legacy.iter().enumerate() {
        if migrated_idx != Some(idx) {
            let _ = safe_remove_regular_file(&item.path);
        }
    }
}

fn prune_rotated_logs(log_dir: &Path, current_log_path: &Path) {
    let Ok(meta) = fs::symlink_metadata(log_dir) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }

    migrate_legacy_logs_if_needed(log_dir, current_log_path);

    let current_size = fs::symlink_metadata(current_log_path)
        .ok()
        .filter(|m| !m.file_type().is_symlink() && m.is_file())
        .map(|m| m.len())
        .unwrap_or(0);

    let mut backup: Option<RotatedLogEntry> = None;
    for item in collect_rotated_logs(log_dir) {
        if item.name == BACKUP_LOG_FILENAME {
            backup = Some(item);
        } else {
            let _ = safe_remove_regular_file(&item.path);
        }
    }

    if let Some(backup_item) = backup {
        if current_size.saturating_add(backup_item.size) > MAX_TOTAL_LOG_BYTES {
            let _ = safe_remove_regular_file(&backup_item.path);
        }
    }
}

impl DiskLogWriter {
    fn new(log_dir: PathBuf, current_log_path: PathBuf, mirror_stderr: bool) -> Self {
        Self {
            log_dir,
            current_log_path,
            file: None,
            current_size: 0,
            mirror_stderr,
            initialized: false,
            disabled_reason: None,
        }
    }

    fn ensure_initialized(&mut self) {
        if self.initialized || self.disabled_reason.is_some() {
            return;
        }
        self.initialized = true;
        if let Err(err) = ensure_private_dir(&self.log_dir) {
            let _ = writeln!(std::io::stderr(), "[beread::logging] {err}");
            self.disabled_reason = Some(err);
            return;
        }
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
        set_path_mode_0600(&backup_path);
        self.current_size = 0;
        if prune {
            prune_rotated_logs(&self.log_dir, &self.current_log_path);
        }
    }

    fn open_append(&mut self) -> bool {
        match open_log_file(&self.current_log_path, false) {
            Ok((file, size)) => {
                self.file = Some(BufWriter::with_capacity(LOG_WRITER_BUF_BYTES, file));
                self.current_size = size;
                true
            }
            Err(err) => {
                let _ = writeln!(std::io::stderr(), "[beread::logging] {err}");
                self.disabled_reason = Some(err);
                false
            }
        }
    }

    fn write_line(&mut self, line: &str, level: Level) {
        if self.mirror_stderr {
            let _ = writeln!(std::io::stderr(), "{line}");
        }
        self.ensure_initialized();
        if self.disabled_reason.is_some() {
            return;
        }

        let incoming = line.len() as u64 + 1;
        if self.file.is_none() && !self.open_append() {
            return;
        }

        if self.current_size >= MAX_LOG_FILE_BYTES
            || (self.current_size > 0
                && self.current_size.saturating_add(incoming) > MAX_LOG_FILE_BYTES)
        {
            self.rotate_now(true);
            if self.disabled_reason.is_some() || !self.open_append() {
                return;
            }
        }

        if let Some(file) = self.file.as_mut() {
            if file.write_all(line.as_bytes()).is_ok() && file.write_all(b"\n").is_ok() {
                if matches!(level, Level::Error | Level::Warn) {
                    let _ = file.flush();
                }
                self.current_size = self.current_size.saturating_add(incoming);
            }
        }
    }

    fn clear_logs(
        &mut self,
        ring: &Mutex<VecDeque<String>>,
    ) -> Result<(usize, u64), CommandError> {
        if let Some(mut f) = self.file.take() {
            let _ = f.flush();
        }

        let mut count = 0usize;
        let mut bytes = 0u64;
        for item in collect_rotated_logs(&self.log_dir) {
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
                let (file, _) = open_log_file(&self.current_log_path, true)
                    .map_err(|msg| CommandError::new("IO_ERROR", msg))?;
                self.file = Some(BufWriter::with_capacity(LOG_WRITER_BUF_BYTES, file));
                self.current_size = 0;
            }
        }

        ring.lock().unwrap_or_else(|e| e.into_inner()).clear();
        Ok((count, bytes))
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

impl Drop for DiskLogWriter {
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
    apply_unix_nofollow(&mut opts, false);

    let mut raw = String::new();
    opts.open(config_path).ok()?.read_to_string(&mut raw).ok()?;
    let parsed: PersistedLogConfig = serde_json::from_str(&raw).ok()?;
    parse_configurable_level(&parsed.level).map(|(normalized, _)| normalized.to_string())
}

fn write_persisted_level(config_path: &Path, level: &str) -> Result<(), CommandError> {
    let parent = config_path.parent().ok_or_else(|| {
        CommandError::new("INVALID_CONFIG_PATH", "Logging config path has no parent")
    })?;
    ensure_private_dir(parent).map_err(|msg| CommandError::new("UNSAFE_LOG_PATH", msg))?;

    if fs::symlink_metadata(config_path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(CommandError::new(
            "UNSAFE_LOG_PATH",
            "Refusing to overwrite symlinked logging config",
        ));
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

    let tmp_path = parent.join(format!(
        ".logging.json.tmp.{}.{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    apply_unix_nofollow(&mut opts, true);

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
    set_path_mode_0600(config_path);
    Ok(())
}

fn install_panic_hook(dispatcher: Arc<LogDispatcher>) {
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
        dispatcher.enqueue_line(line, Level::Error, true);
        dispatcher.flush_inner(Some(Duration::from_millis(250)));
        prev_hook(info);
    }));
}

fn is_already_redacted_placeholder(val: &str) -> bool {
    let Some(middle) = val
        .strip_prefix("[REDACTED")
        .and_then(|s| s.strip_suffix(']'))
    else {
        return false;
    };
    middle.is_empty()
        || middle
            .strip_prefix('_')
            .is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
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

fn is_path_prefix_boundary_after(bytes: &[u8], pos: usize) -> bool {
    pos >= bytes.len()
        || matches!(
            bytes[pos],
            b'/' | b'\\' | b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}' | b':'
        )
        || bytes[pos].is_ascii_whitespace()
}

fn replace_home_matches<'a>(re: &Regex, input: &'a str, check_username: bool) -> Cow<'a, str> {
    let bytes = input.as_bytes();
    let mut out: Option<String> = None;
    let mut last = 0usize;

    for caps in re.captures_iter(input) {
        let m = caps.get(0).unwrap();
        if !is_path_prefix_boundary_after(bytes, m.end()) {
            continue;
        }
        if check_username && matches!(&caps[2], "." | "..") {
            continue;
        }
        let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
        buf.push_str(&input[last..m.start()]);
        buf.push_str(&caps[1]);
        buf.push('~');
        last = m.end();
    }

    match out {
        Some(mut buf) => {
            buf.push_str(&input[last..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

enum RedactAction {
    Template(&'static str),
    CliHexFlag,
    CliSecretFlag,
    SensitiveQueryParam,
    KvSecret,
    RecoveryKey,
    Email,
    HomeExact,
    HomeUnix,
}

struct RedactRule {
    regex: Regex,
    action: RedactAction,
}

struct Redactor {
    set: RegexSet,
    rules: Vec<RedactRule>,
}

impl Redactor {
    fn global() -> &'static Self {
        static REDACTOR: OnceLock<Redactor> = OnceLock::new();
        REDACTOR.get_or_init(Self::build)
    }

    fn build() -> Self {
        const LINE_VAL: &str =
            r"(?:[^ \t\\\r\n]|\\(?:[^nr\r\n]|$))(?:[^\\\r\n]|\\(?:[^nr\r\n]|$))*";
        const KV_KEYS: &str = concat!(
            "aws[-_]?secret[-_]?access[-_]?key|",
            "secret[-_]?access[-_]?key|",
            "aws[-_]?access[-_]?key[-_]?id|",
            "access[-_]?key[-_]?id|",
            "x[-_]?amz[-_]?security[-_]?token|",
            "aws[-_]?session[-_]?token|",
            "session[-_]?token|",
            "generated[-_]?recovery[-_]?key|",
            "e2ee[-_]?recovery[-_]?key|",
            "current[-_]?passphrase|",
            "e2ee[-_]?passphrase|",
            "wrapped[-_]?vmk[-_]?b64|",
            "new[-_]?passphrase|",
            "recovery[-_]?key|",
            "primary[-_]?api[-_]?key|",
            "client[-_]?secret|",
            "refresh[-_]?token|",
            "code[-_]?verifier|",
            "access[-_]?token|",
            "session[-_]?key|",
            "private[-_]?key|",
            "passphrase|",
            "id[-_]?token|",
            "api[-_]?key|",
            "password|",
            "passwd|",
            "secret|",
            "token"
        );
        const KV_VAL: &str = r#"(?:("(?:\\.|[^"\\\r\n])*")|('(?:\\.|[^'\\\r\n])*')|((?:\[REDACTED(?:_[A-Z_]+)?\])|(?:[^ \t\r\n\x0c&;,)\]}"'<>\\]|\\(?:[^nr \t\r\n\x0c&;,)\]}"'<>]|$))+))"#;

        let mut specs: Vec<(String, RedactAction)> = vec![
            // 1. HTTP headers and Bearer tokens
            (
                format!(r"(^|[^A-Za-z0-9_])(?i-u:authorization)[ \t]*[:=][ \t]*{LINE_VAL}"),
                RedactAction::Template("${1}Authorization: [REDACTED_AUTH]"),
            ),
            (
                format!(r"(^|[^A-Za-z0-9_-])(?i-u:set-cookie)[ \t]*[:=][ \t]*{LINE_VAL}"),
                RedactAction::Template("${1}Set-Cookie: [REDACTED_COOKIE]"),
            ),
            (
                format!(r"(^|[^A-Za-z0-9_-])(?i-u:cookie)[ \t]*[:=][ \t]*{LINE_VAL}"),
                RedactAction::Template("${1}Cookie: [REDACTED_COOKIE]"),
            ),
            (
                r"(^|[^A-Za-z0-9_-])(?i-u:x-api-key)[ \t]*[:=][ \t]*(?:[^ \t\r\n\x0c\\]|\\(?:[^nr \t\r\n\x0c]|$))+"
                    .to_string(),
                RedactAction::Template("${1}X-API-Key: [REDACTED_KEY]"),
            ),
            (
                r"(^|[^A-Za-z0-9_-])(?i-u:x-amz-security-token)[ \t]*:[ \t]*(?:[^ \t\r\n\x0c\\]|\\(?:[^nr \t\r\n\x0c]|$))+"
                    .to_string(),
                RedactAction::Template("${1}X-Amz-Security-Token: [REDACTED_TOKEN]"),
            ),
            (
                r"(^|[^A-Za-z0-9_])(?i-u:bearer)[ \t]+(?:[A-Za-z0-9._~+/-]+=*|=+)".to_string(),
                RedactAction::Template("${1}Bearer [REDACTED]"),
            ),
            // 2. macOS `security` CLI `-X <HEX>` and `-w <secret>` flags
            (
                r#"(^|[ \t\r\n\x0c(\[{"',;])-X(=|[ \t]+)(?:"([0-9A-Fa-f]{2,})"|'([0-9A-Fa-f]{2,})'|((?:[^ \t\r\n\x0c)\]},;"'\\]|\\(?:[^nr \t\r\n\x0c)\]},;"']|$))+))"#
                    .to_string(),
                RedactAction::CliHexFlag,
            ),
            (
                r#"(^|[ \t\r\n\x0c(\[{"',;])-w(=|[ \t]+)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|((?:[^\- \t\r\n\x0c)\]},;"'\\]|\\(?:[^nr \t\r\n\x0c)\]},;"']|$))(?:[^ \t\r\n\x0c)\]},;"'\\]|\\(?:[^nr \t\r\n\x0c)\]},;"']|$))*))"#
                    .to_string(),
                RedactAction::CliSecretFlag,
            ),
            // 3. OAuth `[?&]code=<value>` and S3/AWS presigned URL query parameters
            (
                r#"([?&](?i-u:x-amz-security-token|x-amz-credential|x-amz-signature|awsaccesskeyid|signature|code)=)((?:\[REDACTED(?:_[A-Z_]+)?\])|(?:[^ \t\r\n\x0c&;,)\]}"'<>#\\]|\\(?:[^nr \t\r\n\x0c&;,)\]}"'<>#]|$))+)"#
                    .to_string(),
                RedactAction::SensitiveQueryParam,
            ),
            // 4. Case-insensitive quoted JSON/object and unquoted key=value secrets
            (
                format!(
                    r#"((?:"(?i-u:{KV_KEYS}|authorization|x[-_]api[-_]key|set-cookie|cookie)"|'(?i-u:{KV_KEYS}|authorization|x[-_]api[-_]key|set-cookie|cookie)')[ \t]*[:=][ \t]*){KV_VAL}"#
                ),
                RedactAction::KvSecret,
            ),
            (
                format!(r#"((?:^|[^A-Za-z0-9])(?i-u:{KV_KEYS})[ \t]*[:=][ \t]*){KV_VAL}"#),
                RedactAction::KvSecret,
            ),
            // 5. 3-part Base64URL JWTs (`eyJ...`)
            (
                r"(^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}=*"
                    .to_string(),
                RedactAction::Template("${1}[REDACTED_JWT]"),
            ),
            // 6. Common API/OAuth/session/GitHub/Google secret prefixes
            (
                r"(^|[^A-Za-z0-9_-])(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|ya29\.[A-Za-z0-9._-]{15,}[A-Za-z0-9_-]|GOCSPX-[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sess-[A-Za-z0-9_-]{12,}|1//[A-Za-z0-9._-]{11,}[A-Za-z0-9_-]|AIza[A-Za-z0-9_-]{20,})"
                    .to_string(),
                RedactAction::Template("${1}[REDACTED_KEY]"),
            ),
            // 6b. Standalone AWS IAM access key IDs, BeRead S3 pairing keys, and E2EE recovery keys
            (
                r"(?-u:\b)(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?-u:\b)".to_string(),
                RedactAction::Template("[REDACTED_KEY]"),
            ),
            (
                r"(?-u:\b)(?i-u:bereadsync[12]:)[A-Za-z0-9_+=/-]+".to_string(),
                RedactAction::Template("[REDACTED_SYNC_KEY]"),
            ),
            (
                r"(?-u:\b)(?i-u:BRK2)(?:(?:[- \t]*[A-Za-z2-7]){52}(?-u:\b)|-[A-Za-z0-9-]{16,})"
                    .to_string(),
                RedactAction::RecoveryKey,
            ),
            // 7. Email addresses
            (
                r"(^|[^A-Za-z0-9_%+-])([A-Za-z0-9_%+-][A-Za-z0-9._%+-]*@)([A-Za-z0-9-]+\.[A-Za-z0-9.-]+)"
                    .to_string(),
                RedactAction::Email,
            ),
        ];

        // 8. Cached `$HOME` exact prefix and Unix home prefixes
        if let Some(home) = cached_home_dir() {
            let home_str = home.to_string_lossy();
            let trimmed = home_str.trim_end_matches(['/', '\\']);
            if trimmed.len() >= 2 && trimmed != "/" {
                specs.push((
                    format!(r"(^|[^A-Za-z0-9_.-]){}", regex::escape(trimmed)),
                    RedactAction::HomeExact,
                ));
            }
        }
        specs.push((
            r"(^|[^A-Za-z0-9_.-])(?:/private/Users/|/Users/|/home/)([A-Za-z0-9._-]+)".to_string(),
            RedactAction::HomeUnix,
        ));

        let set = RegexSet::new(specs.iter().map(|(p, _)| p.as_str()))
            .expect("valid redaction RegexSet");
        let rules = specs
            .into_iter()
            .map(|(pat, action)| RedactRule {
                regex: Regex::new(&pat).expect("valid redaction Regex"),
                action,
            })
            .collect();
        Self { set, rules }
    }

    fn apply_rule<'a>(&self, idx: usize, input: &'a str) -> Cow<'a, str> {
        let rule = &self.rules[idx];
        match rule.action {
            RedactAction::Template(rep) => rule.regex.replace_all(input, rep),
            RedactAction::CliHexFlag => rule.regex.replace_all(input, |caps: &Captures<'_>| {
                let is_hex = caps.get(3).is_some()
                    || caps.get(4).is_some()
                    || caps.get(5).is_some_and(|m| {
                        let s = m.as_str();
                        s.len() >= 2 && s.bytes().all(|b| b.is_ascii_hexdigit())
                    });
                if is_hex {
                    let sep = if &caps[2] == "=" { "=" } else { " " };
                    format!("{}-X{sep}<redacted-hex>", &caps[1])
                } else {
                    caps[0].to_string()
                }
            }),
            RedactAction::CliSecretFlag => rule.regex.replace_all(input, |caps: &Captures<'_>| {
                if caps
                    .get(3)
                    .is_some_and(|m| m.as_str().starts_with("<redacted>"))
                {
                    caps[0].to_string()
                } else {
                    let sep = if &caps[2] == "=" { "=" } else { " " };
                    format!("{}-w{sep}<redacted>", &caps[1])
                }
            }),
            RedactAction::SensitiveQueryParam => {
                rule.regex.replace_all(input, |caps: &Captures<'_>| {
                    if is_already_redacted_placeholder(&caps[2]) {
                        caps[0].to_string()
                    } else {
                        format!("{}[REDACTED]", &caps[1])
                    }
                })
            }
            RedactAction::KvSecret => rule.regex.replace_all(input, |caps: &Captures<'_>| {
                if caps.get(2).is_some() {
                    format!("{}\"[REDACTED]\"", &caps[1])
                } else if caps.get(3).is_some() {
                    format!("{}'[REDACTED]'", &caps[1])
                } else if let Some(m) = caps.get(4) {
                    let val = m.as_str();
                    if matches!(val, "null" | "true" | "false")
                        || is_already_redacted_placeholder(val)
                    {
                        caps[0].to_string()
                    } else {
                        format!("{}[REDACTED]", &caps[1])
                    }
                } else {
                    caps[0].to_string()
                }
            }),
            RedactAction::RecoveryKey => {
                let bytes = input.as_bytes();
                rule.regex.replace_all(input, |caps: &Captures<'_>| {
                    let m = caps.get(0).unwrap();
                    if m.end() < bytes.len()
                        && (bytes[m.end()].is_ascii_alphanumeric() || bytes[m.end()] == b'_')
                    {
                        m.as_str().to_string()
                    } else {
                        "[REDACTED_RECOVERY_KEY]".to_string()
                    }
                })
            }
            RedactAction::Email => rule.regex.replace_all(input, |caps: &Captures<'_>| {
                let domain_raw = &caps[3];
                let domain = domain_raw.trim_end_matches('.');
                let trailing_dots = &domain_raw[domain.len()..];
                if is_valid_email_domain(domain) {
                    format!("{}[REDACTED_EMAIL]{trailing_dots}", &caps[1])
                } else {
                    caps[0].to_string()
                }
            }),
            RedactAction::HomeExact => replace_home_matches(&rule.regex, input, false),
            RedactAction::HomeUnix => replace_home_matches(&rule.regex, input, true),
        }
    }
}

/// Applies pre-write log and error redaction rules (idempotent) using a single-pass `RegexSet`
/// check followed by only the matched per-rule `Regex` replacements.
pub fn redact_sensitive_text(input: &str) -> String {
    let redactor = Redactor::global();
    let matches = redactor.set.matches(input);
    if !matches.matched_any() {
        return input.to_string();
    }
    let mut current = Cow::Borrowed(input);
    for idx in matches.iter() {
        let next = match redactor.apply_rule(idx, current.as_ref()) {
            Cow::Owned(updated) => Some(updated),
            Cow::Borrowed(_) => None,
        };
        if let Some(updated) = next {
            current = Cow::Owned(updated);
        }
    }
    current.into_owned()
}

pub fn redact_log_message(input: &str) -> String {
    redact_sensitive_text(input)
}

fn matches_min_level(entry_level: &str, min_rank: Option<u8>) -> bool {
    min_rank.map_or(true, |required| {
        level_severity_rank(entry_level).unwrap_or(2) >= required
    })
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

        for raw_bytes in buf[slice_start..].rsplit(|&b| b == b'\n') {
            let raw_bytes = raw_bytes.strip_suffix(b"\r").unwrap_or(raw_bytes);
            if raw_bytes.is_empty() {
                continue;
            }
            let entry = parse_log_line(&String::from_utf8_lossy(raw_bytes));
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
            let entry = parse_log_line(&String::from_utf8_lossy(raw_bytes));
            if matches_min_level(&entry.level, min_rank) {
                matched_rev.push(entry);
            }
        }
    }

    Ok(())
}

fn format_diagnostics_header(
    title: &str,
    app_version: &str,
    info: &LogInfo,
    storage_line: &str,
) -> String {
    let build_mode = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    let redacted_dir = redact_log_message(&info.log_dir);
    format!(
        "=== {title} ===\n\
         Version: {app_version} ({build_mode})\n\
         Platform: {} / {}\n\
         Log Directory: {redacted_dir}\n\
         Log Level: {}\n\
         Log Storage: {storage_line}\n",
        std::env::consts::OS,
        std::env::consts::ARCH,
        info.level,
    )
}

impl LogState {
    fn new_with_paths(
        log_dir: PathBuf,
        config_path: PathBuf,
        initial_level: String,
        mirror_stderr: bool,
    ) -> Self {
        Self::new_with_capacity(
            log_dir,
            config_path,
            initial_level,
            mirror_stderr,
            LOG_CHANNEL_CAPACITY,
        )
    }

    fn new_with_capacity(
        log_dir: PathBuf,
        config_path: PathBuf,
        initial_level: String,
        mirror_stderr: bool,
        channel_capacity: usize,
    ) -> Self {
        let (_, initial_filter) =
            parse_configurable_level(&initial_level).unwrap_or(("info", LevelFilter::Info));
        let current_log_path = log_dir.join(CURRENT_LOG_FILENAME);
        let dispatcher = Arc::new(LogDispatcher::new(
            log_dir.clone(),
            current_log_path.clone(),
            mirror_stderr,
            channel_capacity,
        ));
        Self {
            log_dir,
            current_log_path,
            config_path,
            level: Arc::new(Mutex::new(initial_level)),
            disk_level: Arc::new(AtomicU8::new(level_filter_to_u8(initial_filter))),
            dispatcher,
        }
    }

    /// Flushes any queued and buffered log lines to the underlying log file.
    pub fn flush(&self) {
        self.dispatcher.flush_inner(None);
    }

    fn snapshot_ring_lines(&self) -> Vec<String> {
        self.dispatcher.snapshot_ring_lines()
    }

    fn get_log_info_internal(&self) -> Result<LogInfo, CommandError> {
        reject_symlink_dir(&self.log_dir, "Refusing to inspect symlinked log directory")?;
        self.flush();

        let (current_exists, current_bytes) = match fs::symlink_metadata(&self.current_log_path) {
            Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => (true, meta.len()),
            _ => (false, 0),
        };

        let rotated = collect_rotated_logs(&self.log_dir);
        let rotated_bytes: u64 = rotated.iter().map(|r| r.size).sum();
        let total_bytes = rotated_bytes.saturating_add(current_bytes);
        let level = self
            .level
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        Ok(LogInfo {
            log_dir: self.log_dir.to_string_lossy().into_owned(),
            current_log_path: self.current_log_path.to_string_lossy().into_owned(),
            level,
            total_bytes,
            cleanable_bytes: total_bytes,
            file_count: rotated.len() + usize::from(current_exists),
            cleanable_count: rotated.len() + usize::from(current_bytes > 0),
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
        *self.level.lock().unwrap_or_else(|e| e.into_inner()) = normalized.to_string();
        self.disk_level
            .store(level_filter_to_u8(filter), Ordering::Relaxed);
        log::set_max_level(filter.max(LevelFilter::Debug));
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

        reject_symlink_dir(&self.log_dir, "Refusing to read from symlinked log directory")?;
        self.flush();

        let mut matched_rev: Vec<LogEntry> = Vec::with_capacity(limit.min(256));
        read_tail_entries_from_file(&self.current_log_path, limit, min_rank, &mut matched_rev)?;

        if matched_rev.len() < limit {
            for item in collect_rotated_logs(&self.log_dir) {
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
                    matched_rev.drain(0..(matched_rev.len() - limit));
                }
            }
        }

        Ok(matched_rev)
    }

    fn clear_old_logs_internal(&self) -> Result<(usize, u64, LogInfo), CommandError> {
        reject_symlink_dir(
            &self.log_dir,
            "Refusing to clear logs in symlinked log directory",
        )?;
        let (removed_count, removed_bytes) = self.dispatcher.clear_logs()?;
        let info = self.get_log_info_internal()?;
        Ok((removed_count, removed_bytes, info))
    }

    fn build_diagnostics_summary(&self, app_version: &str) -> Result<String, CommandError> {
        let info = self.get_log_info_internal()?;
        let recent = self.read_recent_logs_internal(Some(DIAGNOSTICS_MAX_LOG_LINES), None)?;
        let storage_line = format!(
            "total={} bytes ({} files), cleanable={} bytes ({} files)",
            info.total_bytes, info.file_count, info.cleanable_bytes, info.cleanable_count
        );

        let mut out =
            format_diagnostics_header("BeRead Diagnostics", app_version, &info, &storage_line);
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
        let info = self.get_log_info_internal()?;
        let ring_lines = self.snapshot_ring_lines();
        let storage_line = format!(
            "total={} bytes ({} files, 1 MiB x 2 cap)",
            info.total_bytes, info.file_count
        );

        let mut out = format_diagnostics_header(
            "BeRead Redacted Diagnostics Export",
            app_version,
            &info,
            &storage_line,
        );

        let append_redacted_file = |out: &mut String, label: &str, path: &Path| {
            let Ok(Some(mut file)) = open_log_file_for_read(path) else {
                return;
            };
            let mut raw = Vec::new();
            let max_read = (MAX_LOG_FILE_BYTES as usize).saturating_add(64 * 1024);
            if std::io::Read::by_ref(&mut file)
                .take(max_read as u64)
                .read_to_end(&mut raw)
                .is_err()
                || raw.is_empty()
            {
                return;
            }
            out.push_str(&format!("\n--- {label} ---\n"));
            for line in String::from_utf8_lossy(&raw).lines() {
                out.push_str(&redact_log_message(line));
                out.push('\n');
            }
        };

        append_redacted_file(
            &mut out,
            BACKUP_LOG_FILENAME,
            &self.log_dir.join(BACKUP_LOG_FILENAME),
        );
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

        if let Some(parent) = dest.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)
                .map_err(|e| CommandError::io("Failed to create export directory", e))?;
        }

        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        apply_unix_nofollow(&mut opts, true);

        let mut file = opts
            .open(dest)
            .map_err(|e| CommandError::io("Failed to open diagnostics export file", e))?;
        file.write_all(payload.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| CommandError::io("Failed to write diagnostics export file", e))?;
        set_file_mode_0600(&file);

        Ok(dest.to_string_lossy().into_owned())
    }
}

/// Initializes BeRead's background rolling file logger, loads persisted/env log level, installs
/// the panic hook and exit flush handler, and returns managed `LogState`.
/// Log file opening and rotation happen lazily on the first write on the background thread.
pub fn init() -> LogState {
    let config_path = app_support_dir().join(LOG_CONFIG_FILENAME);
    let log_dir = log_dir_path();

    let mut level_str = read_persisted_level(&config_path)
        .unwrap_or_else(|| default_log_level().to_string());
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
        dispatcher: Arc::clone(&state.dispatcher),
        disk_level: Arc::clone(&state.disk_level),
    };

    let _ = log::set_boxed_logger(Box::new(logger));
    log::set_max_level(level_filter.max(LevelFilter::Debug));

    install_panic_hook(Arc::clone(&state.dispatcher));
    install_exit_flush(&state.dispatcher);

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

/// Schedules rotated-log retention pruning on the background writer thread after window setup
/// so cold start never synchronously scans the log directory on the main thread.
pub fn spawn_background_prune(state: &LogState) {
    state.dispatcher.schedule_prune();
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

    let full_target = sanitize_frontend_target(&redact_log_message(&target));
    let final_msg = prepare_frontend_message(&message);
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
    let cmd = "open";
    #[cfg(target_os = "windows")]
    let cmd = "explorer";
    #[cfg(all(unix, not(target_os = "macos")))]
    let cmd = "xdg-open";

    std::process::Command::new(cmd)
        .arg(&state.log_dir)
        .spawn()
        .map_err(|e| CommandError::io("Failed to open log directory", e))?;
    Ok(())
}

#[tauri::command]
pub async fn clear_old_logs(state: tauri::State<'_, LogState>) -> Result<LogInfo, CommandError> {
    let state = state.inner().clone();
    let (_, _, info) = run_blocking(move || state.clear_old_logs_internal()).await?;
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
) -> Result<Option<String>, CommandError> {
    let version = app.package_info().version.to_string();
    let state = state.inner().clone();

    run_blocking(move || {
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
        let dest = file_path.into_path().map_err(|e| {
            CommandError::new("INVALID_PATH", format!("Invalid export destination path: {e}"))
        })?;

        Ok(Some(state.export_redacted_diagnostics_to_path(&version, &dest)?))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn test_state(level: &str) -> (TempDir, PathBuf, PathBuf, LogState) {
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let config_path = dir.path().join("support").join(LOG_CONFIG_FILENAME);
        let state = LogState::new_with_paths(
            log_dir.clone(),
            config_path.clone(),
            level.to_string(),
            false,
        );
        (dir, log_dir, config_path, state)
    }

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
    fn opens_and_rotates_log_file_lazily_on_first_write() {
        let (_dir, log_dir, _, state) = test_state("info");
        let current_path = log_dir.join(CURRENT_LOG_FILENAME);
        assert!(!log_dir.exists());
        assert!(!current_path.exists());

        let info = state.get_log_info_internal().unwrap();
        assert_eq!(info.file_count, 0);
        assert_eq!(info.total_bytes, 0);
        assert!(!log_dir.exists());

        // Ring-only entry does not touch disk.
        state
            .dispatcher
            .enqueue_line("ring-only-debug".to_string(), Level::Debug, false);
        assert!(!log_dir.exists());
        assert_eq!(state.snapshot_ring_lines().len(), 1);

        // First disk-bound write creates directory and log file lazily.
        let line = format_log_line(SystemTime::now(), Level::Info, "beread::test", "first-write");
        state.dispatcher.enqueue_line(line, Level::Info, true);
        state.flush();

        assert!(log_dir.exists());
        assert!(current_path.exists());
        assert!(fs::read_to_string(&current_path)
            .unwrap()
            .contains("first-write"));

        // Pre-existing oversized beread.log rotates lazily on first write, not at startup.
        let dir2 = TempDir::new().unwrap();
        let log_dir2 = dir2.path().join("logs");
        let config_path2 = dir2.path().join("support").join(LOG_CONFIG_FILENAME);
        ensure_private_dir(&log_dir2).unwrap();
        let current_path2 = log_dir2.join(CURRENT_LOG_FILENAME);
        let backup_path2 = log_dir2.join(BACKUP_LOG_FILENAME);
        fs::write(&current_path2, vec![b'a'; (MAX_LOG_FILE_BYTES + 64) as usize]).unwrap();

        let state2 = LogState::new_with_paths(log_dir2, config_path2, "info".to_string(), false);
        assert!(!backup_path2.exists());

        let line2 = format_log_line(
            SystemTime::now(),
            Level::Info,
            "beread::test",
            "triggers-lazy-rotate",
        );
        state2.dispatcher.enqueue_line(line2, Level::Info, true);
        state2.flush();

        assert!(backup_path2.exists());
        assert!(fs::read_to_string(&current_path2)
            .unwrap()
            .contains("triggers-lazy-rotate"));
    }

    #[test]
    fn rotates_current_log_at_1_mib_with_single_backup_cap() {
        assert_eq!(CURRENT_LOG_FILENAME, "beread.log");
        assert_eq!(BACKUP_LOG_FILENAME, "beread.log.1");
        assert_eq!(MAX_LOG_FILE_BYTES, 1_048_576);
        assert_eq!(MAX_TOTAL_LOG_BYTES, 2 * 1_048_576);

        // 1. First-write rotation when pre-existing beread.log exceeds 1 MiB.
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        ensure_private_dir(&log_dir).unwrap();
        let current_path = log_dir.join(CURRENT_LOG_FILENAME);
        let backup_path = log_dir.join(BACKUP_LOG_FILENAME);
        fs::write(&current_path, vec![b'a'; (MAX_LOG_FILE_BYTES + 128) as usize]).unwrap();

        let state = LogState::new_with_paths(
            log_dir.clone(),
            dir.path().join("support").join(LOG_CONFIG_FILENAME),
            "info".to_string(),
            false,
        );
        let line = format_log_line(SystemTime::now(), Level::Info, "beread::test", "after rotate");
        state.dispatcher.enqueue_line(line, Level::Info, true);
        state.flush();

        assert!(backup_path.exists());
        let rotated = collect_rotated_logs(&log_dir);
        assert_eq!(rotated.len(), 1);
        assert_eq!(rotated[0].name, BACKUP_LOG_FILENAME);
        assert_eq!(rotated[0].size, MAX_LOG_FILE_BYTES + 128);
        let current_content = fs::read_to_string(&current_path).unwrap();
        assert!(current_content.contains("after rotate"));
        assert!((current_content.len() as u64) < MAX_LOG_FILE_BYTES);

        // 2. Runtime rotation when writing a new line would push beread.log past 1 MiB.
        let dir2 = TempDir::new().unwrap();
        let log_dir2 = dir2.path().join("logs");
        ensure_private_dir(&log_dir2).unwrap();
        let current_path2 = log_dir2.join(CURRENT_LOG_FILENAME);
        let backup_path2 = log_dir2.join(BACKUP_LOG_FILENAME);
        fs::write(&current_path2, vec![b'b'; (MAX_LOG_FILE_BYTES - 16) as usize]).unwrap();

        let state2 = LogState::new_with_paths(
            log_dir2.clone(),
            dir2.path().join("support").join(LOG_CONFIG_FILENAME),
            "info".to_string(),
            false,
        );
        assert!(collect_rotated_logs(&log_dir2).is_empty());

        let line2 = format_log_line(
            SystemTime::now(),
            Level::Info,
            "beread::test",
            "runtime rotate trigger",
        );
        state2.dispatcher.enqueue_line(line2, Level::Info, true);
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
            fs::write(
                log_dir.join(format!("beread-2026-11-{day:02}T01-00-00Z.log")),
                "legacy-rotated\n",
            )
            .unwrap();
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
        assert!(current.exists() && backup.exists() && unrelated.exists());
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
        assert!(current2.exists() && !backup2.exists());
        let total = fs::metadata(&current2).unwrap().len()
            + collect_rotated_logs(&log_dir2)
                .iter()
                .map(|r| r.size)
                .sum::<u64>();
        assert!(total <= MAX_TOTAL_LOG_BYTES);

        // 3. Simplified legacy migration: direct rename of beread-current.log -> beread.log plus cleanup.
        let dir3 = TempDir::new().unwrap();
        let log_dir3 = dir3.path().join("logs");
        ensure_private_dir(&log_dir3).unwrap();
        fs::write(
            log_dir3.join("beread-2026-12-01T00-00-00Z.log"),
            "2026-12-01T00:00:00.000Z [INFO] [beread] old-rotated-1\n",
        )
        .unwrap();
        fs::write(
            log_dir3.join("beread-current.log"),
            "2026-12-08T00:00:00.000Z [WARN] [beread] pre-upgrade-active\n",
        )
        .unwrap();

        let current3 = log_dir3.join(CURRENT_LOG_FILENAME);
        prune_rotated_logs(&log_dir3, &current3);
        assert!(fs::read_to_string(&current3)
            .unwrap()
            .contains("pre-upgrade-active"));
        assert!(!log_dir3.join("beread-current.log").exists());
        assert!(!log_dir3.join("beread-2026-12-01T00-00-00Z.log").exists());
    }

    #[test]
    fn clear_old_logs_clears_rotated_current_and_ring_buffer() {
        let (_dir, log_dir, _, state) = test_state("debug");
        for (lvl, msg) in [
            (Level::Debug, "debug-1"),
            (Level::Info, "info-1"),
            (Level::Warn, "warn-1"),
            (Level::Error, "error-1"),
        ] {
            let line = format_log_line(SystemTime::now(), lvl, "beread::test", msg);
            state.dispatcher.enqueue_line(line, lvl, true);
        }
        state.flush();

        fs::write(log_dir.join(BACKUP_LOG_FILENAME), "old-backup\n").unwrap();
        fs::write(
            log_dir.join("beread-2026-11-21T01-00-00Z.log"),
            "old-legacy\n",
        )
        .unwrap();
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
        assert!(state
            .read_recent_logs_internal(Some(10), None)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn read_recent_logs_spans_current_backup_and_bounded_memory_ring() {
        let (dir, log_dir, _, state) = test_state("info");
        ensure_private_dir(&log_dir).unwrap();
        let logger = BeReadLogger {
            dispatcher: Arc::clone(&state.dispatcher),
            disk_level: Arc::clone(&state.disk_level),
        };

        let backup_line = format_log_line(
            UNIX_EPOCH + Duration::from_secs(1_700_000_001),
            Level::Info,
            "beread::test",
            "from-backup",
        );
        fs::write(log_dir.join(BACKUP_LOG_FILENAME), format!("{backup_line}\n")).unwrap();

        let curr_line = format_log_line(
            UNIX_EPOCH + Duration::from_secs(1_700_000_002),
            Level::Info,
            "beread::test",
            "from-current",
        );
        state.dispatcher.enqueue_line(curr_line, Level::Info, true);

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
        assert_eq!(
            msgs,
            vec!["from-backup", "from-current", "in-memory-debug-event"]
        );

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
        for idx in 0..300usize {
            state
                .dispatcher
                .enqueue_line(format!("ring-line-{idx}"), Level::Debug, false);
        }
        let ring = state.snapshot_ring_lines();
        assert_eq!(ring.len(), MEMORY_RING_CAPACITY);
        assert_eq!(ring.first().map(String::as_str), Some("ring-line-44"));
        assert_eq!(ring.last().map(String::as_str), Some("ring-line-299"));
    }

    #[test]
    fn buffers_info_writes_and_flushes_on_warn_flush_and_drop() {
        // 1. DiskLogWriter buffers Info writes and flushes immediately on Warn.
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let current_path = log_dir.join(CURRENT_LOG_FILENAME);
        {
            let mut writer = DiskLogWriter::new(log_dir.clone(), current_path.clone(), false);
            let info_line =
                format_log_line(SystemTime::now(), Level::Info, "beread::test", "buffered-info");
            writer.write_line(&info_line, Level::Info);
            assert_eq!(fs::metadata(&current_path).unwrap().len(), 0);

            let warn_line =
                format_log_line(SystemTime::now(), Level::Warn, "beread::test", "immediate-warn");
            writer.write_line(&warn_line, Level::Warn);
            let disk_after_warn = fs::read_to_string(&current_path).unwrap();
            assert!(disk_after_warn.contains("buffered-info"));
            assert!(disk_after_warn.contains("immediate-warn"));
        }

        // 2. Background LogState flushes synchronously on flush() and drains on drop.
        let dir2 = TempDir::new().unwrap();
        let log_dir2 = dir2.path().join("logs");
        let current_path2 = log_dir2.join(CURRENT_LOG_FILENAME);
        {
            let state = LogState::new_with_paths(
                log_dir2,
                dir2.path().join("support").join(LOG_CONFIG_FILENAME),
                "debug".to_string(),
                false,
            );
            let explicit = format_log_line(
                SystemTime::now(),
                Level::Info,
                "beread::test",
                "flushed-explicitly",
            );
            state.dispatcher.enqueue_line(explicit, Level::Info, true);
            state.flush();
            assert!(fs::read_to_string(&current_path2)
                .unwrap()
                .contains("flushed-explicitly"));

            let tail = format_log_line(
                SystemTime::now(),
                Level::Info,
                "beread::test",
                "flushed-on-drop",
            );
            state.dispatcher.enqueue_line(tail, Level::Info, true);
        }

        assert!(fs::read_to_string(&current_path2)
            .unwrap()
            .contains("flushed-on-drop"));
    }

    #[test]
    fn counts_dropped_lines_when_channel_full_and_writes_notice() {
        let dir = TempDir::new().unwrap();
        let log_dir = dir.path().join("logs");
        let current_path = log_dir.join(CURRENT_LOG_FILENAME);
        let state = LogState::new_with_capacity(
            log_dir,
            dir.path().join("support").join(LOG_CONFIG_FILENAME),
            "info".to_string(),
            false,
            2,
        );

        let (entered_tx, entered_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::sync_channel(1);
        state
            .dispatcher
            .sender_clone()
            .unwrap()
            .send(WriterMsg::Gate {
                entered: entered_tx,
                release: release_rx,
            })
            .unwrap();
        entered_rx.recv().unwrap();

        for idx in 1..=5usize {
            let line = format_log_line(
                SystemTime::now(),
                Level::Info,
                "beread::test",
                &format!("burst-line-{idx}"),
            );
            state.dispatcher.enqueue_line(line, Level::Info, true);
        }

        drop(release_tx);
        state.flush();

        let content = fs::read_to_string(&current_path).unwrap();
        assert!(content.contains("burst-line-1"));
        assert!(content.contains("burst-line-2"));
        assert!(!content.contains("burst-line-3"));
        assert!(!content.contains("burst-line-4"));
        assert!(!content.contains("burst-line-5"));
        assert_eq!(content.matches("3 lines dropped").count(), 1);

        state.flush();
        assert_eq!(
            fs::read_to_string(&current_path)
                .unwrap()
                .matches("3 lines dropped")
                .count(),
            1
        );
    }

    #[test]
    fn redacts_before_truncating_long_frontend_messages() {
        // Secret API key straddling the 4096-byte truncation boundary must be redacted first.
        let key_prefix = "a".repeat(MAX_FRONTEND_MESSAGE_BYTES - 11);
        let out_key = prepare_frontend_message(&format!("{key_prefix} sk-1234567890abcdef1234"));
        assert!(out_key.len() <= MAX_FRONTEND_MESSAGE_BYTES);
        assert!(!out_key.contains("sk-1234"));
        assert!(!out_key.contains("abcdef"));

        // JWT straddling the 4096-byte truncation boundary must collapse to [REDACTED_JWT] first.
        let jwt_prefix = "b".repeat(MAX_FRONTEND_MESSAGE_BYTES - 41);
        let sample_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.demoSignaturePart123456";
        let out_jwt = prepare_frontend_message(&format!("{jwt_prefix} {sample_jwt}"));
        assert!(out_jwt.len() <= MAX_FRONTEND_MESSAGE_BYTES);
        assert!(!out_jwt.contains("eyJhbG"));
        assert!(!out_jwt.contains("demoSignature"));
        assert!(out_jwt.contains("[REDACTED_JWT]"));

        // Oversized Cookie header must not leak its value.
        let huge_cookie = format!("Cookie: session={}", "z".repeat(MAX_FRONTEND_MESSAGE_BYTES));
        assert_eq!(
            prepare_frontend_message(&huge_cookie),
            "Cookie: [REDACTED_COOKIE]"
        );
    }

    #[test]
    fn redacts_http_headers_multi_cookies_and_bearer() {
        for (input, expected) in [
            (
                "Cookie: theme=dark; session=demo_session_secret; prefs=compact\nStatus: 200",
                "Cookie: [REDACTED_COOKIE]\nStatus: 200",
            ),
            (
                "Set-Cookie: sid=demo_cookie_val; Path=/; HttpOnly; SameSite=Strict\r\nOK",
                "Set-Cookie: [REDACTED_COOKIE]\r\nOK",
            ),
            (
                "authorization: Basic ZGVtbzpkZW1v\nHost: example.com",
                "Authorization: [REDACTED_AUTH]\nHost: example.com",
            ),
            (
                "Upstream rejected Bearer abcDEF0123._~+/-== during sync",
                "Upstream rejected Bearer [REDACTED] during sync",
            ),
            (
                "X-API-Key: demo_header_key_value status=401",
                "X-API-Key: [REDACTED_KEY] status=401",
            ),
        ] {
            let actual = redact_log_message(input);
            assert_eq!(actual, expected, "input: {input}");
            assert_eq!(redact_log_message(&actual), expected, "idempotency: {input}");
        }
    }

    #[test]
    fn redacts_case_insensitive_json_and_kv_secrets() {
        let json_payload = r#"{"API_KEY": "k1", "apikey": "k2", "access_token": "at", "refresh_token": "rt", "id_token": "it", "token": "t", "secret": "s", "client_secret": "cs", "password": "pw", "passwd": "pw2", "private_key": "pk", "safe": "ok"}"#;
        let redacted_json = redact_log_message(json_payload);
        for leaked in [
            "\"k1\"", "\"k2\"", "\"at\"", "\"rt\"", "\"it\"", "\"t\"", "\"s\"", "\"cs\"",
            "\"pw\"", "\"pw2\"", "\"pk\"",
        ] {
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
        for leaked in [
            "val1", "val2", "val3", "val4", "val5", "val6", "val7", "val8", "val9", "val10",
        ] {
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
        assert_eq!(
            redact_log_message(&keys_line),
            vec!["[REDACTED_KEY]"; 14].join(" ")
        );

        for (input, expected) in [
            (
                "Contact demo.user+tag@example.com. Scope @beread/core stays intact.",
                "Contact [REDACTED_EMAIL]. Scope @beread/core stays intact.",
            ),
            (
                "Opened /private/Users/demo_user/Vault/c.md, /Users/demo_user/Notes/a.md and /home/linux_user/docs/b.md",
                "Opened ~/Vault/c.md, ~/Notes/a.md and ~/docs/b.md",
            ),
            (
                "security add-generic-password -U -a acct -s svc -X 48656c6c6f576f726c64 -w mySuperSecret",
                "security add-generic-password -U -a acct -s svc -X <redacted-hex> -w <redacted>",
            ),
            (
                "security find-generic-password -w -s beread-svc",
                "security find-generic-password -w -s beread-svc",
            ),
        ] {
            let actual = redact_log_message(input);
            assert_eq!(actual, expected, "input: {input}");
            assert_eq!(redact_log_message(&actual), expected, "idempotency: {input}");
        }

        let oauth_and_keys = r#"GET https://example.com/cb?code=4/0AfSecretCode&state=ok&code=secondSecret {"primaryApiKey":"pk_val","code_verifier":"cv_val","session_key":"sk_val"}"#;
        let redacted_oauth = redact_log_message(oauth_and_keys);
        for leaked in ["4/0AfSecretCode", "secondSecret", "pk_val", "cv_val", "sk_val"] {
            assert!(!redacted_oauth.contains(leaked));
        }
        assert!(redacted_oauth.contains("?code=[REDACTED]&state=ok&code=[REDACTED]"));
        assert!(redacted_oauth.contains(r#""primaryApiKey":"[REDACTED]""#));
        assert!(redacted_oauth.contains(r#""code_verifier":"[REDACTED]""#));
        assert!(redacted_oauth.contains(r#""session_key":"[REDACTED]""#));
        assert_eq!(redact_log_message(&redacted_oauth), redacted_oauth);

        if let Some(home) = cached_home_dir() {
            let home_sample = format!("vault={}/Vault/note.md", home.display());
            assert_eq!(redact_log_message(&home_sample), "vault=~/Vault/note.md");
        }
    }

    #[test]
    fn redaction_is_idempotent_and_applied_in_logger_and_diagnostics() {
        let (_dir, log_dir, _, state) = test_state("trace");
        let logger = BeReadLogger {
            dispatcher: Arc::clone(&state.dispatcher),
            disk_level: Arc::clone(&state.disk_level),
        };

        log::set_max_level(LevelFilter::Trace);
        let raw_secret = "Cookie: theme=dark; session=top_secret_val\nuser=demo@example.com path=/Users/sample/doc.md";
        let once = redact_log_message(raw_secret);
        assert_eq!(once, redact_log_message(&once));

        let flattened = sanitize_single_line_message(&once);
        assert_eq!(redact_log_message(&flattened), flattened);

        logger.log(
            &Record::builder()
                .args(format_args!("{raw_secret}"))
                .level(Level::Error)
                .target("beread::/private/Users/sample/vault")
                .build(),
        );
        logger.flush();

        let disk_content = fs::read_to_string(log_dir.join(CURRENT_LOG_FILENAME)).unwrap();
        for leaked in ["top_secret_val", "demo@example.com", "/Users/sample", "/private/Users/sample"]
        {
            assert!(!disk_content.contains(leaked));
        }
        assert!(disk_content.contains("[beread::~/vault]"));
        assert!(disk_content.contains("Cookie: [REDACTED_COOKIE]"));
        assert!(disk_content.contains("[REDACTED_EMAIL]"));
        assert!(disk_content.contains("~/doc.md"));

        let legacy_line = format_log_line(
            SystemTime::now(),
            Level::Info,
            "beread::legacy",
            "Authorization: Bearer legacy_secret_token",
        );
        state.dispatcher.enqueue_line(legacy_line, Level::Info, true);
        let summary = state.build_diagnostics_summary("0.2.0").unwrap();
        assert!(!summary.contains("legacy_secret_token"));
        assert!(summary.contains("Authorization: [REDACTED_AUTH]"));
        assert!(!summary.contains("top_secret_val"));
    }

    #[test]
    fn supports_five_level_hierarchy_including_trace() {
        for (input, expected) in [
            ("error", Some(("error", LevelFilter::Error))),
            ("warn", Some(("warn", LevelFilter::Warn))),
            ("info", Some(("info", LevelFilter::Info))),
            ("debug", Some(("debug", LevelFilter::Debug))),
            ("TRACE", Some(("trace", LevelFilter::Trace))),
            ("verbose", None),
        ] {
            assert_eq!(parse_configurable_level(input), expected);
        }

        let (_dir, _, config_path, state) = test_state("info");
        let updated = state.set_log_level_internal("trace").unwrap();
        assert_eq!(updated.level, "trace");
        assert_eq!(read_persisted_level(&config_path).as_deref(), Some("trace"));
    }

    #[cfg(unix)]
    #[test]
    fn enforces_unix_permissions_and_rejects_symlinks() {
        use std::os::unix::fs::PermissionsExt;

        let (dir, log_dir, config_path, state) = test_state("info");
        state.set_log_level_internal("debug").unwrap();
        let line = format_log_line(SystemTime::now(), Level::Info, "beread::test", "perm-check");
        state.dispatcher.enqueue_line(line, Level::Info, true);
        state.flush();

        assert_eq!(
            fs::metadata(&log_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(log_dir.join(CURRENT_LOG_FILENAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&config_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let real_dir = dir.path().join("real_dir");
        fs::create_dir_all(&real_dir).unwrap();
        let link_dir = dir.path().join("link_dir");
        std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
        assert!(ensure_private_dir(&link_dir).is_err());

        let outside_file = dir.path().join("outside.log");
        fs::write(&outside_file, "secret\n").unwrap();
        let link_log = log_dir.join("symlink.log");
        std::os::unix::fs::symlink(&outside_file, &link_log).unwrap();
        assert!(open_log_file(&link_log, false).is_err());
        assert_eq!(
            open_log_file_for_read(&link_log).unwrap_err().code,
            "UNSAFE_LOG_PATH"
        );
    }

    #[test]
    fn redacts_s3_aws_fields_headers_presigned_urls_iam_keys_and_pairing_keys() {
        // 1. JSON & env/KV S3/AWS secret fields (case-insensitive)
        let json_s3 = r#"{"secret_access_key":"sec1","secretAccessKey":"sec2","AWS_SECRET_ACCESS_KEY":"sec3","access_key_id":"ak1","accessKeyId":"ak2","aws_access_key_id":"ak3","session_token":"st1","X-Amz-Security-Token":"st2","bucket":"notes"}"#;
        let redacted_json = redact_sensitive_text(json_s3);
        for leaked in ["sec1", "sec2", "sec3", "ak1", "ak2", "ak3", "st1", "st2"] {
            assert!(
                !redacted_json.contains(leaked),
                "expected {leaked} redacted in {redacted_json}"
            );
        }
        assert!(redacted_json.contains(r#""bucket":"notes""#));
        assert!(redacted_json.contains(r#""secretAccessKey":"[REDACTED]""#));
        assert!(redacted_json.contains(r#""X-Amz-Security-Token":"[REDACTED]""#));
        assert_eq!(redact_sensitive_text(&redacted_json), redacted_json);

        let env_s3 = "AWS_ACCESS_KEY_ID=envAk1 AWS_SECRET_ACCESS_KEY=envSec1 secret_access_key=envSec2 access_key_id=envAk2 session_token=envSt1 x-amz-security-token=envSt2 region=auto";
        let redacted_env = redact_sensitive_text(env_s3);
        for leaked in ["envAk1", "envSec1", "envSec2", "envAk2", "envSt1", "envSt2"] {
            assert!(
                !redacted_env.contains(leaked),
                "expected {leaked} redacted in {redacted_env}"
            );
        }
        assert!(redacted_env.contains("region=auto"));
        assert_eq!(redact_sensitive_text(&redacted_env), redacted_env);

        // 2. X-Amz-Security-Token HTTP header
        let header_line = "X-Amz-Security-Token: FwoGZXIvYXdzEBYaDExampleToken123+/==\nHost: s3.us-east-1.amazonaws.com";
        let redacted_header = redact_sensitive_text(header_line);
        assert_eq!(
            redacted_header,
            "X-Amz-Security-Token: [REDACTED_TOKEN]\nHost: s3.us-east-1.amazonaws.com"
        );
        assert_eq!(redact_sensitive_text(&redacted_header), redacted_header);

        // 3. Presigned URL query parameters (SigV4 and SigV2)
        let presigned_v4 = "GET https://bucket.s3.us-east-1.amazonaws.com/note.md?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261208%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261208T000000Z&X-Amz-Signature=abcdef0123456789abcdef&X-Amz-Security-Token=FwoGZX123%2B456&partNumber=1";
        let redacted_v4 = redact_sensitive_text(presigned_v4);
        assert!(!redacted_v4.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!redacted_v4.contains("abcdef0123456789abcdef"));
        assert!(!redacted_v4.contains("FwoGZX123"));
        assert!(redacted_v4.contains("X-Amz-Credential=[REDACTED]"));
        assert!(redacted_v4.contains("X-Amz-Signature=[REDACTED]"));
        assert!(redacted_v4.contains("X-Amz-Security-Token=[REDACTED]"));
        assert!(redacted_v4.contains("partNumber=1"));
        assert_eq!(redact_sensitive_text(&redacted_v4), redacted_v4);

        let presigned_v2 = "https://bucket.s3.amazonaws.com/a.png?AWSAccessKeyId=AKIAIOSFODNN7EXAMPLE&Expires=1800000000&Signature=sigVal123%3D";
        let redacted_v2 = redact_sensitive_text(presigned_v2);
        assert!(!redacted_v2.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!redacted_v2.contains("sigVal123"));
        assert!(redacted_v2.contains("AWSAccessKeyId=[REDACTED]"));
        assert!(redacted_v2.contains("Signature=[REDACTED]"));
        assert!(redacted_v2.contains("Expires=1800000000"));
        assert_eq!(redact_sensitive_text(&redacted_v2), redacted_v2);

        // 4. Standalone AWS IAM access key IDs (AKIA/ASIA/ABIA/ACCA) with word boundary
        let iam_line = "keys: AKIAIOSFODNN7EXAMPLE ASIA1234567890ABCDEF ABIA0000000000000001 ACCA9999999999999999 notkey: AKIA1234567890ABCDEFEXTRA AKIA_SHORT";
        let redacted_iam = redact_sensitive_text(iam_line);
        assert_eq!(
            redacted_iam,
            "keys: [REDACTED_KEY] [REDACTED_KEY] [REDACTED_KEY] [REDACTED_KEY] notkey: AKIA1234567890ABCDEFEXTRA AKIA_SHORT"
        );
        assert_eq!(redact_sensitive_text(&redacted_iam), redacted_iam);

        // 5. BeRead S3 pairing keys (standalone and inside beread:// deep link)
        let pairing = "Imported bereadsync1:eyJ2ZXJzaW9uIjoxLCJzZWNyZXQiOiJ4In0_-+/= from beread://sync?key=bereadsync1:YWJjMTIz_+/=-";
        let redacted_pairing = redact_sensitive_text(pairing);
        assert!(!redacted_pairing.contains("eyJ2ZXJzaW9u"));
        assert!(!redacted_pairing.contains("YWJjMTIz"));
        assert_eq!(
            redacted_pairing,
            "Imported [REDACTED_SYNC_KEY] from beread://sync?key=[REDACTED_SYNC_KEY]"
        );
        assert_eq!(redact_sensitive_text(&redacted_pairing), redacted_pairing);
        assert_eq!(redact_log_message(pairing), redacted_pairing);

        // 6. BeRead S3 Sync v2 pairing keys (bereadsync2:), E2EE recovery keys (BRK2-...), and E2EE JSON/KV fields
        let pairing_v2 = "Imported bereadsync2:eyJ2ZXJzaW9uIjoyLCJlbmNyeXB0aW9uTW9kZSI6ImUyZWUifQ_- and BeReadSync2:YWJjNDU2 from beread://sync?key=bereadsync2:ZGVmNzg5_+/=-";
        let redacted_pairing_v2 = redact_sensitive_text(pairing_v2);
        assert!(!redacted_pairing_v2.contains("eyJ2ZXJzaW9u"));
        assert!(!redacted_pairing_v2.contains("YWJjNDU2"));
        assert!(!redacted_pairing_v2.contains("ZGVmNzg5"));
        assert_eq!(
            redacted_pairing_v2,
            "Imported [REDACTED_SYNC_KEY] and [REDACTED_SYNC_KEY] from beread://sync?key=[REDACTED_SYNC_KEY]"
        );
        assert_eq!(redact_sensitive_text(&redacted_pairing_v2), redacted_pairing_v2);

        let recovery_line = "Saved BRK2-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ and spaced bRk2 -- abcd efgh ijkl mnop qrst uvwx yz23 4567 abcd efgh ijkl mnop qrst and short BRK2-1234567890 nonbound xBRK2-ABCD-EFGH-JKLM-NPQR-STUV";
        let redacted_recovery = redact_sensitive_text(recovery_line);
        assert!(!redacted_recovery.contains("BRK2-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ"));
        assert!(!redacted_recovery.contains("efgh ijkl"));
        assert_eq!(
            redacted_recovery,
            "Saved [REDACTED_RECOVERY_KEY] and spaced [REDACTED_RECOVERY_KEY] and short BRK2-1234567890 nonbound xBRK2-ABCD-EFGH-JKLM-NPQR-STUV"
        );
        assert_eq!(redact_sensitive_text(&redacted_recovery), redacted_recovery);

        let json_e2ee = r#"{"e2ee_passphrase":"pp1","e2eePassphrase":"pp2","current_passphrase":"cp1","currentPassphrase":"cp2","new_passphrase":"np1","newPassphrase":"np2","recovery_key":"rk1","recoveryKey":"rk2","e2ee_recovery_key":"erk1","e2eeRecoveryKey":"erk2","wrapped_vmk_b64":"wv1","wrappedVmkB64":"wv2","generated_recovery_key":"grk1","generatedRecoveryKey":"grk2","encryptionMode":"e2ee"}"#;
        let redacted_json_e2ee = redact_sensitive_text(json_e2ee);
        for leaked in [
            "\"pp1\"", "\"pp2\"", "\"cp1\"", "\"cp2\"", "\"np1\"", "\"np2\"", "\"rk1\"",
            "\"rk2\"", "\"erk1\"", "\"erk2\"", "\"wv1\"", "\"wv2\"", "\"grk1\"", "\"grk2\"",
        ] {
            assert!(
                !redacted_json_e2ee.contains(leaked),
                "expected {leaked} redacted in {redacted_json_e2ee}"
            );
        }
        assert!(redacted_json_e2ee.contains(r#""encryptionMode":"e2ee""#));
        assert!(redacted_json_e2ee.contains(r#""e2eePassphrase":"[REDACTED]""#));
        assert!(redacted_json_e2ee.contains(r#""wrappedVmkB64":"[REDACTED]""#));
        assert!(redacted_json_e2ee.contains(r#""generatedRecoveryKey":"[REDACTED]""#));
        assert_eq!(redact_sensitive_text(&redacted_json_e2ee), redacted_json_e2ee);

        let kv_e2ee = "e2ee_passphrase=kvpp1 e2eePassphrase=kvpp2 current_passphrase=kvcp1 new_passphrase=kvnp1 recovery_key=kvrk1 e2ee_recovery_key=kverk1 wrapped_vmk_b64=kvwv1 generated_recovery_key=kvgrk1 mode=e2ee";
        let redacted_kv_e2ee = redact_sensitive_text(kv_e2ee);
        for leaked in [
            "kvpp1", "kvpp2", "kvcp1", "kvnp1", "kvrk1", "kverk1", "kvwv1", "kvgrk1",
        ] {
            assert!(
                !redacted_kv_e2ee.contains(leaked),
                "expected {leaked} redacted in {redacted_kv_e2ee}"
            );
        }
        assert!(redacted_kv_e2ee.contains("mode=e2ee"));
        assert_eq!(redact_sensitive_text(&redacted_kv_e2ee), redacted_kv_e2ee);
    }
}
