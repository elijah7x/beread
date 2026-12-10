//! Vault-scoped local chat session persistence and storage usage management.
//!
//! Stores each Vault's conversation history under
//! `<app_support_dir>/sessions/<sha256_prefix_16>/index.json` and per-session
//! files `sessions/<sanitized_session_id>-<sha256_prefix_16>.json` (while still
//! reading legacy unhashed `<sanitized_session_id>.json` files) using atomic writes, enforcing
//! 30-day retention and a 50-session cap per Vault. Legacy monolithic
//! `store.json` files are transparently read and migrated on load or save.

use crate::fs::{sha256_hex, system_time_to_ms};
use crate::logging::app_support_dir;
use crate::CommandError;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::fs as std_fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use tempfile::NamedTempFile;

pub const CHAT_STORE_VERSION: u32 = 1;
pub const MAX_CHAT_SESSIONS_PER_VAULT: usize = 50;
pub const MAX_CHAT_SESSION_AGE_MS: u64 = 30 * 24 * 3600 * 1000;
const INDEX_FILENAME: &str = "index.json";
const LEGACY_STORE_FILENAME: &str = "store.json";
const SESSIONS_SUBDIR: &str = "sessions";

static STORE_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_store_io() -> std::sync::MutexGuard<'static, ()> {
    STORE_IO_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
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

fn cmp_sessions_desc(a: &PersistedChatSession, b: &PersistedChatSession) -> Ordering {
    b.updated_at
        .cmp(&a.updated_at)
        .then_with(|| b.created_at.cmp(&a.created_at))
        .then_with(|| a.id.cmp(&b.id))
}

fn is_regular_non_symlink(meta: &std_fs::Metadata) -> bool {
    !meta.file_type().is_symlink() && meta.is_file()
}

fn inspect_regular_file(
    path: &Path,
    unsafe_msg: &str,
    io_msg: &str,
) -> Result<Option<std_fs::Metadata>, CommandError> {
    match std_fs::symlink_metadata(path) {
        Ok(meta) if is_regular_non_symlink(&meta) => Ok(Some(meta)),
        Ok(_) => Err(CommandError::new(
            "UNSAFE_PATH",
            format!("{unsafe_msg}: {}", path.display()),
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(CommandError::io(io_msg, e)),
    }
}

pub(crate) fn normalize_vault_path(vault_path: &str) -> Result<String, CommandError> {
    let trimmed = vault_path.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_VAULT_PATH", "Vault path cannot be empty"));
    }
    if let Ok(canon) = std_fs::canonicalize(trimmed) {
        return Ok(canon.to_string_lossy().into_owned());
    }
    let normalized: PathBuf = Path::new(trimmed)
        .components()
        .filter(|c| !matches!(c, Component::CurDir))
        .map(|c| c.as_os_str())
        .collect();
    let out = normalized.to_string_lossy().into_owned();
    Ok(if out.is_empty() { trimmed.to_string() } else { out })
}

fn vault_session_dir(
    sessions_root: &Path,
    vault_path: &str,
) -> Result<(String, PathBuf), CommandError> {
    let normalized = normalize_vault_path(vault_path)?;
    let hash = sha256_hex(normalized.as_bytes());
    Ok((normalized, sessions_root.join(&hash[..16])))
}

fn session_stub(id: String, created_at: u64, updated_at: u64) -> PersistedChatSession {
    PersistedChatSession {
        id,
        title: String::new(),
        created_at,
        updated_at,
        provider_id: String::new(),
        model: None,
        external_session_ids: BTreeMap::new(),
        permission_mode: None,
        associated_docs: Vec::new(),
        messages: Vec::new(),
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
    data.sessions.sort_by(cmp_sessions_desc);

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
        Ok(meta) if meta.file_type().is_symlink() => Err(CommandError::new(
            "UNSAFE_PATH",
            format!("Refusing to use symlinked directory: {}", dir.display()),
        )),
        Ok(meta) if !meta.is_dir() => Err(CommandError::new(
            "NOT_A_DIRECTORY",
            format!("Expected directory but found non-directory: {}", dir.display()),
        )),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CommandError::io("Failed to inspect directory", e)),
    }
}

fn ensure_vault_session_dirs(
    sessions_root: &Path,
    vault_dir: &Path,
) -> Result<PathBuf, CommandError> {
    ensure_non_symlink_dir_if_exists(sessions_root)?;
    ensure_non_symlink_dir_if_exists(vault_dir)?;
    let sessions_dir = vault_dir.join(SESSIONS_SUBDIR);
    ensure_non_symlink_dir_if_exists(&sessions_dir)?;
    Ok(sessions_dir)
}

pub(crate) fn compute_dir_usage(dir: &Path) -> (u64, u64) {
    let Ok(root_meta) = std_fs::symlink_metadata(dir) else {
        return (0, 0);
    };
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return (0, 0);
    }

    let (mut total_bytes, mut file_count) = (0u64, 0u64);
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = std_fs::read_dir(&current) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std_fs::symlink_metadata(&path) else { continue };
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

fn ignore_not_found(res: std::io::Result<()>, ctx: &str) -> Result<(), CommandError> {
    match res {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CommandError::io(ctx, e)),
    }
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
            ignore_not_found(std_fs::remove_file(&path), "Failed to remove file during cleanup")?;
        } else {
            ignore_not_found(
                std_fs::remove_dir_all(&path),
                "Failed to remove directory during cleanup",
            )?;
        }
    }
    Ok(())
}

fn build_sanitized_prefix(trimmed: &str) -> String {
    let prefix: String = trimmed
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(48)
        .collect();
    if prefix.is_empty() || prefix.bytes().all(|b| b == b'_') {
        "session".to_string()
    } else {
        prefix
    }
}

fn validate_session_filename(file_name: String) -> Result<String, CommandError> {
    let mut comps = Path::new(&file_name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(file_name),
        _ => Err(CommandError::new(
            "UNSAFE_PATH",
            "Sanitized chat session filename failed path validation",
        )),
    }
}

fn sanitize_session_filename(session_id: &str) -> Result<String, CommandError> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_SESSION_ID", "Chat session ID cannot be empty"));
    }
    let prefix = build_sanitized_prefix(trimmed);
    let hash = sha256_hex(session_id.as_bytes());
    validate_session_filename(format!("{prefix}-{}.json", &hash[..16]))
}

fn join_validated_session_path(
    sessions_dir: &Path,
    file_name: String,
) -> Result<(String, PathBuf), CommandError> {
    let path = sessions_dir.join(&file_name);
    if path.parent() != Some(sessions_dir) {
        return Err(CommandError::new(
            "UNSAFE_PATH",
            "Chat session file path escaped sessions directory",
        ));
    }
    Ok((file_name, path))
}

fn safe_session_file_path(
    sessions_dir: &Path,
    session_id: &str,
) -> Result<(String, PathBuf), CommandError> {
    let file_name = sanitize_session_filename(session_id)?;
    join_validated_session_path(sessions_dir, file_name)
}

fn legacy_session_file_path(
    sessions_dir: &Path,
    session_id: &str,
) -> Result<Option<(String, PathBuf)>, CommandError> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_SESSION_ID", "Chat session ID cannot be empty"));
    }
    let is_plain_safe = trimmed.len() <= 128
        && trimmed != "."
        && trimmed != ".."
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    let candidate = if is_plain_safe {
        Some(format!("{trimmed}.json"))
    } else if session_id != trimmed {
        let prefix = build_sanitized_prefix(trimmed);
        let hash = sha256_hex(trimmed.as_bytes());
        Some(format!("{prefix}-{}.json", &hash[..16]))
    } else {
        None
    };
    candidate
        .map(|name| join_validated_session_path(sessions_dir, validate_session_filename(name)?))
        .transpose()
}

fn remove_legacy_session_file_if_matching(sessions_dir: &Path, session_id: &str) {
    let Ok((canonical_name, _)) = safe_session_file_path(sessions_dir, session_id) else {
        return;
    };
    let Ok(Some((legacy_name, legacy_path))) = legacy_session_file_path(sessions_dir, session_id)
    else {
        return;
    };
    if legacy_name.eq_ignore_ascii_case(&canonical_name) {
        return;
    }
    let Ok(meta) = std_fs::symlink_metadata(&legacy_path) else { return };
    if !is_regular_non_symlink(&meta) {
        return;
    }
    let Ok(raw) = std_fs::read(&legacy_path) else { return };
    if let Ok(parsed) = serde_json::from_slice::<PersistedChatSession>(&raw) {
        if parsed.id == session_id {
            let _ = std_fs::remove_file(&legacy_path);
        }
    }
}

fn atomic_write_bytes(target_path: &Path, payload: &[u8]) -> Result<(), CommandError> {
    let parent = target_path.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Chat session file path has no parent directory")
    })?;
    let _ = inspect_regular_file(
        target_path,
        "Refusing to overwrite unsafe path",
        "Failed to inspect chat session path",
    )?;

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

fn write_index_file(vault_dir: &Path, index: &VaultChatIndex) -> Result<(), CommandError> {
    let payload = serde_json::to_vec(index).map_err(|e| {
        CommandError::new("SERIALIZE_ERROR", format!("Failed to serialize chat session index: {e}"))
    })?;
    atomic_write_bytes(&vault_dir.join(INDEX_FILENAME), &payload)
}

fn write_session_file_if_changed(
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

    if let Some(meta) = inspect_regular_file(
        &session_path,
        "Refusing to overwrite unsafe session file",
        "Failed to inspect chat session file",
    )? {
        if meta.len() == payload.len() as u64
            && std_fs::read(&session_path).ok().as_deref() == Some(payload.as_slice())
        {
            remove_legacy_session_file_if_matching(&sessions_dir, &session.id);
            return Ok(file_name);
        }
    }

    atomic_write_bytes(&session_path, &payload)?;
    remove_legacy_session_file_if_matching(&sessions_dir, &session.id);
    Ok(file_name)
}

fn remove_regular_file_if_exists(path: &Path) {
    if std_fs::symlink_metadata(path).is_ok_and(|meta| is_regular_non_symlink(&meta)) {
        let _ = std_fs::remove_file(path);
    }
}

fn remove_stale_session_files(sessions_dir: &Path, expected_filenames: &HashSet<String>) {
    let Ok(meta) = std_fs::symlink_metadata(sessions_dir) else { return };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    let Ok(entries) = std_fs::read_dir(sessions_dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || !name.ends_with(".json") || expected_filenames.contains(&name) {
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
        version: if data.version == 0 { CHAT_STORE_VERSION } else { data.version },
        vault_path: data.vault_path.clone(),
        active_session_id: data.active_session_id.clone(),
        session_ids,
        session_updated_at,
        session_created_at,
    }
}

fn quarantine_corrupt_file(
    parent_dir: &Path,
    path: &Path,
    file_name: &str,
    label: &str,
) -> Option<String> {
    for attempt in 0..64u32 {
        let suffix = if attempt == 0 {
            ".corrupt".to_string()
        } else {
            format!(".corrupt-{attempt}")
        };
        let candidate = parent_dir.join(format!("{file_name}{suffix}"));
        if std_fs::symlink_metadata(&candidate).is_ok() {
            continue;
        }
        return match std_fs::rename(path, &candidate) {
            Ok(()) => {
                log::warn!(
                    "chat_sessions: quarantined corrupt {label} {} -> {}",
                    path.display(),
                    candidate.display()
                );
                None
            }
            Err(err) => {
                log::warn!(
                    "chat_sessions: failed to quarantine corrupt {label} {}, preserving in place: {err}",
                    path.display()
                );
                Some(file_name.to_string())
            }
        };
    }
    Some(file_name.to_string())
}

fn quarantine_corrupt_session_file(
    sessions_dir: &Path,
    path: &Path,
    file_name: &str,
) -> Option<String> {
    quarantine_corrupt_file(sessions_dir, path, file_name, "session file")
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

    // Sort candidate filenames before processing so quarantine numbering and duplicate-ID
    // resolution stay completely deterministic across filesystems.
    let mut candidates: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (!name.starts_with('.') && name.ends_with(".json")).then(|| (name, entry.path()))
        })
        .collect();
    candidates.sort_by(|a, b| a.0.cmp(&b.0));

    let mut recovered: Vec<(PersistedChatSession, bool, String)> = Vec::new();
    let mut preserved_filenames = HashSet::new();
    for (name, path) in candidates {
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
        if !is_regular_non_symlink(&meta) {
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
            Ok(session) if !session.id.trim().is_empty() => {
                let is_canonical =
                    sanitize_session_filename(&session.id).ok().as_deref() == Some(name.as_str());
                recovered.push((session, is_canonical, name));
            }
            outcome => {
                match outcome {
                    Ok(_) => log::warn!(
                        "chat_sessions: empty session ID in {} during recovery, quarantining",
                        path.display()
                    ),
                    Err(err) => log::warn!(
                        "chat_sessions: corrupt session file {} during recovery, quarantining: {err}",
                        path.display()
                    ),
                }
                if let Some(keep) = quarantine_corrupt_session_file(sessions_dir, &path, &name) {
                    preserved_filenames.insert(keep);
                }
            }
        }
    }

    recovered.sort_by(|a, b| {
        cmp_sessions_desc(&a.0, &b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    Ok((
        recovered.into_iter().map(|(session, _, _)| session).collect(),
        preserved_filenames,
    ))
}

fn write_full_vault_layout(
    vault_dir: &Path,
    data: &VaultChatStoreData,
    preserved_filenames: Option<&HashSet<String>>,
) -> Result<VaultChatIndex, CommandError> {
    let mut expected_filenames =
        HashSet::with_capacity(data.sessions.len() + preserved_filenames.map_or(0, HashSet::len));
    if let Some(preserved) = preserved_filenames {
        expected_filenames.extend(preserved.iter().cloned());
    }
    for session in &data.sessions {
        expected_filenames.insert(write_session_file_if_changed(vault_dir, session)?);
    }

    let index = build_index_from_store_data(data);
    write_index_file(vault_dir, &index)?;
    remove_stale_session_files(&vault_dir.join(SESSIONS_SUBDIR), &expected_filenames);
    Ok(index)
}

enum ReadSessionOutcome {
    Loaded(PersistedChatSession),
    MissingOrQuarantined,
    PreservedInPlace(String),
}

fn read_single_session_candidate(
    sessions_dir: &Path,
    file_name: &str,
    session_path: &Path,
    expected_id: Option<&str>,
) -> Result<Option<ReadSessionOutcome>, CommandError> {
    if inspect_regular_file(
        session_path,
        "Unsafe chat session file path",
        "Failed to inspect chat session file",
    )?
    .is_none()
    {
        return Ok(None);
    }

    let raw = std_fs::read(session_path)
        .map_err(|e| CommandError::io("Failed to read chat session file", e))?;
    match serde_json::from_slice::<PersistedChatSession>(&raw) {
        Ok(session) => {
            if expected_id.is_some_and(|req| session.id != req) {
                return Ok(None);
            }
            Ok(Some(ReadSessionOutcome::Loaded(session)))
        }
        Err(err) => {
            log::warn!(
                "chat_sessions: failed to parse {}, quarantining session: {err}",
                session_path.display()
            );
            Ok(Some(
                match quarantine_corrupt_session_file(sessions_dir, session_path, file_name) {
                    Some(keep) => ReadSessionOutcome::PreservedInPlace(keep),
                    None => ReadSessionOutcome::MissingOrQuarantined,
                },
            ))
        }
    }
}

fn read_session_file_outcome(
    sessions_dir: &Path,
    session_id: &str,
) -> Result<ReadSessionOutcome, CommandError> {
    let (file_name, session_path) = safe_session_file_path(sessions_dir, session_id)?;
    if let Some(outcome) =
        read_single_session_candidate(sessions_dir, &file_name, &session_path, None)?
    {
        return Ok(outcome);
    }
    if let Some((legacy_name, legacy_path)) = legacy_session_file_path(sessions_dir, session_id)? {
        if !legacy_name.eq_ignore_ascii_case(&file_name) {
            if let Some(outcome) = read_single_session_candidate(
                sessions_dir,
                &legacy_name,
                &legacy_path,
                Some(session_id),
            )? {
                return Ok(outcome);
            }
        }
    }
    Ok(ReadSessionOutcome::MissingOrQuarantined)
}

enum IndexReadResult {
    Loaded(VaultChatIndex),
    Corrupt,
    NotFound,
}

fn read_vault_index_file(index_path: &Path) -> Result<IndexReadResult, CommandError> {
    if inspect_regular_file(
        index_path,
        "Unsafe chat session index path",
        "Failed to inspect chat session index",
    )?
    .is_none()
    {
        return Ok(IndexReadResult::NotFound);
    }
    let raw = std_fs::read(index_path)
        .map_err(|e| CommandError::io("Failed to read chat session index", e))?;
    match serde_json::from_slice::<VaultChatIndex>(&raw) {
        Ok(idx) => Ok(IndexReadResult::Loaded(idx)),
        Err(err) => {
            log::warn!(
                "chat_sessions: failed to parse {}, attempting recovery from sessions/: {err}",
                index_path.display()
            );
            Ok(IndexReadResult::Corrupt)
        }
    }
}

fn read_legacy_store_file(
    vault_dir: &Path,
) -> Result<Option<VaultChatStoreData>, CommandError> {
    let legacy_path = vault_dir.join(LEGACY_STORE_FILENAME);
    if inspect_regular_file(
        &legacy_path,
        "Unsafe chat session store path",
        "Failed to inspect chat session store",
    )?
    .is_none()
    {
        return Ok(None);
    }
    let raw = std_fs::read(&legacy_path)
        .map_err(|e| CommandError::io("Failed to read chat session store", e))?;
    match serde_json::from_slice::<VaultChatStoreData>(&raw) {
        Ok(data) => Ok(Some(data)),
        Err(err) => {
            log::warn!(
                "chat_sessions: failed to parse {}, quarantining legacy store: {err}",
                legacy_path.display()
            );
            let _ = quarantine_corrupt_file(
                vault_dir,
                &legacy_path,
                LEGACY_STORE_FILENAME,
                "legacy store file",
            );
            Ok(None)
        }
    }
}

fn retire_legacy_store_file(vault_dir: &Path) {
    let legacy_path = vault_dir.join(LEGACY_STORE_FILENAME);
    let Ok(meta) = std_fs::symlink_metadata(&legacy_path) else {
        return;
    };
    if !is_regular_non_symlink(&meta) {
        return;
    }
    match std_fs::read(&legacy_path) {
        Ok(raw) if serde_json::from_slice::<VaultChatStoreData>(&raw).is_ok() => {
            let _ = std_fs::remove_file(&legacy_path);
        }
        Ok(_) => {
            let _ = quarantine_corrupt_file(
                vault_dir,
                &legacy_path,
                LEGACY_STORE_FILENAME,
                "legacy store file",
            );
        }
        Err(err) => {
            log::warn!(
                "chat_sessions: failed to read {} during cleanup, preserving in place: {err}",
                legacy_path.display()
            );
        }
    }
}

fn persist_recovered_layout(
    vault_dir: &Path,
    data: &VaultChatStoreData,
    preserved: Option<&HashSet<String>>,
    remove_legacy_store: bool,
    strict_write: bool,
    warn_ctx: &str,
) -> Result<(), CommandError> {
    match write_full_vault_layout(vault_dir, data, preserved) {
        Ok(_) => {
            if remove_legacy_store {
                remove_regular_file_if_exists(&vault_dir.join(LEGACY_STORE_FILENAME));
            }
            Ok(())
        }
        Err(err) if strict_write => Err(err),
        Err(err) => {
            log::warn!("chat_sessions: {warn_ctx}: {err}");
            Ok(())
        }
    }
}

fn recover_or_migrate_vault_store(
    vault_dir: &Path,
    sessions_dir: &Path,
    normalized: String,
    now_ms: u64,
    reset_corrupt_index: bool,
    strict_write: bool,
) -> Result<VaultChatStoreData, CommandError> {
    let (mut recovered, preserved) = recover_sessions_from_dir(sessions_dir)?;
    let legacy_store = read_legacy_store_file(vault_dir)?;

    if recovered.is_empty() && legacy_store.is_none() {
        let empty = VaultChatStoreData {
            version: CHAT_STORE_VERSION,
            vault_path: normalized,
            active_session_id: None,
            sessions: Vec::new(),
        };
        if reset_corrupt_index {
            // `index.json` was corrupt and no sessions survived; repair index deterministically.
            persist_recovered_layout(
                vault_dir,
                &empty,
                Some(&preserved),
                false,
                strict_write,
                "failed to reset corrupt index on load",
            )?;
        }
        return Ok(empty);
    }

    let (version, active_session_id, remove_legacy_store, warn_ctx) =
        if let Some(legacy) = legacy_store {
            let active = legacy
                .active_session_id
                .or_else(|| recovered.first().map(|s| s.id.clone()));
            let version = if legacy.version == 0 {
                CHAT_STORE_VERSION
            } else {
                legacy.version
            };
            let mut merged_by_id: BTreeMap<String, PersistedChatSession> = BTreeMap::new();
            for sess in recovered {
                merged_by_id.insert(sess.id.clone(), sess);
            }
            for sess in legacy.sessions {
                match merged_by_id.get(&sess.id) {
                    Some(existing) if existing.updated_at >= sess.updated_at => {}
                    _ => {
                        merged_by_id.insert(sess.id.clone(), sess);
                    }
                }
            }
            recovered = merged_by_id.into_values().collect();
            (
                version,
                active,
                true,
                "failed to migrate legacy store.json on load",
            )
        } else {
            let active = recovered.first().map(|s| s.id.clone());
            (
                CHAT_STORE_VERSION,
                active,
                false,
                "failed to persist recovered store on load",
            )
        };

    let assembled = VaultChatStoreData {
        version,
        vault_path: normalized.clone(),
        active_session_id,
        sessions: recovered,
    };
    let (pruned, _) = prune_chat_store(assembled, normalized, now_ms);
    persist_recovered_layout(
        vault_dir,
        &pruned,
        Some(&preserved),
        remove_legacy_store,
        strict_write,
        warn_ctx,
    )?;
    Ok(pruned)
}

fn load_vault_chat_sessions_in_dir(
    sessions_root: &Path,
    vault_path: &str,
    now_ms: u64,
) -> Result<VaultChatStoreData, CommandError> {
    let _guard = lock_store_io();
    let (normalized, vault_dir) = vault_session_dir(sessions_root, vault_path)?;
    let sessions_dir = ensure_vault_session_dirs(sessions_root, &vault_dir)?;

    let index = match read_vault_index_file(&vault_dir.join(INDEX_FILENAME))? {
        IndexReadResult::Loaded(idx) => idx,
        IndexReadResult::Corrupt => {
            return recover_or_migrate_vault_store(
                &vault_dir, &sessions_dir, normalized, now_ms, true, false,
            );
        }
        IndexReadResult::NotFound => {
            return recover_or_migrate_vault_store(
                &vault_dir, &sessions_dir, normalized, now_ms, false, false,
            );
        }
    };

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
        version: if index.version == 0 { CHAT_STORE_VERSION } else { index.version },
        vault_path: index.vault_path,
        active_session_id: index.active_session_id,
        sessions,
    };
    let (pruned, changed) = prune_chat_store(assembled, normalized, now_ms);
    if changed || missing_or_stale {
        if let Err(err) = write_full_vault_layout(&vault_dir, &pruned, Some(&preserved_in_place)) {
            log::warn!("chat_sessions: failed to persist pruned store on load: {err}");
        }
    }
    Ok(pruned)
}

fn save_vault_chat_sessions_in_dir(
    sessions_root: &Path,
    vault_path: &str,
    data: VaultChatStoreData,
    now_ms: u64,
) -> Result<VaultChatStoreData, CommandError> {
    let _guard = lock_store_io();
    let (normalized, vault_dir) = vault_session_dir(sessions_root, vault_path)?;
    ensure_vault_session_dirs(sessions_root, &vault_dir)?;
    let (pruned, _) = prune_chat_store(data, normalized, now_ms);
    write_full_vault_layout(&vault_dir, &pruned, None)?;
    retire_legacy_store_file(&vault_dir);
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
        return Err(CommandError::new("INVALID_SESSION_ID", "Chat session ID cannot be empty"));
    }

    let _guard = lock_store_io();
    let (normalized, vault_dir) = vault_session_dir(sessions_root, vault_path)?;
    let sessions_dir = ensure_vault_session_dirs(sessions_root, &vault_dir)?;

    let mut index = match read_vault_index_file(&vault_dir.join(INDEX_FILENAME))? {
        IndexReadResult::Loaded(idx) => idx,
        read_res => build_index_from_store_data(&recover_or_migrate_vault_store(
            &vault_dir,
            &sessions_dir,
            normalized.clone(),
            now_ms,
            matches!(read_res, IndexReadResult::Corrupt),
            true,
        )?),
    };

    let mut seen = HashSet::new();
    let mut candidate_ids = Vec::with_capacity(index.session_ids.len() + 1);
    let mut stub_sessions = Vec::with_capacity(index.session_ids.len() + 1);

    seen.insert(session.id.clone());
    candidate_ids.push(session.id.clone());
    stub_sessions.push(session_stub(session.id.clone(), session.created_at, session.updated_at));

    for existing_id in index.session_ids.drain(..) {
        if existing_id.trim().is_empty() || !seen.insert(existing_id.clone()) {
            continue;
        }
        let (updated_at, created_at) = match (
            index.session_updated_at.get(&existing_id).copied(),
            index.session_created_at.get(&existing_id).copied(),
        ) {
            (Some(u), Some(c)) => (u, c),
            _ => match read_session_file_outcome(&sessions_dir, &existing_id)? {
                ReadSessionOutcome::Loaded(existing) => (existing.updated_at, existing.created_at),
                ReadSessionOutcome::MissingOrQuarantined
                | ReadSessionOutcome::PreservedInPlace(_) => continue,
            },
        };
        candidate_ids.push(existing_id.clone());
        stub_sessions.push(session_stub(existing_id, created_at, updated_at));
    }

    let resolved_active = active_session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (pruned, _) = prune_chat_store(
        VaultChatStoreData {
            version: CHAT_STORE_VERSION,
            vault_path: normalized.clone(),
            active_session_id: resolved_active,
            sessions: stub_sessions,
        },
        normalized,
        now_ms,
    );

    let kept_ids: HashSet<&str> = pruned.sessions.iter().map(|s| s.id.as_str()).collect();
    if kept_ids.contains(session.id.as_str()) {
        write_session_file_if_changed(&vault_dir, &session)?;
    }
    write_index_file(&vault_dir, &build_index_from_store_data(&pruned))?;

    for pruned_id in candidate_ids {
        if !kept_ids.contains(pruned_id.as_str()) {
            if let Ok((_, path)) = safe_session_file_path(&sessions_dir, &pruned_id) {
                remove_regular_file_if_exists(&path);
            }
            remove_legacy_session_file_if_matching(&sessions_dir, &pruned_id);
        }
    }
    Ok(())
}

fn usage_info_for_dir(target_dir: &Path) -> StorageUsageInfo {
    let (total_bytes, file_count) = compute_dir_usage(target_dir);
    StorageUsageInfo {
        dir_path: target_dir.to_string_lossy().into_owned(),
        total_bytes,
        cleanable_bytes: total_bytes,
        file_count,
        cleanable_count: file_count,
    }
}

fn get_chat_history_storage_usage_in_dir(
    sessions_root: &Path,
    vault_path: Option<&str>,
) -> Result<StorageUsageInfo, CommandError> {
    let target_dir = match vault_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(vp) => vault_session_dir(sessions_root, vp)?.1,
        None => sessions_root.to_path_buf(),
    };
    Ok(usage_info_for_dir(&target_dir))
}

fn clear_chat_history_storage_in_dir(
    sessions_root: &Path,
    vault_path: Option<&str>,
) -> Result<StorageUsageInfo, CommandError> {
    let _guard = lock_store_io();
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
    Ok(usage_info_for_dir(&target_dir))
}

async fn run_blocking<F, T>(f: F) -> Result<T, CommandError>
where
    F: FnOnce() -> Result<T, CommandError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| {
            CommandError::new("TASK_ERROR", format!("Blocking chat session task failed: {e}"))
        })?
}

fn reconcile_session_revert_flags(
    data: &mut VaultChatStoreData,
    available_turn_ids: &HashSet<String>,
) {
    for session in &mut data.sessions {
        for message in &mut session.messages {
            let Some(obj) = message.as_object_mut() else {
                continue;
            };
            if obj.get("canRevert").and_then(serde_json::Value::as_bool) != Some(true) {
                continue;
            }
            let turn_available = obj
                .get("turnId")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|tid| available_turn_ids.contains(tid));
            if !turn_available {
                obj.insert("canRevert".to_string(), serde_json::Value::Bool(false));
            }
        }
    }
}

#[tauri::command]
pub async fn load_vault_chat_sessions(
    vault_path: String,
    snapshots: tauri::State<'_, crate::snapshots::SnapshotStore>,
) -> Result<VaultChatStoreData, CommandError> {
    let store = snapshots.inner().clone();
    run_blocking(move || {
        let mut loaded =
            load_vault_chat_sessions_in_dir(&sessions_root_dir(), &vault_path, current_time_ms())?;
        let available =
            crate::snapshots::available_turn_ids_for_vault(&store, Path::new(&loaded.vault_path));
        reconcile_session_revert_flags(&mut loaded, &available);
        Ok(loaded)
    })
    .await
}

#[tauri::command]
pub async fn save_vault_chat_sessions(
    vault_path: String,
    data: VaultChatStoreData,
) -> Result<(), CommandError> {
    run_blocking(move || {
        save_vault_chat_sessions_in_dir(&sessions_root_dir(), &vault_path, data, current_time_ms())
            .map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn save_vault_chat_session(
    vault_path: String,
    session: PersistedChatSession,
    active_session_id: Option<String>,
) -> Result<(), CommandError> {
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
        let session_file_name = sanitize_session_filename("s1").unwrap();
        let session_path = vault_dir.join(SESSIONS_SUBDIR).join(&session_file_name);
        assert!(index_path.is_file());
        assert!(session_path.is_file());
        assert_eq!(
            session_file_name,
            format!("s1-{}.json", &sha256_hex(b"s1")[..16])
        );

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
    fn per_session_save_only_touches_target_sanitizes_ids_and_enforces_cap() {
        let sessions_tmp = TempDir::new().unwrap();
        let vault_tmp = TempDir::new().unwrap();
        let vault_str = vault_tmp.path().to_string_lossy().into_owned();
        let now_ms = 2_100_000_000_000u64;

        // 1. Seed 2 live sessions + 1 expired session via canonical save.
        let (normalized, vault_dir) = vault_session_dir(sessions_tmp.path(), &vault_str).unwrap();
        let initial_payload = VaultChatStoreData {
            version: CHAT_STORE_VERSION,
            vault_path: normalized,
            active_session_id: Some("sess-1".to_string()),
            sessions: vec![
                make_session("sess-1", now_ms - 10_000),
                make_session("sess-2", now_ms - 5_000),
                make_session("sess-expired", now_ms - MAX_CHAT_SESSION_AGE_MS - 1_000),
            ],
        };
        let saved =
            save_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, initial_payload, now_ms)
                .unwrap();
        assert_eq!(saved.sessions.len(), 2);
        assert_eq!(saved.sessions[0].id, "sess-2");
        assert_eq!(saved.sessions[1].id, "sess-1");
        assert_eq!(saved.active_session_id.as_deref(), Some("sess-1"));
        assert!(vault_dir.join(INDEX_FILENAME).is_file());
        let s1_path = vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("sess-1").unwrap());
        let s2_path = vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("sess-2").unwrap());
        let expired_path = vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("sess-expired").unwrap());
        assert!(s1_path.is_file());
        assert!(s2_path.is_file());
        assert!(!expired_path.exists());

        // 2. Single-session save updates only sess-2's file + index.json, never touching sess-1's file.
        #[cfg(unix)]
        let (s1_ino_before, s2_ino_before) = {
            use std::os::unix::fs::MetadataExt;
            (
                std_fs::metadata(&s1_path).unwrap().ino(),
                std_fs::metadata(&s2_path).unwrap().ino(),
            )
        };

        let mut updated_s2 = make_session("sess-2", now_ms);
        updated_s2.title = "Updated Title".to_string();
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &vault_str,
            updated_s2.clone(),
            Some("sess-2".to_string()),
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
        assert!(!vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("cap-00").unwrap())
            .exists());
        assert!(vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("cap-54").unwrap())
            .is_file());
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
            .insert("dsh".to_string(), "dsh-2".to_string());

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
            let s2_path = vault_dir
                .join(SESSIONS_SUBDIR)
                .join(sanitize_session_filename("s2").unwrap());
            let ino_before = std_fs::metadata(&s2_path).unwrap().ino();
            write_session_file_if_changed(&vault_dir, &s2).unwrap();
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

    #[test]
    fn session_filenames_avoid_case_insensitive_collisions() {
        let sessions_tmp = TempDir::new().unwrap();
        let vault_tmp = TempDir::new().unwrap();
        let vault_str = vault_tmp.path().to_string_lossy().into_owned();
        let now_ms = 2_300_000_000_000u64;

        let upper_name = sanitize_session_filename("SessionA").unwrap();
        let lower_name = sanitize_session_filename("sessiona").unwrap();
        assert_ne!(
            upper_name.to_ascii_lowercase(),
            lower_name.to_ascii_lowercase()
        );
        assert_eq!(
            upper_name,
            format!("SessionA-{}.json", &sha256_hex(b"SessionA")[..16])
        );
        assert_eq!(
            lower_name,
            format!("sessiona-{}.json", &sha256_hex(b"sessiona")[..16])
        );

        // Saving case-variant IDs keeps both distinct on case-insensitive filesystems (APFS).
        let s_upper = make_session("SessionA", now_ms - 1_000);
        let s_lower = make_session("sessiona", now_ms);
        save_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &vault_str,
            VaultChatStoreData {
                version: CHAT_STORE_VERSION,
                vault_path: vault_str.clone(),
                active_session_id: Some("sessiona".to_string()),
                sessions: vec![s_upper, s_lower],
            },
            now_ms,
        )
        .unwrap();

        let reloaded =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms).unwrap();
        assert_eq!(reloaded.sessions.len(), 2);
        assert_eq!(reloaded.sessions[0].id, "sessiona");
        assert_eq!(reloaded.sessions[0].title, "Title sessiona");
        assert_eq!(reloaded.sessions[1].id, "SessionA");
        assert_eq!(reloaded.sessions[1].title, "Title SessionA");
    }

    #[test]
    fn reconciles_can_revert_flags_against_available_turn_snapshots() {
        let sessions_tmp = TempDir::new().unwrap();
        let snap_tmp = TempDir::new().unwrap();
        let vault_tmp = TempDir::new().unwrap();
        let vault_str = vault_tmp.path().to_string_lossy().into_owned();
        let now_ms = 2_400_000_000_000u64;

        std_fs::write(vault_tmp.path().join("note.md"), "# Original\n").unwrap();
        let snap_store =
            crate::snapshots::SnapshotStore::with_storage_root(snap_tmp.path().to_path_buf());
        crate::snapshots::capture_pre_turn_internal(&snap_store, vault_tmp.path(), "turn-live", None)
            .unwrap();
        std_fs::write(vault_tmp.path().join("note.md"), "# Edited\n").unwrap();
        crate::snapshots::compute_turn_diffs_internal(&snap_store, "turn-live", Some(vault_tmp.path()))
            .unwrap();

        // Simulate app restart with a fresh empty-RAM SnapshotStore pointing to the same CAS root.
        let restarted_snap_store =
            crate::snapshots::SnapshotStore::with_storage_root(snap_tmp.path().to_path_buf());

        let mut sess = make_session("s-reconcile", now_ms);
        sess.messages = vec![
            json!({
                "id": "m-live",
                "role": "assistant",
                "displayContent": "Edited note",
                "turnId": "turn-live",
                "canRevert": true
            }),
            json!({
                "id": "m-gone",
                "role": "assistant",
                "displayContent": "Old turn",
                "turnId": "turn-pruned",
                "canRevert": true
            }),
            json!({
                "id": "m-missing-id",
                "role": "assistant",
                "displayContent": "No turn id",
                "canRevert": true
            }),
            json!({
                "id": "m-false",
                "role": "assistant",
                "displayContent": "Already false",
                "turnId": "turn-live",
                "canRevert": false
            }),
        ];

        save_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &vault_str,
            VaultChatStoreData {
                version: CHAT_STORE_VERSION,
                vault_path: vault_str.clone(),
                active_session_id: Some("s-reconcile".to_string()),
                sessions: vec![sess],
            },
            now_ms,
        )
        .unwrap();

        let mut loaded =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &vault_str, now_ms).unwrap();
        let available = crate::snapshots::available_turn_ids_for_vault(
            &restarted_snap_store,
            Path::new(&loaded.vault_path),
        );
        reconcile_session_revert_flags(&mut loaded, &available);

        let msgs = &loaded.sessions[0].messages;
        assert_eq!(msgs[0]["canRevert"], json!(true));
        assert_eq!(msgs[1]["canRevert"], json!(false));
        assert_eq!(msgs[2]["canRevert"], json!(false));
        assert_eq!(msgs[3]["canRevert"], json!(false));
    }

    #[test]
    fn reads_legacy_unhashed_session_files_migrates_and_quarantines_corrupt_legacy() {
        let sessions_tmp = TempDir::new().unwrap();
        let now_ms = 2_500_000_000_000u64;

        // 1. Valid index.json + legacy unhashed session file loads intact, coexists with
        //    case-variant sibling, and migrates + removes legacy file on single-session save.
        let legacy_vault_tmp = TempDir::new().unwrap();
        let legacy_vault_str = legacy_vault_tmp.path().to_string_lossy().into_owned();
        let (normalized, legacy_vault_dir) =
            vault_session_dir(sessions_tmp.path(), &legacy_vault_str).unwrap();
        let legacy_sessions_dir = legacy_vault_dir.join(SESSIONS_SUBDIR);
        std_fs::create_dir_all(&legacy_sessions_dir).unwrap();

        let legacy_session = make_session("LegacyCase", now_ms - 5_000);
        let legacy_file = legacy_sessions_dir.join("LegacyCase.json");
        std_fs::write(&legacy_file, serde_json::to_vec(&legacy_session).unwrap()).unwrap();
        let legacy_index = VaultChatIndex {
            version: CHAT_STORE_VERSION,
            vault_path: normalized,
            active_session_id: Some("LegacyCase".to_string()),
            session_ids: vec!["LegacyCase".to_string()],
            session_updated_at: BTreeMap::from([(
                "LegacyCase".to_string(),
                legacy_session.updated_at,
            )]),
            session_created_at: BTreeMap::from([(
                "LegacyCase".to_string(),
                legacy_session.created_at,
            )]),
        };
        std_fs::write(
            legacy_vault_dir.join(INDEX_FILENAME),
            serde_json::to_vec(&legacy_index).unwrap(),
        )
        .unwrap();

        let loaded_legacy =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &legacy_vault_str, now_ms)
                .unwrap();
        assert_eq!(loaded_legacy.sessions.len(), 1);
        assert_eq!(loaded_legacy.sessions[0], legacy_session);

        // Saving a case-variant sibling must not overwrite or delete LegacyCase.json.
        let sibling_session = make_session("legacycase", now_ms - 2_000);
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &legacy_vault_str,
            sibling_session.clone(),
            Some("legacycase".to_string()),
            now_ms,
        )
        .unwrap();
        assert!(legacy_file.is_file());
        assert!(legacy_sessions_dir
            .join(sanitize_session_filename("legacycase").unwrap())
            .is_file());

        let both =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &legacy_vault_str, now_ms)
                .unwrap();
        assert_eq!(both.sessions.len(), 2);
        assert_eq!(both.sessions[0].id, "legacycase");
        assert_eq!(both.sessions[1].id, "LegacyCase");

        // Updating LegacyCase migrates it to its hashed filename and cleans up LegacyCase.json.
        let mut updated_legacy = make_session("LegacyCase", now_ms);
        updated_legacy.title = "Migrated Legacy".to_string();
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &legacy_vault_str,
            updated_legacy,
            Some("LegacyCase".to_string()),
            now_ms,
        )
        .unwrap();
        assert!(!legacy_file.exists());
        assert!(legacy_sessions_dir
            .join(sanitize_session_filename("LegacyCase").unwrap())
            .is_file());

        let after_migrate =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &legacy_vault_str, now_ms)
                .unwrap();
        assert_eq!(after_migrate.sessions.len(), 2);
        assert_eq!(after_migrate.sessions[0].id, "LegacyCase");
        assert_eq!(after_migrate.sessions[0].title, "Migrated Legacy");
        assert_eq!(after_migrate.sessions[1].id, "legacycase");

        // 2. Full layout rewrite (write_full_vault_layout) migrates legacy unhashed file to
        //    hashed filename and cleans up the old unhashed file.
        let rewrite_vault_tmp = TempDir::new().unwrap();
        let rewrite_vault_str = rewrite_vault_tmp.path().to_string_lossy().into_owned();
        let (rewrite_norm, rewrite_vault_dir) =
            vault_session_dir(sessions_tmp.path(), &rewrite_vault_str).unwrap();
        let rewrite_sessions_dir = rewrite_vault_dir.join(SESSIONS_SUBDIR);
        std_fs::create_dir_all(&rewrite_sessions_dir).unwrap();

        let full_legacy = make_session("LegacyFull", now_ms - 4_000);
        let full_legacy_file = rewrite_sessions_dir.join("LegacyFull.json");
        std_fs::write(&full_legacy_file, serde_json::to_vec(&full_legacy).unwrap()).unwrap();
        let rewrite_index = VaultChatIndex {
            version: CHAT_STORE_VERSION,
            vault_path: rewrite_norm,
            active_session_id: Some("LegacyFull".to_string()),
            session_ids: vec!["LegacyFull".to_string()],
            session_updated_at: BTreeMap::from([(
                "LegacyFull".to_string(),
                full_legacy.updated_at,
            )]),
            session_created_at: BTreeMap::from([(
                "LegacyFull".to_string(),
                full_legacy.created_at,
            )]),
        };
        std_fs::write(
            rewrite_vault_dir.join(INDEX_FILENAME),
            serde_json::to_vec(&rewrite_index).unwrap(),
        )
        .unwrap();

        let loaded_full =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &rewrite_vault_str, now_ms)
                .unwrap();
        assert_eq!(loaded_full.sessions, vec![full_legacy.clone()]);
        save_vault_chat_sessions_in_dir(
            sessions_tmp.path(),
            &rewrite_vault_str,
            loaded_full,
            now_ms,
        )
        .unwrap();
        assert!(!full_legacy_file.exists());
        assert!(rewrite_sessions_dir
            .join(sanitize_session_filename("LegacyFull").unwrap())
            .is_file());

        // 3. Corrupt legacy unhashed file is quarantined, traversal IDs never escape sessions/,
        //    and surviving legacy siblings are migrated cleanly.
        let corrupt_vault_tmp = TempDir::new().unwrap();
        let corrupt_vault_str = corrupt_vault_tmp.path().to_string_lossy().into_owned();
        let (corrupt_norm, corrupt_vault_dir) =
            vault_session_dir(sessions_tmp.path(), &corrupt_vault_str).unwrap();
        let corrupt_sessions_dir = corrupt_vault_dir.join(SESSIONS_SUBDIR);
        std_fs::create_dir_all(&corrupt_sessions_dir).unwrap();

        let good_legacy = make_session("GoodLegacy", now_ms - 3_000);
        let good_legacy_file = corrupt_sessions_dir.join("GoodLegacy.json");
        std_fs::write(&good_legacy_file, serde_json::to_vec(&good_legacy).unwrap()).unwrap();

        let broken_legacy_file = corrupt_sessions_dir.join("BrokenLegacy.json");
        let broken_bytes = b"{not valid session json";
        std_fs::write(&broken_legacy_file, broken_bytes).unwrap();

        // Bait file outside sessions/ that a traversal ID must never read.
        let outside_bait = make_session("../escape", now_ms - 1_000);
        std_fs::write(
            corrupt_vault_dir.join("escape.json"),
            serde_json::to_vec(&outside_bait).unwrap(),
        )
        .unwrap();

        let corrupt_index = VaultChatIndex {
            version: CHAT_STORE_VERSION,
            vault_path: corrupt_norm,
            active_session_id: Some("BrokenLegacy".to_string()),
            session_ids: vec![
                "GoodLegacy".to_string(),
                "BrokenLegacy".to_string(),
                "../escape".to_string(),
            ],
            session_updated_at: BTreeMap::new(),
            session_created_at: BTreeMap::new(),
        };
        std_fs::write(
            corrupt_vault_dir.join(INDEX_FILENAME),
            serde_json::to_vec(&corrupt_index).unwrap(),
        )
        .unwrap();

        let loaded_corrupt =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &corrupt_vault_str, now_ms)
                .unwrap();
        assert_eq!(loaded_corrupt.sessions, vec![good_legacy]);
        assert_eq!(
            loaded_corrupt.active_session_id.as_deref(),
            Some("GoodLegacy")
        );
        assert!(!broken_legacy_file.exists());
        let quarantined_legacy = corrupt_sessions_dir.join("BrokenLegacy.json.corrupt");
        assert!(quarantined_legacy.is_file());
        assert_eq!(std_fs::read(&quarantined_legacy).unwrap(), broken_bytes);
        assert!(!good_legacy_file.exists());
        assert!(corrupt_sessions_dir
            .join(sanitize_session_filename("GoodLegacy").unwrap())
            .is_file());

        // 4. Symlinked legacy session file is rejected with UNSAFE_PATH.
        #[cfg(unix)]
        {
            let symlink_vault_tmp = TempDir::new().unwrap();
            let symlink_vault_str = symlink_vault_tmp.path().to_string_lossy().into_owned();
            let (sym_norm, sym_vault_dir) =
                vault_session_dir(sessions_tmp.path(), &symlink_vault_str).unwrap();
            let sym_sessions_dir = sym_vault_dir.join(SESSIONS_SUBDIR);
            std_fs::create_dir_all(&sym_sessions_dir).unwrap();

            let target_file = sym_vault_dir.join("target.json");
            let sym_session = make_session("SymlinkLegacy", now_ms - 1_000);
            std_fs::write(&target_file, serde_json::to_vec(&sym_session).unwrap()).unwrap();
            std::os::unix::fs::symlink(&target_file, sym_sessions_dir.join("SymlinkLegacy.json"))
                .unwrap();

            let sym_index = VaultChatIndex {
                version: CHAT_STORE_VERSION,
                vault_path: sym_norm,
                active_session_id: Some("SymlinkLegacy".to_string()),
                session_ids: vec!["SymlinkLegacy".to_string()],
                session_updated_at: BTreeMap::new(),
                session_created_at: BTreeMap::new(),
            };
            std_fs::write(
                sym_vault_dir.join(INDEX_FILENAME),
                serde_json::to_vec(&sym_index).unwrap(),
            )
            .unwrap();

            let err =
                load_vault_chat_sessions_in_dir(sessions_tmp.path(), &symlink_vault_str, now_ms)
                    .unwrap_err();
            assert_eq!(err.code, "UNSAFE_PATH");
        }
    }

    #[test]
    fn migrates_legacy_monolithic_store_json_on_load_save_and_quarantines_corrupt() {
        let sessions_tmp = TempDir::new().unwrap();
        let now_ms = 2_600_000_000_000u64;

        // 1. Vault with only legacy store.json (2 live + 1 expired, no index.json, no sessions/):
        //    first load migrates all live sessions + active_session_id and removes store.json.
        let load_vault_tmp = TempDir::new().unwrap();
        let load_vault_str = load_vault_tmp.path().to_string_lossy().into_owned();
        let (load_norm, load_vault_dir) =
            vault_session_dir(sessions_tmp.path(), &load_vault_str).unwrap();
        std_fs::create_dir_all(&load_vault_dir).unwrap();
        let load_legacy_path = load_vault_dir.join(LEGACY_STORE_FILENAME);
        let legacy_payload = VaultChatStoreData {
            version: CHAT_STORE_VERSION,
            vault_path: load_norm,
            active_session_id: Some("legacy-1".to_string()),
            sessions: vec![
                make_session("legacy-1", now_ms - 10_000),
                make_session("legacy-2", now_ms - 5_000),
                make_session("legacy-expired", now_ms - MAX_CHAT_SESSION_AGE_MS - 1_000),
            ],
        };
        std_fs::write(
            &load_legacy_path,
            serde_json::to_vec(&legacy_payload).unwrap(),
        )
        .unwrap();
        assert!(load_legacy_path.is_file());
        assert!(!load_vault_dir.join(INDEX_FILENAME).exists());

        let migrated =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &load_vault_str, now_ms).unwrap();
        assert_eq!(migrated.sessions.len(), 2);
        assert_eq!(migrated.sessions[0].id, "legacy-2");
        assert_eq!(migrated.sessions[1].id, "legacy-1");
        assert_eq!(migrated.active_session_id.as_deref(), Some("legacy-1"));
        assert!(load_vault_dir.join(INDEX_FILENAME).is_file());
        assert!(load_vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("legacy-1").unwrap())
            .is_file());
        assert!(load_vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("legacy-2").unwrap())
            .is_file());
        assert!(!load_vault_dir
            .join(SESSIONS_SUBDIR)
            .join(sanitize_session_filename("legacy-expired").unwrap())
            .exists());
        assert!(!load_legacy_path.exists());

        // 2. Vault with only legacy store.json where a new session is saved directly (before any
        //    load): preserves and migrates all existing history instead of shadowing it.
        let save_vault_tmp = TempDir::new().unwrap();
        let save_vault_str = save_vault_tmp.path().to_string_lossy().into_owned();
        let (save_norm, save_vault_dir) =
            vault_session_dir(sessions_tmp.path(), &save_vault_str).unwrap();
        std_fs::create_dir_all(&save_vault_dir).unwrap();
        let save_legacy_path = save_vault_dir.join(LEGACY_STORE_FILENAME);
        let save_legacy_payload = VaultChatStoreData {
            version: CHAT_STORE_VERSION,
            vault_path: save_norm,
            active_session_id: Some("hist-1".to_string()),
            sessions: vec![
                make_session("hist-1", now_ms - 20_000),
                make_session("hist-2", now_ms - 10_000),
            ],
        };
        std_fs::write(
            &save_legacy_path,
            serde_json::to_vec(&save_legacy_payload).unwrap(),
        )
        .unwrap();

        let new_session = make_session("new-1", now_ms);
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &save_vault_str,
            new_session,
            Some("new-1".to_string()),
            now_ms,
        )
        .unwrap();
        assert!(!save_legacy_path.exists());
        assert!(save_vault_dir.join(INDEX_FILENAME).is_file());

        let reloaded_after_save =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &save_vault_str, now_ms).unwrap();
        let ids: Vec<&str> = reloaded_after_save
            .sessions
            .iter()
            .map(|s| s.id.as_str())
            .collect();
        assert_eq!(ids, vec!["new-1", "hist-2", "hist-1"]);
        assert_eq!(
            reloaded_after_save.active_session_id.as_deref(),
            Some("new-1")
        );

        // 3. Corrupt legacy store.json is quarantined (not deleted) so raw data is preserved.
        let corrupt_vault_tmp = TempDir::new().unwrap();
        let corrupt_vault_str = corrupt_vault_tmp.path().to_string_lossy().into_owned();
        let (_, corrupt_vault_dir) =
            vault_session_dir(sessions_tmp.path(), &corrupt_vault_str).unwrap();
        std_fs::create_dir_all(&corrupt_vault_dir).unwrap();
        let corrupt_store_path = corrupt_vault_dir.join(LEGACY_STORE_FILENAME);
        let corrupt_bytes = b"{corrupt monolithic store";
        std_fs::write(&corrupt_store_path, corrupt_bytes).unwrap();

        let empty =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &corrupt_vault_str, now_ms)
                .unwrap();
        assert!(empty.sessions.is_empty());
        assert_eq!(empty.active_session_id, None);
        assert!(!corrupt_store_path.exists());
        let quarantined_store = corrupt_vault_dir.join("store.json.corrupt");
        assert!(quarantined_store.is_file());
        assert_eq!(std_fs::read(&quarantined_store).unwrap(), corrupt_bytes);

        // Subsequent saves succeed and preserve store.json.corrupt untouched.
        save_vault_chat_session_in_dir(
            sessions_tmp.path(),
            &corrupt_vault_str,
            make_session("fresh-1", now_ms),
            Some("fresh-1".to_string()),
            now_ms,
        )
        .unwrap();
        assert!(quarantined_store.is_file());
        assert_eq!(std_fs::read(&quarantined_store).unwrap(), corrupt_bytes);

        // 4. Corrupt index.json alongside valid legacy store.json (e.g. crash mid-migration)
        //    must merge & preserve legacy store.json sessions instead of resetting to empty.
        let mixed_vault_tmp = TempDir::new().unwrap();
        let mixed_vault_str = mixed_vault_tmp.path().to_string_lossy().into_owned();
        let (mixed_norm, mixed_vault_dir) =
            vault_session_dir(sessions_tmp.path(), &mixed_vault_str).unwrap();
        let mixed_sessions_dir = mixed_vault_dir.join(SESSIONS_SUBDIR);
        std_fs::create_dir_all(&mixed_sessions_dir).unwrap();
        std_fs::write(mixed_vault_dir.join(INDEX_FILENAME), b"{broken index").unwrap();
        std_fs::write(
            mixed_sessions_dir.join(sanitize_session_filename("shared-s").unwrap()),
            serde_json::to_vec(&make_session("shared-s", now_ms - 1_000)).unwrap(),
        )
        .unwrap();
        let mixed_legacy_payload = VaultChatStoreData {
            version: CHAT_STORE_VERSION,
            vault_path: mixed_norm,
            active_session_id: Some("legacy-only".to_string()),
            sessions: vec![
                make_session("shared-s", now_ms - 9_000),
                make_session("legacy-only", now_ms - 5_000),
            ],
        };
        let mixed_legacy_path = mixed_vault_dir.join(LEGACY_STORE_FILENAME);
        std_fs::write(
            &mixed_legacy_path,
            serde_json::to_vec(&mixed_legacy_payload).unwrap(),
        )
        .unwrap();

        let recovered_mixed =
            load_vault_chat_sessions_in_dir(sessions_tmp.path(), &mixed_vault_str, now_ms).unwrap();
        let mixed_ids: Vec<&str> = recovered_mixed
            .sessions
            .iter()
            .map(|s| s.id.as_str())
            .collect();
        assert_eq!(mixed_ids, vec!["shared-s", "legacy-only"]);
        assert_eq!(recovered_mixed.sessions[0].updated_at, now_ms - 1_000);
        assert_eq!(
            recovered_mixed.active_session_id.as_deref(),
            Some("legacy-only")
        );
        assert!(!mixed_legacy_path.exists());
    }
}
