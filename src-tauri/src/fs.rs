//! Vault-sandboxed filesystem operations, atomic writes, and byte-preserving
//! surgical edits.

use crate::watcher::{SuppressionRegistry, WatcherManager};
use crate::CommandError;
use base64::Engine as _;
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

pub(crate) fn canonicalize_best_effort(path: &Path) -> PathBuf {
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
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "bmp" | "tif" | "tiff"
            | "heic" | "heif" | "ico" | "jfif" | "mp4" | "mov" | "webm" | "m4v" | "mkv" | "avi"
            | "ogv" | "3gp" | "mp3" | "wav" | "m4a" | "ogg" | "flac" | "aac" | "opus" | "weba"
            | "aiff" | "aif" | "pdf"
    )
}

fn has_safe_relative_components(
    canon_base: &Path,
    canon_target: &Path,
    allow_icloud_leaf: bool,
) -> bool {
    let Some(rel) = strip_prefix_within_dir(canon_target, canon_base) else {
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

fn validate_absolute_external_path<'a>(
    requested: &'a str,
    rel_err_code: &str,
    rel_err_prefix: &str,
) -> Result<(&'a str, &'a Path), CommandError> {
    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
    }
    let req_path = Path::new(trimmed);
    if req_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(CommandError::new(
            "PATH_TRAVERSAL",
            format!("Parent directory traversal ('..') is forbidden: {trimmed}"),
        ));
    }
    if !req_path.is_absolute() {
        return Err(CommandError::new(
            rel_err_code,
            format!("{rel_err_prefix}: {trimmed}"),
        ));
    }
    Ok((trimmed, req_path))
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
        let (trimmed, req_path) = validate_absolute_external_path(
            requested,
            "INVALID_PATH",
            "External file path must be absolute",
        )?;

        let canon = match std_fs::canonicalize(req_path) {
            Ok(resolved) => {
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
            }
            Err(_) if icloud_placeholder_sibling(req_path).is_some() => {
                let parent = req_path.parent().ok_or_else(|| {
                    CommandError::new(
                        "INVALID_PATH",
                        format!("External file has no parent: {trimmed}"),
                    )
                })?;
                let name = req_path.file_name().ok_or_else(|| {
                    CommandError::new(
                        "INVALID_PATH",
                        format!("External file has no name: {trimmed}"),
                    )
                })?;
                let canon_parent = std_fs::canonicalize(parent).map_err(|e| {
                    CommandError::io("Failed to canonicalize external file parent", e)
                })?;
                canon_parent.join(name)
            }
            Err(_) => {
                return Err(CommandError::new(
                    "NOT_FOUND",
                    format!("External file not found: {trimmed}"),
                ));
            }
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
        let (trimmed, req_path) = validate_absolute_external_path(
            requested,
            "PATH_OUTSIDE_VAULT",
            "Path is not an authorized external file",
        )?;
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
        let mut push_valid_dir = |dir: &Path| {
            if let Ok(meta) = std_fs::symlink_metadata(dir) {
                if !meta.file_type().is_symlink() && meta.is_dir() {
                    if let Ok(canon) = std_fs::canonicalize(dir) {
                        if !out.contains(&canon) {
                            out.push(canon);
                        }
                    }
                }
            }
        };
        if let Ok(guard) = self.loose_assets_roots.read() {
            for root in guard.iter() {
                push_valid_dir(root);
            }
        }
        push_valid_dir(&crate::logging::app_support_dir().join("loose-assets"));
        out
    }

    fn resolve_safe_sibling_media(&self, path: &Path, raw_checked: bool) -> Option<PathBuf> {
        if !raw_checked {
            if !path.is_absolute()
                || path.components().any(|c| matches!(c, Component::ParentDir))
            {
                return None;
            }
            if let Ok(raw_meta) = std_fs::symlink_metadata(path) {
                if raw_meta.file_type().is_symlink() || raw_meta.is_dir() {
                    return None;
                }
            }
        }
        let canon = canonicalize_best_effort(path);
        if canon != path {
            if let Ok(meta) = std_fs::symlink_metadata(&canon) {
                if meta.file_type().is_symlink() || meta.is_dir() {
                    return None;
                }
            }
        }
        let file_name = canon.file_name()?.to_str()?;
        let logical_name =
            parse_icloud_placeholder(file_name).unwrap_or_else(|| file_name.to_string());

        for loose_root in self.loose_assets_candidate_roots() {
            if has_safe_relative_components(&loose_root, &canon, true)
                && !is_markdown_name(&logical_name)
            {
                return Some(canon);
            }
        }

        if !is_safe_media_extension(&logical_name) {
            return None;
        }
        let guard = self.files.read().ok()?;
        for ext_file in guard.iter() {
            let Some(ext_parent) = ext_file.parent() else {
                continue;
            };
            if ext_parent.parent().is_none() {
                continue;
            }
            if has_safe_relative_components(ext_parent, &canon, true) {
                return Some(canon);
            }
        }
        None
    }

    /// Returns `true` if `path` is a safe sibling media file inside an authorized
    /// external file's parent directory or inside `<app_data_dir>/loose-assets` /
    /// `<app_support_dir>/loose-assets`.
    #[cfg(test)]
    pub fn is_safe_sibling_media(&self, path: &Path) -> bool {
        self.resolve_safe_sibling_media(path, false).is_some()
    }

    pub fn resolve_authorized_media_path(&self, requested: &str) -> Result<PathBuf, CommandError> {
        let (trimmed, req_path) = validate_absolute_external_path(
            requested,
            "PATH_OUTSIDE_VAULT",
            "Media path is outside active vault",
        )?;
        if let Ok(raw_meta) = std_fs::symlink_metadata(req_path) {
            if raw_meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "INVALID_PATH",
                    format!("Cannot access symbolic link as media asset: {trimmed}"),
                ));
            }
            if raw_meta.is_dir() {
                return Err(CommandError::new(
                    "PATH_OUTSIDE_VAULT",
                    format!("Path is not an authorized media asset: {trimmed}"),
                ));
            }
        }
        self.resolve_safe_sibling_media(req_path, true)
            .ok_or_else(|| {
                CommandError::new(
                    "PATH_OUTSIDE_VAULT",
                    format!("Path is not an authorized media asset: {trimmed}"),
                )
            })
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

#[derive(Clone, Copy)]
enum VaultRoot<'a> {
    Canonical(&'a Path),
    Raw(&'a Path),
}

impl<'a> From<&'a Path> for VaultRoot<'a> {
    fn from(path: &'a Path) -> Self {
        Self::Raw(path)
    }
}

impl<'a> VaultRoot<'a> {
    fn as_canonical(self) -> Result<std::borrow::Cow<'a, Path>, CommandError> {
        match self {
            Self::Canonical(p) => Ok(std::borrow::Cow::Borrowed(p)),
            Self::Raw(p) => std_fs::canonicalize(p)
                .map(std::borrow::Cow::Owned)
                .map_err(|e| CommandError::io("Failed to canonicalize vault root", e)),
        }
    }
}

fn resolve_vault_or_external(
    vault_root: Option<VaultRoot<'_>>,
    external: &ExternalFileRegistry,
    requested: &str,
    allow_file: bool,
    allow_media: bool,
) -> Result<ResolvedTarget, CommandError> {
    let vault_err = if let Some(root) = vault_root {
        let canon_root = root.as_canonical()?;
        match resolve_vault_path_canonical(&canon_root, requested, false) {
            Ok(target) => {
                return Ok(ResolvedTarget::Vault {
                    vault_root: canon_root.into_owned(),
                    target,
                });
            }
            Err(err) if err.code == "PATH_OUTSIDE_VAULT" => Some(err),
            Err(err) => return Err(err),
        }
    } else {
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return Err(CommandError::new("INVALID_PATH", "Path cannot be empty"));
        }
        if !Path::new(trimmed).is_absolute() {
            return Err(CommandError::new("NO_VAULT", "No vault directory is currently open"));
        }
        None
    };

    if allow_file {
        match external.resolve_authorized_file(requested) {
            Ok(target) => return Ok(ResolvedTarget::External { target }),
            Err(err) if !allow_media => return Err(vault_err.unwrap_or(err)),
            Err(_) => {}
        }
    }
    match external.resolve_authorized_media_path(requested) {
        Ok(target) => Ok(ResolvedTarget::External { target }),
        Err(ext_err) => match vault_err {
            Some(err) if !matches!(ext_err.code.as_str(), "INVALID_PATH" | "PATH_TRAVERSAL") => {
                Err(err)
            }
            _ => Err(ext_err),
        },
    }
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

#[derive(Deserialize)]
#[serde(untagged)]
enum Utf8OrBytes {
    Str(String),
    Bytes(Vec<u8>),
}

fn deserialize_utf8_or_bytes<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match Utf8OrBytes::deserialize(deserializer)? {
        Utf8OrBytes::Str(s) => Ok(s.into_bytes()),
        Utf8OrBytes::Bytes(b) => Ok(b),
    }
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

const SHA256_STREAM_CHUNK_BYTES: usize = 64 * 1024;

fn digest_to_hex(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Computes lowercase hex-encoded SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    digest_to_hex(&hasher.finalize())
}

/// Streams a file through SHA-256 in 64 KiB chunks, returning `(hex_digest, byte_len)`.
fn sha256_hex_file(path: &Path) -> Result<(String, usize), CommandError> {
    let mut file =
        std_fs::File::open(path).map_err(|e| CommandError::io("Failed to read file", e))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; SHA256_STREAM_CHUNK_BYTES];
    let mut total_bytes = 0usize;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| CommandError::io("Failed to read file", e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total_bytes = total_bytes.saturating_add(n);
    }
    Ok((digest_to_hex(&hasher.finalize()), total_bytes))
}

pub fn system_time_to_ms(t: SystemTime) -> Option<u64> {
    t.duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
}

#[cfg(target_os = "macos")]
fn normalize_unicode_nfc(s: &str) -> String {
    if s.is_ascii() {
        return s.to_string();
    }
    objc2_foundation::NSString::from_str(s)
        .precomposedStringWithCanonicalMapping()
        .to_string()
}

#[cfg(not(target_os = "macos"))]
fn normalize_unicode_nfc(s: &str) -> String {
    s.to_string()
}

fn apfs_fold_str(s: &str) -> String {
    if s.is_ascii() {
        s.to_ascii_lowercase()
    } else {
        normalize_unicode_nfc(s).to_lowercase()
    }
}

fn names_eq_apfs(a: &str, b: &str) -> bool {
    if a.is_ascii() && b.is_ascii() {
        a.eq_ignore_ascii_case(b)
    } else {
        apfs_fold_str(a) == apfs_fold_str(b)
    }
}

fn components_eq_apfs(a: Component<'_>, b: Component<'_>) -> bool {
    match (a, b) {
        (Component::Normal(sa), Component::Normal(sb)) => {
            names_eq_apfs(&sa.to_string_lossy(), &sb.to_string_lossy())
        }
        _ => a == b,
    }
}

fn paths_eq_apfs(a: &Path, b: &Path) -> bool {
    let mut ca = a.components();
    let mut cb = b.components();
    loop {
        match (ca.next(), cb.next()) {
            (Some(xa), Some(xb)) => {
                if !components_eq_apfs(xa, xb) {
                    return false;
                }
            }
            (None, None) => return true,
            _ => return false,
        }
    }
}

fn is_beread_dir_name(name: &str) -> bool {
    names_eq_apfs(name, ".beread")
}

fn is_git_dir_name(name: &str) -> bool {
    names_eq_apfs(name, ".git")
}

fn is_same_file_entry(a: &std_fs::Metadata, b: &std_fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    #[cfg(not(unix))]
    {
        let _ = (a, b);
        false
    }
}

/// Compares two directory/entry paths using exact canonical equality first, falling back to
/// APFS case/normalization folding ONLY when the filesystem confirms both paths resolve to
/// the exact same `(dev, ino)` directory/file identity (preventing `/vault` from matching
/// `/Vault` on case-sensitive volumes).
fn is_same_canonical_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    if !paths_eq_apfs(a, b) {
        return false;
    }
    match (std_fs::metadata(a), std_fs::metadata(b)) {
        (Ok(ma), Ok(mb)) => is_same_file_entry(&ma, &mb),
        _ => false,
    }
}

/// Strips `canon_base` from `target` using the volume's real directory identity rather than
/// unconditional case folding, so `/vault/file.md` never matches `/Vault` on a case-sensitive volume.
fn strip_prefix_within_dir(target: &Path, canon_base: &Path) -> Option<PathBuf> {
    if let Ok(rel) = target.strip_prefix(canon_base) {
        return Some(rel.to_path_buf());
    }
    let mut cp = target.components();
    let mut prefix = PathBuf::new();
    for cb in canon_base.components() {
        let xp = cp.next()?;
        if !components_eq_apfs(xp, cb) {
            return None;
        }
        prefix.push(xp.as_os_str());
    }
    if !is_same_canonical_dir(&prefix, canon_base) {
        return None;
    }
    let mut rel = PathBuf::new();
    for rest in cp {
        rel.push(rest.as_os_str());
    }
    Some(rel)
}

fn path_is_within_dir(target: &Path, canon_base: &Path) -> bool {
    strip_prefix_within_dir(target, canon_base).is_some()
}

fn is_in_beread_dir(canon_root: &Path, target: &Path) -> bool {
    strip_prefix_within_dir(target, canon_root)
        .and_then(|rel| {
            rel.components().next().and_then(|c| match c {
                Component::Normal(first) => Some(is_beread_dir_name(&first.to_string_lossy())),
                _ => None,
            })
        })
        .unwrap_or(false)
}

fn is_in_git_dir(canon_root: &Path, target: &Path) -> bool {
    strip_prefix_within_dir(target, canon_root)
        .map(|rel| {
            rel.components().any(|c| match c {
                Component::Normal(part) => is_git_dir_name(&part.to_string_lossy()),
                _ => false,
            })
        })
        .unwrap_or(false)
}

/// Returns the canonical active vault root. If `requested` is non-empty and its
/// canonical path differs from the active root (case- and normalization-insensitive),
/// returns `CommandError` with code `VAULT_MISMATCH`.
pub fn require_active_vault_root(
    vault: &VaultState,
    requested: Option<&str>,
) -> Result<PathBuf, CommandError> {
    let active_root = vault.get_root()?;
    let meta = std_fs::metadata(&active_root)
        .map_err(|e| CommandError::io("Failed to inspect active vault root", e))?;
    if !meta.is_dir() {
        return Err(CommandError::new(
            "NOT_A_DIRECTORY",
            format!(
                "Active vault root is not a directory: {}",
                active_root.display()
            ),
        ));
    }

    if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let canon_requested = std_fs::canonicalize(req).map_err(|_| {
            CommandError::new(
                "VAULT_MISMATCH",
                format!("Requested vault path does not match active vault: {req}"),
            )
        })?;
        if !is_same_canonical_dir(&canon_requested, &active_root) {
            return Err(CommandError::new(
                "VAULT_MISMATCH",
                format!("Requested vault path does not match active vault: {req}"),
            ));
        }
    }

    Ok(active_root)
}

pub fn normalize_rel_path(vault_root: &Path, target: &Path) -> String {
    let fallback;
    let rel = match target.strip_prefix(vault_root) {
        Ok(r) => r,
        Err(_) => match strip_prefix_within_dir(target, vault_root) {
            Some(r) => {
                fallback = r;
                fallback.as_path()
            }
            None => target,
        },
    };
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
    const SUFFIX: &str = ".icloud";
    let bytes = file_name.as_bytes();
    if bytes.len() > SUFFIX.len() + 1
        && bytes[0] == b'.'
        && bytes[bytes.len() - SUFFIX.len()..].eq_ignore_ascii_case(SUFFIX.as_bytes())
    {
        let inner = &file_name[1..file_name.len() - SUFFIX.len()];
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
    if name.is_ascii() {
        return name.eq_ignore_ascii_case(".git")
            || name.eq_ignore_ascii_case(".beread")
            || name.eq_ignore_ascii_case("node_modules")
            || name.eq_ignore_ascii_case(".ds_store")
            || name.eq_ignore_ascii_case(".trash")
            || name.eq_ignore_ascii_case("target");
    }
    let folded = apfs_fold_str(name);
    matches!(
        folded.as_str(),
        ".git" | ".beread" | "node_modules" | ".ds_store" | ".trash" | "target"
    )
}

fn resolve_vault_path_with_mode(
    canon_root: &Path,
    requested: &str,
    allow_beread: bool,
    follow_leaf_symlink: bool,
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

    let raw_candidate = if req_path.is_absolute() {
        req_path.to_path_buf()
    } else {
        canon_root.join(req_path)
    };
    let mut candidate = PathBuf::new();
    for comp in raw_candidate.components() {
        if !matches!(comp, Component::CurDir) {
            candidate.push(comp.as_os_str());
        }
    }

    let resolved = match std_fs::symlink_metadata(&candidate) {
        Ok(meta) => {
            if meta.file_type().is_symlink() && !follow_leaf_symlink {
                let parent = candidate.parent().ok_or_else(|| {
                    CommandError::new("INVALID_PATH", format!("Invalid path parent: {trimmed}"))
                })?;
                let file_name = candidate.file_name().ok_or_else(|| {
                    CommandError::new("INVALID_PATH", format!("Invalid path: {trimmed}"))
                })?;
                let canon_parent = std_fs::canonicalize(parent)
                    .map_err(|e| CommandError::io("Failed to canonicalize parent path", e))?;
                canon_parent.join(file_name)
            } else {
                std_fs::canonicalize(&candidate)
                    .map_err(|e| CommandError::io("Failed to canonicalize target path", e))?
            }
        }
        Err(_) => {
            // Walk up to the nearest existing ancestor (via symlink_metadata so
            // dangling symlinks are not skipped) and canonicalize it to prevent
            // symlink escapes through parent directories.
            let mut suffix_parts: Vec<std::ffi::OsString> = Vec::new();
            let mut cursor = candidate.as_path();
            while std_fs::symlink_metadata(cursor).is_err() {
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
        }
    };

    if !path_is_within_dir(&resolved, canon_root) {
        return Err(CommandError::new(
            "PATH_OUTSIDE_VAULT",
            format!("Path escapes active vault root: {trimmed}"),
        ));
    }

    if !allow_beread && is_in_beread_dir(canon_root, &resolved) {
        return Err(CommandError::new(
            "RESTRICTED_PATH",
            "Direct access to internal .beread metadata directory is forbidden",
        ));
    }

    if is_in_git_dir(canon_root, &resolved) {
        return Err(CommandError::new(
            "RESTRICTED_PATH",
            "Direct access to internal .git metadata directory is forbidden",
        ));
    }

    Ok(resolved)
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
    resolve_vault_path_with_mode(canon_root, requested, allow_beread, true)
}

/// Resolves a vault entry path without following a leaf symlink, while still
/// canonicalizing ancestor directories to block escapes and `.beread` access.
fn resolve_vault_entry_no_follow(
    canon_root: &Path,
    requested: &str,
    allow_beread: bool,
) -> Result<PathBuf, CommandError> {
    resolve_vault_path_with_mode(canon_root, requested, allow_beread, false)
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

#[cfg(target_os = "macos")]
const MAX_PRESERVED_XATTR_LIST_BYTES: usize = 1024 * 1024;
#[cfg(target_os = "macos")]
const MAX_PRESERVED_XATTR_VALUE_BYTES: usize = 4 * 1024 * 1024;

#[cfg(target_os = "macos")]
fn read_xattrs_best_effort(path: &Path) -> Vec<(std::ffi::CString, Vec<u8>)> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
        return Vec::new();
    };
    let list_len = unsafe {
        libc::listxattr(
            c_path.as_ptr(),
            std::ptr::null_mut(),
            0,
            libc::XATTR_NOFOLLOW,
        )
    };
    if list_len <= 0 || (list_len as usize) > MAX_PRESERVED_XATTR_LIST_BYTES {
        return Vec::new();
    }

    let mut name_buf = vec![0u8; list_len as usize];
    let actual_len = unsafe {
        libc::listxattr(
            c_path.as_ptr(),
            name_buf.as_mut_ptr() as *mut libc::c_char,
            name_buf.len(),
            libc::XATTR_NOFOLLOW,
        )
    };
    if actual_len <= 0 {
        return Vec::new();
    }

    let mut attrs = Vec::new();
    for raw_name in name_buf[..actual_len as usize].split(|&b| b == 0) {
        if raw_name.is_empty() {
            continue;
        }
        let Ok(c_name) = CString::new(raw_name) else {
            continue;
        };
        let val_len = unsafe {
            libc::getxattr(
                c_path.as_ptr(),
                c_name.as_ptr(),
                std::ptr::null_mut(),
                0,
                0,
                libc::XATTR_NOFOLLOW,
            )
        };
        if val_len < 0 || (val_len as usize) > MAX_PRESERVED_XATTR_VALUE_BYTES {
            continue;
        }
        if val_len == 0 {
            attrs.push((c_name, Vec::new()));
            continue;
        }
        let mut val_buf = vec![0u8; val_len as usize];
        let read_len = unsafe {
            libc::getxattr(
                c_path.as_ptr(),
                c_name.as_ptr(),
                val_buf.as_mut_ptr() as *mut libc::c_void,
                val_buf.len(),
                0,
                libc::XATTR_NOFOLLOW,
            )
        };
        if read_len >= 0 {
            val_buf.truncate(read_len as usize);
            attrs.push((c_name, val_buf));
        }
    }
    attrs
}

#[cfg(target_os = "macos")]
fn write_xattrs_best_effort(file: &std_fs::File, attrs: &[(std::ffi::CString, Vec<u8>)]) {
    use std::os::unix::io::AsRawFd;

    if attrs.is_empty() {
        return;
    }
    let fd = file.as_raw_fd();
    for (c_name, val) in attrs {
        let _ = unsafe {
            libc::fsetxattr(
                fd,
                c_name.as_ptr(),
                val.as_ptr() as *const libc::c_void,
                val.len(),
                0,
                0,
            )
        };
    }
}

#[cfg(not(target_os = "macos"))]
fn read_xattrs_best_effort(_path: &Path) -> Vec<()> {
    Vec::new()
}

#[cfg(not(target_os = "macos"))]
fn write_xattrs_best_effort(_file: &std_fs::File, _attrs: &[()]) {}

#[cfg(unix)]
fn fsync_dir(dir: &Path) {
    if let Ok(d) = std_fs::File::open(dir) {
        if let Err(e) = d.sync_all() {
            log::debug!("Directory fsync failed for '{}': {e}", dir.display());
        }
    }
}

#[cfg(not(unix))]
fn fsync_dir(_dir: &Path) {}

fn rollback_suppression_lease(suppression: &SuppressionRegistry, path: &Path) {
    // Passing an empty digest (which never matches a 64-hex SHA-256) causes
    // `SuppressionRegistry::check_and_consume` to drop the active lease immediately.
    let _ = suppression.check_and_consume(path, "");
}

struct SuppressionLeaseGuard<'a> {
    suppression: &'a SuppressionRegistry,
    path: &'a Path,
    committed: bool,
}

impl<'a> SuppressionLeaseGuard<'a> {
    fn register(suppression: &'a SuppressionRegistry, path: &'a Path, sha256: String) -> Self {
        suppression.register(path, sha256);
        Self {
            suppression,
            path,
            committed: false,
        }
    }

    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for SuppressionLeaseGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            rollback_suppression_lease(self.suppression, self.path);
        }
    }
}

/// Registers a self-write suppression token and atomically replaces `target`
/// via tempfile + permission/xattr preservation + fsync + atomic rename +
/// parent directory fsync, rolling back the suppression lease if persist fails.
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

    let existing_meta = std_fs::symlink_metadata(&canon_target).ok();
    let existing_perms = existing_meta
        .as_ref()
        .filter(|m| !m.file_type().is_symlink() && m.is_file())
        .map(|m| m.permissions());
    let existing_xattrs = if existing_perms.is_some() {
        read_xattrs_best_effort(&canon_target)
    } else {
        Vec::new()
    };

    let sha256 = sha256_hex(bytes);

    let mut tmp = NamedTempFile::new_in(&canon_parent)
        .map_err(|e| CommandError::io("Failed to create temp file for atomic write", e))?;
    tmp.write_all(bytes)
        .map_err(|e| CommandError::io("Failed to write temporary file", e))?;
    write_xattrs_best_effort(tmp.as_file(), &existing_xattrs);
    if let Some(perms) = existing_perms {
        if let Err(e) = tmp.as_file().set_permissions(perms) {
            log::warn!("Failed to preserve file permissions on atomic write: {e}");
        }
    }
    tmp.as_file()
        .sync_all()
        .map_err(|e| CommandError::io("Failed to fsync temporary file", e))?;

    let lease_guard = SuppressionLeaseGuard::register(suppression, &canon_target, sha256.clone());
    tmp.persist(&canon_target)
        .map_err(|e| CommandError::io("Failed to atomically replace target file", e.error))?;
    lease_guard.commit();
    fsync_dir(&canon_parent);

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

struct WalkOptions {
    follow_symlinks: bool,
    include_icloud_files: bool,
    sort_before_recurse: bool,
    need_dir_meta: bool,
    max_files: Option<usize>,
    cancel_gen: Option<u64>,
    read_dir_err_ctx: &'static str,
}

enum WalkEntry<T> {
    File(String, Option<String>, PathBuf, std_fs::Metadata),
    Dir(String, PathBuf, Option<std_fs::Metadata>, Vec<T>),
}

fn walk_should_stop(opts: &WalkOptions, emitted_files: usize) -> bool {
    opts.max_files.is_some_and(|max| emitted_files >= max) || is_search_cancelled(opts.cancel_gen)
}

#[allow(clippy::too_many_arguments)]
fn walk_vault_dir<T, F, E>(
    canon_root: &Path,
    dir: &Path,
    canon_dir: &Path,
    opts: &WalkOptions,
    active_dirs: &mut HashSet<PathBuf>,
    emitted_files: &mut usize,
    depth: usize,
    accept_file: &F,
    on_entry: &mut E,
) -> Result<Vec<T>, CommandError>
where
    F: Fn(&str) -> bool,
    E: FnMut(WalkEntry<T>) -> Option<T>,
{
    if depth >= MAX_VAULT_TRAVERSAL_DEPTH || walk_should_stop(opts, *emitted_files) {
        return Ok(Vec::new());
    }
    let read_dir = std_fs::read_dir(dir)
        .map_err(|e| CommandError::io(opts.read_dir_err_ctx, e))?;

    let mut files = Vec::new();
    let mut subdirs = Vec::new();

    for (idx, item) in read_dir.enumerate() {
        if (idx & 31) == 0 && walk_should_stop(opts, *emitted_files) {
            return Ok(Vec::new());
        }
        let Ok(entry) = item else { continue };
        let os_name = entry.file_name();
        let raw_name = os_name.to_string_lossy().into_owned();
        let icloud_logical = opts
            .include_icloud_files
            .then(|| parse_icloud_placeholder(&raw_name))
            .flatten();
        if should_skip_entry_name(&raw_name)
            || (raw_name.starts_with('.') && icloud_logical.is_none())
        {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        let path = entry.path();

        if ft.is_dir() {
            if !raw_name.starts_with('.') {
                let meta = opts.need_dir_meta.then(|| entry.metadata().ok()).flatten();
                subdirs.push((raw_name, path, canon_dir.join(&os_name), meta));
            }
        } else if ft.is_file() {
            if accept_file(icloud_logical.as_deref().unwrap_or(&raw_name)) {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        files.push((raw_name, icloud_logical, path, meta));
                    }
                }
            }
        } else if ft.is_symlink() && opts.follow_symlinks {
            // Only follow symlinks that resolve inside the vault root (and outside .beread).
            let Ok(canon) = std_fs::canonicalize(&path) else { continue };
            if !path_is_within_dir(&canon, canon_root) || is_in_beread_dir(canon_root, &canon) {
                continue;
            }
            let Ok(meta) = std_fs::metadata(&canon) else { continue };
            if meta.is_dir() && !raw_name.starts_with('.') && !active_dirs.contains(&canon) {
                subdirs.push((raw_name, path, canon, opts.need_dir_meta.then_some(meta)));
            } else if meta.is_file()
                && accept_file(icloud_logical.as_deref().unwrap_or(&raw_name))
            {
                files.push((raw_name, icloud_logical, path, meta));
            }
        }
    }

    if opts.sort_before_recurse {
        files.sort_by(|a, b| a.2.cmp(&b.2));
        subdirs.sort_by(|a, b| a.1.cmp(&b.1));
    }

    let mut out = Vec::new();
    for (raw_name, icloud_logical, path, meta) in files {
        if walk_should_stop(opts, *emitted_files) {
            return Ok(out);
        }
        *emitted_files += 1;
        if let Some(val) = on_entry(WalkEntry::File(raw_name, icloud_logical, path, meta)) {
            out.push(val);
        }
    }

    for (raw_name, path, canon_child, meta) in subdirs {
        if walk_should_stop(opts, *emitted_files) {
            return Ok(out);
        }
        if !active_dirs.insert(canon_child.clone()) {
            continue;
        }
        let children_res = walk_vault_dir(
            canon_root,
            &path,
            &canon_child,
            opts,
            active_dirs,
            emitted_files,
            depth + 1,
            accept_file,
            on_entry,
        );
        active_dirs.remove(&canon_child);
        let children = children_res?;
        if let Some(val) = on_entry(WalkEntry::Dir(raw_name, path, meta, children)) {
            out.push(val);
        }
    }

    Ok(out)
}

fn read_dir_entries_canonical(
    canon_root: &Path,
    canon_dir: &Path,
) -> Result<Vec<VaultEntry>, CommandError> {
    let opts = WalkOptions {
        follow_symlinks: true,
        include_icloud_files: true,
        sort_before_recurse: false,
        need_dir_meta: true,
        max_files: None,
        cancel_gen: None,
        read_dir_err_ctx: "Failed to read vault directory",
    };
    let mut active_dirs = HashSet::from([canon_dir.to_path_buf()]);
    let mut emitted = 0usize;
    let mut entries = walk_vault_dir(
        canon_root,
        canon_dir,
        canon_dir,
        &opts,
        &mut active_dirs,
        &mut emitted,
        0,
        &|_| true,
        &mut |entry| match entry {
            WalkEntry::File(raw_name, icloud_logical, path, meta) => {
                let is_icloud_placeholder = icloud_logical.is_some();
                let (name, rel_path) = match icloud_logical {
                    Some(logical) => {
                        let rel = normalize_rel_path(canon_root, &path.with_file_name(&logical));
                        (logical, rel)
                    }
                    None => (raw_name, normalize_rel_path(canon_root, &path)),
                };
                let is_markdown = is_markdown_name(&name);
                Some(VaultEntry {
                    name,
                    path: rel_path,
                    abs_path: path.to_string_lossy().into_owned(),
                    is_dir: false,
                    is_markdown,
                    is_icloud_placeholder,
                    size: meta.len(),
                    modified_ms: meta.modified().ok().and_then(system_time_to_ms),
                    children: Vec::new(),
                })
            }
            WalkEntry::Dir(raw_name, path, meta, mut children) => {
                children.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
                Some(VaultEntry {
                    name: raw_name,
                    path: normalize_rel_path(canon_root, &path),
                    abs_path: path.to_string_lossy().into_owned(),
                    is_dir: true,
                    is_markdown: false,
                    is_icloud_placeholder: false,
                    size: 0,
                    modified_ms: meta
                        .and_then(|m| m.modified().ok())
                        .and_then(system_time_to_ms),
                    children,
                })
            }
        },
    )?;
    entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
    Ok(entries)
}

#[cfg(test)]
fn read_dir_entries(vault_root: &Path, dir: &Path) -> Result<Vec<VaultEntry>, CommandError> {
    let canon_root = std_fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());
    let canon_dir = if vault_root == dir {
        canon_root.clone()
    } else {
        std_fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())
    };
    read_dir_entries_canonical(&canon_root, &canon_dir)
}

#[tauri::command]
pub async fn open_vault(
    path: String,
    vault: State<'_, VaultState>,
    _watcher: State<'_, WatcherManager>,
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

    let watch_app = app.clone();
    let watch_canon = canon.clone();
    let watch_suppression = suppression.inner().clone();
    let watch_result = tokio::task::spawn_blocking(move || {
        watch_app
            .state::<WatcherManager>()
            .start(watch_app.clone(), watch_canon, watch_suppression)
    })
    .await
    .map_err(|e| {
        CommandError::new(
            "TASK_ERROR",
            format!("Blocking watcher start task failed: {e}"),
        )
    })
    .and_then(|res| res);

    if let Err(err) = watch_result {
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

    if let Err(err) = app.asset_protocol_scope().allow_directory(&canon, true) {
        log::warn!("open_vault failed to allow vault directory in asset protocol scope: {err}");
    }

    let info = build_vault_info(&canon);
    log::info!(
        "Vault opened: name={}, icloud={}",
        info.name,
        info.is_icloud_drive
    );
    Ok(info)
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
                std_fs::canonicalize(&probe_path)
                    .ok()
                    .filter(|canon| canon.is_dir())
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
        let meta = resolve_existing_or_icloud_placeholder(&canon).and_then(|(target, _, m)| {
            if m.file_type().is_symlink() {
                std_fs::metadata(&target).ok()
            } else {
                Some(m)
            }
        });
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
    app: AppHandle,
    external: State<'_, ExternalFileRegistry>,
) -> Result<Vec<ExternalFileEntry>, CommandError> {
    let external = external.inner().clone();
    let entries = run_blocking(move || register_external_files_internal(&external, &paths)).await?;
    let asset_scope = app.asset_protocol_scope();
    let mut allowed_parents = HashSet::new();
    for entry in &entries {
        if entry.parent_dir.is_empty() || !allowed_parents.insert(entry.parent_dir.as_str()) {
            continue;
        }
        let parent = Path::new(&entry.parent_dir);
        if parent.parent().is_some() {
            if let Err(err) = asset_scope.allow_directory(parent, true) {
                log::warn!(
                    "register_external_files failed to allow parent in asset protocol scope: {err}"
                );
            }
        }
    }
    Ok(entries)
}

#[tauri::command]
pub async fn unregister_external_file(
    path: String,
    external: State<'_, ExternalFileRegistry>,
) -> Result<(), CommandError> {
    let external = external.inner().clone();
    run_blocking(move || external.unauthorize(&path)).await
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
    let meta = match std_fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std_fs::create_dir_all(dir)
                .map_err(|err| CommandError::io(&format!("Failed to create {label} directory"), err))?;
            std_fs::symlink_metadata(dir)
                .map_err(|err| CommandError::io(&format!("Failed to inspect {label} directory"), err))?
        }
        Err(e) => {
            return Err(CommandError::io(
                &format!("Failed to inspect {label} directory"),
                e,
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(CommandError::new(
            "UNSAFE_ASSET_PATH",
            format!("Refusing to use unsafe {label} directory"),
        ));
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

fn write_loose_asset_to_subdir(
    parent_dir: &Path,
    parent_label: &str,
    subdir_name: &str,
    subdir_label: &str,
    file_name: &str,
    bytes: &[u8],
    suppression: &SuppressionRegistry,
) -> Result<String, CommandError> {
    ensure_non_symlink_dir(parent_dir, parent_label)?;
    let subdir = parent_dir.join(subdir_name);
    ensure_non_symlink_dir(&subdir, subdir_label)?;
    let canon_dir = std_fs::canonicalize(&subdir).map_err(|e| {
        CommandError::io(&format!("Failed to canonicalize {subdir_label} directory"), e)
    })?;
    let target = allocate_unique_loose_asset_target(&canon_dir, file_name)?;
    let vault_read = vault_read_guard();
    let _write_guard = acquire_file_write_guard(vault_read, &target);
    let _meta = atomic_write_bytes(&target, bytes, suppression)?;
    let final_path = std_fs::canonicalize(&target).unwrap_or(target);
    Ok(final_path.to_string_lossy().into_owned())
}

fn write_loose_asset_internal(
    app_data_dir: &Path,
    note_target: Option<(&ExternalFileRegistry, &str)>,
    file_name: &str,
    base64_data: &str,
    suppression: &SuppressionRegistry,
) -> Result<String, CommandError> {
    let bytes = decode_base64(base64_data, MAX_BINARY_ASSET_WRITE_BYTES)?;
    if let Some((external, note_path)) = note_target {
        let sibling_res = (|| -> Result<String, CommandError> {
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
            write_loose_asset_to_subdir(
                parent,
                "external note parent",
                "assets",
                "sibling assets",
                file_name,
                &bytes,
                suppression,
            )
        })();
        match sibling_res {
            Ok(saved) => return Ok(saved),
            Err(err) if err.code == "PATH_TRAVERSAL" => return Err(err),
            Err(err) => {
                log::warn!(
                    "write_loose_asset falling back to app_data loose-assets after sibling write error: {err}"
                );
            }
        }
    }
    write_loose_asset_to_subdir(
        app_data_dir,
        "app data",
        "loose-assets",
        "loose-assets",
        file_name,
        &bytes,
        suppression,
    )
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
    let suppression = suppression.inner().clone();
    run_blocking(move || {
        external.register_loose_assets_root(app_data_dir.join("loose-assets"));
        let note_ref = note_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|np| (&external, np));
        write_loose_asset_internal(&app_data_dir, note_ref, &file_name, &base64_data, &suppression)
    })
    .await
}

fn list_vault_assets_in_root<'a>(
    root: impl Into<VaultRoot<'a>>,
) -> Result<Vec<VaultAssetEntry>, CommandError> {
    let canon_root = root.into().as_canonical()?;
    let opts = WalkOptions {
        follow_symlinks: false,
        include_icloud_files: false,
        sort_before_recurse: false,
        need_dir_meta: false,
        max_files: Some(MAX_VAULT_ASSETS),
        cancel_gen: None,
        read_dir_err_ctx: "Failed to read vault directory for assets",
    };
    let mut active_dirs = HashSet::from([canon_root.to_path_buf()]);
    let mut emitted = 0usize;
    let mut assets = Vec::new();
    let _: Vec<()> = walk_vault_dir(
        &canon_root,
        &canon_root,
        &canon_root,
        &opts,
        &mut active_dirs,
        &mut emitted,
        0,
        &|name| !is_markdown_name(name) && is_safe_media_extension(name),
        &mut |entry| {
            if let WalkEntry::File(raw_name, _, path, meta) = entry {
                let rel_path = normalize_rel_path(&canon_root, &path);
                let in_root_assets = rel_path
                    .get(..7)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("assets/"));
                assets.push(VaultAssetEntry {
                    path: path.to_string_lossy().into_owned(),
                    rel_path,
                    name: raw_name,
                    size_bytes: meta.len(),
                    modified_ms: meta.modified().ok().and_then(system_time_to_ms),
                    in_root_assets,
                });
            }
            None
        },
    )?;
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
    run_blocking(move || list_vault_assets_in_root(VaultRoot::Canonical(&root))).await
}

#[tauri::command]
pub async fn list_vault_tree(vault: State<'_, VaultState>) -> Result<Vec<VaultEntry>, CommandError> {
    let root = vault.get_root()?;
    run_blocking(move || read_dir_entries_canonical(&root, &root)).await
}

fn is_icloud_placeholder_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| parse_icloud_placeholder(name).is_some())
}

fn icloud_placeholder_err() -> CommandError {
    CommandError::new(
        "ICLOUD_PLACEHOLDER",
        "File is an undownloaded iCloud placeholder; download via Finder/iCloud first",
    )
}

fn ensure_not_icloud_placeholder(target: &Path, check_sibling: bool) -> Result<(), CommandError> {
    if is_icloud_placeholder_path(target)
        || (check_sibling && icloud_placeholder_sibling(target).is_some())
    {
        return Err(icloud_placeholder_err());
    }
    Ok(())
}

/// Verifies `target` is not an iCloud placeholder (nor shadowed by one when missing)
/// and returns the single `symlink_metadata(target)` result so callers do not re-stat it.
fn inspect_write_target_not_icloud(
    target: &Path,
) -> Result<Result<std_fs::Metadata, std::io::Error>, CommandError> {
    ensure_not_icloud_placeholder(target, false)?;
    let meta_res = std_fs::symlink_metadata(target);
    if meta_res.is_err() && icloud_placeholder_sibling(target).is_some() {
        return Err(icloud_placeholder_err());
    }
    Ok(meta_res)
}

fn inspect_regular_non_symlink_file(
    vault_root: Option<&Path>,
    raw_path: &str,
    target: &Path,
    symlink_err_prefix: &str,
    not_found_prefix: &str,
    is_dir_prefix: &str,
) -> Result<std_fs::Metadata, CommandError> {
    ensure_not_icloud_placeholder(target, true)?;

    let raw_candidate = {
        let p = Path::new(raw_path.trim());
        if p.is_absolute() {
            p.to_path_buf()
        } else if let Some(root) = vault_root {
            root.join(p)
        } else {
            p.to_path_buf()
        }
    };
    if raw_candidate != target {
        if let Ok(raw_meta) = std_fs::symlink_metadata(&raw_candidate) {
            if raw_meta.file_type().is_symlink() {
                return Err(CommandError::new(
                    "INVALID_PATH",
                    format!("{symlink_err_prefix}: {raw_path}"),
                ));
            }
        }
    }

    let meta = std_fs::symlink_metadata(target).map_err(|_| {
        CommandError::new("NOT_FOUND", format!("{not_found_prefix}: {raw_path}"))
    })?;
    if meta.file_type().is_symlink() {
        return Err(CommandError::new(
            "INVALID_PATH",
            format!("{symlink_err_prefix}: {raw_path}"),
        ));
    }
    if meta.is_dir() {
        return Err(CommandError::new(
            "IS_A_DIRECTORY",
            format!("{is_dir_prefix}: {raw_path}"),
        ));
    }
    Ok(meta)
}

fn resolve_existing_or_icloud_placeholder(target: &Path) -> Option<(PathBuf, bool, std_fs::Metadata)> {
    if let Ok(meta) = std_fs::symlink_metadata(target) {
        return Some((target.to_path_buf(), is_icloud_placeholder_path(target), meta));
    }
    let placeholder = icloud_placeholder_sibling(target)?;
    let meta = std_fs::symlink_metadata(&placeholder).ok()?;
    Some((placeholder, true, meta))
}

fn read_vault_file_internal(
    vault_root: Option<VaultRoot<'_>>,
    external: &ExternalFileRegistry,
    path: &str,
) -> Result<FileDocument, CommandError> {
    let resolved = resolve_vault_or_external(vault_root, external, path, true, false)?;
    let target = resolved.target();
    ensure_not_icloud_placeholder(target, false)?;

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
    run_blocking(move || {
        read_vault_file_internal(root.as_deref().map(VaultRoot::Canonical), &external, &path)
    })
    .await
}

fn write_vault_file_internal(
    vault_root: Option<VaultRoot<'_>>,
    external: &ExternalFileRegistry,
    path: &str,
    content: &str,
    expected_sha256: Option<String>,
    suppression: &SuppressionRegistry,
) -> Result<WriteResult, CommandError> {
    let vault_read = vault_read_guard();
    let resolved = resolve_vault_or_external(vault_root, external, path, true, false)?;
    let target = resolved.target();
    let rel_path = resolved.rel_path();
    let _write_guard = acquire_file_write_guard(vault_read, target);

    let existing_meta = inspect_write_target_not_icloud(target)?;

    if let Some(expected) = expected_sha256 {
        match existing_meta {
            Ok(_) => {
                let (current_sha, _) = sha256_hex_file(target)?;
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
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                log::warn!(
                    "Write conflict (CONFLICT) on '{}': file was deleted on disk since last read",
                    rel_path
                );
                return Err(CommandError::new(
                    "CONFLICT",
                    "File was deleted on disk since last read; refusing to overwrite",
                ));
            }
            Err(e) => {
                return Err(CommandError::io("Failed to inspect existing file", e));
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
            root.as_deref().map(VaultRoot::Canonical),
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
    vault_root: Option<VaultRoot<'_>>,
    external: &ExternalFileRegistry,
    patch: SurgicalTextPatch,
    suppression: &SuppressionRegistry,
) -> Result<SurgicalPatchResult, CommandError> {
    let vault_read = vault_read_guard();
    let resolved =
        resolve_vault_or_external(vault_root, external, &patch.file_path, true, false)?;
    let target = resolved.target();
    let rel_path = resolved.rel_path();
    let _write_guard = acquire_file_write_guard(vault_read, target);

    let _ = inspect_write_target_not_icloud(target)?;

    let bytes = std_fs::read(target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound && patch.expected_base_sha256.is_some() {
            CommandError::new(
                "CONFLICT",
                "Base file was deleted externally before surgical patch",
            )
        } else {
            CommandError::io("Failed to read file for surgical patch", e)
        }
    })?;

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
        surgical_patch_file_internal(
            root.as_deref().map(VaultRoot::Canonical),
            &external,
            patch,
            &suppression,
        )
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
        if inspect_write_target_not_icloud(&target)?.is_ok() {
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

/// Standard RFC 4648 base64 encoder backed by the `base64` crate.
pub fn encode_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Standard RFC 4648 base64 decoder backed by the `base64` crate that ignores
/// ASCII whitespace, validates length/padding, and enforces `max_bytes` before
/// decoding.
pub fn decode_base64(input: &str, max_bytes: usize) -> Result<Vec<u8>, CommandError> {
    let bytes = input.as_bytes();
    let mut non_ws_len = 0usize;
    let mut has_ws = false;
    let mut prev = 0u8;
    let mut last = 0u8;
    for &b in bytes {
        if b.is_ascii_whitespace() {
            has_ws = true;
        } else {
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

    let decoded = if has_ws {
        let mut cleaned = Vec::with_capacity(non_ws_len);
        cleaned.extend(bytes.iter().copied().filter(|b| !b.is_ascii_whitespace()));
        base64::engine::general_purpose::STANDARD.decode(&cleaned)
    } else {
        base64::engine::general_purpose::STANDARD.decode(bytes)
    }
    .map_err(|e| CommandError::new("INVALID_BASE64", format!("Invalid base64 payload: {e}")))?;

    if decoded.len() > max_bytes {
        return Err(CommandError::new(
            "PAYLOAD_TOO_LARGE",
            format!("Binary payload exceeds maximum size of {max_bytes} bytes"),
        ));
    }

    Ok(decoded)
}

fn write_vault_binary_file_internal<'a>(
    root: impl Into<VaultRoot<'a>>,
    rel_path: &str,
    data_base64: &str,
    suppression: &SuppressionRegistry,
) -> Result<String, CommandError> {
    let bytes = decode_base64(data_base64, MAX_BINARY_ASSET_WRITE_BYTES)?;
    let canon_root = root.into().as_canonical()?;
    let vault_read = vault_read_guard();
    let target = resolve_vault_path_canonical(&canon_root, rel_path, false)?;
    let _write_guard = acquire_file_write_guard(vault_read, &target);
    if paths_eq_apfs(&target, &canon_root) {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot write binary file at vault root",
        ));
    }
    if let Ok(meta) = inspect_write_target_not_icloud(&target)? {
        if meta.is_dir() || (meta.file_type().is_symlink() && target.is_dir()) {
            return Err(CommandError::new(
                "IS_A_DIRECTORY",
                format!("Target path is a directory: {rel_path}"),
            ));
        }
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
    run_blocking(move || {
        write_vault_binary_file_internal(
            VaultRoot::Canonical(&root),
            &rel_path,
            &data_base64,
            &suppression,
        )
    })
    .await
}

fn read_binary_base64_from_resolved(
    resolved: &ResolvedTarget,
    path: &str,
) -> Result<String, CommandError> {
    let target = resolved.target();
    let vault_root = match resolved {
        ResolvedTarget::Vault { vault_root, .. } => {
            if target == vault_root.as_path() {
                return Err(CommandError::new(
                    "IS_A_DIRECTORY",
                    "Cannot read vault root directory as binary file",
                ));
            }
            Some(vault_root.as_path())
        }
        ResolvedTarget::External { .. } => None,
    };

    let meta = inspect_regular_non_symlink_file(
        vault_root,
        path,
        target,
        "Cannot read symbolic link as binary asset",
        "Binary asset not found",
        "Target path is a directory",
    )?;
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

fn read_vault_binary_base64_with_external(
    vault_root: Option<VaultRoot<'_>>,
    external: &ExternalFileRegistry,
    path: &str,
) -> Result<String, CommandError> {
    let resolved = resolve_vault_or_external(vault_root, external, path, false, true)?;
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
    let loose_assets_root = resolve_app_data_dir(&app).join("loose-assets");
    run_blocking(move || {
        external.register_loose_assets_root(loose_assets_root);
        read_vault_binary_base64_with_external(
            root.as_deref().map(VaultRoot::Canonical),
            &external,
            &path,
        )
    })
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

pub(crate) fn vault_read_guard() -> std::sync::RwLockReadGuard<'static, ()> {
    VAULT_WRITE_LOCK.read().unwrap_or_else(|e| e.into_inner())
}

pub(crate) struct FileWriteGuard {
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

pub(crate) fn acquire_file_write_guard(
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
    vault_root: Option<VaultRoot<'_>>,
    external: &ExternalFileRegistry,
    path: &str,
) -> Result<Option<FileStat>, CommandError> {
    let resolved = resolve_vault_or_external(vault_root, external, path, true, false)?;
    let target = resolved.target();

    let Some((actual_target, is_icloud_placeholder, link_meta)) =
        resolve_existing_or_icloud_placeholder(target)
    else {
        return Ok(None);
    };
    let meta = if link_meta.file_type().is_symlink() {
        std_fs::metadata(&actual_target)
            .map_err(|e| CommandError::io("Failed to stat file", e))?
    } else {
        link_meta
    };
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

    let (sha256, byte_len) = sha256_hex_file(&actual_target)?;

    Ok(Some(FileStat {
        path: actual_target.to_string_lossy().into_owned(),
        rel_path,
        sha256,
        byte_len,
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
    run_blocking(move || {
        stat_vault_file_internal(root.as_deref().map(VaultRoot::Canonical), &external, &path)
    })
    .await
}

fn create_vault_folder_with_root(root: VaultRoot<'_>, rel_path: &str) -> Result<(), CommandError> {
    let canon_root = root.as_canonical()?;
    let target = resolve_vault_path_canonical(&canon_root, rel_path, false)?;
    if target == canon_root.as_ref() {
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

#[allow(dead_code)]
pub fn create_vault_folder_internal(vault_root: &Path, rel_path: &str) -> Result<(), CommandError> {
    create_vault_folder_with_root(VaultRoot::Raw(vault_root), rel_path)
}

#[tauri::command]
pub async fn create_vault_folder(
    rel_path: String,
    vault: State<'_, VaultState>,
) -> Result<(), CommandError> {
    let root = vault.get_root()?;
    run_blocking(move || create_vault_folder_with_root(VaultRoot::Canonical(&root), &rel_path))
        .await
}

#[cfg(test)]
pub fn rename_vault_entry_internal(
    vault_root: &Path,
    from_path: &str,
    to_path: &str,
) -> Result<String, CommandError> {
    rename_vault_entry_with_snapshots(vault_root, from_path, to_path, None)
}

fn rename_vault_entry_with_root(
    root: VaultRoot<'_>,
    from_path: &str,
    to_path: &str,
    snapshots: Option<&crate::snapshots::SnapshotStore>,
) -> Result<String, CommandError> {
    let _write_guard = vault_write_guard();
    let canon_root = root.as_canonical()?;
    let src = resolve_vault_entry_no_follow(&canon_root, from_path, false)?;
    if is_same_canonical_dir(&src, &canon_root) {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot rename vault root directory",
        ));
    }
    let src_meta = std_fs::symlink_metadata(&src).map_err(|_| {
        CommandError::new(
            "NOT_FOUND",
            format!("Source entry not found: {from_path}"),
        )
    })?;
    let src_is_symlink = src_meta.file_type().is_symlink();
    let src_is_dir = !src_is_symlink && src_meta.is_dir();

    let dst = resolve_vault_entry_no_follow(&canon_root, to_path, false)?;
    if is_same_canonical_dir(&dst, &canon_root) {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Target path cannot be vault root directory",
        ));
    }

    if src_is_dir && !is_same_canonical_dir(&dst, &src) && path_is_within_dir(&dst, &src) {
        return Err(CommandError::new(
            "INVALID_MOVE",
            "Cannot move a folder into itself or a subfolder",
        ));
    }

    let actual_dst = if let Ok(dst_meta) = std_fs::symlink_metadata(&dst) {
        if paths_eq_apfs(&src, &dst) && is_same_file_entry(&src_meta, &dst_meta) {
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
        while !is_same_canonical_dir(cursor, &canon_root) {
            if let Ok(meta) = std_fs::symlink_metadata(cursor) {
                if meta.file_type().is_symlink() || !meta.is_dir() {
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

    let final_path = if src_is_symlink {
        actual_dst
    } else {
        std_fs::canonicalize(&actual_dst).unwrap_or(actual_dst)
    };
    if let Some(store) = snapshots {
        store.remap_entry_paths(&canon_root, &src, &final_path);
    }
    Ok(final_path.to_string_lossy().into_owned())
}

#[allow(dead_code)]
pub fn rename_vault_entry_with_snapshots(
    vault_root: &Path,
    from_path: &str,
    to_path: &str,
    snapshots: Option<&crate::snapshots::SnapshotStore>,
) -> Result<String, CommandError> {
    rename_vault_entry_with_root(VaultRoot::Raw(vault_root), from_path, to_path, snapshots)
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
        rename_vault_entry_with_root(
            VaultRoot::Canonical(&root),
            &from_path,
            &to_path,
            Some(&store),
        )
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

fn duplicate_vault_file_internal<'a>(
    root: impl Into<VaultRoot<'a>>,
    path: &str,
    suppression: &SuppressionRegistry,
) -> Result<WriteResult, CommandError> {
    let _write_guard = vault_write_guard();
    let canon_root = root.into().as_canonical()?;
    let src = resolve_vault_path_canonical(&canon_root, path, false)?;
    if src == canon_root.as_ref() {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot duplicate vault root directory",
        ));
    }

    let _meta = inspect_regular_non_symlink_file(
        Some(&canon_root),
        path,
        &src,
        "Cannot duplicate symbolic link",
        "Source file not found",
        "Cannot duplicate a directory",
    )?;

    let canon_parent = src.parent().ok_or_else(|| {
        CommandError::new("INVALID_PATH", "Source file has no parent directory")
    })?;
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

    let lease_guard = SuppressionLeaseGuard::register(suppression, &dest, sha256.clone());
    if let Err(e) = dest_file.write_all(&bytes).and_then(|()| dest_file.sync_all()) {
        let _ = std_fs::remove_file(&dest);
        drop(lease_guard);
        return Err(CommandError::io("Failed to write duplicated file", e));
    }
    lease_guard.commit();
    drop(dest_file);
    fsync_dir(canon_parent);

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
    run_blocking(move || {
        duplicate_vault_file_internal(VaultRoot::Canonical(&root), &path, &suppression)
    })
    .await
}

fn delete_empty_vault_dir_internal<'a>(
    root: impl Into<VaultRoot<'a>>,
    path: &str,
) -> Result<bool, CommandError> {
    let _write_guard = vault_write_guard();
    let canon_root = root.into().as_canonical()?;
    let target = resolve_vault_entry_no_follow(&canon_root, path, false)?;
    if is_same_canonical_dir(&target, &canon_root) {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot delete vault root directory",
        ));
    }

    match std_fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Ok(false);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(CommandError::io("Failed to inspect directory", e)),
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
    run_blocking(move || delete_empty_vault_dir_internal(VaultRoot::Canonical(&root), &path)).await
}

fn delete_vault_entry_internal<'a>(
    root: impl Into<VaultRoot<'a>>,
    path: &str,
) -> Result<(), CommandError> {
    let _write_guard = vault_write_guard();
    let canon_root = root.into().as_canonical()?;
    let target = resolve_vault_entry_no_follow(&canon_root, path, false)?;
    if is_same_canonical_dir(&target, &canon_root) {
        return Err(CommandError::new(
            "INVALID_PATH",
            "Cannot delete vault root directory",
        ));
    }
    let meta = std_fs::symlink_metadata(&target).map_err(|_| {
        CommandError::new("NOT_FOUND", format!("Entry not found: {path}"))
    })?;
    if meta.file_type().is_symlink() {
        #[cfg(windows)]
        {
            if let Err(err) = std_fs::remove_file(&target) {
                std_fs::remove_dir(&target)
                    .map_err(|_| CommandError::io("Failed to remove symbolic link", err))?;
            }
        }
        #[cfg(not(windows))]
        {
            std_fs::remove_file(&target)
                .map_err(|e| CommandError::io("Failed to remove symbolic link", e))?;
        }
        return Ok(());
    }
    trash::delete(&target).map_err(|e| {
        CommandError::new("TRASH_ERROR", format!("Failed to move entry to Trash: {e}"))
    })?;
    Ok(())
}

#[tauri::command]
pub async fn delete_vault_entry(
    path: String,
    vault: State<'_, VaultState>,
) -> Result<(), CommandError> {
    let root = vault.get_root()?;
    let res =
        run_blocking(move || delete_vault_entry_internal(VaultRoot::Canonical(&root), &path))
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
    let loose_assets_root = resolve_app_data_dir(&app).join("loose-assets");
    run_blocking(move || {
        external.register_loose_assets_root(loose_assets_root);
        let resolved = resolve_vault_or_external(
            root.as_deref().map(VaultRoot::Canonical),
            &external,
            &path,
            true,
            true,
        )?;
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
        let resolved = resolve_vault_or_external(
            root.as_deref().map(VaultRoot::Canonical),
            &external,
            &path,
            true,
            false,
        )?;
        let Some((download_target, _, _)) =
            resolve_existing_or_icloud_placeholder(resolved.target())
        else {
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

/// Allocation-free ASCII case-insensitive substring check using SIMD `memchr`.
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
    let first_lo = needle_lower[0];
    let first_hi = first_lo.to_ascii_uppercase();
    let tail = &needle_lower[1..];
    let mut pos = 0usize;
    while pos + n_len <= h.len() {
        let slice = &h[pos..=h.len() - n_len];
        let rel = if first_lo == first_hi {
            memchr::memchr(first_lo, slice)
        } else {
            memchr::memchr2(first_lo, first_hi, slice)
        };
        let Some(offset) = rel else {
            return false;
        };
        let start = pos + offset;
        if h[start + 1..start + n_len].eq_ignore_ascii_case(tail) {
            return true;
        }
        pos = start + 1;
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

struct SearchQuery<'a> {
    lower: &'a str,
    is_ascii: bool,
    generation: Option<u64>,
}

fn search_single_file(
    canon_root: &Path,
    file_path: &Path,
    file_size: u64,
    query: &SearchQuery<'_>,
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

    let mut match_line = |idx: usize, line: &str| -> Option<bool> {
        if (idx & 255) == 0 && is_search_cancelled(query.generation) {
            return Some(true);
        }
        let matched = if query.is_ascii {
            contains_ascii_case_insensitive(line, query.lower.as_bytes())
        } else {
            line.to_lowercase().contains(query.lower)
        };
        if matched {
            matches.push(SearchMatch {
                path: path_str.clone(),
                rel_path: rel_path.clone(),
                file_name: file_name.clone(),
                line: idx + 1,
                snippet: build_search_snippet(line, query.lower),
            });
            if matches.len() >= MAX_SEARCH_MATCHES {
                return Some(false);
            }
        }
        None
    };

    if file_size > STREAM_SEARCH_THRESHOLD_BYTES {
        let Ok(file) = std_fs::File::open(file_path) else {
            return false;
        };
        let mut reader = BufReader::with_capacity(STREAM_SEARCH_BUF_BYTES, file);
        let mut raw_line = Vec::with_capacity(1024);
        let mut line_idx = 0usize;
        loop {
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
            if let Some(cancelled) = match_line(line_idx, line) {
                return cancelled;
            }
            line_idx += 1;
        }
        return false;
    }

    let Ok(content) = std_fs::read_to_string(file_path) else {
        return false;
    };
    for (idx, line) in content.lines().enumerate() {
        if let Some(cancelled) = match_line(idx, line) {
            return cancelled;
        }
    }
    false
}

fn search_vault_with_root<'a>(
    root: impl Into<VaultRoot<'a>>,
    query: &str,
    generation: Option<u64>,
) -> Result<Vec<SearchMatch>, CommandError> {
    let trimmed_query = query.trim();
    if trimmed_query.is_empty() || is_search_cancelled(generation) {
        return Ok(Vec::new());
    }

    let canon_root = root.into().as_canonical()?;
    let query_lower = trimmed_query.to_lowercase();
    let search_query = SearchQuery {
        lower: &query_lower,
        is_ascii: query_lower.is_ascii(),
        generation,
    };

    let opts = WalkOptions {
        follow_symlinks: true,
        include_icloud_files: false,
        sort_before_recurse: true,
        need_dir_meta: false,
        max_files: None,
        cancel_gen: generation,
        read_dir_err_ctx: "Failed to read vault directory for search",
    };
    let mut md_files = Vec::new();
    let mut active_dirs = HashSet::from([canon_root.to_path_buf()]);
    let mut emitted = 0usize;
    let _: Vec<()> = walk_vault_dir(
        &canon_root,
        &canon_root,
        &canon_root,
        &opts,
        &mut active_dirs,
        &mut emitted,
        0,
        &is_markdown_name,
        &mut |entry| {
            if let WalkEntry::File(_, _, path, meta) = entry {
                md_files.push((path, meta.len()));
            }
            None
        },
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
            if search_single_file(&canon_root, file_path, *file_size, &search_query, &mut matches)
            {
                return Ok(Vec::new());
            }
        }
        return Ok(matches);
    }

    let next_idx = AtomicUsize::new(0);
    let total_matches = AtomicUsize::new(0);
    let md_files_ref = md_files.as_slice();
    let canon_root_ref = canon_root.as_ref();
    let query_ref = &search_query;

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
                    if search_single_file(
                        canon_root_ref,
                        file_path,
                        file_size,
                        query_ref,
                        &mut file_matches,
                    ) {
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
    search_vault_with_root(VaultRoot::Raw(vault_root), query, None)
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
    run_blocking(move || {
        search_vault_with_root(VaultRoot::Canonical(&root), &query, Some(search_gen))
    })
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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPickerSelection {
    pub directories: Vec<String>,
    pub files: Vec<String>,
}

/// Classifies picked local paths into existing directories and Markdown files
/// (`.md`, `.markdown`, `.mdx`, case-insensitive), deduplicating in order.
/// Returns `None` when neither directories nor supported Markdown files remain.
pub fn partition_picked_local_paths(paths: Vec<PathBuf>) -> Option<LocalPickerSelection> {
    let mut directories = Vec::new();
    let mut files = Vec::new();
    let mut seen_dirs = HashSet::new();
    let mut seen_files = HashSet::new();

    for path in paths {
        if path.is_dir() {
            let raw = path.to_string_lossy().into_owned();
            if seen_dirs.insert(raw.clone()) {
                directories.push(raw);
            }
        } else if path.is_file() {
            let is_md = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("md")
                        || ext.eq_ignore_ascii_case("markdown")
                        || ext.eq_ignore_ascii_case("mdx")
                });
            if is_md {
                let raw = path.to_string_lossy().into_owned();
                if seen_files.insert(raw.clone()) {
                    files.push(raw);
                }
            }
        }
    }

    if directories.is_empty() && files.is_empty() {
        None
    } else {
        Some(LocalPickerSelection { directories, files })
    }
}

#[tauri::command]
pub async fn pick_local_vault_or_files(
    window: tauri::WebviewWindow,
) -> Result<Option<LocalPickerSelection>, CommandError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<std::path::PathBuf>>>();
    let win_for_main = window.clone();

    window
        .run_on_main_thread(move || {
            #[cfg(target_os = "macos")]
            let fut = rfd::AsyncFileDialog::new()
                .set_parent(&win_for_main)
                .set_can_create_directories(true)
                .add_filter("Markdown", &["md", "markdown", "mdx"])
                .pick_files_or_folders();

            #[cfg(not(target_os = "macos"))]
            let fut = async move {
                rfd::AsyncFileDialog::new()
                    .set_parent(&win_for_main)
                    .set_can_create_directories(true)
                    .pick_folder()
                    .await
                    .map(|handle| vec![handle])
            };

            tauri::async_runtime::spawn(async move {
                let paths = fut
                    .await
                    .map(|handles| handles.into_iter().map(|h| h.path().to_path_buf()).collect());
                let _ = tx.send(paths);
            });
        })
        .map_err(|e| {
            CommandError::new(
                "DIALOG_FAILED",
                format!("Failed to open file dialog on main thread: {e}"),
            )
        })?;

    let picked_paths = rx.await.ok().flatten();
    Ok(picked_paths.and_then(partition_picked_local_paths))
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
        let b64 = read_vault_binary_base64_with_external(
            Some(VaultRoot::Raw(dir.path())),
            &ExternalFileRegistry::default(),
            "notes/diagram.png",
        )
        .unwrap();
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
            read_vault_file_internal(Some(VaultRoot::Raw(vault_dir.path())), &registry, &ext_path_str)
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
            Some(VaultRoot::Raw(vault_dir.path())),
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

        let written = write_loose_asset_internal(
            app_dir.path(),
            None,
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

        let sibling_written = write_loose_asset_internal(
            app_dir.path(),
            Some((&registry, &ext_note_str)),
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
        let bad = write_loose_asset_internal(
            app_dir.path(),
            None,
            "bad.png",
            "not-b64!",
            &suppression,
        )
        .unwrap_err();
        assert_eq!(bad.code, "INVALID_BASE64");

        // Rejects symlinked loose-assets directory.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let app_sym = TempDir::new().unwrap();
            let outside = TempDir::new().unwrap();
            symlink(outside.path(), app_sym.path().join("loose-assets")).unwrap();
            let err = write_loose_asset_internal(
                app_sym.path(),
                None,
                "pic.png",
                &b64,
                &suppression,
            )
            .unwrap_err();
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

    #[test]
    fn apfs_beread_and_skip_guards_are_case_and_normalization_insensitive() {
        for name in [
            ".beread",
            ".BeRead",
            ".BEREAD",
            ".git",
            ".GIT",
            "Node_Modules",
            ".ds_store",
            ".TRASH",
            "Target",
        ] {
            assert!(
                should_skip_entry_name(name),
                "expected should_skip_entry_name({name:?}) to be true"
            );
        }
        assert!(!should_skip_entry_name("notes"));

        let dir = TempDir::new().unwrap();
        for restricted in [".beread/x.md", ".BeRead/x.md", ".BEREAD/snapshots/a", ".BeRead"] {
            let err = resolve_vault_path(dir.path(), restricted, false).unwrap_err();
            assert_eq!(err.code, "RESTRICTED_PATH", "expected RESTRICTED_PATH for {restricted}");
        }
        assert!(resolve_vault_path(dir.path(), ".BeRead/snapshots/a", true).is_ok());

        for restricted_git in [
            ".git",
            ".git/config",
            ".git/hooks/pre-commit",
            ".GIT/hooks/post-checkout",
            "sub/.git/config",
        ] {
            let err = resolve_vault_path(dir.path(), restricted_git, false).unwrap_err();
            assert_eq!(
                err.code, "RESTRICTED_PATH",
                "expected RESTRICTED_PATH for {restricted_git}"
            );
            let err_even_with_beread =
                resolve_vault_path(dir.path(), restricted_git, true).unwrap_err();
            assert_eq!(err_even_with_beread.code, "RESTRICTED_PATH");
        }
        assert!(resolve_vault_path(dir.path(), ".gitignore", false).is_ok());
        assert!(resolve_vault_path(dir.path(), "notes/my.git.md", false).is_ok());

        // Case-insensitive and (on macOS) NFC/NFD normalization-insensitive comparisons.
        assert!(paths_eq_apfs(
            Path::new("/Users/Demo/Vault"),
            Path::new("/users/demo/vault")
        ));
        // Case-differing prefix that does NOT share on-disk directory identity must be rejected.
        let parent_tmp = TempDir::new().unwrap();
        let upper_vault = parent_tmp.path().join("VaultCaseCheck");
        std_fs::create_dir_all(&upper_vault).unwrap();
        let canon_upper = std_fs::canonicalize(&upper_vault).unwrap();
        assert!(path_is_within_dir(&canon_upper.join("note.md"), &canon_upper));
        assert!(!path_is_within_dir(
            Path::new("/nonexistent_case_sensitive_mount_check/vault/note.md"),
            Path::new("/nonexistent_case_sensitive_mount_check/Vault")
        ));
        #[cfg(target_os = "macos")]
        {
            assert!(names_eq_apfs("caf\u{00e9}.md", "cafe\u{0301}.md"));
            assert!(names_eq_apfs("CAF\u{00c9}.md", "cafe\u{0301}.md"));
            assert!(paths_eq_apfs(
                Path::new("/Vault/caf\u{00e9}/doc.md"),
                Path::new("/vault/cafe\u{0301}/DOC.MD")
            ));
        }
    }

    #[cfg(unix)]
    #[test]
    fn delete_and_rename_act_on_symlinks_without_mutating_targets() {
        use std::os::unix::fs::symlink;

        let vault = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();

        let real_file = vault.path().join("real.md");
        std_fs::write(&real_file, "# Real\n").unwrap();
        let real_dir = vault.path().join("real_dir");
        std_fs::create_dir(&real_dir).unwrap();
        let dir_child = real_dir.join("keep.md");
        std_fs::write(&dir_child, "# Keep\n").unwrap();
        let outside_file = outside.path().join("secret.md");
        std_fs::write(&outside_file, "# Outside\n").unwrap();

        let link_file = vault.path().join("link_file.md");
        let link_dir = vault.path().join("link_dir");
        let link_outside = vault.path().join("link_outside.md");
        let dangling = vault.path().join("dangling.md");
        symlink(&real_file, &link_file).unwrap();
        symlink(&real_dir, &link_dir).unwrap();
        symlink(&outside_file, &link_outside).unwrap();
        symlink(vault.path().join("does-not-exist.md"), &dangling).unwrap();

        // Rename moves the symlink itself, never the target.
        let renamed =
            rename_vault_entry_internal(vault.path(), "link_file.md", "moved_link.md").unwrap();
        assert!(renamed.ends_with("moved_link.md"));
        assert!(std_fs::symlink_metadata(&link_file).is_err());
        let moved_link = vault.path().join("moved_link.md");
        assert!(std_fs::symlink_metadata(&moved_link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(std_fs::read_to_string(&real_file).unwrap(), "# Real\n");

        // Renaming real.md onto an existing symlink pointing to real.md must fail with ALREADY_EXISTS.
        let err_collide =
            rename_vault_entry_internal(vault.path(), "real.md", "moved_link.md").unwrap_err();
        assert_eq!(err_collide.code, "ALREADY_EXISTS");

        // Deleting symlinks removes only the link entries, never their targets.
        delete_vault_entry_internal(vault.path(), "moved_link.md").unwrap();
        assert!(std_fs::symlink_metadata(&moved_link).is_err());
        assert_eq!(std_fs::read_to_string(&real_file).unwrap(), "# Real\n");

        delete_vault_entry_internal(vault.path(), "link_dir").unwrap();
        assert!(std_fs::symlink_metadata(&link_dir).is_err());
        assert_eq!(std_fs::read_to_string(&dir_child).unwrap(), "# Keep\n");

        delete_vault_entry_internal(vault.path(), "link_outside.md").unwrap();
        assert!(std_fs::symlink_metadata(&link_outside).is_err());
        assert_eq!(std_fs::read_to_string(&outside_file).unwrap(), "# Outside\n");

        delete_vault_entry_internal(vault.path(), "dangling.md").unwrap();
        assert!(std_fs::symlink_metadata(&dangling).is_err());

        // Deleting .BeRead (case variant) is blocked with RESTRICTED_PATH.
        let err_beread = delete_vault_entry_internal(vault.path(), ".BeRead").unwrap_err();
        assert_eq!(err_beread.code, "RESTRICTED_PATH");
    }

    #[test]
    fn write_vault_file_conflicts_after_external_delete_and_refuses_icloud_placeholders() {
        let vault = TempDir::new().unwrap();
        let external = ExternalFileRegistry::default();
        let suppression = SuppressionRegistry::default();

        let note_path = vault.path().join("note.md");
        std_fs::write(&note_path, "# Initial\n").unwrap();
        let initial_sha = sha256_hex(b"# Initial\n");

        // Externally delete the file; saving with expected_sha256 must fail with CONFLICT
        // instead of silently recreating the file.
        std_fs::remove_file(&note_path).unwrap();
        let err = write_vault_file_internal(
            Some(VaultRoot::Raw(vault.path())),
            &external,
            "note.md",
            "# Recreated\n",
            Some(initial_sha.clone()),
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err.code, "CONFLICT");
        assert!(!note_path.exists());

        // When an iCloud placeholder exists and the real file does not, writing must fail
        // with ICLOUD_PLACEHOLDER (both with and without expected_sha256) and not create a file.
        let placeholder = vault.path().join(".evicted.md.icloud");
        std_fs::write(&placeholder, b"placeholder").unwrap();

        let err_none = write_vault_file_internal(
            Some(VaultRoot::Raw(vault.path())),
            &external,
            "evicted.md",
            "# Local write\n",
            None,
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err_none.code, "ICLOUD_PLACEHOLDER");
        assert!(!vault.path().join("evicted.md").exists());

        let err_some = write_vault_file_internal(
            Some(VaultRoot::Raw(vault.path())),
            &external,
            "evicted.md",
            "# Local write\n",
            Some(initial_sha),
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err_some.code, "ICLOUD_PLACEHOLDER");
        assert!(!vault.path().join("evicted.md").exists());

        let err_direct = write_vault_file_internal(
            Some(VaultRoot::Raw(vault.path())),
            &external,
            ".evicted.md.icloud",
            "# Local write\n",
            None,
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err_direct.code, "ICLOUD_PLACEHOLDER");
    }

    #[test]
    fn atomic_write_preserves_metadata_and_rolls_back_suppression_lease_on_failure() {
        let dir = TempDir::new().unwrap();
        let suppression = SuppressionRegistry::default();

        // Roll back watcher suppression lease when persist fails (e.g. target is a directory).
        let dir_target = dir.path().join("existing_dir");
        std_fs::create_dir(&dir_target).unwrap();
        let err = atomic_write_bytes(&dir_target, b"cannot overwrite dir", &suppression);
        assert!(err.is_err());
        assert!(!suppression.has_active_lease(&dir_target));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let file_target = dir.path().join("perms.md");
            std_fs::write(&file_target, "v1").unwrap();
            std_fs::set_permissions(&file_target, std_fs::Permissions::from_mode(0o640)).unwrap();

            #[cfg(target_os = "macos")]
            let xattr_set = {
                use std::ffi::CString;
                use std::os::unix::ffi::OsStrExt;

                let c_path = CString::new(file_target.as_os_str().as_bytes()).unwrap();
                let c_name = CString::new("user.beread.test").unwrap();
                let val = b"preserved-xattr";
                unsafe {
                    libc::setxattr(
                        c_path.as_ptr(),
                        c_name.as_ptr(),
                        val.as_ptr() as *const libc::c_void,
                        val.len(),
                        0,
                        0,
                    ) == 0
                }
            };

            atomic_write_bytes(&file_target, b"v2", &suppression).unwrap();
            assert_eq!(std_fs::read_to_string(&file_target).unwrap(), "v2");
            let mode = std_fs::metadata(&file_target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o640);

            #[cfg(target_os = "macos")]
            if xattr_set {
                use std::ffi::CString;
                use std::os::unix::ffi::OsStrExt;

                let c_path = CString::new(file_target.as_os_str().as_bytes()).unwrap();
                let c_name = CString::new("user.beread.test").unwrap();
                let mut buf = vec![0u8; 64];
                let len = unsafe {
                    libc::getxattr(
                        c_path.as_ptr(),
                        c_name.as_ptr(),
                        buf.as_mut_ptr() as *mut libc::c_void,
                        buf.len(),
                        0,
                        0,
                    )
                };
                assert!(len > 0);
                assert_eq!(&buf[..len as usize], b"preserved-xattr");
            }
        }
    }

    #[test]
    fn require_active_vault_root_validates_active_and_mismatched_vaults() {
        let state = VaultState::default();
        assert_eq!(
            require_active_vault_root(&state, None).unwrap_err().code,
            "NO_VAULT"
        );

        let vault_a = TempDir::new().unwrap();
        let vault_b = TempDir::new().unwrap();
        let canon_a = std_fs::canonicalize(vault_a.path()).unwrap();
        state.set_root(canon_a.clone()).unwrap();

        assert_eq!(require_active_vault_root(&state, None).unwrap(), canon_a);
        assert_eq!(require_active_vault_root(&state, Some("")).unwrap(), canon_a);
        assert_eq!(
            require_active_vault_root(&state, Some("   ")).unwrap(),
            canon_a
        );
        assert_eq!(
            require_active_vault_root(&state, Some(vault_a.path().to_str().unwrap())).unwrap(),
            canon_a
        );

        #[cfg(target_os = "macos")]
        {
            let upper = canon_a.to_string_lossy().to_uppercase();
            if std_fs::canonicalize(&upper).is_ok() {
                assert_eq!(
                    require_active_vault_root(&state, Some(&upper)).unwrap(),
                    canon_a
                );
            }
        }

        let mismatch =
            require_active_vault_root(&state, Some(vault_b.path().to_str().unwrap())).unwrap_err();
        assert_eq!(mismatch.code, "VAULT_MISMATCH");

        let missing = require_active_vault_root(
            &state,
            Some(vault_a.path().join("nonexistent").to_str().unwrap()),
        )
        .unwrap_err();
        assert_eq!(missing.code, "VAULT_MISMATCH");
    }

    #[test]
    fn stat_vault_file_streams_multi_chunk_sha256_accurately() {
        let vault = TempDir::new().unwrap();
        let external = ExternalFileRegistry::default();
        let data: Vec<u8> = (0..(SHA256_STREAM_CHUNK_BYTES * 2 + 12345))
            .map(|i| (i.wrapping_mul(31) & 0xff) as u8)
            .collect();
        std_fs::write(vault.path().join("big.md"), &data).unwrap();

        let stat = stat_vault_file_internal(Some(VaultRoot::Raw(vault.path())), &external, "big.md")
            .unwrap()
            .expect("file stat");
        assert_eq!(stat.byte_len, data.len());
        assert_eq!(stat.sha256, sha256_hex(&data));
        assert!(!stat.is_icloud_placeholder);
    }

    #[test]
    fn list_vault_tree_skips_case_variant_beread_and_symlinks_to_beread() {
        let vault = TempDir::new().unwrap();
        std_fs::create_dir_all(vault.path().join(".BeRead/snapshots")).unwrap();
        std_fs::write(vault.path().join(".BeRead/snapshots/a.md"), "hidden").unwrap();
        std_fs::create_dir_all(vault.path().join("notes")).unwrap();
        std_fs::write(vault.path().join("notes/ok.md"), "# OK\n").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(
                vault.path().join(".BeRead"),
                vault.path().join("sneaky_beread"),
            )
            .unwrap();
        }

        let tree = read_dir_entries(vault.path(), vault.path()).unwrap();
        assert_eq!(tree.len(), 1);
        assert_eq!(tree[0].name, "notes");
        assert_eq!(tree[0].children.len(), 1);
        assert_eq!(tree[0].children[0].name, "ok.md");
    }

    #[test]
    fn partition_picked_local_paths_classifies_deduplicates_and_filters_inputs() {
        let root = TempDir::new().unwrap();
        let vault_a = root.path().join("vault-a");
        let vault_b = root.path().join("vault-b");
        std_fs::create_dir(&vault_a).unwrap();
        std_fs::create_dir(&vault_b).unwrap();

        let note_md = root.path().join("note.md");
        let guide_mdx = root.path().join("guide.mdx");
        let readme_upper = root.path().join("README.MD");
        let spec_markdown = root.path().join("spec.markdown");
        let ignored_txt = root.path().join("notes.txt");
        let ignored_png = root.path().join("cover.png");
        let missing_md = root.path().join("missing.md");

        std_fs::write(&note_md, "# Note\n").unwrap();
        std_fs::write(&guide_mdx, "# Guide\n").unwrap();
        std_fs::write(&readme_upper, "# Readme\n").unwrap();
        std_fs::write(&spec_markdown, "# Spec\n").unwrap();
        std_fs::write(&ignored_txt, "plain text").unwrap();
        std_fs::write(&ignored_png, [0x89u8, b'P', b'N', b'G']).unwrap();

        // Empty input returns None.
        assert_eq!(partition_picked_local_paths(Vec::new()), None);

        // Only non-markdown or missing paths returns None.
        assert_eq!(
            partition_picked_local_paths(vec![
                ignored_txt.clone(),
                ignored_png.clone(),
                missing_md.clone(),
            ]),
            None
        );

        // Mixed input classifies directories and Markdown files, drops unsupported/missing paths,
        // and deduplicates while preserving first-seen order.
        let selection = partition_picked_local_paths(vec![
            vault_a.clone(),
            note_md.clone(),
            ignored_txt.clone(),
            guide_mdx.clone(),
            vault_a.clone(),
            readme_upper.clone(),
            note_md.clone(),
            spec_markdown.clone(),
            vault_b.clone(),
            ignored_png.clone(),
            missing_md.clone(),
        ])
        .expect("expected non-empty selection");

        assert_eq!(
            selection,
            LocalPickerSelection {
                directories: vec![
                    vault_a.to_string_lossy().into_owned(),
                    vault_b.to_string_lossy().into_owned(),
                ],
                files: vec![
                    note_md.to_string_lossy().into_owned(),
                    guide_mdx.to_string_lossy().into_owned(),
                    readme_upper.to_string_lossy().into_owned(),
                    spec_markdown.to_string_lossy().into_owned(),
                ],
            }
        );
    }

    #[test]
    fn git_metadata_paths_are_rejected_for_writes_creates_renames_and_deletes() {
        let vault = TempDir::new().unwrap();
        let external = ExternalFileRegistry::default();
        let suppression = SuppressionRegistry::default();

        std_fs::create_dir_all(vault.path().join(".git/hooks")).unwrap();
        std_fs::create_dir_all(vault.path().join(".git/empty")).unwrap();
        std_fs::write(vault.path().join(".git/config"), "[core]\n").unwrap();
        std_fs::write(vault.path().join("note.md"), "# Note\n").unwrap();

        let err = write_vault_file_internal(
            Some(VaultRoot::Raw(vault.path())),
            &external,
            ".git/hooks/pre-commit",
            "#!/bin/sh\n",
            None,
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = write_vault_binary_file_internal(
            vault.path(),
            ".GIT/hooks/post-checkout",
            "YWJj",
            &suppression,
        )
        .unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = create_vault_folder_internal(vault.path(), ".git/sub").unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = create_vault_folder_internal(vault.path(), "nested/.git").unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err =
            rename_vault_entry_internal(vault.path(), "note.md", ".git/hooks/pre-commit")
                .unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = rename_vault_entry_internal(vault.path(), ".git/config", "leaked.txt")
            .unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = rename_vault_entry_internal(vault.path(), ".git", "git-moved").unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = delete_vault_entry_internal(vault.path(), ".git").unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = delete_vault_entry_internal(vault.path(), ".git/config").unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        let err = delete_empty_vault_dir_internal(vault.path(), ".git/empty").unwrap_err();
        assert_eq!(err.code, "RESTRICTED_PATH");

        // Regular dotfiles such as `.gitignore` remain writable inside the vault.
        let ok = write_vault_file_internal(
            Some(VaultRoot::Raw(vault.path())),
            &external,
            ".gitignore",
            "*.tmp\n",
            None,
            &suppression,
        )
        .unwrap();
        assert_eq!(ok.rel_path, ".gitignore");
    }
}
