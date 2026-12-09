//! Pre-AI-Turn snapshots, block-level structural diffing, and atomic block/turn
//! reversion.

use crate::agent_bridge::{TurnDiffsPayload, AGENT_TURN_DIFFS_EVENT};
use crate::chat_sessions::{clear_dir_contents, compute_dir_usage, StorageUsageInfo};
use crate::fs::{
    atomic_write_bytes, is_markdown_name, normalize_rel_path, require_active_vault_root,
    resolve_vault_path, sha256_hex, should_skip_entry_name, system_time_to_ms, vault_write_guard,
    ExternalFileRegistry, VaultState, WriteResult,
};
use crate::watcher::SuppressionRegistry;
use crate::CommandError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs as std_fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

const MAX_RETAINED_TURNS: usize = 20;
const MAX_SNAPSHOT_FILES: usize = 10_000;
const MAX_SNAPSHOT_FILE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES: usize = 256 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
const MAX_DISK_COPY_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_TRACKED_EXISTING_FILES: usize = 50_000;
const MAX_DISK_SNAPSHOT_TURNS: usize = 20;
const MAX_DISK_SNAPSHOT_AGE_SECS: u64 = 7 * 24 * 3600;
const MAX_DISK_SNAPSHOT_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
const MAX_DIFF_LCS_CELLS: usize = 2_000_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSummary {
    pub turn_id: String,
    pub file_count: usize,
    pub total_bytes: usize,
    pub created_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiffKind {
    Added,
    Modified,
    Removed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BlockType {
    Markdown,
    Html,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockDiff {
    pub block_id: String,
    pub kind: DiffKind,
    pub block_type: BlockType,
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub old_start_byte: usize,
    pub old_end_byte: usize,
    pub new_start_byte: usize,
    pub new_end_byte: usize,
    pub new_start_line: usize,
    pub new_end_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBlockDiffs {
    pub file_path: String,
    pub rel_path: String,
    pub created: bool,
    pub deleted: bool,
    pub blocks: Vec<BlockDiff>,
}

impl FileBlockDiffs {
    fn new(path: &Path, rel_path: String, created: bool, deleted: bool, blocks: Vec<BlockDiff>) -> Self {
        Self {
            file_path: path.to_string_lossy().into_owned(),
            rel_path,
            created,
            deleted,
            blocks,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStatFingerprint {
    size: u64,
    mtime: SystemTime,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

impl FileStatFingerprint {
    fn from_metadata(meta: &std_fs::Metadata) -> Option<Self> {
        let mtime = meta.modified().ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Some(Self {
                size: meta.len(),
                mtime,
                dev: meta.dev(),
                ino: meta.ino(),
                ctime: meta.ctime(),
                ctime_nsec: meta.ctime_nsec(),
            })
        }
        #[cfg(not(unix))]
        {
            Some(Self {
                size: meta.len(),
                mtime,
            })
        }
    }
}

#[derive(Clone)]
struct FileBaseline {
    rel_path: String,
    bytes: Arc<[u8]>,
    stat: Option<FileStatFingerprint>,
}

#[derive(Debug, Clone)]
struct PostTurnFileState {
    existed_before: bool,
    /// Empty string when the file was deleted during the AI turn; otherwise lowercase SHA-256 hex.
    post_turn_sha256: String,
}

struct TurnSnapshot {
    turn_id: String,
    vault_root: PathBuf,
    created_ms: u64,
    warning: Option<String>,
    files: Arc<HashMap<PathBuf, FileBaseline>>,
    existing_files: Arc<HashSet<PathBuf>>,
    existing_dirs: Arc<HashSet<PathBuf>>,
    existing_scan_complete: bool,
    attributed_paths: Option<HashSet<PathBuf>>,
    post_turn_manifest: Option<HashMap<String, PostTurnFileState>>,
    accepted_block_fingerprints: HashSet<String>,
    accepted_whole_files: HashSet<String>,
    cached_diffs: Option<Vec<FileBlockDiffs>>,
}

fn canonicalize_vault_root(vault_root: &Path) -> PathBuf {
    std_fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf())
}

fn is_markdown_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_markdown_name)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TurnSnapshotKey {
    vault_root: PathBuf,
    turn_id: String,
}

impl TurnSnapshotKey {
    fn new(vault_root: &Path, turn_id: &str) -> Self {
        Self {
            vault_root: canonicalize_vault_root(vault_root),
            turn_id: turn_id.to_string(),
        }
    }
}

#[derive(Default)]
struct SnapshotTable {
    order: VecDeque<TurnSnapshotKey>,
    entries: HashMap<TurnSnapshotKey, TurnSnapshot>,
}

fn validate_turn_id(turn_id: &str) -> Result<(), CommandError> {
    if turn_id.is_empty()
        || turn_id == "."
        || turn_id == ".."
        || !turn_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(CommandError::new(
            "INVALID_TURN_ID",
            "turn_id must be a non-empty single-component identifier using only [A-Za-z0-9._-]",
        ));
    }
    Ok(())
}

fn accepted_block_fingerprint(rel_path: &str, block: &BlockDiff) -> String {
    let kind_tag = match block.kind {
        DiffKind::Added => "A",
        DiffKind::Modified => "M",
        DiffKind::Removed => "R",
    };
    let old_hash = block
        .old_text
        .as_deref()
        .map(|s| sha256_hex(s.as_bytes()))
        .unwrap_or_default();
    let new_hash = block
        .new_text
        .as_deref()
        .map(|s| sha256_hex(s.as_bytes()))
        .unwrap_or_default();
    format!(
        "{rel_path}::{kind_tag}:{}:{}:{old_hash}:{new_hash}",
        block.old_start_byte, block.old_end_byte
    )
}

fn is_block_accepted(
    rel_path: &str,
    block: &BlockDiff,
    accepted_fps: &HashSet<String>,
) -> bool {
    accepted_fps.contains(&accepted_block_fingerprint(rel_path, block))
}

enum DiskWorkItem {
    WriteTurn {
        vault_root: PathBuf,
        turn_id: String,
        generation: u64,
    },
    RemoveTurnDirs {
        dirs: Vec<(PathBuf, String)>,
    },
}

struct DiskWriterShared {
    turns: Arc<Mutex<SnapshotTable>>,
    vault_generations: Mutex<HashMap<PathBuf, u64>>,
    pending: (Mutex<usize>, Condvar),
    closing: AtomicBool,
}

impl DiskWriterShared {
    fn decrement_pending(&self) {
        let (lock, cvar) = &self.pending;
        if let Ok(mut count) = lock.lock() {
            *count = count.saturating_sub(1);
            cvar.notify_all();
        }
    }
}

struct DiskWriterWorker {
    tx: mpsc::Sender<DiskWorkItem>,
    handle: Option<thread::JoinHandle<()>>,
}

struct DiskWriterHandle {
    shared: Arc<DiskWriterShared>,
    worker: Mutex<Option<DiskWriterWorker>>,
}

impl DiskWriterHandle {
    fn new(turns: Arc<Mutex<SnapshotTable>>) -> Self {
        Self {
            shared: Arc::new(DiskWriterShared {
                turns,
                vault_generations: Mutex::new(HashMap::new()),
                pending: (Mutex::new(0), Condvar::new()),
                closing: AtomicBool::new(false),
            }),
            worker: Mutex::new(None),
        }
    }

    fn current_generation(&self, vault_root: &Path) -> u64 {
        self.shared
            .vault_generations
            .lock()
            .map(|m| m.get(vault_root).copied().unwrap_or(0))
            .unwrap_or(0)
    }

    fn bump_generation(&self, vault_root: &Path) -> u64 {
        if let Ok(mut map) = self.shared.vault_generations.lock() {
            let entry = map.entry(vault_root.to_path_buf()).or_insert(0);
            *entry = entry.wrapping_add(1);
            *entry
        } else {
            0
        }
    }

    fn enqueue(&self, item: DiskWorkItem) {
        if self.shared.closing.load(Ordering::SeqCst) {
            return;
        }
        {
            let (lock, _) = &self.shared.pending;
            if let Ok(mut count) = lock.lock() {
                *count += 1;
            }
        }
        let sent = {
            let Ok(mut guard) = self.worker.lock() else {
                self.shared.decrement_pending();
                return;
            };
            if guard.is_none() {
                let (tx, rx) = mpsc::channel::<DiskWorkItem>();
                let shared = Arc::clone(&self.shared);
                match thread::Builder::new()
                    .name("beread-snapshot-disk".to_string())
                    .spawn(move || run_disk_writer_loop(shared, rx))
                {
                    Ok(handle) => {
                        *guard = Some(DiskWriterWorker { tx, handle: Some(handle) });
                    }
                    Err(err) => {
                        log::warn!("snapshots: failed to spawn background disk writer: {err}");
                        self.shared.decrement_pending();
                        return;
                    }
                }
            }
            guard.as_ref().map(|w| w.tx.send(item).is_ok()).unwrap_or(false)
        };
        if !sent {
            self.shared.decrement_pending();
        }
    }

    fn flush(&self) {
        let (lock, cvar) = &self.shared.pending;
        if let Ok(mut count) = lock.lock() {
            while *count > 0 {
                match cvar.wait(count) {
                    Ok(next) => count = next,
                    Err(_) => break,
                }
            }
        }
    }
}

impl Drop for DiskWriterHandle {
    fn drop(&mut self) {
        self.shared.closing.store(true, Ordering::SeqCst);
        let worker = self.worker.lock().ok().and_then(|mut g| g.take());
        if let Some(mut w) = worker {
            drop(w.tx);
            if let Some(handle) = w.handle.take() {
                let _ = handle.join();
            }
        }
    }
}

struct PendingGuard<'a>(&'a DiskWriterShared);

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.0.decrement_pending();
    }
}

fn is_non_symlink_dir(path: &Path) -> bool {
    std_fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false)
}

fn ensure_safe_subpath(root: &Path, rel_path: &str, create_parents: bool) -> Option<PathBuf> {
    let rel = Path::new(rel_path);
    let mut comps: Vec<&std::ffi::OsStr> = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(c) => comps.push(c),
            _ => return None,
        }
    }
    if comps.is_empty() {
        return None;
    }
    let mut cursor = root.to_path_buf();
    for &part in &comps[..comps.len() - 1] {
        cursor.push(part);
        if create_parents {
            ensure_safe_dir(&cursor, "snapshot subdirectory").ok()?;
        } else if !is_non_symlink_dir(&cursor) {
            return None;
        }
    }
    cursor.push(comps[comps.len() - 1]);
    if let Ok(meta) = std_fs::symlink_metadata(&cursor) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return None;
        }
    }
    Some(cursor)
}

fn safe_turn_dir_if_exists(vault_root: &Path, turn_id: &str) -> Option<PathBuf> {
    let snapshots_dir = ensure_safe_snapshots_dir(vault_root).ok()??;
    let turn_dir = snapshots_dir.join(turn_id);
    is_non_symlink_dir(&turn_dir).then_some(turn_dir)
}

fn remove_disk_turn_dir(vault_root: &Path, old_turn_id: &str) {
    if let Some(old_dir) = safe_turn_dir_if_exists(vault_root, old_turn_id) {
        let _ = std_fs::remove_dir_all(old_dir);
    }
}

fn is_disk_job_active(
    shared: &DiskWriterShared,
    vault_root: &Path,
    turn_id: &str,
    generation: u64,
) -> bool {
    if shared.closing.load(Ordering::SeqCst) {
        return false;
    }
    let gen_ok = shared
        .vault_generations
        .lock()
        .map(|m| m.get(vault_root).copied().unwrap_or(0) == generation)
        .unwrap_or(false);
    if !gen_ok {
        return false;
    }
    let key = TurnSnapshotKey {
        vault_root: vault_root.to_path_buf(),
        turn_id: turn_id.to_string(),
    };
    shared
        .turns
        .lock()
        .map(|table| table.entries.contains_key(&key))
        .unwrap_or(false)
}

fn turn_ids_for_vault_from_table(turns: &Mutex<SnapshotTable>, vault_root: &Path) -> HashSet<String> {
    let canon = canonicalize_vault_root(vault_root);
    let Ok(table) = turns.lock() else {
        return HashSet::new();
    };
    table
        .entries
        .keys()
        .filter(|k| k.vault_root == canon)
        .map(|k| k.turn_id.clone())
        .collect()
}

fn write_turn_disk_copy_and_prune(
    shared: &DiskWriterShared,
    vault_root: &Path,
    turn_id: &str,
    generation: u64,
) {
    if !is_disk_job_active(shared, vault_root, turn_id, generation) {
        return;
    }

    let files = {
        let key = TurnSnapshotKey {
            vault_root: vault_root.to_path_buf(),
            turn_id: turn_id.to_string(),
        };
        let Ok(table) = shared.turns.lock() else {
            return;
        };
        table.entries.get(&key).map(|s| Arc::clone(&s.files))
    };
    let Some(files) = files else {
        return;
    };

    let snapshots_dir = match ensure_safe_snapshots_dir(vault_root) {
        Ok(Some(dir)) => dir,
        Ok(None) => vault_root.join(".beread").join("snapshots"),
        Err(err) => {
            log::warn!("Snapshot background disk copy skipped for turn {turn_id}: {err}");
            return;
        }
    };
    let snap_dir = snapshots_dir.join(turn_id);
    if let Err(e) = ensure_safe_dir(&snap_dir, "turn snapshot") {
        log::warn!("Snapshot background disk copy skipped for turn {turn_id}: {e}");
        return;
    }
    if !matches!(ensure_safe_snapshots_dir(vault_root), Ok(Some(_))) {
        return;
    }

    let mut md_entries: Vec<(&str, &Arc<[u8]>)> = files
        .iter()
        .filter(|(path, _)| is_markdown_path(path))
        .map(|(_, base)| (base.rel_path.as_str(), &base.bytes))
        .collect();
    md_entries.sort_by(|a, b| a.0.cmp(b.0));

    let mut disk_written_bytes = 0usize;
    let mut write_failures = 0usize;

    for (rel_path, bytes) in md_entries {
        if !is_disk_job_active(shared, vault_root, turn_id, generation) {
            let _ = std_fs::remove_dir_all(&snap_dir);
            return;
        }
        if disk_written_bytes.saturating_add(bytes.len()) > MAX_DISK_COPY_TOTAL_BYTES {
            continue;
        }
        let Some(disk_copy) = ensure_safe_subpath(&snap_dir, rel_path, true) else {
            write_failures += 1;
            continue;
        };
        if std_fs::write(&disk_copy, bytes.as_ref()).is_err() {
            write_failures += 1;
        } else {
            disk_written_bytes += bytes.len();
        }
    }

    if write_failures > 0 {
        log::warn!(
            "Snapshot capture for turn {turn_id} encountered {write_failures} disk copy write failure(s)"
        );
    }

    if !is_disk_job_active(shared, vault_root, turn_id, generation) {
        let _ = std_fs::remove_dir_all(&snap_dir);
        return;
    }

    // Only run full recursive disk pruning when on-disk turn directories exceed
    // `MAX_DISK_SNAPSHOT_TURNS`, avoiding an expensive snapshot-tree walk on every capture.
    match count_disk_snapshot_turn_dirs(vault_root) {
        Ok(dir_count) if dir_count > MAX_DISK_SNAPSHOT_TURNS => {
            let protected = turn_ids_for_vault_from_table(&shared.turns, vault_root);
            if let Err(err) = prune_disk_snapshots(vault_root, Some(&protected)) {
                log::warn!("Snapshot disk pruning failed for turn {turn_id}: {err}");
            }
        }
        Ok(_) => {}
        Err(err) => {
            log::warn!("Snapshot directory count check failed for turn {turn_id}: {err}");
        }
    }
}

fn run_disk_writer_loop(shared: Arc<DiskWriterShared>, rx: mpsc::Receiver<DiskWorkItem>) {
    while let Ok(item) = rx.recv() {
        let _guard = PendingGuard(&shared);
        if shared.closing.load(Ordering::SeqCst) {
            continue;
        }
        match item {
            DiskWorkItem::WriteTurn {
                vault_root,
                turn_id,
                generation,
            } => {
                write_turn_disk_copy_and_prune(&shared, &vault_root, &turn_id, generation);
            }
            DiskWorkItem::RemoveTurnDirs { dirs } => {
                for (vault_root, old_turn_id) in dirs {
                    if shared.closing.load(Ordering::SeqCst) {
                        break;
                    }
                    let key = TurnSnapshotKey {
                        vault_root: vault_root.clone(),
                        turn_id: old_turn_id.clone(),
                    };
                    let still_active = shared
                        .turns
                        .lock()
                        .map(|t| t.entries.contains_key(&key))
                        .unwrap_or(false);
                    if !still_active {
                        remove_disk_turn_dir(&vault_root, &old_turn_id);
                    }
                }
            }
        }
    }
}

/// LRU-bounded store of pre-AI-turn baselines, keyed by `(vault_root, turn_id)`.
#[derive(Clone)]
pub struct SnapshotStore {
    turns: Arc<Mutex<SnapshotTable>>,
    disk_writer: Arc<DiskWriterHandle>,
}

impl Default for SnapshotStore {
    fn default() -> Self {
        let turns = Arc::new(Mutex::new(SnapshotTable::default()));
        let disk_writer = Arc::new(DiskWriterHandle::new(Arc::clone(&turns)));
        Self { turns, disk_writer }
    }
}

impl SnapshotStore {
    pub fn flush_disk_writes(&self) {
        self.disk_writer.flush();
    }

    fn lock_turns(&self) -> Result<std::sync::MutexGuard<'_, SnapshotTable>, CommandError> {
        self.turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))
    }

    fn with_turn_mut<R>(
        &self,
        vault_root: &Path,
        turn_id: &str,
        f: impl FnOnce(&mut TurnSnapshot) -> R,
    ) -> Result<R, CommandError> {
        let key = TurnSnapshotKey {
            vault_root: vault_root.to_path_buf(),
            turn_id: turn_id.to_string(),
        };
        let mut table = self.lock_turns()?;
        let snap = table.entries.get_mut(&key).ok_or_else(|| {
            CommandError::new("SNAPSHOT_NOT_FOUND", format!("Unknown turn snapshot: {turn_id}"))
        })?;
        Ok(f(snap))
    }

    fn try_with_turn_mut(
        &self,
        vault_root: &Path,
        turn_id: &str,
        f: impl FnOnce(&mut TurnSnapshot),
    ) {
        let key = TurnSnapshotKey {
            vault_root: vault_root.to_path_buf(),
            turn_id: turn_id.to_string(),
        };
        if let Ok(mut table) = self.turns.lock() {
            if let Some(snap) = table.entries.get_mut(&key) {
                f(snap);
            }
        }
    }

    fn get_summary(
        &self,
        vault_root: &Path,
        turn_id: &str,
    ) -> Result<Option<SnapshotSummary>, CommandError> {
        let key = TurnSnapshotKey::new(vault_root, turn_id);
        let table = self.lock_turns()?;
        Ok(table.entries.get(&key).map(|t| SnapshotSummary {
            turn_id: t.turn_id.clone(),
            file_count: t.files.len(),
            total_bytes: t.files.values().map(|f| f.bytes.len()).sum(),
            created_ms: t.created_ms,
            warning: t.warning.clone(),
        }))
    }

    fn insert_turn(&self, mut snapshot: TurnSnapshot) {
        snapshot.vault_root = canonicalize_vault_root(&snapshot.vault_root);
        let key = TurnSnapshotKey {
            vault_root: snapshot.vault_root.clone(),
            turn_id: snapshot.turn_id.clone(),
        };
        let mut evicted_dirs = Vec::new();
        if let Ok(mut table) = self.turns.lock() {
            if table.entries.contains_key(&key) {
                table.order.retain(|k| k != &key);
            }
            table.entries.insert(key.clone(), snapshot);
            table.order.push_back(key);
            while table.order.len() > MAX_RETAINED_TURNS {
                if let Some(evicted_key) = table.order.pop_front() {
                    table.entries.remove(&evicted_key);
                    if validate_turn_id(&evicted_key.turn_id).is_ok() {
                        evicted_dirs.push((evicted_key.vault_root, evicted_key.turn_id));
                    }
                }
            }
        }
        if !evicted_dirs.is_empty() {
            self.disk_writer
                .enqueue(DiskWorkItem::RemoveTurnDirs { dirs: evicted_dirs });
        }
    }

    pub fn turn_ids_for_vault(&self, vault_root: &Path) -> HashSet<String> {
        turn_ids_for_vault_from_table(&self.turns, vault_root)
    }

    pub fn clear_vault(&self, vault_root: &Path) -> usize {
        let canon = canonicalize_vault_root(vault_root);
        self.disk_writer.bump_generation(&canon);
        let Ok(mut table) = self.turns.lock() else {
            return 0;
        };
        let before = table.entries.len();
        table.order.retain(|k| k.vault_root != canon);
        table.entries.retain(|k, _| k.vault_root != canon);
        before.saturating_sub(table.entries.len())
    }

    /// Remaps tracked pre-turn baselines and existing-entry sets when a file or folder
    /// inside `vault_root` is moved or renamed from `from_path` to `to_path`.
    ///
    /// If `to_path` collides with a distinct pre-turn baseline in a turn (e.g. a file
    /// deleted during that turn whose path is now reused), that turn's snapshot is
    /// evicted so reverting cannot overwrite or delete the wrong file.
    pub fn remap_entry_paths(&self, vault_root: &Path, from_path: &Path, to_path: &Path) {
        if from_path == to_path {
            return;
        }
        let canon = canonicalize_vault_root(vault_root);
        let has_vault_turns = self
            .turns
            .lock()
            .map(|table| table.entries.keys().any(|k| k.vault_root == canon))
            .unwrap_or(false);
        if !has_vault_turns {
            return;
        }
        self.disk_writer.flush();

        let mut disk_rel_moves: Vec<(PathBuf, String, Vec<(String, String)>)> = Vec::new();
        let mut evicted_turn_dirs: Vec<(PathBuf, String)> = Vec::new();

        if let Ok(mut table) = self.turns.lock() {
            let mut retained_order = VecDeque::with_capacity(table.order.len());
            while let Some(key) = table.order.pop_front() {
                if key.vault_root != canon {
                    retained_order.push_back(key);
                    continue;
                }
                let Some(mut snap) = table.entries.remove(&key) else {
                    continue;
                };

                let mut any_file_match = false;
                let mut has_collision = false;
                for file_key in snap.files.keys() {
                    if let Some(mapped) = remap_path_prefix(file_key, from_path, to_path) {
                        any_file_match = true;
                        if mapped != *file_key && snap.files.contains_key(&mapped) {
                            has_collision = true;
                            break;
                        }
                    }
                }
                let remap_rel = |vault_root: &Path, old_rel: &str| {
                    remap_path_prefix(&vault_root.join(old_rel), from_path, to_path)
                        .map(|mapped| normalize_rel_path(vault_root, &mapped))
                };
                if !has_collision {
                    if let Some(ref manifest) = snap.post_turn_manifest {
                        has_collision = manifest.keys().any(|old_rel| {
                            remap_rel(&snap.vault_root, old_rel)
                                .is_some_and(|next_rel| next_rel != *old_rel && manifest.contains_key(&next_rel))
                        });
                    }
                }

                if has_collision {
                    if validate_turn_id(&snap.turn_id).is_ok() {
                        evicted_turn_dirs.push((snap.vault_root, snap.turn_id));
                    }
                    continue;
                }

                let mut added_ancestor_dirs: HashSet<PathBuf> = HashSet::new();

                if any_file_match {
                    let mut next_files = HashMap::with_capacity(snap.files.len());
                    let mut turn_moves = Vec::new();
                    for (old_key, base) in snap.files.iter() {
                        if let Some(new_key) = remap_path_prefix(old_key, from_path, to_path) {
                            let next_rel = normalize_rel_path(&snap.vault_root, &new_key);
                            if base.rel_path != next_rel {
                                turn_moves.push((base.rel_path.clone(), next_rel.clone()));
                            }
                            collect_vault_ancestors(&snap.vault_root, &new_key, &mut added_ancestor_dirs);
                            next_files.insert(
                                new_key,
                                FileBaseline { rel_path: next_rel, bytes: Arc::clone(&base.bytes), stat: None },
                            );
                        } else {
                            next_files.insert(old_key.clone(), base.clone());
                        }
                    }
                    snap.files = Arc::new(next_files);
                    if !turn_moves.is_empty() {
                        disk_rel_moves.push((snap.vault_root.clone(), snap.turn_id.clone(), turn_moves));
                    }
                }

                if let Some(next_existing) = remap_path_set(
                    &snap.existing_files, from_path, to_path, Some(&snap.vault_root), &mut added_ancestor_dirs,
                ) {
                    snap.existing_files = Arc::new(next_existing);
                }
                if let Some(mut next_dirs) = remap_path_set(
                    &snap.existing_dirs, from_path, to_path, Some(&snap.vault_root), &mut added_ancestor_dirs,
                ) {
                    next_dirs.extend(added_ancestor_dirs);
                    snap.existing_dirs = Arc::new(next_dirs);
                } else if !added_ancestor_dirs.is_empty() {
                    let mut next_dirs = (*snap.existing_dirs).clone();
                    next_dirs.extend(added_ancestor_dirs);
                    snap.existing_dirs = Arc::new(next_dirs);
                }
                let next_attr = snap.attributed_paths.as_ref().and_then(|attributed| {
                    let mut ignored = HashSet::new();
                    remap_path_set(attributed, from_path, to_path, None, &mut ignored)
                });
                if let Some(next_attr) = next_attr {
                    snap.attributed_paths = Some(next_attr);
                }
                let next_manifest = snap.post_turn_manifest.as_ref().map(|manifest| {
                    manifest
                        .iter()
                        .map(|(old_rel, state)| {
                            (
                                remap_rel(&snap.vault_root, old_rel).unwrap_or_else(|| old_rel.clone()),
                                state.clone(),
                            )
                        })
                        .collect()
                });
                if let Some(next_manifest) = next_manifest {
                    snap.post_turn_manifest = Some(next_manifest);
                }
                if !snap.accepted_block_fingerprints.is_empty() {
                    snap.accepted_block_fingerprints = snap
                        .accepted_block_fingerprints
                        .iter()
                        .map(|entry| match entry.split_once("::") {
                            Some((old_rel, rest)) => format!(
                                "{}::{rest}",
                                remap_rel(&snap.vault_root, old_rel).unwrap_or_else(|| old_rel.to_string())
                            ),
                            None => entry.clone(),
                        })
                        .collect();
                }
                if !snap.accepted_whole_files.is_empty() {
                    snap.accepted_whole_files = snap
                        .accepted_whole_files
                        .iter()
                        .map(|old_rel| remap_rel(&snap.vault_root, old_rel).unwrap_or_else(|| old_rel.clone()))
                        .collect();
                }
                snap.cached_diffs = None;

                table.entries.insert(key.clone(), snap);
                retained_order.push_back(key);
            }
            table.order = retained_order;
        }

        for (evicted_vault_root, evicted_turn_id) in evicted_turn_dirs {
            remove_disk_turn_dir(&evicted_vault_root, &evicted_turn_id);
        }

        for (snap_vault_root, turn_id, moves) in disk_rel_moves {
            if validate_turn_id(&turn_id).is_err() {
                continue;
            }
            let Some(turn_dir) = safe_turn_dir_if_exists(&snap_vault_root, &turn_id) else {
                continue;
            };
            for (old_rel, new_rel) in moves {
                if old_rel == new_rel {
                    continue;
                }
                let Some(src_copy) = ensure_safe_subpath(&turn_dir, &old_rel, false) else {
                    continue;
                };
                if !std_fs::symlink_metadata(&src_copy)
                    .map(|m| !m.file_type().is_symlink() && m.is_file())
                    .unwrap_or(false)
                {
                    continue;
                }
                let Some(dst_copy) = ensure_safe_subpath(&turn_dir, &new_rel, true) else {
                    continue;
                };
                if std_fs::rename(&src_copy, &dst_copy).is_ok() {
                    remove_empty_parents_until(&turn_dir, &src_copy, None);
                }
            }
        }
    }
}

fn remap_path_set(
    set: &HashSet<PathBuf>,
    from_path: &Path,
    to_path: &Path,
    ancestor_vault_root: Option<&Path>,
    ancestors: &mut HashSet<PathBuf>,
) -> Option<HashSet<PathBuf>> {
    let mut changed = false;
    let mut next = HashSet::with_capacity(set.len());
    for old_p in set {
        if let Some(new_p) = remap_path_prefix(old_p, from_path, to_path) {
            changed = true;
            if let Some(vr) = ancestor_vault_root {
                collect_vault_ancestors(vr, &new_p, ancestors);
            }
            next.insert(new_p);
        } else {
            next.insert(old_p.clone());
        }
    }
    changed.then_some(next)
}

fn remap_path_prefix(candidate: &Path, from_path: &Path, to_path: &Path) -> Option<PathBuf> {
    if candidate == from_path {
        Some(to_path.to_path_buf())
    } else if let Ok(rel) = candidate.strip_prefix(from_path) {
        Some(to_path.join(rel))
    } else {
        None
    }
}

fn collect_vault_ancestors(vault_root: &Path, target: &Path, dirs: &mut HashSet<PathBuf>) {
    let mut cursor = target.parent();
    while let Some(dir) = cursor {
        if dir == vault_root || !dir.starts_with(vault_root) {
            break;
        }
        dirs.insert(dir.to_path_buf());
        cursor = dir.parent();
    }
}

fn dir_size_and_newest_mtime(dir: &Path) -> (u64, SystemTime) {
    let dir_mtime = std_fs::symlink_metadata(dir)
        .ok()
        .and_then(|m| m.modified().ok())
        .unwrap_or(UNIX_EPOCH);
    let mut total_bytes: u64 = 0;
    let mut newest_file_mtime: Option<SystemTime> = None;
    let mut stack = vec![dir.to_path_buf()];

    while let Some(current) = stack.pop() {
        let Ok(entries) = std_fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std_fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                total_bytes = total_bytes.saturating_add(meta.len());
                if let Ok(mtime) = meta.modified() {
                    if newest_file_mtime.map_or(true, |prev| mtime > prev) {
                        newest_file_mtime = Some(mtime);
                    }
                }
            }
        }
    }

    (total_bytes, newest_file_mtime.unwrap_or(dir_mtime))
}

fn ensure_safe_snapshots_dir(vault_root: &Path) -> Result<Option<PathBuf>, CommandError> {
    let beread_dir = vault_root.join(".beread");
    let snapshots_dir = beread_dir.join("snapshots");
    for (dir, label) in [(&beread_dir, ".beread"), (&snapshots_dir, "snapshots")] {
        let meta = match std_fs::symlink_metadata(dir) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(CommandError::io(&format!("Failed to inspect {label} directory"), e)),
        };
        if meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "UNSAFE_SNAPSHOT_PATH",
                format!("Refusing to access symlinked {label} directory"),
            ));
        }
        if !meta.is_dir() {
            return Ok(None);
        }
    }
    Ok(Some(snapshots_dir))
}

/// Prunes on-disk turn snapshots under `<vault_root>/.beread/snapshots/`.
///
/// Turn subdirectories are kept newest-first up to 20 turns, 7 days age, and 100 MiB
/// cumulative size; turns present in `protected_turn_ids` are never removed.
/// `unsaved-*.md` conflict backups are never automatically deleted.
pub fn prune_disk_snapshots(
    vault_root: &Path,
    protected_turn_ids: Option<&HashSet<String>>,
) -> Result<(), CommandError> {
    prune_disk_snapshots_at(vault_root, protected_turn_ids, SystemTime::now())
}

fn prune_disk_snapshots_at(
    vault_root: &Path,
    protected_turn_ids: Option<&HashSet<String>>,
    now: SystemTime,
) -> Result<(), CommandError> {
    let Some(snapshots_dir) = ensure_safe_snapshots_dir(vault_root)? else {
        return Ok(());
    };

    struct DiskTurnEntry {
        turn_id: String,
        path: PathBuf,
        size_bytes: u64,
        newest_mtime: SystemTime,
    }

    let entries = std_fs::read_dir(&snapshots_dir)
        .map_err(|e| CommandError::io("Failed to read snapshots directory", e))?;

    let mut turn_dirs = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std_fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if meta.is_dir() {
            let (size_bytes, newest_mtime) = dir_size_and_newest_mtime(&path);
            turn_dirs.push(DiskTurnEntry {
                turn_id: name,
                path,
                size_bytes,
                newest_mtime,
            });
        }
    }

    turn_dirs.sort_by(|a, b| {
        b.newest_mtime
            .cmp(&a.newest_mtime)
            .then_with(|| b.turn_id.cmp(&a.turn_id))
    });

    let max_turn_age = Duration::from_secs(MAX_DISK_SNAPSHOT_AGE_SECS);
    let mut kept_turns = 0usize;
    let mut kept_bytes = 0u64;

    for item in turn_dirs {
        let is_protected = protected_turn_ids
            .map(|set| set.contains(&item.turn_id))
            .unwrap_or(false);
        if is_protected {
            kept_turns += 1;
            kept_bytes = kept_bytes.saturating_add(item.size_bytes);
            continue;
        }

        let expired = now
            .duration_since(item.newest_mtime)
            .map(|age| age > max_turn_age)
            .unwrap_or(false);
        let over_count = kept_turns >= MAX_DISK_SNAPSHOT_TURNS;
        let over_size = kept_bytes.saturating_add(item.size_bytes) > MAX_DISK_SNAPSHOT_TOTAL_BYTES;

        if expired || over_count || over_size {
            if let Err(err) = std_fs::remove_dir_all(&item.path) {
                log::warn!(
                    "snapshots: failed to remove pruned turn directory {}: {err}",
                    item.path.display()
                );
            }
        } else {
            kept_turns += 1;
            kept_bytes = kept_bytes.saturating_add(item.size_bytes);
        }
    }

    Ok(())
}

/// Counts non-symlink turn subdirectories directly under `<vault_root>/.beread/snapshots`,
/// stopping once the count exceeds `MAX_DISK_SNAPSHOT_TURNS`.
fn count_disk_snapshot_turn_dirs(vault_root: &Path) -> Result<usize, CommandError> {
    let Some(snapshots_dir) = ensure_safe_snapshots_dir(vault_root)? else {
        return Ok(0);
    };
    let entries = std_fs::read_dir(&snapshots_dir)
        .map_err(|e| CommandError::io("Failed to read snapshots directory", e))?;
    let mut count = 0usize;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            count += 1;
            if count > MAX_DISK_SNAPSHOT_TURNS {
                break;
            }
        }
    }
    Ok(count)
}

fn is_known_binary_extension(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        // Images (excluding svg which is UTF-8 XML text)
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" | "tif" | "tiff"
            | "heic" | "heif" | "ico" | "icns" | "jfif" | "cur" | "psd" | "raw"
            | "cr2" | "nef" | "dng" | "exr" | "hdr"
            // Video & audio
            | "mp4" | "mov" | "webm" | "m4v" | "mkv" | "avi" | "ogv" | "3gp" | "flv" | "wmv"
            | "mp3" | "wav" | "m4a" | "m4b" | "ogg" | "flac" | "aac" | "opus" | "weba"
            | "aiff" | "aif" | "wma" | "mid" | "midi"
            // Documents & ebooks
            | "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods"
            | "odp" | "epub" | "mobi" | "azw3" | "pages" | "numbers" | "key"
            // Archives & disk images
            | "zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar" | "zst" | "lz4"
            | "dmg" | "iso" | "pkg" | "deb" | "rpm" | "msi" | "jar" | "war" | "ear" | "apk" | "ipa"
            // Binaries, executables, libraries, fonts, databases, ML weights
            | "bin" | "exe" | "dll" | "so" | "dylib" | "a" | "o" | "obj" | "class"
            | "pyc" | "pyo" | "wasm" | "node" | "rlib" | "rmeta" | "woff" | "woff2"
            | "ttf" | "otf" | "eot" | "sqlite" | "sqlite3" | "db" | "mdb" | "parquet"
            | "arrow" | "feather" | "h5" | "hdf5" | "npy" | "npz" | "pt" | "pth"
            | "onnx" | "safetensors" | "gguf" | "pkl" | "pickle" | "sketch" | "fig" | "blend" | "ai"
    )
}

fn is_binary_content(bytes: &[u8]) -> bool {
    let prefix = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
    prefix.contains(&0) || std::str::from_utf8(bytes).is_err()
}

#[derive(Clone, Copy)]
struct CaptureLimits {
    max_existing_files: usize,
    max_snapshot_files: usize,
    max_file_bytes: usize,
    max_total_bytes: usize,
}

const DEFAULT_CAPTURE_LIMITS: CaptureLimits = CaptureLimits {
    max_existing_files: MAX_TRACKED_EXISTING_FILES,
    max_snapshot_files: MAX_SNAPSHOT_FILES,
    max_file_bytes: MAX_SNAPSHOT_FILE_BYTES,
    max_total_bytes: MAX_SNAPSHOT_TOTAL_BYTES,
};

struct VaultScanResult {
    existing_files: HashSet<PathBuf>,
    existing_dirs: HashSet<PathBuf>,
    existing_scan_complete: bool,
    capture_md_files: Vec<PathBuf>,
    capture_other_files: Vec<PathBuf>,
    skipped_file_limit: usize,
    scan_had_io_errors: bool,
}

impl VaultScanResult {
    fn is_done(&self, capture_limit: usize) -> bool {
        !self.existing_scan_complete && self.capture_md_files.len() >= capture_limit
    }

    fn mark_io_error(&mut self) {
        self.existing_scan_complete = false;
        self.scan_had_io_errors = true;
    }
}

/// Single-pass vault traversal starting from an already-canonicalized `canon_root`.
/// Symlinks are never followed (preserving sandbox/escape protection without invoking
/// `canonicalize` on every regular file or directory).
fn walk_vault_dir(
    dir: &Path,
    canon_root: &Path,
    existing_limit: usize,
    capture_limit: usize,
    state: &mut VaultScanResult,
) {
    if state.is_done(capture_limit) {
        return;
    }
    let Ok(rd) = std_fs::read_dir(dir) else {
        state.mark_io_error();
        return;
    };
    for item in rd {
        if state.is_done(capture_limit) {
            break;
        }
        let Ok(entry) = item else {
            state.mark_io_error();
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if should_skip_entry_name(&name) || name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            state.mark_io_error();
            continue;
        };
        if ft.is_symlink() || !path.starts_with(canon_root) {
            continue;
        }
        if ft.is_dir() {
            if state.existing_scan_complete {
                state.existing_dirs.insert(path.clone());
            }
            walk_vault_dir(&path, canon_root, existing_limit, capture_limit, state);
        } else if ft.is_file() {
            if state.existing_scan_complete {
                if state.existing_files.len() >= existing_limit {
                    state.existing_scan_complete = false;
                } else {
                    state.existing_files.insert(path.clone());
                }
            }
            if is_known_binary_extension(&name) {
                continue;
            }
            if is_markdown_name(&name) {
                if state.capture_md_files.len() < capture_limit {
                    state.capture_md_files.push(path);
                } else {
                    state.skipped_file_limit += 1;
                }
            } else if state.capture_other_files.len()
                < capture_limit.saturating_sub(state.capture_md_files.len())
            {
                state.capture_other_files.push(path);
            } else {
                state.skipped_file_limit += 1;
            }
        }
    }
}

fn scan_vault_for_capture(
    canon_root: &Path,
    existing_limit: usize,
    capture_limit: usize,
) -> VaultScanResult {
    let mut state = VaultScanResult {
        existing_files: HashSet::new(),
        existing_dirs: HashSet::new(),
        existing_scan_complete: true,
        capture_md_files: Vec::new(),
        capture_other_files: Vec::new(),
        skipped_file_limit: 0,
        scan_had_io_errors: false,
    };
    walk_vault_dir(canon_root, canon_root, existing_limit, capture_limit, &mut state);
    state
}

fn within_capture_budget(
    file_len: usize,
    total_bytes: usize,
    limits: CaptureLimits,
    skipped_oversized: &mut usize,
    skipped_total_bytes: &mut usize,
) -> bool {
    if file_len > limits.max_file_bytes {
        *skipped_oversized += 1;
        return false;
    }
    if total_bytes.saturating_add(file_len) > limits.max_total_bytes {
        *skipped_total_bytes += 1;
        return false;
    }
    true
}

/// Captures a pre-AI-turn baseline for text/markdown vault files under the per-file size cap,
/// reusing unchanged baselines from the previous turn and offloading the disk copy to a
/// background worker so AI turns never block or fail due to vault size or binary assets.
///
/// If a snapshot already exists for `(vault_root, turn_id)`, returns its summary
/// immediately without duplicating disk I/O or overwriting the earlier baseline.
pub fn capture_pre_turn_internal(
    store: &SnapshotStore,
    vault_root: &Path,
    turn_id: &str,
    explicit_paths: Option<Vec<String>>,
) -> Result<SnapshotSummary, CommandError> {
    capture_pre_turn_with_limits(
        store,
        vault_root,
        turn_id,
        explicit_paths,
        DEFAULT_CAPTURE_LIMITS,
    )
}

fn capture_pre_turn_with_limits(
    store: &SnapshotStore,
    vault_root: &Path,
    turn_id: &str,
    explicit_paths: Option<Vec<String>>,
    limits: CaptureLimits,
) -> Result<SnapshotSummary, CommandError> {
    if let Err(err) = validate_turn_id(turn_id) {
        log::warn!("Snapshot capture failed: invalid turn_id ({turn_id:?}): {err}");
        return Err(err);
    }

    let canon_root = std_fs::canonicalize(vault_root).map_err(|e| {
        log::error!("Snapshot capture failed for turn {turn_id}: canonicalize error: {e}");
        CommandError::io("Failed to canonicalize vault root", e)
    })?;

    if let Some(existing) = store.get_summary(&canon_root, turn_id)? {
        return Ok(existing);
    }

    // Fast symlink safety validation on `.beread` / `.beread/snapshots/<turn_id>` without
    // creating directories or writing files on the turn's critical path.
    if let Some(snapshots_dir) = ensure_safe_snapshots_dir(&canon_root)? {
        let snap_dir = snapshots_dir.join(turn_id);
        if let Ok(meta) = std_fs::symlink_metadata(&snap_dir) {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(CommandError::new(
                    "UNSAFE_SNAPSHOT_PATH",
                    "Refusing to write into symlinked or non-directory turn snapshot path",
                ));
            }
        }
    }

    let scan = scan_vault_for_capture(
        &canon_root,
        limits.max_existing_files,
        limits.max_snapshot_files,
    );

    let mut targets: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    if let Some(paths) = explicit_paths {
        for req in paths {
            if let Ok(resolved) = resolve_vault_path(&canon_root, &req, false) {
                let is_known_binary = resolved
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(is_known_binary_extension);
                if !is_known_binary && resolved.is_file() && seen.insert(resolved.clone()) {
                    targets.push(resolved);
                }
            }
        }
    }

    for p in scan.capture_md_files {
        if seen.insert(p.clone()) {
            targets.push(p);
        }
    }
    for p in scan.capture_other_files {
        if seen.insert(p.clone()) {
            targets.push(p);
        }
    }

    let prev_files: Option<Arc<HashMap<PathBuf, FileBaseline>>> = {
        let table = store.lock_turns()?;
        table
            .order
            .iter()
            .rev()
            .find(|k| k.vault_root == canon_root)
            .and_then(|k| table.entries.get(k))
            .map(|t| Arc::clone(&t.files))
    };

    let mut files = HashMap::new();
    let mut total_bytes = 0usize;
    let mut skipped_oversized = 0usize;
    let mut skipped_file_limit = scan.skipped_file_limit;
    let mut skipped_total_bytes = 0usize;
    let mut read_failures = 0usize;

    for target in targets {
        if files.len() >= limits.max_snapshot_files {
            skipped_file_limit += 1;
            continue;
        }

        let meta = match std_fs::symlink_metadata(&target) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                read_failures += 1;
                continue;
            }
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }

        let meta_len = usize::try_from(meta.len()).unwrap_or(usize::MAX);
        if !within_capture_budget(
            meta_len, total_bytes, limits, &mut skipped_oversized, &mut skipped_total_bytes,
        ) {
            continue;
        }

        let prev_entry = prev_files.as_ref().and_then(|pf| pf.get(&target));
        let stat_fp = FileStatFingerprint::from_metadata(&meta);

        // Reuse unchanged baseline directly by stat fingerprint (size + mtime + inode/ctime on Unix)
        // without opening or re-reading the file from disk.
        #[cfg(unix)]
        if let (Some(prev), Some(fp)) = (prev_entry, stat_fp) {
            if prev.stat == Some(fp) && prev.bytes.len() == meta_len {
                total_bytes += prev.bytes.len();
                files.insert(
                    target,
                    FileBaseline { rel_path: prev.rel_path.clone(), bytes: Arc::clone(&prev.bytes), stat: Some(fp) },
                );
                continue;
            }
        }

        let (bytes, final_stat) = match std_fs::File::open(&target) {
            Ok(file) => {
                let open_meta = file.metadata().ok();
                if let Some(ref m) = open_meta {
                    let open_len = usize::try_from(m.len()).unwrap_or(usize::MAX);
                    if !within_capture_budget(
                        open_len, total_bytes, limits, &mut skipped_oversized, &mut skipped_total_bytes,
                    ) {
                        continue;
                    }
                }
                let capacity = open_meta
                    .as_ref()
                    .and_then(|m| usize::try_from(m.len()).ok())
                    .unwrap_or(0)
                    .min(limits.max_file_bytes);
                let mut buf = Vec::with_capacity(capacity);
                let max_read = (limits.max_file_bytes as u64).saturating_add(1);
                if file.take(max_read).read_to_end(&mut buf).is_err() {
                    read_failures += 1;
                    continue;
                }
                if !within_capture_budget(
                    buf.len(), total_bytes, limits, &mut skipped_oversized, &mut skipped_total_bytes,
                ) || is_binary_content(&buf)
                {
                    continue;
                }
                let shared_bytes = match prev_entry {
                    Some(prev) if buf.as_slice() == prev.bytes.as_ref() => Arc::clone(&prev.bytes),
                    _ => Arc::<[u8]>::from(buf),
                };
                let recorded_stat = open_meta
                    .as_ref()
                    .and_then(FileStatFingerprint::from_metadata)
                    .or(stat_fp);
                (shared_bytes, recorded_stat)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                read_failures += 1;
                continue;
            }
        };

        total_bytes += bytes.len();
        let rel_path = normalize_rel_path(&canon_root, &target);
        files.insert(target, FileBaseline { rel_path, bytes, stat: final_stat });
    }

    let mut warning_parts: Vec<String> = Vec::new();
    if skipped_oversized > 0 {
        warning_parts.push(format!("skipped {skipped_oversized} oversized file(s) exceeding {} bytes", limits.max_file_bytes));
    }
    if skipped_file_limit > 0 {
        warning_parts.push(format!("skipped {skipped_file_limit} file(s) beyond the {} file snapshot limit", limits.max_snapshot_files));
    }
    if skipped_total_bytes > 0 {
        warning_parts.push(format!("skipped {skipped_total_bytes} file(s) beyond the {} byte total snapshot budget", limits.max_total_bytes));
    }
    if !scan.existing_scan_complete {
        warning_parts.push(format!(
            "vault exceeded {} tracked files or had unreadable directories; newly created files will not be auto-deleted on revert",
            limits.max_existing_files
        ));
    } else if scan.scan_had_io_errors {
        warning_parts.push("one or more directories could not be scanned".to_string());
    }
    if read_failures > 0 {
        warning_parts.push(format!("failed to read {read_failures} file(s)"));
    }
    let warning = (!warning_parts.is_empty()).then(|| {
        let msg = format!("Partial pre-turn snapshot: {}", warning_parts.join("; "));
        log::warn!("Snapshot capture for turn {turn_id}: {msg}");
        msg
    });

    let created_ms = system_time_to_ms(SystemTime::now()).unwrap_or(0);
    let file_count = files.len();

    store.insert_turn(TurnSnapshot {
        turn_id: turn_id.to_string(),
        vault_root: canon_root.clone(),
        created_ms,
        warning: warning.clone(),
        files: Arc::new(files),
        existing_files: Arc::new(scan.existing_files),
        existing_dirs: Arc::new(scan.existing_dirs),
        existing_scan_complete: scan.existing_scan_complete,
        attributed_paths: None,
        post_turn_manifest: None,
        accepted_block_fingerprints: HashSet::new(),
        accepted_whole_files: HashSet::new(),
        cached_diffs: None,
    });

    // Write the `.beread/snapshots/<turn_id>` disk copy and run pruning in the background
    // so AI turns start immediately without blocking on snapshot disk I/O.
    let generation = store.disk_writer.current_generation(&canon_root);
    store.disk_writer.enqueue(DiskWorkItem::WriteTurn {
        vault_root: canon_root,
        turn_id: turn_id.to_string(),
        generation,
    });

    Ok(SnapshotSummary {
        turn_id: turn_id.to_string(),
        file_count,
        total_bytes,
        created_ms,
        warning,
    })
}

#[derive(Debug, Clone)]
pub struct LogicalBlock {
    block_type: BlockType,
    start_byte: usize,
    end_byte: usize,
    start_line: usize,
    end_line: usize,
    raw: String,
}

fn is_html_block_opener(trimmed: &str) -> Option<&'static str> {
    if !trimmed.starts_with('<') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower.strip_prefix('<')?;
    for tag in [
        "div",
        "section",
        "article",
        "table",
        "figure",
        "details",
        "blockquote",
        "svg",
        "style",
        "aside",
        "header",
        "footer",
        "nav",
    ] {
        if let Some(after) = rest.strip_prefix(tag) {
            let ok = match after.as_bytes().first().copied() {
                None => true,
                Some(b) => b == b'>' || b == b'/' || b.is_ascii_whitespace(),
            };
            if ok {
                return Some(tag);
            }
        }
    }
    None
}

#[derive(Default)]
struct HtmlTagScanState {
    depth: isize,
    in_open_tag: bool,
    in_quote: Option<u8>,
    prev_byte: u8,
}

fn has_fewer_than_four_leading_spaces(line: &str) -> bool {
    let mut spaces = 0usize;
    for b in line.bytes() {
        match b {
            b' ' => {
                spaces += 1;
                if spaces >= 4 {
                    return false;
                }
            }
            b'\t' => return false,
            _ => break,
        }
    }
    true
}

fn scan_html_tag_line(line_lower: &str, tag: &str, state: &mut HtmlTagScanState) {
    if state.depth == 0 && !state.in_open_tag && !has_fewer_than_four_leading_spaces(line_lower) {
        state.prev_byte = b'\n';
        return;
    }
    let bytes = line_lower.as_bytes();
    let tag_bytes = tag.as_bytes();
    let mut idx = 0usize;

    while idx < bytes.len() {
        if state.in_open_tag {
            let b = bytes[idx];
            if let Some(q) = state.in_quote {
                if b == q {
                    state.in_quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                state.in_quote = Some(b);
            } else if b == b'>' {
                if state.prev_byte != b'/' {
                    state.depth += 1;
                }
                state.in_open_tag = false;
                state.in_quote = None;
            }
            state.prev_byte = b;
            idx += 1;
            continue;
        }

        if bytes[idx] == b'<' {
            let rest = &bytes[idx + 1..];
            if let Some(after_slash) = rest.strip_prefix(b"/") {
                if let Some(after_tag) = after_slash.strip_prefix(tag_bytes) {
                    if after_tag
                        .first()
                        .copied()
                        .is_some_and(|c| c == b'>' || c.is_ascii_whitespace())
                    {
                        state.depth -= 1;
                        idx += 2 + tag_bytes.len();
                        continue;
                    }
                }
            }
            if let Some(after_tag) = rest.strip_prefix(tag_bytes) {
                let next_ok = match after_tag.first().copied() {
                    None => true,
                    Some(c) => c == b'>' || c == b'/' || c.is_ascii_whitespace(),
                };
                if next_ok {
                    state.in_open_tag = true;
                    state.in_quote = None;
                    state.prev_byte = 0;
                    idx += 1 + tag_bytes.len();
                    continue;
                }
            }
        }

        idx += 1;
    }

    // Do not allow a trailing '/' on one line to pair with a leading '>' on the next line.
    state.prev_byte = b'\n';
}

fn parse_code_fence_opener(trimmed: &str) -> Option<(char, usize)> {
    let ch = trimmed.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let len = trimmed.chars().take_while(|&c| c == ch).count();
    if len < 3 {
        return None;
    }
    if ch == '`' && trimmed[len..].contains('`') {
        return None;
    }
    Some((ch, len))
}

fn is_matching_code_fence_closer(trimmed: &str, fence_char: char, min_len: usize) -> bool {
    let len = trimmed.chars().take_while(|&c| c == fence_char).count();
    len >= min_len && trimmed[len..].trim().is_empty()
}

fn push_logical_block(
    blocks: &mut Vec<LogicalBlock>,
    text: &str,
    block_type: BlockType,
    lines: &[(usize, usize, &str)],
    start_idx: usize,
    end_idx: usize,
) {
    let start_byte = lines[start_idx].0;
    let end_byte = lines[end_idx].1;
    blocks.push(LogicalBlock {
        block_type,
        start_byte,
        end_byte,
        start_line: start_idx + 1,
        end_line: end_idx + 1,
        raw: text[start_byte..end_byte].to_string(),
    });
}

/// Splits a UTF-8 Markdown document into logical Markdown and embedded HTML blocks
/// with exact byte and 1-based line ranges.
pub fn split_logical_blocks(text: &str) -> Vec<LogicalBlock> {
    let mut blocks = Vec::new();
    let mut lines: Vec<(usize, usize, &str)> = Vec::new();

    let mut offset = 0usize;
    for chunk in text.split_inclusive('\n') {
        let end = offset + chunk.len();
        let stripped = chunk.strip_suffix('\n').unwrap_or(chunk);
        let stripped = stripped.strip_suffix('\r').unwrap_or(stripped);
        lines.push((offset, end, stripped));
        offset = end;
    }

    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i].2;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        let start_idx = i;

        // 1. CommonMark indented code block (4+ leading spaces or a tab)
        if !has_fewer_than_four_leading_spaces(line) {
            let mut end_idx = i;
            i += 1;
            while i < lines.len() {
                let next_line = lines[i].2;
                if next_line.trim().is_empty() {
                    let mut look = i + 1;
                    while look < lines.len() && lines[look].2.trim().is_empty() {
                        look += 1;
                    }
                    if look < lines.len() && !has_fewer_than_four_leading_spaces(lines[look].2) {
                        end_idx = look;
                        i = look + 1;
                        continue;
                    }
                    break;
                }
                if !has_fewer_than_four_leading_spaces(next_line) {
                    end_idx = i;
                    i += 1;
                } else {
                    break;
                }
            }
            push_logical_block(&mut blocks, text, BlockType::Markdown, &lines, start_idx, end_idx);
            continue;
        }

        // 2. Fenced code block (including ```html render)
        if let Some((fence_char, fence_len)) = parse_code_fence_opener(trimmed) {
            let info = trimmed[fence_len..].trim().to_ascii_lowercase();
            let block_type = if fence_char == '`' && info.starts_with("html") && info.contains("render") {
                BlockType::Html
            } else {
                BlockType::Markdown
            };
            let mut end_idx = i;
            i += 1;
            while i < lines.len() {
                end_idx = i;
                let closed = has_fewer_than_four_leading_spaces(lines[i].2)
                    && is_matching_code_fence_closer(lines[i].2.trim(), fence_char, fence_len);
                i += 1;
                if closed {
                    break;
                }
            }
            push_logical_block(&mut blocks, text, block_type, &lines, start_idx, end_idx);
            continue;
        }

        // 3. Embedded HTML block (0-3 leading spaces per CommonMark)
        if let Some(tag) = is_html_block_opener(trimmed) {
            let mut scan = HtmlTagScanState::default();
            let mut end_idx = i;
            while i < lines.len() {
                scan_html_tag_line(&lines[i].2.to_ascii_lowercase(), tag, &mut scan);
                end_idx = i;
                i += 1;
                if !scan.in_open_tag && scan.depth <= 0 {
                    break;
                }
            }
            push_logical_block(&mut blocks, text, BlockType::Html, &lines, start_idx, end_idx);
            continue;
        }

        // 4. Markdown block (paragraph, heading, list, quote) separated by blank lines or HTML/fence starts
        let mut end_idx = i;
        i += 1;
        while i < lines.len() {
            let next_line = lines[i].2;
            let next_trimmed = next_line.trim();
            if next_trimmed.is_empty()
                || (has_fewer_than_four_leading_spaces(next_line)
                    && (parse_code_fence_opener(next_trimmed).is_some()
                        || is_html_block_opener(next_trimmed).is_some()))
            {
                break;
            }
            end_idx = i;
            i += 1;
        }
        push_logical_block(&mut blocks, text, BlockType::Markdown, &lines, start_idx, end_idx);
    }

    blocks
}

#[inline]
fn hash_block_str(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in s.as_bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

struct DiffEmitCtx<'a> {
    diffs: Vec<BlockDiff>,
    seq: usize,
    old_blocks: &'a [LogicalBlock],
    new_blocks: &'a [LogicalBlock],
    old_text_len: usize,
    new_text_len: usize,
    eof_line: usize,
}

impl<'a> DiffEmitCtx<'a> {
    fn emit_run(
        &mut self,
        old_run: &[LogicalBlock],
        new_run: &[LogicalBlock],
        old_anchor_idx: usize,
        new_anchor_idx: usize,
    ) {
        let pairs = old_run.len().min(new_run.len());
        for (o, nw) in old_run[..pairs].iter().zip(&new_run[..pairs]) {
            if o.raw == nw.raw {
                continue;
            }
            self.seq += 1;
            self.diffs.push(BlockDiff {
                block_id: format!("diff-{}", self.seq),
                kind: DiffKind::Modified,
                block_type: nw.block_type.clone(),
                old_text: Some(o.raw.clone()),
                new_text: Some(nw.raw.clone()),
                old_start_byte: o.start_byte,
                old_end_byte: o.end_byte,
                new_start_byte: nw.start_byte,
                new_end_byte: nw.end_byte,
                new_start_line: nw.start_line,
                new_end_line: nw.end_line,
            });
        }

        let (insert_byte, insert_line) = self
            .new_blocks
            .get(new_anchor_idx + pairs)
            .map(|b| (b.start_byte, b.start_line))
            .unwrap_or((self.new_text_len, self.eof_line));
        for o in &old_run[pairs..] {
            self.seq += 1;
            self.diffs.push(BlockDiff {
                block_id: format!("diff-{}", self.seq),
                kind: DiffKind::Removed,
                block_type: o.block_type.clone(),
                old_text: Some(o.raw.clone()),
                new_text: None,
                old_start_byte: o.start_byte,
                old_end_byte: o.end_byte,
                new_start_byte: insert_byte,
                new_end_byte: insert_byte,
                new_start_line: insert_line,
                new_end_line: insert_line,
            });
        }

        let old_anchor = self
            .old_blocks
            .get(old_anchor_idx + pairs)
            .map(|b| b.start_byte)
            .unwrap_or(self.old_text_len);
        for nw in &new_run[pairs..] {
            self.seq += 1;
            self.diffs.push(BlockDiff {
                block_id: format!("diff-{}", self.seq),
                kind: DiffKind::Added,
                block_type: nw.block_type.clone(),
                old_text: None,
                new_text: Some(nw.raw.clone()),
                old_start_byte: old_anchor,
                old_end_byte: old_anchor,
                new_start_byte: nw.start_byte,
                new_end_byte: nw.end_byte,
                new_start_line: nw.start_line,
                new_end_line: nw.end_line,
            });
        }
    }
}

/// Aligns `old_blocks` and `new_blocks` via LCS to emit block-level diffs.
pub fn diff_logical_blocks(old_text: &str, new_text: &str) -> Vec<BlockDiff> {
    let old_blocks = split_logical_blocks(old_text);
    let new_blocks = split_logical_blocks(new_text);

    // O(n) common prefix & suffix trim
    let min_len = old_blocks.len().min(new_blocks.len());
    let mut prefix = 0usize;
    while prefix < min_len && old_blocks[prefix].raw == new_blocks[prefix].raw {
        prefix += 1;
    }
    let mut old_end = old_blocks.len();
    let mut new_end = new_blocks.len();
    while old_end > prefix && new_end > prefix && old_blocks[old_end - 1].raw == new_blocks[new_end - 1].raw {
        old_end -= 1;
        new_end -= 1;
    }

    let old_mid = &old_blocks[prefix..old_end];
    let new_mid = &new_blocks[prefix..new_end];
    let (m, n) = (old_mid.len(), new_mid.len());
    if m == 0 && n == 0 {
        return Vec::new();
    }

    let mut ctx = DiffEmitCtx {
        diffs: Vec::new(),
        seq: 0,
        old_blocks: &old_blocks,
        new_blocks: &new_blocks,
        old_text_len: old_text.len(),
        new_text_len: new_text.len(),
        eof_line: new_text.lines().count().max(1),
    };

    // Bound DP table allocation for very large documents with many changed blocks.
    if m.saturating_mul(n) > MAX_DIFF_LCS_CELLS {
        ctx.emit_run(old_mid, new_mid, prefix, prefix);
        return ctx.diffs;
    }

    let old_hashes: Vec<u64> = old_mid.iter().map(|b| hash_block_str(&b.raw)).collect();
    let new_hashes: Vec<u64> = new_mid.iter().map(|b| hash_block_str(&b.raw)).collect();

    let stride = n + 1;
    let mut dp = vec![0usize; (m + 1) * stride];

    for i in (0..m).rev() {
        let (row, next_row) = (i * stride, (i + 1) * stride);
        let (old_h, old_raw) = (old_hashes[i], old_mid[i].raw.as_str());
        for j in (0..n).rev() {
            dp[row + j] = if old_h == new_hashes[j] && old_raw == new_mid[j].raw.as_str() {
                1 + dp[next_row + j + 1]
            } else {
                dp[next_row + j].max(dp[row + j + 1])
            };
        }
    }

    let (mut i, mut j) = (0usize, 0usize);
    while i < m || j < n {
        if i < m && j < n && old_hashes[i] == new_hashes[j] && old_mid[i].raw == new_mid[j].raw {
            i += 1;
            j += 1;
            continue;
        }
        let (old_run_start, new_run_start) = (i, j);
        while i < m || j < n {
            if i < m && j < n && old_hashes[i] == new_hashes[j] && old_mid[i].raw == new_mid[j].raw {
                break;
            }
            if i < m && (j == n || dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
                i += 1;
            } else if j < n {
                j += 1;
            }
        }
        ctx.emit_run(&old_mid[old_run_start..i], &new_mid[new_run_start..j], prefix + old_run_start, prefix + new_run_start);
    }

    ctx.diffs
}

async fn run_blocking<F, T>(f: F) -> Result<T, CommandError>
where
    F: FnOnce() -> Result<T, CommandError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Blocking snapshot task failed: {e}")))?
}

struct TurnDiffSnapshotView {
    vault_root: PathBuf,
    baseline_files: Arc<HashMap<PathBuf, FileBaseline>>,
    existing_files: Arc<HashSet<PathBuf>>,
    existing_dirs: Arc<HashSet<PathBuf>>,
    existing_scan_complete: bool,
    attributed_paths: Option<HashSet<PathBuf>>,
    has_manifest: bool,
    post_turn_manifest: Option<HashMap<String, PostTurnFileState>>,
    accepted_block_fingerprints: HashSet<String>,
    accepted_whole_files: HashSet<String>,
    has_cached_diffs: bool,
}

impl TurnDiffSnapshotView {
    fn allow_created(&self, path: &Path) -> bool {
        self.existing_scan_complete
            && !self.existing_files.contains(path)
            && self.attributed_paths.as_ref().is_some_and(|attr| attr.contains(path))
    }

    fn retain_unaccepted(&self, file_diff: &mut FileBlockDiffs) {
        file_diff.blocks.retain(|b| !is_block_accepted(&file_diff.rel_path, b, &self.accepted_block_fingerprints));
    }
}

fn get_turn_snapshot_view(
    store: &SnapshotStore,
    turn_id: &str,
    active_vault_root: Option<&Path>,
) -> Result<TurnDiffSnapshotView, CommandError> {
    let table = store.lock_turns()?;
    let snap = match active_vault_root {
        Some(active_root) => {
            let key = TurnSnapshotKey::new(active_root, turn_id);
            if let Some(found) = table.entries.get(&key) {
                found
            } else if table.entries.keys().any(|k| k.turn_id == turn_id) {
                return Err(CommandError::new(
                    "VAULT_MISMATCH",
                    "该 AI 回合快照属于其他仓库，请先切回对应仓库后再操作。",
                ));
            } else {
                return Err(CommandError::new(
                    "SNAPSHOT_NOT_FOUND",
                    format!("Unknown turn snapshot: {turn_id}"),
                ));
            }
        }
        None => table
            .order
            .iter()
            .rev()
            .find(|k| k.turn_id == turn_id)
            .and_then(|k| table.entries.get(k))
            .ok_or_else(|| {
                CommandError::new("SNAPSHOT_NOT_FOUND", format!("Unknown turn snapshot: {turn_id}"))
            })?,
    };
    Ok(TurnDiffSnapshotView {
        vault_root: snap.vault_root.clone(),
        baseline_files: Arc::clone(&snap.files),
        existing_files: Arc::clone(&snap.existing_files),
        existing_dirs: Arc::clone(&snap.existing_dirs),
        existing_scan_complete: snap.existing_scan_complete,
        attributed_paths: snap.attributed_paths.clone(),
        has_manifest: snap.post_turn_manifest.is_some(),
        post_turn_manifest: snap.post_turn_manifest.clone(),
        accepted_block_fingerprints: snap.accepted_block_fingerprints.clone(),
        accepted_whole_files: snap.accepted_whole_files.clone(),
        has_cached_diffs: snap.cached_diffs.is_some(),
    })
}

fn resolve_safe_vault_target(vault_root: &Path, raw: &str) -> Option<PathBuf> {
    let resolved = resolve_vault_path(vault_root, raw, false).ok()?;
    (resolved != canonicalize_vault_root(vault_root)).then_some(resolved)
}

/// Records agent-attributable write/create paths observed during `turn_id` so newly
/// created files are only attributed to the AI turn (and removable on revert) when
/// owned by the agent rather than created concurrently by the user or sync.
pub fn record_turn_attributed_paths(
    store: &SnapshotStore,
    vault_root: &Path,
    turn_id: &str,
    paths: &[String],
) {
    let canon_root = canonicalize_vault_root(vault_root);
    let resolved_set: HashSet<PathBuf> = paths
        .iter()
        .filter_map(|raw| resolve_safe_vault_target(&canon_root, raw))
        .collect();
    store.try_with_turn_mut(&canon_root, turn_id, |snap| {
        match snap.attributed_paths.as_mut() {
            Some(existing) => existing.extend(resolved_set),
            None => snap.attributed_paths = Some(resolved_set),
        }
        snap.cached_diffs = None;
    });
}

enum VaultFileCheck {
    RegularFile(std_fs::Metadata),
    Missing,
    Unsafe,
}

fn inspect_vault_file_no_symlink(vault_root: &Path, target: &Path) -> VaultFileCheck {
    let Ok(rel) = target.strip_prefix(vault_root) else {
        return VaultFileCheck::Unsafe;
    };
    let comps: Vec<_> = rel.components().collect();
    if comps.is_empty() {
        return VaultFileCheck::Unsafe;
    }
    let mut cursor = vault_root.to_path_buf();
    for (idx, comp) in comps.iter().enumerate() {
        let Component::Normal(os_name) = comp else {
            return VaultFileCheck::Unsafe;
        };
        cursor.push(os_name);
        match std_fs::symlink_metadata(&cursor) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return VaultFileCheck::Unsafe;
                }
                if idx + 1 < comps.len() {
                    if !meta.is_dir() {
                        return VaultFileCheck::Unsafe;
                    }
                } else if meta.is_file() {
                    return VaultFileCheck::RegularFile(meta);
                } else {
                    return VaultFileCheck::Unsafe;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return VaultFileCheck::Missing,
            Err(_) => return VaultFileCheck::Unsafe,
        }
    }
    VaultFileCheck::Unsafe
}

fn is_eligible_vault_regular_file(vault_root: &Path, target: &Path) -> bool {
    let Ok(rel) = target.strip_prefix(vault_root) else {
        return false;
    };
    let mut has_any = false;
    for comp in rel.components() {
        let Component::Normal(os_name) = comp else {
            return false;
        };
        let name = os_name.to_string_lossy();
        if should_skip_entry_name(&name) || name.starts_with('.') {
            return false;
        }
        has_any = true;
    }
    has_any && matches!(inspect_vault_file_no_symlink(vault_root, target), VaultFileCheck::RegularFile(_))
}

fn is_eligible_vault_markdown_file(vault_root: &Path, target: &Path) -> bool {
    is_eligible_vault_regular_file(vault_root, target) && is_markdown_path(target)
}

struct SingleFileDiffResult {
    diff: Option<FileBlockDiffs>,
    changed_on_disk: bool,
    existed_before: bool,
    post_turn_sha256: String,
}

impl SingleFileDiffResult {
    fn unchanged(existed_before: bool) -> Self {
        Self {
            diff: None,
            changed_on_disk: false,
            existed_before,
            post_turn_sha256: String::new(),
        }
    }
}

fn compute_single_file_diff_with_state(
    vault_root: &Path,
    path: &Path,
    base: Option<&FileBaseline>,
    allow_created: bool,
) -> SingleFileDiffResult {
    let rel_path = base
        .map(|b| b.rel_path.clone())
        .unwrap_or_else(|| normalize_rel_path(vault_root, path));

    if base.is_none() && !allow_created {
        return SingleFileDiffResult::unchanged(true);
    }

    let _cur_meta = match inspect_vault_file_no_symlink(vault_root, path) {
        VaultFileCheck::RegularFile(meta) => meta,
        VaultFileCheck::Missing => {
            return match base {
                Some(b) => {
                    let blocks = std::str::from_utf8(&b.bytes)
                        .map(|old_str| diff_logical_blocks(old_str, ""))
                        .unwrap_or_default();
                    SingleFileDiffResult {
                        diff: Some(FileBlockDiffs::new(path, rel_path, false, true, blocks)),
                        changed_on_disk: true,
                        existed_before: true,
                        post_turn_sha256: String::new(),
                    }
                }
                None => SingleFileDiffResult::unchanged(false),
            };
        }
        VaultFileCheck::Unsafe => return SingleFileDiffResult::unchanged(base.is_some()),
    };

    #[cfg(unix)]
    if let Some(base_stat) = base.and_then(|b| b.stat) {
        if FileStatFingerprint::from_metadata(&_cur_meta) == Some(base_stat) {
            return SingleFileDiffResult::unchanged(true);
        }
    }

    match (base, std_fs::read(path)) {
        (Some(b), Ok(cur)) => {
            if b.bytes.as_ref() == cur.as_slice() {
                return SingleFileDiffResult::unchanged(true);
            }
            let cur_sha = sha256_hex(&cur);
            let diff = match (std::str::from_utf8(&b.bytes), std::str::from_utf8(&cur)) {
                (Ok(old_str), Ok(new_str)) => {
                    let blocks = diff_logical_blocks(old_str, new_str);
                    (!(blocks.is_empty() && is_markdown_path(path)))
                        .then(|| FileBlockDiffs::new(path, rel_path, false, false, blocks))
                }
                _ => Some(FileBlockDiffs::new(path, rel_path, false, false, Vec::new())),
            };
            SingleFileDiffResult { diff, changed_on_disk: true, existed_before: true, post_turn_sha256: cur_sha }
        }
        (Some(b), Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            let blocks = std::str::from_utf8(&b.bytes)
                .map(|old_str| diff_logical_blocks(old_str, ""))
                .unwrap_or_default();
            SingleFileDiffResult {
                diff: Some(FileBlockDiffs::new(path, rel_path, false, true, blocks)),
                changed_on_disk: true,
                existed_before: true,
                post_turn_sha256: String::new(),
            }
        }
        (None, Ok(cur)) => {
            let cur_sha = sha256_hex(&cur);
            let blocks = std::str::from_utf8(&cur)
                .map(|new_str| diff_logical_blocks("", new_str))
                .unwrap_or_default();
            SingleFileDiffResult {
                diff: Some(FileBlockDiffs::new(path, rel_path, true, false, blocks)),
                changed_on_disk: true,
                existed_before: false,
                post_turn_sha256: cur_sha,
            }
        }
        _ => SingleFileDiffResult::unchanged(base.is_some()),
    }
}

fn evaluate_file_diff_for_view(
    view: &TurnDiffSnapshotView,
    path: &Path,
    manifest_out: Option<&mut HashMap<String, PostTurnFileState>>,
) -> Option<FileBlockDiffs> {
    let vault_root = &view.vault_root;
    let base = view.baseline_files.get(path);
    let res = compute_single_file_diff_with_state(vault_root, path, base, view.allow_created(path));

    if res.changed_on_disk {
        if let Some(manifest) = manifest_out {
            let rel = base
                .map(|b| b.rel_path.clone())
                .unwrap_or_else(|| normalize_rel_path(vault_root, path));
            manifest.insert(
                rel,
                PostTurnFileState { existed_before: res.existed_before, post_turn_sha256: res.post_turn_sha256 },
            );
        }
    }

    let mut file_diff = res.diff?;
    if !res.existed_before && !is_markdown_path(path) {
        // Non-markdown attributed creations are recorded in post_turn_manifest for revert
        // without emitting prose/HTML block diff cards unless pre-existing bytes changed.
        return None;
    }
    if file_diff.blocks.is_empty() {
        return (!view.accepted_whole_files.contains(&file_diff.rel_path)).then_some(file_diff);
    }
    view.retain_unaccepted(&mut file_diff);
    (!file_diff.blocks.is_empty()).then_some(file_diff)
}

fn compute_unaccepted_target_diff(
    view: &TurnDiffSnapshotView,
    target: &Path,
) -> Option<FileBlockDiffs> {
    let base = view.baseline_files.get(target);
    let allow_created = view.allow_created(target) && is_eligible_vault_markdown_file(&view.vault_root, target);
    let mut file_diff = compute_single_file_diff_with_state(&view.vault_root, target, base, allow_created).diff?;
    view.retain_unaccepted(&mut file_diff);
    Some(file_diff)
}

pub fn compute_turn_diffs_internal(
    store: &SnapshotStore,
    turn_id: &str,
    active_vault_root: Option<&Path>,
) -> Result<Vec<FileBlockDiffs>, CommandError> {
    let view = get_turn_snapshot_view(store, turn_id, active_vault_root)?;
    let vault_root = &view.vault_root;

    let mut all_paths: Vec<PathBuf> = view.baseline_files.keys().cloned().collect();
    if let Some(ref attributed) = view.attributed_paths {
        for p in attributed {
            if !view.baseline_files.contains_key(p)
                && !view.existing_files.contains(p)
                && is_eligible_vault_regular_file(vault_root, p)
                && !all_paths.contains(p)
            {
                all_paths.push(p.clone());
            }
        }
    }
    all_paths.sort();

    let mut manifest_to_record: Option<HashMap<String, PostTurnFileState>> =
        (!view.has_manifest).then(HashMap::new);

    let out: Vec<FileBlockDiffs> = all_paths
        .iter()
        .filter_map(|path| evaluate_file_diff_for_view(&view, path, manifest_to_record.as_mut()))
        .collect();

    store.try_with_turn_mut(vault_root, turn_id, |snap| {
        if let Some(manifest) = manifest_to_record {
            if snap.post_turn_manifest.is_none() {
                snap.post_turn_manifest = Some(manifest);
            }
        }
        snap.cached_diffs = Some(out.clone());
    });

    Ok(out)
}

fn recompute_single_file_or_full_turn_diffs(
    snapshots: &SnapshotStore,
    turn_id: &str,
    vault_root: &Path,
    modified_target: &Path,
    modified_rel_path: &str,
) -> Result<Vec<FileBlockDiffs>, CommandError> {
    let view = get_turn_snapshot_view(snapshots, turn_id, Some(vault_root))?;
    if !view.has_cached_diffs {
        return compute_turn_diffs_internal(snapshots, turn_id, Some(vault_root));
    }

    let updated_diff = evaluate_file_diff_for_view(&view, modified_target, None);
    let maybe_updated_all = snapshots.with_turn_mut(&view.vault_root, turn_id, |snap| {
        let cached = snap.cached_diffs.as_mut()?;
        cached.retain(|d| d.rel_path != modified_rel_path);
        if let Some(diff) = updated_diff {
            cached.push(diff);
            cached.sort_by(|a, b| Path::new(&a.file_path).cmp(Path::new(&b.file_path)));
        }
        Some(cached.clone())
    })?;

    match maybe_updated_all {
        Some(diffs) => Ok(diffs),
        None => compute_turn_diffs_internal(snapshots, turn_id, Some(vault_root)),
    }
}

#[tauri::command]
pub async fn capture_pre_turn_snapshot(
    turn_id: String,
    paths: Option<Vec<String>>,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
) -> Result<SnapshotSummary, CommandError> {
    let root = vault.get_root().map_err(|err| {
        log::warn!("capture_pre_turn_snapshot failed (turn={turn_id}): {err}");
        err
    })?;
    let store = snapshots.inner().clone();
    run_blocking(move || {
        let res = capture_pre_turn_internal(&store, &root, &turn_id, paths);
        if let Err(ref err) = res {
            log::error!("capture_pre_turn_snapshot failed (turn={turn_id}): {err}");
        }
        res
    })
    .await
}

fn ensure_safe_dir(dir: &Path, label: &str) -> Result<(), CommandError> {
    let meta = match std_fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std_fs::create_dir_all(dir).map_err(|err| {
                log::error!("snapshots failed creating {label} directory: {err}");
                CommandError::io(&format!("Failed to create {label} directory"), err)
            })?;
            std_fs::symlink_metadata(dir)
                .map_err(|err| CommandError::io(&format!("Failed to inspect {label} directory"), err))?
        }
        Err(e) => return Err(CommandError::io(&format!("Failed to inspect {label} directory"), e)),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(CommandError::new(
            "UNSAFE_SNAPSHOT_PATH",
            format!("Refusing to access unsafe {label} directory"),
        ));
    }
    Ok(())
}

fn write_unsaved_backup(
    dir_chain: &[(&Path, &str)],
    target: &Path,
    content: &str,
) -> Result<String, CommandError> {
    for &(dir, label) in dir_chain {
        ensure_safe_dir(dir, label)?;
    }
    let &(final_dir, _) = dir_chain.last().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Backup directory chain cannot be empty")
    })?;
    let raw_stem = target
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("untitled");
    let cleaned_stem: String = raw_stem
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | '\0'))
        .collect();
    let stem = if cleaned_stem.is_empty() || cleaned_stem == "." || cleaned_stem == ".." {
        "untitled"
    } else {
        cleaned_stem.as_str()
    };

    let ts = system_time_to_ms(SystemTime::now()).unwrap_or(0);
    let backup_path = final_dir.join(format!("unsaved-{ts}-{stem}.md"));
    if let Ok(meta) = std_fs::symlink_metadata(&backup_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CommandError::new(
                "UNSAFE_SNAPSHOT_PATH",
                "Refusing to write unsaved backup to unsafe path",
            ));
        }
    }
    std_fs::write(&backup_path, content.as_bytes()).map_err(|e| {
        log::error!("save_unsaved_backup failed writing backup file: {e}");
        CommandError::io("Failed to write unsaved backup", e)
    })?;
    Ok(backup_path.to_string_lossy().into_owned())
}

fn save_unsaved_backup_inner(
    vault_root: Option<&Path>,
    app_data_dir: &Path,
    external: &ExternalFileRegistry,
    path: &str,
    content: &str,
) -> Result<String, CommandError> {
    let mut vault_err = None;
    if let Some(root) = vault_root {
        match resolve_vault_path(root, path, false) {
            Ok(target) => {
                let beread = root.join(".beread");
                let snaps = beread.join("snapshots");
                return write_unsaved_backup(
                    &[(beread.as_path(), ".beread"), (snaps.as_path(), "snapshots")],
                    &target,
                    content,
                );
            }
            Err(err) if err.code == "PATH_OUTSIDE_VAULT" => vault_err = Some(err),
            Err(err) => return Err(err),
        }
    }
    let target = external.resolve_authorized_file(path).map_err(|ext_err| {
        if ext_err.code == "PATH_OUTSIDE_VAULT" {
            vault_err.unwrap_or(ext_err)
        } else {
            ext_err
        }
    })?;
    let scratch = app_data_dir.join("scratch-snapshots");
    let unsaved = scratch.join("unsaved");
    write_unsaved_backup(
        &[
            (app_data_dir, "app data"),
            (scratch.as_path(), "scratch-snapshots"),
            (unsaved.as_path(), "scratch-snapshots/unsaved"),
        ],
        &target,
        content,
    )
}

#[tauri::command]
pub async fn save_unsaved_backup(
    path: String,
    content: String,
    app: AppHandle,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
) -> Result<String, CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    let app_data_dir = crate::fs::resolve_app_data_dir(&app);
    run_blocking(move || {
        save_unsaved_backup_inner(root.as_deref(), &app_data_dir, &external, &path, &content)
    })
    .await
}

#[tauri::command]
pub async fn compute_turn_diffs(
    turn_id: String,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
) -> Result<Vec<FileBlockDiffs>, CommandError> {
    let active_root = vault.get_root()?;
    let store = snapshots.inner().clone();
    run_blocking(move || compute_turn_diffs_internal(&store, &turn_id, Some(&active_root))).await
}

fn detect_line_ending(bytes: &[u8]) -> &'static [u8] {
    match bytes.iter().position(|&b| b == b'\n') {
        Some(idx) if idx > 0 && bytes[idx - 1] == b'\r' => b"\r\n",
        _ => b"\n",
    }
}

fn detect_line_ending_with_fallback(primary: &[u8], fallback: &[u8]) -> &'static [u8] {
    if primary.contains(&b'\n') {
        detect_line_ending(primary)
    } else {
        detect_line_ending(fallback)
    }
}

fn strip_one_leading_blank_line(slice: &[u8]) -> &[u8] {
    let Some(nl_pos) = slice.iter().position(|&b| b == b'\n') else {
        return slice;
    };
    let line = slice[..nl_pos].strip_suffix(b"\r").unwrap_or(&slice[..nl_pos]);
    if line.iter().all(|&b| b == b' ' || b == b'\t') {
        &slice[nl_pos + 1..]
    } else {
        slice
    }
}

fn strip_one_trailing_blank_line(slice: &[u8]) -> &[u8] {
    let Some(without_nl) = slice.strip_suffix(b"\n") else {
        return slice;
    };
    let without_cr = without_nl.strip_suffix(b"\r").unwrap_or(without_nl);
    let mut i = without_cr.len();
    while i > 0 && matches!(without_cr[i - 1], b' ' | b'\t') {
        i -= 1;
    }
    if i == 0 || without_cr[i - 1] == b'\n' {
        &slice[..i]
    } else {
        slice
    }
}

fn ends_with_blank_line(slice: &[u8]) -> bool {
    strip_one_trailing_blank_line(slice).len() < slice.len()
}

fn starts_with_blank_line(slice: &[u8]) -> bool {
    strip_one_leading_blank_line(slice).len() < slice.len()
}

fn remove_empty_parents_until(
    stop_root: &Path,
    file_path: &Path,
    keep_dirs: Option<&HashSet<PathBuf>>,
) {
    let mut cursor = file_path.parent();
    while let Some(dir) = cursor {
        if dir == stop_root
            || !dir.starts_with(stop_root)
            || keep_dirs.is_some_and(|keep| keep.contains(dir))
        {
            break;
        }
        if std_fs::remove_dir(dir).is_err() {
            break;
        }
        cursor = dir.parent();
    }
}

fn apply_block_rejection(current_bytes: &[u8], block: &BlockDiff) -> Vec<u8> {
    let before = &current_bytes[..block.new_start_byte];
    let after = &current_bytes[block.new_end_byte..];
    match block.kind {
        DiffKind::Modified => {
            let replacement = block.old_text.as_deref().unwrap_or_default();
            let needs_trailing_nl = !replacement.ends_with('\n')
                && block.new_text.as_deref().is_some_and(|s| s.ends_with('\n'))
                && !after.is_empty();
            let nl: &[u8] = if needs_trailing_nl {
                detect_line_ending_with_fallback(current_bytes, replacement.as_bytes())
            } else {
                b""
            };
            let mut buf = Vec::with_capacity(before.len() + replacement.len() + nl.len() + after.len());
            buf.extend_from_slice(before);
            buf.extend_from_slice(replacement.as_bytes());
            buf.extend_from_slice(nl);
            buf.extend_from_slice(after);
            buf
        }
        DiffKind::Added => {
            let (adj_before, adj_after) = if before.is_empty() {
                (before, strip_one_leading_blank_line(after))
            } else if after.is_empty() {
                (strip_one_trailing_blank_line(before), after)
            } else if after.iter().all(|b| b.is_ascii_whitespace()) {
                (strip_one_trailing_blank_line(before), strip_one_leading_blank_line(after))
            } else if ends_with_blank_line(before) && starts_with_blank_line(after) {
                (before, strip_one_leading_blank_line(after))
            } else {
                (before, after)
            };
            let mut buf = Vec::with_capacity(adj_before.len() + adj_after.len());
            buf.extend_from_slice(adj_before);
            buf.extend_from_slice(adj_after);
            buf
        }
        DiffKind::Removed => {
            let replacement = block.old_text.as_deref().unwrap_or_default();
            let nl = detect_line_ending_with_fallback(current_bytes, replacement.as_bytes());
            let mut buf = Vec::with_capacity(before.len() + replacement.len() + after.len() + 4);
            buf.extend_from_slice(before);
            if !before.is_empty() && !ends_with_blank_line(before) {
                if !before.ends_with(b"\n") {
                    buf.extend_from_slice(nl);
                }
                buf.extend_from_slice(nl);
            }
            buf.extend_from_slice(replacement.as_bytes());
            if !after.is_empty() && !starts_with_blank_line(after) {
                if !replacement.ends_with('\n') {
                    buf.extend_from_slice(nl);
                }
                buf.extend_from_slice(nl);
            }
            buf.extend_from_slice(after);
            buf
        }
    }
}

fn external_modified_reject_err(
    turn_id: &str,
    block_id: &str,
    rel_path: &str,
    reason: &str,
    message: &str,
) -> CommandError {
    log::warn!("reject_block_diff external modification (turn={turn_id}, block={block_id}, file={rel_path}): {reason}");
    CommandError::new("EXTERNAL_MODIFIED", message)
}

fn reject_block_diff_internal(
    snapshots: &SnapshotStore,
    suppression: &SuppressionRegistry,
    root: &Path,
    turn_id: &str,
    file_path: &str,
    block_id: &str,
    expected_sha256: Option<&str>,
) -> Result<(WriteResult, Vec<FileBlockDiffs>, PathBuf), CommandError> {
    let write_guard = vault_write_guard();
    let view = get_turn_snapshot_view(snapshots, turn_id, Some(root))?;
    let vault_root = view.vault_root.clone();
    let target = resolve_vault_path(&vault_root, file_path, false)?;
    let target_str = target.to_string_lossy().into_owned();
    let rel_path = normalize_rel_path(&vault_root, &target);

    let (current_bytes, file_exists) = match std_fs::read(&target) {
        Ok(bytes) => (bytes, true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(e) => return Err(CommandError::io("Failed to read file for block reject", e)),
    };
    let current_sha = if file_exists { sha256_hex(&current_bytes) } else { String::new() };

    if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        if current_sha != expected {
            return Err(external_modified_reject_err(
                turn_id, block_id, &rel_path, "expected_sha256 mismatch",
                "File changed on disk since diff was computed; cannot safely reject block",
            ));
        }
    }
    let manifest_entry = match view.post_turn_manifest.as_ref() {
        Some(m) => {
            let entry = m.get(&rel_path).cloned().ok_or_else(|| {
                external_modified_reject_err(
                    turn_id, block_id, &rel_path, "file absent from post_turn_manifest",
                    "File was modified after the AI turn; cannot safely reject block",
                )
            })?;
            if current_sha != entry.post_turn_sha256 {
                return Err(external_modified_reject_err(
                    turn_id, block_id, &rel_path, "post_turn_manifest mismatch",
                    "File was modified after the AI turn; cannot safely reject block",
                ));
            }
            Some(entry)
        }
        None => None,
    };

    let file_diff = compute_unaccepted_target_diff(&view, &target)
        .ok_or_else(|| CommandError::new("DIFF_NOT_FOUND", format!("No diffs found for file {file_path}")))?;

    let block = file_diff
        .blocks
        .into_iter()
        .find(|b| b.block_id == block_id)
        .ok_or_else(|| CommandError::new("BLOCK_NOT_FOUND", format!("Diff block {block_id} not found")))?;

    if block.new_start_byte > block.new_end_byte || block.new_end_byte > current_bytes.len() {
        return Err(CommandError::new("INVALID_BYTE_RANGE", "Block byte range is out of bounds for current file"));
    }

    if let Some(expected_new) = &block.new_text {
        if &current_bytes[block.new_start_byte..block.new_end_byte] != expected_new.as_bytes() {
            log::warn!("reject_block_diff conflict (turn={turn_id}, block={block_id}): file changed since diff was computed");
            return Err(CommandError::new("CONFLICT", "File changed since diff was computed; cannot safely reject block"));
        }
    }

    let out = apply_block_rejection(&current_bytes, &block);
    let is_newly_created = file_diff.created || manifest_entry.as_ref().is_some_and(|m| !m.existed_before);
    let is_effectively_empty = std::str::from_utf8(&out).map(|s| s.trim().is_empty()).unwrap_or(out.is_empty());

    let write_result = if is_newly_created && block.kind == DiffKind::Added && is_effectively_empty {
        if file_exists {
            std_fs::remove_file(&target)
                .map_err(|e| CommandError::io("Failed to remove newly created file on block reject", e))?;
            remove_empty_parents_until(&vault_root, &target, Some(&view.existing_dirs));
        }
        snapshots.try_with_turn_mut(&vault_root, turn_id, |snap| {
            if let Some(ref mut manifest) = snap.post_turn_manifest {
                manifest.remove(&rel_path);
            }
        });
        log::info!("Rejected only added block and deleted newly created file: turn={turn_id}, block={block_id}, file={rel_path}");
        WriteResult {
            path: target_str,
            rel_path: rel_path.clone(),
            sha256: sha256_hex(b""),
            byte_len: 0,
            modified_ms: None,
        }
    } else {
        let meta = atomic_write_bytes(&target, &out, suppression).map_err(|err| {
            log::error!("reject_block_diff write failed (turn={turn_id}, block={block_id}): {err}");
            err
        })?;
        snapshots.try_with_turn_mut(&vault_root, turn_id, |snap| {
            if let Some(ref mut manifest) = snap.post_turn_manifest {
                manifest
                    .entry(rel_path.clone())
                    .and_modify(|e| e.post_turn_sha256 = meta.sha256.clone())
                    .or_insert(PostTurnFileState {
                        existed_before: !is_newly_created,
                        post_turn_sha256: meta.sha256.clone(),
                    });
            }
        });
        log::info!("Rejected block diff: turn={turn_id}, block={block_id}, file={rel_path}");
        WriteResult {
            path: target_str,
            rel_path,
            sha256: meta.sha256,
            byte_len: meta.byte_len,
            modified_ms: meta.modified_ms,
        }
    };

    drop(write_guard);
    let remaining_diffs = recompute_single_file_or_full_turn_diffs(
        snapshots, turn_id, &vault_root, &target, &write_result.rel_path,
    )?;
    Ok((write_result, remaining_diffs, vault_root))
}

fn emit_turn_diffs(app: &AppHandle, turn_id: String, vault_root: &Path, diffs: Vec<FileBlockDiffs>) {
    let _ = app.emit(
        AGENT_TURN_DIFFS_EVENT,
        TurnDiffsPayload {
            turn_id,
            vault_root: vault_root.to_string_lossy().into_owned(),
            diffs,
        },
    );
}

#[tauri::command]
pub async fn reject_block_diff(
    app: AppHandle,
    turn_id: String,
    file_path: String,
    block_id: String,
    expected_sha256: Option<String>,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<WriteResult, CommandError> {
    let root = vault.get_root()?;
    let store = snapshots.inner().clone();
    let suppression = suppression.inner().clone();
    let tid = turn_id.clone();
    let (write_result, remaining_diffs, emit_vault_root) = run_blocking(move || {
        reject_block_diff_internal(
            &store,
            &suppression,
            &root,
            &tid,
            &file_path,
            &block_id,
            expected_sha256.as_deref(),
        )
    })
    .await?;

    emit_turn_diffs(&app, turn_id, &emit_vault_root, remaining_diffs);
    Ok(write_result)
}

pub fn accept_block_diff_internal(
    snapshots: &SnapshotStore,
    root: &Path,
    turn_id: &str,
    file_path: &str,
    block_id: &str,
) -> Result<(PathBuf, Vec<FileBlockDiffs>), CommandError> {
    let view = get_turn_snapshot_view(snapshots, turn_id, Some(root))?;
    let vault_root = view.vault_root.clone();
    let target = resolve_vault_path(&vault_root, file_path, false)?;
    let rel_path = normalize_rel_path(&vault_root, &target);

    let matched_fp = compute_unaccepted_target_diff(&view, &target)
        .and_then(|d| {
            d.blocks
                .into_iter()
                .find(|b| b.block_id == block_id)
                .map(|b| accepted_block_fingerprint(&rel_path, &b))
        })
        .ok_or_else(|| {
            CommandError::new("BLOCK_NOT_FOUND", format!("Diff block {block_id} not found"))
        })?;

    snapshots.with_turn_mut(&vault_root, turn_id, |snap| {
        snap.accepted_block_fingerprints.insert(matched_fp);
    })?;

    let remaining_diffs = recompute_single_file_or_full_turn_diffs(
        snapshots, turn_id, &vault_root, &target, &rel_path,
    )?;
    Ok((vault_root, remaining_diffs))
}

#[tauri::command]
pub async fn accept_block_diff(
    app: AppHandle,
    turn_id: String,
    file_path: String,
    block_id: String,
    vault_root: Option<String>,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
) -> Result<(), CommandError> {
    let root = require_active_vault_root(&vault, vault_root.as_deref())?;
    let store = snapshots.inner().clone();
    let tid = turn_id.clone();
    let (emit_vault_root, remaining_diffs) = run_blocking(move || {
        accept_block_diff_internal(&store, &root, &tid, &file_path, &block_id)
    })
    .await?;

    emit_turn_diffs(&app, turn_id, &emit_vault_root, remaining_diffs);
    Ok(())
}

pub fn accept_all_block_diffs_internal(
    snapshots: &SnapshotStore,
    root: &Path,
    turn_id: &str,
) -> Result<PathBuf, CommandError> {
    let view = get_turn_snapshot_view(snapshots, turn_id, Some(root))?;
    let vault_root = view.vault_root;

    // Always recompute current diffs against live disk contents before accepting
    // so sequential block IDs cannot shift onto newly inserted unreviewed blocks.
    let computed = compute_turn_diffs_internal(snapshots, turn_id, Some(&vault_root))?;

    snapshots.with_turn_mut(&vault_root, turn_id, |snap| {
        for file_diff in &computed {
            if file_diff.blocks.is_empty() {
                snap.accepted_whole_files.insert(file_diff.rel_path.clone());
            } else {
                for block in &file_diff.blocks {
                    snap.accepted_block_fingerprints
                        .insert(accepted_block_fingerprint(&file_diff.rel_path, block));
                }
            }
        }
        snap.cached_diffs = None;
    })?;

    Ok(vault_root)
}

#[tauri::command]
pub async fn accept_all_block_diffs(
    app: AppHandle,
    turn_id: String,
    vault_root: Option<String>,
    vault: State<'_, VaultState>,
    store: State<'_, SnapshotStore>,
) -> Result<(), CommandError> {
    let root = require_active_vault_root(&vault, vault_root.as_deref())?;
    let snapshots = store.inner().clone();
    let tid = turn_id.clone();
    let emit_vault_root =
        run_blocking(move || accept_all_block_diffs_internal(&snapshots, &root, &tid)).await?;

    emit_turn_diffs(&app, turn_id, &emit_vault_root, Vec::new());
    Ok(())
}

pub fn revert_ai_turn_internal(
    snapshots: &SnapshotStore,
    suppression: &SuppressionRegistry,
    turn_id: &str,
    active_vault_root: Option<&Path>,
) -> Result<Vec<String>, CommandError> {
    let _write_guard = vault_write_guard();
    let view = get_turn_snapshot_view(snapshots, turn_id, active_vault_root).map_err(|err| {
        log::warn!("revert_ai_turn failed (turn={turn_id}): {err}");
        err
    })?;
    let vault_root = view.vault_root;
    let baseline_files = view.baseline_files;
    let existing_dirs = view.existing_dirs;

    let mut restored = Vec::new();

    let Some(manifest) = view.post_turn_manifest else {
        log::warn!(
            "revert_ai_turn refused (MANIFEST_MISSING): turn manifest was not finalized (turn={turn_id})"
        );
        return Err(CommandError::new(
            "MANIFEST_MISSING",
            "Turn manifest was not finalized; refusing unsafe fallback revert",
        ));
    };

    let mut entries: Vec<(String, PostTurnFileState)> = manifest.into_iter().collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    // Phase 1: Verify every entry resolves inside the vault, is not a leaf symlink,
    // and matches its recorded post-turn SHA-256 before mutating disk.
    let mut resolved_entries: Vec<(PathBuf, String, PostTurnFileState)> = Vec::with_capacity(entries.len());
    for (rel_path, state) in entries {
        let path = resolve_vault_path(&vault_root, &rel_path, false)?;
        if std_fs::symlink_metadata(vault_root.join(&rel_path))
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(CommandError::new(
                "UNSAFE_SNAPSHOT_PATH",
                format!("Refusing to revert symlinked path '{rel_path}'"),
            ));
        }
        match std_fs::read(&path) {
            Ok(cur) if sha256_hex(&cur) != state.post_turn_sha256 => {
                log::warn!("revert_ai_turn aborted (EXTERNAL_MODIFIED) on '{rel_path}' (turn={turn_id})");
                return Err(CommandError::new(
                    "EXTERNAL_MODIFIED",
                    format!("File '{rel_path}' was modified after the AI turn; refusing to overwrite changes"),
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !state.post_turn_sha256.is_empty() {
                    log::warn!("revert_ai_turn aborted (EXTERNAL_MODIFIED: missing) on '{rel_path}' (turn={turn_id})");
                    return Err(CommandError::new(
                        "EXTERNAL_MODIFIED",
                        format!("File '{rel_path}' was removed after the AI turn; refusing to revert"),
                    ));
                }
            }
            Err(e) => return Err(CommandError::io(&format!("Failed to inspect '{rel_path}' before revert"), e)),
        }
        resolved_entries.push((path, rel_path, state));
    }

    // Phase 2: Restore pre-existing files and delete newly created files from manifest only.
    for (path, rel_path, state) in resolved_entries {
        if state.existed_before {
            if let Some(base) = baseline_files.get(&path) {
                let needs_restore = std_fs::read(&path).map_or(true, |cur| cur.as_slice() != base.bytes.as_ref());
                if needs_restore {
                    atomic_write_bytes(&path, base.bytes.as_ref(), suppression).map_err(|err| {
                        log::error!("revert_ai_turn failed restoring '{}' (turn={turn_id}): {err}", base.rel_path);
                        err
                    })?;
                    restored.push(rel_path);
                }
            }
        } else {
            match std_fs::remove_file(&path) {
                Ok(()) => {
                    restored.push(rel_path);
                    remove_empty_parents_until(&vault_root, &path, Some(&existing_dirs));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(CommandError::io(&format!("Failed to remove created file '{rel_path}' during revert"), e)),
            }
        }
    }

    snapshots.try_with_turn_mut(&vault_root, turn_id, |snap| {
        snap.cached_diffs = None;
    });
    log::info!("Reverted AI turn {turn_id}: restored/removed {} file(s)", restored.len());
    Ok(restored)
}

#[tauri::command]
pub async fn revert_ai_turn(
    turn_id: String,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<Vec<String>, CommandError> {
    let active_root = vault.get_root()?;
    let store = snapshots.inner().clone();
    let suppression = suppression.inner().clone();
    run_blocking(move || {
        revert_ai_turn_internal(&store, &suppression, &turn_id, Some(&active_root))
    })
    .await
}

fn snapshot_storage_usage_for_root(vault_root: &Path) -> Result<StorageUsageInfo, CommandError> {
    let (dir, total_bytes, file_count) = match ensure_safe_snapshots_dir(vault_root)? {
        Some(safe_dir) => {
            let (bytes, count) = compute_dir_usage(&safe_dir);
            (safe_dir, bytes, count)
        }
        None => (vault_root.join(".beread").join("snapshots"), 0, 0),
    };
    Ok(StorageUsageInfo {
        dir_path: dir.to_string_lossy().into_owned(),
        total_bytes,
        cleanable_bytes: total_bytes,
        file_count,
        cleanable_count: file_count,
    })
}

fn clear_snapshot_storage_for_root(
    vault_root: &Path,
    snapshots: &SnapshotStore,
) -> Result<StorageUsageInfo, CommandError> {
    let _ = ensure_safe_snapshots_dir(vault_root)?;
    snapshots.clear_vault(vault_root);
    snapshots.flush_disk_writes();
    if let Some(dir) = ensure_safe_snapshots_dir(vault_root)? {
        clear_dir_contents(&dir)?;
    }
    snapshot_storage_usage_for_root(vault_root)
}

fn prune_vault_snapshots_for_root(
    vault_root: &Path,
    snapshots: &SnapshotStore,
) -> Result<StorageUsageInfo, CommandError> {
    snapshots.flush_disk_writes();
    let protected = snapshots.turn_ids_for_vault(vault_root);
    prune_disk_snapshots(vault_root, Some(&protected))?;
    snapshot_storage_usage_for_root(vault_root)
}

#[tauri::command]
pub async fn get_snapshot_storage_usage(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<StorageUsageInfo, CommandError> {
    let root = require_active_vault_root(&vault, vault_path.as_deref())?;
    run_blocking(move || snapshot_storage_usage_for_root(&root)).await
}

#[tauri::command]
pub async fn clear_snapshot_storage(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
    agent_bridge: State<'_, crate::agent_bridge::AgentBridgeState>,
) -> Result<StorageUsageInfo, CommandError> {
    let root = require_active_vault_root(&vault, vault_path.as_deref())?;
    if agent_bridge.has_active_turn_for_vault(&root).await {
        return Err(CommandError::new(
            "TURN_IN_PROGRESS",
            "Cannot clear snapshots while an AI turn is running in this vault",
        ));
    }
    let store = snapshots.inner().clone();
    run_blocking(move || clear_snapshot_storage_for_root(&root, &store)).await
}

#[tauri::command]
pub async fn prune_vault_snapshots(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
) -> Result<StorageUsageInfo, CommandError> {
    let root = require_active_vault_root(&vault, vault_path.as_deref())?;
    let store = snapshots.inner().clone();
    run_blocking(move || prune_vault_snapshots_for_root(&root, &store)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn splits_and_diffs_html_and_markdown_blocks() {
        let old = "# Title\n\n<div class=\"card\">\n  <strong>48ms</strong>\n</div>\n\nEnd.\n";
        let new = "# Title\n\n<div class=\"card\">\n  <strong>32ms</strong>\n</div>\n\nEnd.\n";

        let diffs = diff_logical_blocks(old, new);
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].kind, DiffKind::Modified);
        assert_eq!(diffs[0].block_type, BlockType::Html);
        assert!(diffs[0].old_text.as_deref().unwrap().contains("48ms"));
        assert!(diffs[0].new_text.as_deref().unwrap().contains("32ms"));
    }

    #[test]
    fn capture_reuses_turn_id_and_revert_removes_all_created_files() {
        let dir = TempDir::new().unwrap();
        std_fs::write(dir.path().join("note.md"), "# Original\n").unwrap();
        std_fs::write(dir.path().join("keep.txt"), "keep me\n").unwrap();

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();

        let first = capture_pre_turn_internal(&store, dir.path(), "turn-1", None).unwrap();
        assert_eq!(first.file_count, 2);

        // Mutate after initial capture; reusing the same turn_id must not overwrite the baseline.
        std_fs::write(dir.path().join("note.md"), "# Modified by AI\n").unwrap();
        std_fs::write(dir.path().join("keep.txt"), "modified txt\n").unwrap();
        let second = capture_pre_turn_internal(&store, dir.path(), "turn-1", None).unwrap();
        assert_eq!(second.total_bytes, first.total_bytes);
        assert_eq!(second.created_ms, first.created_ms);

        // AI creates both a new .md file and non-md files in a new subdirectory, while an unowned
        // file is created concurrently by user/sync.
        std_fs::create_dir_all(dir.path().join("generated")).unwrap();
        std_fs::write(dir.path().join("extra.md"), "# Extra\n").unwrap();
        std_fs::write(dir.path().join("generated/chart.json"), "{}").unwrap();
        std_fs::write(dir.path().join("concurrent_sync.md"), "# Synced\n").unwrap();

        record_turn_attributed_paths(
            &store,
            dir.path(),
            "turn-1",
            &[
                "note.md".to_string(),
                "keep.txt".to_string(),
                "extra.md".to_string(),
                "generated/chart.json".to_string(),
            ],
        );
        let diffs = compute_turn_diffs_internal(&store, "turn-1", Some(dir.path())).unwrap();
        assert!(diffs.iter().any(|d| d.rel_path == "note.md"));
        assert!(diffs.iter().any(|d| d.rel_path == "keep.txt"));
        assert!(diffs.iter().any(|d| d.rel_path == "extra.md"));
        assert!(!diffs.iter().any(|d| d.rel_path == "concurrent_sync.md"));

        let reverted =
            revert_ai_turn_internal(&store, &suppression, "turn-1", Some(dir.path())).unwrap();
        assert!(reverted.contains(&"note.md".to_string()));
        assert!(reverted.contains(&"keep.txt".to_string()));
        assert!(reverted.contains(&"extra.md".to_string()));
        assert!(reverted.contains(&"generated/chart.json".to_string()));
        assert!(!reverted.contains(&"concurrent_sync.md".to_string()));

        assert_eq!(
            std_fs::read_to_string(dir.path().join("note.md")).unwrap(),
            "# Original\n"
        );
        assert_eq!(
            std_fs::read_to_string(dir.path().join("keep.txt")).unwrap(),
            "keep me\n"
        );
        assert!(!dir.path().join("extra.md").exists());
        assert!(!dir.path().join("generated/chart.json").exists());
        assert!(!dir.path().join("generated").exists());
        assert!(dir.path().join("concurrent_sync.md").exists());
    }

    #[test]
    fn cross_vault_diff_and_revert_return_vault_mismatch_while_same_vault_succeeds() {
        let vault_a = TempDir::new().unwrap();
        let vault_b = TempDir::new().unwrap();
        std_fs::write(vault_a.path().join("note.md"), "# Vault A Original\n").unwrap();

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();
        capture_pre_turn_internal(&store, vault_a.path(), "turn-a", None).unwrap();

        std_fs::write(vault_a.path().join("note.md"), "# Vault A Edited\n").unwrap();

        let diff_err =
            compute_turn_diffs_internal(&store, "turn-a", Some(vault_b.path())).unwrap_err();
        assert_eq!(diff_err.code, "VAULT_MISMATCH");

        let revert_err =
            revert_ai_turn_internal(&store, &suppression, "turn-a", Some(vault_b.path()))
                .unwrap_err();
        assert_eq!(revert_err.code, "VAULT_MISMATCH");
        assert_eq!(
            std_fs::read_to_string(vault_a.path().join("note.md")).unwrap(),
            "# Vault A Edited\n"
        );

        let same_diffs =
            compute_turn_diffs_internal(&store, "turn-a", Some(vault_a.path())).unwrap();
        assert_eq!(same_diffs.len(), 1);
        assert_eq!(same_diffs[0].rel_path, "note.md");

        let reverted =
            revert_ai_turn_internal(&store, &suppression, "turn-a", Some(vault_a.path())).unwrap();
        assert_eq!(reverted, vec!["note.md".to_string()]);
        assert_eq!(
            std_fs::read_to_string(vault_a.path().join("note.md")).unwrap(),
            "# Vault A Original\n"
        );
    }

    fn set_file_mtime(path: &Path, time: SystemTime) {
        let file = std_fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(time).unwrap();
    }

    #[test]
    fn cross_restart_disk_pruning_enforces_turn_count_age_size_and_unsaved_limits() {
        let vault = TempDir::new().unwrap();
        let snap_root = vault.path().join(".beread").join("snapshots");
        std_fs::create_dir_all(&snap_root).unwrap();
        std_fs::write(vault.path().join("note.md"), "# Current\n").unwrap();

        let base_time = SystemTime::now();

        // Simulate 23 pre-existing turn directories from prior restarts.
        for idx in 0..23u64 {
            let turn_dir = snap_root.join(format!("old-turn-{idx:02}"));
            std_fs::create_dir_all(&turn_dir).unwrap();
            let file_path = turn_dir.join("note.md");
            std_fs::write(&file_path, format!("turn {idx}")).unwrap();
            let mtime = base_time - Duration::from_secs((25 - idx) * 60);
            set_file_mtime(&file_path, mtime);
        }

        // Simulate 23 unsaved conflict backup files.
        for idx in 0..23u64 {
            let backup_path = snap_root.join(format!("unsaved-{idx:02}-note.md"));
            std_fs::write(&backup_path, format!("backup {idx}")).unwrap();
            let mtime = base_time - Duration::from_secs((25 - idx) * 60);
            set_file_mtime(&backup_path, mtime);
        }

        // Capture a fresh turn using a fresh SnapshotStore (simulating app restart).
        let restarted_store = SnapshotStore::default();
        capture_pre_turn_internal(&restarted_store, vault.path(), "fresh-turn", None).unwrap();
        restarted_store.flush_disk_writes();

        // 20 turns total retained: fresh-turn + newest 19 old turns (04..=22); 00..=03 pruned.
        for idx in 0..4u64 {
            assert!(!snap_root.join(format!("old-turn-{idx:02}")).exists());
        }
        for idx in 4..23u64 {
            assert!(snap_root.join(format!("old-turn-{idx:02}")).exists());
        }
        assert!(snap_root.join("fresh-turn").exists());

        // Unsaved conflict backups must never be removed by automatic pruning.
        for idx in 0..23u64 {
            assert!(snap_root.join(format!("unsaved-{idx:02}-note.md")).exists());
        }

        // Age pruning: at +8 days, unprotected turns (>7 days) are pruned while protected
        // turns survive; unsaved backups are always preserved.
        let mut protected = HashSet::new();
        protected.insert("old-turn-04".to_string());
        let after_8_days = base_time + Duration::from_secs(8 * 24 * 3600);
        prune_disk_snapshots_at(vault.path(), Some(&protected), after_8_days).unwrap();
        assert!(snap_root.join("old-turn-04").exists());
        assert!(!snap_root.join("old-turn-05").exists());
        assert!(snap_root.join("unsaved-00-note.md").exists());
        assert!(snap_root.join("unsaved-22-note.md").exists());

        // Even at +30 days, unsaved conflict backups remain untouched by automatic pruning.
        let after_30_days = base_time + Duration::from_secs(30 * 24 * 3600);
        prune_disk_snapshots_at(vault.path(), Some(&protected), after_30_days).unwrap();
        assert!(snap_root.join("unsaved-00-note.md").exists());
        assert!(snap_root.join("unsaved-22-note.md").exists());
        assert!(snap_root.join("old-turn-04").exists());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_beread_ancestor_on_prune_and_clear() {
        use std::os::unix::fs::symlink;

        let vault = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let outside_snaps = outside.path().join("snapshots");
        std_fs::create_dir_all(outside_snaps.join("turn-outside")).unwrap();
        std_fs::write(outside_snaps.join("turn-outside").join("keep.md"), "keep").unwrap();

        symlink(outside.path(), vault.path().join(".beread")).unwrap();

        let prune_err = prune_disk_snapshots(vault.path(), None).unwrap_err();
        assert_eq!(prune_err.code, "UNSAFE_SNAPSHOT_PATH");

        let store = SnapshotStore::default();
        let clear_err = clear_snapshot_storage_for_root(vault.path(), &store).unwrap_err();
        assert_eq!(clear_err.code, "UNSAFE_SNAPSHOT_PATH");
        assert!(outside_snaps.join("turn-outside").join("keep.md").exists());
    }

    #[test]
    fn disk_pruning_enforces_100_mib_size_budget_and_reports_and_clears_usage() {
        let vault_a = TempDir::new().unwrap();
        let vault_b = TempDir::new().unwrap();
        let snap_root_a = vault_a.path().join(".beread").join("snapshots");
        std_fs::create_dir_all(&snap_root_a).unwrap();

        let now = SystemTime::now();
        // Create three 40 MiB turns (total 120 MiB > 100 MiB cap).
        let big_payload = vec![b'x'; 40 * 1024 * 1024];
        for (idx, age_mins) in [(1u64, 30u64), (2, 20), (3, 10)] {
            let dir = snap_root_a.join(format!("big-{idx}"));
            std_fs::create_dir_all(&dir).unwrap();
            let file_path = dir.join("blob.md");
            std_fs::write(&file_path, &big_payload).unwrap();
            set_file_mtime(&file_path, now - Duration::from_secs(age_mins * 60));
        }

        prune_disk_snapshots_at(vault_a.path(), None, now).unwrap();
        // Oldest big-1 is pruned; big-2 and big-3 (80 MiB total <= 100 MiB) stay.
        assert!(!snap_root_a.join("big-1").exists());
        assert!(snap_root_a.join("big-2").exists());
        assert!(snap_root_a.join("big-3").exists());

        let usage = snapshot_storage_usage_for_root(vault_a.path()).unwrap();
        assert_eq!(usage.file_count, 2);
        assert_eq!(usage.cleanable_count, 2);
        assert_eq!(usage.total_bytes, 80 * 1024 * 1024);
        assert_eq!(usage.cleanable_bytes, usage.total_bytes);

        let usage_json = serde_json::to_value(&usage).unwrap();
        assert!(usage_json.get("dirPath").is_some());
        assert!(usage_json.get("totalBytes").is_some());
        assert!(usage_json.get("fileCount").is_some());
        assert!(usage_json.get("cleanableBytes").is_some());
        assert!(usage_json.get("cleanableCount").is_some());

        // Populate SnapshotStore for both vaults, then clear only vault A.
        let store = SnapshotStore::default();
        std_fs::write(vault_a.path().join("a.md"), "a").unwrap();
        std_fs::write(vault_b.path().join("b.md"), "b").unwrap();
        capture_pre_turn_internal(&store, vault_a.path(), "turn-a", None).unwrap();
        capture_pre_turn_internal(&store, vault_b.path(), "turn-b", None).unwrap();

        let cleared = clear_snapshot_storage_for_root(vault_a.path(), &store).unwrap();
        assert_eq!(cleared.total_bytes, 0);
        assert_eq!(cleared.file_count, 0);
        assert_eq!(cleared.cleanable_bytes, 0);
        assert_eq!(cleared.cleanable_count, 0);
        assert!(store.turn_ids_for_vault(vault_a.path()).is_empty());
        assert!(store.turn_ids_for_vault(vault_b.path()).contains("turn-b"));
    }

    #[test]
    fn remaps_snapshot_paths_across_file_and_folder_moves_without_losing_moved_files_on_revert() {
        let dir = TempDir::new().unwrap();
        std_fs::write(dir.path().join("edited_by_ai.md"), "# Original AI\n\nBody.\n").unwrap();
        std_fs::write(dir.path().join("untouched.md"), "# Keep Me\n").unwrap();
        std_fs::write(dir.path().join("asset.png"), b"png-bytes").unwrap();

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-move", None).unwrap();

        // Simulate AI turn modifying edited_by_ai.md and creating ai_created.md
        std_fs::write(
            dir.path().join("edited_by_ai.md"),
            "# Original AI\n\nAI changed body.\n",
        )
        .unwrap();
        std_fs::write(dir.path().join("ai_created.md"), "# Created by AI\n").unwrap();
        record_turn_attributed_paths(
            &store,
            dir.path(),
            "turn-move",
            &["edited_by_ai.md".to_string(), "ai_created.md".to_string()],
        );

        // User creates subfolder and moves files into it via rename_vault_entry_with_snapshots
        crate::fs::create_vault_folder_internal(dir.path(), "notes").unwrap();
        let moved_edited = crate::fs::rename_vault_entry_with_snapshots(
            dir.path(),
            "edited_by_ai.md",
            "notes/edited_by_ai.md",
            Some(&store),
        )
        .unwrap();
        crate::fs::rename_vault_entry_with_snapshots(
            dir.path(),
            "untouched.md",
            "notes/untouched.md",
            Some(&store),
        )
        .unwrap();
        crate::fs::rename_vault_entry_with_snapshots(
            dir.path(),
            "asset.png",
            "notes/asset.png",
            Some(&store),
        )
        .unwrap();
        crate::fs::rename_vault_entry_with_snapshots(
            dir.path(),
            "ai_created.md",
            "notes/ai_created.md",
            Some(&store),
        )
        .unwrap();

        // Move entire folder notes -> archive/notes
        crate::fs::create_vault_folder_internal(dir.path(), "archive").unwrap();
        crate::fs::rename_vault_entry_with_snapshots(
            dir.path(),
            "notes",
            "archive/notes",
            Some(&store),
        )
        .unwrap();
        drop(moved_edited);

        // Diffs and block rejection resolve cleanly at the final moved path
        let diffs = compute_turn_diffs_internal(&store, "turn-move", Some(dir.path())).unwrap();
        let edited_diff = diffs
            .iter()
            .find(|d| d.rel_path == "archive/notes/edited_by_ai.md")
            .expect("expected diff at moved path");
        assert!(!edited_diff.created);
        assert_eq!(edited_diff.blocks.len(), 1);

        // Reverting turn restores pre-turn content at moved path, keeps moved untouched/asset files,
        // does not recreate old root copies, and removes the moved AI-created file.
        revert_ai_turn_internal(&store, &suppression, "turn-move", Some(dir.path())).unwrap();

        assert!(!dir.path().join("edited_by_ai.md").exists());
        assert!(!dir.path().join("untouched.md").exists());
        assert!(!dir.path().join("asset.png").exists());
        assert!(!dir.path().join("archive/notes/ai_created.md").exists());

        assert_eq!(
            std_fs::read_to_string(dir.path().join("archive/notes/edited_by_ai.md")).unwrap(),
            "# Original AI\n\nBody.\n"
        );
        assert_eq!(
            std_fs::read_to_string(dir.path().join("archive/notes/untouched.md")).unwrap(),
            "# Keep Me\n"
        );
        assert_eq!(
            std_fs::read(dir.path().join("archive/notes/asset.png")).unwrap(),
            b"png-bytes"
        );
    }

    #[test]
    fn split_logical_blocks_handles_self_closing_multiline_html_and_long_fences() {
        let doc = concat!(
            "# Heading\n\n",
            "<div class=\"spacer\" />\n\n",
            "<div\n",
            "  class=\"card\"\n",
            "  data-expr=\"a > b\"\n",
            ">\n",
            "  <div class=\"inner\" />\n",
            "  <span>Body</span>\n",
            "</div>\n\n",
            "````markdown\n",
            "```rust\n",
            "fn main() {}\n",
            "```\n",
            "````\n\n",
            "Final paragraph.\n",
        );

        let blocks = split_logical_blocks(doc);
        assert_eq!(blocks.len(), 5);
        assert_eq!(blocks[0].block_type, BlockType::Markdown);
        assert_eq!(blocks[0].raw, "# Heading\n");

        assert_eq!(blocks[1].block_type, BlockType::Html);
        assert_eq!(blocks[1].raw, "<div class=\"spacer\" />\n");

        assert_eq!(blocks[2].block_type, BlockType::Html);
        assert!(blocks[2].raw.starts_with("<div\n"));
        assert!(blocks[2].raw.ends_with("</div>\n"));

        assert_eq!(blocks[3].block_type, BlockType::Markdown);
        assert!(blocks[3].raw.starts_with("````markdown\n"));
        assert!(blocks[3].raw.contains("fn main() {}"));
        assert!(blocks[3].raw.ends_with("````\n"));

        assert_eq!(blocks[4].block_type, BlockType::Markdown);
        assert_eq!(blocks[4].raw, "Final paragraph.\n");
    }

    #[test]
    fn diff_logical_blocks_eof_removed_uses_file_last_line() {
        let old = "# Title\n\nLine three\nLine four\n\nRemoved tail\n";
        let new = "# Title\n\nLine three\nLine four\n";

        let diffs = diff_logical_blocks(old, new);
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].kind, DiffKind::Removed);
        assert_eq!(diffs[0].new_start_byte, new.len());
        assert_eq!(diffs[0].new_start_line, 4);
        assert_eq!(diffs[0].new_end_line, 4);
    }

    #[test]
    fn revert_detects_external_modification_and_never_deletes_unscanned_files() {
        let dir = TempDir::new().unwrap();
        let note = dir.path().join("note.md");
        std_fs::write(&note, "# Original\n").unwrap();

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-ext", None).unwrap();

        std_fs::write(&note, "# AI Edit\n").unwrap();
        let diffs = compute_turn_diffs_internal(&store, "turn-ext", Some(dir.path())).unwrap();
        assert_eq!(diffs.len(), 1);

        // User edits note.md after the AI turn completed.
        std_fs::write(&note, "# User Follow-up Edit\n").unwrap();

        let err =
            revert_ai_turn_internal(&store, &suppression, "turn-ext", Some(dir.path())).unwrap_err();
        assert_eq!(err.code, "EXTERNAL_MODIFIED");
        assert_eq!(
            std_fs::read_to_string(&note).unwrap(),
            "# User Follow-up Edit\n"
        );

        // Empty-manifest turn (no disk changes during turn) must record Some({}) and never
        // clobber subsequent user edits or delete subsequently created files on revert.
        capture_pre_turn_internal(&store, dir.path(), "turn-noop", None).unwrap();
        let noop_diffs = compute_turn_diffs_internal(&store, "turn-noop", Some(dir.path())).unwrap();
        assert!(noop_diffs.is_empty());
        std_fs::write(&note, "# User Post-Noop Edit\n").unwrap();
        let later_note = dir.path().join("later.md");
        std_fs::write(&later_note, "# Created Later\n").unwrap();
        let noop_reverted =
            revert_ai_turn_internal(&store, &suppression, "turn-noop", Some(dir.path())).unwrap();
        assert!(noop_reverted.is_empty());
        assert_eq!(
            std_fs::read_to_string(&note).unwrap(),
            "# User Post-Noop Edit\n"
        );
        assert!(later_note.exists());

        // Unfinalized snapshot (post_turn_manifest: None) must refuse unsafe fallback revert.
        capture_pre_turn_internal(&store, dir.path(), "turn-unfinalized", None).unwrap();
        let unfinalized_err =
            revert_ai_turn_internal(&store, &suppression, "turn-unfinalized", Some(dir.path()))
                .unwrap_err();
        assert_eq!(unfinalized_err.code, "MANIFEST_MISSING");

        // Incomplete existing_files scan must NEVER delete arbitrary files or mark existing files created.
        let dir2 = TempDir::new().unwrap();
        let canon2 = std_fs::canonicalize(dir2.path()).unwrap();
        let tracked = canon2.join("tracked.md");
        let existing_unbaselined = canon2.join("existing_big.md");
        let unrelated = canon2.join("unrelated.md");
        std_fs::write(&tracked, "# Tracked\n").unwrap();
        std_fs::write(&existing_unbaselined, "# Pre-existing\n").unwrap();
        std_fs::write(&unrelated, "# Unrelated\n").unwrap();

        let mut baseline = HashMap::new();
        baseline.insert(
            tracked.clone(),
            FileBaseline {
                rel_path: "tracked.md".to_string(),
                bytes: Arc::from(b"# Tracked\n".as_slice()),
                stat: None,
            },
        );
        let mut existing_set = HashSet::new();
        existing_set.insert(tracked.clone());
        existing_set.insert(existing_unbaselined.clone());

        let store2 = SnapshotStore::default();
        store2.insert_turn(TurnSnapshot {
            turn_id: "turn-incomplete".to_string(),
            vault_root: canon2.clone(),
            created_ms: 0,
            warning: None,
            files: Arc::new(baseline),
            existing_files: Arc::new(existing_set),
            existing_dirs: Arc::new(HashSet::new()),
            existing_scan_complete: false,
            attributed_paths: Some(HashSet::from([tracked.clone(), unrelated.clone()])),
            post_turn_manifest: None,
            accepted_block_fingerprints: HashSet::new(),
            accepted_whole_files: HashSet::new(),
            cached_diffs: None,
        });

        std_fs::write(&tracked, "# Tracked AI\n").unwrap();
        let diffs2 = compute_turn_diffs_internal(&store2, "turn-incomplete", Some(&canon2)).unwrap();
        assert_eq!(diffs2.len(), 1);
        assert_eq!(diffs2[0].rel_path, "tracked.md");

        revert_ai_turn_internal(&store2, &suppression, "turn-incomplete", Some(&canon2)).unwrap();
        assert_eq!(std_fs::read_to_string(&tracked).unwrap(), "# Tracked\n");
        assert!(existing_unbaselined.exists());
        assert!(unrelated.exists());
    }

    #[test]
    fn reject_and_accept_block_diffs_preserve_separators_delete_empty_created_and_verify_sha() {
        let dir = TempDir::new().unwrap();
        let doc = dir.path().join("doc.md");
        let original = "# Title\n\nPara A.\n\nAnchor 1.\n\nAnchor 2.\n\nTail para.\n";
        std_fs::write(&doc, original).unwrap();

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-blocks", None).unwrap();

        // AI modifies Para A, inserts Added between Anchor 1 and Anchor 2, removes Tail para, and creates new.md.
        let edited = "# Title\n\nPara A edited.\n\nAnchor 1.\n\nAdded block.\n\nAnchor 2.\n";
        std_fs::write(&doc, edited).unwrap();
        let created = dir.path().join("new.md");
        std_fs::write(&created, "# Brand New\n").unwrap();
        record_turn_attributed_paths(
            &store,
            dir.path(),
            "turn-blocks",
            &["doc.md".to_string(), "new.md".to_string()],
        );

        let diffs = compute_turn_diffs_internal(&store, "turn-blocks", Some(dir.path())).unwrap();
        let doc_diff = diffs.iter().find(|d| d.rel_path == "doc.md").unwrap();
        assert_eq!(doc_diff.blocks.len(), 3);
        let modified_id = doc_diff
            .blocks
            .iter()
            .find(|b| b.kind == DiffKind::Modified)
            .unwrap()
            .block_id
            .clone();
        let added_id = doc_diff
            .blocks
            .iter()
            .find(|b| b.kind == DiffKind::Added)
            .unwrap()
            .block_id
            .clone();
        let removed_id = doc_diff
            .blocks
            .iter()
            .find(|b| b.kind == DiffKind::Removed)
            .unwrap()
            .block_id
            .clone();

        // Wrong expected_sha256 is rejected with EXTERNAL_MODIFIED.
        let bad_sha = reject_block_diff_internal(
            &store,
            &suppression,
            dir.path(),
            "turn-blocks",
            "doc.md",
            &added_id,
            Some("deadbeef"),
        )
        .unwrap_err();
        assert_eq!(bad_sha.code, "EXTERNAL_MODIFIED");

        // Accept the Modified block first, then reject Added and Removed.
        let (_, after_accept) =
            accept_block_diff_internal(&store, dir.path(), "turn-blocks", "doc.md", &modified_id)
                .unwrap();
        let after_accept_doc = after_accept.iter().find(|d| d.rel_path == "doc.md").unwrap();
        assert_eq!(after_accept_doc.blocks.len(), 2);

        // Reject Added block -> blank-line separator cleanly removed.
        let (wr1, after_reject_added, _) = reject_block_diff_internal(
            &store,
            &suppression,
            dir.path(),
            "turn-blocks",
            "doc.md",
            &added_id,
            None,
        )
        .unwrap();
        assert_eq!(
            std_fs::read_to_string(&doc).unwrap(),
            "# Title\n\nPara A edited.\n\nAnchor 1.\n\nAnchor 2.\n"
        );
        // Accepted modified block stays excluded; only Removed block remains for doc.md.
        let rem_doc = after_reject_added
            .iter()
            .find(|d| d.rel_path == "doc.md")
            .unwrap();
        assert_eq!(rem_doc.blocks.len(), 1);
        assert_eq!(rem_doc.blocks[0].kind, DiffKind::Removed);

        // Reject Removed block using the updated sha256 -> blank-line separator restored cleanly.
        let (_, after_reject_removed, _) = reject_block_diff_internal(
            &store,
            &suppression,
            dir.path(),
            "turn-blocks",
            "doc.md",
            &rem_doc.blocks[0].block_id,
            Some(&wr1.sha256),
        )
        .unwrap();
        assert_eq!(
            std_fs::read_to_string(&doc).unwrap(),
            "# Title\n\nPara A edited.\n\nAnchor 1.\n\nAnchor 2.\n\nTail para.\n"
        );
        assert!(!after_reject_removed.iter().any(|d| d.rel_path == "doc.md"));
        let _ = removed_id;

        // Rejecting the only Added block in newly created new.md deletes the file.
        let created_diff = after_reject_removed
            .iter()
            .find(|d| d.rel_path == "new.md")
            .unwrap();
        assert!(created_diff.created);
        assert_eq!(created_diff.blocks.len(), 1);
        let (_, final_diffs, _) = reject_block_diff_internal(
            &store,
            &suppression,
            dir.path(),
            "turn-blocks",
            "new.md",
            &created_diff.blocks[0].block_id,
            None,
        )
        .unwrap();
        assert!(!created.exists());
        assert!(final_diffs.is_empty());
    }

    #[test]
    fn capture_verifies_bytes_even_when_size_and_mtime_match() {
        let dir = TempDir::new().unwrap();
        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();
        let doc = dir.path().join("note.md");

        let fixed_mtime = SystemTime::now() - Duration::from_secs(60);
        std_fs::write(&doc, "aaaa\n").unwrap();
        std_fs::File::options()
            .write(true)
            .open(&doc)
            .unwrap()
            .set_modified(fixed_mtime)
            .unwrap();

        capture_pre_turn_internal(&store, dir.path(), "turn-1", None).unwrap();

        // External tool replaces content with identical byte length and preserved mtime.
        std_fs::write(&doc, "bbbb\n").unwrap();
        std_fs::File::options()
            .write(true)
            .open(&doc)
            .unwrap()
            .set_modified(fixed_mtime)
            .unwrap();

        capture_pre_turn_internal(&store, dir.path(), "turn-2", None).unwrap();

        // Turn 2 AI edits the file, then user reverts Turn 2.
        std_fs::write(&doc, "cccc\n").unwrap();
        let _ = compute_turn_diffs_internal(&store, "turn-2", Some(dir.path())).unwrap();
        revert_ai_turn_internal(&store, &suppression, "turn-2", Some(dir.path())).unwrap();

        // Must restore pre-turn-2 external content ("bbbb\n"), NOT stale turn-1 bytes ("aaaa\n").
        assert_eq!(std_fs::read_to_string(&doc).unwrap(), "bbbb\n");
    }

    #[test]
    fn accept_all_block_diffs_marks_all_remaining_blocks_accepted_and_clears_cache() {
        let dir = TempDir::new().unwrap();
        let doc_a = dir.path().join("a.md");
        let doc_b = dir.path().join("b.md");
        std_fs::write(&doc_a, "# A\n\nPara 1.\n\nPara 2.\n").unwrap();
        std_fs::write(&doc_b, "# B\n\nOriginal.\n").unwrap();

        let store = SnapshotStore::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-accept-all", None).unwrap();

        std_fs::write(&doc_a, "# A\n\nPara 1 edited.\n\nPara 2 edited.\n").unwrap();
        std_fs::write(&doc_b, "# B\n\nUpdated.\n").unwrap();

        let before =
            compute_turn_diffs_internal(&store, "turn-accept-all", Some(dir.path())).unwrap();
        assert_eq!(before.len(), 2);
        assert!(before.iter().map(|d| d.blocks.len()).sum::<usize>() >= 3);

        let vault_root =
            accept_all_block_diffs_internal(&store, dir.path(), "turn-accept-all").unwrap();
        assert_eq!(vault_root, std_fs::canonicalize(dir.path()).unwrap());

        // cached_diffs must be cleared for this turn.
        {
            let key = TurnSnapshotKey::new(dir.path(), "turn-accept-all");
            let table = store.turns.lock().unwrap();
            let snap = table.entries.get(&key).unwrap();
            assert!(snap.cached_diffs.is_none());
            assert!(snap.accepted_block_fingerprints.len() >= 3);
        }

        // Subsequent diff computation must see zero remaining unaccepted blocks.
        let after =
            compute_turn_diffs_internal(&store, "turn-accept-all", Some(dir.path())).unwrap();
        assert!(after.is_empty());

        // Unknown turn returns SNAPSHOT_NOT_FOUND.
        let err = accept_all_block_diffs_internal(&store, dir.path(), "missing-turn").unwrap_err();
        assert_eq!(err.code, "SNAPSHOT_NOT_FOUND");
    }

    #[test]
    fn accept_all_block_diffs_recomputes_live_diffs_after_external_insertion_shifts_ids() {
        let dir = TempDir::new().unwrap();
        let doc = dir.path().join("doc.md");
        std_fs::write(&doc, "# Title\n\nPara 1.\n\nPara 2.\n").unwrap();

        let store = SnapshotStore::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-shift", None).unwrap();

        // AI edits Para 2 -> cached_diffs has 1 diff (blk-0 for Para 2).
        std_fs::write(&doc, "# Title\n\nPara 1.\n\nPara 2 AI edited.\n").unwrap();
        let cached =
            compute_turn_diffs_internal(&store, "turn-shift", Some(dir.path())).unwrap();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].blocks.len(), 1);

        // File is modified after cache was built, inserting an earlier block that shifts block IDs.
        std_fs::write(
            &doc,
            "# Title\n\nInserted earlier block.\n\nPara 1.\n\nPara 2 AI edited.\n",
        )
        .unwrap();

        // accept_all_block_diffs_internal must recompute live diffs rather than accepting only stale blk-0.
        accept_all_block_diffs_internal(&store, dir.path(), "turn-shift").unwrap();

        let remaining =
            compute_turn_diffs_internal(&store, "turn-shift", Some(dir.path())).unwrap();
        assert!(remaining.is_empty());
    }

    #[test]
    fn rejects_invalid_turn_id_traversal_characters() {
        let dir = TempDir::new().unwrap();
        std_fs::write(dir.path().join("note.md"), "# Note\n").unwrap();
        let store = SnapshotStore::default();

        for bad_id in ["", ".", "..", "../escape", "sub/turn", "sub\\turn", "turn 1", "turn:1"] {
            let err = capture_pre_turn_internal(&store, dir.path(), bad_id, None).unwrap_err();
            assert_eq!(err.code, "INVALID_TURN_ID", "expected INVALID_TURN_ID for {bad_id:?}");
        }
        assert!(capture_pre_turn_internal(&store, dir.path(), "turn_OK-1.2", None).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escapes_across_capture_backup_eligibility_and_revert() {
        use std::os::unix::fs::symlink;

        let vault = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let canon_vault = std_fs::canonicalize(vault.path()).unwrap();
        std_fs::write(canon_vault.join("note.md"), "# Original\n").unwrap();
        std_fs::write(outside.path().join("secret.md"), "# Secret\n").unwrap();

        // 1. Symlinked ancestor directory inside vault must fail resolve_safe_vault_target & eligibility.
        symlink(outside.path(), canon_vault.join("link_out")).unwrap();
        assert!(resolve_safe_vault_target(&canon_vault, "link_out/secret.md").is_none());
        assert!(!is_eligible_vault_regular_file(
            &canon_vault,
            &canon_vault.join("link_out/secret.md"),
        ));

        // 2. Symlinked .beread directory must fail capture_pre_turn_internal and save_unsaved_backup_inner.
        let outside_beread = TempDir::new().unwrap();
        symlink(outside_beread.path(), canon_vault.join(".beread")).unwrap();
        let store = SnapshotStore::default();
        let cap_err = capture_pre_turn_internal(&store, &canon_vault, "turn-sym", None).unwrap_err();
        assert_eq!(cap_err.code, "UNSAFE_SNAPSHOT_PATH");
        let bak_err = save_unsaved_backup_inner(
            Some(&canon_vault),
            canon_vault.as_path(),
            &ExternalFileRegistry::default(),
            "note.md",
            "# Draft\n",
        )
        .unwrap_err();
        assert_eq!(bak_err.code, "UNSAFE_SNAPSHOT_PATH");

        // 3. Manifest rel_path escaping vault via traversal or symlink must be rejected in revert_ai_turn_internal.
        let suppression = SuppressionRegistry::default();
        let mut manifest = HashMap::new();
        manifest.insert(
            "link_out/secret.md".to_string(),
            PostTurnFileState {
                existed_before: false,
                post_turn_sha256: sha256_hex(b"# Secret\n"),
            },
        );
        store.insert_turn(TurnSnapshot {
            turn_id: "turn-bad-manifest".to_string(),
            vault_root: canon_vault.clone(),
            created_ms: 0,
            warning: None,
            files: Arc::new(HashMap::new()),
            existing_files: Arc::new(HashSet::new()),
            existing_dirs: Arc::new(HashSet::new()),
            existing_scan_complete: true,
            attributed_paths: None,
            post_turn_manifest: Some(manifest),
            accepted_block_fingerprints: HashSet::new(),
            accepted_whole_files: HashSet::new(),
            cached_diffs: None,
        });
        let revert_err =
            revert_ai_turn_internal(&store, &suppression, "turn-bad-manifest", Some(&canon_vault))
                .unwrap_err();
        assert_eq!(revert_err.code, "PATH_OUTSIDE_VAULT");
        assert!(outside.path().join("secret.md").exists());
    }

    #[test]
    fn accept_b_then_reject_a_preserves_block_c_and_handles_edge_cases() {
        let dir = TempDir::new().unwrap();
        let doc = dir.path().join("doc.md");
        let bin = dir.path().join("asset.bin");
        let empty_doc = dir.path().join("empty.md");
        let untouched = dir.path().join("untouched.md");
        let no_nl = dir.path().join("no_nl.md");

        std_fs::write(&doc, "Block A.\n\nAnchor 1.\n\nBlock B.\n\nAnchor 2.\n\nBlock C.\n")
            .unwrap();
        std_fs::write(&bin, [0xffu8, 0x00, 0xfe, 0x01]).unwrap();
        std_fs::write(&empty_doc, "").unwrap();
        std_fs::write(&untouched, "Same\n").unwrap();
        std_fs::write(&no_nl, "First").unwrap();

        let fixed_mtime = SystemTime::now() - Duration::from_secs(60);
        set_file_mtime(&untouched, fixed_mtime);

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-abc", None).unwrap();

        // Modify A, B, C; delete binary & empty files; edit no_nl adding a second block after a newline.
        std_fs::write(
            &doc,
            "Block A edited.\n\nAnchor 1.\n\nBlock B edited.\n\nAnchor 2.\n\nBlock C edited.\n",
        )
        .unwrap();
        std_fs::remove_file(&bin).unwrap();
        std_fs::remove_file(&empty_doc).unwrap();
        std_fs::write(&no_nl, "First edited\n\nSecond block\n").unwrap();

        let diffs = compute_turn_diffs_internal(&store, "turn-abc", Some(dir.path())).unwrap();
        let doc_diff = diffs.iter().find(|d| d.rel_path == "doc.md").unwrap();
        assert_eq!(doc_diff.blocks.len(), 3);
        let id_a = doc_diff.blocks[0].block_id.clone();
        let id_b = doc_diff.blocks[1].block_id.clone();

        // Binary files are skipped during snapshot capture; deleted empty markdown produces 0 blocks.
        assert!(!diffs.iter().any(|d| d.rel_path == "asset.bin"));
        let empty_diff = diffs.iter().find(|d| d.rel_path == "empty.md").unwrap();
        assert!(empty_diff.deleted);
        assert!(empty_diff.blocks.is_empty());

        // Direct non-UTF-8 baseline deletion also produces 0 blocks (not lossy UTF-8 garbage).
        let bin_base = FileBaseline {
            rel_path: "asset.bin".to_string(),
            bytes: Arc::from([0xffu8, 0x00, 0xfe, 0x01].as_slice()),
            stat: None,
        };
        let bin_diff = compute_single_file_diff_with_state(dir.path(), &bin, Some(&bin_base), false)
            .diff
            .unwrap();
        assert!(bin_diff.deleted);
        assert!(bin_diff.blocks.is_empty());

        // Accept B (diff-2), then reject A (diff-1): Block C must NOT be swallowed by renumbered diff-2!
        let (_, after_accept_b) =
            accept_block_diff_internal(&store, dir.path(), "turn-abc", "doc.md", &id_b).unwrap();
        let doc_after_b = after_accept_b.iter().find(|d| d.rel_path == "doc.md").unwrap();
        assert_eq!(doc_after_b.blocks.len(), 2);

        let (_, after_reject_a, _) = reject_block_diff_internal(
            &store,
            &suppression,
            dir.path(),
            "turn-abc",
            "doc.md",
            &id_a,
            None,
        )
        .unwrap();
        let doc_after_a = after_reject_a
            .iter()
            .find(|d| d.rel_path == "doc.md")
            .expect("Block C must still remain after accepting B and rejecting A");
        assert_eq!(doc_after_a.blocks.len(), 1);
        assert_eq!(doc_after_a.blocks[0].new_text.as_deref(), Some("Block C edited.\n"));

        // Unknown block_id on accept_block_diff_internal returns BLOCK_NOT_FOUND.
        let missing_err =
            accept_block_diff_internal(&store, dir.path(), "turn-abc", "doc.md", "diff-999")
                .unwrap_err();
        assert_eq!(missing_err.code, "BLOCK_NOT_FOUND");

        // Rejecting Modified block in no_nl.md appends newline so "First" and "Second block" never fuse.
        let no_nl_diff = diffs.iter().find(|d| d.rel_path == "no_nl.md").unwrap();
        let first_mod = no_nl_diff
            .blocks
            .iter()
            .find(|b| b.kind == DiffKind::Modified)
            .unwrap();
        reject_block_diff_internal(
            &store,
            &suppression,
            dir.path(),
            "turn-abc",
            "no_nl.md",
            &first_mod.block_id,
            None,
        )
        .unwrap();
        assert_eq!(
            std_fs::read_to_string(&no_nl).unwrap(),
            "First\n\nSecond block\n"
        );

        // Post-turn user edit on a file absent from post_turn_manifest must fail with EXTERNAL_MODIFIED.
        std_fs::write(&untouched, "Diff\n").unwrap();
        set_file_mtime(&untouched, fixed_mtime);
        let ext_err = reject_block_diff_internal(
            &store,
            &suppression,
            dir.path(),
            "turn-abc",
            "untouched.md",
            "diff-1",
            None,
        )
        .unwrap_err();
        assert_eq!(ext_err.code, "EXTERNAL_MODIFIED");

        // accept_all_block_diffs_internal also accepts 0-block deleted binary diffs.
        accept_all_block_diffs_internal(&store, dir.path(), "turn-abc").unwrap();
        let after_all = compute_turn_diffs_internal(&store, "turn-abc", Some(dir.path())).unwrap();
        assert!(after_all.is_empty());

        // Same-length same-mtime modification is still detected by compute_turn_diffs_internal.
        let store_fast = SnapshotStore::default();
        let fast_doc = dir.path().join("fast.md");
        std_fs::write(&fast_doc, "aaaa\n").unwrap();
        set_file_mtime(&fast_doc, fixed_mtime);
        capture_pre_turn_internal(&store_fast, dir.path(), "turn-fast", None).unwrap();
        std_fs::write(&fast_doc, "bbbb\n").unwrap();
        set_file_mtime(&fast_doc, fixed_mtime);
        let fast_diffs =
            compute_turn_diffs_internal(&store_fast, "turn-fast", Some(dir.path())).unwrap();
        assert_eq!(fast_diffs.len(), 1);
        assert_eq!(fast_diffs[0].rel_path, "fast.md");
    }

    #[test]
    fn external_unsaved_backup_writes_to_app_data_scratch_dir_without_touching_user_folder() {
        let user_dir = TempDir::new().unwrap();
        let app_dir = TempDir::new().unwrap();
        let ext_file = user_dir.path().join("loose-note.md");
        std_fs::write(&ext_file, "# Disk\n").unwrap();
        let ext_path = ext_file.to_string_lossy().into_owned();

        let external = ExternalFileRegistry::default();
        let unauth_err =
            save_unsaved_backup_inner(None, app_dir.path(), &external, &ext_path, "# Draft\n")
                .unwrap_err();
        assert_eq!(unauth_err.code, "PATH_OUTSIDE_VAULT");

        external.authorize(&ext_path).unwrap();
        let saved =
            save_unsaved_backup_inner(None, app_dir.path(), &external, &ext_path, "# Draft\n")
                .unwrap();
        let saved_path = PathBuf::from(&saved);
        assert!(saved_path.exists());
        assert_eq!(std_fs::read_to_string(&saved_path).unwrap(), "# Draft\n");
        assert!(saved_path.starts_with(app_dir.path().join("scratch-snapshots").join("unsaved")));
        assert!(!user_dir.path().join(".beread").exists());
    }

    #[test]
    fn capture_skips_oversized_and_binary_files_and_warns_without_failing_turn() {
        let dir = TempDir::new().unwrap();
        let clean_dir = TempDir::new().unwrap();
        let capped_dir = TempDir::new().unwrap();
        std_fs::write(dir.path().join("note.md"), "# Note\n").unwrap();
        std_fs::write(dir.path().join("notes.txt"), "plain text\n").unwrap();
        std_fs::write(dir.path().join("photo.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        std_fs::write(dir.path().join("blob.dat"), [0xffu8, 0x00, 0xfe, 0x01]).unwrap();
        std_fs::write(
            dir.path().join("huge.md"),
            vec![b'a'; MAX_SNAPSHOT_FILE_BYTES + 1],
        )
        .unwrap();

        let store = SnapshotStore::default();
        let summary = capture_pre_turn_internal(&store, dir.path(), "turn-oversized", None)
            .expect("oversized and binary files must never fail a turn");
        assert_eq!(summary.file_count, 2);
        assert!(summary
            .warning
            .as_deref()
            .is_some_and(|w| w.contains("oversized")));

        let summary_json = serde_json::to_value(&summary).unwrap();
        assert_eq!(summary_json.get("turnId").and_then(|v| v.as_str()), Some("turn-oversized"));
        assert_eq!(summary_json.get("fileCount").and_then(|v| v.as_u64()), Some(2));
        assert!(summary_json.get("totalBytes").is_some());
        assert!(summary_json.get("createdMs").is_some());
        assert!(summary_json.get("warning").and_then(|v| v.as_str()).is_some());

        // Clean vault without limit skips omits the optional warning field in JSON.
        std_fs::write(clean_dir.path().join("clean.md"), "# Clean\n").unwrap();
        std_fs::write(clean_dir.path().join("img.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let clean = capture_pre_turn_internal(&store, clean_dir.path(), "turn-clean", None).unwrap();
        assert_eq!(clean.file_count, 1);
        assert!(clean.warning.is_none());
        let clean_json = serde_json::to_value(&clean).unwrap();
        assert!(clean_json.get("warning").is_none());

        // Exceeding file-count, total-bytes, and tracked-existing limits warns without failing.
        for idx in 0..4 {
            std_fs::write(
                capped_dir.path().join(format!("doc-{idx}.md")),
                format!("content number {idx}!!\n"),
            )
            .unwrap();
        }
        let capped = capture_pre_turn_with_limits(
            &store,
            capped_dir.path(),
            "turn-capped",
            Some(vec!["doc-3.md".to_string()]),
            CaptureLimits {
                max_existing_files: 2,
                max_snapshot_files: 2,
                max_file_bytes: 1024,
                max_total_bytes: 25,
            },
        )
        .expect("exceeding vault limits must warn rather than fail the turn");
        assert_eq!(capped.file_count, 1);
        assert!(capped.warning.is_some());
        let key = TurnSnapshotKey::new(capped_dir.path(), "turn-capped");
        let canon_capped = canonicalize_vault_root(capped_dir.path());
        let table = store.turns.lock().unwrap();
        let snap = table.entries.get(&key).unwrap();
        assert!(snap.files.contains_key(&canon_capped.join("doc-3.md")));
        assert!(!snap.existing_scan_complete);
    }

    #[test]
    fn background_disk_copy_writes_and_respects_clear_without_blocking() {
        let dir = TempDir::new().unwrap();
        std_fs::write(dir.path().join("note.md"), "# Background Copy\n").unwrap();
        let store = SnapshotStore::default();

        capture_pre_turn_internal(&store, dir.path(), "turn-bg", None).unwrap();
        store.flush_disk_writes();

        let disk_copy = dir
            .path()
            .join(".beread")
            .join("snapshots")
            .join("turn-bg")
            .join("note.md");
        assert_eq!(std_fs::read_to_string(&disk_copy).unwrap(), "# Background Copy\n");
        let usage = snapshot_storage_usage_for_root(dir.path()).unwrap();
        assert_eq!(usage.file_count, 1);
        assert_eq!(usage.total_bytes, "# Background Copy\n".len() as u64);

        capture_pre_turn_internal(&store, dir.path(), "turn-bg-clear", None).unwrap();
        let cleared = clear_snapshot_storage_for_root(dir.path(), &store).unwrap();
        assert_eq!(cleared.total_bytes, 0);
        assert_eq!(cleared.file_count, 0);
        assert!(!dir
            .path()
            .join(".beread")
            .join("snapshots")
            .join("turn-bg-clear")
            .exists());
    }

    #[test]
    fn capture_reuses_unchanged_file_baseline_arc_and_rereads_modified() {
        let dir = TempDir::new().unwrap();
        let unchanged = dir.path().join("unchanged.md");
        let changed = dir.path().join("changed.md");
        std_fs::write(&unchanged, "# Stable Content\n").unwrap();
        std_fs::write(&changed, "# Version 1\n").unwrap();

        let store = SnapshotStore::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-r1", None).unwrap();

        std_fs::write(&changed, "# Version 2 (longer)\n").unwrap();
        capture_pre_turn_internal(&store, dir.path(), "turn-r2", None).unwrap();

        let canon = canonicalize_vault_root(dir.path());
        let table = store.turns.lock().unwrap();
        let t1 = table
            .entries
            .get(&TurnSnapshotKey::new(dir.path(), "turn-r1"))
            .unwrap();
        let t2 = table
            .entries
            .get(&TurnSnapshotKey::new(dir.path(), "turn-r2"))
            .unwrap();

        let u1 = &t1.files[&canon.join("unchanged.md")].bytes;
        let u2 = &t2.files[&canon.join("unchanged.md")].bytes;
        assert!(Arc::ptr_eq(u1, u2));

        let c1 = &t1.files[&canon.join("changed.md")].bytes;
        let c2 = &t2.files[&canon.join("changed.md")].bytes;
        assert!(!Arc::ptr_eq(c1, c2));
        assert_eq!(c2.as_ref(), b"# Version 2 (longer)\n");
    }

    #[test]
    fn same_turn_id_in_different_vaults_does_not_collide() {
        let vault_a = TempDir::new().unwrap();
        let vault_b = TempDir::new().unwrap();
        std_fs::write(vault_a.path().join("note.md"), "# Vault A Original\n").unwrap();
        std_fs::write(vault_b.path().join("note.md"), "# Vault B Original\n").unwrap();

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();

        capture_pre_turn_internal(&store, vault_a.path(), "shared-turn", None).unwrap();
        capture_pre_turn_internal(&store, vault_b.path(), "shared-turn", None).unwrap();

        assert!(store.turn_ids_for_vault(vault_a.path()).contains("shared-turn"));
        assert!(store.turn_ids_for_vault(vault_b.path()).contains("shared-turn"));

        std_fs::write(vault_a.path().join("note.md"), "# Vault A Edited\n").unwrap();
        std_fs::write(vault_b.path().join("note.md"), "# Vault B Edited\n").unwrap();

        let diffs_a =
            compute_turn_diffs_internal(&store, "shared-turn", Some(vault_a.path())).unwrap();
        let diffs_b =
            compute_turn_diffs_internal(&store, "shared-turn", Some(vault_b.path())).unwrap();
        assert_eq!(diffs_a.len(), 1);
        assert_eq!(diffs_b.len(), 1);
        assert_eq!(
            diffs_a[0].blocks[0].old_text.as_deref(),
            Some("# Vault A Original\n")
        );
        assert_eq!(
            diffs_b[0].blocks[0].old_text.as_deref(),
            Some("# Vault B Original\n")
        );

        revert_ai_turn_internal(&store, &suppression, "shared-turn", Some(vault_a.path())).unwrap();
        assert_eq!(
            std_fs::read_to_string(vault_a.path().join("note.md")).unwrap(),
            "# Vault A Original\n"
        );
        assert_eq!(
            std_fs::read_to_string(vault_b.path().join("note.md")).unwrap(),
            "# Vault B Edited\n"
        );

        revert_ai_turn_internal(&store, &suppression, "shared-turn", Some(vault_b.path())).unwrap();
        assert_eq!(
            std_fs::read_to_string(vault_b.path().join("note.md")).unwrap(),
            "# Vault B Original\n"
        );
    }

    #[test]
    fn indented_html_is_treated_as_markdown_code_in_block_diffs() {
        let old = "# Guide\n\n    <div class=\"card\">\n      <span>old</span>\n    </div>\n";
        let new = "# Guide\n\n    <div class=\"card\">\n      <span>new</span>\n    </div>\n";

        let blocks = split_logical_blocks(old);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].block_type, BlockType::Markdown);
        assert_eq!(blocks[1].block_type, BlockType::Markdown);

        let diffs = diff_logical_blocks(old, new);
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].kind, DiffKind::Modified);
        assert_eq!(diffs[0].block_type, BlockType::Markdown);

        let tab_indented = "\t<section>\n\t  <p>tabbed</p>\n\t</section>\n";
        let tab_blocks = split_logical_blocks(tab_indented);
        assert_eq!(tab_blocks.len(), 1);
        assert_eq!(tab_blocks[0].block_type, BlockType::Markdown);

        let with_blank = "    <div class=\"a\">\n\n    </div>\n";
        let blank_blocks = split_logical_blocks(with_blank);
        assert_eq!(blank_blocks.len(), 1);
        assert_eq!(blank_blocks[0].block_type, BlockType::Markdown);

        let indented_fence = "    ```html render\n    <div>not rendered</div>\n    ```\n";
        let fence_blocks = split_logical_blocks(indented_fence);
        assert_eq!(fence_blocks.len(), 1);
        assert_eq!(fence_blocks[0].block_type, BlockType::Markdown);

        let three_space_html = "   <div class=\"real\">\n     <span>ok</span>\n   </div>\n";
        let html_blocks = split_logical_blocks(three_space_html);
        assert_eq!(html_blocks.len(), 1);
        assert_eq!(html_blocks[0].block_type, BlockType::Html);
    }

    #[test]
    fn require_active_vault_root_gates_snapshot_vault_requests() {
        let vault = VaultState::default();
        assert!(require_active_vault_root(&vault, None).is_err());

        let vault_a = TempDir::new().unwrap();
        let vault_b = TempDir::new().unwrap();
        let canon_a = std_fs::canonicalize(vault_a.path()).unwrap();
        vault.set_root(canon_a.clone()).unwrap();

        assert_eq!(require_active_vault_root(&vault, None).unwrap(), canon_a);
        let a_str = vault_a.path().to_string_lossy().into_owned();
        assert_eq!(
            require_active_vault_root(&vault, Some(&a_str)).unwrap(),
            canon_a
        );
        let b_str = vault_b.path().to_string_lossy().into_owned();
        assert!(require_active_vault_root(&vault, Some(&b_str)).is_err());
    }

    #[test]
    fn resolve_safe_vault_target_fails_closed_on_dot_dot_and_restricted_paths() {
        let vault = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let canon_vault = std_fs::canonicalize(vault.path()).unwrap();
        std_fs::create_dir_all(canon_vault.join("sub")).unwrap();
        std_fs::write(canon_vault.join("note.md"), "# Note\n").unwrap();
        std_fs::write(outside.path().join("secret.md"), "# Secret\n").unwrap();

        assert_eq!(
            resolve_safe_vault_target(&canon_vault, "note.md"),
            Some(canon_vault.join("note.md"))
        );
        assert_eq!(
            resolve_safe_vault_target(&canon_vault, "sub/new-file.md"),
            Some(canon_vault.join("sub/new-file.md"))
        );

        let abs_dot_dot = format!("{}/sub/../../outside.md", canon_vault.display());
        let abs_outside = outside.path().join("secret.md").to_string_lossy().into_owned();
        let canon_vault_str = canon_vault.to_string_lossy().into_owned();
        for bad in [
            "",
            "   ",
            ".",
            "..",
            "../outside.md",
            "sub/../note.md",
            "sub/../../outside.md",
            abs_dot_dot.as_str(),
            abs_outside.as_str(),
            ".beread/snapshots/turn-1/note.md",
            canon_vault_str.as_str(),
        ] {
            assert!(
                resolve_safe_vault_target(&canon_vault, bad).is_none(),
                "expected fail-closed None for {bad:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn resolve_safe_vault_target_fails_closed_on_symlink_escapes_including_dangling() {
        use std::os::unix::fs::symlink;

        let vault = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let canon_vault = std_fs::canonicalize(vault.path()).unwrap();
        std_fs::write(outside.path().join("secret.md"), "# Secret\n").unwrap();

        symlink(outside.path(), canon_vault.join("dir_link")).unwrap();
        symlink(outside.path().join("secret.md"), canon_vault.join("file_link.md")).unwrap();
        symlink(
            outside.path().join("does-not-exist.md"),
            canon_vault.join("dangling_file.md"),
        )
        .unwrap();
        symlink(
            outside.path().join("missing_dir"),
            canon_vault.join("dangling_dir"),
        )
        .unwrap();

        for escape in [
            "dir_link/secret.md",
            "dir_link/nonexistent.md",
            "dir_link/../secret.md",
            "file_link.md",
            "dangling_file.md",
            "dangling_dir/child.md",
        ] {
            assert!(
                resolve_safe_vault_target(&canon_vault, escape).is_none(),
                "expected fail-closed None for symlink escape {escape:?}"
            );
        }
    }
}
