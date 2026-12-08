//! Vault-scoped local chat session persistence and storage usage management.
//!
//! Stores each Vault's conversation history under
//! `<app_support_dir>/sessions/<sha256_prefix_16>/index.json` and per-session
//! files `sessions/<sanitized_session_id>.json` using atomic writes, enforcing
//! 30-day retention and a 50-session cap per Vault. Legacy monolithic
//! `store.json` files are transparently read and migrated on load or save.

use crate::fs::{sha256_hex, system_time_to_ms};
use crate::logging::app_support_dir;
use crate::CommandError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs as std_fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use tauri::AppHandle;
use tempfile::NamedTempFile;

pub const CHAT_STORE_VERSION: u32 = 1;
pub const MAX_CHAT_SESSIONS_PER_VAULT: usize = 50;
pub const MAX_CHAT_SESSION_AGE_MS: u64 = 30 * 24 * 3600 * 1000;
const INDEX_FILENAME: &str = "index.json";
const LEGACY_STORE_FILENAME: &str = "store.json";
const SESSIONS_SUBDIR: &str = "sessions";

static STORE_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn store_io_lock() -> &'static Mutex<()> {
    STORE_IO_LOCK.get_or_init(|| Mutex::new(()))
}

fn default_store_version() -> u32 {
    CHAT_STORE_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedChatSession {
    pub id: String,
    pub title: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub provider_id: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub external_session_ids: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub associated_docs: Vec<String>,
    #[serde(default)]
    pub messages: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultChatStoreData {
    #[serde(default = "default_store_version")]
    pub version: u32,
    #[serde(default)]
    pub vault_path: String,
    #[serde(default)]
    pub active_session_id: Option<String>,
    #[serde(default)]
    pub sessions: Vec<PersistedChatSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct VaultChatIndex {
    #[serde(default = "default_store_version")]
    version: u32,
    #[serde(default)]
    vault_path: String,
    #[serde(default)]
    active_session_id: Option<String>,
    #[serde(default)]
    session_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    session_updated_at: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    session_created_at: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsageInfo {
    pub dir_path: String,
    pub total_bytes: u64,
    pub cleanable_bytes: u64,
    pub file_count: u64,
    pub cleanable_count: u64,
}

fn sessions_root_dir() -> PathBuf {
    app_support_dir().join("sessions")
}

fn current_time_ms() -> u64 {
    system_time_to_ms(SystemTime::now()).unwrap_or(0)
}

pub(crate) fn normalize_vault_path(vault_path: &str) -> Result<String, CommandError> {
    let trimmed = vault_path.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "INVALID_VAULT_PATH",
            "Vault path cannot be empty",
        ));
    }

    if let Ok(canon) = std_fs::canonicalize(trimmed) {
        return Ok(canon.to_string_lossy().into_owned());
    }

    let mut normalized = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }

    let out = normalized.to_string_lossy().into_owned();
    if out.is_empty() {
        Ok(trimmed.to_string())
    } else {
        Ok(out)
    }
}

fn vault_session_dir(
    sessions_root: &Path,
    vault_path: &str,
) -> Result<(String, PathBuf), CommandError> {
    let normalized = normalize_vault_path(vault_path)?;
    let hash = sha256_hex(normalized.as_bytes());
    let prefix = &hash[..16];
    Ok((normalized, sessions_root.join(prefix)))
}

fn empty_store_data(normalized_vault_path: String) -> VaultChatStoreData {
    VaultChatStoreData {
        version: CHAT_STORE_VERSION,
        vault_path: normalized_vault_path,
        active_session_id: None,
        sessions: Vec::new(),
    }
}

fn prune_chat_store(
    mut data: VaultChatStoreData,
    normalized_vault_path: String,
    now_ms: u64,
) -> (VaultChatStoreData, bool) {
    let orig_len = data.sessions.len();
    let orig_active = data.active_session_id.clone();
    let cutoff_ms = now_ms.saturating_sub(MAX_CHAT_SESSION_AGE_MS);

    data.sessions.retain(|s| s.updated_at >= cutoff_ms);
    data.sessions.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut seen_ids = HashSet::new();
    data.sessions
        .retain(|s| !s.id.trim().is_empty() && seen_ids.insert(s.id.clone()));
    data.sessions.truncate(MAX_CHAT_SESSIONS_PER_VAULT);

    if let Some(active_id) = data.active_session_id.as_ref() {
        if !data.sessions.iter().any(|s| &s.id == active_id) {
            data.active_session_id = data.sessions.first().map(|s| s.id.clone());
        }
    }

    if data.version == 0 {
        data.version = CHAT_STORE_VERSION;
    }
    data.vault_path = normalized_vault_path;

    let changed = data.sessions.len() != orig_len || data.active_session_id != orig_active;
    (data, changed)
}

fn ensure_non_symlink_dir_if_exists(dir: &Path) -> Result<(), CommandError> {
    match std_fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "UNSAFE_PATH",
                    format!("Refusing to use symlinked directory: {}", dir.display()),
                ));
            }
            if !meta.is_dir() {
                return Err(CommandError::new(
                    "NOT_A_DIRECTORY",
                    format!("Expected directory but found non-directory: {}", dir.display()),
                ));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CommandError::io("Failed to inspect directory", e)),
    }
}

pub(crate) fn compute_dir_usage(dir: &Path) -> (u64, u64) {
    let Ok(root_meta) = std_fs::symlink_metadata(dir) else {
        return (0, 0);
    };
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return (0, 0);
    }

    let mut total_bytes: u64 = 0;
    let mut file_count: u64 = 0;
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
                file_count += 1;
            }
        }
    }

    (total_bytes, file_count)
}

pub(crate) fn clear_dir_contents(dir: &Path) -> Result<(), CommandError> {
    ensure_non_symlink_dir_if_exists(dir)?;
    let entries = match std_fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(CommandError::io("Failed to read directory for cleanup", e)),
    };

    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(CommandError::io("Failed to read directory entry", e)),
        };
        let path = entry.path();
        let meta = match std_fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(CommandError::io("Failed to inspect directory entry", e)),
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            match std_fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(CommandError::io("Failed to remove file during cleanup", e));
                }
            }
        } else {
            match std_fs::remove_dir_all(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(CommandError::io(
                        "Failed to remove directory during cleanup",
                        e,
                    ));
                }
            }
        }
    }

    Ok(())
}

fn sanitize_session_filename(session_id: &str) -> Result<String, CommandError> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "INVALID_SESSION_ID",
            "Chat session ID cannot be empty",
        ));
    }

    let is_plain_safe = trimmed.len() <= 128
        && trimmed != "."
        && trimmed != ".."
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    let file_name = if is_plain_safe {
        format!("{trimmed}.json")
    } else {
        let mut prefix: String = trimmed
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .take(48)
            .collect();
        if prefix.is_empty() || prefix.bytes().all(|b| b == b'_') {
            prefix = "session".to_string();
        }
        let hash = sha256_hex(trimmed.as_bytes());
        format!("{prefix}-{}.json", &hash[..16])
    };

    let mut comps = Path::new(&file_name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(file_name),
        _ => Err(CommandError::new(
            "UNSAFE_PATH",
            "Sanitized chat session filename failed path validation",
        )),
    }
}

fn safe_session_file_path(sessions_dir: &Path, session_id: &str) -> Result<(String, PathBuf), CommandError> {
    let file_name = sanitize_session_filename(session_id)?;
    let path = sessions_dir.join(&file_name);
    if path.parent() != Some(sessions_dir) {
        return Err(CommandError::new(
            "UNSAFE_PATH",
            "Chat session file path escaped sessions directory",
        ));
    }
    Ok((file_name, path))
}

fn atomic_write_bytes(
    sessions_root: &Path,
    vault_dir: &Path,
    sessions_dir: Option<&Path>,
    target_path: &Path,
    payload: &[u8],
) -> Result<(), CommandError> {
    ensure_non_symlink_dir_if_exists(sessions_root)?;
    ensure_non_symlink_dir_if_exists(vault_dir)?;
    if let Some(dir) = sessions_dir {
        ensure_non_symlink_dir_if_exists(dir)?;
    }

    let parent = target_path.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Chat session file path has no parent directory")
    })?;
    ensure_non_symlink_dir_if_exists(parent)?;

    if let Ok(meta) = std_fs::symlink_metadata(target_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CommandError::new(
                "UNSAFE_PATH",
                format!("Refusing to overwrite unsafe path: {}", target_path.display()),
            ));
        }
    }

    std_fs::create_dir_all(parent)
        .map_err(|e| CommandError::io("Failed to create chat session directory", e))?;
    let canon_parent = std_fs::canonicalize(parent)
        .map_err(|e| CommandError::io("Failed to canonicalize chat session directory", e))?;
    let file_name = target_path.file_name().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Chat session file path has no file name")
    })?;
    let canon_target = canon_parent.join(file_name);

    let mut tmp = NamedTempFile::new_in(&canon_parent)
        .map_err(|e| CommandError::io("Failed to create temp file for chat session store", e))?;
    tmp.write_all(payload)
        .map_err(|e| CommandError::io("Failed to write temporary chat session file", e))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| CommandError::io("Failed to fsync temporary chat session file", e))?;
    tmp.persist(&canon_target)
        .map_err(|e| CommandError::io("Failed to atomically replace chat session file", e.error))?;

    Ok(())
}

fn write_index_file(
    sessions_root: &Path,
    vault_dir: &Path,
    index: &VaultChatIndex,
) -> Result<(), CommandError> {
    let payload = serde_json::to_vec(index).map_err(|e| {
        CommandError::new(
            "SERIALIZE_ERROR",
            format!("Failed to serialize chat session index: {e}"),
        )
    })?;
    let index_path = vault_dir.join(INDEX_FILENAME);
    atomic_write_bytes(sessions_root, vault_dir, None, &index_path, &payload)
}

fn write_session_file_if_changed(
    sessions_root: &Path,
    vault_dir: &Path,
    session: &PersistedChatSession,
) -> Result<String, CommandError> {
    let sessions_dir = vault_dir.join(SESSIONS_SUBDIR);
    let (file_name, session_path) = safe_session_file_path(&sessions_dir, &session.id)?;

    let payload = serde_json::to_vec(session).map_err(|e| {
        CommandError::new(
            "SERIALIZE_ERROR",
            format!("Failed to serialize chat session '{}': {e}", session.id),
        )
    })?;

    match std_fs::symlink_metadata(&session_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CommandError::new(
                    "UNSAFE_PATH",
                    format!(
                        "Refusing to overwrite unsafe session file: {}",
                        session_path.display()
                    ),
                ));
            }
            if meta.len() == payload.len() as u64 {
                if let Ok(existing) = std_fs::read(&session_path) {
                    if existing == payload {
                        return Ok(file_name);
                    }
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(CommandError::io("Failed to inspect chat session file", e)),
    }

    atomic_write_bytes(
        sessions_root,
        vault_dir,
        Some(&sessions_dir),
        &session_path,
        &payload,
    )?;
    Ok(file_name)
}

fn remove_regular_file_if_exists(path: &Path) {
    if let Ok(meta) = std_fs::symlink_metadata(path) {
        if !meta.file_type().is_symlink() && meta.is_file() {
            let _ = std_fs::remove_file(path);
        }
    }
}

fn remove_stale_session_files(sessions_dir: &Path, expected_filenames: &HashSet<String>) {
    let Ok(meta) = std_fs::symlink_metadata(sessions_dir) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    let Ok(entries) = std_fs::read_dir(sessions_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") || expected_filenames.contains(&name) {
            continue;
        }
        remove_regular_file_if_exists(&entry.path());
    }
}

fn build_index_from_store_data(data: &VaultChatStoreData) -> VaultChatIndex {
    let mut session_ids = Vec::with_capacity(data.sessions.len());
    let mut session_updated_at = BTreeMap::new();
    let mut session_created_at = BTreeMap::new();
    for session in &data.sessions {
        session_ids.push(session.id.clone());
        session_updated_at.insert(session.id.clone(), session.updated_at);
        session_created_at.insert(session.id.clone(), session.created_at);
    }
    VaultChatIndex {
        version: if data.version == 0 {
            CHAT_STORE_VERSION
        } else {
            data.version
        },
        vault_path: data.vault_path.clone(),
        active_session_id: data.active_session_id.clone(),
        session_ids,
        session_updated_at,
        session_created_at,
    }
}

fn quarantine_corrupt_session_file(sessions_dir: &Path, path: &Path, file_name: &str) -> Option<String> {
    for attempt in 0..64u32 {
        let suffix = if attempt == 0 {
            ".corrupt".to_string()
        } else {
            format!(".corrupt-{attempt}")
        };
        let candidate = sessions_dir.join(format!("{file_name}{suffix}"));
        if std_fs::symlink_metadata(&candidate).is_ok() {
            continue;
        }
        match std_fs::rename(path, &candidate) {
            Ok(()) => {
                log::warn!(
                    "chat_sessions: quarantined corrupt session file {} -> {}",
                    path.display(),
                    candidate.display()
                );
                return None;
            }
            Err(err) => {
                log::warn!(
                    "chat_sessions: failed to quarantine corrupt session file {}, preserving in place: {err}",
                    path.display()
                );
                return Some(file_name.to_string());
            }
        }
    }
    Some(file_name.to_string())
}

fn recover_sessions_from_dir(
    sessions_dir: &Path,
) -> Result<(Vec<PersistedChatSession>, HashSet<String>), CommandError> {
    ensure_non_symlink_dir_if_exists(sessions_dir)?;
    let entries = match std_fs::read_dir(sessions_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok((Vec::new(), HashSet::new()));
        }
        Err(e) => {
            return Err(CommandError::io(
                "Failed to read chat sessions directory for recovery",
                e,
            ));
        }
    };

    let mut recovered = Vec::new();
    let mut preserved_filenames = HashSet::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") {
            continue;
        }
        let path = entry.path();
        let meta = match std_fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(err) => {
                log::warn!(
                    "chat_sessions: failed to stat {} during recovery, preserving file: {err}",
                    path.display()
                );
                preserved_filenames.insert(name);
                continue;
            }
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let raw = match std_fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) => {
                log::warn!(
                    "chat_sessions: failed to read {} during recovery, preserving file: {err}",
                    path.display()
                );
                preserved_filenames.insert(name);
                continue;
            }
        };
        match serde_json::from_slice::<PersistedChatSession>(&raw) {
            Ok(session) if !session.id.trim().is_empty() => recovered.push(session),
            Ok(_) => {
                log::warn!(
                    "chat_sessions: empty session ID in {} during recovery, quarantining",
                    path.display()
                );
                if let Some(keep) = quarantine_corrupt_session_file(sessions_dir, &path, &name) {
                    preserved_filenames.insert(keep);
                }
            }
            Err(err) => {
                log::warn!(
                    "chat_sessions: corrupt session file {} during recovery, quarantining: {err}",
                    path.display()
                );
                if let Some(keep) = quarantine_corrupt_session_file(sessions_dir, &path, &name) {
                    preserved_filenames.insert(keep);
                }
            }
        }
    }

    recovered.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok((recovered, preserved_filenames))
}

fn write_full_vault_layout(
    sessions_root: &Path,
    vault_dir: &Path,
    data: &VaultChatStoreData,
) -> Result<VaultChatIndex, CommandError> {
    write_full_vault_layout_preserving(sessions_root, vault_dir, data, None)
}

fn write_full_vault_layout_preserving(
    sessions_root: &Path,
    vault_dir: &Path,
    data: &VaultChatStoreData,
    preserved_filenames: Option<&HashSet<String>>,
) -> Result<VaultChatIndex, CommandError> {
    let extra_len = preserved_filenames.map_or(0, HashSet::len);
    let mut expected_filenames = HashSet::with_capacity(data.sessions.len() + extra_len);
    if let Some(preserved) = preserved_filenames {
        expected_filenames.extend(preserved.iter().cloned());
    }
    for session in &data.sessions {
        let file_name = write_session_file_if_changed(sessions_root, vault_dir, session)?;
        expected_filenames.insert(file_name);
    }

    let index = build_index_from_store_data(data);
    write_index_file(sessions_root, vault_dir, &index)?;

    remove_stale_session_files(&vault_dir.join(SESSIONS_SUBDIR), &expected_filenames);
    remove_regular_file_if_exists(&vault_dir.join(LEGACY_STORE_FILENAME));
    Ok(index)
}

enum ReadSessionOutcome {
    Loaded(PersistedChatSession),
    MissingOrQuarantined,
    PreservedInPlace(String),
}

fn read_session_file_outcome(
    sessions_dir: &Path,
    session_id: &str,
) -> Result<ReadSessionOutcome, CommandError> {
    let (file_name, session_path) = safe_session_file_path(sessions_dir, session_id)?;
    let meta = match std_fs::symlink_metadata(&session_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ReadSessionOutcome::MissingOrQuarantined);
        }
        Err(e) => return Err(CommandError::io("Failed to inspect chat session file", e)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CommandError::new(
            "UNSAFE_PATH",
            format!("Unsafe chat session file path: {}", session_path.display()),
        ));
    }

    let raw = std_fs::read(&session_path)
        .map_err(|e| CommandError::io("Failed to read chat session file", e))?;
    match serde_json::from_slice::<PersistedChatSession>(&raw) {
        Ok(session) => Ok(ReadSessionOutcome::Loaded(session)),
        Err(err) => {
            log::warn!(
                "chat_sessions: failed to parse {}, quarantining session: {err}",
                session_path.display()
            );
            match quarantine_corrupt_session_file(sessions_dir, &session_path, &file_name) {
                Some(keep) => Ok(ReadSessionOutcome::PreservedInPlace(keep)),
                None => Ok(ReadSessionOutcome::MissingOrQuarantined),
            }
        }
    }
}

fn read_session_file(
    sessions_dir: &Path,
    session_id: &str,
) -> Result<Option<PersistedChatSession>, CommandError> {
    match read_session_file_outcome(sessions_dir, session_id)? {
        ReadSessionOutcome::Loaded(session) => Ok(Some(session)),
        ReadSessionOutcome::MissingOrQuarantined | ReadSessionOutcome::PreservedInPlace(_) => {
            Ok(None)
        }
    }
}

fn read_legacy_store_file(
    legacy_path: &Path,
) -> Result<Option<VaultChatStoreData>, CommandError> {
    let meta = match std_fs::symlink_metadata(legacy_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CommandError::io("Failed to inspect chat session store", e)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CommandError::new(
            "UNSAFE_PATH",
            format!("Unsafe chat session store path: {}", legacy_path.display()),
        ));
    }

    let raw = std_fs::read(legacy_path)
        .map_err(|e| CommandError::io("Failed to read chat session store", e))?;
    match serde_json::from_slice::<VaultChatStoreData>(&raw) {
        Ok(data) => Ok(Some(data)),
        Err(err) => {
            log::warn!(
                "chat_sessions: failed to parse {}, returning empty store: {err}",
                legacy_path.display()
            );
            Ok(None)
        }
    }
}

fn load_vault_chat_sessions_in_dir(
    sessions_root: &Path,
    vault_path: &str,
    now_ms: u64,
) -> Result<VaultChatStoreData, CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (normalized, vault_dir) = vault_session_dir(sessions_root, vault_path)?;
    ensure_non_symlink_dir_if_exists(sessions_root)?;
    ensure_non_symlink_dir_if_exists(&vault_dir)?;

    let index_path = vault_dir.join(INDEX_FILENAME);
    match std_fs::symlink_metadata(&index_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CommandError::new(
                    "UNSAFE_PATH",
                    format!("Unsafe chat session index path: {}", index_path.display()),
                ));
            }
            let raw = std_fs::read(&index_path)
                .map_err(|e| CommandError::io("Failed to read chat session index", e))?;
            let sessions_dir = vault_dir.join(SESSIONS_SUBDIR);
            let index: VaultChatIndex = match serde_json::from_slice(&raw) {
                Ok(idx) => idx,
                Err(err) => {
                    log::warn!(
                        "chat_sessions: failed to parse {}, attempting recovery from sessions/: {err}",
                        index_path.display()
                    );
                    let (recovered, preserved) = recover_sessions_from_dir(&sessions_dir)?;
                    if recovered.is_empty() {
                        return Ok(empty_store_data(normalized));
                    }
                    let assembled = VaultChatStoreData {
                        version: CHAT_STORE_VERSION,
                        vault_path: normalized.clone(),
                        active_session_id: recovered.first().map(|s| s.id.clone()),
                        sessions: recovered,
                    };
                    let (pruned, _) = prune_chat_store(assembled, normalized, now_ms);
                    if let Err(write_err) = write_full_vault_layout_preserving(
                        sessions_root,
                        &vault_dir,
                        &pruned,
                        Some(&preserved),
                    ) {
                        log::warn!(
                            "chat_sessions: failed to persist recovered store on load: {write_err}"
                        );
                    }
                    return Ok(pruned);
                }
            };

            ensure_non_symlink_dir_if_exists(&sessions_dir)?;

            let mut sessions = Vec::with_capacity(index.session_ids.len());
            let mut missing_or_stale = false;
            let mut preserved_in_place = HashSet::new();
            for id in &index.session_ids {
                if id.trim().is_empty() {
                    missing_or_stale = true;
                    continue;
                }
                match read_session_file_outcome(&sessions_dir, id)? {
                    ReadSessionOutcome::Loaded(session) => sessions.push(session),
                    ReadSessionOutcome::MissingOrQuarantined => missing_or_stale = true,
                    ReadSessionOutcome::PreservedInPlace(keep) => {
                        missing_or_stale = true;
                        preserved_in_place.insert(keep);
                    }
                }
            }

            let assembled = VaultChatStoreData {
                version: if index.version == 0 {
                    CHAT_STORE_VERSION
                } else {
                    index.version
                },
                vault_path: index.vault_path,
                active_session_id: index.active_session_id,
                sessions,
            };
            let (pruned, changed) = prune_chat_store(assembled, normalized, now_ms);
            if changed || missing_or_stale {
                if let Err(err) = write_full_vault_layout_preserving(
                    sessions_root,
                    &vault_dir,
                    &pruned,
                    Some(&preserved_in_place),
                ) {
                    log::warn!("chat_sessions: failed to persist pruned store on load: {err}");
                }
            }
            Ok(pruned)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let legacy_path = vault_dir.join(LEGACY_STORE_FILENAME);
            if let Some(parsed) = read_legacy_store_file(&legacy_path)? {
                let (pruned, _) = prune_chat_store(parsed, normalized, now_ms);
                if let Err(err) = write_full_vault_layout(sessions_root, &vault_dir, &pruned) {
                    log::warn!("chat_sessions: failed to migrate legacy store.json on load: {err}");
                }
                return Ok(pruned);
            }
            let sessions_dir = vault_dir.join(SESSIONS_SUBDIR);
            let (recovered, preserved) = recover_sessions_from_dir(&sessions_dir)?;
            if recovered.is_empty() {
                return Ok(empty_store_data(normalized));
            }
            let assembled = VaultChatStoreData {
                version: CHAT_STORE_VERSION,
                vault_path: normalized.clone(),
                active_session_id: recovered.first().map(|s| s.id.clone()),
                sessions: recovered,
            };
            let (pruned, _) = prune_chat_store(assembled, normalized, now_ms);
            if let Err(err) = write_full_vault_layout_preserving(
                sessions_root,
                &vault_dir,
                &pruned,
                Some(&preserved),
            ) {
                log::warn!("chat_sessions: failed to persist recovered store on load: {err}");
            }
            Ok(pruned)
        }
        Err(e) => Err(CommandError::io("Failed to inspect chat session index", e)),
    }
}

fn save_vault_chat_sessions_in_dir(
    sessions_root: &Path,
    vault_path: &str,
    data: VaultChatStoreData,
    now_ms: u64,
) -> Result<VaultChatStoreData, CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (normalized, vault_dir) = vault_session_dir(sessions_root, vault_path)?;
    let (pruned, _) = prune_chat_store(data, normalized, now_ms);
    write_full_vault_layout(sessions_root, &vault_dir, &pruned)?;
    Ok(pruned)
}

fn save_vault_chat_session_in_dir(
    sessions_root: &Path,
    vault_path: &str,
    session: PersistedChatSession,
    active_session_id: Option<String>,
    now_ms: u64,
) -> Result<(), CommandError> {
    if session.id.trim().is_empty() {
        return Err(CommandError::new(
            "INVALID_SESSION_ID",
            "Chat session ID cannot be empty",
        ));
    }

    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (normalized, vault_dir) = vault_session_dir(sessions_root, vault_path)?;
    ensure_non_symlink_dir_if_exists(sessions_root)?;
    ensure_non_symlink_dir_if_exists(&vault_dir)?;

    let sessions_dir = vault_dir.join(SESSIONS_SUBDIR);
    ensure_non_symlink_dir_if_exists(&sessions_dir)?;

    let index_path = vault_dir.join(INDEX_FILENAME);
    let mut index = match std_fs::symlink_metadata(&index_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CommandError::new(
                    "UNSAFE_PATH",
                    format!("Unsafe chat session index path: {}", index_path.display()),
                ));
            }
            let raw = std_fs::read(&index_path)
                .map_err(|e| CommandError::io("Failed to read chat session index", e))?;
            match serde_json::from_slice::<VaultChatIndex>(&raw) {
                Ok(idx) => idx,
                Err(err) => {
                    log::warn!(
                        "chat_sessions: failed to parse {}, rebuilding index from sessions/: {err}",
                        index_path.display()
                    );
                    let (recovered, _) = recover_sessions_from_dir(&sessions_dir)?;
                    let assembled = VaultChatStoreData {
                        version: CHAT_STORE_VERSION,
                        vault_path: normalized.clone(),
                        active_session_id: recovered.first().map(|s| s.id.clone()),
                        sessions: recovered,
                    };
                    build_index_from_store_data(&assembled)
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let legacy_path = vault_dir.join(LEGACY_STORE_FILENAME);
            if let Some(legacy_data) = read_legacy_store_file(&legacy_path)? {
                let (pruned, _) = prune_chat_store(legacy_data, normalized.clone(), now_ms);
                write_full_vault_layout(sessions_root, &vault_dir, &pruned)?
            } else {
                let (recovered, _) = recover_sessions_from_dir(&sessions_dir)?;
                let assembled = VaultChatStoreData {
                    version: CHAT_STORE_VERSION,
                    vault_path: normalized.clone(),
                    active_session_id: recovered.first().map(|s| s.id.clone()),
                    sessions: recovered,
                };
                build_index_from_store_data(&assembled)
            }
        }
        Err(e) => return Err(CommandError::io("Failed to inspect chat session index", e)),
    };

    let cutoff_ms = now_ms.saturating_sub(MAX_CHAT_SESSION_AGE_MS);

    let mut seen = HashSet::new();
    let mut entries: Vec<(String, u64, u64)> = Vec::with_capacity(index.session_ids.len() + 1);

    seen.insert(session.id.clone());
    entries.push((session.id.clone(), session.updated_at, session.created_at));

    for existing_id in index.session_ids.drain(..) {
        if existing_id.trim().is_empty() || !seen.insert(existing_id.clone()) {
            continue;
        }
        let (updated_at, created_at) = match (
            index.session_updated_at.get(&existing_id).copied(),
            index.session_created_at.get(&existing_id).copied(),
        ) {
            (Some(u), Some(c)) => (u, c),
            _ => match read_session_file(&sessions_dir, &existing_id)? {
                Some(existing_session) => (existing_session.updated_at, existing_session.created_at),
                None => continue,
            },
        };
        entries.push((existing_id, updated_at, created_at));
    }

    let mut kept: Vec<(String, u64, u64)> = Vec::with_capacity(entries.len());
    let mut pruned_ids: Vec<String> = Vec::new();
    for (id, updated_at, created_at) in entries {
        if updated_at >= cutoff_ms {
            kept.push((id, updated_at, created_at));
        } else {
            pruned_ids.push(id);
        }
    }

    kept.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.cmp(&b.0))
    });
    if kept.len() > MAX_CHAT_SESSIONS_PER_VAULT {
        for (id, _, _) in kept.drain(MAX_CHAT_SESSIONS_PER_VAULT..) {
            pruned_ids.push(id);
        }
    }

    let keep_incoming = kept.iter().any(|(id, _, _)| id == &session.id);
    if keep_incoming {
        write_session_file_if_changed(sessions_root, &vault_dir, &session)?;
    }

    let mut kept_ids = Vec::with_capacity(kept.len());
    let mut kept_updated_at = BTreeMap::new();
    let mut kept_created_at = BTreeMap::new();
    for (id, updated_at, created_at) in kept {
        kept_updated_at.insert(id.clone(), updated_at);
        kept_created_at.insert(id.clone(), created_at);
        kept_ids.push(id);
    }

    let mut resolved_active = active_session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(active_id) = resolved_active.as_ref() {
        if !kept_ids.iter().any(|id| id == active_id) {
            resolved_active = kept_ids.first().cloned();
        }
    }

    let updated_index = VaultChatIndex {
        version: CHAT_STORE_VERSION,
        vault_path: normalized,
        active_session_id: resolved_active,
        session_ids: kept_ids,
        session_updated_at: kept_updated_at,
        session_created_at: kept_created_at,
    };
    write_index_file(sessions_root, &vault_dir, &updated_index)?;

    for pruned_id in pruned_ids {
        if let Ok((_, path)) = safe_session_file_path(&sessions_dir, &pruned_id) {
            remove_regular_file_if_exists(&path);
        }
    }

    Ok(())
}

fn get_chat_history_storage_usage_in_dir(
    sessions_root: &Path,
    vault_path: Option<&str>,
) -> Result<StorageUsageInfo, CommandError> {
    let target_dir = match vault_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(vp) => vault_session_dir(sessions_root, vp)?.1,
        None => sessions_root.to_path_buf(),
    };
    let (total_bytes, file_count) = compute_dir_usage(&target_dir);
    Ok(StorageUsageInfo {
        dir_path: target_dir.to_string_lossy().into_owned(),
        total_bytes,
        cleanable_bytes: total_bytes,
        file_count,
        cleanable_count: file_count,
    })
}

fn clear_chat_history_storage_in_dir(
    sessions_root: &Path,
    vault_path: Option<&str>,
) -> Result<StorageUsageInfo, CommandError> {
    let _guard = store_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let target_dir = match vault_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(vp) => {
            let (_, vault_dir) = vault_session_dir(sessions_root, vp)?;
            ensure_non_symlink_dir_if_exists(&vault_dir)?;
            if vault_dir.exists() {
                std_fs::remove_dir_all(&vault_dir).map_err(|e| {
                    CommandError::io("Failed to remove vault chat session directory", e)
                })?;
            }
            vault_dir
        }
        None => {
            clear_dir_contents(sessions_root)?;
            sessions_root.to_path_buf()
        }
    };

    let (total_bytes, file_count) = compute_dir_usage(&target_dir);
    Ok(StorageUsageInfo {
        dir_path: target_dir.to_string_lossy().into_owned(),
        total_bytes,
        cleanable_bytes: total_bytes,
        file_count,
        cleanable_count: file_count,
    })
}

async fn run_blocking<F, T>(f: F) -> Result<T, CommandError>
where
    F: FnOnce() -> Result<T, CommandError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| {
            CommandError::new(
                "TASK_ERROR",
                format!("Blocking chat session task failed: {e}"),
            )
        })?
}

#[tauri::command]
pub async fn load_vault_chat_sessions(
    vault_path: String,
) -> Result<VaultChatStoreData, CommandError> {
    run_blocking(move || {
        load_vault_chat_sessions_in_dir(&sessions_root_dir(), &vault_path, current_time_ms())
    })
    .await
}

#[tauri::command]
pub async fn save_vault_chat_sessions(
    vault_path: String,
    data: VaultChatStoreData,
) -> Result<(), CommandError> {
    run_blocking(move || {
        save_vault_chat_sessions_in_dir(
            &sessions_root_dir(),
            &vault_path,
            data,
            current_time_ms(),
        )?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn save_vault_chat_session(
    app: AppHandle,
    vault_path: String,
    session: PersistedChatSession,
    active_session_id: Option<String>,
) -> Result<(), CommandError> {
    let _ = &app;
    run_blocking(move || {
        save_vault_chat_session_in_dir(
            &sessions_root_dir(),
            &vault_path,
            session,
            active_session_id,
            current_time_ms(),
        )
    })
    .await
}

#[tauri::command]
pub async fn get_chat_history_storage_usage(
    vault_path: Option<String>,
) -> Result<StorageUsageInfo, CommandError> {
    run_blocking(move || {
        get_chat_history_storage_usage_in_dir(&sessions_root_dir(), vault_path.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn clear_chat_history_storage(
    vault_path: Option<String>,
) -> Result<StorageUsageInfo, CommandError> {
    run_blocking(move || {
        clear_chat_history_storage_in_dir(&sessions_root_dir(), vault_path.as_deref())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    fn make_session(id: &str, updated_at: u64) -> PersistedChatSession {
        let mut external_session_ids = BTreeMap::new();
        external_session_ids.insert("claude".to_string(), format!("ext-{id}"));
        PersistedChatSession {
            id: id.to_string(),
            title: format!("Title {id}"),
            created_at: updated_at.saturating_sub(1_000),
            updated_at,
            provider_id: "claude".to_string(),
            model: Some("sonnet".to_string()),
            external_session_ids,
            permission_mode: None,
            associated_docs: vec!["notes/a.md".to_string()],
            messages: vec![json!({
                "id": format!("msg-{id}"),
                "role": "user",
                "content": "hello"
            })],
        }
    }

    #[test]
    fn round_trip_save_and_load_uses_sha256_prefix_and_camel_case() {
        let sessions_tmp = TempDir::new().unwrap();
        let vault_tmp = TempDir::new().unwrap();
        let vault_str = vault_tmp.path().to_string_lossy().into_owned();
        let now_ms = 1_800_000_000_000u64;

        let empty = load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms)
            .unwrap();
        assert!(empty.sessions.is_empty());
        assert_eq!(empty.active_session_id, None);
        assert_eq!(empty.version, CHAT_STORE_VERSION);

        let session = make_session("s1", now_ms - 5_000);
        let input = VaultChatStoreData {
            version: 1,
            vault_path: vault_str.clone(),
            active_session_id: Some("s1".to_string()),
            sessions: vec![session.clone()],
        };

        let saved = save_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, input, now_ms)
            .unwrap();
        assert_eq!(saved.sessions.len(), 1);
        assert_eq!(saved.active_session_id.as_deref(), Some("s1"));

        // Verify index.json and per-session file live under <sessions_root>/<sha256_first_16>/
        let normalized = normalize_vault_path(&vault_str).unwrap();
        let expected_prefix = &sha256_hex(normalized.as_bytes())[..16];
        let vault_dir = sessions_tmp.path().join(expected_prefix);
        let index_path = vault_dir.join(INDEX_FILENAME);
        let session_path = vault_dir.join(SESSIONS_SUBDIR).join("s1.json");
        assert!(index_path.is_file());
        assert!(session_path.is_file());

        // Verify camelCase keys on disk
        let raw_index: serde_json::Value =
            serde_json::from_slice(&std_fs::read(&index_path).unwrap()).unwrap();
        assert!(raw_index.get("vaultPath").is_some());
        assert!(raw_index.get("activeSessionId").is_some());
        assert_eq!(raw_index["sessionIds"], json!(["s1"]));

        let raw_session: serde_json::Value =
            serde_json::from_slice(&std_fs::read(&session_path).unwrap()).unwrap();
        assert!(raw_session.get("createdAt").is_some());
        assert!(raw_session.get("updatedAt").is_some());
        assert!(raw_session.get("providerId").is_some());
        assert!(raw_session.get("externalSessionIds").is_some());
        assert!(raw_session.get("associatedDocs").is_some());

        // Trailing slash resolves to the same vault folder
        let with_slash = format!("{vault_str}/");
        let loaded = load_vault_chat_sessions_in_dir(sessions_tmp.path(), &with_slash, now_ms)
            .unwrap();
        assert_eq!(loaded, saved);
    }

    #[test]
    fn prunes_over_50_sessions_and_30_days_on_save_and_load() {
        let sessions_tmp = TempDir::new().unwrap();
        let vault_tmp = TempDir::new().unwrap();
        let vault_str = vault_tmp.path().to_string_lossy().into_owned();
        let now_ms = 2_000_000_000_000u64;

        // 55 recent sessions + 3 expired (> 30 days) sessions
        let mut sessions = Vec::new();
        for i in 0..55u64 {
            sessions.push(make_session(&format!("recent-{i:02}"), now_ms - (55 - i) * 1_000));
        }
        sessions.push(make_session(
            "expired-1",
            now_ms - MAX_CHAT_SESSION_AGE_MS - 1,
        ));
        sessions.push(make_session(
            "expired-2",
            now_ms - MAX_CHAT_SESSION_AGE_MS - 86_400_000,
        ));

        let saved = save_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &vault_str,
            VaultChatStoreData {
                version: 1,
                vault_path: vault_str.clone(),
                // Points to an item that gets pruned (both oldest recent and expired)
                active_session_id: Some("recent-00".to_string()),
                sessions,
            },
            now_ms,
        )
        .unwrap();

        assert_eq!(saved.sessions.len(), MAX_CHAT_SESSIONS_PER_VAULT);
        assert_eq!(saved.sessions[0].id, "recent-54");
        assert_eq!(saved.sessions[49].id, "recent-05");
        assert!(saved.sessions.iter().all(|s| !s.id.starts_with("expired-")));
        assert_eq!(saved.active_session_id.as_deref(), Some("recent-54"));

        // Advance time so all 50 sessions expire on load
        let future_ms = now_ms + MAX_CHAT_SESSION_AGE_MS + 10_000;
        let loaded_expired =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, future_ms).unwrap();
        assert!(loaded_expired.sessions.is_empty());
        assert_eq!(loaded_expired.active_session_id, None);
    }

    #[test]
    fn calculates_usage_and_clears_per_vault_and_globally() {
        let sessions_tmp = TempDir::new().unwrap();
        let vault_a = TempDir::new().unwrap();
        let vault_b = TempDir::new().unwrap();
        let path_a = vault_a.path().to_string_lossy().into_owned();
        let path_b = vault_b.path().to_string_lossy().into_owned();
        let now_ms = 1_900_000_000_000u64;

        save_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &path_a,
            VaultChatStoreData {
                version: 1,
                vault_path: path_a.clone(),
                active_session_id: Some("a1".to_string()),
                sessions: vec![make_session("a1", now_ms)],
            },
            now_ms,
        )
        .unwrap();

        save_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &path_b,
            VaultChatStoreData {
                version: 1,
                vault_path: path_b.clone(),
                active_session_id: Some("b1".to_string()),
                sessions: vec![make_session("b1", now_ms)],
            },
            now_ms,
        )
        .unwrap();

        let usage_a =
            get_chat_history_storage_usage_in_dir(sessions_tmp.path(), Some(&path_a)).unwrap();
        let usage_all =
            get_chat_history_storage_usage_in_dir(sessions_tmp.path(), None).unwrap();

        assert_eq!(usage_a.file_count, 2);
        assert_eq!(usage_a.cleanable_count, 2);
        assert!(usage_a.total_bytes > 0);
        assert_eq!(usage_a.cleanable_bytes, usage_a.total_bytes);

        assert_eq!(usage_all.file_count, 4);
        assert_eq!(usage_all.cleanable_count, 4);
        assert!(usage_all.total_bytes > usage_a.total_bytes);

        // Verify StorageUsageInfo serializes with exact camelCase keys
        let json_val = serde_json::to_value(&usage_a).unwrap();
        assert!(json_val.get("dirPath").is_some());
        assert!(json_val.get("totalBytes").is_some());
        assert!(json_val.get("fileCount").is_some());
        assert!(json_val.get("cleanableBytes").is_some());
        assert!(json_val.get("cleanableCount").is_some());

        // Clear only vault A
        let cleared_a =
            clear_chat_history_storage_in_dir(sessions_tmp.path(), Some(&path_a)).unwrap();
        assert_eq!(cleared_a.total_bytes, 0);
        assert_eq!(cleared_a.file_count, 0);
        assert_eq!(cleared_a.cleanable_bytes, 0);
        assert_eq!(cleared_a.cleanable_count, 0);

        let remaining_all =
            get_chat_history_storage_usage_in_dir(sessions_tmp.path(), None).unwrap();
        assert_eq!(remaining_all.file_count, 2);

        // Clear globally
        let cleared_all = clear_chat_history_storage_in_dir(sessions_tmp.path(), None).unwrap();
        assert_eq!(cleared_all.total_bytes, 0);
        assert_eq!(cleared_all.file_count, 0);
        assert!(
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &path_b, now_ms)
                .unwrap()
                .sessions
                .is_empty()
        );
    }

    #[test]
    fn per_session_save_only_touches_target_and_migrates_legacy_store() {
        let sessions_tmp = TempDir::new().unwrap();
        let vault_tmp = TempDir::new().unwrap();
        let vault_str = vault_tmp.path().to_string_lossy().into_owned();
        let now_ms = 2_100_000_000_000u64;

        // 1. Seed a legacy monolithic store.json (2 live + 1 expired) without index.json.
        let (normalized, vault_dir) = vault_session_dir(sessions_tmp.path(), &vault_str).unwrap();
        std_fs::create_dir_all(&vault_dir).unwrap();
        let legacy_path = vault_dir.join(LEGACY_STORE_FILENAME);
        let legacy_payload = VaultChatStoreData {
            version: CHAT_STORE_VERSION,
            vault_path: normalized.clone(),
            active_session_id: Some("legacy-1".to_string()),
            sessions: vec![
                make_session("legacy-1", now_ms - 10_000),
                make_session("legacy-2", now_ms - 5_000),
                make_session("legacy-expired", now_ms - MAX_CHAT_SESSION_AGE_MS - 1_000),
            ],
        };
        std_fs::write(&legacy_path, serde_json::to_vec(&legacy_payload).unwrap()).unwrap();
        assert!(legacy_path.is_file());
        assert!(!vault_dir.join(INDEX_FILENAME).exists());

        // Transparently load & migrate legacy store.json -> index.json + sessions/<id>.json.
        let migrated =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms).unwrap();
        assert_eq!(migrated.sessions.len(), 2);
        assert_eq!(migrated.sessions[0].id, "legacy-2");
        assert_eq!(migrated.sessions[1].id, "legacy-1");
        assert_eq!(migrated.active_session_id.as_deref(), Some("legacy-1"));
        assert!(vault_dir.join(INDEX_FILENAME).is_file());
        assert!(vault_dir.join(SESSIONS_SUBDIR).join("legacy-1.json").is_file());
        assert!(vault_dir.join(SESSIONS_SUBDIR).join("legacy-2.json").is_file());
        assert!(!vault_dir
            .join(SESSIONS_SUBDIR)
            .join("legacy-expired.json")
            .exists());
        assert!(!legacy_path.exists());

        // 2. Single-session save updates only legacy-2.json + index.json, never touching legacy-1.json.
        let s1_path = vault_dir.join(SESSIONS_SUBDIR).join("legacy-1.json");
        let s2_path = vault_dir.join(SESSIONS_SUBDIR).join("legacy-2.json");
        #[cfg(unix)]
        let (s1_ino_before, s2_ino_before) = {
            use std::os::unix::fs::MetadataExt;
            (
                std_fs::metadata(&s1_path).unwrap().ino(),
                std_fs::metadata(&s2_path).unwrap().ino(),
            )
        };

        let mut updated_s2 = make_session("legacy-2", now_ms);
        updated_s2.title = "Updated Title".to_string();
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &vault_str,
            updated_s2.clone(),
            Some("legacy-2".to_string()),
            now_ms,
        )
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let s1_ino_after = std_fs::metadata(&s1_path).unwrap().ino();
            let s2_ino_after = std_fs::metadata(&s2_path).unwrap().ino();
            assert_eq!(s1_ino_before, s1_ino_after);
            assert_ne!(s2_ino_before, s2_ino_after);
        }

        // 3. Path-traversal session ID is safely sanitized inside sessions/ and round-trips.
        let tricky = make_session("../escape/evil", now_ms + 1_000);
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &vault_str,
            tricky.clone(),
            Some(tricky.id.clone()),
            now_ms + 1_000,
        )
        .unwrap();
        assert!(!vault_dir.join("escape").exists());
        let reloaded =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms + 1_000)
                .unwrap();
        assert_eq!(reloaded.sessions.len(), 3);
        assert_eq!(reloaded.sessions[0].id, "../escape/evil");
        assert_eq!(reloaded.sessions[1].title, "Updated Title");
        assert_eq!(reloaded.active_session_id.as_deref(), Some("../escape/evil"));

        // 4. Single-session save also enforces the 50-session cap and deletes pruned files.
        for i in 0..55u64 {
            let s = make_session(&format!("cap-{i:02}"), now_ms + 2_000 + i * 1_000);
            save_vault_chat_session_in_dir(
                sessions_tmp.path(),
                &vault_str,
                s,
                Some(format!("cap-{i:02}")),
                now_ms + 2_000 + i * 1_000,
            )
            .unwrap();
        }
        let capped = load_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &vault_str,
            now_ms + 60_000,
        )
        .unwrap();
        assert_eq!(capped.sessions.len(), MAX_CHAT_SESSIONS_PER_VAULT);
        assert!(!s1_path.exists());
        assert!(!s2_path.exists());
        assert!(!vault_dir.join(SESSIONS_SUBDIR).join("cap-00.json").exists());
        assert!(vault_dir.join(SESSIONS_SUBDIR).join("cap-54.json").is_file());
    }

    #[test]
    fn recovers_sessions_when_index_is_corrupted_or_missing_and_ties_break_deterministically() {
        let sessions_tmp = TempDir::new().unwrap();
        let vault_tmp = TempDir::new().unwrap();
        let vault_str = vault_tmp.path().to_string_lossy().into_owned();
        let now_ms = 2_200_000_000_000u64;

        let s1 = make_session("s1", now_ms - 2_000);
        let mut s2 = make_session("s2", now_ms - 1_000);
        s2.external_session_ids
            .insert("codex".to_string(), "thr-2".to_string());
        s2.external_session_ids
            .insert("opencode".to_string(), "oc-2".to_string());

        save_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &vault_str,
            VaultChatStoreData {
                version: CHAT_STORE_VERSION,
                vault_path: vault_str.clone(),
                active_session_id: Some("s2".to_string()),
                sessions: vec![s1.clone(), s2.clone()],
            },
            now_ms,
        )
        .unwrap();

        let (_, vault_dir) = vault_session_dir(sessions_tmp.path(), &vault_str).unwrap();
        let index_path = vault_dir.join(INDEX_FILENAME);

        // Corrupt index.json AND one corrupt session file: load must recover s1 and s2,
        // rebuild index.json, and quarantine (not delete) the corrupt session file.
        let corrupt_session_path = vault_dir.join(SESSIONS_SUBDIR).join("damaged.json");
        let corrupt_bytes = b"{broken session payload";
        std_fs::write(&corrupt_session_path, corrupt_bytes).unwrap();
        std_fs::write(&index_path, b"{corrupt json").unwrap();
        let recovered =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms).unwrap();
        assert_eq!(recovered.sessions.len(), 2);
        assert_eq!(recovered.sessions[0].id, "s2");
        assert_eq!(recovered.sessions[1].id, "s1");
        let quarantined_path = vault_dir.join(SESSIONS_SUBDIR).join("damaged.json.corrupt");
        assert!(quarantined_path.is_file());
        assert_eq!(std_fs::read(&quarantined_path).unwrap(), corrupt_bytes);
        let rebuilt_index: VaultChatIndex =
            serde_json::from_slice(&std_fs::read(&index_path).unwrap()).unwrap();
        assert_eq!(rebuilt_index.session_ids, vec!["s2".to_string(), "s1".to_string()]);

        // Delete index.json (with no legacy store.json): single-session save must recover s1 & s2
        // instead of wiping them on save.
        std_fs::remove_file(&index_path).unwrap();
        let s3 = make_session("s3", now_ms);
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &vault_str,
            s3,
            Some("s3".to_string()),
            now_ms,
        )
        .unwrap();

        let after_save =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms).unwrap();
        let ids: Vec<&str> = after_save.sessions.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["s3", "s2", "s1"]);

        // Deterministic BTreeMap serialization prevents unnecessary rewrites of unchanged session files.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let s2_path = vault_dir.join(SESSIONS_SUBDIR).join("s2.json");
            let ino_before = std_fs::metadata(&s2_path).unwrap().ino();
            write_session_file_if_changed(sessions_tmp.path(), &vault_dir, &s2).unwrap();
            let ino_after = std_fs::metadata(&s2_path).unwrap().ino();
            assert_eq!(ino_before, ino_after);
        }

        // created_at tie-breaking matches between full-store and single-session saves when updated_at matches.
        let mut tie_older = make_session("a-older", now_ms + 5_000);
        tie_older.created_at = now_ms + 1_000;
        let mut tie_newer = make_session("z-newer", now_ms + 5_000);
        tie_newer.created_at = now_ms + 2_000;
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &vault_str,
            tie_older,
            None,
            now_ms + 5_000,
        )
        .unwrap();
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &vault_str,
            tie_newer,
            None,
            now_ms + 5_000,
        )
        .unwrap();
        let tied =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms + 5_000)
                .unwrap();
        assert_eq!(tied.sessions[0].id, "z-newer");
        assert_eq!(tied.sessions[1].id, "a-older");
    }
}
