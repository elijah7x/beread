//! Pre-AI-Turn snapshots, block-level structural diffing, and atomic block/turn
//! reversion.

use crate::agent_bridge::{TurnDiffsPayload, AGENT_TURN_DIFFS_EVENT};
use crate::chat_sessions::{
    clear_dir_contents, compute_dir_usage, normalize_vault_path, StorageUsageInfo,
};
use crate::fs::{
    atomic_write_bytes, is_markdown_name, normalize_rel_path, require_active_vault_root,
    resolve_vault_path, sha256_hex, should_skip_entry_name, system_time_to_ms, vault_write_guard,
    ExternalFileRegistry, VaultState, WriteResult,
};
use crate::logging::app_support_dir;
use crate::watcher::SuppressionRegistry;
use crate::CommandError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs as std_fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tempfile::NamedTempFile;

const MAX_RETAINED_TURNS: usize = 20;
const MAX_SNAPSHOT_FILES: usize = 10_000;
pub(crate) const MAX_SNAPSHOT_FILE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES: usize = 256 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
const MAX_TRACKED_EXISTING_FILES: usize = 50_000;
const MAX_DISK_SNAPSHOT_TURNS: usize = 20;
const MAX_DISK_SNAPSHOT_AGE_SECS: u64 = 7 * 24 * 3600;
const MAX_DISK_SNAPSHOT_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
const MAX_DIFF_LCS_CELLS: usize = 2_000_000;
const TURN_SNAPSHOTS_SUBDIR: &str = "turn-snapshots";
const BLOBS_SUBDIR: &str = "blobs";
const TURNS_SUBDIR: &str = "turns";
const PERSISTED_TURN_VERSION: u32 = 1;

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
    sha256: Arc<str>,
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
    persist_pending_gen: u64,
    persisted_gen: u64,
}

impl TurnSnapshot {
    fn mark_persist_dirty(&mut self) {
        self.persist_pending_gen = self.persist_pending_gen.saturating_add(1);
    }

    fn has_pending_persistence(&self) -> bool {
        self.persist_pending_gen > self.persisted_gen
    }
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct PersistedTurnFile {
    existed_before: bool,
    pre_sha256: Option<String>,
    pre_bytes_len: usize,
    post_turn_sha256: String,
}

fn default_manifest_finalized() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedTurnManifest {
    version: u32,
    vault_root: String,
    turn_id: String,
    created_ms: u64,
    existing_scan_complete: bool,
    #[serde(default = "default_manifest_finalized")]
    finalized: bool,
    #[serde(default)]
    existing_files_rel: Vec<String>,
    #[serde(default)]
    existing_dirs_rel: Vec<String>,
    files: BTreeMap<String, PersistedTurnFile>,
    #[serde(default)]
    accepted_block_fingerprints: Vec<String>,
    #[serde(default)]
    accepted_whole_files: Vec<String>,
}

struct PersistTurnPayload {
    vault_root: PathBuf,
    turn_id: String,
    manifest: Option<PersistedTurnManifest>,
    blobs_to_write: Vec<(String, Arc<[u8]>)>,
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_safe_rel_path(rel_path: &str) -> bool {
    let mut has_any = false;
    for comp in Path::new(rel_path).components() {
        match comp {
            Component::Normal(_) => has_any = true,
            _ => return false,
        }
    }
    has_any
}

fn is_non_symlink_dir(path: &Path) -> bool {
    std_fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false)
}

fn normalized_vault_path_string(vault_root: &Path) -> String {
    let raw = vault_root.to_string_lossy();
    normalize_vault_path(&raw)
        .unwrap_or_else(|_| canonicalize_vault_root(vault_root).to_string_lossy().into_owned())
}

fn vault_snapshot_dir(storage_root: &Path, vault_root: &Path) -> PathBuf {
    let normalized = normalized_vault_path_string(vault_root);
    let hash = sha256_hex(normalized.as_bytes());
    storage_root.join(TURN_SNAPSHOTS_SUBDIR).join(&hash[..16])
}

fn inspect_safe_dir_if_exists(dir: &Path, label: &str) -> Result<bool, CommandError> {
    match std_fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_symlink() => Err(CommandError::new(
            "UNSAFE_SNAPSHOT_PATH",
            format!("Refusing to access symlinked {label} directory"),
        )),
        Ok(meta) if !meta.is_dir() => Err(CommandError::new(
            "UNSAFE_SNAPSHOT_PATH",
            format!("Refusing to access non-directory {label} path"),
        )),
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(CommandError::io(&format!("Failed to inspect {label} directory"), e)),
    }
}

fn ensure_cas_dirs_if_exist(
    storage_root: &Path,
    vault_root: &Path,
) -> Result<Option<(PathBuf, PathBuf, PathBuf)>, CommandError> {
    if !inspect_safe_dir_if_exists(storage_root, "snapshot storage root")? {
        return Ok(None);
    }
    let turn_snapshots_root = storage_root.join(TURN_SNAPSHOTS_SUBDIR);
    if !inspect_safe_dir_if_exists(&turn_snapshots_root, "turn-snapshots")? {
        return Ok(None);
    }
    let vault_snap_dir = vault_snapshot_dir(storage_root, vault_root);
    if !inspect_safe_dir_if_exists(&vault_snap_dir, "vault turn snapshots")? {
        return Ok(None);
    }
    let blobs_dir = vault_snap_dir.join(BLOBS_SUBDIR);
    let turns_dir = vault_snap_dir.join(TURNS_SUBDIR);
    let _ = inspect_safe_dir_if_exists(&blobs_dir, "snapshot blobs")?;
    let _ = inspect_safe_dir_if_exists(&turns_dir, "snapshot turns")?;
    Ok(Some((vault_snap_dir, blobs_dir, turns_dir)))
}

fn ensure_cas_dirs_created(
    storage_root: &Path,
    vault_root: &Path,
) -> Result<(PathBuf, PathBuf, PathBuf), CommandError> {
    let turn_snapshots_root = storage_root.join(TURN_SNAPSHOTS_SUBDIR);
    let vault_snap_dir = vault_snapshot_dir(storage_root, vault_root);
    let blobs_dir = vault_snap_dir.join(BLOBS_SUBDIR);
    let turns_dir = vault_snap_dir.join(TURNS_SUBDIR);
    for (dir, label) in [
        (storage_root, "snapshot storage root"),
        (turn_snapshots_root.as_path(), "turn-snapshots"),
        (vault_snap_dir.as_path(), "vault turn snapshots"),
        (blobs_dir.as_path(), "snapshot blobs"),
        (turns_dir.as_path(), "snapshot turns"),
    ] {
        ensure_safe_dir(dir, label)?;
    }
    Ok((vault_snap_dir, blobs_dir, turns_dir))
}

fn atomic_write_cas_file(target_path: &Path, payload: &[u8]) -> Result<(), CommandError> {
    let parent = target_path.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Snapshot file path has no parent directory")
    })?;
    if let Ok(meta) = std_fs::symlink_metadata(target_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CommandError::new(
                "UNSAFE_SNAPSHOT_PATH",
                format!("Refusing to overwrite unsafe snapshot path: {}", target_path.display()),
            ));
        }
    }
    let canon_parent = std_fs::canonicalize(parent)
        .map_err(|e| CommandError::io("Failed to canonicalize snapshot directory", e))?;
    let file_name = target_path.file_name().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Snapshot file path has no file name")
    })?;
    let canon_target = canon_parent.join(file_name);

    let mut tmp = NamedTempFile::new_in(&canon_parent)
        .map_err(|e| CommandError::io("Failed to create temp snapshot file", e))?;
    tmp.write_all(payload)
        .map_err(|e| CommandError::io("Failed to write temp snapshot file", e))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| CommandError::io("Failed to fsync temp snapshot file", e))?;
    tmp.persist(&canon_target)
        .map_err(|e| CommandError::io("Failed to atomically persist snapshot file", e.error))?;
    Ok(())
}

fn extract_persist_payload(snap: &TurnSnapshot) -> Option<PersistTurnPayload> {
    if validate_turn_id(&snap.turn_id).is_err() {
        return None;
    }

    let mut accepted_block_fingerprints: Vec<String> =
        snap.accepted_block_fingerprints.iter().cloned().collect();
    accepted_block_fingerprints.sort();
    let mut accepted_whole_files: Vec<String> =
        snap.accepted_whole_files.iter().cloned().collect();
    accepted_whole_files.sort();

    let Some(manifest) = snap.post_turn_manifest.as_ref() else {
        // Pre-turn baseline (unfinalized): persist all captured pre-turn baseline files,
        // CAS blobs, and existing file/dir sets so mid-turn crashes remain recoverable.
        let mut files = BTreeMap::new();
        let mut blobs_to_write: Vec<(String, Arc<[u8]>)> = Vec::new();
        let mut queued_blobs: HashSet<String> = HashSet::new();

        for base in snap.files.values() {
            if !is_safe_rel_path(&base.rel_path) {
                continue;
            }
            let pre_sha = base.sha256.to_string();
            if queued_blobs.insert(pre_sha.clone()) {
                blobs_to_write.push((pre_sha.clone(), Arc::clone(&base.bytes)));
            }
            files.insert(
                base.rel_path.clone(),
                PersistedTurnFile {
                    existed_before: true,
                    pre_sha256: Some(pre_sha),
                    pre_bytes_len: base.bytes.len(),
                    post_turn_sha256: String::new(),
                },
            );
        }

        let mut existing_files_rel_set = BTreeSet::new();
        for existing_file in snap.existing_files.iter() {
            if existing_file.starts_with(&snap.vault_root) && existing_file != &snap.vault_root {
                let rel = normalize_rel_path(&snap.vault_root, existing_file);
                if is_safe_rel_path(&rel) {
                    existing_files_rel_set.insert(rel);
                }
            }
        }

        let mut existing_dirs_rel_set = BTreeSet::new();
        for existing_dir in snap.existing_dirs.iter() {
            if existing_dir.starts_with(&snap.vault_root) && existing_dir != &snap.vault_root {
                let rel = normalize_rel_path(&snap.vault_root, existing_dir);
                if is_safe_rel_path(&rel) {
                    existing_dirs_rel_set.insert(rel);
                }
            }
        }

        return Some(PersistTurnPayload {
            vault_root: snap.vault_root.clone(),
            turn_id: snap.turn_id.clone(),
            manifest: Some(PersistedTurnManifest {
                version: PERSISTED_TURN_VERSION,
                vault_root: normalized_vault_path_string(&snap.vault_root),
                turn_id: snap.turn_id.clone(),
                created_ms: snap.created_ms,
                existing_scan_complete: snap.existing_scan_complete,
                finalized: false,
                existing_files_rel: existing_files_rel_set.into_iter().collect(),
                existing_dirs_rel: existing_dirs_rel_set.into_iter().collect(),
                files,
                accepted_block_fingerprints,
                accepted_whole_files,
            }),
            blobs_to_write,
        });
    };

    if manifest.is_empty() {
        return Some(PersistTurnPayload {
            vault_root: snap.vault_root.clone(),
            turn_id: snap.turn_id.clone(),
            manifest: None,
            blobs_to_write: Vec::new(),
        });
    }

    let mut files = BTreeMap::new();
    let mut existing_dirs_rel_set = BTreeSet::new();
    let mut blobs_to_write: Vec<(String, Arc<[u8]>)> = Vec::new();
    let mut queued_blobs: HashSet<String> = HashSet::new();

    for (rel_path, state) in manifest {
        if !is_safe_rel_path(rel_path) {
            continue;
        }
        let abs_path = snap.vault_root.join(rel_path);
        if state.existed_before {
            if let Some(base) = snap.files.get(&abs_path) {
                let pre_sha = base.sha256.to_string();
                if queued_blobs.insert(pre_sha.clone()) {
                    blobs_to_write.push((pre_sha.clone(), Arc::clone(&base.bytes)));
                }
                files.insert(
                    rel_path.clone(),
                    PersistedTurnFile {
                        existed_before: true,
                        pre_sha256: Some(pre_sha),
                        pre_bytes_len: base.bytes.len(),
                        post_turn_sha256: state.post_turn_sha256.clone(),
                    },
                );
            } else {
                files.insert(
                    rel_path.clone(),
                    PersistedTurnFile {
                        existed_before: true,
                        pre_sha256: None,
                        pre_bytes_len: 0,
                        post_turn_sha256: state.post_turn_sha256.clone(),
                    },
                );
            }
        } else {
            let mut cursor = abs_path.parent().map(Path::to_path_buf);
            while let Some(dir) = cursor {
                if dir == snap.vault_root || !dir.starts_with(&snap.vault_root) {
                    break;
                }
                if snap.existing_dirs.contains(&dir) {
                    let rel_dir = normalize_rel_path(&snap.vault_root, &dir);
                    if is_safe_rel_path(&rel_dir) {
                        existing_dirs_rel_set.insert(rel_dir);
                    }
                }
                cursor = dir.parent().map(Path::to_path_buf);
            }
            files.insert(
                rel_path.clone(),
                PersistedTurnFile {
                    existed_before: false,
                    pre_sha256: None,
                    pre_bytes_len: 0,
                    post_turn_sha256: state.post_turn_sha256.clone(),
                },
            );
        }
    }

    if files.is_empty() {
        return Some(PersistTurnPayload {
            vault_root: snap.vault_root.clone(),
            turn_id: snap.turn_id.clone(),
            manifest: None,
            blobs_to_write: Vec::new(),
        });
    }

    Some(PersistTurnPayload {
        vault_root: snap.vault_root.clone(),
        turn_id: snap.turn_id.clone(),
        manifest: Some(PersistedTurnManifest {
            version: PERSISTED_TURN_VERSION,
            vault_root: normalized_vault_path_string(&snap.vault_root),
            turn_id: snap.turn_id.clone(),
            created_ms: snap.created_ms,
            existing_scan_complete: snap.existing_scan_complete,
            finalized: true,
            existing_files_rel: Vec::new(),
            existing_dirs_rel: existing_dirs_rel_set.into_iter().collect(),
            files,
            accepted_block_fingerprints,
            accepted_whole_files,
        }),
        blobs_to_write,
    })
}

fn delete_persisted_turn_locked(
    storage_root: &Path,
    vault_root: &Path,
    turn_id: &str,
) -> Result<(), CommandError> {
    if validate_turn_id(turn_id).is_err() {
        return Ok(());
    }
    let Some((_, _, turns_dir)) = ensure_cas_dirs_if_exist(storage_root, vault_root)? else {
        return Ok(());
    };
    let turn_file = turns_dir.join(format!("{turn_id}.json"));
    match std_fs::symlink_metadata(&turn_file) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => {
            if let Err(e) = std_fs::remove_file(&turn_file) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(CommandError::io("Failed to remove persisted turn manifest", e));
                }
            }
        }
        Ok(_) => {
            return Err(CommandError::new(
                "UNSAFE_SNAPSHOT_PATH",
                format!("Refusing to remove unsafe persisted turn path: {}", turn_file.display()),
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(CommandError::io("Failed to inspect persisted turn manifest", e)),
    }
    Ok(())
}

fn persist_turn_payload_locked(
    storage_root: &Path,
    payload: &PersistTurnPayload,
) -> Result<(), CommandError> {
    let Some(ref manifest) = payload.manifest else {
        return delete_persisted_turn_locked(storage_root, &payload.vault_root, &payload.turn_id);
    };

    let (_, blobs_dir, turns_dir) = ensure_cas_dirs_created(storage_root, &payload.vault_root)?;
    for (sha, bytes) in &payload.blobs_to_write {
        if !is_valid_sha256_hex(sha) {
            continue;
        }
        let blob_path = blobs_dir.join(sha);
        match std_fs::symlink_metadata(&blob_path) {
            Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => {
                if meta.len() == bytes.len() as u64 {
                    continue;
                }
            }
            Ok(_) => {
                return Err(CommandError::new(
                    "UNSAFE_SNAPSHOT_PATH",
                    format!("Refusing to write unsafe snapshot blob path: {}", blob_path.display()),
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(CommandError::io("Failed to inspect snapshot blob", e)),
        }
        atomic_write_cas_file(&blob_path, bytes.as_ref())?;
    }

    let turn_file = turns_dir.join(format!("{}.json", payload.turn_id));
    let json_bytes = serde_json::to_vec(manifest).map_err(|e| {
        CommandError::new(
            "SERIALIZE_ERROR",
            format!("Failed to serialize turn snapshot '{}': {e}", payload.turn_id),
        )
    })?;
    atomic_write_cas_file(&turn_file, &json_bytes)
}

fn hydrate_turn_snapshot_locked(
    storage_root: &Path,
    vault_root: &Path,
    turn_id: &str,
) -> Result<Option<TurnSnapshot>, CommandError> {
    if validate_turn_id(turn_id).is_err() {
        return Ok(None);
    }
    let canon_root = canonicalize_vault_root(vault_root);
    let Some((_, blobs_dir, turns_dir)) = ensure_cas_dirs_if_exist(storage_root, &canon_root)? else {
        return Ok(None);
    };
    let turn_file = turns_dir.join(format!("{turn_id}.json"));
    let meta = match std_fs::symlink_metadata(&turn_file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect persisted turn manifest", e)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        log::warn!(
            "snapshots: refusing unsafe persisted turn manifest path {}",
            turn_file.display()
        );
        return Ok(None);
    }
    let raw = match std_fs::read(&turn_file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            log::warn!("snapshots: failed to read persisted turn manifest {turn_id}: {e}");
            return Ok(None);
        }
    };
    let persisted: PersistedTurnManifest = match serde_json::from_slice(&raw) {
        Ok(m) => m,
        Err(e) => {
            log::warn!("snapshots: failed to parse persisted turn manifest {turn_id}: {e}");
            return Ok(None);
        }
    };
    if persisted.version != PERSISTED_TURN_VERSION || persisted.turn_id != turn_id {
        log::warn!("snapshots: incompatible persisted turn manifest metadata for {turn_id}");
        return Ok(None);
    }
    let expected_vault_norm = normalized_vault_path_string(&canon_root);
    let persisted_vault_norm =
        normalize_vault_path(&persisted.vault_root).unwrap_or_else(|_| persisted.vault_root.clone());
    if persisted_vault_norm != expected_vault_norm {
        log::warn!(
            "snapshots: vault_root mismatch in persisted turn manifest {turn_id} (expected {}, found {})",
            expected_vault_norm,
            persisted_vault_norm
        );
        return Ok(None);
    }

    let mut files: HashMap<PathBuf, FileBaseline> = HashMap::new();
    let mut post_turn_manifest: HashMap<String, PostTurnFileState> = HashMap::new();
    let mut attributed_paths: HashSet<PathBuf> = HashSet::new();
    let mut existing_files: HashSet<PathBuf> = HashSet::new();

    for (rel_path, pfile) in persisted.files {
        if !is_safe_rel_path(&rel_path) {
            log::warn!("snapshots: unsafe rel_path '{rel_path}' in persisted turn {turn_id}");
            return Ok(None);
        }
        let abs_path = canon_root.join(&rel_path);
        if pfile.existed_before {
            let Some(ref pre_sha) = pfile.pre_sha256 else {
                log::warn!(
                    "snapshots: missing pre_sha256 for '{rel_path}' in persisted turn {turn_id}"
                );
                return Ok(None);
            };
            if !is_valid_sha256_hex(pre_sha) {
                log::warn!(
                    "snapshots: invalid pre_sha256 for '{rel_path}' in persisted turn {turn_id}"
                );
                return Ok(None);
            }
            let blob_path = blobs_dir.join(pre_sha);
            let Ok(blob_meta) = std_fs::symlink_metadata(&blob_path) else {
                log::warn!("snapshots: missing blob {pre_sha} for persisted turn {turn_id}");
                return Ok(None);
            };
            if blob_meta.file_type().is_symlink() || !blob_meta.is_file() {
                log::warn!(
                    "snapshots: unsafe blob path {} for persisted turn {turn_id}",
                    blob_path.display()
                );
                return Ok(None);
            }
            let Ok(blob_bytes) = std_fs::read(&blob_path) else {
                log::warn!("snapshots: failed to read blob {pre_sha} for persisted turn {turn_id}");
                return Ok(None);
            };
            if sha256_hex(&blob_bytes) != *pre_sha || blob_bytes.len() != pfile.pre_bytes_len {
                log::warn!(
                    "snapshots: blob integrity mismatch for {pre_sha} in persisted turn {turn_id}"
                );
                return Ok(None);
            }
            if !persisted.finalized {
                existing_files.insert(abs_path.clone());
            }
            files.insert(
                abs_path,
                FileBaseline {
                    rel_path: rel_path.clone(),
                    bytes: Arc::<[u8]>::from(blob_bytes),
                    sha256: Arc::<str>::from(pre_sha.as_str()),
                    stat: None,
                },
            );
        } else {
            attributed_paths.insert(abs_path);
        }
        if persisted.finalized {
            post_turn_manifest.insert(
                rel_path,
                PostTurnFileState {
                    existed_before: pfile.existed_before,
                    post_turn_sha256: pfile.post_turn_sha256,
                },
            );
        }
    }

    for rel_file in persisted.existing_files_rel {
        if is_safe_rel_path(&rel_file) {
            existing_files.insert(canon_root.join(rel_file));
        }
    }

    let mut existing_dirs: HashSet<PathBuf> = HashSet::new();
    for rel_dir in persisted.existing_dirs_rel {
        if is_safe_rel_path(&rel_dir) {
            existing_dirs.insert(canon_root.join(rel_dir));
        }
    }

    Ok(Some(TurnSnapshot {
        turn_id: persisted.turn_id,
        vault_root: canon_root,
        created_ms: persisted.created_ms,
        warning: None,
        files: Arc::new(files),
        existing_files: Arc::new(existing_files),
        existing_dirs: Arc::new(existing_dirs),
        existing_scan_complete: persisted.existing_scan_complete,
        attributed_paths: (!attributed_paths.is_empty()).then_some(attributed_paths),
        post_turn_manifest: persisted.finalized.then_some(post_turn_manifest),
        accepted_block_fingerprints: persisted.accepted_block_fingerprints.into_iter().collect(),
        accepted_whole_files: persisted.accepted_whole_files.into_iter().collect(),
        cached_diffs: None,
        persist_pending_gen: 0,
        persisted_gen: 0,
    }))
}

fn prune_cas_snapshots_locked(
    storage_root: &Path,
    vault_root: &Path,
    protected_turn_ids: Option<&HashSet<String>>,
    now: SystemTime,
) -> Result<Vec<String>, CommandError> {
    let Some((_, blobs_dir, turns_dir)) = ensure_cas_dirs_if_exist(storage_root, vault_root)? else {
        return Ok(Vec::new());
    };

    let mut blob_sizes: HashMap<String, u64> = HashMap::new();
    if is_non_symlink_dir(&blobs_dir) {
        if let Ok(entries) = std_fs::read_dir(&blobs_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = std_fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.starts_with('.') {
                    blob_sizes.insert(name, meta.len());
                }
            }
        }
    }

    struct CasTurnEntry {
        turn_id: String,
        path: PathBuf,
        manifest_bytes: u64,
        created_ms: u64,
        referenced_blobs: Vec<String>,
    }

    let mut turn_entries: Vec<CasTurnEntry> = Vec::new();
    let mut had_manifest_read_error = false;
    if is_non_symlink_dir(&turns_dir) {
        let entries = std_fs::read_dir(&turns_dir)
            .map_err(|e| CommandError::io("Failed to read persisted turns directory", e))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std_fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || !name.ends_with(".json") {
                continue;
            }
            let raw = match std_fs::read(&path) {
                Ok(bytes) => bytes,
                Err(err) => {
                    log::warn!(
                        "snapshots: failed to read persisted turn manifest {}; skipping orphan blob sweep for this pass: {err}",
                        path.display()
                    );
                    had_manifest_read_error = true;
                    continue;
                }
            };
            let parsed: PersistedTurnManifest = match serde_json::from_slice::<PersistedTurnManifest>(&raw) {
                Ok(m) if m.version == PERSISTED_TURN_VERSION && validate_turn_id(&m.turn_id).is_ok() => m,
                _ => {
                    log::warn!("snapshots: removing corrupt persisted turn manifest {}", path.display());
                    let _ = std_fs::remove_file(&path);
                    continue;
                }
            };
            let created_ms = if parsed.created_ms > 0 {
                parsed.created_ms
            } else {
                meta.modified()
                    .ok()
                    .and_then(system_time_to_ms)
                    .unwrap_or(0)
            };
            let mut ref_set = BTreeSet::new();
            for f in parsed.files.values() {
                if let Some(ref sha) = f.pre_sha256 {
                    if is_valid_sha256_hex(sha) {
                        ref_set.insert(sha.clone());
                    }
                }
            }
            turn_entries.push(CasTurnEntry {
                turn_id: parsed.turn_id,
                path,
                manifest_bytes: meta.len(),
                created_ms,
                referenced_blobs: ref_set.into_iter().collect(),
            });
        }
    }

    turn_entries.sort_by(|a, b| {
        b.created_ms
            .cmp(&a.created_ms)
            .then_with(|| b.turn_id.cmp(&a.turn_id))
    });

    let now_ms = system_time_to_ms(now).unwrap_or(0);
    let max_age_ms = MAX_DISK_SNAPSHOT_AGE_SECS.saturating_mul(1000);
    let mut kept_turns = 0usize;
    let mut kept_bytes = 0u64;
    let mut kept_blobs: HashSet<String> = HashSet::new();
    let mut removed_turn_ids: Vec<String> = Vec::new();

    for item in turn_entries {
        let additional_blob_bytes: u64 = item
            .referenced_blobs
            .iter()
            .filter(|sha| !kept_blobs.contains(*sha))
            .map(|sha| blob_sizes.get(sha).copied().unwrap_or(0))
            .fold(0u64, u64::saturating_add);
        let incremental_bytes = item.manifest_bytes.saturating_add(additional_blob_bytes);
        let over_size =
            kept_bytes.saturating_add(incremental_bytes) > MAX_DISK_SNAPSHOT_TOTAL_BYTES;

        let is_protected = protected_turn_ids
            .map(|set| set.contains(&item.turn_id))
            .unwrap_or(false);
        if is_protected && !over_size {
            kept_turns += 1;
            kept_bytes = kept_bytes.saturating_add(incremental_bytes);
            kept_blobs.extend(item.referenced_blobs);
            continue;
        }

        let expired = now_ms.saturating_sub(item.created_ms) > max_age_ms;
        let over_count = kept_turns >= MAX_DISK_SNAPSHOT_TURNS;

        if expired || over_count || over_size {
            match std_fs::remove_file(&item.path) {
                Ok(()) => removed_turn_ids.push(item.turn_id),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    removed_turn_ids.push(item.turn_id);
                }
                Err(err) => {
                    log::warn!(
                        "snapshots: failed to remove pruned turn manifest {}: {err}",
                        item.path.display()
                    );
                }
            }
        } else {
            kept_turns += 1;
            kept_bytes = kept_bytes.saturating_add(incremental_bytes);
            kept_blobs.extend(item.referenced_blobs);
        }
    }

    if had_manifest_read_error {
        log::warn!(
            "snapshots: skipping orphan CAS blob deletion in {} due to manifest read error(s)",
            blobs_dir.display()
        );
    } else if is_non_symlink_dir(&blobs_dir) {
        if let Ok(entries) = std_fs::read_dir(&blobs_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = std_fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') {
                    continue;
                }
                if !kept_blobs.contains(&name) {
                    if let Err(err) = std_fs::remove_file(&path) {
                        log::warn!(
                            "snapshots: failed to sweep unreferenced blob {}: {err}",
                            path.display()
                        );
                    }
                }
            }
        }
    }

    Ok(removed_turn_ids)
}

fn remap_disk_only_turns_locked(
    storage_root: &Path,
    canon_vault_root: &Path,
    from_path: &Path,
    to_path: &Path,
    already_handled_turn_ids: &HashSet<String>,
) {
    let Ok(Some((_, _, turns_dir))) = ensure_cas_dirs_if_exist(storage_root, canon_vault_root) else {
        return;
    };
    if !is_non_symlink_dir(&turns_dir) {
        return;
    }
    let Ok(entries) = std_fs::read_dir(&turns_dir) else {
        return;
    };
    let expected_vault_norm = normalized_vault_path_string(canon_vault_root);
    let remap_rel = |old_rel: &str| {
        remap_path_prefix(&canon_vault_root.join(old_rel), from_path, to_path)
            .map(|mapped| normalize_rel_path(canon_vault_root, &mapped))
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std_fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(turn_id) = name.strip_suffix(".json") else {
            continue;
        };
        if turn_id.starts_with('.') || already_handled_turn_ids.contains(turn_id) {
            continue;
        }
        let Ok(raw) = std_fs::read(&path) else {
            continue;
        };
        let Ok(mut manifest) = serde_json::from_slice::<PersistedTurnManifest>(&raw) else {
            continue;
        };
        if manifest.version != PERSISTED_TURN_VERSION || manifest.turn_id != turn_id {
            continue;
        }
        let persisted_vault_norm =
            normalize_vault_path(&manifest.vault_root).unwrap_or_else(|_| manifest.vault_root.clone());
        if persisted_vault_norm != expected_vault_norm {
            continue;
        }

        let has_collision = manifest.files.keys().any(|old_rel| {
            remap_rel(old_rel)
                .is_some_and(|next_rel| next_rel != *old_rel && manifest.files.contains_key(&next_rel))
        });
        if has_collision {
            let _ = std_fs::remove_file(&path);
            continue;
        }

        let mut changed = false;
        let mut added_ancestors: HashSet<PathBuf> = HashSet::new();
        let mut next_files = BTreeMap::new();
        for (old_rel, state) in manifest.files {
            if let Some(next_rel) = remap_rel(&old_rel) {
                if next_rel != old_rel {
                    changed = true;
                    if !state.existed_before || !manifest.finalized {
                        collect_vault_ancestors(
                            canon_vault_root,
                            &canon_vault_root.join(&next_rel),
                            &mut added_ancestors,
                        );
                    }
                }
                next_files.insert(next_rel, state);
            } else {
                next_files.insert(old_rel, state);
            }
        }
        manifest.files = next_files;

        if !manifest.existing_files_rel.is_empty() {
            let mut next_existing_files: BTreeSet<String> = BTreeSet::new();
            for old_file in manifest.existing_files_rel {
                if let Some(next_file) = remap_rel(&old_file) {
                    if next_file != old_file {
                        changed = true;
                        collect_vault_ancestors(
                            canon_vault_root,
                            &canon_vault_root.join(&next_file),
                            &mut added_ancestors,
                        );
                    }
                    next_existing_files.insert(next_file);
                } else {
                    next_existing_files.insert(old_file);
                }
            }
            manifest.existing_files_rel = next_existing_files.into_iter().collect();
        }

        let mut next_dirs_set: BTreeSet<String> = BTreeSet::new();
        for old_dir in manifest.existing_dirs_rel {
            if let Some(next_dir) = remap_rel(&old_dir) {
                if next_dir != old_dir {
                    changed = true;
                }
                next_dirs_set.insert(next_dir);
            } else {
                next_dirs_set.insert(old_dir);
            }
        }
        for anc in added_ancestors {
            let rel_dir = normalize_rel_path(canon_vault_root, &anc);
            if is_safe_rel_path(&rel_dir) && next_dirs_set.insert(rel_dir) {
                changed = true;
            }
        }
        manifest.existing_dirs_rel = next_dirs_set.into_iter().collect();

        if !manifest.accepted_block_fingerprints.is_empty() {
            let mut next_fps: Vec<String> = manifest
                .accepted_block_fingerprints
                .iter()
                .map(|entry| match entry.split_once("::") {
                    Some((old_rel, rest)) => match remap_rel(old_rel) {
                        Some(next_rel) if next_rel != old_rel => {
                            changed = true;
                            format!("{next_rel}::{rest}")
                        }
                        _ => entry.clone(),
                    },
                    None => entry.clone(),
                })
                .collect();
            next_fps.sort();
            next_fps.dedup();
            manifest.accepted_block_fingerprints = next_fps;
        }

        if !manifest.accepted_whole_files.is_empty() {
            let mut next_whole: Vec<String> = manifest
                .accepted_whole_files
                .iter()
                .map(|old_rel| match remap_rel(old_rel) {
                    Some(next_rel) if next_rel != *old_rel => {
                        changed = true;
                        next_rel
                    }
                    _ => old_rel.clone(),
                })
                .collect();
            next_whole.sort();
            next_whole.dedup();
            manifest.accepted_whole_files = next_whole;
        }

        if changed {
            if let Ok(json_bytes) = serde_json::to_vec(&manifest) {
                let _ = atomic_write_cas_file(&path, &json_bytes);
            }
        }
    }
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

fn insert_turn_locked(table: &mut SnapshotTable, mut snapshot: TurnSnapshot) {
    snapshot.vault_root = canonicalize_vault_root(&snapshot.vault_root);
    let key = TurnSnapshotKey {
        vault_root: snapshot.vault_root.clone(),
        turn_id: snapshot.turn_id.clone(),
    };
    if table.entries.contains_key(&key) {
        table.order.retain(|k| k != &key);
    }
    table.entries.insert(key.clone(), snapshot);
    table.order.push_back(key);
    while table.order.len() > MAX_RETAINED_TURNS {
        if let Some(evicted_key) = table.order.pop_front() {
            table.entries.remove(&evicted_key);
        }
    }
}

#[derive(Default)]
struct DiskIoState {
    written_gens: HashMap<TurnSnapshotKey, u64>,
}

/// LRU-bounded store of pre-AI-turn baselines, keyed by `(vault_root, turn_id)`,
/// backed by content-addressed persistence under `<storage_root>/turn-snapshots/<vault_hash_16>/`.
#[derive(Clone)]
pub struct SnapshotStore {
    turns: Arc<Mutex<SnapshotTable>>,
    storage_root: PathBuf,
    disk_io_lock: Arc<Mutex<DiskIoState>>,
}

impl Default for SnapshotStore {
    fn default() -> Self {
        Self::with_storage_root(app_support_dir())
    }
}

impl SnapshotStore {
    pub(crate) fn is_path_covered_in_turn_snapshot(
        &self,
        vault_root: &Path,
        turn_id: &str,
        resolved_target: &Path,
    ) -> bool {
        let key = TurnSnapshotKey::new(vault_root, turn_id);
        // The caller resolves symlinks, but the vault itself may have an alias
        // (for example /var on macOS). Preserve missing descendants for creates.
        let target = match std_fs::canonicalize(resolved_target) {
            Ok(path) => path,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                match resolved_target.strip_prefix(vault_root) {
                    Ok(rel) => key.vault_root.join(rel),
                    Err(_) => resolved_target.to_path_buf(),
                }
            }
            Err(_) => return false,
        };
        if target == key.vault_root || !target.starts_with(&key.vault_root) {
            return false;
        }
        let status = inspect_vault_file_no_symlink(&key.vault_root, &target);
        let Ok(table) = self.turns.lock() else {
            return false;
        };
        let Some(snap) = table.entries.get(&key) else {
            return false;
        };
        if snap.files.contains_key(&target) {
            return true;
        }
        if snap.existing_files.contains(&target) || !snap.existing_scan_complete {
            return false;
        }
        // Revert removes only attributed creations. A concurrent creation by
        // another writer must not become an implicitly approved edit.
        match status {
            VaultFileCheck::Missing => true,
            VaultFileCheck::RegularFile(_) => snap.attributed_paths.as_ref()
                .is_some_and(|paths| paths.contains(&target)),
            VaultFileCheck::Unsafe => false,
        }
    }

    pub fn with_storage_root(storage_root: PathBuf) -> Self {
        Self {
            turns: Arc::new(Mutex::new(SnapshotTable::default())),
            storage_root,
            disk_io_lock: Arc::new(Mutex::new(DiskIoState::default())),
        }
    }

    pub(crate) fn storage_root(&self) -> &Path {
        &self.storage_root
    }

    fn lock_disk_io(&self) -> std::sync::MutexGuard<'_, DiskIoState> {
        self.disk_io_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_turns(&self) -> Result<std::sync::MutexGuard<'_, SnapshotTable>, CommandError> {
        self.turns
            .lock()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Snapshot store lock poisoned"))
    }

    fn hydrate_turn_from_disk(
        &self,
        vault_root: &Path,
        turn_id: &str,
    ) -> Result<Option<TurnSnapshot>, CommandError> {
        let io = self.lock_disk_io();
        let mut hydrated = hydrate_turn_snapshot_locked(&self.storage_root, vault_root, turn_id)?;
        if let Some(ref mut snap) = hydrated {
            let key = TurnSnapshotKey::new(&snap.vault_root, &snap.turn_id);
            let base_gen = io.written_gens.get(&key).copied().unwrap_or(0);
            snap.persist_pending_gen = base_gen;
            snap.persisted_gen = base_gen;
        }
        Ok(hydrated)
    }

    fn persist_turn_payload_for_gen_locked(
        storage_root: &Path,
        io: &mut DiskIoState,
        target_gen: u64,
        payload: &PersistTurnPayload,
    ) -> Result<bool, CommandError> {
        let key = TurnSnapshotKey::new(&payload.vault_root, &payload.turn_id);
        let written_gen = io.written_gens.get(&key).copied().unwrap_or(0);
        if target_gen <= written_gen {
            return Ok(false);
        }
        persist_turn_payload_locked(storage_root, payload)?;
        io.written_gens.insert(key, target_gen);
        Ok(true)
    }

    fn persist_turn_payload_for_gen(
        &self,
        target_gen: u64,
        payload: &PersistTurnPayload,
    ) -> Result<bool, CommandError> {
        let mut io = self.lock_disk_io();
        Self::persist_turn_payload_for_gen_locked(&self.storage_root, &mut io, target_gen, payload)
    }

    fn flush_turn_persistence(
        &self,
        vault_root: &Path,
        turn_id: &str,
    ) -> Result<bool, CommandError> {
        let mut io = self.lock_disk_io();
        let mut pending: Option<(u64, PersistTurnPayload)> = None;
        self.try_with_turn_mut(vault_root, turn_id, |snap| {
            if snap.has_pending_persistence() {
                if let Some(payload) = extract_persist_payload(snap) {
                    pending = Some((snap.persist_pending_gen, payload));
                } else {
                    snap.persisted_gen = snap.persisted_gen.max(snap.persist_pending_gen);
                }
            }
        });
        let Some((target_gen, payload)) = pending else {
            return Ok(false);
        };
        let wrote = Self::persist_turn_payload_for_gen_locked(
            &self.storage_root,
            &mut io,
            target_gen,
            &payload,
        )?;
        self.try_with_turn_mut(vault_root, turn_id, |snap| {
            snap.persisted_gen = snap.persisted_gen.max(target_gen);
        });
        Ok(wrote)
    }

    fn flush_all_pending_for_vault(&self, vault_root: &Path) {
        let canon = canonicalize_vault_root(vault_root);
        let pending_turn_ids: Vec<String> = self
            .turns
            .lock()
            .map(|table| {
                table
                    .entries
                    .iter()
                    .filter(|(k, snap)| k.vault_root == canon && snap.has_pending_persistence())
                    .map(|(k, _)| k.turn_id.clone())
                    .collect()
            })
            .unwrap_or_default();
        for tid in pending_turn_ids {
            if let Err(err) = self.flush_turn_persistence(&canon, &tid) {
                log::warn!("snapshots: retry persistence failed for turn {tid}: {err}");
            }
        }
    }

    fn prune_cas_snapshots_at(
        &self,
        vault_root: &Path,
        protected_turn_ids: Option<&HashSet<String>>,
        now: SystemTime,
    ) -> Result<(), CommandError> {
        let canon = canonicalize_vault_root(vault_root);
        let mut io = self.lock_disk_io();
        let removed_turn_ids =
            prune_cas_snapshots_locked(&self.storage_root, &canon, protected_turn_ids, now)?;
        for turn_id in removed_turn_ids {
            io.written_gens.remove(&TurnSnapshotKey {
                vault_root: canon.clone(),
                turn_id,
            });
        }
        Ok(())
    }

    fn with_turn_mut<R>(
        &self,
        vault_root: &Path,
        turn_id: &str,
        f: impl FnOnce(&mut TurnSnapshot) -> R,
    ) -> Result<R, CommandError> {
        let key = TurnSnapshotKey::new(vault_root, turn_id);
        {
            let mut table = self.lock_turns()?;
            if let Some(snap) = table.entries.get_mut(&key) {
                return Ok(f(snap));
            }
        }
        if let Some(hydrated) = self.hydrate_turn_from_disk(&key.vault_root, turn_id)? {
            let mut table = self.lock_turns()?;
            if !table.entries.contains_key(&key) {
                insert_turn_locked(&mut table, hydrated);
            }
            if let Some(snap) = table.entries.get_mut(&key) {
                return Ok(f(snap));
            }
        }
        Err(CommandError::new(
            "SNAPSHOT_NOT_FOUND",
            format!("Unknown turn snapshot: {turn_id}"),
        ))
    }

    fn try_with_turn_mut(
        &self,
        vault_root: &Path,
        turn_id: &str,
        f: impl FnOnce(&mut TurnSnapshot),
    ) {
        let key = TurnSnapshotKey::new(vault_root, turn_id);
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

    fn insert_turn(&self, snapshot: TurnSnapshot) {
        let mut evict_flush: Option<(PathBuf, String)> = None;
        if let Ok(table) = self.turns.lock() {
            let new_key = TurnSnapshotKey::new(&snapshot.vault_root, &snapshot.turn_id);
            if !table.entries.contains_key(&new_key) && table.order.len() >= MAX_RETAINED_TURNS {
                if let Some(oldest_key) = table.order.front() {
                    if table
                        .entries
                        .get(oldest_key)
                        .is_some_and(TurnSnapshot::has_pending_persistence)
                    {
                        evict_flush = Some((oldest_key.vault_root.clone(), oldest_key.turn_id.clone()));
                    }
                }
            }
        }
        if let Some((evict_root, evict_tid)) = evict_flush {
            let _ = self.flush_turn_persistence(&evict_root, &evict_tid);
        }
        if let Ok(mut table) = self.turns.lock() {
            insert_turn_locked(&mut table, snapshot);
        }
    }

    fn insert_turn_if_absent(&self, snapshot: TurnSnapshot) -> Result<SnapshotSummary, CommandError> {
        let mut evict_flush: Option<(PathBuf, String)> = None;
        {
            let table = self.lock_turns()?;
            let new_key = TurnSnapshotKey::new(&snapshot.vault_root, &snapshot.turn_id);
            if let Some(existing) = table.entries.get(&new_key) {
                return Ok(SnapshotSummary {
                    turn_id: existing.turn_id.clone(),
                    file_count: existing.files.len(),
                    total_bytes: existing.files.values().map(|f| f.bytes.len()).sum(),
                    created_ms: existing.created_ms,
                    warning: existing.warning.clone(),
                });
            }
            if table.order.len() >= MAX_RETAINED_TURNS {
                if let Some(oldest_key) = table.order.front() {
                    if table
                        .entries
                        .get(oldest_key)
                        .is_some_and(TurnSnapshot::has_pending_persistence)
                    {
                        evict_flush =
                            Some((oldest_key.vault_root.clone(), oldest_key.turn_id.clone()));
                    }
                }
            }
        }
        if let Some((evict_root, evict_tid)) = evict_flush {
            let _ = self.flush_turn_persistence(&evict_root, &evict_tid);
        }
        let mut table = self.lock_turns()?;
        let key = TurnSnapshotKey::new(&snapshot.vault_root, &snapshot.turn_id);
        if let Some(existing) = table.entries.get(&key) {
            return Ok(SnapshotSummary {
                turn_id: existing.turn_id.clone(),
                file_count: existing.files.len(),
                total_bytes: existing.files.values().map(|f| f.bytes.len()).sum(),
                created_ms: existing.created_ms,
                warning: existing.warning.clone(),
            });
        }
        let summary = SnapshotSummary {
            turn_id: snapshot.turn_id.clone(),
            file_count: snapshot.files.len(),
            total_bytes: snapshot.files.values().map(|f| f.bytes.len()).sum(),
            created_ms: snapshot.created_ms,
            warning: snapshot.warning.clone(),
        };
        insert_turn_locked(&mut table, snapshot);
        Ok(summary)
    }

    pub fn turn_ids_for_vault(&self, vault_root: &Path) -> HashSet<String> {
        turn_ids_for_vault_from_table(&self.turns, vault_root)
    }

    pub fn clear_vault(&self, vault_root: &Path) -> usize {
        let canon = canonicalize_vault_root(vault_root);
        let mut io = self.lock_disk_io();
        io.written_gens.retain(|k, _| k.vault_root != canon);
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
    /// evicted (from both RAM and persisted disk manifest) so reverting cannot overwrite
    /// or delete the wrong file.
    pub fn remap_entry_paths(&self, vault_root: &Path, from_path: &Path, to_path: &Path) {
        if from_path == to_path {
            return;
        }
        let canon = canonicalize_vault_root(vault_root);
        let mut handled_turn_ids: HashSet<String> = HashSet::new();
        let mut evicted_turn_ids: Vec<String> = Vec::new();
        let mut updated_payloads: Vec<(u64, PersistTurnPayload)> = Vec::new();

        let mut io = self.lock_disk_io();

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
                handled_turn_ids.insert(snap.turn_id.clone());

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
                        evicted_turn_ids.push(snap.turn_id);
                    }
                    continue;
                }

                let mut snap_changed = false;
                let mut added_ancestor_dirs: HashSet<PathBuf> = HashSet::new();

                if any_file_match {
                    snap_changed = true;
                    let mut next_files = HashMap::with_capacity(snap.files.len());
                    for (old_key, base) in snap.files.iter() {
                        if let Some(new_key) = remap_path_prefix(old_key, from_path, to_path) {
                            let next_rel = normalize_rel_path(&snap.vault_root, &new_key);
                            collect_vault_ancestors(&snap.vault_root, &new_key, &mut added_ancestor_dirs);
                            next_files.insert(
                                new_key,
                                FileBaseline {
                                    rel_path: next_rel,
                                    bytes: Arc::clone(&base.bytes),
                                    sha256: Arc::clone(&base.sha256),
                                    stat: None,
                                },
                            );
                        } else {
                            next_files.insert(old_key.clone(), base.clone());
                        }
                    }
                    snap.files = Arc::new(next_files);
                }

                if let Some(next_existing) = remap_path_set(
                    &snap.existing_files, from_path, to_path, Some(&snap.vault_root), &mut added_ancestor_dirs,
                ) {
                    snap_changed = true;
                    snap.existing_files = Arc::new(next_existing);
                }
                if let Some(mut next_dirs) = remap_path_set(
                    &snap.existing_dirs, from_path, to_path, Some(&snap.vault_root), &mut added_ancestor_dirs,
                ) {
                    snap_changed = true;
                    next_dirs.extend(added_ancestor_dirs);
                    snap.existing_dirs = Arc::new(next_dirs);
                } else if !added_ancestor_dirs.is_empty() {
                    snap_changed = true;
                    let mut next_dirs = (*snap.existing_dirs).clone();
                    next_dirs.extend(added_ancestor_dirs);
                    snap.existing_dirs = Arc::new(next_dirs);
                }
                let next_attr = snap.attributed_paths.as_ref().and_then(|attributed| {
                    let mut ignored = HashSet::new();
                    remap_path_set(attributed, from_path, to_path, None, &mut ignored)
                });
                if let Some(next_attr) = next_attr {
                    snap_changed = true;
                    snap.attributed_paths = Some(next_attr);
                }
                let next_manifest = snap.post_turn_manifest.as_ref().map(|manifest| {
                    manifest
                        .iter()
                        .map(|(old_rel, state)| {
                            let mapped = remap_rel(&snap.vault_root, old_rel)
                                .unwrap_or_else(|| old_rel.clone());
                            if mapped != *old_rel {
                                snap_changed = true;
                            }
                            (mapped, state.clone())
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
                            Some((old_rel, rest)) => match remap_rel(&snap.vault_root, old_rel) {
                                Some(next_rel) if next_rel != old_rel => {
                                    snap_changed = true;
                                    format!("{next_rel}::{rest}")
                                }
                                _ => entry.clone(),
                            },
                            None => entry.clone(),
                        })
                        .collect();
                }
                if !snap.accepted_whole_files.is_empty() {
                    snap.accepted_whole_files = snap
                        .accepted_whole_files
                        .iter()
                        .map(|old_rel| match remap_rel(&snap.vault_root, old_rel) {
                            Some(next_rel) if next_rel != *old_rel => {
                                snap_changed = true;
                                next_rel
                            }
                            _ => old_rel.clone(),
                        })
                        .collect();
                }
                snap.cached_diffs = None;

                if snap_changed {
                    snap.mark_persist_dirty();
                    if let Some(payload) = extract_persist_payload(&snap) {
                        updated_payloads.push((snap.persist_pending_gen, payload));
                    }
                }

                table.entries.insert(key.clone(), snap);
                retained_order.push_back(key);
            }
            table.order = retained_order;
        }

        let mut succeeded_gens: Vec<(String, u64)> = Vec::new();
        for evicted_turn_id in evicted_turn_ids {
            io.written_gens.remove(&TurnSnapshotKey {
                vault_root: canon.clone(),
                turn_id: evicted_turn_id.clone(),
            });
            if let Err(err) = delete_persisted_turn_locked(&self.storage_root, &canon, &evicted_turn_id) {
                log::warn!("snapshots: failed to delete evicted turn manifest {evicted_turn_id}: {err}");
            }
        }
        for (target_gen, payload) in updated_payloads {
            match Self::persist_turn_payload_for_gen_locked(
                &self.storage_root,
                &mut io,
                target_gen,
                &payload,
            ) {
                Ok(_) => succeeded_gens.push((payload.turn_id, target_gen)),
                Err(err) => {
                    log::warn!("snapshots: failed to persist remapped turn manifest {}: {err}", payload.turn_id);
                }
            }
        }
        remap_disk_only_turns_locked(
            &self.storage_root,
            &canon,
            from_path,
            to_path,
            &handled_turn_ids,
        );
        for (tid, target_gen) in succeeded_gens {
            self.try_with_turn_mut(&canon, &tid, |snap| {
                snap.persisted_gen = snap.persisted_gen.max(target_gen);
            });
        }
    }
}

/// Returns all turn IDs for `vault_root` that are currently available for diff/revert,
/// either in RAM (unfinalized or with a non-empty `post_turn_manifest`) or persisted in
/// `<vault_snap_dir>/turns/*.json`.
pub(crate) fn available_turn_ids_for_vault(
    store: &SnapshotStore,
    vault_root: &Path,
) -> HashSet<String> {
    let canon = canonicalize_vault_root(vault_root);
    let mut out = HashSet::new();
    let mut empty_in_ram = HashSet::new();

    if let Ok(table) = store.turns.lock() {
        for (key, snap) in &table.entries {
            if key.vault_root == canon {
                let has_available_data = match snap.post_turn_manifest.as_ref() {
                    None => true,
                    Some(manifest) => !manifest.is_empty(),
                };
                if has_available_data {
                    out.insert(key.turn_id.clone());
                } else {
                    empty_in_ram.insert(key.turn_id.clone());
                }
            }
        }
    }

    let _io = store.lock_disk_io();
    if let Ok(Some((_, _, turns_dir))) = ensure_cas_dirs_if_exist(&store.storage_root, vault_root) {
        if is_non_symlink_dir(&turns_dir) {
            if let Ok(entries) = std_fs::read_dir(&turns_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Ok(meta) = std_fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if meta.file_type().is_symlink() || !meta.is_file() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if let Some(stem) = name.strip_suffix(".json") {
                        if !stem.starts_with('.')
                            && validate_turn_id(stem).is_ok()
                            && !empty_in_ram.contains(stem)
                        {
                            out.insert(stem.to_string());
                        }
                    }
                }
            }
        }
    }

    out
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

pub(crate) fn is_known_binary_extension(name: &str) -> bool {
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

pub(crate) fn is_binary_content(bytes: &[u8]) -> bool {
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

/// Captures and immediately persists a pre-AI-turn baseline for text/markdown vault files under
/// the per-file size cap, reusing unchanged in-memory baselines and CAS blobs on disk.
///
/// Fails closed if the initial baseline cannot be persisted to disk so the agent never starts
/// modifying files without a crash-recoverable baseline. If a snapshot already exists for
/// `(vault_root, turn_id)`, returns its summary immediately without overwriting the earlier baseline.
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

#[cfg(test)]
pub(crate) fn capture_one_file_for_test(
    store: &SnapshotStore,
    vault_root: &Path,
    turn_id: &str,
    first: &str,
) {
    capture_pre_turn_with_limits(
        store,
        vault_root,
        turn_id,
        Some(vec![first.to_string()]),
        CaptureLimits { max_snapshot_files: 1, ..DEFAULT_CAPTURE_LIMITS },
    ).unwrap();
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
    if let Some(hydrated) = store.hydrate_turn_from_disk(&canon_root, turn_id)? {
        return store.insert_turn_if_absent(hydrated);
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
                    FileBaseline {
                        rel_path: prev.rel_path.clone(),
                        bytes: Arc::clone(&prev.bytes),
                        sha256: Arc::clone(&prev.sha256),
                        stat: Some(fp),
                    },
                );
                continue;
            }
        }

        let (bytes, sha256, final_stat) = match std_fs::File::open(&target) {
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
                let (shared_bytes, shared_sha) = match prev_entry {
                    Some(prev) if buf.as_slice() == prev.bytes.as_ref() => {
                        (Arc::clone(&prev.bytes), Arc::clone(&prev.sha256))
                    }
                    _ => {
                        let sha = Arc::<str>::from(sha256_hex(&buf));
                        (Arc::<[u8]>::from(buf), sha)
                    }
                };
                let recorded_stat = open_meta
                    .as_ref()
                    .and_then(FileStatFingerprint::from_metadata)
                    .or(stat_fp);
                (shared_bytes, shared_sha, recorded_stat)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                read_failures += 1;
                continue;
            }
        };

        total_bytes += bytes.len();
        let rel_path = normalize_rel_path(&canon_root, &target);
        files.insert(target, FileBaseline { rel_path, bytes, sha256, stat: final_stat });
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

    let mut snapshot = TurnSnapshot {
        turn_id: turn_id.to_string(),
        vault_root: canon_root,
        created_ms,
        warning,
        files: Arc::new(files),
        existing_files: Arc::new(scan.existing_files),
        existing_dirs: Arc::new(scan.existing_dirs),
        existing_scan_complete: scan.existing_scan_complete,
        attributed_paths: None,
        post_turn_manifest: None,
        accepted_block_fingerprints: HashSet::new(),
        accepted_whole_files: HashSet::new(),
        cached_diffs: None,
        persist_pending_gen: 1,
        persisted_gen: 0,
    };

    let initial_payload = extract_persist_payload(&snapshot).ok_or_else(|| {
        CommandError::new(
            "SNAPSHOT_PERSIST_FAILED",
            format!("Failed to build initial baseline payload for turn '{turn_id}'"),
        )
    })?;
    store
        .persist_turn_payload_for_gen(snapshot.persist_pending_gen, &initial_payload)
        .map_err(|err| {
            log::error!(
                "Snapshot capture failed persisting initial baseline for turn {turn_id}: {err}"
            );
            err
        })?;
    snapshot.persisted_gen = snapshot.persist_pending_gen;

    store.insert_turn_if_absent(snapshot)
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

fn make_snapshot_view(snap: &TurnSnapshot) -> TurnDiffSnapshotView {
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
}

fn get_turn_snapshot_view(
    store: &SnapshotStore,
    turn_id: &str,
    active_vault_root: Option<&Path>,
) -> Result<TurnDiffSnapshotView, CommandError> {
    match active_vault_root {
        Some(active_root) => {
            let key = TurnSnapshotKey::new(active_root, turn_id);
            {
                let table = store.lock_turns()?;
                if let Some(found) = table.entries.get(&key) {
                    return Ok(make_snapshot_view(found));
                }
            }
            if let Some(hydrated) = store.hydrate_turn_from_disk(&key.vault_root, turn_id)? {
                let view = make_snapshot_view(&hydrated);
                store.insert_turn(hydrated);
                return Ok(view);
            }
            let table = store.lock_turns()?;
            if let Some(found) = table.entries.get(&key) {
                return Ok(make_snapshot_view(found));
            }
            if table.entries.keys().any(|k| k.turn_id == turn_id) {
                return Err(CommandError::new(
                    "VAULT_MISMATCH",
                    "该 AI 回合快照属于其他仓库，请先切回对应仓库后再操作。",
                ));
            }
            Err(CommandError::new(
                "SNAPSHOT_NOT_FOUND",
                format!("Unknown turn snapshot: {turn_id}"),
            ))
        }
        None => {
            let table = store.lock_turns()?;
            let snap = table
                .order
                .iter()
                .rev()
                .find(|k| k.turn_id == turn_id)
                .and_then(|k| table.entries.get(k))
                .ok_or_else(|| {
                    CommandError::new(
                        "SNAPSHOT_NOT_FOUND",
                        format!("Unknown turn snapshot: {turn_id}"),
                    )
                })?;
            Ok(make_snapshot_view(snap))
        }
    }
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

    let mut newly_finalized = false;
    store.try_with_turn_mut(vault_root, turn_id, |snap| {
        if let Some(manifest) = manifest_to_record {
            if snap.post_turn_manifest.is_none() {
                snap.post_turn_manifest = Some(manifest);
                newly_finalized = true;
                snap.mark_persist_dirty();
            }
        }
        snap.cached_diffs = Some(out.clone());
    });

    match store.flush_turn_persistence(vault_root, turn_id) {
        Ok(true) => {
            if let Err(err) = store.prune_cas_snapshots_at(vault_root, None, SystemTime::now()) {
                log::warn!("snapshots: failed to prune CAS snapshots after turn {turn_id}: {err}");
            }
        }
        Ok(false) if newly_finalized => {
            if let Err(err) = store.prune_cas_snapshots_at(vault_root, None, SystemTime::now()) {
                log::warn!("snapshots: failed to prune CAS snapshots after turn {turn_id}: {err}");
            }
        }
        Ok(false) => {}
        Err(err) => {
            log::warn!("snapshots: failed to persist turn {turn_id} (retained as pending for retry): {err}");
        }
    }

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
                snap.mark_persist_dirty();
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
                snap.mark_persist_dirty();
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
    if let Err(err) = snapshots.flush_turn_persistence(&vault_root, turn_id) {
        log::warn!("snapshots: failed to update persisted turn {turn_id} after block reject (retained as pending): {err}");
    }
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
        if snap.accepted_block_fingerprints.insert(matched_fp) {
            snap.mark_persist_dirty();
        }
    })?;
    if let Err(err) = snapshots.flush_turn_persistence(&vault_root, turn_id) {
        log::warn!(
            "snapshots: failed to update persisted turn {turn_id} after block accept (retained as pending): {err}"
        );
    }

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
        let mut changed = false;
        for file_diff in &computed {
            if file_diff.blocks.is_empty() {
                changed |= snap.accepted_whole_files.insert(file_diff.rel_path.clone());
            } else {
                for block in &file_diff.blocks {
                    changed |= snap
                        .accepted_block_fingerprints
                        .insert(accepted_block_fingerprint(&file_diff.rel_path, block));
                }
            }
        }
        snap.cached_diffs = None;
        if changed {
            snap.mark_persist_dirty();
        }
    })?;
    if let Err(err) = snapshots.flush_turn_persistence(&vault_root, turn_id) {
        log::warn!(
            "snapshots: failed to update persisted turn {turn_id} after accept all (retained as pending): {err}"
        );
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

fn clean_legacy_vault_turn_dirs(vault_root: &Path) -> Result<(), CommandError> {
    let Some(snapshots_dir) = ensure_safe_snapshots_dir(vault_root)? else {
        return Ok(());
    };
    let entries = std_fs::read_dir(&snapshots_dir)
        .map_err(|e| CommandError::io("Failed to read legacy snapshots directory", e))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std_fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("unsaved-") || name.starts_with("s3-sync-") {
            continue;
        }
        if let Err(err) = std_fs::remove_dir_all(&path) {
            log::warn!(
                "snapshots: failed to remove legacy vault turn directory {}: {err}",
                path.display()
            );
        }
    }
    Ok(())
}

fn snapshot_storage_usage_for_root(
    vault_root: &Path,
    snapshots: &SnapshotStore,
) -> Result<StorageUsageInfo, CommandError> {
    let (dir, total_bytes, file_count) =
        match ensure_cas_dirs_if_exist(snapshots.storage_root(), vault_root)? {
            Some((vault_snap_dir, _, _)) => {
                let (bytes, count) = compute_dir_usage(&vault_snap_dir);
                (vault_snap_dir, bytes, count)
            }
            None => (vault_snapshot_dir(snapshots.storage_root(), vault_root), 0, 0),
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
    clean_legacy_vault_turn_dirs(vault_root)?;
    snapshots.clear_vault(vault_root);
    let canon = canonicalize_vault_root(vault_root);
    {
        let mut io = snapshots.lock_disk_io();
        if let Some((vault_snap_dir, _, _)) =
            ensure_cas_dirs_if_exist(snapshots.storage_root(), vault_root)?
        {
            clear_dir_contents(&vault_snap_dir)?;
        }
        io.written_gens.retain(|k, _| k.vault_root != canon);
    }
    snapshot_storage_usage_for_root(vault_root, snapshots)
}

fn prune_vault_snapshots_for_root(
    vault_root: &Path,
    snapshots: &SnapshotStore,
) -> Result<StorageUsageInfo, CommandError> {
    snapshots.flush_all_pending_for_vault(vault_root);
    prune_disk_snapshots(vault_root, None)?;
    snapshots.prune_cas_snapshots_at(vault_root, None, SystemTime::now())?;
    snapshot_storage_usage_for_root(vault_root, snapshots)
}

#[tauri::command]
pub async fn get_snapshot_storage_usage(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
    snapshots: State<'_, SnapshotStore>,
) -> Result<StorageUsageInfo, CommandError> {
    let root = require_active_vault_root(&vault, vault_path.as_deref())?;
    let store = snapshots.inner().clone();
    run_blocking(move || snapshot_storage_usage_for_root(&root, &store)).await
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

    fn test_store() -> (TempDir, SnapshotStore) {
        let tmp = TempDir::new().unwrap();
        let store = SnapshotStore::with_storage_root(tmp.path().to_path_buf());
        (tmp, store)
    }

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

        let (_snap_tmp, store) = test_store();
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

        let (_snap_tmp, store) = test_store();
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
    fn legacy_vault_disk_pruning_enforces_turn_count_age_size_and_preserves_unsaved() {
        let vault = TempDir::new().unwrap();
        let snap_root = vault.path().join(".beread").join("snapshots");
        std_fs::create_dir_all(&snap_root).unwrap();
        std_fs::write(vault.path().join("note.md"), "# Current\n").unwrap();

        let base_time = SystemTime::now();

        // Simulate 23 pre-existing s3-sync / legacy turn directories inside `.beread/snapshots`.
        for idx in 0..23u64 {
            let turn_dir = snap_root.join(format!("s3-sync-{idx:02}"));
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

        prune_disk_snapshots_at(vault.path(), None, base_time).unwrap();

        // 20 newest directories retained (03..=22); 00..=02 pruned.
        for idx in 0..3u64 {
            assert!(!snap_root.join(format!("s3-sync-{idx:02}")).exists());
        }
        for idx in 3..23u64 {
            assert!(snap_root.join(format!("s3-sync-{idx:02}")).exists());
        }

        // Unsaved conflict backups must never be removed by automatic pruning.
        for idx in 0..23u64 {
            assert!(snap_root.join(format!("unsaved-{idx:02}-note.md")).exists());
        }

        // Age pruning: at +8 days, unprotected turns (>7 days) are pruned while protected
        // turns survive; unsaved backups are always preserved.
        let mut protected = HashSet::new();
        protected.insert("s3-sync-04".to_string());
        let after_8_days = base_time + Duration::from_secs(8 * 24 * 3600);
        prune_disk_snapshots_at(vault.path(), Some(&protected), after_8_days).unwrap();
        assert!(snap_root.join("s3-sync-04").exists());
        assert!(!snap_root.join("s3-sync-05").exists());
        assert!(snap_root.join("unsaved-00-note.md").exists());
        assert!(snap_root.join("unsaved-22-note.md").exists());

        // Even at +30 days, unsaved conflict backups remain untouched by automatic pruning.
        let after_30_days = base_time + Duration::from_secs(30 * 24 * 3600);
        prune_disk_snapshots_at(vault.path(), Some(&protected), after_30_days).unwrap();
        assert!(snap_root.join("unsaved-00-note.md").exists());
        assert!(snap_root.join("unsaved-22-note.md").exists());
        assert!(snap_root.join("s3-sync-04").exists());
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

        let (_snap_tmp, store) = test_store();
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
        // Create three 40 MiB legacy s3-sync directories (total 120 MiB > 100 MiB cap).
        let big_payload = vec![b'x'; 40 * 1024 * 1024];
        for (idx, age_mins) in [(1u64, 30u64), (2, 20), (3, 10)] {
            let dir = snap_root_a.join(format!("s3-sync-big-{idx}"));
            std_fs::create_dir_all(&dir).unwrap();
            let file_path = dir.join("blob.md");
            std_fs::write(&file_path, &big_payload).unwrap();
            set_file_mtime(&file_path, now - Duration::from_secs(age_mins * 60));
        }

        prune_disk_snapshots_at(vault_a.path(), None, now).unwrap();
        // Oldest s3-sync-big-1 is pruned; big-2 and big-3 (80 MiB total <= 100 MiB) stay.
        assert!(!snap_root_a.join("s3-sync-big-1").exists());
        assert!(snap_root_a.join("s3-sync-big-2").exists());
        assert!(snap_root_a.join("s3-sync-big-3").exists());

        // Also seed a leftover legacy flat AI turn folder and an unsaved backup file.
        let legacy_ai_turn = snap_root_a.join("legacy-ai-turn");
        std_fs::create_dir_all(&legacy_ai_turn).unwrap();
        std_fs::write(legacy_ai_turn.join("note.md"), "old flat copy").unwrap();
        let unsaved_backup = snap_root_a.join("unsaved-01-note.md");
        std_fs::write(&unsaved_backup, "unsaved draft").unwrap();

        // Populate CAS SnapshotStore for both vaults, then report usage and clear only vault A.
        let (_snap_tmp, store) = test_store();
        std_fs::write(vault_a.path().join("a.md"), "# A Original\n").unwrap();
        std_fs::write(vault_b.path().join("b.md"), "# B Original\n").unwrap();
        capture_pre_turn_internal(&store, vault_a.path(), "turn-a", None).unwrap();
        capture_pre_turn_internal(&store, vault_b.path(), "turn-b", None).unwrap();
        std_fs::write(vault_a.path().join("a.md"), "# A Edited\n").unwrap();
        std_fs::write(vault_b.path().join("b.md"), "# B Edited\n").unwrap();
        compute_turn_diffs_internal(&store, "turn-a", Some(vault_a.path())).unwrap();
        compute_turn_diffs_internal(&store, "turn-b", Some(vault_b.path())).unwrap();

        let usage = snapshot_storage_usage_for_root(vault_a.path(), &store).unwrap();
        // 1 blob + 1 turn manifest in <storage_root>/turn-snapshots/<vault_hash_16>/
        assert_eq!(usage.file_count, 2);
        assert_eq!(usage.cleanable_count, 2);
        assert!(usage.total_bytes > "# A Original\n".len() as u64);
        assert_eq!(usage.cleanable_bytes, usage.total_bytes);
        assert!(usage.dir_path.contains(TURN_SNAPSHOTS_SUBDIR));

        let usage_json = serde_json::to_value(&usage).unwrap();
        assert!(usage_json.get("dirPath").is_some());
        assert!(usage_json.get("totalBytes").is_some());
        assert!(usage_json.get("fileCount").is_some());
        assert!(usage_json.get("cleanableBytes").is_some());
        assert!(usage_json.get("cleanableCount").is_some());

        let cleared = clear_snapshot_storage_for_root(vault_a.path(), &store).unwrap();
        assert_eq!(cleared.total_bytes, 0);
        assert_eq!(cleared.file_count, 0);
        assert_eq!(cleared.cleanable_bytes, 0);
        assert_eq!(cleared.cleanable_count, 0);
        assert!(store.turn_ids_for_vault(vault_a.path()).is_empty());
        assert!(available_turn_ids_for_vault(&store, vault_a.path()).is_empty());
        assert!(store.turn_ids_for_vault(vault_b.path()).contains("turn-b"));
        assert!(available_turn_ids_for_vault(&store, vault_b.path()).contains("turn-b"));

        // Clearing vault A removed legacy flat AI turn folder while preserving s3-sync-* and unsaved-*.md.
        assert!(!legacy_ai_turn.exists());
        assert!(snap_root_a.join("s3-sync-big-2").exists());
        assert!(unsaved_backup.exists());
    }

    #[test]
    fn remaps_snapshot_paths_across_file_and_folder_moves_without_losing_moved_files_on_revert() {
        let dir = TempDir::new().unwrap();
        std_fs::write(dir.path().join("edited_by_ai.md"), "# Original AI\n\nBody.\n").unwrap();
        std_fs::write(dir.path().join("untouched.md"), "# Keep Me\n").unwrap();
        std_fs::write(dir.path().join("asset.png"), b"png-bytes").unwrap();

        let (_snap_tmp, store) = test_store();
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

        let (_snap_tmp, store) = test_store();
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
                sha256: Arc::from(sha256_hex(b"# Tracked\n")),
                stat: None,
            },
        );
        let mut existing_set = HashSet::new();
        existing_set.insert(tracked.clone());
        existing_set.insert(existing_unbaselined.clone());

        let (_snap_tmp2, store2) = test_store();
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
            persist_pending_gen: 0,
            persisted_gen: 0,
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

        let (_snap_tmp, store) = test_store();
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
        let (_snap_tmp, store) = test_store();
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

        let (_snap_tmp, store) = test_store();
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

        let (_snap_tmp, store) = test_store();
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
        let (_snap_tmp, store) = test_store();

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

        // 2. Symlinked .beread directory must fail save_unsaved_backup_inner and clear_snapshot_storage_for_root,
        //    and symlinked turn-snapshots root must fail CAS storage usage inspection.
        let outside_beread = TempDir::new().unwrap();
        symlink(outside_beread.path(), canon_vault.join(".beread")).unwrap();
        let (_snap_tmp, store) = test_store();
        let clear_err = clear_snapshot_storage_for_root(&canon_vault, &store).unwrap_err();
        assert_eq!(clear_err.code, "UNSAFE_SNAPSHOT_PATH");
        let bak_err = save_unsaved_backup_inner(
            Some(&canon_vault),
            canon_vault.as_path(),
            &ExternalFileRegistry::default(),
            "note.md",
            "# Draft\n",
        )
        .unwrap_err();
        assert_eq!(bak_err.code, "UNSAFE_SNAPSHOT_PATH");

        let sym_storage = TempDir::new().unwrap();
        let outside_cas = TempDir::new().unwrap();
        symlink(outside_cas.path(), sym_storage.path().join(TURN_SNAPSHOTS_SUBDIR)).unwrap();
        let sym_store = SnapshotStore::with_storage_root(sym_storage.path().to_path_buf());
        let cas_err = snapshot_storage_usage_for_root(&canon_vault, &sym_store).unwrap_err();
        assert_eq!(cas_err.code, "UNSAFE_SNAPSHOT_PATH");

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
            persist_pending_gen: 0,
            persisted_gen: 0,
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

        let (_snap_tmp, store) = test_store();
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
            sha256: Arc::from(sha256_hex(&[0xffu8, 0x00, 0xfe, 0x01])),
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
        let (_snap_tmp_fast, store_fast) = test_store();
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

        let (_snap_tmp, store) = test_store();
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
        let covered = |name: &str| store.is_path_covered_in_turn_snapshot(
            capped_dir.path(), "turn-capped", &canon_capped.join(name),
        );
        assert!(covered("doc-3.md"));
        assert!(!covered("doc-0.md"));
        assert!(!covered("new.md"));
        let table = store.turns.lock().unwrap();
        let snap = table.entries.get(&key).unwrap();
        assert!(snap.files.contains_key(&canon_capped.join("doc-3.md")));
        assert!(!snap.existing_scan_complete);
    }

    #[test]
    fn turn_coverage_requires_baselines_or_proven_new_paths() {
        let vault = TempDir::new().unwrap();
        let storage = TempDir::new().unwrap();
        let store = SnapshotStore::with_storage_root(storage.path().to_owned());
        let root = vault.path();
        std_fs::write(root.join("first.md"), "1234").unwrap();
        std_fs::write(root.join("second.md"), "5678").unwrap();
        capture_pre_turn_with_limits(
            &store,
            root,
            "budget",
            Some(vec!["first.md".into()]),
            CaptureLimits { max_total_bytes: 4, ..DEFAULT_CAPTURE_LIMITS },
        ).unwrap();
        let covered = |name: &str| {
            store.is_path_covered_in_turn_snapshot(root, "budget", &root.join(name))
        };
        assert!(!store.is_path_covered_in_turn_snapshot(root, "missing", &root.join("first.md")));
        assert!(covered("first.md"));
        assert!(!covered("second.md"));
        std_fs::remove_file(root.join("second.md")).unwrap();
        assert!(!covered("second.md"));
        assert!(covered("new.md"));
        std_fs::write(root.join("new.md"), "new").unwrap();
        assert!(!covered("new.md"));
        record_turn_attributed_paths(&store, root, "budget", &["new.md".into()]);
        assert!(covered("new.md"));
    }

    #[test]
    fn post_turn_cas_persists_only_modified_blobs_skips_zero_diff_and_never_writes_into_vault() {
        let vault = TempDir::new().unwrap();
        let snap_root = TempDir::new().unwrap();
        let store = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());

        std_fs::create_dir_all(vault.path().join("existing_dir")).unwrap();
        std_fs::write(vault.path().join("untouched.md"), "# Untouched\n").unwrap();
        std_fs::write(vault.path().join("edited.md"), "# Original Edited\n").unwrap();

        // 1. Pre-turn baseline persists outside the vault; 0-diff finalize deletes the turn
        // manifest and sweeps unreferenced blobs while never creating <vault>/.beread.
        capture_pre_turn_internal(&store, vault.path(), "turn-noop", None).unwrap();
        let cas_dir = vault_snapshot_dir(snap_root.path(), vault.path());
        assert!(cas_dir.join(TURNS_SUBDIR).join("turn-noop.json").is_file());
        let noop_diffs = compute_turn_diffs_internal(&store, "turn-noop", Some(vault.path())).unwrap();
        assert!(noop_diffs.is_empty());
        assert!(!vault.path().join(".beread").exists());
        assert!(!cas_dir.join(TURNS_SUBDIR).join("turn-noop.json").exists());
        let noop_usage = snapshot_storage_usage_for_root(vault.path(), &store).unwrap();
        assert_eq!(noop_usage.file_count, 0);
        assert!(!available_turn_ids_for_vault(&store, vault.path()).contains("turn-noop"));

        // 2. Modified + newly created turn persists pre-turn baseline immediately, then post-turn
        // finalize shrinks disk state to only modified/created entries and sweeps untouched blobs.
        capture_pre_turn_internal(&store, vault.path(), "turn-edit", None).unwrap();
        let turn_json_path = cas_dir.join(TURNS_SUBDIR).join("turn-edit.json");
        assert!(turn_json_path.is_file());

        std_fs::write(vault.path().join("edited.md"), "# Updated Edited\n").unwrap();
        std_fs::create_dir_all(vault.path().join("fresh_dir")).unwrap();
        std_fs::write(vault.path().join("fresh_dir/new.md"), "# Created\n").unwrap();
        std_fs::write(vault.path().join("existing_dir/child.md"), "# Child\n").unwrap();
        record_turn_attributed_paths(
            &store,
            vault.path(),
            "turn-edit",
            &[
                "edited.md".to_string(),
                "fresh_dir/new.md".to_string(),
                "existing_dir/child.md".to_string(),
            ],
        );

        let diffs = compute_turn_diffs_internal(&store, "turn-edit", Some(vault.path())).unwrap();
        assert_eq!(diffs.len(), 3);
        assert!(!vault.path().join(".beread").exists());

        assert!(turn_json_path.is_file());

        let persisted: PersistedTurnManifest =
            serde_json::from_slice(&std_fs::read(&turn_json_path).unwrap()).unwrap();
        assert_eq!(persisted.version, PERSISTED_TURN_VERSION);
        assert!(persisted.finalized);
        assert_eq!(persisted.turn_id, "turn-edit");
        assert!(persisted.existing_scan_complete);
        assert_eq!(persisted.existing_dirs_rel, vec!["existing_dir".to_string()]);
        assert_eq!(persisted.files.len(), 3);
        assert!(!persisted.files.contains_key("untouched.md"));

        let expected_blob_sha = sha256_hex(b"# Original Edited\n");
        let edited_meta = &persisted.files["edited.md"];
        assert!(edited_meta.existed_before);
        assert_eq!(edited_meta.pre_sha256.as_deref(), Some(expected_blob_sha.as_str()));
        assert_eq!(edited_meta.pre_bytes_len, "# Original Edited\n".len());
        assert_eq!(edited_meta.post_turn_sha256, sha256_hex(b"# Updated Edited\n"));

        assert!(!persisted.files["fresh_dir/new.md"].existed_before);
        assert!(persisted.files["fresh_dir/new.md"].pre_sha256.is_none());

        // Only 1 blob exists (for edited.md; untouched.md was never written).
        let blob_entries: Vec<_> = std_fs::read_dir(cas_dir.join(BLOBS_SUBDIR))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(blob_entries.len(), 1);
        assert_eq!(
            std_fs::read(cas_dir.join(BLOBS_SUBDIR).join(&expected_blob_sha)).unwrap(),
            b"# Original Edited\n"
        );
        assert!(available_turn_ids_for_vault(&store, vault.path()).contains("turn-edit"));
    }

    #[test]
    fn cross_restart_hydration_supports_diffs_accept_reject_full_revert_and_tamper_detection() {
        let vault = TempDir::new().unwrap();
        let snap_root = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();

        std_fs::create_dir_all(vault.path().join("keep_dir")).unwrap();
        let doc = vault.path().join("doc.md");
        std_fs::write(&doc, "# Title\n\nPara 1.\n\nAnchor.\n\nPara 2.\n").unwrap();

        // Session 1: capture, edit, create files in both new and pre-existing dirs, accept block 1.
        {
            let store1 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
            capture_pre_turn_internal(&store1, vault.path(), "turn-restart", None).unwrap();

            std_fs::write(&doc, "# Title\n\nPara 1 AI.\n\nAnchor.\n\nPara 2 AI.\n").unwrap();
            std_fs::create_dir_all(vault.path().join("fresh_dir/nested")).unwrap();
            std_fs::write(vault.path().join("fresh_dir/nested/created.md"), "# Fresh\n").unwrap();
            std_fs::write(vault.path().join("keep_dir/created2.md"), "# KeepDir\n").unwrap();
            record_turn_attributed_paths(
                &store1,
                vault.path(),
                "turn-restart",
                &[
                    "doc.md".to_string(),
                    "fresh_dir/nested/created.md".to_string(),
                    "keep_dir/created2.md".to_string(),
                ],
            );

            let diffs =
                compute_turn_diffs_internal(&store1, "turn-restart", Some(vault.path())).unwrap();
            let doc_diff = diffs.iter().find(|d| d.rel_path == "doc.md").unwrap();
            assert_eq!(doc_diff.blocks.len(), 2);
            let blk1_id = doc_diff.blocks[0].block_id.clone();

            accept_block_diff_internal(&store1, vault.path(), "turn-restart", "doc.md", &blk1_id)
                .unwrap();
        }

        // Session 2 (fresh empty-RAM SnapshotStore simulating app restart):
        // Hydrates diffs with block 1 still accepted, and supports surgical block reject.
        {
            let store2 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
            assert!(store2.turn_ids_for_vault(vault.path()).is_empty());
            assert!(available_turn_ids_for_vault(&store2, vault.path()).contains("turn-restart"));

            let hydrated_diffs =
                compute_turn_diffs_internal(&store2, "turn-restart", Some(vault.path())).unwrap();
            let doc_diff = hydrated_diffs.iter().find(|d| d.rel_path == "doc.md").unwrap();
            assert_eq!(doc_diff.blocks.len(), 1);
            assert_eq!(doc_diff.blocks[0].new_text.as_deref(), Some("Para 2 AI.\n"));
            assert!(hydrated_diffs.iter().any(|d| d.rel_path == "fresh_dir/nested/created.md"));
            assert!(hydrated_diffs.iter().any(|d| d.rel_path == "keep_dir/created2.md"));

            let blk2_id = doc_diff.blocks[0].block_id.clone();
            let (_, rem_diffs, _) = reject_block_diff_internal(
                &store2,
                &suppression,
                vault.path(),
                "turn-restart",
                "doc.md",
                &blk2_id,
                None,
            )
            .unwrap();
            assert_eq!(
                std_fs::read_to_string(&doc).unwrap(),
                "# Title\n\nPara 1 AI.\n\nAnchor.\n\nPara 2.\n"
            );
            assert!(!rem_diffs.iter().any(|d| d.rel_path == "doc.md"));
        }

        // Session 3 (another fresh restart): full turn revert restores doc.md to exact pre-turn
        // baseline, removes created files + newly-created empty dirs, and keeps pre-existing dir.
        {
            let store3 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
            let reverted = revert_ai_turn_internal(
                &store3,
                &suppression,
                "turn-restart",
                Some(vault.path()),
            )
            .unwrap();
            assert!(reverted.contains(&"doc.md".to_string()));
            assert!(reverted.contains(&"fresh_dir/nested/created.md".to_string()));
            assert!(reverted.contains(&"keep_dir/created2.md".to_string()));

            assert_eq!(
                std_fs::read_to_string(&doc).unwrap(),
                "# Title\n\nPara 1.\n\nAnchor.\n\nPara 2.\n"
            );
            assert!(!vault.path().join("fresh_dir/nested/created.md").exists());
            assert!(!vault.path().join("fresh_dir").exists());
            assert!(!vault.path().join("keep_dir/created2.md").exists());
            assert!(vault.path().join("keep_dir").is_dir());
        }

        // Blob integrity check: corrupting a blob on disk causes fresh hydration to fail cleanly.
        let cas_dir = vault_snapshot_dir(snap_root.path(), vault.path());
        let orig_sha = sha256_hex(b"# Title\n\nPara 1.\n\nAnchor.\n\nPara 2.\n");
        std_fs::write(cas_dir.join(BLOBS_SUBDIR).join(&orig_sha), b"tampered!").unwrap();
        let store4 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        let err = compute_turn_diffs_internal(&store4, "turn-restart", Some(vault.path())).unwrap_err();
        assert_eq!(err.code, "SNAPSHOT_NOT_FOUND");
    }

    #[test]
    fn cas_pruning_enforces_count_age_size_and_sweeps_unreferenced_blobs_keeping_shared() {
        let vault = TempDir::new().unwrap();
        let snap_root = TempDir::new().unwrap();
        let store = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        let cas_dir = vault_snapshot_dir(snap_root.path(), vault.path());
        let blobs_dir = cas_dir.join(BLOBS_SUBDIR);
        let turns_dir = cas_dir.join(TURNS_SUBDIR);
        std_fs::create_dir_all(&blobs_dir).unwrap();
        std_fs::create_dir_all(&turns_dir).unwrap();

        let now = SystemTime::now();
        let now_ms = system_time_to_ms(now).unwrap();
        let vault_norm = normalized_vault_path_string(vault.path());

        let write_cas_turn = |turn_id: &str, created_ms: u64, blob_bytes: &[u8]| -> String {
            let sha = sha256_hex(blob_bytes);
            std_fs::write(blobs_dir.join(&sha), blob_bytes).unwrap();
            let mut files = BTreeMap::new();
            files.insert(
                "note.md".to_string(),
                PersistedTurnFile {
                    existed_before: true,
                    pre_sha256: Some(sha.clone()),
                    pre_bytes_len: blob_bytes.len(),
                    post_turn_sha256: sha256_hex(b"after"),
                },
            );
            let manifest = PersistedTurnManifest {
                version: PERSISTED_TURN_VERSION,
                vault_root: vault_norm.clone(),
                turn_id: turn_id.to_string(),
                created_ms,
                existing_scan_complete: true,
                finalized: true,
                existing_files_rel: Vec::new(),
                existing_dirs_rel: Vec::new(),
                files,
                accepted_block_fingerprints: Vec::new(),
                accepted_whole_files: Vec::new(),
            };
            std_fs::write(
                turns_dir.join(format!("{turn_id}.json")),
                serde_json::to_vec(&manifest).unwrap(),
            )
            .unwrap();
            sha
        };

        // 1. Count limit (20): seed 22 turns; turn-00 and turn-21 share a blob, plus an orphan blob.
        let shared_blob = b"shared-pre-turn-content";
        let shared_sha = write_cas_turn("t-00", now_ms - 22_000, shared_blob);
        let evicted_unique_sha = write_cas_turn("t-01", now_ms - 21_000, b"evicted-only-t01");
        for idx in 2..21u64 {
            let payload = format!("unique-payload-{idx}");
            write_cas_turn(&format!("t-{idx:02}"), now_ms - (22 - idx) * 1_000, payload.as_bytes());
        }
        write_cas_turn("t-21", now_ms - 1_000, shared_blob);
        let orphan_sha = sha256_hex(b"orphan-blob");
        std_fs::write(blobs_dir.join(&orphan_sha), b"orphan-blob").unwrap();

        store.prune_cas_snapshots_at(vault.path(), None, now).unwrap();
        assert!(!turns_dir.join("t-00.json").exists());
        assert!(!turns_dir.join("t-01.json").exists());
        assert!(turns_dir.join("t-02.json").exists());
        assert!(turns_dir.join("t-21.json").exists());
        // Shared blob survives because t-21 still references it; unique evicted & orphan blobs are swept.
        assert!(blobs_dir.join(&shared_sha).is_file());
        assert!(!blobs_dir.join(&evicted_unique_sha).exists());
        assert!(!blobs_dir.join(&orphan_sha).exists());

        // 2. Age limit (7 days) with protected turn override.
        let mut protected = HashSet::new();
        protected.insert("t-02".to_string());
        let after_8_days = now + Duration::from_secs(8 * 24 * 3600);
        store
            .prune_cas_snapshots_at(vault.path(), Some(&protected), after_8_days)
            .unwrap();
        assert!(turns_dir.join("t-02.json").is_file());
        assert!(!turns_dir.join("t-21.json").exists());
        assert!(!blobs_dir.join(&shared_sha).exists());

        // 3. 100 MiB size budget: three distinct 40 MiB blobs -> oldest turn + its blob are swept.
        clear_dir_contents(&cas_dir).unwrap();
        std_fs::create_dir_all(&blobs_dir).unwrap();
        std_fs::create_dir_all(&turns_dir).unwrap();
        let sha1 = write_cas_turn("big-1", now_ms - 3_000, &vec![b'1'; 40 * 1024 * 1024]);
        let sha2 = write_cas_turn("big-2", now_ms - 2_000, &vec![b'2'; 40 * 1024 * 1024]);
        let sha3 = write_cas_turn("big-3", now_ms - 1_000, &vec![b'3'; 40 * 1024 * 1024]);

        store.prune_cas_snapshots_at(vault.path(), None, now).unwrap();
        assert!(!turns_dir.join("big-1.json").exists());
        assert!(!blobs_dir.join(&sha1).exists());
        assert!(turns_dir.join("big-2.json").is_file());
        assert!(turns_dir.join("big-3.json").is_file());
        assert!(blobs_dir.join(&sha2).is_file());
        assert!(blobs_dir.join(&sha3).is_file());
    }

    #[cfg(unix)]
    #[test]
    fn cas_prune_skips_orphan_blob_sweep_on_manifest_read_error() {
        use std::os::unix::fs::PermissionsExt;

        let vault = TempDir::new().unwrap();
        let snap_root = TempDir::new().unwrap();
        let store = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        let cas_dir = vault_snapshot_dir(snap_root.path(), vault.path());
        let blobs_dir = cas_dir.join(BLOBS_SUBDIR);
        let turns_dir = cas_dir.join(TURNS_SUBDIR);
        std_fs::create_dir_all(&blobs_dir).unwrap();
        std_fs::create_dir_all(&turns_dir).unwrap();

        let now = SystemTime::now();
        let now_ms = system_time_to_ms(now).unwrap();
        let vault_norm = normalized_vault_path_string(vault.path());

        let write_turn = |turn_id: &str, blob_bytes: &[u8]| -> (PathBuf, String) {
            let sha = sha256_hex(blob_bytes);
            std_fs::write(blobs_dir.join(&sha), blob_bytes).unwrap();
            let mut files = BTreeMap::new();
            files.insert(
                "note.md".to_string(),
                PersistedTurnFile {
                    existed_before: true,
                    pre_sha256: Some(sha.clone()),
                    pre_bytes_len: blob_bytes.len(),
                    post_turn_sha256: sha256_hex(b"after"),
                },
            );
            let manifest = PersistedTurnManifest {
                version: PERSISTED_TURN_VERSION,
                vault_root: vault_norm.clone(),
                turn_id: turn_id.to_string(),
                created_ms: now_ms - 1_000,
                existing_scan_complete: true,
                finalized: true,
                existing_files_rel: Vec::new(),
                existing_dirs_rel: Vec::new(),
                files,
                accepted_block_fingerprints: Vec::new(),
                accepted_whole_files: Vec::new(),
            };
            let manifest_path = turns_dir.join(format!("{turn_id}.json"));
            std_fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
            (manifest_path, sha)
        };

        let (unreadable_manifest, protected_sha) = write_turn("t-unreadable", b"referenced-by-unreadable");
        let (_, readable_sha) = write_turn("t-readable", b"referenced-by-readable");
        let orphan_sha = sha256_hex(b"true-orphan-blob");
        std_fs::write(blobs_dir.join(&orphan_sha), b"true-orphan-blob").unwrap();

        std_fs::set_permissions(&unreadable_manifest, std_fs::Permissions::from_mode(0o000))
            .unwrap();
        let read_blocked = std_fs::read(&unreadable_manifest).is_err();

        store.prune_cas_snapshots_at(vault.path(), None, now).unwrap();

        if read_blocked {
            // Orphan blob deletion must be skipped when any manifest read fails so referenced blobs are never lost.
            assert!(blobs_dir.join(&protected_sha).is_file());
            assert!(blobs_dir.join(&readable_sha).is_file());
            assert!(blobs_dir.join(&orphan_sha).is_file());
        }

        // Restoring readability allows the next prune pass to sweep true orphans while retaining both referenced blobs.
        std_fs::set_permissions(&unreadable_manifest, std_fs::Permissions::from_mode(0o600))
            .unwrap();
        store.prune_cas_snapshots_at(vault.path(), None, now).unwrap();
        assert!(blobs_dir.join(&protected_sha).is_file());
        assert!(blobs_dir.join(&readable_sha).is_file());
        assert!(!blobs_dir.join(&orphan_sha).exists());
    }

    #[test]
    fn remap_entry_paths_updates_disk_only_persisted_turn_after_restart() {
        let vault = TempDir::new().unwrap();
        let snap_root = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();
        std_fs::write(vault.path().join("note.md"), "# Original\n").unwrap();

        {
            let store1 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
            capture_pre_turn_internal(&store1, vault.path(), "turn-disk-move", None).unwrap();
            std_fs::write(vault.path().join("note.md"), "# Edited\n").unwrap();
            compute_turn_diffs_internal(&store1, "turn-disk-move", Some(vault.path())).unwrap();
        }

        // Fresh store (turn not in RAM): rename note.md -> archive/note.md, then hydrate and revert.
        let store2 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        crate::fs::create_vault_folder_internal(vault.path(), "archive").unwrap();
        crate::fs::rename_vault_entry_with_snapshots(
            vault.path(),
            "note.md",
            "archive/note.md",
            Some(&store2),
        )
        .unwrap();

        let diffs =
            compute_turn_diffs_internal(&store2, "turn-disk-move", Some(vault.path())).unwrap();
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].rel_path, "archive/note.md");

        revert_ai_turn_internal(&store2, &suppression, "turn-disk-move", Some(vault.path()))
            .unwrap();
        assert_eq!(
            std_fs::read_to_string(vault.path().join("archive/note.md")).unwrap(),
            "# Original\n"
        );
        assert!(!vault.path().join("note.md").exists());
    }

    #[test]
    fn capture_reuses_unchanged_file_baseline_arc_and_rereads_modified() {
        let dir = TempDir::new().unwrap();
        let unchanged = dir.path().join("unchanged.md");
        let changed = dir.path().join("changed.md");
        std_fs::write(&unchanged, "# Stable Content\n").unwrap();
        std_fs::write(&changed, "# Version 1\n").unwrap();

        let (_snap_tmp, store) = test_store();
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

        let (_snap_tmp, store) = test_store();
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

    #[test]
    fn prune_vault_snapshots_preserves_recent_legacy_turn_backups_and_retries_pending_persistence() {
        let vault = TempDir::new().unwrap();
        let snap_tmp = TempDir::new().unwrap();
        let legacy_turn_dir = vault.path().join(".beread/snapshots/legacy-turn-01");
        std_fs::create_dir_all(&legacy_turn_dir).unwrap();
        std_fs::write(legacy_turn_dir.join("note.md"), "# Legacy backup\n").unwrap();
        std_fs::write(vault.path().join("note.md"), "# Before\n").unwrap();

        // Block CAS directory creation with a regular file at storage_root/turn-snapshots so
        // pre-turn capture fails closed instead of letting an agent modify files unprotected.
        let blocker = snap_tmp.path().join(TURN_SNAPSHOTS_SUBDIR);
        std_fs::write(&blocker, b"block-dir").unwrap();
        let store = SnapshotStore::with_storage_root(snap_tmp.path().to_path_buf());

        let blocked_err = capture_pre_turn_internal(&store, vault.path(), "turn-blocked", None)
            .unwrap_err();
        assert_eq!(blocked_err.code, "UNSAFE_SNAPSHOT_PATH");
        assert!(store.turn_ids_for_vault(vault.path()).is_empty());

        // Remove blocker so pre-turn capture succeeds, then transiently block post-turn persistence.
        std_fs::remove_file(&blocker).unwrap();
        capture_pre_turn_internal(&store, vault.path(), "turn-retry", None).unwrap();
        std_fs::remove_dir_all(&blocker).unwrap();
        std_fs::write(&blocker, b"block-dir").unwrap();

        std_fs::write(vault.path().join("note.md"), "# After\n").unwrap();
        let diffs = compute_turn_diffs_internal(&store, "turn-retry", Some(vault.path())).unwrap();
        assert_eq!(diffs.len(), 1);

        // Remove transient blocker; vault prune retries pending persistence and keeps recent legacy backup.
        std_fs::remove_file(&blocker).unwrap();
        let usage = prune_vault_snapshots_for_root(vault.path(), &store).unwrap();
        assert_eq!(usage.file_count, 2);
        assert!(legacy_turn_dir.join("note.md").is_file());

        // Fresh SnapshotStore after restart can now hydrate and revert turn-retry.
        let restarted = SnapshotStore::with_storage_root(snap_tmp.path().to_path_buf());
        let suppression = SuppressionRegistry::default();
        let reverted =
            revert_ai_turn_internal(&restarted, &suppression, "turn-retry", Some(vault.path()))
                .unwrap();
        assert_eq!(reverted, vec!["note.md".to_string()]);
        assert_eq!(
            std_fs::read_to_string(vault.path().join("note.md")).unwrap(),
            "# Before\n"
        );
    }

    #[test]
    fn cas_100_mib_disk_limit_is_enforced_independently_of_in_memory_retention() {
        let vault = TempDir::new().unwrap();
        let snap_tmp = TempDir::new().unwrap();
        let store = SnapshotStore::with_storage_root(snap_tmp.path().to_path_buf());

        // Run 3 turns in the same active session, each replacing a distinct ~3.5 MiB file? No, MAX_SNAPSHOT_FILE_BYTES is 4 MiB,
        // so seed 28 files of 3.8 MiB or test prune_cas_snapshots_at with protected_turn_ids containing three 40 MiB turns.
        let cas_dir = vault_snapshot_dir(snap_tmp.path(), vault.path());
        let blobs_dir = cas_dir.join(BLOBS_SUBDIR);
        let turns_dir = cas_dir.join(TURNS_SUBDIR);
        std_fs::create_dir_all(&blobs_dir).unwrap();
        std_fs::create_dir_all(&turns_dir).unwrap();
        let now = SystemTime::now();
        let now_ms = system_time_to_ms(now).unwrap();
        let vault_norm = normalized_vault_path_string(vault.path());

        let mut protected = HashSet::new();
        for (idx, fill) in [(1u64, b'a'), (2, b'b'), (3, b'c')] {
            let tid = format!("mem-big-{idx}");
            protected.insert(tid.clone());
            let blob = vec![fill; 40 * 1024 * 1024];
            let sha = sha256_hex(&blob);
            std_fs::write(blobs_dir.join(&sha), &blob).unwrap();
            let mut files = BTreeMap::new();
            files.insert(
                format!("f{idx}.md"),
                PersistedTurnFile {
                    existed_before: true,
                    pre_sha256: Some(sha),
                    pre_bytes_len: blob.len(),
                    post_turn_sha256: sha256_hex(b"after"),
                },
            );
            let manifest = PersistedTurnManifest {
                version: PERSISTED_TURN_VERSION,
                vault_root: vault_norm.clone(),
                turn_id: tid.clone(),
                created_ms: now_ms - (4 - idx) * 1_000,
                existing_scan_complete: true,
                finalized: true,
                existing_files_rel: Vec::new(),
                existing_dirs_rel: Vec::new(),
                files,
                accepted_block_fingerprints: Vec::new(),
                accepted_whole_files: Vec::new(),
            };
            std_fs::write(
                turns_dir.join(format!("{tid}.json")),
                serde_json::to_vec(&manifest).unwrap(),
            )
            .unwrap();
        }

        // Even when all 3 turns are marked protected, 100 MiB disk cap evicts the oldest 40 MiB turn.
        store
            .prune_cas_snapshots_at(vault.path(), Some(&protected), now)
            .unwrap();
        assert!(!turns_dir.join("mem-big-1.json").exists());
        assert!(turns_dir.join("mem-big-2.json").is_file());
        assert!(turns_dir.join("mem-big-3.json").is_file());
        let usage = snapshot_storage_usage_for_root(vault.path(), &store).unwrap();
        assert!(usage.total_bytes <= MAX_DISK_SNAPSHOT_TOTAL_BYTES);
    }

    #[test]
    fn pre_turn_baseline_persists_immediately_and_recovers_after_crash_before_finalize() {
        let vault_a = TempDir::new().unwrap();
        let vault_b = TempDir::new().unwrap();
        let snap_root = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();

        let note_a = vault_a.path().join("note.md");
        std_fs::write(&note_a, "# Original\n\nBody line.\n").unwrap();

        // 1. Fail-closed: if pre-turn persistence fails, capture returns an error and does not
        // admit the turn into memory.
        let blocked_snap = TempDir::new().unwrap();
        std_fs::write(blocked_snap.path().join(TURN_SNAPSHOTS_SUBDIR), b"blocker").unwrap();
        let blocked_store = SnapshotStore::with_storage_root(blocked_snap.path().to_path_buf());
        let err = capture_pre_turn_internal(&blocked_store, vault_a.path(), "turn-fail", None)
            .unwrap_err();
        assert_eq!(err.code, "UNSAFE_SNAPSHOT_PATH");
        assert!(blocked_store.turn_ids_for_vault(vault_a.path()).is_empty());

        // 2. Capture persists initial baseline immediately before returning; external edit + crash
        // (new SnapshotStore without calling finalize) can still hydrate and restore via block reject.
        {
            let store1 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
            capture_pre_turn_internal(&store1, vault_a.path(), "turn-crash-direct", None).unwrap();

            let cas_dir = vault_snapshot_dir(snap_root.path(), vault_a.path());
            let turn_json = cas_dir.join(TURNS_SUBDIR).join("turn-crash-direct.json");
            assert!(turn_json.is_file());
            let persisted: PersistedTurnManifest =
                serde_json::from_slice(&std_fs::read(&turn_json).unwrap()).unwrap();
            assert!(!persisted.finalized);
            assert_eq!(persisted.files.len(), 1);
            assert_eq!(
                persisted.files["note.md"].pre_sha256.as_deref(),
                Some(sha256_hex(b"# Original\n\nBody line.\n").as_str())
            );

            let key = TurnSnapshotKey::new(vault_a.path(), "turn-crash-direct");
            let table = store1.turns.lock().unwrap();
            let snap = table.entries.get(&key).unwrap();
            assert_eq!(snap.persist_pending_gen, 1);
            assert_eq!(snap.persisted_gen, 1);
            assert!(!snap.has_pending_persistence());
        }

        // Simulate mid-turn file modification followed by crash before turn finalization.
        std_fs::write(&note_a, "# Original\n\nMid-turn edit before crash.\n").unwrap();

        let store2 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        assert!(store2.turn_ids_for_vault(vault_a.path()).is_empty());
        assert!(available_turn_ids_for_vault(&store2, vault_a.path()).contains("turn-crash-direct"));

        reject_block_diff_internal(
            &store2,
            &suppression,
            vault_a.path(),
            "turn-crash-direct",
            "note.md",
            "diff-1",
            None,
        )
        .unwrap();
        assert_eq!(
            std_fs::read_to_string(&note_a).unwrap(),
            "# Original\n\nBody line.\n"
        );

        // 3. Mid-turn crash with both modified and deleted files recovers both originals after restart.
        let note_b = vault_b.path().join("note.md");
        let deleted_b = vault_b.path().join("deleted.md");
        std_fs::write(&note_b, "# Note B\n\nOriginal paragraph.\n").unwrap();
        std_fs::write(&deleted_b, "# Deleted Mid-Turn\n").unwrap();

        {
            let store_b1 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
            capture_pre_turn_internal(&store_b1, vault_b.path(), "turn-crash-full", None).unwrap();
        }
        std_fs::write(&note_b, "# Note B\n\nRewritten before crash.\n").unwrap();
        std_fs::remove_file(&deleted_b).unwrap();

        let store_b2 = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        let hydrated = store_b2
            .hydrate_turn_from_disk(vault_b.path(), "turn-crash-full")
            .unwrap()
            .expect("expected unfinalized pre-turn baseline to hydrate from disk");
        assert!(hydrated.post_turn_manifest.is_none());
        let canon_b = canonicalize_vault_root(vault_b.path());
        assert_eq!(
            hydrated.files[&canon_b.join("note.md")].bytes.as_ref(),
            b"# Note B\n\nOriginal paragraph.\n"
        );
        assert_eq!(
            hydrated.files[&canon_b.join("deleted.md")].bytes.as_ref(),
            b"# Deleted Mid-Turn\n"
        );

        let diffs =
            compute_turn_diffs_internal(&store_b2, "turn-crash-full", Some(vault_b.path())).unwrap();
        assert_eq!(diffs.len(), 2);
        let reverted =
            revert_ai_turn_internal(&store_b2, &suppression, "turn-crash-full", Some(vault_b.path()))
                .unwrap();
        assert!(reverted.contains(&"note.md".to_string()));
        assert!(reverted.contains(&"deleted.md".to_string()));
        assert_eq!(
            std_fs::read_to_string(&note_b).unwrap(),
            "# Note B\n\nOriginal paragraph.\n"
        );
        assert_eq!(
            std_fs::read_to_string(&deleted_b).unwrap(),
            "# Deleted Mid-Turn\n"
        );
    }

    #[test]
    fn concurrent_diff_persistence_and_late_stale_generation_never_overwrite_newer_disk_state() {
        // Part 1: Deterministic simulation of an older generation payload arriving late at the
        // disk write path after newer accept + reject generations have already persisted.
        let vault = TempDir::new().unwrap();
        let snap_root = TempDir::new().unwrap();
        let store = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        let suppression = SuppressionRegistry::default();

        let doc = vault.path().join("doc.md");
        let original = "Block A.\n\nAnchor 1.\n\nBlock B.\n\nAnchor 2.\n\nBlock C.\n";
        std_fs::write(&doc, original).unwrap();
        capture_pre_turn_internal(&store, vault.path(), "turn-gen", None).unwrap();

        std_fs::write(
            &doc,
            "Block A AI.\n\nAnchor 1.\n\nBlock B AI.\n\nAnchor 2.\n\nBlock C AI.\n",
        )
        .unwrap();
        let diffs = compute_turn_diffs_internal(&store, "turn-gen", Some(vault.path())).unwrap();
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].blocks.len(), 3);
        let id_a = diffs[0].blocks[0].block_id.clone();
        let id_b = diffs[0].blocks[1].block_id.clone();

        // Generation 3: accept Block A and capture its payload to replay late.
        accept_block_diff_internal(&store, vault.path(), "turn-gen", "doc.md", &id_a).unwrap();
        let (stale_gen, stale_payload) = {
            let key = TurnSnapshotKey::new(vault.path(), "turn-gen");
            let table = store.turns.lock().unwrap();
            let snap = table.entries.get(&key).unwrap();
            (snap.persist_pending_gen, extract_persist_payload(snap).unwrap())
        };
        assert_eq!(stale_gen, 3);

        // Generation 4: accept Block B.
        let (_, after_b) =
            accept_block_diff_internal(&store, vault.path(), "turn-gen", "doc.md", &id_b).unwrap();
        let doc_after_b = after_b.iter().find(|d| d.rel_path == "doc.md").unwrap();
        assert_eq!(doc_after_b.blocks.len(), 1);
        let id_c = doc_after_b.blocks[0].block_id.clone();

        // Generation 5: reject Block C (mutates doc.md on disk and updates post_turn_sha256).
        let (wr_c, _, _) = reject_block_diff_internal(
            &store,
            &suppression,
            vault.path(),
            "turn-gen",
            "doc.md",
            &id_c,
            None,
        )
        .unwrap();

        let (latest_gen, expected_fps) = {
            let key = TurnSnapshotKey::new(vault.path(), "turn-gen");
            let table = store.turns.lock().unwrap();
            let snap = table.entries.get(&key).unwrap();
            assert_eq!(snap.persist_pending_gen, snap.persisted_gen);
            assert!(snap.persist_pending_gen > stale_gen);
            (snap.persisted_gen, snap.accepted_block_fingerprints.clone())
        };
        assert_eq!(expected_fps.len(), 2);

        // Replay stale generation 3 late: disk write must be skipped and persisted_gen must not regress.
        let wrote_stale = store
            .persist_turn_payload_for_gen(stale_gen, &stale_payload)
            .unwrap();
        assert!(!wrote_stale);
        store.try_with_turn_mut(vault.path(), "turn-gen", |snap| {
            snap.persisted_gen = snap.persisted_gen.max(stale_gen);
            assert_eq!(snap.persisted_gen, latest_gen);
            assert!(!snap.has_pending_persistence());
        });

        let cas_dir = vault_snapshot_dir(snap_root.path(), vault.path());
        let persisted: PersistedTurnManifest = serde_json::from_slice(
            &std_fs::read(cas_dir.join(TURNS_SUBDIR).join("turn-gen.json")).unwrap(),
        )
        .unwrap();
        let disk_fps: HashSet<String> = persisted.accepted_block_fingerprints.into_iter().collect();
        assert_eq!(disk_fps, expected_fps);
        assert_eq!(persisted.files["doc.md"].post_turn_sha256, wr_c.sha256);

        let restarted = SnapshotStore::with_storage_root(snap_root.path().to_path_buf());
        let hydrated = restarted
            .hydrate_turn_from_disk(vault.path(), "turn-gen")
            .unwrap()
            .unwrap();
        assert_eq!(hydrated.accepted_block_fingerprints, expected_fps);
        assert_eq!(
            hydrated.post_turn_manifest.as_ref().unwrap()["doc.md"].post_turn_sha256,
            wr_c.sha256
        );
        assert!(compute_turn_diffs_internal(&restarted, "turn-gen", Some(vault.path()))
            .unwrap()
            .is_empty());
        revert_ai_turn_internal(&restarted, &suppression, "turn-gen", Some(vault.path())).unwrap();
        assert_eq!(std_fs::read_to_string(&doc).unwrap(), original);

        // Part 2: Real concurrent accepts and rejects across threads on the same turn never drop
        // accepted fingerprints or revert post_turn_sha256 to an older generation.
        let vault2 = TempDir::new().unwrap();
        let snap_root2 = TempDir::new().unwrap();
        let store2 = SnapshotStore::with_storage_root(snap_root2.path().to_path_buf());
        let suppression2 = SuppressionRegistry::default();

        for i in 0..6 {
            std_fs::write(
                vault2.path().join(format!("f{i}.md")),
                format!("# File {i}\n\nOriginal.\n"),
            )
            .unwrap();
        }
        capture_pre_turn_internal(&store2, vault2.path(), "turn-concurrent", None).unwrap();
        for i in 0..6 {
            std_fs::write(
                vault2.path().join(format!("f{i}.md")),
                format!("# File {i}\n\nAI Edited.\n"),
            )
            .unwrap();
        }
        let initial_diffs =
            compute_turn_diffs_internal(&store2, "turn-concurrent", Some(vault2.path())).unwrap();
        assert_eq!(initial_diffs.len(), 6);

        let barrier = Arc::new(std::sync::Barrier::new(6));
        let mut handles = Vec::new();
        for i in 0..6 {
            let s = store2.clone();
            let sup = suppression2.clone();
            let v = vault2.path().to_path_buf();
            let b = Arc::clone(&barrier);
            let rel = format!("f{i}.md");
            handles.push(std::thread::spawn(move || {
                b.wait();
                if i < 4 {
                    accept_block_diff_internal(&s, &v, "turn-concurrent", &rel, "diff-1").unwrap();
                } else {
                    reject_block_diff_internal(&s, &sup, &v, "turn-concurrent", &rel, "diff-1", None)
                        .unwrap();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }

        let expected_concurrent_fps = {
            let key = TurnSnapshotKey::new(vault2.path(), "turn-concurrent");
            let table = store2.turns.lock().unwrap();
            let snap = table.entries.get(&key).unwrap();
            assert!(!snap.has_pending_persistence());
            assert_eq!(snap.accepted_block_fingerprints.len(), 4);
            snap.accepted_block_fingerprints.clone()
        };

        let restarted2 = SnapshotStore::with_storage_root(snap_root2.path().to_path_buf());
        let hydrated2 = restarted2
            .hydrate_turn_from_disk(vault2.path(), "turn-concurrent")
            .unwrap()
            .unwrap();
        assert_eq!(hydrated2.accepted_block_fingerprints, expected_concurrent_fps);
        let manifest2 = hydrated2.post_turn_manifest.as_ref().unwrap();
        for i in 0..4 {
            let rel = format!("f{i}.md");
            let expected_sha = sha256_hex(format!("# File {i}\n\nAI Edited.\n").as_bytes());
            assert_eq!(manifest2[&rel].post_turn_sha256, expected_sha);
        }
        for i in 4..6 {
            let rel = format!("f{i}.md");
            let expected_sha = sha256_hex(format!("# File {i}\n\nOriginal.\n").as_bytes());
            assert_eq!(manifest2[&rel].post_turn_sha256, expected_sha);
            assert_eq!(
                std_fs::read_to_string(vault2.path().join(&rel)).unwrap(),
                format!("# File {i}\n\nOriginal.\n")
            );
        }
        assert!(compute_turn_diffs_internal(&restarted2, "turn-concurrent", Some(vault2.path()))
            .unwrap()
            .is_empty());
        revert_ai_turn_internal(&restarted2, &suppression2, "turn-concurrent", Some(vault2.path()))
            .unwrap();
        for i in 0..6 {
            let rel = format!("f{i}.md");
            assert_eq!(
                std_fs::read_to_string(vault2.path().join(&rel)).unwrap(),
                format!("# File {i}\n\nOriginal.\n")
            );
        }
    }
}
