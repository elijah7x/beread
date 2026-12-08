//! Pre-AI-Turn snapshots, block-level structural diffing, and atomic block/turn
//! reversion.

use crate::agent_bridge::{TurnDiffsPayload, AGENT_TURN_DIFFS_EVENT};
use crate::chat_sessions::{clear_dir_contents, compute_dir_usage, StorageUsageInfo};
use crate::fs::{
    atomic_write_bytes, is_markdown_name, normalize_rel_path, resolve_vault_path, sha256_hex,
    should_skip_entry_name, system_time_to_ms, vault_write_guard, VaultState, WriteResult,
};
use crate::watcher::SuppressionRegistry;
use crate::CommandError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs as std_fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

const MAX_RETAINED_TURNS: usize = 20;
const MAX_SNAPSHOT_FILES: usize = 10_000;
const MAX_SNAPSHOT_TOTAL_BYTES: usize = 256 * 1024 * 1024;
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

#[derive(Clone)]
struct FileBaseline {
    rel_path: String,
    bytes: Arc<[u8]>,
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

/// LRU-bounded store of pre-AI-turn baselines.
#[derive(Clone, Default)]
pub struct SnapshotStore {
    turns: Arc<Mutex<VecDeque<TurnSnapshot>>>,
}

impl SnapshotStore {
    fn get_summary(
        &self,
        vault_root: &Path,
        turn_id: &str,
    ) -> Result<Option<SnapshotSummary>, CommandError> {
        let queue = self
            .turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))?;
        Ok(queue
            .iter()
            .find(|t| t.turn_id == turn_id && t.vault_root == vault_root)
            .map(|t| SnapshotSummary {
                turn_id: t.turn_id.clone(),
                file_count: t.files.len(),
                total_bytes: t.files.values().map(|f| f.bytes.len()).sum(),
                created_ms: t.created_ms,
            }))
    }

    fn insert_turn(&self, snapshot: TurnSnapshot) {
        let mut evicted_dirs = Vec::new();
        if let Ok(mut queue) = self.turns.lock() {
            queue.retain(|t| t.turn_id != snapshot.turn_id);
            queue.push_back(snapshot);
            while queue.len() > MAX_RETAINED_TURNS {
                if let Some(evicted) = queue.pop_front() {
                    if validate_turn_id(&evicted.turn_id).is_ok() {
                        evicted_dirs.push((evicted.vault_root, evicted.turn_id));
                    }
                }
            }
        }
        for (vault_root, old_turn_id) in evicted_dirs {
            if let Ok(Some(snapshots_dir)) = ensure_safe_snapshots_dir(&vault_root) {
                let old_dir = snapshots_dir.join(&old_turn_id);
                if std_fs::symlink_metadata(&old_dir)
                    .map(|m| !m.file_type().is_symlink() && m.is_dir())
                    .unwrap_or(false)
                {
                    let _ = std_fs::remove_dir_all(old_dir);
                }
            }
        }
    }

    pub fn turn_ids_for_vault(&self, vault_root: &Path) -> HashSet<String> {
        let canon = std_fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());
        let Ok(queue) = self.turns.lock() else {
            return HashSet::new();
        };
        queue
            .iter()
            .filter(|t| {
                t.vault_root == canon
                    || std_fs::canonicalize(&t.vault_root)
                        .map(|c| c == canon)
                        .unwrap_or(false)
            })
            .map(|t| t.turn_id.clone())
            .collect()
    }

    pub fn clear_vault(&self, vault_root: &Path) -> usize {
        let canon = std_fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());
        let Ok(mut queue) = self.turns.lock() else {
            return 0;
        };
        let before = queue.len();
        queue.retain(|t| {
            let matches = t.vault_root == canon
                || std_fs::canonicalize(&t.vault_root)
                    .map(|c| c == canon)
                    .unwrap_or(false);
            !matches
        });
        before.saturating_sub(queue.len())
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
        let canon = std_fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());
        let mut disk_rel_moves: Vec<(PathBuf, String, Vec<(String, String)>)> = Vec::new();
        let mut evicted_turn_dirs: Vec<(PathBuf, String)> = Vec::new();

        if let Ok(mut queue) = self.turns.lock() {
            let mut retained = VecDeque::with_capacity(queue.len());
            while let Some(mut snap) = queue.pop_front() {
                let matches_vault = snap.vault_root == canon
                    || std_fs::canonicalize(&snap.vault_root)
                        .map(|c| c == canon)
                        .unwrap_or(false);
                if !matches_vault {
                    retained.push_back(snap);
                    continue;
                }

                let mut has_collision = false;
                let mut any_file_match = false;
                for key in snap.files.keys() {
                    if let Some(mapped) = remap_path_prefix(key, from_path, to_path) {
                        any_file_match = true;
                        if mapped != *key && snap.files.contains_key(&mapped) {
                            has_collision = true;
                            break;
                        }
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
                            collect_vault_ancestors(
                                &snap.vault_root,
                                &new_key,
                                &mut added_ancestor_dirs,
                            );
                            next_files.insert(
                                new_key,
                                FileBaseline {
                                    rel_path: next_rel,
                                    bytes: Arc::clone(&base.bytes),
                                },
                            );
                        } else {
                            next_files.insert(old_key.clone(), base.clone());
                        }
                    }
                    snap.files = Arc::new(next_files);
                    if !turn_moves.is_empty() {
                        disk_rel_moves.push((
                            snap.vault_root.clone(),
                            snap.turn_id.clone(),
                            turn_moves,
                        ));
                    }
                }

                let any_existing_file_match = snap
                    .existing_files
                    .iter()
                    .any(|p| remap_path_prefix(p, from_path, to_path).is_some());
                if any_existing_file_match {
                    let mut next_existing_files = HashSet::with_capacity(snap.existing_files.len());
                    for old_p in snap.existing_files.iter() {
                        if let Some(new_p) = remap_path_prefix(old_p, from_path, to_path) {
                            collect_vault_ancestors(
                                &snap.vault_root,
                                &new_p,
                                &mut added_ancestor_dirs,
                            );
                            next_existing_files.insert(new_p);
                        } else {
                            next_existing_files.insert(old_p.clone());
                        }
                    }
                    snap.existing_files = Arc::new(next_existing_files);
                }

                let any_existing_dir_match = snap
                    .existing_dirs
                    .iter()
                    .any(|d| remap_path_prefix(d, from_path, to_path).is_some());
                if any_existing_dir_match || !added_ancestor_dirs.is_empty() {
                    let mut next_existing_dirs = HashSet::with_capacity(
                        snap.existing_dirs.len() + added_ancestor_dirs.len(),
                    );
                    for old_d in snap.existing_dirs.iter() {
                        if let Some(new_d) = remap_path_prefix(old_d, from_path, to_path) {
                            collect_vault_ancestors(
                                &snap.vault_root,
                                &new_d,
                                &mut added_ancestor_dirs,
                            );
                            next_existing_dirs.insert(new_d);
                        } else {
                            next_existing_dirs.insert(old_d.clone());
                        }
                    }
                    next_existing_dirs.extend(added_ancestor_dirs);
                    snap.existing_dirs = Arc::new(next_existing_dirs);
                }

                if let Some(ref attributed) = snap.attributed_paths {
                    let mut next_attributed = HashSet::with_capacity(attributed.len());
                    for old_p in attributed {
                        if let Some(new_p) = remap_path_prefix(old_p, from_path, to_path) {
                            next_attributed.insert(new_p);
                        } else {
                            next_attributed.insert(old_p.clone());
                        }
                    }
                    snap.attributed_paths = Some(next_attributed);
                }
                if let Some(ref manifest) = snap.post_turn_manifest {
                    let mut next_manifest = HashMap::with_capacity(manifest.len());
                    for (old_rel, state) in manifest {
                        let abs = snap.vault_root.join(old_rel);
                        let next_rel = remap_path_prefix(&abs, from_path, to_path)
                            .map(|mapped| normalize_rel_path(&snap.vault_root, &mapped))
                            .unwrap_or_else(|| old_rel.clone());
                        next_manifest.insert(next_rel, state.clone());
                    }
                    snap.post_turn_manifest = Some(next_manifest);
                }
                if !snap.accepted_block_fingerprints.is_empty() {
                    let mut next_fps =
                        HashSet::with_capacity(snap.accepted_block_fingerprints.len());
                    for entry in &snap.accepted_block_fingerprints {
                        if let Some((old_rel, rest)) = entry.split_once("::") {
                            let abs = snap.vault_root.join(old_rel);
                            let next_rel = remap_path_prefix(&abs, from_path, to_path)
                                .map(|mapped| normalize_rel_path(&snap.vault_root, &mapped))
                                .unwrap_or_else(|| old_rel.to_string());
                            next_fps.insert(format!("{next_rel}::{rest}"));
                        } else {
                            next_fps.insert(entry.clone());
                        }
                    }
                    snap.accepted_block_fingerprints = next_fps;
                }
                if !snap.accepted_whole_files.is_empty() {
                    let mut next_whole = HashSet::with_capacity(snap.accepted_whole_files.len());
                    for old_rel in &snap.accepted_whole_files {
                        let abs = snap.vault_root.join(old_rel);
                        let next_rel = remap_path_prefix(&abs, from_path, to_path)
                            .map(|mapped| normalize_rel_path(&snap.vault_root, &mapped))
                            .unwrap_or_else(|| old_rel.clone());
                        next_whole.insert(next_rel);
                    }
                    snap.accepted_whole_files = next_whole;
                }
                snap.cached_diffs = None;

                retained.push_back(snap);
            }
            *queue = retained;
        }

        for (evicted_vault_root, evicted_turn_id) in evicted_turn_dirs {
            if let Ok(Some(snapshots_dir)) = ensure_safe_snapshots_dir(&evicted_vault_root) {
                let evicted_dir = snapshots_dir.join(&evicted_turn_id);
                if std_fs::symlink_metadata(&evicted_dir)
                    .map(|m| !m.file_type().is_symlink() && m.is_dir())
                    .unwrap_or(false)
                {
                    let _ = std_fs::remove_dir_all(evicted_dir);
                }
            }
        }

        for (snap_vault_root, turn_id, moves) in disk_rel_moves {
            if validate_turn_id(&turn_id).is_err() {
                continue;
            }
            let Ok(Some(snapshots_dir)) = ensure_safe_snapshots_dir(&snap_vault_root) else {
                continue;
            };
            let turn_dir = snapshots_dir.join(&turn_id);
            let Ok(turn_meta) = std_fs::symlink_metadata(&turn_dir) else {
                continue;
            };
            if turn_meta.file_type().is_symlink() || !turn_meta.is_dir() {
                continue;
            }
            for (old_rel, new_rel) in moves {
                let src_copy = turn_dir.join(&old_rel);
                let dst_copy = turn_dir.join(&new_rel);
                if src_copy == dst_copy || !src_copy.starts_with(&turn_dir) || !dst_copy.starts_with(&turn_dir) {
                    continue;
                }
                if std_fs::symlink_metadata(&src_copy)
                    .map(|m| !m.file_type().is_symlink() && m.is_file())
                    .unwrap_or(false)
                {
                    if let Some(parent) = dst_copy.parent() {
                        let _ = std_fs::create_dir_all(parent);
                    }
                    let _ = std_fs::rename(&src_copy, &dst_copy);
                    let mut cur_parent = src_copy.parent();
                    while let Some(dir) = cur_parent {
                        if dir == turn_dir || !dir.starts_with(&turn_dir) {
                            break;
                        }
                        if std_fs::remove_dir(dir).is_err() {
                            break;
                        }
                        cur_parent = dir.parent();
                    }
                }
            }
        }
    }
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
    let beread_meta = match std_fs::symlink_metadata(&beread_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect .beread directory", e)),
    };
    if beread_meta.file_type().is_symlink() {
        return Err(CommandError::new(
            "UNSAFE_SNAPSHOT_PATH",
            "Refusing to access symlinked .beread directory",
        ));
    }
    if !beread_meta.is_dir() {
        return Ok(None);
    }

    let snapshots_dir = beread_dir.join("snapshots");
    let dir_meta = match std_fs::symlink_metadata(&snapshots_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect snapshots directory", e)),
    };
    if dir_meta.file_type().is_symlink() {
        return Err(CommandError::new(
            "UNSAFE_SNAPSHOT_PATH",
            "Refusing to access symlinked snapshots directory",
        ));
    }
    if !dir_meta.is_dir() {
        return Ok(None);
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

struct VaultScanState<'a> {
    canon_root: &'a Path,
    existing_files: Option<&'a mut HashSet<PathBuf>>,
    existing_dirs: Option<&'a mut HashSet<PathBuf>>,
    existing_limit: usize,
    existing_scan_complete: bool,
    capture_files: Option<&'a mut Vec<PathBuf>>,
    capture_limit: usize,
    capture_scan_complete: bool,
}

impl VaultScanState<'_> {
    fn want_existing(&self) -> bool {
        self.existing_scan_complete && self.existing_files.is_some()
    }

    fn want_capture(&self) -> bool {
        self.capture_scan_complete && self.capture_files.is_some()
    }

    fn is_done(&self) -> bool {
        !self.want_existing() && !self.want_capture()
    }
}

/// Single-pass vault traversal starting from an already-canonicalized `canon_root`.
///
/// Symlinks are never followed (preserving sandbox/escape protection without invoking
/// `canonicalize` on every regular file or directory).
fn walk_vault_dir(dir: &Path, state: &mut VaultScanState<'_>) {
    if state.is_done() {
        return;
    }
    let rd = match std_fs::read_dir(dir) {
        Ok(r) => r,
        Err(_) => {
            state.existing_scan_complete = false;
            state.capture_scan_complete = false;
            return;
        }
    };
    for item in rd {
        if state.is_done() {
            break;
        }
        let entry = match item {
            Ok(e) => e,
            Err(_) => {
                state.existing_scan_complete = false;
                state.capture_scan_complete = false;
                continue;
            }
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if should_skip_entry_name(&name) || name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            state.existing_scan_complete = false;
            state.capture_scan_complete = false;
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if !path.starts_with(state.canon_root) {
            continue;
        }
        if ft.is_dir() {
            if state.want_existing() {
                if let Some(dirs) = state.existing_dirs.as_mut() {
                    dirs.insert(path.clone());
                }
            }
            walk_vault_dir(&path, state);
        } else if ft.is_file() {
            if state.want_existing() {
                if let Some(files) = state.existing_files.as_mut() {
                    if files.len() >= state.existing_limit {
                        state.existing_scan_complete = false;
                    } else {
                        files.insert(path.clone());
                    }
                }
            }
            if state.want_capture() {
                if let Some(cap) = state.capture_files.as_mut() {
                    if cap.len() >= state.capture_limit {
                        state.capture_scan_complete = false;
                    } else {
                        cap.push(path);
                    }
                }
            }
        }
    }
}

fn scan_vault_for_capture(
    canon_root: &Path,
    existing_limit: usize,
    capture_limit: usize,
) -> (HashSet<PathBuf>, HashSet<PathBuf>, bool, bool, Vec<PathBuf>) {
    let mut existing_files = HashSet::new();
    let mut existing_dirs = HashSet::new();
    let mut capture_files = Vec::new();
    let (existing_scan_complete, capture_scan_complete) = {
        let mut state = VaultScanState {
            canon_root,
            existing_files: Some(&mut existing_files),
            existing_dirs: Some(&mut existing_dirs),
            existing_limit,
            existing_scan_complete: true,
            capture_files: Some(&mut capture_files),
            capture_limit,
            capture_scan_complete: true,
        };
        walk_vault_dir(canon_root, &mut state);
        (state.existing_scan_complete, state.capture_scan_complete)
    };
    (
        existing_files,
        existing_dirs,
        existing_scan_complete,
        capture_scan_complete,
        capture_files,
    )
}

/// Captures a pre-AI-turn baseline for all regular vault files so any agent edit or deletion
/// inside the vault has a complete diff and recoverable baseline; fails closed if coverage
/// would be incomplete.
///
/// If a snapshot already exists for `(vault_root, turn_id)`, returns its summary
/// immediately without duplicating disk I/O or overwriting the earlier baseline.
pub fn capture_pre_turn_internal(
    store: &SnapshotStore,
    vault_root: &Path,
    turn_id: &str,
    explicit_paths: Option<Vec<String>>,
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

    let (
        existing_files,
        existing_dirs,
        existing_scan_complete,
        capture_scan_complete,
        vault_files,
    ) = scan_vault_for_capture(&canon_root, MAX_TRACKED_EXISTING_FILES, MAX_SNAPSHOT_FILES);

    if !existing_scan_complete || !capture_scan_complete {
        return Err(CommandError::new(
            "SNAPSHOT_INCOMPLETE",
            format!(
                "Vault exceeds pre-turn snapshot file limit ({MAX_SNAPSHOT_FILES} files); refusing to start AI turn with incomplete revert coverage"
            ),
        ));
    }

    let mut targets: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    if let Some(paths) = explicit_paths {
        for req in paths {
            if let Ok(resolved) = resolve_vault_path(&canon_root, &req, false) {
                if resolved.is_file() && seen.insert(resolved.clone()) {
                    targets.push(resolved);
                }
            }
        }
    }

    for p in vault_files {
        if seen.insert(p.clone()) {
            targets.push(p);
        }
    }

    let prev_files: Option<Arc<HashMap<PathBuf, FileBaseline>>> = {
        let queue = store
            .turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))?;
        queue
            .iter()
            .rev()
            .find(|t| t.vault_root == canon_root)
            .map(|t| Arc::clone(&t.files))
    };

    let snapshots_dir = ensure_safe_snapshots_dir(&canon_root)?
        .unwrap_or_else(|| canon_root.join(".beread").join("snapshots"));
    let snap_dir = snapshots_dir.join(turn_id);
    if let Ok(meta) = std_fs::symlink_metadata(&snap_dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(CommandError::new(
                "UNSAFE_SNAPSHOT_PATH",
                "Refusing to write into symlinked or non-directory turn snapshot path",
            ));
        }
    }
    if let Err(e) = std_fs::create_dir_all(&snap_dir) {
        log::warn!("Snapshot disk directory creation failed for turn {turn_id}: {e}");
    }
    let _ = ensure_safe_snapshots_dir(&canon_root)?;

    let mut files = HashMap::new();
    let mut total_bytes = 0usize;
    let mut disk_written_bytes = 0usize;
    let mut bytes_truncated = false;
    let mut read_failures = 0usize;
    let mut write_failures = 0usize;

    for target in targets {
        let prev_entry = prev_files.as_ref().and_then(|pf| pf.get(&target));
        let bytes = match std_fs::File::open(&target) {
            Ok(mut file) => {
                let open_meta = file.metadata().ok();
                if let Some(ref m) = open_meta {
                    let open_len = usize::try_from(m.len()).unwrap_or(usize::MAX);
                    if total_bytes.saturating_add(open_len) > MAX_SNAPSHOT_TOTAL_BYTES {
                        bytes_truncated = true;
                        break;
                    }
                }
                let capacity = open_meta
                    .as_ref()
                    .and_then(|m| usize::try_from(m.len()).ok())
                    .unwrap_or(0);
                let mut buf = Vec::with_capacity(capacity);
                if file.read_to_end(&mut buf).is_err() {
                    read_failures += 1;
                    break;
                }
                // Deduplicate RAM across turns only after verifying exact file bytes on disk.
                match prev_entry {
                    Some(prev) if buf.as_slice() == prev.bytes.as_ref() => Arc::clone(&prev.bytes),
                    _ => Arc::<[u8]>::from(buf),
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                continue;
            }
            Err(_) => {
                read_failures += 1;
                break;
            }
        };

        if total_bytes.saturating_add(bytes.len()) > MAX_SNAPSHOT_TOTAL_BYTES {
            bytes_truncated = true;
            break;
        }
        total_bytes += bytes.len();
        let rel_path = normalize_rel_path(&canon_root, &target);

        let is_md = target
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(is_markdown_name);
        if is_md && disk_written_bytes.saturating_add(bytes.len()) <= MAX_DISK_COPY_TOTAL_BYTES {
            let disk_copy = snap_dir.join(&rel_path);
            if let Some(parent) = disk_copy.parent() {
                if std_fs::create_dir_all(parent).is_err() {
                    write_failures += 1;
                }
            }
            if std_fs::write(&disk_copy, bytes.as_ref()).is_err() {
                write_failures += 1;
            } else {
                disk_written_bytes += bytes.len();
            }
        }

        files.insert(target, FileBaseline { rel_path, bytes });
    }

    if bytes_truncated || read_failures > 0 {
        let _ = std_fs::remove_dir_all(&snap_dir);
        return Err(CommandError::new(
            "SNAPSHOT_INCOMPLETE",
            if bytes_truncated {
                "Vault exceeds snapshot baseline size budget; refusing to start AI turn with incomplete revert coverage"
            } else {
                "Failed to read one or more vault files for pre-turn snapshot; refusing to start AI turn with incomplete revert coverage"
            },
        ));
    }

    if write_failures > 0 {
        log::warn!(
            "Snapshot capture for turn {turn_id} encountered {write_failures} disk copy write failure(s)"
        );
    }

    let created_ms = system_time_to_ms(SystemTime::now()).unwrap_or(0);
    let file_count = files.len();

    store.insert_turn(TurnSnapshot {
        turn_id: turn_id.to_string(),
        vault_root: canon_root.clone(),
        created_ms,
        files: Arc::new(files),
        existing_files: Arc::new(existing_files),
        existing_dirs: Arc::new(existing_dirs),
        existing_scan_complete,
        attributed_paths: None,
        post_turn_manifest: None,
        accepted_block_fingerprints: HashSet::new(),
        accepted_whole_files: HashSet::new(),
        cached_diffs: None,
    });

    // Only run full recursive disk pruning when on-disk turn directories exceed
    // `MAX_DISK_SNAPSHOT_TURNS`, avoiding an expensive snapshot-tree walk on every capture.
    match count_disk_snapshot_turn_dirs(&canon_root) {
        Ok(dir_count) if dir_count > MAX_DISK_SNAPSHOT_TURNS => {
            let protected = store.turn_ids_for_vault(&canon_root);
            if let Err(err) = prune_disk_snapshots(&canon_root, Some(&protected)) {
                log::warn!("Snapshot disk pruning failed for turn {turn_id}: {err}");
            }
        }
        Ok(_) => {}
        Err(err) => {
            log::warn!("Snapshot directory count check failed for turn {turn_id}: {err}");
        }
    }

    Ok(SnapshotSummary {
        turn_id: turn_id.to_string(),
        file_count,
        total_bytes,
        created_ms,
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
    if !state.in_open_tag && !has_fewer_than_four_leading_spaces(line_lower) {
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

/// Splits a UTF-8 Markdown document into logical Markdown and embedded HTML blocks
/// with exact byte and 1-based line ranges.
pub fn split_logical_blocks(text: &str) -> Vec<LogicalBlock> {
    let mut blocks = Vec::new();
    let mut lines: Vec<(usize, usize, &str)> = Vec::new();

    let mut offset = 0usize;
    for chunk in text.split_inclusive('\n') {
        let start = offset;
        let end = offset + chunk.len();
        let line_no_nl = chunk.strip_suffix('\n').unwrap_or(chunk);
        let line_no_cr = line_no_nl.strip_suffix('\r').unwrap_or(line_no_nl);
        lines.push((start, end, line_no_cr));
        offset = end;
    }

    let mut i = 0usize;
    while i < lines.len() {
        let (start_b, _, line) = lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // 1. Fenced code block (including ```html render)
        if has_fewer_than_four_leading_spaces(line) {
            if let Some((fence_char, fence_len)) = parse_code_fence_opener(trimmed) {
                let info = trimmed[fence_len..].trim().to_ascii_lowercase();
                let is_render_html =
                    fence_char == '`' && info.starts_with("html") && info.contains("render");
                let start_line = i + 1;
                let mut end_b = lines[i].1;
                let mut end_line = i + 1;
                i += 1;
                while i < lines.len() {
                    end_b = lines[i].1;
                    end_line = i + 1;
                    if has_fewer_than_four_leading_spaces(lines[i].2)
                        && is_matching_code_fence_closer(lines[i].2.trim(), fence_char, fence_len)
                    {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                blocks.push(LogicalBlock {
                    block_type: if is_render_html {
                        BlockType::Html
                    } else {
                        BlockType::Markdown
                    },
                    start_byte: start_b,
                    end_byte: end_b,
                    start_line,
                    end_line,
                    raw: text[start_b..end_b].to_string(),
                });
                continue;
            }
        }

        // 2. Embedded HTML block
        if has_fewer_than_four_leading_spaces(line) {
            if let Some(tag) = is_html_block_opener(trimmed) {
                let start_line = i + 1;
                let mut scan = HtmlTagScanState::default();
                let mut end_b = lines[i].1;
                let mut end_line = i + 1;

                while i < lines.len() {
                    scan_html_tag_line(&lines[i].2.to_ascii_lowercase(), tag, &mut scan);
                    end_b = lines[i].1;
                    end_line = i + 1;
                    i += 1;
                    if !scan.in_open_tag && scan.depth <= 0 {
                        break;
                    }
                }
                blocks.push(LogicalBlock {
                    block_type: BlockType::Html,
                    start_byte: start_b,
                    end_byte: end_b,
                    start_line,
                    end_line,
                    raw: text[start_b..end_b].to_string(),
                });
                continue;
            }
        }

        // 3. Markdown block (paragraph, heading, list, quote) separated by blank lines or HTML/fence starts
        let start_line = i + 1;
        let mut end_b = lines[i].1;
        let mut end_line = i + 1;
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
            end_b = lines[i].1;
            end_line = i + 1;
            i += 1;
        }
        blocks.push(LogicalBlock {
            block_type: BlockType::Markdown,
            start_byte: start_b,
            end_byte: end_b,
            start_line,
            end_line,
            raw: text[start_b..end_b].to_string(),
        });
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

/// Aligns `old_blocks` and `new_blocks` via LCS to emit block-level diffs.
pub fn diff_logical_blocks(old_text: &str, new_text: &str) -> Vec<BlockDiff> {
    let old_blocks = split_logical_blocks(old_text);
    let new_blocks = split_logical_blocks(new_text);

    // O(n) common prefix trim
    let min_len = old_blocks.len().min(new_blocks.len());
    let mut prefix = 0usize;
    while prefix < min_len && old_blocks[prefix].raw == new_blocks[prefix].raw {
        prefix += 1;
    }

    // O(n) common suffix trim
    let mut old_end = old_blocks.len();
    let mut new_end = new_blocks.len();
    while old_end > prefix
        && new_end > prefix
        && old_blocks[old_end - 1].raw == new_blocks[new_end - 1].raw
    {
        old_end -= 1;
        new_end -= 1;
    }

    let old_mid = &old_blocks[prefix..old_end];
    let new_mid = &new_blocks[prefix..new_end];
    let m = old_mid.len();
    let n = new_mid.len();
    if m == 0 && n == 0 {
        return Vec::new();
    }

    let eof_line = new_text.lines().count().max(1);
    let mut diffs = Vec::new();
    let mut seq = 0usize;

    // Bound DP table allocation for very large documents with many changed blocks.
    if m.saturating_mul(n) > MAX_DIFF_LCS_CELLS {
        let pairs = m.min(n);
        for k in 0..pairs {
            let o = &old_mid[k];
            let nw = &new_mid[k];
            if o.raw == nw.raw {
                continue;
            }
            seq += 1;
            diffs.push(BlockDiff {
                block_id: format!("diff-{seq}"),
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
        for o in &old_mid[pairs..] {
            seq += 1;
            let insert_byte = new_blocks
                .get(prefix + pairs)
                .map(|b| b.start_byte)
                .unwrap_or(new_text.len());
            let insert_line = new_blocks
                .get(prefix + pairs)
                .map(|b| b.start_line)
                .unwrap_or(eof_line);
            diffs.push(BlockDiff {
                block_id: format!("diff-{seq}"),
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
        for nw in &new_mid[pairs..] {
            seq += 1;
            let old_anchor = old_blocks
                .get(prefix + pairs)
                .map(|b| b.start_byte)
                .unwrap_or(old_text.len());
            diffs.push(BlockDiff {
                block_id: format!("diff-{seq}"),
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
        return diffs;
    }

    let old_hashes: Vec<u64> = old_mid.iter().map(|b| hash_block_str(&b.raw)).collect();
    let new_hashes: Vec<u64> = new_mid.iter().map(|b| hash_block_str(&b.raw)).collect();

    let stride = n + 1;
    let mut dp = vec![0usize; (m + 1) * stride];

    for i in (0..m).rev() {
        let row = i * stride;
        let next_row = (i + 1) * stride;
        let old_h = old_hashes[i];
        let old_raw = old_mid[i].raw.as_str();
        for j in (0..n).rev() {
            if old_h == new_hashes[j] && old_raw == new_mid[j].raw.as_str() {
                dp[row + j] = 1 + dp[next_row + j + 1];
            } else {
                dp[row + j] = dp[next_row + j].max(dp[row + j + 1]);
            }
        }
    }

    let mut i = 0usize;
    let mut j = 0usize;

    while i < m || j < n {
        if i < m
            && j < n
            && old_hashes[i] == new_hashes[j]
            && old_mid[i].raw == new_mid[j].raw
        {
            i += 1;
            j += 1;
            continue;
        }

        // Collect contiguous non-matching spans up to the next LCS anchor
        let old_run_start = i;
        let new_run_start = j;
        while i < m || j < n {
            if i < m
                && j < n
                && old_hashes[i] == new_hashes[j]
                && old_mid[i].raw == new_mid[j].raw
            {
                break;
            }
            if i < m && (j == n || dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
                i += 1;
            } else if j < n {
                j += 1;
            }
        }

        let old_run = &old_mid[old_run_start..i];
        let new_run = &new_mid[new_run_start..j];
        let pairs = old_run.len().min(new_run.len());

        for k in 0..pairs {
            seq += 1;
            let o = &old_run[k];
            let nw = &new_run[k];
            diffs.push(BlockDiff {
                block_id: format!("diff-{seq}"),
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

        for o in &old_run[pairs..] {
            seq += 1;
            let insert_byte = new_blocks
                .get(prefix + new_run_start + pairs)
                .map(|b| b.start_byte)
                .unwrap_or(new_text.len());
            let insert_line = new_blocks
                .get(prefix + new_run_start + pairs)
                .map(|b| b.start_line)
                .unwrap_or(eof_line);
            diffs.push(BlockDiff {
                block_id: format!("diff-{seq}"),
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

        for nw in &new_run[pairs..] {
            seq += 1;
            let old_anchor = old_blocks
                .get(prefix + old_run_start + pairs)
                .map(|b| b.start_byte)
                .unwrap_or(old_text.len());
            diffs.push(BlockDiff {
                block_id: format!("diff-{seq}"),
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

    diffs
}

fn ensure_snapshot_vault_matches(
    snapshot_root: &Path,
    active_root: &Path,
) -> Result<(), CommandError> {
    let snap_cmp = std_fs::canonicalize(snapshot_root).unwrap_or_else(|_| snapshot_root.to_path_buf());
    let active_cmp = std_fs::canonicalize(active_root).unwrap_or_else(|_| active_root.to_path_buf());
    if snap_cmp != active_cmp {
        return Err(CommandError::new(
            "VAULT_MISMATCH",
            "该 AI 回合快照属于其他仓库，请先切回对应仓库后再操作。",
        ));
    }
    Ok(())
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

fn get_turn_snapshot_view(
    store: &SnapshotStore,
    turn_id: &str,
    active_vault_root: Option<&Path>,
) -> Result<TurnDiffSnapshotView, CommandError> {
    let view = {
        let queue = store
            .turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))?;
        let snap = queue
            .iter()
            .find(|t| t.turn_id == turn_id)
            .ok_or_else(|| {
                CommandError::new("SNAPSHOT_NOT_FOUND", format!("Unknown turn snapshot: {turn_id}"))
            })?;
        TurnDiffSnapshotView {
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
        }
    };
    if let Some(active_root) = active_vault_root {
        ensure_snapshot_vault_matches(&view.vault_root, active_root)?;
    }
    Ok(view)
}

fn resolve_safe_vault_target(vault_root: &Path, raw: &str) -> Option<PathBuf> {
    match resolve_vault_path(vault_root, raw, false) {
        Ok(resolved) => return Some(resolved),
        Err(err)
            if matches!(
                err.code.as_str(),
                "PATH_OUTSIDE_VAULT" | "RESTRICTED_PATH" | "INVALID_PATH"
            ) =>
        {
            return None;
        }
        Err(_) => {}
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = Path::new(trimmed);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        vault_root.join(candidate)
    };
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::Prefix(p) => normalized.push(p.as_os_str()),
            Component::RootDir => normalized.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    if !normalized.starts_with(vault_root) || normalized == *vault_root {
        return None;
    }
    if let Some(norm_str) = normalized.to_str() {
        match resolve_vault_path(vault_root, norm_str, false) {
            Ok(resolved) => return Some(resolved),
            Err(err)
                if matches!(
                    err.code.as_str(),
                    "PATH_OUTSIDE_VAULT"
                        | "RESTRICTED_PATH"
                        | "PATH_TRAVERSAL"
                        | "INVALID_PATH"
                ) =>
            {
                return None;
            }
            Err(_) => {}
        }
    }
    Some(normalized)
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
    let canon_root = std_fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());
    let mut resolved_set = HashSet::new();
    for raw in paths {
        if let Some(target) = resolve_safe_vault_target(&canon_root, raw) {
            resolved_set.insert(target);
        }
    }
    if let Ok(mut queue) = store.turns.lock() {
        if let Some(snap) = queue
            .iter_mut()
            .find(|t| t.turn_id == turn_id && t.vault_root == canon_root)
        {
            match snap.attributed_paths.as_mut() {
                Some(existing) => existing.extend(resolved_set),
                None => snap.attributed_paths = Some(resolved_set),
            }
            snap.cached_diffs = None;
        }
    }
}

fn is_eligible_vault_regular_file(vault_root: &Path, target: &Path) -> bool {
    let Ok(rel) = target.strip_prefix(vault_root) else {
        return false;
    };
    let comps: Vec<_> = rel.components().collect();
    if comps.is_empty() {
        return false;
    }
    let mut cursor = vault_root.to_path_buf();
    for (idx, comp) in comps.iter().enumerate() {
        let Component::Normal(os_name) = comp else {
            return false;
        };
        let name = os_name.to_string_lossy();
        if should_skip_entry_name(&name) || name.starts_with('.') {
            return false;
        }
        cursor.push(os_name);
        let Ok(meta) = std_fs::symlink_metadata(&cursor) else {
            return false;
        };
        if meta.file_type().is_symlink() {
            return false;
        }
        if idx + 1 < comps.len() {
            if !meta.is_dir() {
                return false;
            }
        } else if !meta.is_file() {
            return false;
        }
    }
    true
}

fn is_eligible_vault_markdown_file(vault_root: &Path, target: &Path) -> bool {
    is_eligible_vault_regular_file(vault_root, target)
        && target
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(is_markdown_name)
}

struct SingleFileDiffResult {
    diff: Option<FileBlockDiffs>,
    changed_on_disk: bool,
    existed_before: bool,
    post_turn_sha256: String,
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
        return SingleFileDiffResult {
            diff: None,
            changed_on_disk: false,
            existed_before: true,
            post_turn_sha256: String::new(),
        };
    }

    match (base, std_fs::read(path)) {
        (Some(b), Ok(cur)) => {
            if b.bytes.as_ref() == cur.as_slice() {
                return SingleFileDiffResult {
                    diff: None,
                    changed_on_disk: false,
                    existed_before: true,
                    post_turn_sha256: String::new(),
                };
            }
            let cur_sha = sha256_hex(&cur);
            let is_md = path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(is_markdown_name);
            let diff = match (std::str::from_utf8(&b.bytes), std::str::from_utf8(&cur)) {
                (Ok(old_str), Ok(new_str)) => {
                    let blocks = diff_logical_blocks(old_str, new_str);
                    if blocks.is_empty() && is_md {
                        None
                    } else {
                        Some(FileBlockDiffs {
                            file_path: path.to_string_lossy().into_owned(),
                            rel_path,
                            created: false,
                            deleted: false,
                            blocks,
                        })
                    }
                }
                _ => Some(FileBlockDiffs {
                    file_path: path.to_string_lossy().into_owned(),
                    rel_path,
                    created: false,
                    deleted: false,
                    blocks: Vec::new(),
                }),
            };
            SingleFileDiffResult {
                diff,
                changed_on_disk: true,
                existed_before: true,
                post_turn_sha256: cur_sha,
            }
        }
        (Some(b), Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            let blocks = std::str::from_utf8(&b.bytes)
                .map(|old_str| diff_logical_blocks(old_str, ""))
                .unwrap_or_default();
            SingleFileDiffResult {
                diff: Some(FileBlockDiffs {
                    file_path: path.to_string_lossy().into_owned(),
                    rel_path,
                    created: false,
                    deleted: true,
                    blocks,
                }),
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
                diff: Some(FileBlockDiffs {
                    file_path: path.to_string_lossy().into_owned(),
                    rel_path,
                    created: true,
                    deleted: false,
                    blocks,
                }),
                changed_on_disk: true,
                existed_before: false,
                post_turn_sha256: cur_sha,
            }
        }
        _ => SingleFileDiffResult {
            diff: None,
            changed_on_disk: false,
            existed_before: base.is_some(),
            post_turn_sha256: String::new(),
        },
    }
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

    let mut manifest_to_record: Option<HashMap<String, PostTurnFileState>> = if !view.has_manifest {
        Some(HashMap::new())
    } else {
        None
    };

    let mut out = Vec::new();
    for path in all_paths {
        let base = view.baseline_files.get(&path);
        let is_attributed_create = view
            .attributed_paths
            .as_ref()
            .is_some_and(|attr| attr.contains(&path));
        let allow_created = view.existing_scan_complete
            && !view.existing_files.contains(&path)
            && is_attributed_create;
        let res = compute_single_file_diff_with_state(vault_root, &path, base, allow_created);

        if res.changed_on_disk {
            if let Some(ref mut manifest) = manifest_to_record {
                let rel = base
                    .map(|b| b.rel_path.clone())
                    .unwrap_or_else(|| normalize_rel_path(vault_root, &path));
                manifest.insert(
                    rel,
                    PostTurnFileState {
                        existed_before: res.existed_before,
                        post_turn_sha256: res.post_turn_sha256,
                    },
                );
            }
        }

        let is_md = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(is_markdown_name);
        if let Some(mut file_diff) = res.diff {
            if !res.existed_before && !is_md {
                // Non-markdown attributed creations are recorded in post_turn_manifest for revert
                // without emitting prose/HTML block diff cards unless pre-existing bytes changed.
                continue;
            }
            let had_blocks = !file_diff.blocks.is_empty();
            if !had_blocks {
                if !view.accepted_whole_files.contains(&file_diff.rel_path) {
                    out.push(file_diff);
                }
                continue;
            }
            file_diff.blocks.retain(|b| {
                !is_block_accepted(
                    &file_diff.rel_path,
                    b,
                    &view.accepted_block_fingerprints,
                )
            });
            if !file_diff.blocks.is_empty() {
                out.push(file_diff);
            }
        }
    }

    if let Ok(mut queue) = store.turns.lock() {
        if let Some(snap) = queue
            .iter_mut()
            .find(|t| t.turn_id == turn_id && t.vault_root == *vault_root)
        {
            if let Some(manifest) = manifest_to_record {
                if snap.post_turn_manifest.is_none() {
                    snap.post_turn_manifest = Some(manifest);
                }
            }
            snap.cached_diffs = Some(out.clone());
        }
    }

    Ok(out)
}

fn compute_filtered_file_diff(
    view: &TurnDiffSnapshotView,
    path: &Path,
) -> Option<FileBlockDiffs> {
    let vault_root = &view.vault_root;
    let base = view.baseline_files.get(path);
    let is_attributed_create = view
        .attributed_paths
        .as_ref()
        .is_some_and(|attr| attr.contains(path));
    let allow_created = view.existing_scan_complete
        && !view.existing_files.contains(path)
        && is_attributed_create;
    let res = compute_single_file_diff_with_state(vault_root, path, base, allow_created);

    let is_md = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_markdown_name);
    let mut file_diff = res.diff?;
    if !res.existed_before && !is_md {
        return None;
    }
    let had_blocks = !file_diff.blocks.is_empty();
    if !had_blocks {
        return if view.accepted_whole_files.contains(&file_diff.rel_path) {
            None
        } else {
            Some(file_diff)
        };
    }
    file_diff.blocks.retain(|b| {
        !is_block_accepted(
            &file_diff.rel_path,
            b,
            &view.accepted_block_fingerprints,
        )
    });
    if !file_diff.blocks.is_empty() {
        Some(file_diff)
    } else {
        None
    }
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

    let updated_diff = compute_filtered_file_diff(&view, modified_target);

    let maybe_updated_all = {
        let mut queue = snapshots
            .turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))?;
        let snap = queue
            .iter_mut()
            .find(|t| t.turn_id == turn_id && t.vault_root == view.vault_root)
            .ok_or_else(|| {
                CommandError::new(
                    "SNAPSHOT_NOT_FOUND",
                    format!("Unknown turn snapshot: {turn_id}"),
                )
            })?;
        if let Some(ref mut cached) = snap.cached_diffs {
            cached.retain(|d| d.rel_path != modified_rel_path);
            if let Some(diff) = updated_diff {
                cached.push(diff);
                cached.sort_by(|a, b| a.file_path.cmp(&b.file_path));
            }
            Some(cached.clone())
        } else {
            None
        }
    };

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

fn save_unsaved_backup_internal(
    root: &Path,
    path: &str,
    content: &str,
) -> Result<String, CommandError> {
    let target = resolve_vault_path(root, path, false)?;
    let stem = target
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("untitled");
    let ts = system_time_to_ms(SystemTime::now()).unwrap_or(0);
    let backup_dir = ensure_safe_snapshots_dir(root)?
        .unwrap_or_else(|| root.join(".beread").join("snapshots"));
    std_fs::create_dir_all(&backup_dir).map_err(|e| {
        log::error!("save_unsaved_backup failed creating backup directory: {e}");
        CommandError::io("Failed to create snapshot backup directory", e)
    })?;
    let safe_dir = ensure_safe_snapshots_dir(root)?.ok_or_else(|| {
        CommandError::new(
            "UNSAFE_SNAPSHOT_PATH",
            "Snapshot backup directory is not a safe directory",
        )
    })?;
    let backup_path = safe_dir.join(format!("unsaved-{ts}-{stem}.md"));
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

fn ensure_safe_scratch_dir(dir: &Path, label: &str) -> Result<(), CommandError> {
    match std_fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(CommandError::new(
                    "UNSAFE_SNAPSHOT_PATH",
                    format!("Refusing to access unsafe {label} directory"),
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std_fs::create_dir_all(dir).map_err(|err| {
                log::error!("save_unsaved_backup failed creating {label} directory: {err}");
                CommandError::io(&format!("Failed to create {label} directory"), err)
            })?;
            let meta = std_fs::symlink_metadata(dir).map_err(|err| {
                CommandError::io(&format!("Failed to inspect {label} directory"), err)
            })?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(CommandError::new(
                    "UNSAFE_SNAPSHOT_PATH",
                    format!("Refusing to access unsafe {label} directory"),
                ));
            }
        }
        Err(e) => {
            return Err(CommandError::io(
                &format!("Failed to inspect {label} directory"),
                e,
            ));
        }
    }
    Ok(())
}

fn save_external_unsaved_backup_in_dir(
    app_data_dir: &Path,
    external: &crate::fs::ExternalFileRegistry,
    path: &str,
    content: &str,
) -> Result<String, CommandError> {
    let target = external.resolve_authorized_file(path)?;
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

    ensure_safe_scratch_dir(app_data_dir, "app data")?;
    let scratch_root = app_data_dir.join("scratch-snapshots");
    ensure_safe_scratch_dir(&scratch_root, "scratch-snapshots")?;
    let unsaved_dir = scratch_root.join("unsaved");
    ensure_safe_scratch_dir(&unsaved_dir, "scratch-snapshots/unsaved")?;

    let ts = system_time_to_ms(SystemTime::now()).unwrap_or(0);
    let backup_path = unsaved_dir.join(format!("unsaved-{ts}-{stem}.md"));
    if let Ok(meta) = std_fs::symlink_metadata(&backup_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CommandError::new(
                "UNSAFE_SNAPSHOT_PATH",
                "Refusing to write unsaved backup to unsafe path",
            ));
        }
    }
    std_fs::write(&backup_path, content.as_bytes()).map_err(|e| {
        log::error!("save_unsaved_backup failed writing external backup file: {e}");
        CommandError::io("Failed to write unsaved backup", e)
    })?;
    Ok(backup_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn save_unsaved_backup(
    path: String,
    content: String,
    app: AppHandle,
    vault: State<'_, VaultState>,
    external: State<'_, crate::fs::ExternalFileRegistry>,
) -> Result<String, CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    let app_data_dir = crate::fs::resolve_app_data_dir(&app);
    run_blocking(move || {
        if let Some(ref vault_root) = root {
            match save_unsaved_backup_internal(vault_root, &path, &content) {
                Ok(saved) => return Ok(saved),
                Err(err) if err.code == "PATH_OUTSIDE_VAULT" => {
                    return match save_external_unsaved_backup_in_dir(
                        &app_data_dir,
                        &external,
                        &path,
                        &content,
                    ) {
                        Ok(saved) => Ok(saved),
                        Err(ext_err) if ext_err.code == "PATH_OUTSIDE_VAULT" => Err(err),
                        Err(ext_err) => Err(ext_err),
                    };
                }
                Err(err) => return Err(err),
            }
        }
        save_external_unsaved_backup_in_dir(&app_data_dir, &external, &path, &content)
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
    if bytes.windows(2).any(|w| w == b"\r\n") {
        b"\r\n"
    } else {
        b"\n"
    }
}

fn strip_one_leading_blank_line(slice: &[u8]) -> &[u8] {
    if let Some(rest) = slice.strip_prefix(b"\r\n") {
        rest
    } else if let Some(rest) = slice.strip_prefix(b"\n") {
        rest
    } else {
        slice
    }
}

fn strip_one_trailing_blank_line(slice: &[u8]) -> &[u8] {
    if slice.ends_with(b"\r\n\r\n") {
        &slice[..slice.len() - 2]
    } else if slice.ends_with(b"\n\n") {
        &slice[..slice.len() - 1]
    } else {
        slice
    }
}

fn ends_with_blank_line(slice: &[u8]) -> bool {
    slice.ends_with(b"\r\n\r\n") || slice.ends_with(b"\n\n")
}

fn starts_with_blank_line(slice: &[u8]) -> bool {
    slice.starts_with(b"\r\n") || slice.starts_with(b"\n")
}

fn remove_created_empty_parents(
    vault_root: &Path,
    file_path: &Path,
    existing_dirs: &HashSet<PathBuf>,
) {
    let mut cursor = file_path.parent();
    while let Some(dir) = cursor {
        if dir == vault_root || !dir.starts_with(vault_root) || existing_dirs.contains(dir) {
            break;
        }
        if std_fs::remove_dir(dir).is_err() {
            break;
        }
        cursor = dir.parent();
    }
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
    let vault_root = view.vault_root;
    let target = resolve_vault_path(&vault_root, file_path, false)?;
    let target_str = target.to_string_lossy().into_owned();
    let rel_path = normalize_rel_path(&vault_root, &target);

    let (current_bytes, file_exists) = match std_fs::read(&target) {
        Ok(bytes) => (bytes, true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(e) => return Err(CommandError::io("Failed to read file for block reject", e)),
    };
    let current_sha = if file_exists {
        sha256_hex(&current_bytes)
    } else {
        String::new()
    };

    if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        if current_sha != expected {
            log::warn!(
                "reject_block_diff external modification (turn={turn_id}, block={block_id}, file={rel_path}): expected_sha256 mismatch"
            );
            return Err(CommandError::new(
                "EXTERNAL_MODIFIED",
                "File changed on disk since diff was computed; cannot safely reject block",
            ));
        }
    }
    let manifest_entry = match view.post_turn_manifest.as_ref() {
        Some(m) => {
            let Some(entry) = m.get(&rel_path).cloned() else {
                log::warn!(
                    "reject_block_diff external modification (turn={turn_id}, block={block_id}, file={rel_path}): file absent from post_turn_manifest"
                );
                return Err(CommandError::new(
                    "EXTERNAL_MODIFIED",
                    "File was modified after the AI turn; cannot safely reject block",
                ));
            };
            if current_sha != entry.post_turn_sha256 {
                log::warn!(
                    "reject_block_diff external modification (turn={turn_id}, block={block_id}, file={rel_path}): post_turn_manifest mismatch"
                );
                return Err(CommandError::new(
                    "EXTERNAL_MODIFIED",
                    "File was modified after the AI turn; cannot safely reject block",
                ));
            }
            Some(entry)
        }
        None => None,
    };

    let base = view.baseline_files.get(&target);
    let allow_created = view.existing_scan_complete
        && !view.existing_files.contains(&target)
        && view
            .attributed_paths
            .as_ref()
            .is_some_and(|attr| attr.contains(&target))
        && is_eligible_vault_markdown_file(&vault_root, &target);
    let mut file_diff = if base.is_some() || allow_created {
        compute_single_file_diff_with_state(&vault_root, &target, base, allow_created).diff
    } else {
        None
    }
    .ok_or_else(|| {
        CommandError::new(
            "DIFF_NOT_FOUND",
            format!("No diffs found for file {file_path}"),
        )
    })?;

    file_diff.blocks.retain(|b| {
        !is_block_accepted(&rel_path, b, &view.accepted_block_fingerprints)
    });

    let block = file_diff
        .blocks
        .into_iter()
        .find(|b| b.block_id == block_id)
        .ok_or_else(|| {
            CommandError::new("BLOCK_NOT_FOUND", format!("Diff block {block_id} not found"))
        })?;

    if block.new_start_byte > block.new_end_byte || block.new_end_byte > current_bytes.len() {
        return Err(CommandError::new(
            "INVALID_BYTE_RANGE",
            "Block byte range is out of bounds for current file",
        ));
    }

    if let Some(expected_new) = &block.new_text {
        if &current_bytes[block.new_start_byte..block.new_end_byte] != expected_new.as_bytes() {
            log::warn!(
                "reject_block_diff conflict (turn={turn_id}, block={block_id}): file changed since diff was computed"
            );
            return Err(CommandError::new(
                "CONFLICT",
                "File changed since diff was computed; cannot safely reject block",
            ));
        }
    }

    let out = match &block.kind {
        DiffKind::Modified => {
            let replacement = block.old_text.unwrap_or_default();
            let after = &current_bytes[block.new_end_byte..];
            let needs_trailing_nl = !replacement.ends_with('\n')
                && block
                    .new_text
                    .as_deref()
                    .is_some_and(|s| s.ends_with('\n'))
                && !after.is_empty();
            let nl: &[u8] = if needs_trailing_nl {
                detect_line_ending(&current_bytes)
            } else {
                b""
            };
            let mut buf = Vec::with_capacity(
                current_bytes.len() - (block.new_end_byte - block.new_start_byte)
                    + replacement.len()
                    + nl.len(),
            );
            buf.extend_from_slice(&current_bytes[..block.new_start_byte]);
            buf.extend_from_slice(replacement.as_bytes());
            buf.extend_from_slice(nl);
            buf.extend_from_slice(after);
            buf
        }
        DiffKind::Added => {
            let before = &current_bytes[..block.new_start_byte];
            let after = &current_bytes[block.new_end_byte..];
            let (adj_before, adj_after) = if before.is_empty() {
                (before, strip_one_leading_blank_line(after))
            } else if after.is_empty() || after.iter().all(|b| b.is_ascii_whitespace()) {
                (strip_one_trailing_blank_line(before), after)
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
            let replacement = block.old_text.unwrap_or_default();
            let before = &current_bytes[..block.new_start_byte];
            let after = &current_bytes[block.new_end_byte..];
            let nl = detect_line_ending(if !current_bytes.is_empty() {
                &current_bytes
            } else {
                replacement.as_bytes()
            });
            let mut buf =
                Vec::with_capacity(before.len() + replacement.len() + after.len() + 4);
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
    };

    let is_newly_created =
        file_diff.created || manifest_entry.as_ref().is_some_and(|m| !m.existed_before);
    let is_effectively_empty = std::str::from_utf8(&out)
        .map(|s| s.trim().is_empty())
        .unwrap_or(out.is_empty());

    let write_result = if is_newly_created && block.kind == DiffKind::Added && is_effectively_empty
    {
        if file_exists {
            std_fs::remove_file(&target).map_err(|e| {
                CommandError::io("Failed to remove newly created file on block reject", e)
            })?;
            remove_created_empty_parents(&vault_root, &target, &view.existing_dirs);
        }
        if let Ok(mut queue) = snapshots.turns.lock() {
            if let Some(snap) = queue
                .iter_mut()
                .find(|t| t.turn_id == turn_id && t.vault_root == vault_root)
            {
                if let Some(ref mut manifest) = snap.post_turn_manifest {
                    manifest.remove(&rel_path);
                }
            }
        }
        log::info!(
            "Rejected only added block and deleted newly created file: turn={turn_id}, block={block_id}, file={rel_path}"
        );
        WriteResult {
            path: target_str,
            rel_path: rel_path.clone(),
            sha256: sha256_hex(b""),
            byte_len: 0,
            modified_ms: None,
        }
    } else {
        let meta = atomic_write_bytes(&target, &out, suppression).map_err(|err| {
            log::error!(
                "reject_block_diff write failed (turn={turn_id}, block={block_id}): {err}"
            );
            err
        })?;
        if let Ok(mut queue) = snapshots.turns.lock() {
            if let Some(snap) = queue
                .iter_mut()
                .find(|t| t.turn_id == turn_id && t.vault_root == vault_root)
            {
                if let Some(ref mut manifest) = snap.post_turn_manifest {
                    manifest
                        .entry(rel_path.clone())
                        .and_modify(|e| e.post_turn_sha256 = meta.sha256.clone())
                        .or_insert(PostTurnFileState {
                            existed_before: !is_newly_created,
                            post_turn_sha256: meta.sha256.clone(),
                        });
                }
            }
        }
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
        snapshots,
        turn_id,
        &vault_root,
        &target,
        &write_result.rel_path,
    )?;
    Ok((write_result, remaining_diffs, vault_root))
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

    let _ = app.emit(
        AGENT_TURN_DIFFS_EVENT,
        TurnDiffsPayload {
            turn_id,
            vault_root: emit_vault_root.to_string_lossy().into_owned(),
            diffs: remaining_diffs,
        },
    );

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
    let vault_root = view.vault_root;
    let target = resolve_vault_path(&vault_root, file_path, false)?;
    let rel_path = normalize_rel_path(&vault_root, &target);

    let base = view.baseline_files.get(&target);
    let allow_created = view.existing_scan_complete
        && !view.existing_files.contains(&target)
        && view
            .attributed_paths
            .as_ref()
            .is_some_and(|attr| attr.contains(&target))
        && is_eligible_vault_markdown_file(&vault_root, &target);
    let matched_fp = if base.is_some() || allow_created {
        compute_single_file_diff_with_state(&vault_root, &target, base, allow_created)
            .diff
            .and_then(|mut d| {
                d.blocks.retain(|b| {
                    !is_block_accepted(&rel_path, b, &view.accepted_block_fingerprints)
                });
                d.blocks
                    .into_iter()
                    .find(|b| b.block_id == block_id)
                    .map(|b| accepted_block_fingerprint(&rel_path, &b))
            })
    } else {
        None
    }
    .ok_or_else(|| {
        CommandError::new("BLOCK_NOT_FOUND", format!("Diff block {block_id} not found"))
    })?;

    {
        let mut queue = snapshots
            .turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))?;
        let snap = queue
            .iter_mut()
            .find(|t| t.turn_id == turn_id && t.vault_root == vault_root)
            .ok_or_else(|| {
                CommandError::new("SNAPSHOT_NOT_FOUND", format!("Unknown turn snapshot: {turn_id}"))
            })?;
        snap.accepted_block_fingerprints.insert(matched_fp);
    }

    let remaining_diffs = recompute_single_file_or_full_turn_diffs(
        snapshots,
        turn_id,
        &vault_root,
        &target,
        &rel_path,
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
    let root = match vault_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let p = PathBuf::from(raw);
            run_blocking(move || Ok(std_fs::canonicalize(&p).unwrap_or(p))).await?
        }
        None => vault.get_root()?,
    };
    let store = snapshots.inner().clone();
    let tid = turn_id.clone();
    let (emit_vault_root, remaining_diffs) = run_blocking(move || {
        accept_block_diff_internal(&store, &root, &tid, &file_path, &block_id)
    })
    .await?;

    let _ = app.emit(
        AGENT_TURN_DIFFS_EVENT,
        TurnDiffsPayload {
            turn_id,
            vault_root: emit_vault_root.to_string_lossy().into_owned(),
            diffs: remaining_diffs,
        },
    );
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

    {
        let mut queue = snapshots
            .turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))?;
        let snap = queue
            .iter_mut()
            .find(|t| t.turn_id == turn_id && t.vault_root == vault_root)
            .ok_or_else(|| {
                CommandError::new("SNAPSHOT_NOT_FOUND", format!("Unknown turn snapshot: {turn_id}"))
            })?;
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
    }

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
    let root = match vault_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let p = PathBuf::from(raw);
            run_blocking(move || Ok(std_fs::canonicalize(&p).unwrap_or(p))).await?
        }
        None => vault.get_root()?,
    };
    let snapshots = store.inner().clone();
    let tid = turn_id.clone();
    let emit_vault_root =
        run_blocking(move || accept_all_block_diffs_internal(&snapshots, &root, &tid)).await?;

    let _ = app.emit(
        AGENT_TURN_DIFFS_EVENT,
        TurnDiffsPayload {
            turn_id,
            vault_root: emit_vault_root.to_string_lossy().into_owned(),
            diffs: Vec::new(),
        },
    );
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
    let existing_files = view.existing_files;
    let existing_dirs = view.existing_dirs;
    let existing_scan_complete = view.existing_scan_complete;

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

    // Phase 1: Verify every entry resolves inside the vault and matches its recorded post-turn SHA-256 before mutating disk.
    for (rel_path, state) in &entries {
        let path = resolve_vault_path(&vault_root, rel_path, false)?;
        match std_fs::read(&path) {
            Ok(cur) => {
                let cur_sha = sha256_hex(&cur);
                if cur_sha != state.post_turn_sha256 {
                    log::warn!(
                        "revert_ai_turn aborted (EXTERNAL_MODIFIED) on '{}' (turn={turn_id})",
                        rel_path
                    );
                    return Err(CommandError::new(
                        "EXTERNAL_MODIFIED",
                        format!(
                            "File '{rel_path}' was modified after the AI turn; refusing to overwrite changes"
                        ),
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !state.post_turn_sha256.is_empty() {
                    log::warn!(
                        "revert_ai_turn aborted (EXTERNAL_MODIFIED: missing) on '{}' (turn={turn_id})",
                        rel_path
                    );
                    return Err(CommandError::new(
                        "EXTERNAL_MODIFIED",
                        format!(
                            "File '{rel_path}' was removed after the AI turn; refusing to revert"
                        ),
                    ));
                }
            }
            Err(e) => {
                return Err(CommandError::io(
                    &format!("Failed to inspect '{rel_path}' before revert"),
                    e,
                ));
            }
        }
    }

    // Phase 2: Restore pre-existing files and delete newly created files from manifest only.
    for (rel_path, state) in entries {
        let path = resolve_vault_path(&vault_root, &rel_path, false)?;
        if state.existed_before {
            if let Some(base) = baseline_files.get(&path) {
                let needs_restore = match std_fs::read(&path) {
                    Ok(cur) => cur.as_slice() != base.bytes.as_ref(),
                    Err(_) => true,
                };
                if needs_restore {
                    atomic_write_bytes(&path, base.bytes.as_ref(), suppression).map_err(|err| {
                        log::error!(
                            "revert_ai_turn failed restoring '{}' (turn={turn_id}): {err}",
                            base.rel_path
                        );
                        err
                    })?;
                    restored.push(rel_path);
                }
            }
        } else {
            match std_fs::remove_file(&path) {
                Ok(()) => {
                    restored.push(rel_path);
                    remove_created_empty_parents(&vault_root, &path, &existing_dirs);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(CommandError::io(
                        &format!("Failed to remove created file '{rel_path}' during revert"),
                        e,
                    ));
                }
            }
        }
    }

    let _ = (existing_files, existing_scan_complete);
    if let Ok(mut queue) = snapshots.turns.lock() {
        if let Some(snap) = queue
            .iter_mut()
            .find(|t| t.turn_id == turn_id && t.vault_root == vault_root)
        {
            snap.cached_diffs = None;
        }
    }
    log::info!(
        "Reverted AI turn {turn_id}: restored/removed {} file(s)",
        restored.len()
    );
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

fn extract_snapshot_vault_candidate(
    vault_path: Option<String>,
    vault: &VaultState,
) -> Result<(PathBuf, bool), CommandError> {
    if let Some(raw) = vault_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok((PathBuf::from(raw), true));
    }
    Ok((vault.get_root()?, false))
}

fn finalize_snapshot_vault_root(candidate: PathBuf, needs_canonicalize: bool) -> PathBuf {
    if needs_canonicalize {
        std_fs::canonicalize(&candidate).unwrap_or(candidate)
    } else {
        candidate
    }
}

fn snapshot_storage_usage_for_root(vault_root: &Path) -> Result<StorageUsageInfo, CommandError> {
    let snapshots_dir = vault_root.join(".beread").join("snapshots");
    let Some(safe_dir) = ensure_safe_snapshots_dir(vault_root)? else {
        return Ok(StorageUsageInfo {
            dir_path: snapshots_dir.to_string_lossy().into_owned(),
            total_bytes: 0,
            cleanable_bytes: 0,
            file_count: 0,
            cleanable_count: 0,
        });
    };
    let (total_bytes, file_count) = compute_dir_usage(&safe_dir);
    Ok(StorageUsageInfo {
        dir_path: safe_dir.to_string_lossy().into_owned(),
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
    let safe_dir = ensure_safe_snapshots_dir(vault_root)?;
    snapshots.clear_vault(vault_root);
    if let Some(dir) = safe_dir {
        clear_dir_contents(&dir)?;
    }
    snapshot_storage_usage_for_root(vault_root)
}

fn prune_vault_snapshots_for_root(
    vault_root: &Path,
    snapshots: &SnapshotStore,
) -> Result<StorageUsageInfo, CommandError> {
    let protected = snapshots.turn_ids_for_vault(vault_root);
    prune_disk_snapshots(vault_root, Some(&protected))?;
    snapshot_storage_usage_for_root(vault_root)
}

#[tauri::command]
pub async fn get_snapshot_storage_usage(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<StorageUsageInfo, CommandError> {
    let (candidate, needs_canon) = extract_snapshot_vault_candidate(vault_path, &vault)?;
    run_blocking(move || {
        let root = finalize_snapshot_vault_root(candidate, needs_canon);
        snapshot_storage_usage_for_root(&root)
    })
    .await
}

#[tauri::command]
pub async fn clear_snapshot_storage(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
    agent_bridge: State<'_, crate::agent_bridge::AgentBridgeState>,
) -> Result<StorageUsageInfo, CommandError> {
    let (candidate, needs_canon) = extract_snapshot_vault_candidate(vault_path, &vault)?;
    let root = if needs_canon {
        run_blocking(move || Ok(std_fs::canonicalize(&candidate).unwrap_or(candidate))).await?
    } else {
        candidate
    };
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
    let (candidate, needs_canon) = extract_snapshot_vault_candidate(vault_path, &vault)?;
    let store = snapshots.inner().clone();
    run_blocking(move || {
        let root = finalize_snapshot_vault_root(candidate, needs_canon);
        prune_vault_snapshots_for_root(&root, &store)
    })
    .await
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
            let queue = store.turns.lock().unwrap();
            let snap = queue
                .iter()
                .find(|t| t.turn_id == "turn-accept-all")
                .unwrap();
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

        // 2. Symlinked .beread directory must fail capture_pre_turn_internal and save_unsaved_backup_internal.
        let outside_beread = TempDir::new().unwrap();
        symlink(outside_beread.path(), canon_vault.join(".beread")).unwrap();
        let store = SnapshotStore::default();
        let cap_err = capture_pre_turn_internal(&store, &canon_vault, "turn-sym", None).unwrap_err();
        assert_eq!(cap_err.code, "UNSAFE_SNAPSHOT_PATH");
        let bak_err =
            save_unsaved_backup_internal(&canon_vault, "note.md", "# Draft\n").unwrap_err();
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
        let untouched = dir.path().join("untouched.md");
        let no_nl = dir.path().join("no_nl.md");

        std_fs::write(&doc, "Block A.\n\nAnchor 1.\n\nBlock B.\n\nAnchor 2.\n\nBlock C.\n")
            .unwrap();
        std_fs::write(&bin, [0xffu8, 0x00, 0xfe, 0x01]).unwrap();
        std_fs::write(&untouched, "Same\n").unwrap();
        std_fs::write(&no_nl, "First").unwrap();

        let fixed_mtime = SystemTime::now() - Duration::from_secs(60);
        set_file_mtime(&untouched, fixed_mtime);

        let store = SnapshotStore::default();
        let suppression = SuppressionRegistry::default();
        capture_pre_turn_internal(&store, dir.path(), "turn-abc", None).unwrap();

        // Modify A, B, C; delete binary file; edit no_nl adding a second block after a newline.
        std_fs::write(
            &doc,
            "Block A edited.\n\nAnchor 1.\n\nBlock B edited.\n\nAnchor 2.\n\nBlock C edited.\n",
        )
        .unwrap();
        std_fs::remove_file(&bin).unwrap();
        std_fs::write(&no_nl, "First edited\n\nSecond block\n").unwrap();

        let diffs = compute_turn_diffs_internal(&store, "turn-abc", Some(dir.path())).unwrap();
        let doc_diff = diffs.iter().find(|d| d.rel_path == "doc.md").unwrap();
        assert_eq!(doc_diff.blocks.len(), 3);
        let id_a = doc_diff.blocks[0].block_id.clone();
        let id_b = doc_diff.blocks[1].block_id.clone();

        // Deleted binary file must produce 0 blocks (not lossy UTF-8 garbage).
        let bin_diff = diffs.iter().find(|d| d.rel_path == "asset.bin").unwrap();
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

        let external = crate::fs::ExternalFileRegistry::default();
        let unauth_err =
            save_external_unsaved_backup_in_dir(app_dir.path(), &external, &ext_path, "# Draft\n")
                .unwrap_err();
        assert_eq!(unauth_err.code, "PATH_OUTSIDE_VAULT");

        external.authorize(&ext_path).unwrap();
        let saved =
            save_external_unsaved_backup_in_dir(app_dir.path(), &external, &ext_path, "# Draft\n")
                .unwrap();
        let saved_path = PathBuf::from(&saved);
        assert!(saved_path.exists());
        assert_eq!(std_fs::read_to_string(&saved_path).unwrap(), "# Draft\n");
        assert!(saved_path.starts_with(app_dir.path().join("scratch-snapshots").join("unsaved")));
        assert!(!user_dir.path().join(".beread").exists());
    }
}
