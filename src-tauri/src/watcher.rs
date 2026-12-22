//! Debounced filesystem watcher with self-write SHA-256 suppression.
//!
//! Uses `notify` (FSEvents on macOS) with a 180ms sliding debounce window and a
//! 600ms maximum wait cap to coalesce bursts of writes before checking the
//! `SuppressionRegistry` and emitting `vault:file-changed`.

use crate::fs::{
    canonicalize_best_effort, normalize_rel_path, parse_icloud_placeholder, sha256_hex,
    should_skip_entry_name, system_time_to_ms, VaultState,
};
use crate::CommandError;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs as std_fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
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

impl FileChangedOnDisk {
    fn new(
        kind: &str,
        vault_root: String,
        path: String,
        rel_path: String,
        sha256: Option<String>,
        modified_ms: Option<u64>,
        byte_len: Option<usize>,
    ) -> Self {
        Self {
            kind: kind.to_string(),
            vault_root: Some(vault_root),
            path,
            rel_path,
            sha256,
            modified_ms,
            byte_len,
        }
    }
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

impl SuppressionRegistry {
    /// Registers a pending/completed self-write digest with a 2s lease window.
    pub fn register(&self, path: &Path, content_sha256: String) {
        self.register_with_ttl(path, content_sha256, SUPPRESSION_TTL);
    }

    pub fn register_with_ttl(&self, path: &Path, content_sha256: String, ttl: Duration) {
        let expires_at = Instant::now() + ttl;
        let key = canonicalize_best_effort(path);
        if let Ok(mut map) = self.entries.lock() {
            // Keep only the single latest self-write digest so an external revert to an older
            // self-written digest within the TTL window is never falsely suppressed.
            map.insert(key, SuppressionEntry { content_sha256, expires_at });
        }
    }

    fn query_with_canonical_fallback(
        &self,
        path: &Path,
        prune_expired: bool,
        mut probe: impl FnMut(&mut HashMap<PathBuf, SuppressionEntry>, &Path, Instant) -> Option<bool>,
    ) -> bool {
        let now = Instant::now();
        {
            let Ok(mut map) = self.entries.lock() else { return false };
            if map.is_empty() {
                return false;
            }
            if prune_expired {
                map.retain(|_, entry| entry.expires_at > now);
                if map.is_empty() {
                    return false;
                }
            }
            if let Some(res) = probe(&mut map, path, now) {
                return res;
            }
        }
        let key = canonicalize_best_effort(path);
        if key == path {
            return false;
        }
        self.entries
            .lock()
            .ok()
            .and_then(|mut map| probe(&mut map, &key, now))
            .unwrap_or(false)
    }

    /// Returns `true` if `path` currently has an unexpired self-write lease.
    /// Avoids filesystem calls when no leases are active.
    pub fn has_active_lease(&self, path: &Path) -> bool {
        self.query_with_canonical_fallback(path, true, |map, key, now| {
            let entry = map.get(key)?;
            if entry.expires_at > now {
                Some(true)
            } else {
                map.remove(key);
                Some(false)
            }
        })
    }

    /// Returns `true` if `(path, sha256)` matches an unexpired self-write lease
    /// recently registered by BeRead itself.
    pub fn check_and_consume(&self, path: &Path, current_sha256: &str) -> bool {
        self.query_with_canonical_fallback(path, false, |map, key, now| {
            let entry = map.get(key)?;
            if entry.expires_at <= now {
                map.remove(key);
                return None;
            }
            if entry.content_sha256 == current_sha256 {
                // Keep lease active until `expires_at` so multi-burst FSEvents stay suppressed.
                Some(true)
            } else {
                // Non-matching digest means an external write landed; drop the lease immediately.
                map.remove(key);
                Some(false)
            }
        })
    }
}

struct ActiveWatcher<T> {
    state: T,
    _watcher: RecommendedWatcher,
    stop_tx: Option<oneshot::Sender<()>>,
}

impl<T> ActiveWatcher<T> {
    fn is_alive(&self) -> bool {
        self.stop_tx.as_ref().is_some_and(|tx| !tx.is_closed())
    }
}

impl<T> Drop for ActiveWatcher<T> {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

struct ExternalWatchState {
    watched_dirs: HashSet<PathBuf>,
    watched_files: Arc<RwLock<HashSet<PathBuf>>>,
}

/// Manages the active Vault directory watcher and independent external loose-file watcher.
#[derive(Default)]
pub struct WatcherManager {
    active: Mutex<Option<ActiveWatcher<PathBuf>>>,
    external: Mutex<Option<ActiveWatcher<ExternalWatchState>>>,
}

fn lock_watcher<'a, T>(
    mutex: &'a Mutex<Option<ActiveWatcher<T>>>,
    label: &str,
) -> Result<MutexGuard<'a, Option<ActiveWatcher<T>>>, CommandError> {
    mutex
        .lock()
        .map_err(|_| CommandError::new("LOCK_POISONED", format!("{label} lock poisoned")))
}

fn stop_watcher<T>(mutex: &Mutex<Option<ActiveWatcher<T>>>, label: &str) {
    if let Ok(mut guard) = mutex.lock() {
        if guard.take().is_some() {
            log::info!("{label} stopped");
        }
    }
}

impl WatcherManager {
    fn is_watching_active_root(&self, target: &Path) -> Result<bool, CommandError> {
        let guard = lock_watcher(&self.active, "Watcher")?;
        Ok(guard
            .as_ref()
            .is_some_and(|existing| existing.is_alive() && existing.state == target))
    }

    pub fn start(
        &self,
        app: AppHandle,
        root: PathBuf,
        suppression: SuppressionRegistry,
    ) -> Result<(), CommandError> {
        // Fast path: if already actively watching this exact canonical path, skip canonicalize.
        if self.is_watching_active_root(&root)? {
            return Ok(());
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

        if self.is_watching_active_root(&canon_root)? {
            return Ok(());
        }

        let (event_tx, event_rx) = mpsc::unbounded_channel::<PathBuf>();
        let cb_root = canon_root.clone();
        let mut watcher = RecommendedWatcher::new(
            move |res: Result<Event, notify::Error>| match res {
                Ok(event) => {
                    for path in event.paths {
                        if !should_ignore_watched_path(&cb_root, &path) {
                            let _ = event_tx.send(path);
                        }
                    }
                }
                Err(e) => log::warn!("Filesystem watcher error: {e}"),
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
        let mut guard = lock_watcher(&self.active, "Watcher")?;
        if guard
            .as_ref()
            .is_some_and(|existing| existing.is_alive() && existing.state == canon_root)
        {
            return Ok(());
        }
        tauri::async_runtime::spawn(run_debouncer_loop(
            app,
            DebouncerMode::Vault { root: canon_root.clone() },
            suppression,
            event_rx,
            stop_rx,
        ));
        // Replacing previous ActiveWatcher drops it (sending stop_tx) only after new watcher succeeded.
        drop(guard.replace(ActiveWatcher {
            state: canon_root,
            _watcher: watcher,
            stop_tx: Some(stop_tx),
        }));

        log::info!("Filesystem watcher started");
        Ok(())
    }

    pub fn stop(&self) {
        stop_watcher(&self.active, "Filesystem watcher");
    }

    pub fn stop_external(&self) {
        stop_watcher(&self.external, "External filesystem watcher");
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
        let target_files: HashSet<PathBuf> = paths
            .iter()
            .filter_map(|raw| external.resolve_authorized_file(raw).ok())
            .collect();
        let parent_dirs: HashSet<PathBuf> = target_files
            .iter()
            .filter_map(|file| file.parent().and_then(|p| std_fs::canonicalize(p).ok()))
            .filter(|dir| dir.is_dir())
            .collect();

        if target_files.is_empty() || parent_dirs.is_empty() {
            self.stop_external();
            return Ok(());
        }

        {
            let guard = lock_watcher(&self.external, "External watcher")?;
            if let Some(existing) = guard
                .as_ref()
                .filter(|e| e.is_alive() && e.state.watched_dirs == parent_dirs)
            {
                if let Ok(mut files_guard) = existing.state.watched_files.write() {
                    *files_guard = target_files;
                    return Ok(());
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
                Err(e) => log::warn!("External filesystem watcher error: {e}"),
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
        let mut guard = lock_watcher(&self.external, "External watcher")?;
        tauri::async_runtime::spawn(run_debouncer_loop(
            app,
            DebouncerMode::External {
                watched_files: Arc::clone(&watched_files),
                external,
            },
            suppression,
            event_rx,
            stop_rx,
        ));
        drop(guard.replace(ActiveWatcher {
            state: ExternalWatchState {
                watched_dirs: parent_dirs,
                watched_files,
            },
            _watcher: notify_watcher,
            stop_tx: Some(stop_tx),
        }));

        log::info!("External filesystem watcher started");
        Ok(())
    }
}

struct PendingChange {
    first_seen: Instant,
    last_seen: Instant,
}

impl PendingChange {
    fn ready_at(&self) -> Instant {
        (self.last_seen + DEBOUNCE_WINDOW).min(self.first_seen + MAX_DEBOUNCE_WAIT)
    }
}

#[derive(Clone)]
enum DebouncerMode {
    Vault {
        root: PathBuf,
    },
    External {
        watched_files: Arc<RwLock<HashSet<PathBuf>>>,
        external: crate::fs::ExternalFileRegistry,
    },
}

enum EvalTarget<'a> {
    Vault(&'a Path),
    External,
}

impl DebouncerMode {
    fn accepts_pending(&self, path: &Path) -> bool {
        match self {
            Self::Vault { root } => !should_ignore_watched_path(root, path),
            Self::External { .. } => true,
        }
    }

    fn evaluate(&self, suppression: &SuppressionRegistry, path: &Path) -> Option<FileChangedOnDisk> {
        match self {
            Self::Vault { root } => {
                evaluate_debounced_change(EvalTarget::Vault(root), suppression, path)
            }
            Self::External {
                watched_files,
                external,
            } => {
                let matched = filter_external_event_path(path, watched_files, external)?;
                evaluate_debounced_change(EvalTarget::External, suppression, &matched)
            }
        }
    }
}

fn is_atomic_temp_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".tmp")
        || lower.ends_with(".swp")
        || lower.ends_with(".swo")
        || lower.ends_with(".swx")
        || lower.ends_with(".part")
        || lower.ends_with(".crdownload")
        || lower.ends_with('~')
        || lower.contains(".tmp.")
        || lower.contains(".tmp-")
        || (name.starts_with('#') && name.ends_with('#') && name.len() > 2)
        || (lower.starts_with(".tmp") && !lower.ends_with(".icloud"))
}

fn should_ignore_watched_path(root: &Path, path: &Path) -> bool {
    // Strip vault root case-insensitively on macOS APFS so hidden ancestors above `root`
    // never cause valid vault files to be ignored, while `.BeRead` inside `root` is filtered.
    let rel_fallback;
    let rel = match path.strip_prefix(root) {
        Ok(r) => r,
        Err(_) => {
            rel_fallback = PathBuf::from(normalize_rel_path(root, path));
            rel_fallback.as_path()
        }
    };

    let mut comps = rel.components().peekable();
    while let Some(comp) = comps.next() {
        if let Component::Normal(part) = comp {
            let name = part.to_string_lossy();
            if should_skip_entry_name(&name) {
                return true;
            }
            if name.starts_with('.') {
                let is_last = comps.peek().is_none();
                let allowed_icloud = is_last
                    && parse_icloud_placeholder(&name).is_some_and(|logical| {
                        !should_skip_entry_name(&logical) && !is_atomic_temp_filename(&logical)
                    });
                if !allowed_icloud {
                    return true;
                }
            }
        }
    }

    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_atomic_temp_filename)
}

fn filter_external_event_path(
    raw_path: &Path,
    watched_files: &RwLock<HashSet<PathBuf>>,
    external: &crate::fs::ExternalFileRegistry,
) -> Option<PathBuf> {
    let canon = canonicalize_best_effort(raw_path);
    let watched = watched_files.read().ok()?;
    if watched.contains(&canon) && external.is_authorized(&canon) {
        return Some(canon);
    }
    if let Some(logical) = canon
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(parse_icloud_placeholder)
    {
        let logical_path = canon.with_file_name(logical);
        if watched.contains(&logical_path) && external.is_authorized(&logical_path) {
            return Some(canon);
        }
    }
    None
}

async fn run_debouncer_loop(
    app: AppHandle,
    mode: DebouncerMode,
    suppression: SuppressionRegistry,
    mut event_rx: mpsc::UnboundedReceiver<PathBuf>,
    mut stop_rx: oneshot::Receiver<()>,
) {
    let mut pending: HashMap<PathBuf, PendingChange> = HashMap::new();

    loop {
        let next_deadline = pending.values().map(PendingChange::ready_at).min();

        tokio::select! {
            _ = &mut stop_rx => break,
            maybe_path = event_rx.recv() => {
                let Some(first_path) = maybe_path else { break };
                let now = Instant::now();
                for path in std::iter::once(first_path)
                    .chain(std::iter::from_fn(|| event_rx.try_recv().ok()))
                {
                    if mode.accepts_pending(&path) {
                        pending
                            .entry(path)
                            .and_modify(|e| e.last_seen = now)
                            .or_insert(PendingChange { first_seen: now, last_seen: now });
                    }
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
                    .filter_map(|(path, entry)| (now >= entry.ready_at()).then(|| path.clone()))
                    .collect();
                for path in &ready {
                    pending.remove(path);
                }
                if !ready.is_empty() {
                    let mode_clone = mode.clone();
                    let suppression_clone = suppression.clone();
                    let events = tokio::task::spawn_blocking(move || {
                        ready
                            .into_iter()
                            .filter_map(|path| mode_clone.evaluate(&suppression_clone, &path))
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
    target: EvalTarget<'_>,
    suppression: &SuppressionRegistry,
    path: &Path,
) -> Option<FileChangedOnDisk> {
    let (vault_root, rel_path, allow_dir, log_prefix) = match target {
        EvalTarget::Vault(root) => (
            root.to_string_lossy().into_owned(),
            normalize_rel_path(root, path),
            true,
            "watcher",
        ),
        EvalTarget::External => (
            SCRATCH_VAULT_ROOT.to_string(),
            path.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.to_string_lossy().into_owned()),
            false,
            "external watcher",
        ),
    };
    let path_str = path.to_string_lossy().into_owned();

    let meta = match std_fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Some(FileChangedOnDisk::new(
                "deleted", vault_root, path_str, rel_path, None, None, None,
            ));
        }
        Err(e) => {
            log::debug!("{log_prefix}: ignoring non-NotFound metadata error on '{rel_path}': {e}");
            return None;
        }
    };

    if meta.is_dir() {
        return (allow_dir && !rel_path.is_empty()).then(|| {
            FileChangedOnDisk::new(
                "modified",
                vault_root,
                path_str,
                rel_path,
                None,
                meta.modified().ok().and_then(system_time_to_ms),
                None,
            )
        });
    }

    if path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(parse_icloud_placeholder)
        .is_some()
    {
        return Some(FileChangedOnDisk::new(
            "icloud_placeholder",
            vault_root,
            path_str,
            rel_path,
            None,
            None,
            None,
        ));
    }

    let (sha256, byte_len) = if suppression.has_active_lease(path) {
        let bytes = std_fs::read(path).ok()?;
        let digest = sha256_hex(&bytes);
        if suppression.check_and_consume(path, &digest) {
            return None;
        }
        (Some(digest), Some(bytes.len()))
    } else {
        (None, usize::try_from(meta.len()).ok())
    };

    Some(FileChangedOnDisk::new(
        "modified",
        vault_root,
        path_str,
        rel_path,
        sha256,
        meta.modified().ok().and_then(system_time_to_ms),
        byte_len,
    ))
}

fn resolve_watch_target(vault: &VaultState, path: Option<&str>) -> Result<PathBuf, CommandError> {
    let requested = path.map(str::trim).filter(|s| !s.is_empty());
    crate::fs::require_active_vault_root(vault, requested)
}

async fn run_blocking_watcher<F>(f: F) -> Result<(), CommandError>
where
    F: FnOnce() -> Result<(), CommandError> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Blocking watcher task failed: {e}")))?
}

#[tauri::command]
pub async fn start_watching(path: Option<String>, app: AppHandle) -> Result<(), CommandError> {
    run_blocking_watcher(move || {
        let target = resolve_watch_target(app.state::<VaultState>().inner(), path.as_deref())
            .map_err(|e| {
                log::warn!("start_watching failed: {e}");
                e
            })?;
        app.state::<WatcherManager>().start(
            app.clone(),
            target,
            app.state::<SuppressionRegistry>().inner().clone(),
        )
    })
    .await
}

#[tauri::command]
pub async fn stop_watching(app: AppHandle) -> Result<(), CommandError> {
    run_blocking_watcher(move || {
        app.state::<WatcherManager>().stop();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn watch_external_files(app: AppHandle, paths: Vec<String>) -> Result<(), CommandError> {
    run_blocking_watcher(move || {
        app.state::<WatcherManager>().watch_external(
            app.clone(),
            app.state::<crate::fs::ExternalFileRegistry>().inner().clone(),
            app.state::<SuppressionRegistry>().inner().clone(),
            paths,
        )
    })
    .await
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
        let ev = evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &file)
            .expect("external modify");
        assert_eq!(ev.kind, "modified");
        assert!(ev.sha256.is_none());
        assert_eq!(ev.byte_len, Some(5));

        let digest = sha256_hex(b"hello");
        reg.register(&file, digest.clone());
        assert!(evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &file).is_none());
        // Multi-burst identical-SHA event remains suppressed while lease is active.
        assert!(evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &file).is_none());

        // External write with different content/digest passes through with computed hash.
        std_fs::write(&file, "external").unwrap();
        let external_digest = sha256_hex(b"external");
        let ev2 = evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &file)
            .expect("mismatched lease");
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
        let deleted_ev = evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &missing)
            .expect("missing file");
        assert_eq!(deleted_ev.kind, "deleted");
        assert_eq!(deleted_ev.rel_path, "gone.md");

        // Path through a regular file triggers NotADirectory (not NotFound) -> ignored.
        let regular_file = dir.path().join("plain.md");
        std_fs::write(&regular_file, "hello").unwrap();
        let invalid_child = regular_file.join("nested.md");
        assert!(
            evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &invalid_child)
                .is_none()
        );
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
        let ev = evaluate_debounced_change(EvalTarget::External, &suppression, &canon_auth)
            .expect("external change event");
        assert_eq!(ev.kind, "modified");
        assert_eq!(ev.vault_root.as_deref(), Some("__scratch__"));
        assert_eq!(ev.rel_path, "loose.md");

        suppression.register(&canon_auth, sha256_hex(b"hello"));
        assert!(
            evaluate_debounced_change(EvalTarget::External, &suppression, &canon_auth).is_none()
        );

        external
            .unauthorize(authorized_file.to_str().unwrap())
            .unwrap();
        assert!(filter_external_event_path(&authorized_file, &watched, &external).is_none());
    }

    #[test]
    fn evaluate_debounced_change_emits_events_for_empty_directories_and_ignores_vault_root() {
        let dir = TempDir::new().unwrap();
        let reg = SuppressionRegistry::default();

        // Events on the vault root itself should not trigger spurious tree refreshes.
        assert!(
            evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, dir.path()).is_none()
        );

        // Creating an empty directory emits a "modified" event so the tree refreshes.
        let empty_dir = dir.path().join("empty-folder");
        std_fs::create_dir(&empty_dir).unwrap();
        let created_ev = evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &empty_dir)
            .expect("created empty dir");
        assert_eq!(created_ev.kind, "modified");
        assert_eq!(created_ev.rel_path, "empty-folder");
        assert_eq!(
            created_ev.vault_root.as_deref(),
            Some(dir.path().to_string_lossy().as_ref())
        );
        assert!(created_ev.sha256.is_none());
        assert!(created_ev.byte_len.is_none());
        assert!(created_ev.modified_ms.is_some());

        // Nested empty directories emit normalized relative paths.
        let nested_dir = empty_dir.join("nested");
        std_fs::create_dir(&nested_dir).unwrap();
        let nested_ev = evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &nested_dir)
            .expect("nested empty dir");
        assert_eq!(nested_ev.kind, "modified");
        assert_eq!(nested_ev.rel_path, "empty-folder/nested");

        // Removing an empty directory emits a "deleted" event so the tree updates.
        std_fs::remove_dir(&nested_dir).unwrap();
        let removed_nested_ev =
            evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &nested_dir)
                .expect("removed nested dir");
        assert_eq!(removed_nested_ev.kind, "deleted");
        assert_eq!(removed_nested_ev.rel_path, "empty-folder/nested");

        std_fs::remove_dir(&empty_dir).unwrap();
        let removed_ev = evaluate_debounced_change(EvalTarget::Vault(dir.path()), &reg, &empty_dir)
            .expect("removed empty dir");
        assert_eq!(removed_ev.kind, "deleted");
        assert_eq!(removed_ev.rel_path, "empty-folder");
    }

    #[test]
    fn resolve_watch_target_validates_against_active_vault_root() {
        let dir = TempDir::new().unwrap();
        let other_dir = TempDir::new().unwrap();
        let canon = std_fs::canonicalize(dir.path()).unwrap();
        let other_canon = std_fs::canonicalize(other_dir.path()).unwrap();
        let canon_str = canon.to_str().unwrap();
        let other_str = other_canon.to_str().unwrap();

        let vault = VaultState::default();
        assert!(resolve_watch_target(&vault, None).is_err());
        assert!(resolve_watch_target(&vault, Some(canon_str)).is_err());

        vault.set_root(canon.clone()).unwrap();
        assert_eq!(resolve_watch_target(&vault, None).unwrap(), canon);
        assert_eq!(resolve_watch_target(&vault, Some("   ")).unwrap(), canon);
        assert_eq!(resolve_watch_target(&vault, Some(canon_str)).unwrap(), canon);
        assert!(resolve_watch_target(&vault, Some(other_str)).is_err());
    }
}
