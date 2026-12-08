//! Vault-sandboxed filesystem operations, atomic writes, and byte-preserving
//! surgical edits.

use crate::watcher::{SuppressionRegistry, WatcherManager};
use crate::CommandError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs as std_fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};
use tempfile::NamedTempFile;
use tokio::sync::Semaphore;

/// Tracks the currently opened Vault root directory.
#[derive(Default)]
pub struct VaultState {
    root: RwLock<Option<PathBuf>>,
}

impl VaultState {
    pub fn set_root(&self, root: PathBuf) -> Result<(), CommandError> {
        let mut guard = self
            .root
            .write()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Vault state lock poisoned"))?;
        *guard = Some(root);
        Ok(())
    }

    pub fn get_root(&self) -> Result<PathBuf, CommandError> {
        let guard = self
            .root
            .read()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Vault state lock poisoned"))?;
        guard
            .clone()
            .ok_or_else(|| CommandError::new("NO_VAULT", "No vault directory is currently open"))
    }

    pub fn try_get_root(&self) -> Option<PathBuf> {
        self.root.read().ok().and_then(|g| g.clone())
    }

    pub fn clear_root(&self) -> Result<(), CommandError> {
        let mut guard = self
            .root
            .write()
            .map_err(|_| CommandError::new("LOCK_POISONED", "Vault state lock poisoned"))?;
        *guard = None;
        Ok(())
    }
}

const MAX_EXTERNAL_FILES: usize = 512;
const MAX_VAULT_ASSETS: usize = 10_000;

/// Resolves the BeRead application data directory via Tauri, falling back to
/// `crate::logging::app_support_dir()` if unavailable.
pub(crate) fn resolve_app_data_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| crate::logging::app_support_dir())
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = std_fs::canonicalize(path) {
        return canon;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = std_fs::canonicalize(parent) {
            return canon_parent.join(name);
        }
    }
    path.to_path_buf()
}

pub fn is_safe_media_extension(file_name: &str) -> bool {
    let (_, ext_with_dot) = split_file_stem_and_ext(file_name);
    let Some(ext) = ext_with_dot.strip_prefix('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "svg"
            | "avif"
            | "bmp"
            | "tif"
            | "tiff"
            | "heic"
            | "heif"
            | "ico"
            | "jfif"
            | "mp4"
            | "mov"
            | "webm"
            | "m4v"
            | "mkv"
            | "avi"
            | "ogv"
            | "3gp"
            | "mp3"
            | "wav"
            | "m4a"
            | "ogg"
            | "flac"
            | "aac"
            | "opus"
            | "weba"
            | "aiff"
            | "aif"
            | "pdf"
    )
}

fn has_safe_relative_components(
    canon_base: &Path,
    canon_target: &Path,
    allow_icloud_leaf: bool,
) -> bool {
    let Ok(rel) = canon_target.strip_prefix(canon_base) else {
        return false;
    };
    let comps: Vec<_> = rel.components().collect();
    if comps.is_empty() {
        return false;
    }
    let mut cursor = canon_base.to_path_buf();
    for (idx, comp) in comps.iter().enumerate() {
        let Component::Normal(os_name) = comp else {
            return false;
        };
        let name = os_name.to_string_lossy();
        if should_skip_entry_name(&name) {
            return false;
        }
        let is_last = idx + 1 == comps.len();
        if name.starts_with('.')
            && !(is_last && allow_icloud_leaf && parse_icloud_placeholder(&name).is_some())
        {
            return false;
        }
        cursor.push(os_name);
        if let Ok(meta) = std_fs::symlink_metadata(&cursor) {
            if meta.file_type().is_symlink() {
                return false;
            }
        }
    }
    true
}

/// Thread-safe registry of user-authorized external Markdown files outside the active Vault.
#[derive(Clone, Default)]
pub struct ExternalFileRegistry {
    files: Arc<RwLock<HashSet<PathBuf>>>,
    loose_assets_roots: Arc<RwLock<HashSet<PathBuf>>>,
}

impl ExternalFileRegistry {
    pub fn register_loose_assets_root(&self, dir: PathBuf) {
        if let Ok(mut roots) = self.loose_assets_roots.write() {
            roots.insert(dir.clone());
            if let Ok(canon) = std_fs::canonicalize(&dir) {
                roots.insert(canon);
            }
        }
    }

    /// Authorizes an external `.md` / `.markdown` / `.mdx` file and returns its canonical path.
    pub fn authorize(&self, requested: &str) -> Result<PathBuf, CommandError> {
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
        }
        let req_path = Path::new(trimmed);
        for comp in req_path.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(CommandError::new(
                    "PATH_TRAVERSAL",
                    format!("Parent directory traversal ('..') is forbidden: {trimmed}"),
                ));
            }
        }
        if !req_path.is_absolute() {
            return Err(CommandError::new(
                "INVALID_PATH",
                format!("External file path must be absolute: {trimmed}"),
            ));
        }

        let canon = if req_path.exists() {
            let resolved = std_fs::canonicalize(req_path)
                .map_err(|e| CommandError::io("Failed to canonicalize external file path", e))?;
            let meta = std_fs::metadata(&resolved)
                .map_err(|e| CommandError::io("Failed to inspect external file", e))?;
            if meta.is_dir() {
                return Err(CommandError::new(
                    "IS_A_DIRECTORY",
                    format!("External path is a directory, not a file: {trimmed}"),
                ));
            }
            if !meta.is_file() {
                return Err(CommandError::new(
                    "INVALID_PATH",
                    format!("External path is not a regular file: {trimmed}"),
                ));
            }
            resolved
        } else if icloud_placeholder_sibling(req_path).is_some() {
            let parent = req_path.parent().ok_or_else(|| {
                CommandError::new("INVALID_PATH", format!("External file has no parent: {trimmed}"))
            })?;
            let name = req_path.file_name().ok_or_else(|| {
                CommandError::new("INVALID_PATH", format!("External file has no name: {trimmed}"))
            })?;
            let canon_parent = std_fs::canonicalize(parent)
                .map_err(|e| CommandError::io("Failed to canonicalize external file parent", e))?;
            canon_parent.join(name)
        } else {
            return Err(CommandError::new(
                "NOT_FOUND",
                format!("External file not found: {trimmed}"),
            ));
        };

        let file_name = canon
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| CommandError::new("INVALID_PATH", "External file has invalid name"))?;
        let logical_name =
            parse_icloud_placeholder(file_name).unwrap_or_else(|| file_name.to_string());
        if !is_markdown_name(&logical_name) {
            return Err(CommandError::new(
                "UNSUPPORTED_FILE_TYPE",
                format!("Only Markdown files (.md, .markdown, .mdx) are supported: {file_name}"),
            ));
        }

        let mut guard = self.files.write().map_err(|_| {
            CommandError::new("LOCK_POISONED", "External file registry lock poisoned")
        })?;
        if !guard.contains(&canon) && guard.len() >= MAX_EXTERNAL_FILES {
            return Err(CommandError::new(
                "LIMIT_EXCEEDED",
                "Too many external files registered",
            ));
        }
        guard.insert(canon.clone());
        Ok(canon)
    }

    pub fn unauthorize(&self, requested: &str) -> Result<(), CommandError> {
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let req_path = Path::new(trimmed);
        let canon = canonicalize_best_effort(req_path);
        let mut guard = self.files.write().map_err(|_| {
            CommandError::new("LOCK_POISONED", "External file registry lock poisoned")
        })?;
        guard.remove(req_path);
        guard.remove(&canon);
        Ok(())
    }

    pub fn is_authorized(&self, path: &Path) -> bool {
        let Ok(guard) = self.files.read() else {
            return false;
        };
        if guard.is_empty() {
            return false;
        }
        if guard.contains(path) {
            return true;
        }
        let canon = canonicalize_best_effort(path);
        if guard.contains(&canon) {
            return true;
        }
        if let Some(name) = canon.file_name().and_then(|n| n.to_str()) {
            if let Some(logical) = parse_icloud_placeholder(name) {
                let logical_path = canon.with_file_name(logical);
                if guard.contains(&logical_path) {
                    return true;
                }
            } else if let Some(placeholder) = icloud_placeholder_sibling(&canon) {
                if guard.contains(&placeholder) {
                    return true;
                }
            }
        }
        false
    }

    pub fn resolve_authorized_file(&self, requested: &str) -> Result<PathBuf, CommandError> {
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
        }
        let req_path = Path::new(trimmed);
        for comp in req_path.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(CommandError::new(
                    "PATH_TRAVERSAL",
                    format!("Parent directory traversal ('..') is forbidden: {trimmed}"),
                ));
            }
        }
        if !req_path.is_absolute() {
            return Err(CommandError::new(
                "PATH_OUTSIDE_VAULT",
                format!("Path is not an authorized external file: {trimmed}"),
            ));
        }
        let canon = canonicalize_best_effort(req_path);
        if self.is_authorized(&canon) {
            Ok(canon)
        } else {
            Err(CommandError::new(
                "PATH_OUTSIDE_VAULT",
                format!("Path is not in active vault or authorized external files: {trimmed}"),
            ))
        }
    }

    fn loose_assets_candidate_roots(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Ok(guard) = self.loose_assets_roots.read() {
            for root in guard.iter() {
                if let Ok(meta) = std_fs::symlink_metadata(root) {
                    if !meta.file_type().is_symlink() && meta.is_dir() {
                        if let Ok(canon) = std_fs::canonicalize(root) {
                            if !out.contains(&canon) {
                                out.push(canon);
                            }
                        }
                    }
                }
            }
        }
        let support_loose = crate::logging::app_support_dir().join("loose-assets");
        if let Ok(meta) = std_fs::symlink_metadata(&support_loose) {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                if let Ok(canon) = std_fs::canonicalize(&support_loose) {
                    if !out.contains(&canon) {
                        out.push(canon);
                    }
                }
            }
        }
        out
    }

    /// Returns `true` if `path` is a safe sibling media file inside an authorized
    /// external file's parent directory or inside `<app_data_dir>/loose-assets` /
    /// `<app_support_dir>/loose-assets`.
    pub fn is_safe_sibling_media(&self, path: &Path) -> bool {
        if !path.is_absolute() {
            return false;
        }
        for comp in path.components() {
            if matches!(comp, Component::ParentDir) {
                return false;
            }
        }
        if let Ok(raw_meta) = std_fs::symlink_metadata(path) {
            if raw_meta.file_type().is_symlink() || raw_meta.is_dir() {
                return false;
            }
        }
        let canon = canonicalize_best_effort(path);
        if let Ok(meta) = std_fs::symlink_metadata(&canon) {
            if meta.file_type().is_symlink() || meta.is_dir() {
                return false;
            }
        }
        let Some(file_name) = canon.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        let logical_name =
            parse_icloud_placeholder(file_name).unwrap_or_else(|| file_name.to_string());

        for loose_root in self.loose_assets_candidate_roots() {
            if has_safe_relative_components(&loose_root, &canon, true)
                && !is_markdown_name(&logical_name)
            {
                return true;
            }
        }

        if !is_safe_media_extension(&logical_name) {
            return false;
        }
        let Ok(guard) = self.files.read() else {
            return false;
        };
        for ext_file in guard.iter() {
            let Some(ext_parent) = ext_file.parent() else {
                continue;
            };
            if ext_parent.parent().is_none() {
                continue;
            }
            if has_safe_relative_components(ext_parent, &canon, true) {
                return true;
            }
        }
        false
    }

    pub fn resolve_authorized_media_path(&self, requested: &str) -> Result<PathBuf, CommandError> {
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
        }
        let req_path = Path::new(trimmed);
        for comp in req_path.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(CommandError::new(
                    "PATH_TRAVERSAL",
                    format!("Parent directory traversal ('..') is forbidden: {trimmed}"),
                ));
            }
        }
        if !req_path.is_absolute() {
            return Err(CommandError::new(
                "PATH_OUTSIDE_VAULT",
                format!("Media path is outside active vault: {trimmed}"),
            ));
        }
        if let Ok(raw_meta) = std_fs::symlink_metadata(req_path) {
            if raw_meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "INVALID_PATH",
                    format!("Cannot access symbolic link as media asset: {trimmed}"),
                ));
            }
        }
        if self.is_safe_sibling_media(req_path) {
            Ok(canonicalize_best_effort(req_path))
        } else {
            Err(CommandError::new(
                "PATH_OUTSIDE_VAULT",
                format!("Path is not an authorized media asset: {trimmed}"),
            ))
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileEntry {
    pub path: String,
    pub name: String,
    pub parent_dir: String,
    pub size_bytes: u64,
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultAssetEntry {
    pub path: String,
    pub rel_path: String,
    pub name: String,
    pub size_bytes: u64,
    pub modified_ms: Option<u64>,
    pub in_root_assets: bool,
}

enum ResolvedTarget {
    Vault {
        vault_root: PathBuf,
        target: PathBuf,
    },
    External {
        target: PathBuf,
    },
}

impl ResolvedTarget {
    fn target(&self) -> &Path {
        match self {
            Self::Vault { target, .. } | Self::External { target } => target,
        }
    }

    fn rel_path(&self) -> String {
        match self {
            Self::Vault { vault_root, target } => normalize_rel_path(vault_root, target),
            Self::External { target } => target
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| target.to_string_lossy().into_owned()),
        }
    }
}

fn resolve_vault_or_external_file(
    vault_root: Option<&Path>,
    external: &ExternalFileRegistry,
    requested: &str,
) -> Result<ResolvedTarget, CommandError> {
    if let Some(root) = vault_root {
        let canon_root = std_fs::canonicalize(root)
            .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
        match resolve_vault_path_canonical(&canon_root, requested, false) {
            Ok(target) => {
                return Ok(ResolvedTarget::Vault {
                    vault_root: canon_root,
                    target,
                });
            }
            Err(err) if err.code == "PATH_OUTSIDE_VAULT" => {
                return external
                    .resolve_authorized_file(requested)
                    .map(|target| ResolvedTarget::External { target })
                    .map_err(|_| err);
            }
            Err(err) => return Err(err),
        }
    }

    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
    }
    if !Path::new(trimmed).is_absolute() {
        return Err(CommandError::new(
            "NO_VAULT",
            "No vault directory is currently open",
        ));
    }
    external
        .resolve_authorized_file(trimmed)
        .map(|target| ResolvedTarget::External { target })
}

fn resolve_vault_or_external_media(
    vault_root: Option<&Path>,
    external: &ExternalFileRegistry,
    requested: &str,
    allow_authorized_md: bool,
) -> Result<ResolvedTarget, CommandError> {
    if let Some(root) = vault_root {
        let canon_root = std_fs::canonicalize(root)
            .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
        match resolve_vault_path_canonical(&canon_root, requested, false) {
            Ok(target) => {
                return Ok(ResolvedTarget::Vault {
                    vault_root: canon_root,
                    target,
                });
            }
            Err(err) if err.code == "PATH_OUTSIDE_VAULT" => {
                if allow_authorized_md {
                    if let Ok(target) = external.resolve_authorized_file(requested) {
                        return Ok(ResolvedTarget::External { target });
                    }
                }
                return match external.resolve_authorized_media_path(requested) {
                    Ok(target) => Ok(ResolvedTarget::External { target }),
                    Err(ext_err)
                        if matches!(ext_err.code.as_str(), "INVALID_PATH" | "PATH_TRAVERSAL") =>
                    {
                        Err(ext_err)
                    }
                    Err(_) => Err(err),
                };
            }
            Err(err) => return Err(err),
        }
    }

    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
    }
    if !Path::new(trimmed).is_absolute() {
        return Err(CommandError::new(
            "NO_VAULT",
            "No vault directory is currently open",
        ));
    }
    if allow_authorized_md {
        if let Ok(target) = external.resolve_authorized_file(trimmed) {
            return Ok(ResolvedTarget::External { target });
        }
    }
    external
        .resolve_authorized_media_path(trimmed)
        .map(|target| ResolvedTarget::External { target })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub root_path: String,
    pub name: String,
    pub is_icloud_drive: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSummary {
    pub path: String,
    pub root_path: String,
    pub name: String,
    pub exists: bool,
    pub is_icloud_drive: bool,
    pub git_status: Option<crate::git_sync::GitStatusInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntry {
    pub name: String,
    pub path: String,
    pub abs_path: String,
    pub is_dir: bool,
    pub is_markdown: bool,
    pub is_icloud_placeholder: bool,
    pub size: u64,
    pub modified_ms: Option<u64>,
    pub children: Vec<VaultEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDocument {
    pub path: String,
    pub rel_path: String,
    pub content: String,
    pub sha256: String,
    pub byte_len: usize,
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub path: String,
    pub rel_path: String,
    pub sha256: String,
    pub byte_len: usize,
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub path: String,
    pub rel_path: String,
    pub sha256: String,
    pub byte_len: usize,
    pub modified_ms: Option<u64>,
    pub is_icloud_placeholder: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub path: String,
    pub rel_path: String,
    pub file_name: String,
    pub line: usize,
    pub snippet: String,
}

fn deserialize_utf8_or_bytes<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct Utf8OrBytesVisitor;

    impl<'de> serde::de::Visitor<'de> for Utf8OrBytesVisitor {
        type Value = Vec<u8>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a UTF-8 string or an array of bytes")
        }

        fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(v.as_bytes().to_vec())
        }

        fn visit_string<E>(self, v: String) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(v.into_bytes())
        }

        fn visit_bytes<E>(self, v: &[u8]) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(v.to_vec())
        }

        fn visit_byte_buf<E>(self, v: Vec<u8>) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(v)
        }

        fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
        where
            A: serde::de::SeqAccess<'de>,
        {
            let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0));
            while let Some(byte) = seq.next_element::<u8>()? {
                out.push(byte);
            }
            Ok(out)
        }
    }

    deserializer.deserialize_any(Utf8OrBytesVisitor)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurgicalTextPatch {
    pub file_path: String,
    pub block_id: String,
    pub node_id: String,
    pub start_byte: usize,
    pub end_byte: usize,
    #[serde(deserialize_with = "deserialize_utf8_or_bytes")]
    pub expected_old_utf8: Vec<u8>,
    #[serde(deserialize_with = "deserialize_utf8_or_bytes")]
    pub new_utf8: Vec<u8>,
    #[serde(default)]
    pub expected_base_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurgicalPatchResult {
    pub path: String,
    pub rel_path: String,
    pub block_id: String,
    pub node_id: String,
    pub new_sha256: String,
    pub delta_bytes: isize,
    pub byte_len: usize,
    pub modified_ms: Option<u64>,
}

pub struct WriteMeta {
    pub sha256: String,
    pub byte_len: usize,
    pub modified_ms: Option<u64>,
}

/// Computes lowercase hex-encoded SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn system_time_to_ms(t: SystemTime) -> Option<u64> {
    t.duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
}

pub fn normalize_rel_path(vault_root: &Path, target: &Path) -> String {
    let rel = target.strip_prefix(vault_root).unwrap_or(target);
    rel.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Parses an evicted macOS iCloud placeholder filename like `.notes.md.icloud`
/// into its logical filename `notes.md`.
pub fn parse_icloud_placeholder(file_name: &str) -> Option<String> {
    if file_name.starts_with('.')
        && file_name.ends_with(".icloud")
        && file_name.len() > ".icloud".len() + 1
    {
        let inner = &file_name[1..file_name.len() - ".icloud".len()];
        if !inner.is_empty() {
            return Some(inner.to_string());
        }
    }
    None
}

pub fn is_markdown_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown") || lower.ends_with(".mdx")
}

pub fn should_skip_entry_name(name: &str) -> bool {
    matches!(
        name,
        ".git" | ".beread" | "node_modules" | ".DS_Store" | ".Trash" | "target"
    )
}

/// Resolves and sandboxes a requested path strictly inside an already-canonicalized
/// `canon_root`.
///
/// Rejects `..` traversal, symlink escapes, and access to `.beread` unless
/// `allow_beread` is explicitly enabled for internal snapshot storage.
fn resolve_vault_path_canonical(
    canon_root: &Path,
    requested: &str,
    allow_beread: bool,
) -> Result<PathBuf, CommandError> {
    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
    }

    let req_path = Path::new(trimmed);
    for comp in req_path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(CommandError::new(
                "PATH_TRAVERSAL",
                format!("Parent directory traversal ('..') is forbidden: {trimmed}"),
            ));
        }
    }

    let candidate = if req_path.is_absolute() {
        req_path.to_path_buf()
    } else {
        canon_root.join(req_path)
    };

    let resolved = if candidate.exists() {
        std_fs::canonicalize(&candidate)
            .map_err(|e| CommandError::io("Failed to canonicalize target path", e))?
    } else {
        // Walk up to the nearest existing ancestor and canonicalize it to
        // prevent symlink escapes through parent directories.
        let mut suffix_parts: Vec<std::ffi::OsString> = Vec::new();
        let mut cursor = candidate.as_path();
        while !cursor.exists() {
            let name = cursor.file_name().ok_or_else(|| {
                CommandError::new("INVALID_PATH", format!("Invalid path: {trimmed}"))
            })?;
            suffix_parts.push(name.to_os_string());
            cursor = cursor.parent().ok_or_else(|| {
                CommandError::new("INVALID_PATH", format!("Invalid path parent: {trimmed}"))
            })?;
        }
        let mut base = std_fs::canonicalize(cursor)
            .map_err(|e| CommandError::io("Failed to canonicalize ancestor path", e))?;
        for part in suffix_parts.into_iter().rev() {
            base.push(part);
        }
        base
    };

    if !resolved.starts_with(canon_root) {
        return Err(CommandError::new(
            "PATH_OUTSIDE_VAULT",
            format!("Path escapes active vault root: {trimmed}"),
        ));
    }

    if !allow_beread {
        if let Ok(rel) = resolved.strip_prefix(canon_root) {
            if let Some(Component::Normal(first)) = rel.components().next() {
                if first == ".beread" {
                    return Err(CommandError::new(
                        "RESTRICTED_PATH",
                        "Direct access to internal .beread metadata directory is forbidden",
                    ));
                }
            }
        }
    }

    Ok(resolved)
}

/// Resolves and sandboxes a requested path strictly inside `vault_root`.
///
/// Rejects `..` traversal, symlink escapes, and access to `.beread` unless
/// `allow_beread` is explicitly enabled for internal snapshot storage.
pub fn resolve_vault_path(
    vault_root: &Path,
    requested: &str,
    allow_beread: bool,
) -> Result<PathBuf, CommandError> {
    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
    }

    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;

    resolve_vault_path_canonical(&canon_root, trimmed, allow_beread)
}

/// Registers a self-write suppression token and atomically replaces `target`
/// via tempfile + fsync + atomic rename.
pub fn atomic_write_bytes(
    target: &Path,
    bytes: &[u8],
    suppression: &SuppressionRegistry,
) -> Result<WriteMeta, CommandError> {
    let parent = target.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Target file has no parent directory")
    })?;
    std_fs::create_dir_all(parent)
        .map_err(|e| CommandError::io("Failed to create parent directory", e))?;

    let canon_parent = std_fs::canonicalize(parent)
        .map_err(|e| CommandError::io("Failed to canonicalize parent directory", e))?;
    let file_name = target.file_name().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Target path has no file name")
    })?;
    let canon_target = canon_parent.join(file_name);

    let sha256 = sha256_hex(bytes);
    suppression.register(&canon_target, sha256.clone());

    let mut tmp = NamedTempFile::new_in(&canon_parent)
        .map_err(|e| CommandError::io("Failed to create temp file for atomic write", e))?;
    tmp.write_all(bytes)
        .map_err(|e| CommandError::io("Failed to write temporary file", e))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| CommandError::io("Failed to fsync temporary file", e))?;
    tmp.persist(&canon_target)
        .map_err(|e| CommandError::io("Failed to atomically replace target file", e.error))?;

    let modified_ms = std_fs::metadata(&canon_target)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(system_time_to_ms);

    Ok(WriteMeta {
        sha256,
        byte_len: bytes.len(),
        modified_ms,
    })
}

/// Applies a byte-range replacement after verifying the existing slice equals
/// `expected_old_utf8` and ensuring the resulting buffer remains valid UTF-8.
pub fn apply_surgical_patch_bytes(
    buf: &[u8],
    start_byte: usize,
    end_byte: usize,
    expected_old_utf8: &[u8],
    new_utf8: &[u8],
) -> Result<Vec<u8>, CommandError> {
    if start_byte > end_byte || end_byte > buf.len() {
        return Err(CommandError::new(
            "INVALID_BYTE_RANGE",
            format!(
                "Byte range [{start_byte}, {end_byte}) out of bounds for buffer length {}",
                buf.len()
            ),
        ));
    }

    let current_slice = &buf[start_byte..end_byte];
    if current_slice != expected_old_utf8 {
        return Err(CommandError::new(
            "PATCH_MISMATCH",
            "Target byte range no longer matches expected text; document may have changed on disk",
        ));
    }

    let mut out = Vec::with_capacity(buf.len() - (end_byte - start_byte) + new_utf8.len());
    out.extend_from_slice(&buf[..start_byte]);
    out.extend_from_slice(new_utf8);
    out.extend_from_slice(&buf[end_byte..]);

    if std::str::from_utf8(&out).is_err() {
        return Err(CommandError::new(
            "INVALID_UTF8",
            "Surgical patch would produce invalid UTF-8 output",
        ));
    }

    Ok(out)
}

fn build_vault_info(canon_root: &Path) -> VaultInfo {
    let root_path = canon_root.to_string_lossy().into_owned();
    let name = canon_root
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| root_path.clone());
    let is_icloud_drive = root_path.contains("com~apple~CloudDocs");
    VaultInfo {
        root_path,
        name,
        is_icloud_drive,
    }
}

const MAX_VAULT_TRAVERSAL_DEPTH: usize = 64;

fn read_dir_entries(vault_root: &Path, dir: &Path) -> Result<Vec<VaultEntry>, CommandError> {
    let mut active_dirs = std::collections::HashSet::new();
    if let Ok(canon_dir) = std_fs::canonicalize(dir) {
        active_dirs.insert(canon_dir);
    }
    read_dir_entries_inner(vault_root, dir, &mut active_dirs, 0)
}

fn read_dir_entries_inner(
    vault_root: &Path,
    dir: &Path,
    active_dirs: &mut std::collections::HashSet<PathBuf>,
    depth: usize,
) -> Result<Vec<VaultEntry>, CommandError> {
    if depth >= MAX_VAULT_TRAVERSAL_DEPTH {
        return Ok(Vec::new());
    }
    let read_dir = std_fs::read_dir(dir)
        .map_err(|e| CommandError::io("Failed to read vault directory", e))?;

    let mut entries = Vec::new();
    for item in read_dir {
        let entry = match item {
            Ok(e) => e,
            Err(_) => continue,
        };
        let raw_name = entry.file_name().to_string_lossy().into_owned();
        let icloud_logical_name = parse_icloud_placeholder(&raw_name);
        if should_skip_entry_name(&raw_name)
            || (raw_name.starts_with('.') && icloud_logical_name.is_none())
        {
            continue;
        }

        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() && raw_name.starts_with('.') {
            continue;
        }

        let entry_path = entry.path();
        let symlink_meta = match std_fs::symlink_metadata(&entry_path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let meta = if ft.is_symlink() || symlink_meta.file_type().is_symlink() {
            // Only follow symlinks that resolve inside the vault root.
            let Ok(canon) = std_fs::canonicalize(&entry_path) else {
                continue;
            };
            if !canon.starts_with(vault_root) {
                continue;
            }
            let Ok(target_meta) = std_fs::metadata(&canon) else {
                continue;
            };
            if target_meta.is_dir() {
                if active_dirs.contains(&canon) {
                    continue;
                }
            } else if !target_meta.is_file() {
                continue;
            }
            target_meta
        } else {
            symlink_meta
        };

        if meta.is_dir() {
            if raw_name.starts_with('.') {
                continue;
            }
            let Ok(canon_child) = std_fs::canonicalize(&entry_path) else {
                continue;
            };
            if !canon_child.starts_with(vault_root) || !active_dirs.insert(canon_child.clone()) {
                continue;
            }
            let children_res =
                read_dir_entries_inner(vault_root, &entry_path, active_dirs, depth + 1);
            active_dirs.remove(&canon_child);
            let children = children_res?;
            entries.push(VaultEntry {
                name: raw_name,
                path: normalize_rel_path(vault_root, &entry_path),
                abs_path: entry_path.to_string_lossy().into_owned(),
                is_dir: true,
                is_markdown: false,
                is_icloud_placeholder: false,
                size: 0,
                modified_ms: meta.modified().ok().and_then(system_time_to_ms),
                children,
            });
            continue;
        }

        if let Some(logical_name) = icloud_logical_name {
            let is_md = is_markdown_name(&logical_name);
            let logical_path = entry_path.with_file_name(&logical_name);
            entries.push(VaultEntry {
                name: logical_name,
                path: normalize_rel_path(vault_root, &logical_path),
                abs_path: entry_path.to_string_lossy().into_owned(),
                is_dir: false,
                is_markdown: is_md,
                is_icloud_placeholder: true,
                size: meta.len(),
                modified_ms: meta.modified().ok().and_then(system_time_to_ms),
                children: Vec::new(),
            });
            continue;
        }

        entries.push(VaultEntry {
            name: raw_name.clone(),
            path: normalize_rel_path(vault_root, &entry_path),
            abs_path: entry_path.to_string_lossy().into_owned(),
            is_dir: false,
            is_markdown: is_markdown_name(&raw_name),
            is_icloud_placeholder: false,
            size: meta.len(),
            modified_ms: meta.modified().ok().and_then(system_time_to_ms),
            children: Vec::new(),
        });
    }

    entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));

    Ok(entries)
}

#[tauri::command]
pub async fn open_vault(
    path: String,
    vault: State<'_, VaultState>,
    watcher: State<'_, WatcherManager>,
    suppression: State<'_, SuppressionRegistry>,
    app: AppHandle,
) -> Result<VaultInfo, CommandError> {
    let canon = run_blocking(move || {
        let canon = std_fs::canonicalize(&path).map_err(|e| {
            log::warn!("open_vault failed: canonicalize error: {e}");
            CommandError::io("Failed to open vault path", e)
        })?;
        if !canon.is_dir() {
            log::warn!("open_vault failed: target path is not a directory");
            return Err(CommandError::new(
                "NOT_A_DIRECTORY",
                format!("Vault path is not a directory: {path}"),
            ));
        }
        Ok(canon)
    })
    .await?;

    let prev_root = vault.try_get_root();
    if let Err(err) = vault.set_root(canon.clone()) {
        log::error!("open_vault failed to set vault root: {err}");
        return Err(err);
    }
    if let Err(err) = watcher.start(app, canon.clone(), suppression.inner().clone()) {
        log::error!("open_vault failed to start watcher: {err}");
        match prev_root {
            Some(old_root) => {
                let _ = vault.set_root(old_root);
            }
            None => {
                let _ = vault.clear_root();
            }
        }
        return Err(err);
    }
    let info = build_vault_info(&canon);
    log::info!(
        "Vault opened: name={}, icloud={}",
        info.name,
        info.is_icloud_drive
    );
    Ok(info)
}

#[tauri::command]
pub fn get_active_vault(vault: State<'_, VaultState>) -> Result<Option<VaultInfo>, CommandError> {
    Ok(vault.try_get_root().map(|root| build_vault_info(&root)))
}

const MAX_INSPECT_VAULTS: usize = 24;
const MAX_INSPECT_CONCURRENCY: usize = 4;

#[tauri::command]
pub async fn inspect_vaults(paths: Vec<String>) -> Result<Vec<VaultSummary>, CommandError> {
    let mut seen = std::collections::HashSet::new();
    let mut unique_paths = Vec::with_capacity(paths.len().min(MAX_INSPECT_VAULTS));
    for p in paths {
        if seen.insert(p.clone()) {
            unique_paths.push(p);
            if unique_paths.len() >= MAX_INSPECT_VAULTS {
                break;
            }
        }
    }

    let semaphore = Arc::new(Semaphore::new(MAX_INSPECT_CONCURRENCY));
    let mut handles = Vec::with_capacity(unique_paths.len());
    for p in unique_paths {
        let sem = Arc::clone(&semaphore);
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.map_err(|e| {
                CommandError::new(
                    "TASK_ERROR",
                    format!("Vault inspection semaphore closed: {e}"),
                )
            })?;
            let probe_path = p.clone();
            let canon_opt = tokio::task::spawn_blocking(move || {
                let candidate = PathBuf::from(&probe_path);
                if candidate.exists() && candidate.is_dir() {
                    std_fs::canonicalize(&candidate)
                        .ok()
                        .filter(|canon| canon.is_dir())
                } else {
                    None
                }
            })
            .await
            .ok()
            .flatten();

            let summary = if let Some(canon) = canon_opt {
                let info = build_vault_info(&canon);
                let git_status = crate::git_sync::git_status_in_root(&canon).await.ok();
                VaultSummary {
                    path: p,
                    root_path: info.root_path,
                    name: info.name,
                    exists: true,
                    is_icloud_drive: info.is_icloud_drive,
                    git_status,
                }
            } else {
                let name = Path::new(&p)
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| p.clone());
                let is_icloud_drive = p.contains("com~apple~CloudDocs");
                VaultSummary {
                    path: p.clone(),
                    root_path: p,
                    name,
                    exists: false,
                    is_icloud_drive,
                    git_status: None,
                }
            };
            Ok::<VaultSummary, CommandError>(summary)
        }));
    }

    let mut summaries = Vec::with_capacity(handles.len());
    for handle in handles {
        let summary = handle.await.map_err(|e| {
            CommandError::new("TASK_ERROR", format!("Vault inspection task failed: {e}"))
        })??;
        summaries.push(summary);
    }

    Ok(summaries)
}

fn register_external_files_internal(
    external: &ExternalFileRegistry,
    paths: &[String],
) -> Result<Vec<ExternalFileEntry>, CommandError> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();

    for raw in paths {
        let canon = match external.authorize(raw) {
            Ok(c) => c,
            Err(err) => {
                log::warn!("register_external_files skipped '{}': {}", raw.trim(), err);
                continue;
            }
        };
        if !seen.insert(canon.clone()) {
            continue;
        }
        let meta_target = if std_fs::symlink_metadata(&canon).is_ok() {
            canon.clone()
        } else if let Some(ph) = icloud_placeholder_sibling(&canon) {
            ph
        } else {
            canon.clone()
        };
        let meta = std_fs::metadata(&meta_target).ok();
        let raw_name = canon
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| canon.to_string_lossy().into_owned());
        let name = parse_icloud_placeholder(&raw_name).unwrap_or(raw_name);
        let parent_dir = canon
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        entries.push(ExternalFileEntry {
            path: canon.to_string_lossy().into_owned(),
            name,
            parent_dir,
            size_bytes: meta.as_ref().map(|m| m.len()).unwrap_or(0),
            modified_ms: meta
                .and_then(|m| m.modified().ok())
                .and_then(system_time_to_ms),
        });
    }

    Ok(entries)
}

#[tauri::command]
pub async fn register_external_files(
    paths: Vec<String>,
    external: State<'_, ExternalFileRegistry>,
) -> Result<Vec<ExternalFileEntry>, CommandError> {
    let external = external.inner().clone();
    run_blocking(move || register_external_files_internal(&external, &paths)).await
}

#[tauri::command]
pub fn unregister_external_file(
    path: String,
    external: State<'_, ExternalFileRegistry>,
) -> Result<(), CommandError> {
    external.unauthorize(&path)
}

fn sanitize_loose_asset_stem_and_ext(file_name: &str) -> (String, String) {
    let base = file_name
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or("")
        .trim();
    let (raw_stem, raw_ext) = split_file_stem_and_ext(base);

    let mut stem = String::new();
    let mut prev_dash = false;
    for ch in raw_stem.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            stem.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !stem.is_empty() {
            stem.push('-');
            prev_dash = true;
        }
        if stem.len() >= 48 {
            break;
        }
    }
    let stem = stem.trim_matches(|c| c == '-' || c == '_').to_string();
    let stem = if stem.is_empty() {
        "asset".to_string()
    } else {
        stem
    };

    let ext: String = raw_ext
        .strip_prefix('.')
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .map(|c| c.to_ascii_lowercase())
        .collect();

    (stem, ext)
}

fn ensure_non_symlink_dir(dir: &Path, label: &str) -> Result<(), CommandError> {
    match std_fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(CommandError::new(
                    "UNSAFE_ASSET_PATH",
                    format!("Refusing to use unsafe {label} directory"),
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std_fs::create_dir_all(dir)
                .map_err(|err| CommandError::io(&format!("Failed to create {label} directory"), err))?;
            let meta = std_fs::symlink_metadata(dir)
                .map_err(|err| CommandError::io(&format!("Failed to inspect {label} directory"), err))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(CommandError::new(
                    "UNSAFE_ASSET_PATH",
                    format!("Refusing to use unsafe {label} directory"),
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

fn allocate_unique_loose_asset_target(
    canon_dir: &Path,
    file_name: &str,
) -> Result<PathBuf, CommandError> {
    let (stem, ext) = sanitize_loose_asset_stem_and_ext(file_name);
    let ts = system_time_to_ms(SystemTime::now()).unwrap_or(0);

    for _ in 0..8 {
        let rand_hex = uuid::Uuid::new_v4().simple().to_string();
        let short_id = &rand_hex[..8];
        let unique_name = if ext.is_empty() {
            format!("{stem}-{ts}-{short_id}")
        } else {
            format!("{stem}-{ts}-{short_id}.{ext}")
        };
        let candidate = canon_dir.join(&unique_name);
        if candidate.parent() == Some(canon_dir) && std_fs::symlink_metadata(&candidate).is_err() {
            return Ok(candidate);
        }
    }

    Err(CommandError::new(
        "ALREADY_EXISTS",
        "Could not allocate unique filename for loose asset",
    ))
}

pub fn write_loose_asset_for_authorized_note(
    external: &ExternalFileRegistry,
    note_path: &str,
    file_name: &str,
    base64_data: &str,
    suppression: &SuppressionRegistry,
) -> Result<String, CommandError> {
    let bytes = decode_base64(base64_data, MAX_BINARY_ASSET_WRITE_BYTES)?;
    let canon_note = external.resolve_authorized_file(note_path)?;
    let parent = canon_note.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "External Markdown file has no parent directory")
    })?;
    if parent.parent().is_none() {
        return Err(CommandError::new(
            "UNSAFE_ASSET_PATH",
            "Refusing to create assets folder directly under filesystem root",
        ));
    }
    ensure_non_symlink_dir(parent, "external note parent")?;
    let sibling_assets = parent.join("assets");
    ensure_non_symlink_dir(&sibling_assets, "sibling assets")?;
    let canon_assets_dir = std_fs::canonicalize(&sibling_assets)
        .map_err(|e| CommandError::io("Failed to canonicalize sibling assets directory", e))?;

    let target = allocate_unique_loose_asset_target(&canon_assets_dir, file_name)?;
    let vault_read = vault_read_guard();
    let _write_guard = acquire_file_write_guard(vault_read, &target);
    let _meta = atomic_write_bytes(&target, &bytes, suppression)?;
    let final_path = std_fs::canonicalize(&target).unwrap_or(target);
    Ok(final_path.to_string_lossy().into_owned())
}

pub fn write_loose_asset_in_dir(
    app_data_dir: &Path,
    file_name: &str,
    base64_data: &str,
    suppression: &SuppressionRegistry,
) -> Result<String, CommandError> {
    let bytes = decode_base64(base64_data, MAX_BINARY_ASSET_WRITE_BYTES)?;

    ensure_non_symlink_dir(app_data_dir, "app data")?;
    let loose_dir = app_data_dir.join("loose-assets");
    ensure_non_symlink_dir(&loose_dir, "loose-assets")?;
    let canon_loose_dir = std_fs::canonicalize(&loose_dir)
        .map_err(|e| CommandError::io("Failed to canonicalize loose-assets directory", e))?;

    let target = allocate_unique_loose_asset_target(&canon_loose_dir, file_name)?;

    let vault_read = vault_read_guard();
    let _write_guard = acquire_file_write_guard(vault_read, &target);
    let _meta = atomic_write_bytes(&target, &bytes, suppression)?;
    let final_path = std_fs::canonicalize(&target).unwrap_or(target);
    Ok(final_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn write_loose_asset(
    app: AppHandle,
    file_name: String,
    base64_data: String,
    note_path: Option<String>,
    external: State<'_, ExternalFileRegistry>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<String, CommandError> {
    let app_data_dir = resolve_app_data_dir(&app);
    let external = external.inner().clone();
    external.register_loose_assets_root(app_data_dir.join("loose-assets"));
    let suppression = suppression.inner().clone();
    run_blocking(move || {
        if let Some(ref np) = note_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            match write_loose_asset_for_authorized_note(
                &external,
                np,
                &file_name,
                &base64_data,
                &suppression,
            ) {
                Ok(saved) => return Ok(saved),
                Err(err)
                    if matches!(
                        err.code.as_str(),
                        "INVALID_BASE64" | "PAYLOAD_TOO_LARGE" | "PATH_TRAVERSAL"
                    ) =>
                {
                    return Err(err);
                }
                Err(err) => {
                    log::warn!(
                        "write_loose_asset falling back to app_data loose-assets after sibling write error: {err}"
                    );
                }
            }
        }
        write_loose_asset_in_dir(&app_data_dir, &file_name, &base64_data, &suppression)
    })
    .await
}

fn collect_vault_assets_inner(
    canon_root: &Path,
    dir: &Path,
    out: &mut Vec<VaultAssetEntry>,
    depth: usize,
) -> Result<(), CommandError> {
    if depth >= MAX_VAULT_TRAVERSAL_DEPTH || out.len() >= MAX_VAULT_ASSETS {
        return Ok(());
    }
    let read_dir = std_fs::read_dir(dir)
        .map_err(|e| CommandError::io("Failed to read vault directory for assets", e))?;

    for item in read_dir {
        if out.len() >= MAX_VAULT_ASSETS {
            break;
        }
        let entry = match item {
            Ok(e) => e,
            Err(_) => continue,
        };
        let raw_name = entry.file_name().to_string_lossy().into_owned();
        if should_skip_entry_name(&raw_name) || raw_name.starts_with('.') {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let entry_path = entry.path();
        let Ok(meta) = std_fs::symlink_metadata(&entry_path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_vault_assets_inner(canon_root, &entry_path, out, depth + 1)?;
        } else if meta.is_file() {
            if is_markdown_name(&raw_name) || !is_safe_media_extension(&raw_name) {
                continue;
            }
            let rel_path = normalize_rel_path(canon_root, &entry_path);
            let in_root_assets = rel_path.starts_with("assets/");
            out.push(VaultAssetEntry {
                path: entry_path.to_string_lossy().into_owned(),
                rel_path,
                name: raw_name,
                size_bytes: meta.len(),
                modified_ms: meta.modified().ok().and_then(system_time_to_ms),
                in_root_assets,
            });
        }
    }
    Ok(())
}

pub fn list_vault_assets_in_root(vault_root: &Path) -> Result<Vec<VaultAssetEntry>, CommandError> {
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let mut assets = Vec::new();
    collect_vault_assets_inner(&canon_root, &canon_root, &mut assets, 0)?;
    assets.sort_by(|a, b| {
        a.rel_path
            .to_lowercase()
            .cmp(&b.rel_path.to_lowercase())
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    Ok(assets)
}

#[tauri::command]
pub async fn list_vault_assets(
    vault: State<'_, VaultState>,
) -> Result<Vec<VaultAssetEntry>, CommandError> {
    let root = vault.get_root()?;
    run_blocking(move || list_vault_assets_in_root(&root)).await
}

#[tauri::command]
pub async fn list_vault_tree(vault: State<'_, VaultState>) -> Result<Vec<VaultEntry>, CommandError> {
    let root = vault.get_root()?;
    run_blocking(move || read_dir_entries(&root, &root)).await
}

fn read_vault_file_internal(
    vault_root: Option<&Path>,
    external: &ExternalFileRegistry,
    path: &str,
) -> Result<FileDocument, CommandError> {
    let resolved = resolve_vault_or_external_file(vault_root, external, path)?;
    let target = resolved.target();

    if let Some(name) = target.file_name().and_then(|n| n.to_str()) {
        if parse_icloud_placeholder(name).is_some() {
            return Err(CommandError::new(
                "ICLOUD_PLACEHOLDER",
                "File is an undownloaded iCloud placeholder; download via Finder/iCloud first",
            ));
        }
    }

    let mut file =
        std_fs::File::open(target).map_err(|e| CommandError::io("Failed to read file", e))?;
    let meta = file.metadata().ok();
    let capacity = meta
        .as_ref()
        .and_then(|m| usize::try_from(m.len()).ok())
        .unwrap_or(0);
    let mut bytes = Vec::with_capacity(capacity);
    file.read_to_end(&mut bytes)
        .map_err(|e| CommandError::io("Failed to read file", e))?;
    let modified_ms = meta
        .and_then(|m| m.modified().ok())
        .and_then(system_time_to_ms);
    let sha256 = sha256_hex(&bytes);
    let byte_len = bytes.len();
    let content = String::from_utf8(bytes)
        .map_err(|_| CommandError::new("INVALID_UTF8", "File is not valid UTF-8 text"))?;

    Ok(FileDocument {
        path: target.to_string_lossy().into_owned(),
        rel_path: resolved.rel_path(),
        content,
        sha256,
        byte_len,
        modified_ms,
    })
}

#[tauri::command]
pub async fn read_vault_file(
    path: String,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
) -> Result<FileDocument, CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    run_blocking(move || read_vault_file_internal(root.as_deref(), &external, &path)).await
}

fn write_vault_file_internal(
    vault_root: Option<&Path>,
    external: &ExternalFileRegistry,
    path: &str,
    content: &str,
    expected_sha256: Option<String>,
    suppression: &SuppressionRegistry,
) -> Result<WriteResult, CommandError> {
    let vault_read = vault_read_guard();
    let resolved = resolve_vault_or_external_file(vault_root, external, path)?;
    let target = resolved.target();
    let rel_path = resolved.rel_path();
    let _write_guard = acquire_file_write_guard(vault_read, target);

    if let Some(expected) = expected_sha256 {
        if target.exists() {
            let current = std_fs::read(target)
                .map_err(|e| CommandError::io("Failed to read existing file", e))?;
            let current_sha = sha256_hex(&current);
            if current_sha != expected {
                log::warn!(
                    "Write conflict (CONFLICT) on '{}': file changed on disk since last read",
                    rel_path
                );
                return Err(CommandError::new(
                    "CONFLICT",
                    "File changed on disk since last read; refusing to overwrite",
                ));
            }
        }
    }

    let meta = atomic_write_bytes(target, content.as_bytes(), suppression)?;
    Ok(WriteResult {
        path: target.to_string_lossy().into_owned(),
        rel_path,
        sha256: meta.sha256,
        byte_len: meta.byte_len,
        modified_ms: meta.modified_ms,
    })
}

#[tauri::command]
pub async fn write_vault_file(
    path: String,
    content: String,
    expected_sha256: Option<String>,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<WriteResult, CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    let suppression = suppression.inner().clone();
    run_blocking(move || {
        write_vault_file_internal(
            root.as_deref(),
            &external,
            &path,
            &content,
            expected_sha256,
            &suppression,
        )
    })
    .await
}

fn surgical_patch_file_internal(
    vault_root: Option<&Path>,
    external: &ExternalFileRegistry,
    patch: SurgicalTextPatch,
    suppression: &SuppressionRegistry,
) -> Result<SurgicalPatchResult, CommandError> {
    let vault_read = vault_read_guard();
    let resolved = resolve_vault_or_external_file(vault_root, external, &patch.file_path)?;
    let target = resolved.target();
    let rel_path = resolved.rel_path();
    let _write_guard = acquire_file_write_guard(vault_read, target);

    let bytes = std_fs::read(target)
        .map_err(|e| CommandError::io("Failed to read file for surgical patch", e))?;

    if let Some(expected_base) = &patch.expected_base_sha256 {
        let actual_base = sha256_hex(&bytes);
        if &actual_base != expected_base {
            log::warn!(
                "Surgical patch conflict (CONFLICT) on '{}' (block={})",
                rel_path,
                patch.block_id
            );
            return Err(CommandError::new(
                "CONFLICT",
                "Base file hash mismatch; document modified externally before patch",
            ));
        }
    }

    let patched = apply_surgical_patch_bytes(
        &bytes,
        patch.start_byte,
        patch.end_byte,
        &patch.expected_old_utf8,
        &patch.new_utf8,
    )
    .map_err(|err| {
        log::warn!(
            "Surgical patch failed ({}) on '{}' (block={})",
            err.code,
            rel_path,
            patch.block_id
        );
        err
    })?;

    let delta_bytes =
        patch.new_utf8.len() as isize - (patch.end_byte - patch.start_byte) as isize;
    let meta = atomic_write_bytes(target, &patched, suppression)?;

    Ok(SurgicalPatchResult {
        path: target.to_string_lossy().into_owned(),
        rel_path,
        block_id: patch.block_id,
        node_id: patch.node_id,
        new_sha256: meta.sha256,
        delta_bytes,
        byte_len: meta.byte_len,
        modified_ms: meta.modified_ms,
    })
}

#[tauri::command]
pub async fn surgical_patch_file(
    patch: SurgicalTextPatch,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<SurgicalPatchResult, CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    let suppression = suppression.inner().clone();
    run_blocking(move || {
        surgical_patch_file_internal(root.as_deref(), &external, patch, &suppression)
    })
    .await
}

#[tauri::command]
pub async fn create_vault_file(
    path: String,
    content: Option<String>,
    vault: State<'_, VaultState>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<WriteResult, CommandError> {
    let root = vault.get_root()?;
    let suppression = suppression.inner().clone();
    run_blocking(move || {
        let vault_read = vault_read_guard();
        let target = resolve_vault_path_canonical(&root, &path, false)?;
        let _write_guard = acquire_file_write_guard(vault_read, &target);
        if target.exists() {
            return Err(CommandError::new(
                "ALREADY_EXISTS",
                format!("File already exists: {path}"),
            ));
        }

        let body = content.unwrap_or_default();
        let meta = atomic_write_bytes(&target, body.as_bytes(), &suppression)?;
        Ok(WriteResult {
            path: target.to_string_lossy().into_owned(),
            rel_path: normalize_rel_path(&root, &target),
            sha256: meta.sha256,
            byte_len: meta.byte_len,
            modified_ms: meta.modified_ms,
        })
    })
    .await
}

const MAX_SEARCH_MATCHES: usize = 80;
const SEARCH_SNIPPET_MAX_CHARS: usize = 160;
const MAX_BINARY_ASSET_BYTES: usize = 256 * 1024 * 1024;
const MAX_BINARY_ASSET_WRITE_BYTES: usize = 256 * 1024 * 1024;
const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Pure-Rust standard RFC 4648 base64 encoder.
pub fn encode_base64(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let out_len = bytes.len().div_ceil(3) * 4;
    let mut out = String::with_capacity(out_len);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };

        out.push(BASE64_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(BASE64_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_base64_val(byte: u8) -> Result<u8, CommandError> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(CommandError::new(
            "INVALID_BASE64",
            format!("Invalid base64 character: 0x{byte:02x}"),
        )),
    }
}

/// Pure-Rust standard RFC 4648 base64 decoder that skips ASCII whitespace on
/// the fly without allocating an intermediate copy, validates structure/padding,
/// and enforces a decoded byte size limit.
pub fn decode_base64(input: &str, max_bytes: usize) -> Result<Vec<u8>, CommandError> {
    let bytes = input.as_bytes();
    let mut non_ws_len = 0usize;
    let mut prev = 0u8;
    let mut last = 0u8;
    for &b in bytes {
        if !b.is_ascii_whitespace() {
            non_ws_len += 1;
            prev = last;
            last = b;
        }
    }

    if non_ws_len == 0 {
        return Ok(Vec::new());
    }
    if non_ws_len % 4 != 0 {
        return Err(CommandError::new(
            "INVALID_BASE64",
            "Base64 payload length must be a multiple of 4",
        ));
    }

    let pad = if last == b'=' {
        if prev == b'=' { 2 } else { 1 }
    } else {
        0
    };
    let decoded_len = (non_ws_len / 4) * 3 - pad;
    if decoded_len > max_bytes {
        return Err(CommandError::new(
            "PAYLOAD_TOO_LARGE",
            format!("Binary payload exceeds maximum size of {max_bytes} bytes"),
        ));
    }

    let mut out = Vec::with_capacity(decoded_len);
    let num_chunks = non_ws_len / 4;
    let mut chunk = [0u8; 4];
    let mut chunk_len = 0usize;
    let mut chunk_idx = 0usize;

    for &b in bytes {
        if b.is_ascii_whitespace() {
            continue;
        }
        chunk[chunk_len] = b;
        chunk_len += 1;
        if chunk_len < 4 {
            continue;
        }
        chunk_len = 0;

        let is_last = chunk_idx + 1 == num_chunks;
        chunk_idx += 1;
        let v0 = decode_base64_val(chunk[0])?;
        let v1 = decode_base64_val(chunk[1])?;

        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err(CommandError::new(
                    "INVALID_BASE64",
                    "Invalid base64 padding",
                ));
            }
            out.push((v0 << 2) | (v1 >> 4));
        } else {
            let v2 = decode_base64_val(chunk[2])?;
            if chunk[3] == b'=' {
                if !is_last {
                    return Err(CommandError::new(
                        "INVALID_BASE64",
                        "Invalid base64 padding",
                    ));
                }
                out.push((v0 << 2) | (v1 >> 4));
                out.push(((v1 & 0x0f) << 4) | (v2 >> 2));
            } else {
                let v3 = decode_base64_val(chunk[3])?;
                out.push((v0 << 2) | (v1 >> 4));
                out.push(((v1 & 0x0f) << 4) | (v2 >> 2));
                out.push(((v2 & 0x03) << 6) | v3);
            }
        }
    }

    Ok(out)
}

pub fn write_vault_binary_file_internal(
    vault_root: &Path,
    rel_path: &str,
    data_base64: &str,
    suppression: &SuppressionRegistry,
) -> Result<String, CommandError> {
    let bytes = decode_base64(data_base64, MAX_BINARY_ASSET_WRITE_BYTES)?;
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let vault_read = vault_read_guard();
    let target = resolve_vault_path_canonical(&canon_root, rel_path, false)?;
    let _write_guard = acquire_file_write_guard(vault_read, &target);
    if target == canon_root {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot write binary file at vault root",
        ));
    }
    if target.is_dir() {
        return Err(CommandError::new(
            "IS_A_DIRECTORY",
            format!("Target path is a directory: {rel_path}"),
        ));
    }
    if std_fs::symlink_metadata(&target).is_ok() {
        return Err(CommandError::new(
            "ALREADY_EXISTS",
            format!("Asset already exists: {rel_path}"),
        ));
    }

    let _meta = atomic_write_bytes(&target, &bytes, suppression)?;
    let final_path = std_fs::canonicalize(&target).unwrap_or(target);
    Ok(final_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn write_vault_binary_file(
    rel_path: String,
    data_base64: String,
    vault: State<'_, VaultState>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<String, CommandError> {
    let root = vault.get_root()?;
    let suppression = suppression.inner().clone();
    run_blocking(move || write_vault_binary_file_internal(&root, &rel_path, &data_base64, &suppression))
        .await
}

fn read_binary_base64_from_resolved(
    resolved: &ResolvedTarget,
    path: &str,
) -> Result<String, CommandError> {
    let target = resolved.target();
    if let ResolvedTarget::Vault { ref vault_root, .. } = resolved {
        if target == vault_root.as_path() {
            return Err(CommandError::new(
                "IS_A_DIRECTORY",
                "Cannot read vault root directory as binary file",
            ));
        }
    }

    if let Some(name) = target.file_name().and_then(|n| n.to_str()) {
        if parse_icloud_placeholder(name).is_some() {
            return Err(CommandError::new(
                "ICLOUD_PLACEHOLDER",
                "File is an undownloaded iCloud placeholder; download via Finder/iCloud first",
            ));
        }
    }
    if icloud_placeholder_sibling(target).is_some() {
        return Err(CommandError::new(
            "ICLOUD_PLACEHOLDER",
            "File is an undownloaded iCloud placeholder; download via Finder/iCloud first",
        ));
    }

    let raw_candidate = {
        let p = Path::new(path.trim());
        if p.is_absolute() {
            p.to_path_buf()
        } else if let ResolvedTarget::Vault { ref vault_root, .. } = resolved {
            vault_root.join(p)
        } else {
            p.to_path_buf()
        }
    };
    if let Ok(raw_meta) = std_fs::symlink_metadata(&raw_candidate) {
        if raw_meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "INVALID_PATH",
                format!("Cannot read symbolic link as binary asset: {path}"),
            ));
        }
    }

    let meta = match std_fs::symlink_metadata(target) {
        Ok(m) => m,
        Err(_) => {
            return Err(CommandError::new(
                "NOT_FOUND",
                format!("Binary asset not found: {path}"),
            ));
        }
    };
    if meta.file_type().is_symlink() {
        return Err(CommandError::new(
            "INVALID_PATH",
            format!("Cannot read symbolic link as binary asset: {path}"),
        ));
    }
    if meta.is_dir() {
        return Err(CommandError::new(
            "IS_A_DIRECTORY",
            format!("Target path is a directory: {path}"),
        ));
    }
    if meta.len() > MAX_BINARY_ASSET_BYTES as u64 {
        return Err(CommandError::new(
            "PAYLOAD_TOO_LARGE",
            format!("Binary asset exceeds maximum size of {MAX_BINARY_ASSET_BYTES} bytes"),
        ));
    }

    let bytes = std_fs::read(target)
        .map_err(|e| CommandError::io("Failed to read binary asset", e))?;
    if bytes.len() > MAX_BINARY_ASSET_BYTES {
        return Err(CommandError::new(
            "PAYLOAD_TOO_LARGE",
            format!("Binary asset exceeds maximum size of {MAX_BINARY_ASSET_BYTES} bytes"),
        ));
    }
    Ok(encode_base64(&bytes))
}

#[allow(dead_code)]
pub fn read_vault_binary_base64_internal(
    vault_root: &Path,
    path: &str,
) -> Result<String, CommandError> {
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let target = resolve_vault_path_canonical(&canon_root, path, false)?;
    let resolved = ResolvedTarget::Vault {
        vault_root: canon_root,
        target,
    };
    read_binary_base64_from_resolved(&resolved, path)
}

fn read_vault_binary_base64_with_external(
    vault_root: Option<&Path>,
    external: &ExternalFileRegistry,
    path: &str,
) -> Result<String, CommandError> {
    let resolved = resolve_vault_or_external_media(vault_root, external, path, false)?;
    read_binary_base64_from_resolved(&resolved, path)
}

#[tauri::command]
pub async fn read_vault_binary_base64(
    path: String,
    app: AppHandle,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
) -> Result<String, CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    external.register_loose_assets_root(resolve_app_data_dir(&app).join("loose-assets"));
    run_blocking(move || read_vault_binary_base64_with_external(root.as_deref(), &external, &path))
        .await
}

/// Coordinates vault-wide mutations (rename/delete/duplicate/snapshot revert & reject)
/// against per-file writes.
///
/// Lock ordering is strictly `VAULT_WRITE_LOCK.read()` -> `FILE_WRITE_STRIPES[idx].lock()`.
/// Vault-wide operations take `VAULT_WRITE_LOCK.write()` exclusively and never lock any
/// stripe, guaranteeing deadlock freedom while allowing concurrent single-file writes to
/// distinct paths.
const FILE_WRITE_LOCK_STRIPES: usize = 64;
const NEW_STRIPE_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

static VAULT_WRITE_LOCK: std::sync::RwLock<()> = std::sync::RwLock::new(());
static FILE_WRITE_STRIPES: [std::sync::Mutex<()>; FILE_WRITE_LOCK_STRIPES] =
    [NEW_STRIPE_MUTEX; FILE_WRITE_LOCK_STRIPES];

pub(crate) fn vault_write_guard() -> std::sync::RwLockWriteGuard<'static, ()> {
    VAULT_WRITE_LOCK.write().unwrap_or_else(|e| e.into_inner())
}

fn vault_read_guard() -> std::sync::RwLockReadGuard<'static, ()> {
    VAULT_WRITE_LOCK.read().unwrap_or_else(|e| e.into_inner())
}

struct FileWriteGuard {
    // Field drop order is declaration order: release stripe before shared vault lock.
    _stripe: std::sync::MutexGuard<'static, ()>,
    _vault_read: std::sync::RwLockReadGuard<'static, ()>,
}

fn stripe_index_for_path(path: &Path) -> usize {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut hasher);
    (hasher.finish() as usize) % FILE_WRITE_LOCK_STRIPES
}

fn acquire_file_write_guard(
    vault_read: std::sync::RwLockReadGuard<'static, ()>,
    canonical_target: &Path,
) -> FileWriteGuard {
    let idx = stripe_index_for_path(canonical_target);
    let stripe = FILE_WRITE_STRIPES[idx]
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    FileWriteGuard {
        _stripe: stripe,
        _vault_read: vault_read,
    }
}

async fn run_blocking<F, T>(f: F) -> Result<T, CommandError>
where
    F: FnOnce() -> Result<T, CommandError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("Blocking filesystem task failed: {e}")))?
}

fn icloud_placeholder_sibling(target: &Path) -> Option<PathBuf> {
    let parent = target.parent()?;
    let name = target.file_name()?.to_str()?;
    let placeholder = parent.join(format!(".{name}.icloud"));
    if std_fs::symlink_metadata(&placeholder).is_ok() {
        Some(placeholder)
    } else {
        None
    }
}

fn stat_vault_file_internal(
    vault_root: Option<&Path>,
    external: &ExternalFileRegistry,
    path: &str,
) -> Result<Option<FileStat>, CommandError> {
    let resolved = resolve_vault_or_external_file(vault_root, external, path)?;
    let target = resolved.target().to_path_buf();

    let (actual_target, is_icloud_placeholder) = if std_fs::symlink_metadata(&target).is_ok() {
        let is_ph = target
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(parse_icloud_placeholder)
            .is_some();
        (target, is_ph)
    } else if let Some(placeholder) = icloud_placeholder_sibling(&target) {
        (placeholder, true)
    } else {
        return Ok(None);
    };

    let meta = std_fs::metadata(&actual_target)
        .map_err(|e| CommandError::io("Failed to stat file", e))?;
    if meta.is_dir() {
        return Ok(None);
    }

    let rel_path = match &resolved {
        ResolvedTarget::Vault { vault_root, .. } => normalize_rel_path(vault_root, &actual_target),
        ResolvedTarget::External { .. } => actual_target
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| actual_target.to_string_lossy().into_owned()),
    };

    let modified_ms = meta.modified().ok().and_then(system_time_to_ms);
    if is_icloud_placeholder {
        return Ok(Some(FileStat {
            path: actual_target.to_string_lossy().into_owned(),
            rel_path,
            sha256: String::new(),
            byte_len: 0,
            modified_ms,
            is_icloud_placeholder: true,
        }));
    }

    let bytes = std_fs::read(&actual_target)
        .map_err(|e| CommandError::io("Failed to read file", e))?;

    Ok(Some(FileStat {
        path: actual_target.to_string_lossy().into_owned(),
        rel_path,
        sha256: sha256_hex(&bytes),
        byte_len: bytes.len(),
        modified_ms,
        is_icloud_placeholder: false,
    }))
}

#[tauri::command]
pub async fn stat_vault_file(
    path: String,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
) -> Result<Option<FileStat>, CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    run_blocking(move || stat_vault_file_internal(root.as_deref(), &external, &path)).await
}

pub fn create_vault_folder_internal(vault_root: &Path, rel_path: &str) -> Result<(), CommandError> {
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let target = resolve_vault_path_canonical(&canon_root, rel_path, false)?;
    if target == canon_root {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot create folder at vault root",
        ));
    }
    if std_fs::symlink_metadata(&target).is_ok() {
        return Err(CommandError::new(
            "ALREADY_EXISTS",
            format!("Entry already exists: {rel_path}"),
        ));
    }
    std_fs::create_dir_all(&target)
        .map_err(|e| CommandError::io("Failed to create vault folder", e))?;
    Ok(())
}

#[tauri::command]
pub async fn create_vault_folder(
    rel_path: String,
    vault: State<'_, VaultState>,
) -> Result<(), CommandError> {
    let root = vault.get_root()?;
    run_blocking(move || create_vault_folder_internal(&root, &rel_path)).await
}

#[cfg(test)]
pub fn rename_vault_entry_internal(
    vault_root: &Path,
    from_path: &str,
    to_path: &str,
) -> Result<String, CommandError> {
    rename_vault_entry_with_snapshots(vault_root, from_path, to_path, None)
}

pub fn rename_vault_entry_with_snapshots(
    vault_root: &Path,
    from_path: &str,
    to_path: &str,
    snapshots: Option<&crate::snapshots::SnapshotStore>,
) -> Result<String, CommandError> {
    let _write_guard = vault_write_guard();
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let src = resolve_vault_path_canonical(&canon_root, from_path, false)?;
    if src == canon_root {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot rename vault root directory",
        ));
    }
    if std_fs::symlink_metadata(&src).is_err() {
        return Err(CommandError::new(
            "NOT_FOUND",
            format!("Source entry not found: {from_path}"),
        ));
    }

    let dst = resolve_vault_path_canonical(&canon_root, to_path, false)?;
    if dst == canon_root {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Target path cannot be vault root directory",
        ));
    }

    if src.is_dir() && dst != src && dst.starts_with(&src) {
        return Err(CommandError::new(
            "INVALID_MOVE",
            "Cannot move a folder into itself or a subfolder",
        ));
    }

    let actual_dst = if std_fs::symlink_metadata(&dst).is_ok() {
        if src == dst {
            let req_name = Path::new(to_path.trim()).file_name().ok_or_else(|| {
                CommandError::new("INVALID_PATH", "Target path has no file name")
            })?;
            if src.file_name() == Some(req_name) {
                return Ok(src.to_string_lossy().into_owned());
            }
            dst.with_file_name(req_name)
        } else {
            return Err(CommandError::new(
                "ALREADY_EXISTS",
                format!("Destination already exists: {to_path}"),
            ));
        }
    } else {
        dst
    };

    if let Some(parent) = actual_dst.parent() {
        let mut cursor = parent;
        while cursor != canon_root {
            if std_fs::symlink_metadata(cursor).is_ok() {
                if !cursor.is_dir() {
                    return Err(CommandError::new(
                        "NOT_A_DIRECTORY",
                        format!(
                            "Destination parent is not a directory: {}",
                            parent.to_string_lossy()
                        ),
                    ));
                }
                break;
            }
            match cursor.parent() {
                Some(p) => cursor = p,
                None => break,
            }
        }
        std_fs::create_dir_all(parent)
            .map_err(|e| CommandError::io("Failed to create destination directory", e))?;
    }

    std_fs::rename(&src, &actual_dst)
        .map_err(|e| CommandError::io("Failed to rename vault entry", e))?;

    let final_path = std_fs::canonicalize(&actual_dst).unwrap_or(actual_dst);
    if let Some(store) = snapshots {
        store.remap_entry_paths(&canon_root, &src, &final_path);
    }
    Ok(final_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn rename_vault_entry(
    from_path: String,
    to_path: String,
    vault: State<'_, VaultState>,
    snapshots: State<'_, crate::snapshots::SnapshotStore>,
) -> Result<String, CommandError> {
    let root = vault.get_root()?;
    let store = snapshots.inner().clone();
    let res = run_blocking(move || {
        rename_vault_entry_with_snapshots(&root, &from_path, &to_path, Some(&store))
    })
    .await;
    if let Err(ref err) = res {
        log::warn!("rename_vault_entry failed: {err}");
    }
    res
}

fn split_file_stem_and_ext(file_name: &str) -> (&str, &str) {
    if let Some(dot_idx) = file_name.rfind('.') {
        if dot_idx > 0 && dot_idx + 1 < file_name.len() {
            return (&file_name[..dot_idx], &file_name[dot_idx..]);
        }
    }
    (file_name, "")
}

fn strip_duplicate_suffix(stem: &str) -> &str {
    if let Some(base) = stem.strip_suffix(" 副本") {
        if !base.is_empty() {
            return base;
        }
    }
    if let Some(idx) = stem.rfind(" 副本 ") {
        let base = &stem[..idx];
        let num_part = &stem[idx + " 副本 ".len()..];
        if !base.is_empty()
            && !num_part.is_empty()
            && num_part.bytes().all(|b| b.is_ascii_digit())
        {
            return base;
        }
    }
    stem
}

pub fn duplicate_vault_file_internal(
    vault_root: &Path,
    path: &str,
    suppression: &SuppressionRegistry,
) -> Result<WriteResult, CommandError> {
    let _write_guard = vault_write_guard();
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let src = resolve_vault_path_canonical(&canon_root, path, false)?;
    if src == canon_root {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot duplicate vault root directory",
        ));
    }

    if let Some(name) = src.file_name().and_then(|n| n.to_str()) {
        if parse_icloud_placeholder(name).is_some() {
            return Err(CommandError::new(
                "ICLOUD_PLACEHOLDER",
                "File is an undownloaded iCloud placeholder; download via Finder/iCloud first",
            ));
        }
    }
    if icloud_placeholder_sibling(&src).is_some() {
        return Err(CommandError::new(
            "ICLOUD_PLACEHOLDER",
            "File is an undownloaded iCloud placeholder; download via Finder/iCloud first",
        ));
    }

    let raw_candidate = {
        let p = Path::new(path.trim());
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            canon_root.join(p)
        }
    };
    if let Ok(raw_meta) = std_fs::symlink_metadata(&raw_candidate) {
        if raw_meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "INVALID_PATH",
                format!("Cannot duplicate symbolic link: {path}"),
            ));
        }
    }

    let meta = match std_fs::symlink_metadata(&src) {
        Ok(m) => m,
        Err(_) => {
            return Err(CommandError::new(
                "NOT_FOUND",
                format!("Source file not found: {path}"),
            ));
        }
    };
    if meta.file_type().is_symlink() {
        return Err(CommandError::new(
            "INVALID_PATH",
            format!("Cannot duplicate symbolic link: {path}"),
        ));
    }
    if meta.is_dir() {
        return Err(CommandError::new(
            "IS_A_DIRECTORY",
            format!("Cannot duplicate a directory: {path}"),
        ));
    }

    let parent = src.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Source file has no parent directory")
    })?;
    let canon_parent = std_fs::canonicalize(parent)
        .map_err(|e| CommandError::io("Failed to canonicalize parent directory", e))?;
    let file_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CommandError::new("INVALID_PATH", "Source file has invalid file name"))?;
    let (raw_stem, ext) = split_file_stem_and_ext(file_name);
    let base_stem = strip_duplicate_suffix(raw_stem);

    let bytes = std_fs::read(&src)
        .map_err(|e| CommandError::io("Failed to read source file for duplication", e))?;
    let sha256 = sha256_hex(&bytes);

    let mut created: Option<(PathBuf, std_fs::File)> = None;
    for idx in 1u32..=9999 {
        let candidate_name = if idx == 1 {
            format!("{base_stem} 副本{ext}")
        } else {
            format!("{base_stem} 副本 {idx}{ext}")
        };
        let candidate = canon_parent.join(&candidate_name);
        if icloud_placeholder_sibling(&candidate).is_some()
            || std_fs::symlink_metadata(&candidate).is_ok()
        {
            continue;
        }
        match std_fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                created = Some((candidate, file));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(CommandError::io(
                    "Failed to reserve duplicate destination file",
                    e,
                ));
            }
        }
    }

    let (dest, mut dest_file) = created.ok_or_else(|| {
        CommandError::new(
            "ALREADY_EXISTS",
            "Could not find an available duplicate filename",
        )
    })?;

    suppression.register(&dest, sha256.clone());
    if let Err(e) = dest_file.write_all(&bytes).and_then(|()| dest_file.sync_all()) {
        let _ = std_fs::remove_file(&dest);
        return Err(CommandError::io("Failed to write duplicated file", e));
    }
    drop(dest_file);

    let modified_ms = std_fs::metadata(&dest)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(system_time_to_ms);
    let final_path = std_fs::canonicalize(&dest).unwrap_or(dest);

    Ok(WriteResult {
        path: final_path.to_string_lossy().into_owned(),
        rel_path: normalize_rel_path(&canon_root, &final_path),
        sha256,
        byte_len: bytes.len(),
        modified_ms,
    })
}

#[tauri::command]
pub async fn duplicate_vault_file(
    path: String,
    vault: State<'_, VaultState>,
    suppression: State<'_, SuppressionRegistry>,
) -> Result<WriteResult, CommandError> {
    let root = vault.get_root()?;
    let suppression = suppression.inner().clone();
    run_blocking(move || duplicate_vault_file_internal(&root, &path, &suppression)).await
}

pub fn delete_empty_vault_dir_internal(
    vault_root: &Path,
    path: &str,
) -> Result<bool, CommandError> {
    let _write_guard = vault_write_guard();
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;

    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
    }
    let req_path = Path::new(trimmed);
    let raw_candidate = if req_path.is_absolute() {
        req_path.to_path_buf()
    } else {
        canon_root.join(req_path)
    };
    match std_fs::symlink_metadata(&raw_candidate) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Ok(false);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(CommandError::io("Failed to inspect directory", e)),
    }

    let target = resolve_vault_path_canonical(&canon_root, trimmed, false)?;
    if target == canon_root {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot delete vault root directory",
        ));
    }

    let mut entries = std_fs::read_dir(&target)
        .map_err(|e| CommandError::io("Failed to inspect directory contents", e))?;
    if entries.next().is_some() {
        return Ok(false);
    }

    match std_fs::remove_dir(&target) {
        Ok(()) => Ok(true),
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty
            ) =>
        {
            Ok(false)
        }
        Err(e) => Err(CommandError::io("Failed to remove empty vault directory", e)),
    }
}

#[tauri::command]
pub async fn delete_empty_vault_dir(
    path: String,
    vault: State<'_, VaultState>,
) -> Result<bool, CommandError> {
    let root = vault.get_root()?;
    run_blocking(move || delete_empty_vault_dir_internal(&root, &path)).await
}

#[tauri::command]
pub async fn delete_vault_entry(
    path: String,
    vault: State<'_, VaultState>,
) -> Result<(), CommandError> {
    let root = vault.get_root()?;
    let res = run_blocking(move || {
        let _write_guard = vault_write_guard();
        let target = resolve_vault_path_canonical(&root, &path, false)?;
        if target == root {
            return Err(CommandError::new(
                "INVALID_PATH",
                "Cannot delete vault root directory",
            ));
        }
        if std_fs::symlink_metadata(&target).is_err() {
            return Err(CommandError::new(
                "NOT_FOUND",
                format!("Entry not found: {path}"),
            ));
        }
        trash::delete(&target).map_err(|e| {
            CommandError::new("TRASH_ERROR", format!("Failed to move entry to Trash: {e}"))
        })?;
        Ok(())
    })
    .await;
    if let Err(ref err) = res {
        log::warn!("delete_vault_entry failed: {err}");
    }
    res
}

#[tauri::command]
pub async fn reveal_in_finder(
    path: String,
    app: AppHandle,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
) -> Result<(), CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    external.register_loose_assets_root(resolve_app_data_dir(&app).join("loose-assets"));
    run_blocking(move || {
        let resolved = resolve_vault_or_external_media(root.as_deref(), &external, &path, true)?;
        let target = resolved.target().to_path_buf();
        if std_fs::symlink_metadata(&target).is_err() {
            return Err(CommandError::new(
                "NOT_FOUND",
                format!("Entry not found: {path}"),
            ));
        }

        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg("-R")
                .arg(&target)
                .spawn()
                .map_err(|e| CommandError::io("Failed to reveal entry in Finder", e))?;
            Ok(())
        }

        #[cfg(not(target_os = "macos"))]
        {
            let _ = target;
            Err(CommandError::new(
                "UNSUPPORTED_PLATFORM",
                "Reveal in Finder is only supported on macOS",
            ))
        }
    })
    .await
}

#[tauri::command]
pub async fn download_icloud_file(
    path: String,
    vault: State<'_, VaultState>,
    external: State<'_, ExternalFileRegistry>,
) -> Result<(), CommandError> {
    let root = vault.try_get_root();
    let external = external.inner().clone();
    run_blocking(move || {
        let resolved = resolve_vault_or_external_file(root.as_deref(), &external, &path)?;
        let target = resolved.target().to_path_buf();
        let download_target = if std_fs::symlink_metadata(&target).is_ok() {
            target
        } else if let Some(placeholder) = icloud_placeholder_sibling(&target) {
            placeholder
        } else {
            return Err(CommandError::new(
                "NOT_FOUND",
                format!("iCloud entry not found: {path}"),
            ));
        };

        #[cfg(target_os = "macos")]
        {
            let brctl_bin = if Path::new("/usr/bin/brctl").is_file() {
                "/usr/bin/brctl"
            } else {
                "brctl"
            };
            let output = std::process::Command::new(brctl_bin)
                .arg("download")
                .arg(&download_target)
                .output()
                .map_err(|e| {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        CommandError::new("BRCTL_UNAVAILABLE", "macOS brctl tool is not available")
                    } else {
                        CommandError::io("Failed to invoke brctl download", e)
                    }
                })?;

            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let msg = if stderr.is_empty() {
                    format!("brctl download exited with status {}", output.status)
                } else {
                    stderr
                };
                return Err(CommandError::new("ICLOUD_DOWNLOAD_FAILED", msg));
            }
            Ok(())
        }

        #[cfg(not(target_os = "macos"))]
        {
            let _ = download_target;
            Err(CommandError::new(
                "UNSUPPORTED_PLATFORM",
                "iCloud download is only supported on macOS",
            ))
        }
    })
    .await
}

const STREAM_SEARCH_THRESHOLD_BYTES: u64 = 8 * 1024 * 1024;
const STREAM_SEARCH_BUF_BYTES: usize = 64 * 1024;
static SEARCH_GENERATION: AtomicU64 = AtomicU64::new(0);

#[inline]
fn is_search_cancelled(generation: Option<u64>) -> bool {
    generation.is_some_and(|search_gen| SEARCH_GENERATION.load(Ordering::Acquire) != search_gen)
}

/// Allocation-free ASCII case-insensitive substring check.
/// Caller must ensure `needle_lower` is ASCII lowercase.
#[inline]
fn contains_ascii_case_insensitive(haystack: &str, needle_lower: &[u8]) -> bool {
    let h = haystack.as_bytes();
    let n_len = needle_lower.len();
    if n_len == 0 {
        return true;
    }
    if h.len() < n_len {
        return false;
    }
    let first = needle_lower[0];
    let last_start = h.len() - n_len;
    let mut i = 0usize;
    while i <= last_start {
        if h[i].to_ascii_lowercase() == first {
            let mut j = 1usize;
            while j < n_len && h[i + j].to_ascii_lowercase() == needle_lower[j] {
                j += 1;
            }
            if j == n_len {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn build_search_snippet(line: &str, query_lower: &str) -> String {
    let trimmed = line.trim();
    if trimmed.len() <= SEARCH_SNIPPET_MAX_CHARS {
        return trimmed.to_string();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= SEARCH_SNIPPET_MAX_CHARS {
        return trimmed.to_string();
    }

    let trimmed_lower = trimmed.to_lowercase();
    let match_char_idx = trimmed_lower
        .find(query_lower)
        .map(|byte_idx| trimmed_lower[..byte_idx].chars().count())
        .unwrap_or(0);

    let half = SEARCH_SNIPPET_MAX_CHARS / 2;
    let start = match_char_idx.saturating_sub(half);
    let end = (start + SEARCH_SNIPPET_MAX_CHARS).min(chars.len());
    let start = if end == chars.len() {
        chars.len().saturating_sub(SEARCH_SNIPPET_MAX_CHARS)
    } else {
        start
    };

    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    for ch in &chars[start..end] {
        out.push(*ch);
    }
    if end < chars.len() {
        out.push('…');
    }
    out
}

const PARALLEL_SEARCH_MIN_FILES: usize = 32;
const PARALLEL_SEARCH_MAX_WORKERS: usize = 6;

fn collect_searchable_markdown_files(
    canon_root: &Path,
    dir: &Path,
    out: &mut Vec<(PathBuf, u64)>,
    generation: Option<u64>,
    active_dirs: &mut std::collections::HashSet<PathBuf>,
    depth: usize,
) -> Result<(), CommandError> {
    if depth >= MAX_VAULT_TRAVERSAL_DEPTH || is_search_cancelled(generation) {
        return Ok(());
    }
    let rd = std_fs::read_dir(dir)
        .map_err(|e| CommandError::io("Failed to read vault directory for search", e))?;

    let mut subdirs = Vec::new();
    let mut files = Vec::new();
    let mut visited = 0usize;

    for item in rd.flatten() {
        visited += 1;
        if (visited & 31) == 0 && is_search_cancelled(generation) {
            return Ok(());
        }
        let name = item.file_name().to_string_lossy().into_owned();
        if should_skip_entry_name(&name) || name.starts_with('.') {
            continue;
        }
        let Ok(ft) = item.file_type() else {
            continue;
        };
        if ft.is_dir() {
            subdirs.push(item.path());
            continue;
        }
        if ft.is_file() {
            if !is_markdown_name(&name) {
                continue;
            }
            let path = item.path();
            let Ok(meta) = std_fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_file() {
                files.push((path, meta.len()));
            }
            continue;
        }
        if ft.is_symlink() {
            let path = item.path();
            let Ok(canon) = std_fs::canonicalize(&path) else {
                continue;
            };
            if !canon.starts_with(canon_root) {
                continue;
            }
            let Ok(meta) = std_fs::metadata(&canon) else {
                continue;
            };
            if meta.is_dir() {
                if active_dirs.contains(&canon) {
                    continue;
                }
                subdirs.push(path);
            } else if meta.is_file() && is_markdown_name(&name) {
                files.push((path, meta.len()));
            }
        }
    }

    files.sort_by(|a, b| a.0.cmp(&b.0));
    subdirs.sort();
    out.extend(files);
    for sub in subdirs {
        if is_search_cancelled(generation) {
            return Ok(());
        }
        let Ok(canon_sub) = std_fs::canonicalize(&sub) else {
            continue;
        };
        if !canon_sub.starts_with(canon_root) || !active_dirs.insert(canon_sub.clone()) {
            continue;
        }
        let res = collect_searchable_markdown_files(
            canon_root,
            &sub,
            out,
            generation,
            active_dirs,
            depth + 1,
        );
        active_dirs.remove(&canon_sub);
        res?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn search_large_file_streaming(
    file_path: &Path,
    path_str: &str,
    rel_path: &str,
    file_name: &str,
    query_lower: &str,
    query_lower_bytes: &[u8],
    is_ascii_query: bool,
    generation: Option<u64>,
    matches: &mut Vec<SearchMatch>,
) -> bool {
    let Ok(file) = std_fs::File::open(file_path) else {
        return false;
    };
    let mut reader = BufReader::with_capacity(STREAM_SEARCH_BUF_BYTES, file);
    let mut raw_line = Vec::with_capacity(1024);
    let mut line_idx = 0usize;

    loop {
        if (line_idx & 255) == 0 && is_search_cancelled(generation) {
            return true;
        }
        raw_line.clear();
        let Ok(read_bytes) = reader.read_until(b'\n', &mut raw_line) else {
            break;
        };
        if read_bytes == 0 {
            break;
        }
        if raw_line.last() == Some(&b'\n') {
            raw_line.pop();
            if raw_line.last() == Some(&b'\r') {
                raw_line.pop();
            }
        }
        let Ok(line) = std::str::from_utf8(&raw_line) else {
            break;
        };
        let matched = if is_ascii_query {
            contains_ascii_case_insensitive(line, query_lower_bytes)
        } else {
            line.to_lowercase().contains(query_lower)
        };
        if matched {
            matches.push(SearchMatch {
                path: path_str.to_string(),
                rel_path: rel_path.to_string(),
                file_name: file_name.to_string(),
                line: line_idx + 1,
                snippet: build_search_snippet(line, query_lower),
            });
            if matches.len() >= MAX_SEARCH_MATCHES {
                break;
            }
        }
        line_idx += 1;
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn search_single_file(
    canon_root: &Path,
    file_path: &Path,
    file_size: u64,
    query_lower: &str,
    query_lower_bytes: &[u8],
    is_ascii_query: bool,
    generation: Option<u64>,
    matches: &mut Vec<SearchMatch>,
) -> bool {
    if matches.len() >= MAX_SEARCH_MATCHES {
        return false;
    }

    let path_str = file_path.to_string_lossy().into_owned();
    let rel_path = normalize_rel_path(canon_root, file_path);
    let file_name = file_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel_path.clone());

    if file_size > STREAM_SEARCH_THRESHOLD_BYTES {
        return search_large_file_streaming(
            file_path,
            &path_str,
            &rel_path,
            &file_name,
            query_lower,
            query_lower_bytes,
            is_ascii_query,
            generation,
            matches,
        );
    }

    let Ok(content) = std_fs::read_to_string(file_path) else {
        return false;
    };

    for (idx, line) in content.lines().enumerate() {
        if (idx & 255) == 0 && is_search_cancelled(generation) {
            return true;
        }
        let matched = if is_ascii_query {
            contains_ascii_case_insensitive(line, query_lower_bytes)
        } else {
            line.to_lowercase().contains(query_lower)
        };
        if matched {
            matches.push(SearchMatch {
                path: path_str.clone(),
                rel_path: rel_path.clone(),
                file_name: file_name.clone(),
                line: idx + 1,
                snippet: build_search_snippet(line, query_lower),
            });
            if matches.len() >= MAX_SEARCH_MATCHES {
                break;
            }
        }
    }

    false
}

fn search_vault_in_root_with_generation(
    vault_root: &Path,
    query: &str,
    generation: Option<u64>,
) -> Result<Vec<SearchMatch>, CommandError> {
    let trimmed_query = query.trim();
    if trimmed_query.is_empty() || is_search_cancelled(generation) {
        return Ok(Vec::new());
    }

    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let query_lower = trimmed_query.to_lowercase();
    let is_ascii_query = query_lower.is_ascii();
    let query_lower_bytes = query_lower.as_bytes();

    let mut md_files = Vec::new();
    let mut active_dirs = std::collections::HashSet::new();
    active_dirs.insert(canon_root.clone());
    collect_searchable_markdown_files(
        &canon_root,
        &canon_root,
        &mut md_files,
        generation,
        &mut active_dirs,
        0,
    )?;
    if is_search_cancelled(generation) {
        return Ok(Vec::new());
    }

    let worker_count = if md_files.len() >= PARALLEL_SEARCH_MIN_FILES {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(PARALLEL_SEARCH_MAX_WORKERS)
            .min(md_files.len())
    } else {
        1
    };

    if worker_count <= 1 {
        let mut matches = Vec::new();
        for (file_path, file_size) in &md_files {
            if is_search_cancelled(generation) {
                return Ok(Vec::new());
            }
            if matches.len() >= MAX_SEARCH_MATCHES {
                break;
            }
            let cancelled = search_single_file(
                &canon_root,
                file_path,
                *file_size,
                &query_lower,
                query_lower_bytes,
                is_ascii_query,
                generation,
                &mut matches,
            );
            if cancelled {
                return Ok(Vec::new());
            }
        }
        return Ok(matches);
    }

    let next_idx = AtomicUsize::new(0);
    let total_matches = AtomicUsize::new(0);
    let md_files_ref = md_files.as_slice();
    let canon_root_ref = canon_root.as_path();
    let query_lower_ref = query_lower.as_str();

    let mut per_file_results: Vec<(usize, Vec<SearchMatch>)> = std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let next_idx = &next_idx;
            let total_matches = &total_matches;
            handles.push(scope.spawn(move || {
                let mut local_results: Vec<(usize, Vec<SearchMatch>)> = Vec::new();
                loop {
                    if is_search_cancelled(generation)
                        || total_matches.load(Ordering::Acquire) >= MAX_SEARCH_MATCHES
                    {
                        break;
                    }
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= md_files_ref.len() {
                        break;
                    }
                    let (ref file_path, file_size) = md_files_ref[idx];
                    let mut file_matches = Vec::new();
                    let cancelled = search_single_file(
                        canon_root_ref,
                        file_path,
                        file_size,
                        query_lower_ref,
                        query_lower_bytes,
                        is_ascii_query,
                        generation,
                        &mut file_matches,
                    );
                    if cancelled {
                        break;
                    }
                    if !file_matches.is_empty() {
                        total_matches.fetch_add(file_matches.len(), Ordering::AcqRel);
                        local_results.push((idx, file_matches));
                    }
                }
                local_results
            }));
        }

        let mut combined = Vec::new();
        for handle in handles {
            if let Ok(part) = handle.join() {
                combined.extend(part);
            }
        }
        combined
    });

    if is_search_cancelled(generation) {
        return Ok(Vec::new());
    }

    per_file_results.sort_unstable_by_key(|(idx, _)| *idx);
    let mut matches = Vec::with_capacity(MAX_SEARCH_MATCHES);
    for (_, file_matches) in per_file_results {
        let remaining = MAX_SEARCH_MATCHES.saturating_sub(matches.len());
        if remaining == 0 {
            break;
        }
        matches.extend(file_matches.into_iter().take(remaining));
    }

    Ok(matches)
}

#[allow(dead_code)]
pub fn search_vault_in_root(
    vault_root: &Path,
    query: &str,
) -> Result<Vec<SearchMatch>, CommandError> {
    search_vault_in_root_with_generation(vault_root, query, None)
}

#[tauri::command]
pub async fn search_vault(
    query: String,
    vault: State<'_, VaultState>,
) -> Result<Vec<SearchMatch>, CommandError> {
    let search_gen = SEARCH_GENERATION
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
    let root = vault.get_root()?;
    run_blocking(move || search_vault_in_root_with_generation(&root, &query, Some(search_gen)))
        .await
}

#[tauri::command]
pub async fn export_html_document(
    default_name: String,
    html_content: String,
    app: AppHandle,
) -> Result<Option<String>, CommandError> {
    run_blocking(move || {
        use tauri_plugin_dialog::DialogExt;

        let picked = app
            .dialog()
            .file()
            .set_file_name(default_name.as_str())
            .add_filter("HTML Document", &["html", "htm"])
            .blocking_save_file();

        let Some(file_path) = picked else {
            return Ok(None);
        };

        let dest = file_path.into_path().map_err(|e| {
            CommandError::new("INVALID_PATH", format!("Invalid export destination path: {e}"))
        })?;
        if let Some(parent) = dest.parent() {
            if !parent.as_os_str().is_empty() {
                std_fs::create_dir_all(parent)
                    .map_err(|e| CommandError::io("Failed to create export directory", e))?;
            }
        }
        std_fs::write(&dest, html_content.as_bytes())
            .map_err(|e| CommandError::io("Failed to write exported HTML file", e))?;
        Ok(Some(dest.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
pub fn print_document(window: tauri::WebviewWindow) -> Result<(), CommandError> {
    window
        .print()
        .map_err(|e| CommandError::new("PRINT_FAILED", format!("Failed to open print dialog: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn resolves_paths_inside_vault_and_blocks_traversal() {
        let dir = TempDir::new().unwrap();
        let nested = dir.path().join("notes");
        std_fs::create_dir_all(&nested).unwrap();
        std_fs::write(nested.join("doc.md"), "# Hi\n").unwrap();

        let ok = resolve_vault_path(dir.path(), "notes/doc.md", false).unwrap();
        assert!(ok.ends_with("notes/doc.md"));

        let new_file = resolve_vault_path(dir.path(), "notes/new/sub.md", false).unwrap();
        assert!(new_file.ends_with("notes/new/sub.md"));

        assert!(resolve_vault_path(dir.path(), "../secret.md", false).is_err());
        assert!(resolve_vault_path(dir.path(), "/etc/passwd", false).is_err());
        assert!(resolve_vault_path(dir.path(), ".beread/snapshots/x", false).is_err());
        assert!(resolve_vault_path(dir.path(), ".beread/snapshots/x", true).is_ok());
    }

    #[test]
    fn surgical_patch_preserves_surrounding_cjk_and_indentation() {
        let doc = "## 指标\n\n<div class=\"card\">\n  <span>延迟</span>\n  <strong>48ms</strong>\n</div>\n";
        let old = b"48ms";
        let new = "32ms (优化)".as_bytes();
        let start = doc.find("48ms").unwrap();
        let end = start + old.len();

        let patched = apply_surgical_patch_bytes(doc.as_bytes(), start, end, old, new).unwrap();
        let result = String::from_utf8(patched).unwrap();
        assert_eq!(
            result,
            "## 指标\n\n<div class=\"card\">\n  <span>延迟</span>\n  <strong>32ms (优化)</strong>\n</div>\n"
        );
    }

    #[test]
    fn parses_icloud_placeholder_filenames() {
        assert_eq!(
            parse_icloud_placeholder(".report.md.icloud"),
            Some("report.md".to_string())
        );
        assert_eq!(parse_icloud_placeholder("report.md"), None);
        assert_eq!(parse_icloud_placeholder("..icloud"), None);
    }

    #[test]
    fn search_vault_matches_case_insensitively_and_caps_at_80() {
        let dir = TempDir::new().unwrap();
        let notes = dir.path().join("notes");
        std_fs::create_dir_all(&notes).unwrap();
        std_fs::create_dir_all(dir.path().join(".git")).unwrap();

        std_fs::write(
            notes.join("Alpha.md"),
            "# Alpha\nFirst Target line\nSecond line\n",
        )
        .unwrap();
        std_fs::write(dir.path().join("ignore.txt"), "target in txt should not match\n").unwrap();
        std_fs::write(
            dir.path().join(".git").join("hidden.md"),
            "target in git should not match\n",
        )
        .unwrap();

        let mut many_lines = String::new();
        for i in 0..100 {
            many_lines.push_str(&format!("Line {i}: TARGET match\n"));
        }
        std_fs::write(dir.path().join("many.md"), many_lines).unwrap();

        let alpha_hits = search_vault_in_root(dir.path(), "target").unwrap();
        assert_eq!(alpha_hits.len(), 80);
        assert_eq!(alpha_hits[0].file_name, "many.md");
        assert_eq!(alpha_hits[0].line, 1);

        let specific = search_vault_in_root(dir.path(), "first target").unwrap();
        assert_eq!(specific.len(), 1);
        assert_eq!(specific[0].rel_path, "notes/Alpha.md");
        assert_eq!(specific[0].file_name, "Alpha.md");
        assert_eq!(specific[0].line, 2);
        assert!(specific[0].snippet.contains("First Target line"));

        assert!(search_vault_in_root(dir.path(), "   ").unwrap().is_empty());
    }

    #[test]
    fn rename_vault_entry_moves_files_and_rejects_escapes() {
        let dir = TempDir::new().unwrap();
        std_fs::write(dir.path().join("draft.md"), "# Draft\n").unwrap();
        std_fs::write(dir.path().join("taken.md"), "# Taken\n").unwrap();

        // Moving into a new subfolder creates parent dirs and returns new path
        let new_path =
            rename_vault_entry_internal(dir.path(), "draft.md", "archive/final.md").unwrap();
        assert!(new_path.ends_with("archive/final.md"));
        assert!(!dir.path().join("draft.md").exists());
        assert!(dir.path().join("archive/final.md").exists());

        // Case-only rename on the same file succeeds
        let cased =
            rename_vault_entry_internal(dir.path(), "archive/final.md", "archive/Final.md")
                .unwrap();
        assert!(cased.ends_with("archive/Final.md"));
        assert_eq!(
            std_fs::read_to_string(dir.path().join("archive/Final.md")).unwrap(),
            "# Draft\n"
        );

        // Collision with another existing file fails
        assert!(
            rename_vault_entry_internal(dir.path(), "archive/Final.md", "taken.md").is_err()
        );
        // Traversal fails
        assert!(rename_vault_entry_internal(dir.path(), "taken.md", "../outside.md").is_err());
    }

    #[test]
    fn rename_vault_entry_rejects_moving_folder_into_self_or_descendant() {
        let dir = TempDir::new().unwrap();
        std_fs::create_dir_all(dir.path().join("projects/sub")).unwrap();
        std_fs::write(dir.path().join("projects/readme.md"), "# Projects\n").unwrap();
        std_fs::write(dir.path().join("plain.md"), "# Plain\n").unwrap();

        // Moving folder into itself fails with INVALID_MOVE
        let err_self =
            rename_vault_entry_internal(dir.path(), "projects", "projects/projects").unwrap_err();
        assert_eq!(err_self.code, "INVALID_MOVE");

        // Moving folder into an existing descendant subfolder fails with INVALID_MOVE
        let err_sub =
            rename_vault_entry_internal(dir.path(), "projects", "projects/sub/projects")
                .unwrap_err();
        assert_eq!(err_sub.code, "INVALID_MOVE");

        // Moving folder into a non-existent descendant subfolder fails with INVALID_MOVE
        // and must NOT create orphan intermediate directories
        let err_nested =
            rename_vault_entry_internal(dir.path(), "projects", "projects/orphan/deep/projects")
                .unwrap_err();
        assert_eq!(err_nested.code, "INVALID_MOVE");
        assert!(!dir.path().join("projects/orphan").exists());
        assert!(dir.path().join("projects/readme.md").exists());

        // Moving into a destination whose parent is a regular file fails with NOT_A_DIRECTORY
        let err_not_dir =
            rename_vault_entry_internal(dir.path(), "projects/readme.md", "plain.md/readme.md")
                .unwrap_err();
        assert_eq!(err_not_dir.code, "NOT_A_DIRECTORY");
    }

    #[tokio::test]
    async fn inspect_vaults_reports_existing_and_missing_directories() {
        let existing_a = TempDir::new().unwrap();
        let existing_b = TempDir::new().unwrap();
        let missing_dir = existing_a.path().join("does-not-exist");
        let missing_icloud = "/Users/example/Library/Mobile Documents/com~apple~CloudDocs/Notes";
        let not_a_dir = existing_a.path().join("plain.md");
        std_fs::write(&not_a_dir, "# Not a dir\n").unwrap();

        let path_a = existing_a.path().to_string_lossy().into_owned();
        let path_b = existing_b.path().to_string_lossy().into_owned();
        let path_missing = missing_dir.to_string_lossy().into_owned();
        let path_file = not_a_dir.to_string_lossy().into_owned();

        let results = inspect_vaults(vec![
            path_a.clone(),
            path_missing.clone(),
            path_a.clone(),
            missing_icloud.to_string(),
            path_file.clone(),
            path_b.clone(),
        ])
        .await
        .unwrap();

        assert_eq!(results.len(), 5);
        assert_eq!(results[0].path, path_a);
        assert!(results[0].exists);
        assert_eq!(
            results[0].root_path,
            std_fs::canonicalize(existing_a.path())
                .unwrap()
                .to_string_lossy()
                .into_owned()
        );
        assert!(!results[0].is_icloud_drive);

        assert_eq!(results[1].path, path_missing);
        assert!(!results[1].exists);
        assert_eq!(results[1].root_path, path_missing);
        assert_eq!(results[1].name, "does-not-exist");
        assert!(!results[1].is_icloud_drive);
        assert!(results[1].git_status.is_none());

        assert_eq!(results[2].path, missing_icloud);
        assert!(!results[2].exists);
        assert_eq!(results[2].name, "Notes");
        assert!(results[2].is_icloud_drive);
        assert!(results[2].git_status.is_none());

        assert_eq!(results[3].path, path_file);
        assert!(!results[3].exists);
        assert_eq!(results[3].name, "plain.md");
        assert!(results[3].git_status.is_none());

        assert_eq!(results[4].path, path_b);
        assert!(results[4].exists);

        let many: Vec<String> = (0..30)
            .map(|i| {
                existing_a
                    .path()
                    .join(format!("missing-{i}"))
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        let capped = inspect_vaults(many).await.unwrap();
        assert_eq!(capped.len(), 24);
    }

    #[test]
    fn write_vault_binary_file_creates_nested_parents_and_writes_exact_bytes() {
        let dir = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();
        let expected: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0xff,
        ];
        // Includes ASCII spaces and newline to verify whitespace stripping.
        let b64 = "iVBO Rw0K\nGgoA Af8=";

        let written_path = write_vault_binary_file_internal(
            dir.path(),
            "notes/sub/assets/clip.png",
            b64,
            &suppression,
        )
        .unwrap();

        assert!(written_path.ends_with("notes/sub/assets/clip.png"));
        let on_disk = std_fs::read(dir.path().join("notes/sub/assets/clip.png")).unwrap();
        assert_eq!(on_disk, expected);

        // Must never overwrite an existing asset at the same path
        let err_exists = write_vault_binary_file_internal(
            dir.path(),
            "notes/sub/assets/clip.png",
            "YQ==",
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err_exists.code, "ALREADY_EXISTS");
        assert_eq!(
            std_fs::read(dir.path().join("notes/sub/assets/clip.png")).unwrap(),
            expected
        );
    }

    #[test]
    fn write_vault_binary_file_rejects_traversal_and_restricted_paths() {
        let dir = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();

        let err_traversal =
            write_vault_binary_file_internal(dir.path(), "../escape.png", "YQ==", &suppression)
                .unwrap_err();
        assert_eq!(err_traversal.code, "PATH_TRAVERSAL");

        let err_outside =
            write_vault_binary_file_internal(dir.path(), "/etc/escape.png", "YQ==", &suppression)
                .unwrap_err();
        assert_eq!(err_outside.code, "PATH_OUTSIDE_VAULT");

        let err_beread = write_vault_binary_file_internal(
            dir.path(),
            ".beread/escape.png",
            "YQ==",
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err_beread.code, "RESTRICTED_PATH");
    }

    #[test]
    fn write_vault_binary_file_rejects_invalid_base64_and_oversize() {
        let dir = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();

        for bad in ["abc", "!!!!", "YQ==YQ==", "ab=c", "===="] {
            let err = write_vault_binary_file_internal(
                dir.path(),
                "assets/bad.bin",
                bad,
                &suppression,
            )
            .unwrap_err();
            assert_eq!(err.code, "INVALID_BASE64", "expected failure for {bad:?}");
        }

        assert!(!dir.path().join("assets/bad.bin").exists());

        assert_eq!(decode_base64("", 16).unwrap(), Vec::<u8>::new());
        assert_eq!(decode_base64("YQ==", 16).unwrap(), b"a".to_vec());
        assert_eq!(decode_base64("SGVsbG8=", 16).unwrap(), b"Hello".to_vec());

        let err_large = decode_base64("SGVsbG8=", 4).unwrap_err();
        assert_eq!(err_large.code, "PAYLOAD_TOO_LARGE");
    }

    #[test]
    fn duplicate_vault_file_and_read_binary_base64_roundtrip() {
        let dir = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();
        std_fs::create_dir_all(dir.path().join("notes")).unwrap();
        std_fs::write(dir.path().join("notes/guide.md"), "# Guide\nExact bytes\r\n").unwrap();

        let copy1 =
            duplicate_vault_file_internal(dir.path(), "notes/guide.md", &suppression).unwrap();
        assert_eq!(copy1.rel_path, "notes/guide 副本.md");
        assert_eq!(
            std_fs::read(dir.path().join("notes/guide 副本.md")).unwrap(),
            b"# Guide\nExact bytes\r\n"
        );

        let copy2 =
            duplicate_vault_file_internal(dir.path(), "notes/guide 副本.md", &suppression).unwrap();
        assert_eq!(copy2.rel_path, "notes/guide 副本 2.md");

        let raw_png = [0x89u8, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5];
        std_fs::write(dir.path().join("notes/diagram.png"), raw_png).unwrap();
        let b64 = read_vault_binary_base64_internal(dir.path(), "notes/diagram.png").unwrap();
        assert_eq!(decode_base64(&b64, 64).unwrap(), raw_png);
    }

    #[test]
    fn search_vault_streams_large_markdown_files_over_threshold() {
        let dir = TempDir::new().unwrap();
        let large_path = dir.path().join("huge.md");
        {
            let mut file = std_fs::File::create(&large_path).unwrap();
            let filler = "x".repeat(1023) + "\n";
            // Write >8 MiB (~8.5 MiB) before appending target line.
            for _ in 0..8704 {
                file.write_all(filler.as_bytes()).unwrap();
            }
            file.write_all(b"UniqueLargeFileNeedle matches cleanly\n")
                .unwrap();
        }
        assert!(std_fs::metadata(&large_path).unwrap().len() > STREAM_SEARCH_THRESHOLD_BYTES);

        let matches = search_vault_in_root(dir.path(), "uniquelargefileneedle").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].rel_path, "huge.md");
        assert_eq!(matches[0].line, 8705);
        assert!(matches[0].snippet.contains("UniqueLargeFileNeedle"));
    }

    #[test]
    fn surgical_text_patch_deserializes_utf8_string_and_legacy_byte_array_identically() {
        let old_text = "48ms";
        let new_text = "32ms (优化)";
        let old_bytes: Vec<u8> = old_text.as_bytes().to_vec();
        let new_bytes: Vec<u8> = new_text.as_bytes().to_vec();

        let from_str: SurgicalTextPatch = serde_json::from_value(serde_json::json!({
            "filePath": "notes/perf.md",
            "blockId": "b1",
            "nodeId": "n1",
            "startByte": 10,
            "endByte": 14,
            "expectedOldUtf8": old_text,
            "newUtf8": new_text,
            "expectedBaseSha256": "abc123"
        }))
        .unwrap();

        let from_bytes: SurgicalTextPatch = serde_json::from_value(serde_json::json!({
            "filePath": "notes/perf.md",
            "blockId": "b1",
            "nodeId": "n1",
            "startByte": 10,
            "endByte": 14,
            "expectedOldUtf8": old_bytes,
            "newUtf8": new_bytes,
            "expectedBaseSha256": "abc123"
        }))
        .unwrap();

        assert_eq!(from_str.expected_old_utf8, from_bytes.expected_old_utf8);
        assert_eq!(from_str.new_utf8, from_bytes.new_utf8);
        assert_eq!(from_str.expected_old_utf8, old_text.as_bytes());
        assert_eq!(from_str.new_utf8, new_text.as_bytes());
    }

    #[test]
    fn parallel_search_preserves_deterministic_order_and_match_cap() {
        let dir = TempDir::new().unwrap();
        for i in 0..48 {
            let path = dir.path().join(format!("doc-{i:02}.md"));
            std_fs::write(
                path,
                format!("Line 1: PARALLEL_NEEDLE file {i}\nLine 2: PARALLEL_NEEDLE file {i}\n"),
            )
            .unwrap();
        }
        // Non-markdown files should be skipped cleanly.
        std_fs::write(dir.path().join("ignored.txt"), "PARALLEL_NEEDLE in txt\n").unwrap();

        let hits = search_vault_in_root(dir.path(), "parallel_needle").unwrap();
        assert_eq!(hits.len(), MAX_SEARCH_MATCHES);
        for (idx, hit) in hits.iter().enumerate() {
            let expected_file = format!("doc-{:02}.md", idx / 2);
            let expected_line = (idx % 2) + 1;
            assert_eq!(hit.file_name, expected_file);
            assert_eq!(hit.line, expected_line);
        }
    }

    #[cfg(unix)]
    #[test]
    fn mutual_directory_symlink_cycle_terminates_in_tree_and_search() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new().unwrap();
        let canon_root = std_fs::canonicalize(dir.path()).unwrap();
        let dir_a = canon_root.join("a");
        let dir_b = canon_root.join("b");
        std_fs::create_dir(&dir_a).unwrap();
        std_fs::create_dir(&dir_b).unwrap();
        std_fs::write(dir_a.join("note_a.md"), "CYCLE_SAFE_NEEDLE in A\n").unwrap();
        std_fs::write(dir_b.join("note_b.md"), "CYCLE_SAFE_NEEDLE in B\n").unwrap();

        symlink(&dir_b, dir_a.join("to_b")).unwrap();
        symlink(&dir_a, dir_b.join("to_a")).unwrap();

        let tree = read_dir_entries(&canon_root, &canon_root).unwrap();
        assert_eq!(tree.len(), 2);

        let hits = search_vault_in_root(&canon_root, "cycle_safe_needle").unwrap();
        assert!(!hits.is_empty());
        assert!(hits.iter().any(|h| h.file_name == "note_a.md"));
        assert!(hits.iter().any(|h| h.file_name == "note_b.md"));
    }

    #[test]
    fn external_file_registry_authorizes_markdown_and_validates_sibling_media() {
        let ext_dir = TempDir::new().unwrap();
        let other_dir = TempDir::new().unwrap();

        let md_path = ext_dir.path().join("loose.md");
        let mdx_path = ext_dir.path().join("guide.mdx");
        let txt_path = ext_dir.path().join("notes.txt");
        let other_md = ext_dir.path().join("unauthorized.md");
        let dot_env = ext_dir.path().join(".env");
        let sibling_png = ext_dir.path().join("cover.png");
        let nested_media = ext_dir.path().join("media").join("demo.mp4");
        let outside_png = other_dir.path().join("other.png");

        std_fs::create_dir_all(ext_dir.path().join("media")).unwrap();
        std_fs::write(&md_path, "# Loose\n").unwrap();
        std_fs::write(&mdx_path, "# Guide\n").unwrap();
        std_fs::write(&txt_path, "plain text").unwrap();
        std_fs::write(&other_md, "# Private\n").unwrap();
        std_fs::write(&dot_env, "SECRET=1").unwrap();
        std_fs::write(&sibling_png, [0x89u8, b'P', b'N', b'G']).unwrap();
        std_fs::write(&nested_media, [0u8, 1, 2, 3]).unwrap();
        std_fs::write(&outside_png, [0x89u8, b'P', b'N', b'G']).unwrap();

        let registry = ExternalFileRegistry::default();

        // Rejects non-markdown, directories, missing files, traversal, and relative paths.
        assert_eq!(
            registry.authorize(txt_path.to_str().unwrap()).unwrap_err().code,
            "UNSUPPORTED_FILE_TYPE"
        );
        assert_eq!(
            registry.authorize(ext_dir.path().to_str().unwrap()).unwrap_err().code,
            "IS_A_DIRECTORY"
        );
        assert_eq!(
            registry
                .authorize(ext_dir.path().join("missing.md").to_str().unwrap())
                .unwrap_err()
                .code,
            "NOT_FOUND"
        );
        assert_eq!(
            registry.authorize("../escape.md").unwrap_err().code,
            "PATH_TRAVERSAL"
        );
        assert_eq!(
            registry.authorize("relative.md").unwrap_err().code,
            "INVALID_PATH"
        );

        // Batch registration authorizes valid Markdown files, deduplicates, and skips invalid entries.
        let entries = register_external_files_internal(
            &registry,
            &[
                md_path.to_string_lossy().into_owned(),
                txt_path.to_string_lossy().into_owned(),
                md_path.to_string_lossy().into_owned(),
                mdx_path.to_string_lossy().into_owned(),
            ],
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "loose.md");
        assert_eq!(entries[0].size_bytes, 8);
        assert!(entries[0].modified_ms.is_some());
        assert!(entries[0].parent_dir.ends_with(
            std_fs::canonicalize(ext_dir.path())
                .unwrap()
                .to_string_lossy()
                .as_ref()
        ));
        assert!(registry.is_authorized(&md_path));
        assert!(registry.is_authorized(&mdx_path));
        assert!(!registry.is_authorized(&other_md));

        // Safe sibling media reads inside authorized file's parent dir.
        assert!(registry.is_safe_sibling_media(&sibling_png));
        assert!(registry.is_safe_sibling_media(&nested_media));
        assert!(!registry.is_safe_sibling_media(&other_md));
        assert!(!registry.is_safe_sibling_media(&txt_path));
        assert!(!registry.is_safe_sibling_media(&dot_env));
        assert!(!registry.is_safe_sibling_media(&outside_png));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_png = ext_dir.path().join("escaped.png");
            symlink(&outside_png, &sym_png).unwrap();
            assert!(!registry.is_safe_sibling_media(&sym_png));
        }

        // Unauthorizing revokes access.
        registry.unauthorize(md_path.to_str().unwrap()).unwrap();
        assert!(!registry.is_authorized(&md_path));
        registry.unauthorize(mdx_path.to_str().unwrap()).unwrap();
        assert!(!registry.is_authorized(&mdx_path));
        assert!(!registry.is_safe_sibling_media(&sibling_png));
    }

    #[test]
    fn external_file_read_write_and_surgical_patch_work_with_or_without_vault() {
        let vault_dir = TempDir::new().unwrap();
        let ext_dir = TempDir::new().unwrap();
        let ext_file = ext_dir.path().join("scratch.md");
        let original = "# Scratch\n\nMetric: <strong>48ms</strong>\n";
        std_fs::write(&ext_file, original).unwrap();
        let ext_path_str = ext_file.to_string_lossy().into_owned();

        let registry = ExternalFileRegistry::default();
        let suppression = SuppressionRegistry::default();

        // Unauthorized external file is blocked with or without an active vault.
        assert_eq!(
            read_vault_file_internal(None, &registry, &ext_path_str)
                .unwrap_err()
                .code,
            "PATH_OUTSIDE_VAULT"
        );
        assert_eq!(
            read_vault_file_internal(Some(vault_dir.path()), &registry, &ext_path_str)
                .unwrap_err()
                .code,
            "PATH_OUTSIDE_VAULT"
        );

        let canon_ext = registry.authorize(&ext_path_str).unwrap();

        // Works with no vault open.
        let doc = read_vault_file_internal(None, &registry, &ext_path_str).unwrap();
        assert_eq!(doc.content, original);
        assert_eq!(doc.rel_path, "scratch.md");

        // Stat works without vault.
        let stat = stat_vault_file_internal(None, &registry, &ext_path_str)
            .unwrap()
            .expect("external file stat");
        assert_eq!(stat.sha256, doc.sha256);
        assert_eq!(stat.rel_path, "scratch.md");
        assert!(!stat.is_icloud_placeholder);

        // Surgical patch works while a different vault is active and registers suppression lease.
        let start = original.find("48ms").unwrap();
        let end = start + "48ms".len();
        let patch_res = surgical_patch_file_internal(
            Some(vault_dir.path()),
            &registry,
            SurgicalTextPatch {
                file_path: ext_path_str.clone(),
                block_id: "b1".to_string(),
                node_id: "n1".to_string(),
                start_byte: start,
                end_byte: end,
                expected_old_utf8: b"48ms".to_vec(),
                new_utf8: b"24ms".to_vec(),
                expected_base_sha256: Some(doc.sha256.clone()),
            },
            &suppression,
        )
        .unwrap();
        assert_eq!(patch_res.rel_path, "scratch.md");
        assert_eq!(
            std_fs::read_to_string(&canon_ext).unwrap(),
            "# Scratch\n\nMetric: <strong>24ms</strong>\n"
        );
        assert!(suppression.has_active_lease(&canon_ext));

        // Stale SHA-256 on write_vault_file fails with CONFLICT.
        let conflict = write_vault_file_internal(
            None,
            &registry,
            &ext_path_str,
            "# Overwrite\n",
            Some(doc.sha256.clone()),
            &suppression,
        )
        .unwrap_err();
        assert_eq!(conflict.code, "CONFLICT");

        // Current SHA-256 succeeds and updates file atomically.
        let write_res = write_vault_file_internal(
            None,
            &registry,
            &ext_path_str,
            "# Updated\n",
            Some(patch_res.new_sha256),
            &suppression,
        )
        .unwrap();
        assert_eq!(write_res.rel_path, "scratch.md");
        assert_eq!(std_fs::read_to_string(&canon_ext).unwrap(), "# Updated\n");
    }

    #[test]
    fn write_loose_asset_creates_unique_file_and_allows_binary_read() {
        let app_dir = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();
        let payload = [0x89u8, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 42, 99];
        let b64 = encode_base64(&payload);

        let written = write_loose_asset_in_dir(
            app_dir.path(),
            "../../Weird Screen Shot (1).PNG",
            &b64,
            &suppression,
        )
        .unwrap();
        let written_path = PathBuf::from(&written);
        assert!(written_path.exists());
        assert_eq!(
            written_path.parent().unwrap().file_name().unwrap(),
            "loose-assets"
        );
        let file_name = written_path.file_name().unwrap().to_string_lossy();
        assert!(file_name.starts_with("weird-screen-shot-1-"));
        assert!(file_name.ends_with(".png"));
        assert_eq!(std_fs::read(&written_path).unwrap(), payload);

        // Registered loose-assets root allows reading via read_vault_binary_base64 even without a vault.
        let registry = ExternalFileRegistry::default();
        registry.register_loose_assets_root(app_dir.path().join("loose-assets"));
        let roundtrip_b64 =
            read_vault_binary_base64_with_external(None, &registry, &written).unwrap();
        assert_eq!(decode_base64(&roundtrip_b64, 64).unwrap(), payload);

        // Portable sibling assets/<file> next to an authorized external .md note.
        let ext_dir = TempDir::new().unwrap();
        let ext_note = ext_dir.path().join("portable-note.md");
        std_fs::write(&ext_note, "# Portable\n").unwrap();
        let ext_note_str = ext_note.to_string_lossy().into_owned();
        registry.authorize(&ext_note_str).unwrap();

        let sibling_written = write_loose_asset_for_authorized_note(
            &registry,
            &ext_note_str,
            "Clip Demo.mp4",
            &b64,
            &suppression,
        )
        .unwrap();
        let sibling_path = PathBuf::from(&sibling_written);
        assert!(sibling_path.exists());
        assert_eq!(sibling_path.parent().unwrap().file_name().unwrap(), "assets");
        assert_eq!(
            sibling_path.parent().unwrap().parent().unwrap(),
            std_fs::canonicalize(ext_dir.path()).unwrap()
        );
        let roundtrip_sibling =
            read_vault_binary_base64_with_external(None, &registry, &sibling_written).unwrap();
        assert_eq!(decode_base64(&roundtrip_sibling, 64).unwrap(), payload);

        // Rejects invalid base64.
        let bad = write_loose_asset_in_dir(app_dir.path(), "bad.png", "not-b64!", &suppression)
            .unwrap_err();
        assert_eq!(bad.code, "INVALID_BASE64");

        // Rejects symlinked loose-assets directory.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let app_sym = TempDir::new().unwrap();
            let outside = TempDir::new().unwrap();
            symlink(outside.path(), app_sym.path().join("loose-assets")).unwrap();
            let err =
                write_loose_asset_in_dir(app_sym.path(), "pic.png", &b64, &suppression).unwrap_err();
            assert_eq!(err.code, "UNSAFE_ASSET_PATH");
        }
    }

    #[test]
    fn list_vault_assets_scans_non_markdown_and_skips_dotfiles_beread_and_symlinks() {
        let vault = TempDir::new().unwrap();
        std_fs::create_dir_all(vault.path().join("assets/nested")).unwrap();
        std_fs::create_dir_all(vault.path().join("notes/assets")).unwrap();
        std_fs::create_dir_all(vault.path().join(".beread/snapshots")).unwrap();
        std_fs::create_dir_all(vault.path().join(".obsidian")).unwrap();

        std_fs::write(vault.path().join("assets/hero.png"), [1u8, 2, 3]).unwrap();
        std_fs::write(vault.path().join("assets/nested/clip.mp4"), [4u8, 5, 6, 7]).unwrap();
        std_fs::write(vault.path().join("notes/assets/spec.pdf"), [8u8, 9]).unwrap();
        std_fs::write(vault.path().join("notes/config.json"), b"{\"keep\":true}").unwrap();
        std_fs::write(vault.path().join("notes/assets/helper.sh"), b"#!/bin/sh\n").unwrap();
        std_fs::write(vault.path().join("notes/doc.md"), "# Doc\n").unwrap();
        std_fs::write(vault.path().join("readme.markdown"), "# Root\n").unwrap();
        std_fs::write(vault.path().join("page.mdx"), "# MDX\n").unwrap();
        std_fs::write(vault.path().join(".hidden.png"), [0u8]).unwrap();
        std_fs::write(vault.path().join(".beread/snapshots/blob.bin"), [0u8]).unwrap();
        std_fs::write(vault.path().join(".obsidian/icon.png"), [0u8]).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(
                vault.path().join("assets/hero.png"),
                vault.path().join("assets/link.png"),
            )
            .unwrap();
        }

        let assets = list_vault_assets_in_root(vault.path()).unwrap();
        let rels: Vec<&str> = assets.iter().map(|a| a.rel_path.as_str()).collect();
        assert_eq!(
            rels,
            vec![
                "assets/hero.png",
                "assets/nested/clip.mp4",
                "notes/assets/spec.pdf",
            ]
        );
        assert!(assets[0].in_root_assets);
        assert_eq!(assets[0].name, "hero.png");
        assert_eq!(assets[0].size_bytes, 3);
        assert!(assets[0].modified_ms.is_some());

        assert!(assets[1].in_root_assets);
        assert_eq!(assets[1].size_bytes, 4);

        assert!(!assets[2].in_root_assets);
        assert_eq!(assets[2].name, "spec.pdf");
        assert_eq!(assets[2].size_bytes, 2);

        // delete_empty_vault_dir_internal preserves directories containing hidden files,
        // scripts, or symlinks, and removes a directory only when truly empty.
        let dir_with_hidden = vault.path().join("notes/hidden-assets");
        std_fs::create_dir_all(&dir_with_hidden).unwrap();
        std_fs::write(dir_with_hidden.join(".keep"), b"").unwrap();
        assert!(
            !delete_empty_vault_dir_internal(vault.path(), "notes/hidden-assets").unwrap()
        );
        assert!(dir_with_hidden.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let dir_with_symlink = vault.path().join("notes/symlink-assets");
            std_fs::create_dir_all(&dir_with_symlink).unwrap();
            symlink(
                vault.path().join("assets/hero.png"),
                dir_with_symlink.join("linked.png"),
            )
            .unwrap();
            assert!(
                !delete_empty_vault_dir_internal(vault.path(), "notes/symlink-assets").unwrap()
            );
            assert!(dir_with_symlink.exists());
        }

        let truly_empty = vault.path().join("notes/empty-assets");
        std_fs::create_dir_all(&truly_empty).unwrap();
        assert!(delete_empty_vault_dir_internal(vault.path(), "notes/empty-assets").unwrap());
        assert!(!truly_empty.exists());
    }
}
