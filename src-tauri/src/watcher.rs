//! Debounced filesystem watcher with self-write SHA-256 suppression.
//!
//! Uses `notify` (FSEvents on macOS) with a 180ms sliding debounce window and a
//! 600ms maximum wait cap to coalesce bursts of writes before checking the
//! `SuppressionRegistry` and emitting `vault:file-changed`.

use crate::fs::{
    normalize_rel_path, parse_icloud_placeholder, sha256_hex, should_skip_entry_name,
    system_time_to_ms, VaultState,
};
use crate::CommandError;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs as std_fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{mpsc, oneshot};

const SUPPRESSION_TTL: Duration = Duration::from_millis(2000);
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(180);
const MAX_DEBOUNCE_WAIT: Duration = Duration::from_millis(600);

pub const VAULT_FILE_CHANGED_EVENT: &str = "vault:file-changed";
pub const SCRATCH_VAULT_ROOT: &str = "__scratch__";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangedOnDisk {
    pub kind: String, // "modified" | "deleted" | "icloud_placeholder"
    pub vault_root: Option<String>,
    pub path: String,
    pub rel_path: String,
    pub sha256: Option<String>,
    pub modified_ms: Option<u64>,
    pub byte_len: Option<usize>,
}

#[derive(Debug, Clone)]
struct SuppressionEntry {
    content_sha256: String,
    expires_at: Instant,
}

/// Thread-safe registry of the latest self-write digest per canonical path.
#[derive(Clone, Default)]
pub struct SuppressionRegistry {
    entries: Arc<Mutex<HashMap<PathBuf, SuppressionEntry>>>,
}

fn canonicalize_suppression_key(path: &Path) -> PathBuf {
    if let Ok(canon) = std_fs::canonicalize(path) {
        return canon;
    }
    if let (Some(parent), Some(file_name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = std_fs::canonicalize(parent) {
            return canon_parent.join(file_name);
        }
    }
    path.to_path_buf()
}

impl SuppressionRegistry {
    /// Registers a pending/completed self-write digest with a 2s lease window.
    pub fn register(&self, path: &Path, content_sha256: String) {
        self.register_with_ttl(path, content_sha256, SUPPRESSION_TTL);
    }

    pub fn register_with_ttl(&self, path: &Path, content_sha256: String, ttl: Duration) {
        let expires_at = Instant::now() + ttl;
        let key = canonicalize_suppression_key(path);

        if let Ok(mut map) = self.entries.lock() {
            // Keep only the single latest self-write digest for this path so an
            // external revert back to an older self-written digest within the TTL
            // window is never falsely suppressed.
            map.insert(
                key,
                SuppressionEntry {
                    content_sha256,
                    expires_at,
                },
            );
        }
    }

    /// Returns `true` if `path` currently has an unexpired self-write lease.
    /// Avoids filesystem calls when no leases are active.
    pub fn has_active_lease(&self, path: &Path) -> bool {
        let now = Instant::now();
        {
            let Ok(mut map) = self.entries.lock() else {
                return false;
            };
            if map.is_empty() {
                return false;
            }
            map.retain(|_, entry| entry.expires_at > now);
            if map.is_empty() {
                return false;
            }
            if map.contains_key(path) {
                return true;
            }
        }
        let key = canonicalize_suppression_key(path);
        if key == path {
            return false;
        }
        if let Ok(mut map) = self.entries.lock() {
            if let Some(entry) = map.get(&key) {
                if entry.expires_at > now {
                    return true;
                }
                map.remove(&key);
            }
        }
        false
    }

    /// Returns `true` if the registry currently has at least one unexpired lease
    /// for any path. Prunes expired entries and avoids any filesystem calls.
    #[allow(dead_code)]
    pub fn has_any_active_leases(&self) -> bool {
        let now = Instant::now();
        let Ok(mut map) = self.entries.lock() else {
            return false;
        };
        if map.is_empty() {
            return false;
        }
        map.retain(|_, entry| entry.expires_at > now);
        !map.is_empty()
    }

    fn consume_for_key(
        map: &mut HashMap<PathBuf, SuppressionEntry>,
        key: &Path,
        current_sha256: &str,
        now: Instant,
    ) -> Option<bool> {
        let entry = map.get(key)?;
        if entry.expires_at <= now {
            map.remove(key);
            return None;
        }
        if entry.content_sha256 == current_sha256 {
            // Keep the latest self-write digest active until `expires_at` so
            // multi-burst FSEvents with identical SHA-256 stay suppressed.
            Some(true)
        } else {
            // A non-matching digest means an external write landed on disk; drop
            // the self-write lease immediately so subsequent external writes are
            // never suppressed.
            map.remove(key);
            Some(false)
        }
    }

    /// Returns `true` if `(path, sha256)` matches an unexpired self-write lease
    /// recently registered by BeRead itself.
    pub fn check_and_consume(&self, path: &Path, current_sha256: &str) -> bool {
        let now = Instant::now();
        {
            let Ok(mut map) = self.entries.lock() else {
                return false;
            };
            if map.is_empty() {
                return false;
            }
            if let Some(matched) = Self::consume_for_key(&mut map, path, current_sha256, now) {
                return matched;
            }
        }

        let key = canonicalize_suppression_key(path);
        if key == path {
            return false;
        }
        if let Ok(mut map) = self.entries.lock() {
            if let Some(matched) = Self::consume_for_key(&mut map, &key, current_sha256, now) {
                return matched;
            }
        }
        false
    }
}

struct ActiveWatcher {
    root: PathBuf,
    _watcher: RecommendedWatcher,
    stop_tx: Option<oneshot::Sender<()>>,
}

impl ActiveWatcher {
    fn is_alive(&self) -> bool {
        self.stop_tx
            .as_ref()
            .map(|tx| !tx.is_closed())
            .unwrap_or(false)
    }
}

impl Drop for ActiveWatcher {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

struct ActiveExternalWatcher {
    watched_dirs: HashSet<PathBuf>,
    watched_files: Arc<RwLock<HashSet<PathBuf>>>,
    _watcher: RecommendedWatcher,
    stop_tx: Option<oneshot::Sender<()>>,
}

impl ActiveExternalWatcher {
    fn is_alive(&self) -> bool {
        self.stop_tx
            .as_ref()
            .map(|tx| !tx.is_closed())
            .unwrap_or(false)
    }
}

impl Drop for ActiveExternalWatcher {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Manages the active Vault directory watcher and independent external loose-file watcher.
#[derive(Default)]
pub struct WatcherManager {
    active: Mutex<Option<ActiveWatcher>>,
    external: Mutex<Option<ActiveExternalWatcher>>,
}

impl WatcherManager {
    pub fn start(
        &self,
        app: AppHandle,
        root: PathBuf,
        suppression: SuppressionRegistry,
    ) -> Result<(), CommandError> {
        // Fast path: if already actively watching this exact canonical path,
        // return without canonicalizing or rebuilding the watcher.
        {
            let guard = self
                .active
                .lock()
                .map_err(|_| CommandError::new("LOCK_POISONED", "Watcher lock poisoned"))?;
            if let Some(existing) = guard.as_ref() {
                if existing.is_alive() && existing.root == root {
                    return Ok(());
                }
            }
        }

        let canon_root = std_fs::canonicalize(&root).map_err(|e| {
            log::warn!("Watcher start failed: canonicalize error: {e}");
            CommandError::io("Failed to resolve watched directory", e)
        })?;
        if !canon_root.is_dir() {
            log::warn!("Watcher start failed: target path is not a directory");
            return Err(CommandError::new(
                "NOT_A_DIRECTORY",
                format!("Watch path is not a directory: {}", canon_root.display()),
            ));
        }

        {
            let guard = self
                .active
                .lock()
                .map_err(|_| CommandError::new("LOCK_POISONED", "Watcher lock poisoned"))?;
            if let Some(existing) = guard.as_ref() {
                if existing.is_alive() && existing.root == canon_root {
                    return Ok(());
                }
            }
        }

        let (event_tx, event_rx) = mpsc::unbounded_channel::<PathBuf>();
        let cb_root = canon_root.clone();

        let mut watcher = RecommendedWatcher::new(
            move |res: Result<Event, notify::Error>| match res {
                Ok(event) => {
                    for path in event.paths {
                        if should_ignore_watched_path(&cb_root, &path) {
                            continue;
                        }
                        let _ = event_tx.send(path);
                    }
                }
                Err(e) => {
                    log::warn!("Filesystem watcher error: {e}");
                }
            },
            Config::default(),
        )
        .map_err(|e| {
            log::error!("Failed to create filesystem watcher: {e}");
            CommandError::new("WATCHER_ERROR", format!("Failed to create watcher: {e}"))
        })?;

        watcher
            .watch(&canon_root, RecursiveMode::Recursive)
            .map_err(|e| {
                log::error!("Failed to watch vault directory: {e}");
                CommandError::new("WATCHER_ERROR", format!("Failed to watch vault: {e}"))
            })?;

        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let mut guard = self
            .active
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Watcher lock poisoned"))?;
        if let Some(existing) = guard.as_ref() {
            if existing.is_alive() && existing.root == canon_root {
                return Ok(());
            }
        }
        tauri::async_runtime::spawn(run_debouncer_loop(
            app,
            canon_root.clone(),
            suppression,
            event_rx,
            stop_rx,
        ));
        // Replacing the previous ActiveWatcher drops it (sending stop_tx) only after the new watcher succeeded.
        let prev = guard.replace(ActiveWatcher {
            root: canon_root,
            _watcher: watcher,
            stop_tx: Some(stop_tx),
        });
        drop(prev);

        log::info!("Filesystem watcher started");
        Ok(())
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.active.lock() {
            if guard.take().is_some() {
                log::info!("Filesystem watcher stopped");
            }
        }
    }

    pub fn stop_external(&self) {
        if let Ok(mut guard) = self.external.lock() {
            if guard.take().is_some() {
                log::info!("External filesystem watcher stopped");
            }
        }
    }

    pub fn stop_all(&self) {
        self.stop();
        self.stop_external();
    }

    /// Watches unique parent directories of authorized external files using
    /// `RecursiveMode::NonRecursive` without interfering with the active vault watcher.
    pub fn watch_external(
        &self,
        app: AppHandle,
        external: crate::fs::ExternalFileRegistry,
        suppression: SuppressionRegistry,
        paths: Vec<String>,
    ) -> Result<(), CommandError> {
        let mut target_files: HashSet<PathBuf> = HashSet::new();
        for raw in paths {
            if let Ok(canon) = external.resolve_authorized_file(&raw) {
                target_files.insert(canon);
            }
        }

        let mut parent_dirs: HashSet<PathBuf> = HashSet::new();
        for file in &target_files {
            if let Some(parent) = file.parent() {
                if let Ok(canon_parent) = std_fs::canonicalize(parent) {
                    if canon_parent.is_dir() {
                        parent_dirs.insert(canon_parent);
                    }
                }
            }
        }

        if target_files.is_empty() || parent_dirs.is_empty() {
            self.stop_external();
            return Ok(());
        }

        {
            let guard = self.external.lock().map_err(|_| {
                CommandError::new("LOCK_POISONED", "External watcher lock poisoned")
            })?;
            if let Some(existing) = guard.as_ref() {
                if existing.is_alive() && existing.watched_dirs == parent_dirs {
                    if let Ok(mut files_guard) = existing.watched_files.write() {
                        *files_guard = target_files;
                        return Ok(());
                    }
                }
            }
        }

        let watched_files = Arc::new(RwLock::new(target_files));
        let (event_tx, event_rx) = mpsc::unbounded_channel::<PathBuf>();
        let cb_watched = Arc::clone(&watched_files);
        let cb_external = external.clone();

        let mut notify_watcher = RecommendedWatcher::new(
            move |res: Result<Event, notify::Error>| match res {
                Ok(event) => {
                    for path in event.paths {
                        if let Some(matched) =
                            filter_external_event_path(&path, &cb_watched, &cb_external)
                        {
                            let _ = event_tx.send(matched);
                        }
                    }
                }
                Err(e) => {
                    log::warn!("External filesystem watcher error: {e}");
                }
            },
            Config::default(),
        )
        .map_err(|e| {
            log::error!("Failed to create external filesystem watcher: {e}");
            CommandError::new(
                "WATCHER_ERROR",
                format!("Failed to create external watcher: {e}"),
            )
        })?;

        for dir in &parent_dirs {
            notify_watcher
                .watch(dir, RecursiveMode::NonRecursive)
                .map_err(|e| {
                    log::error!(
                        "Failed to watch external file parent directory {}: {e}",
                        dir.display()
                    );
                    CommandError::new(
                        "WATCHER_ERROR",
                        format!("Failed to watch external directory: {e}"),
                    )
                })?;
        }

        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let mut guard = self
            .external
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "External watcher lock poisoned"))?;

        tauri::async_runtime::spawn(run_external_debouncer_loop(
            app,
            Arc::clone(&watched_files),
            external,
            suppression,
            event_rx,
            stop_rx,
        ));

        let prev = guard.replace(ActiveExternalWatcher {
            watched_dirs: parent_dirs,
            watched_files,
            _watcher: notify_watcher,
            stop_tx: Some(stop_tx),
        });
        drop(prev);

        log::info!("External filesystem watcher started");
        Ok(())
    }
}

struct PendingChange {
    first_seen: Instant,
    last_seen: Instant,
}

fn should_ignore_watched_path(root: &Path, path: &Path) -> bool {
    let rel = path.strip_prefix(root).unwrap_or(path);
    let mut comps = rel.components().peekable();
    while let Some(comp) = comps.next() {
        if let Component::Normal(part) = comp {
            let name = part.to_string_lossy();
            if should_skip_entry_name(&name) {
                return true;
            }
            if name.starts_with('.') {
                let is_last = comps.peek().is_none();
                if !(is_last && parse_icloud_placeholder(&name).is_some()) {
                    return true;
                }
            }
        }
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if name.ends_with(".tmp")
            || name.ends_with(".swp")
            || name.ends_with('~')
            || (name.starts_with(".tmp") && !name.ends_with(".icloud"))
        {
            return true;
        }
    }
    false
}

async fn run_debouncer_loop(
    app: AppHandle,
    root: PathBuf,
    suppression: SuppressionRegistry,
    mut event_rx: mpsc::UnboundedReceiver<PathBuf>,
    mut stop_rx: oneshot::Receiver<()>,
) {
    let mut pending: HashMap<PathBuf, PendingChange> = HashMap::new();

    loop {
        let next_deadline = pending
            .values()
            .map(|entry| {
                let debounce_at = entry.last_seen + DEBOUNCE_WINDOW;
                let max_at = entry.first_seen + MAX_DEBOUNCE_WAIT;
                debounce_at.min(max_at)
            })
            .min();

        tokio::select! {
            _ = &mut stop_rx => {
                break;
            }
            maybe_path = event_rx.recv() => {
                match maybe_path {
                    Some(first_path) => {
                        let now = Instant::now();
                        if !should_ignore_watched_path(&root, &first_path) {
                            pending
                                .entry(first_path)
                                .and_modify(|e| e.last_seen = now)
                                .or_insert(PendingChange {
                                    first_seen: now,
                                    last_seen: now,
                                });
                        }
                        while let Ok(extra) = event_rx.try_recv() {
                            if should_ignore_watched_path(&root, &extra) {
                                continue;
                            }
                            pending
                                .entry(extra)
                                .and_modify(|e| e.last_seen = now)
                                .or_insert(PendingChange {
                                    first_seen: now,
                                    last_seen: now,
                                });
                        }
                    }
                    None => break,
                }
            }
            _ = async {
                if let Some(deadline) = next_deadline {
                    tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                let now = Instant::now();
                let ready: Vec<PathBuf> = pending
                    .iter()
                    .filter_map(|(path, entry)| {
                        let ready_at = (entry.last_seen + DEBOUNCE_WINDOW)
                            .min(entry.first_seen + MAX_DEBOUNCE_WAIT);
                        if now >= ready_at {
                            Some(path.clone())
                        } else {
                            None
                        }
                    })
                    .collect();

                for path in &ready {
                    pending.remove(path);
                }

                if !ready.is_empty() {
                    let root_clone = root.clone();
                    let suppression_clone = suppression.clone();
                    let events = tokio::task::spawn_blocking(move || {
                        ready
                            .into_iter()
                            .filter_map(|path| {
                                evaluate_debounced_change(
                                    &root_clone,
                                    &suppression_clone,
                                    &path,
                                )
                            })
                            .collect::<Vec<FileChangedOnDisk>>()
                    })
                    .await
                    .unwrap_or_default();

                    if !matches!(stop_rx.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
                        break;
                    }

                    if !events.is_empty() {
                        let _ = app.emit(VAULT_FILE_CHANGED_EVENT, events);
                    }
                }
            }
        }
    }
}

fn evaluate_debounced_change(
    root: &Path,
    suppression: &SuppressionRegistry,
    path: &Path,
) -> Option<FileChangedOnDisk> {
    let rel_path = normalize_rel_path(root, path);
    let meta = match std_fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Some(FileChangedOnDisk {
                kind: "deleted".to_string(),
                vault_root: Some(root.to_string_lossy().into_owned()),
                path: path.to_string_lossy().into_owned(),
                rel_path,
                sha256: None,
                modified_ms: None,
                byte_len: None,
            });
        }
        Err(e) => {
            log::debug!(
                "watcher: ignoring non-NotFound metadata error on '{}': {e}",
                rel_path
            );
            return None;
        }
    };

    if meta.is_dir() {
        return None;
    }

    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if parse_icloud_placeholder(name).is_some() {
            return Some(FileChangedOnDisk {
                kind: "icloud_placeholder".to_string(),
                vault_root: Some(root.to_string_lossy().into_owned()),
                path: path.to_string_lossy().into_owned(),
                rel_path,
                sha256: None,
                modified_ms: None,
                byte_len: None,
            });
        }
    }

    let (sha256, byte_len) = if suppression.has_active_lease(path) {
        let bytes = match std_fs::read(path) {
            Ok(b) => b,
            Err(_) => return None,
        };
        let digest = sha256_hex(&bytes);
        if suppression.check_and_consume(path, &digest) {
            return None;
        }
        (Some(digest), Some(bytes.len()))
    } else {
        (None, usize::try_from(meta.len()).ok())
    };

    let modified_ms = meta.modified().ok().and_then(system_time_to_ms);

    Some(FileChangedOnDisk {
        kind: "modified".to_string(),
        vault_root: Some(root.to_string_lossy().into_owned()),
        path: path.to_string_lossy().into_owned(),
        rel_path,
        sha256,
        modified_ms,
        byte_len,
    })
}

fn filter_external_event_path(
    raw_path: &Path,
    watched_files: &RwLock<HashSet<PathBuf>>,
    external: &crate::fs::ExternalFileRegistry,
) -> Option<PathBuf> {
    let canon = canonicalize_suppression_key(raw_path);
    let watched = watched_files.read().ok()?;
    if watched.contains(&canon) && external.is_authorized(&canon) {
        return Some(canon);
    }
    if let Some(name) = canon.file_name().and_then(|n| n.to_str()) {
        if let Some(logical) = parse_icloud_placeholder(name) {
            let logical_path = canon.with_file_name(logical);
            if watched.contains(&logical_path) && external.is_authorized(&logical_path) {
                return Some(canon);
            }
        }
    }
    None
}

async fn run_external_debouncer_loop(
    app: AppHandle,
    watched_files: Arc<RwLock<HashSet<PathBuf>>>,
    external: crate::fs::ExternalFileRegistry,
    suppression: SuppressionRegistry,
    mut event_rx: mpsc::UnboundedReceiver<PathBuf>,
    mut stop_rx: oneshot::Receiver<()>,
) {
    let mut pending: HashMap<PathBuf, PendingChange> = HashMap::new();

    loop {
        let next_deadline = pending
            .values()
            .map(|entry| {
                let debounce_at = entry.last_seen + DEBOUNCE_WINDOW;
                let max_at = entry.first_seen + MAX_DEBOUNCE_WAIT;
                debounce_at.min(max_at)
            })
            .min();

        tokio::select! {
            _ = &mut stop_rx => {
                break;
            }
            maybe_path = event_rx.recv() => {
                match maybe_path {
                    Some(first_path) => {
                        let now = Instant::now();
                        pending
                            .entry(first_path)
                            .and_modify(|e| e.last_seen = now)
                            .or_insert(PendingChange {
                                first_seen: now,
                                last_seen: now,
                            });
                        while let Ok(extra) = event_rx.try_recv() {
                            pending
                                .entry(extra)
                                .and_modify(|e| e.last_seen = now)
                                .or_insert(PendingChange {
                                    first_seen: now,
                                    last_seen: now,
                                });
                        }
                    }
                    None => break,
                }
            }
            _ = async {
                if let Some(deadline) = next_deadline {
                    tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                let now = Instant::now();
                let ready: Vec<PathBuf> = pending
                    .iter()
                    .filter_map(|(path, entry)| {
                        let ready_at = (entry.last_seen + DEBOUNCE_WINDOW)
                            .min(entry.first_seen + MAX_DEBOUNCE_WAIT);
                        if now >= ready_at {
                            Some(path.clone())
                        } else {
                            None
                        }
                    })
                    .collect();

                for path in &ready {
                    pending.remove(path);
                }

                if !ready.is_empty() {
                    let watched_clone = Arc::clone(&watched_files);
                    let external_clone = external.clone();
                    let suppression_clone = suppression.clone();
                    let events = tokio::task::spawn_blocking(move || {
                        ready
                            .into_iter()
                            .filter_map(|path| {
                                let matched = filter_external_event_path(
                                    &path,
                                    &watched_clone,
                                    &external_clone,
                                )?;
                                evaluate_external_debounced_change(&suppression_clone, &matched)
                            })
                            .collect::<Vec<FileChangedOnDisk>>()
                    })
                    .await
                    .unwrap_or_default();

                    if !matches!(stop_rx.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
                        break;
                    }

                    if !events.is_empty() {
                        let _ = app.emit(VAULT_FILE_CHANGED_EVENT, events);
                    }
                }
            }
        }
    }
}

fn evaluate_external_debounced_change(
    suppression: &SuppressionRegistry,
    path: &Path,
) -> Option<FileChangedOnDisk> {
    let rel_path = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());

    let meta = match std_fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Some(FileChangedOnDisk {
                kind: "deleted".to_string(),
                vault_root: Some(SCRATCH_VAULT_ROOT.to_string()),
                path: path.to_string_lossy().into_owned(),
                rel_path,
                sha256: None,
                modified_ms: None,
                byte_len: None,
            });
        }
        Err(e) => {
            log::debug!(
                "external watcher: ignoring non-NotFound metadata error on '{}': {e}",
                rel_path
            );
            return None;
        }
    };

    if meta.is_dir() {
        return None;
    }

    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if parse_icloud_placeholder(name).is_some() {
            return Some(FileChangedOnDisk {
                kind: "icloud_placeholder".to_string(),
                vault_root: Some(SCRATCH_VAULT_ROOT.to_string()),
                path: path.to_string_lossy().into_owned(),
                rel_path,
                sha256: None,
                modified_ms: None,
                byte_len: None,
            });
        }
    }

    let (sha256, byte_len) = if suppression.has_active_lease(path) {
        let bytes = match std_fs::read(path) {
            Ok(b) => b,
            Err(_) => return None,
        };
        let digest = sha256_hex(&bytes);
        if suppression.check_and_consume(path, &digest) {
            return None;
        }
        (Some(digest), Some(bytes.len()))
    } else {
        (None, usize::try_from(meta.len()).ok())
    };

    let modified_ms = meta.modified().ok().and_then(system_time_to_ms);

    Some(FileChangedOnDisk {
        kind: "modified".to_string(),
        vault_root: Some(SCRATCH_VAULT_ROOT.to_string()),
        path: path.to_string_lossy().into_owned(),
        rel_path,
        sha256,
        modified_ms,
        byte_len,
    })
}

#[tauri::command]
pub fn start_watching(
    path: Option<String>,
    vault: State<'_, VaultState>,
    watcher: State<'_, WatcherManager>,
    suppression: State<'_, SuppressionRegistry>,
    app: AppHandle,
) -> Result<(), CommandError> {
    let target = match path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => vault.get_root().map_err(|e| {
            log::warn!("start_watching failed: {e}");
            e
        })?,
    };
    watcher.start(app, target, suppression.inner().clone())
}

#[tauri::command]
pub fn stop_watching(watcher: State<'_, WatcherManager>) -> Result<(), CommandError> {
    watcher.stop();
    Ok(())
}

#[tauri::command]
pub fn watch_external_files(
    app: AppHandle,
    watcher: State<'_, WatcherManager>,
    external: State<'_, crate::fs::ExternalFileRegistry>,
    suppression: State<'_, SuppressionRegistry>,
    paths: Vec<String>,
) -> Result<(), CommandError> {
    watcher.watch_external(
        app,
        external.inner().clone(),
        suppression.inner().clone(),
        paths,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn suppression_registry_keeps_matching_digest_active_until_expiry() {
        let dir = TempDir::new().unwrap();
        let file = dir.path().join("note.md");
        std_fs::write(&file, "hello").unwrap();

        let reg = SuppressionRegistry::default();
        assert!(!reg.has_active_lease(&file));
        let digest_a = sha256_hex(b"hello");
        reg.register(&file, digest_a.clone());

        assert!(reg.has_active_lease(&file));
        assert!(reg.check_and_consume(&file, &digest_a));
        // Lease stays active until TTL expires so multi-burst FSEvents stay suppressed.
        assert!(reg.has_active_lease(&file));
        assert!(reg.check_and_consume(&file, &digest_a));

        // Second local write B replaces A; an external revert back to A within TTL
        // must NOT be suppressed and must invalidate the lease.
        let digest_b = sha256_hex(b"hello-v2");
        reg.register(&file, digest_b.clone());
        assert!(reg.check_and_consume(&file, &digest_b));
        assert!(!reg.check_and_consume(&file, &digest_a));
        assert!(!reg.has_active_lease(&file));
        assert!(!reg.check_and_consume(&file, &digest_b));

        // Registering a new file not yet on disk canonicalizes via parent directory.
        let pending_file = dir.path().join("brand-new.md");
        let new_digest = sha256_hex(b"new");
        reg.register(&pending_file, new_digest.clone());
        std_fs::write(&pending_file, "new").unwrap();
        let canon_new = std_fs::canonicalize(&pending_file).unwrap();
        assert!(reg.has_active_lease(&canon_new));
        assert!(reg.check_and_consume(&canon_new, &new_digest));
    }

    #[test]
    fn ignores_internal_and_temp_paths() {
        let root = Path::new("/tmp/vault");
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.beread/snapshots/turn1/a.md")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.git/index")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.obsidian/workspace.json")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.vscode/settings.json")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.venv/bin/python")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.cache/index.bin")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/notes/.hidden.md")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.obsidian/.note.md.icloud")
        ));
        assert!(should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/note.md.tmp")
        ));
        assert!(!should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/.note.md.icloud")
        ));
        assert!(!should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/notes/.q3.md.icloud")
        ));
        assert!(!should_ignore_watched_path(
            root,
            Path::new("/tmp/vault/notes/q3.md")
        ));
    }

    #[test]
    fn evaluate_debounced_change_skips_hash_without_lease_and_suppresses_with_lease() {
        let dir = TempDir::new().unwrap();
        let file = dir.path().join("note.md");
        std_fs::write(&file, "hello").unwrap();

        let reg = SuppressionRegistry::default();
        let ev = evaluate_debounced_change(dir.path(), &reg, &file).expect("external modify");
        assert_eq!(ev.kind, "modified");
        assert!(ev.sha256.is_none());
        assert_eq!(ev.byte_len, Some(5));

        let digest = sha256_hex(b"hello");
        reg.register(&file, digest.clone());
        assert!(evaluate_debounced_change(dir.path(), &reg, &file).is_none());
        // Multi-burst identical-SHA event remains suppressed while lease is active.
        assert!(evaluate_debounced_change(dir.path(), &reg, &file).is_none());

        // External write with different content/digest passes through with computed hash.
        std_fs::write(&file, "external").unwrap();
        let external_digest = sha256_hex(b"external");
        let ev2 = evaluate_debounced_change(dir.path(), &reg, &file).expect("mismatched lease");
        assert_eq!(ev2.kind, "modified");
        assert_eq!(ev2.sha256.as_deref(), Some(external_digest.as_str()));
        assert_eq!(ev2.byte_len, Some(8));
    }

    #[test]
    fn evaluate_debounced_change_only_classifies_not_found_as_deleted() {
        let dir = TempDir::new().unwrap();
        let reg = SuppressionRegistry::default();

        // Missing file -> ErrorKind::NotFound -> classified as "deleted".
        let missing = dir.path().join("gone.md");
        let deleted_ev =
            evaluate_debounced_change(dir.path(), &reg, &missing).expect("missing file");
        assert_eq!(deleted_ev.kind, "deleted");
        assert_eq!(deleted_ev.rel_path, "gone.md");

        // Path through a regular file triggers NotADirectory (not NotFound) -> ignored.
        let regular_file = dir.path().join("plain.md");
        std_fs::write(&regular_file, "hello").unwrap();
        let invalid_child = regular_file.join("nested.md");
        assert!(evaluate_debounced_change(dir.path(), &reg, &invalid_child).is_none());
    }

    #[test]
    fn external_watcher_filters_paths_and_emits_scratch_vault_root() {
        let dir = TempDir::new().unwrap();
        let authorized_file = dir.path().join("loose.md");
        let sibling_file = dir.path().join("unregistered.md");
        std_fs::write(&authorized_file, "hello").unwrap();
        std_fs::write(&sibling_file, "other").unwrap();

        let external = crate::fs::ExternalFileRegistry::default();
        let canon_auth = external
            .authorize(authorized_file.to_str().unwrap())
            .unwrap();

        let watched = RwLock::new(HashSet::from([canon_auth.clone()]));
        assert_eq!(
            filter_external_event_path(&authorized_file, &watched, &external),
            Some(canon_auth.clone())
        );
        assert!(filter_external_event_path(&sibling_file, &watched, &external).is_none());

        let suppression = SuppressionRegistry::default();
        let ev = evaluate_external_debounced_change(&suppression, &canon_auth)
            .expect("external change event");
        assert_eq!(ev.kind, "modified");
        assert_eq!(ev.vault_root.as_deref(), Some("__scratch__"));
        assert_eq!(ev.rel_path, "loose.md");

        suppression.register(&canon_auth, sha256_hex(b"hello"));
        assert!(evaluate_external_debounced_change(&suppression, &canon_auth).is_none());

        external
            .unauthorize(authorized_file.to_str().unwrap())
            .unwrap();
        assert!(filter_external_event_path(&authorized_file, &watched, &external).is_none());
    }
}
