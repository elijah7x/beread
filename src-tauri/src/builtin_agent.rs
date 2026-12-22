//! Built-in Markdown microkernel AI assistant (OpenRouter PKCE / BYOK / Ollama
//! + 4 Vault-sandboxed surgical tools) and persistent `ai_providers.json` store.
//!
//! Security & architectural invariants:
//! - Credentials are stored exclusively in `<app_data_dir>/ai_providers.json`
//!   with Unix `0o600` permissions via atomic temp-file rename; NEVER inside a
//!   user Vault and NEVER returned in plaintext to the frontend.
//! - Remote `baseUrl` values MUST use `https://`; plain `http://` is permitted
//!   only for loopback hosts (`127.0.0.1`, `localhost`, `[::1]`).
//! - The built-in microkernel exposes ONLY 4 Vault-sandboxed tools (`read_doc`,
//!   `search_vault`, `surgical_edit`, `upsert_html_block`) — zero shell/bash or
//!   external filesystem access.
//! - Every write goes through `crate::fs::apply_surgical_patch_bytes` and
//!   `crate::fs::atomic_write_bytes`, emitting `FileTouched` and recording
//!   `attributed_writes` so BeRead's Pre-Turn snapshots and block-level Diff
//!   Accept/Reject work identically to external agents.

use crate::agent_bridge::{
    acquire_turn_slot, format_context_prompt, format_turn_prompt, normalize_optional_string,
    push_unique_path, resolve_handoff, truncate_preview, validate_optional_model_arg,
    AdapterCapabilities, AgentAdapter, AgentSessionHandle, DeltaCoalescer, ProviderModelInfo,
    SessionLaunchConfig, TransportProtocol, TurnCompletion, TurnOutcome, TurnRequest, TurnUsage,
    UnifiedAgentEvent,
};
use crate::fs::{
    acquire_file_write_guard, apply_surgical_patch_bytes, atomic_write_bytes, is_markdown_name,
    normalize_rel_path, resolve_vault_path, search_vault_in_root, sha256_hex,
    should_skip_entry_name, vault_read_guard,
};
use crate::logging::app_support_dir;
use crate::watcher::SuppressionRegistry;
use crate::CommandError;
use async_trait::async_trait;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::StreamExt;
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs as std_fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use tempfile::NamedTempFile;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex, Notify};
use uuid::Uuid;

const AI_PROVIDERS_FILENAME: &str = "ai_providers.json";
const CONFIG_SCHEMA_VERSION: u32 = 1;
const ANTHROPIC_VERSION: &str = "2023-06-01";
const OPENROUTER_AUTH_URL: &str = "https://openrouter.ai/auth";
const OPENROUTER_EXCHANGE_URL: &str = "https://openrouter.ai/api/v1/auth/keys";
const OPENROUTER_CALLBACK_PATH: &str = "/beread-openrouter-callback";
const PKCE_TIMEOUT: Duration = Duration::from_secs(180);
const MODEL_PROBE_TIMEOUT: Duration = Duration::from_millis(2500);
const MODEL_TEST_TIMEOUT: Duration = Duration::from_secs(10);
const MODEL_CACHE_TTL: Duration = Duration::from_secs(30);
const STREAM_CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_TOOL_ITERATIONS: usize = 12;
const MAX_READ_DOC_LINES: usize = 400;
const MAX_DOC_READ_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOOL_RESULT_CHARS: usize = 64_000;
const MAX_PKCE_HTTP_REQ_BYTES: usize = 8192;
const MAX_CONFIG_FILE_BYTES: u64 = 1024 * 1024;
const ANTHROPIC_MAX_TOKENS: u32 = 8192;

static REMOTE_HTTP_CLIENT: OnceLock<Client> = OnceLock::new();
static LOOPBACK_HTTP_CLIENT: OnceLock<Client> = OnceLock::new();

fn default_config_version() -> u32 {
    CONFIG_SCHEMA_VERSION
}

fn remote_http_client() -> &'static Client {
    REMOTE_HTTP_CLIENT.get_or_init(|| {
        let builder = Client::builder()
            .use_rustls_tls()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .user_agent(concat!("BeRead/", env!("CARGO_PKG_VERSION")));
        crate::proxy_rules::configure(builder)
            .build()
            .expect("failed to build remote reqwest client")
    })
}

fn loopback_http_client() -> &'static Client {
    LOOPBACK_HTTP_CLIENT.get_or_init(|| {
        Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .user_agent(concat!("BeRead/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("failed to build loopback reqwest client")
    })
}

fn client_for_url(url: &str) -> &'static Client {
    if is_loopback_url(url) {
        loopback_http_client()
    } else {
        remote_http_client()
    }
}

// ---------------------------------------------------------------------------
// Frontend / Persistence Contracts
// ---------------------------------------------------------------------------

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum BuiltinVendor {
    #[default]
    Openrouter,
    Openai,
    Anthropic,
    Gemini,
    Deepseek,
    Ollama,
    CustomOpenai,
}

impl BuiltinVendor {
    pub const ALL: [BuiltinVendor; 7] = [
        BuiltinVendor::Openrouter,
        BuiltinVendor::Openai,
        BuiltinVendor::Anthropic,
        BuiltinVendor::Gemini,
        BuiltinVendor::Deepseek,
        BuiltinVendor::Ollama,
        BuiltinVendor::CustomOpenai,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Openrouter => "openrouter",
            Self::Openai => "openai",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
            Self::Deepseek => "deepseek",
            Self::Ollama => "ollama",
            Self::CustomOpenai => "custom_openai",
        }
    }

    pub fn default_base_url(self) -> &'static str {
        match self {
            Self::Openrouter => "https://openrouter.ai/api/v1",
            Self::Openai => "https://api.openai.com/v1",
            Self::Anthropic => "https://api.anthropic.com/v1",
            Self::Gemini => "https://generativelanguage.googleapis.com/v1beta/openai",
            Self::Deepseek => "https://api.deepseek.com/v1",
            Self::Ollama => "http://127.0.0.1:11434/v1",
            Self::CustomOpenai => "",
        }
    }

    pub fn default_model(self) -> &'static str {
        match self {
            Self::Openrouter => "anthropic/claude-sonnet-4.6",
            Self::Openai => "gpt-4.1",
            Self::Anthropic => "claude-sonnet-4-6",
            Self::Gemini => "gemini-2.5-pro",
            Self::Deepseek => "deepseek-chat",
            Self::Ollama => "",
            Self::CustomOpenai => "",
        }
    }

    fn display_label(self) -> &'static str {
        match self {
            Self::Openrouter => "OpenRouter",
            Self::Openai => "OpenAI",
            Self::Anthropic => "Anthropic",
            Self::Gemini => "Gemini",
            Self::Deepseek => "DeepSeek",
            Self::Ollama => "Ollama",
            Self::CustomOpenai => "Custom OpenAI",
        }
    }

    fn curated_models(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Self::Openrouter => &[
                ("anthropic/claude-sonnet-4.6", "Claude Sonnet 4.6"),
                ("anthropic/claude-opus-4.6", "Claude Opus 4.6"),
                ("openai/gpt-4.1", "GPT-4.1"),
                ("google/gemini-2.5-pro", "Gemini 2.5 Pro"),
                ("deepseek/deepseek-chat-v3-0324", "DeepSeek V3"),
            ],
            Self::Openai => &[
                ("gpt-4.1", "GPT-4.1"),
                ("gpt-4.1-mini", "GPT-4.1 Mini"),
                ("o4-mini", "o4-mini"),
            ],
            Self::Anthropic => &[
                ("claude-sonnet-4-6", "Claude Sonnet 4.6"),
                ("claude-opus-4-6", "Claude Opus 4.6"),
                ("claude-haiku-4-5", "Claude Haiku 4.5"),
            ],
            Self::Gemini => &[
                ("gemini-2.5-pro", "Gemini 2.5 Pro"),
                ("gemini-2.5-flash", "Gemini 2.5 Flash"),
            ],
            Self::Deepseek => &[
                ("deepseek-chat", "DeepSeek Chat"),
                ("deepseek-reasoner", "DeepSeek Reasoner"),
            ],
            Self::Ollama | Self::CustomOpenai => &[],
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuiltinAuthMethod {
    #[default]
    None,
    ApiKey,
    OpenrouterPkce,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinVendorStatusView {
    pub base_url: String,
    pub default_model: String,
    pub has_api_key: bool,
    pub masked_api_key: Option<String>,
    pub auth_method: BuiltinAuthMethod,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinAiConfigView {
    pub vendor: BuiltinVendor,
    pub base_url: String,
    pub default_model: String,
    pub has_api_key: bool,
    pub masked_api_key: Option<String>,
    pub auth_method: BuiltinAuthMethod,
    pub vendors: BTreeMap<String, BuiltinVendorStatusView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveBuiltinAiConfigInput {
    pub vendor: BuiltinVendor,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomAcpConfigView {
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub display_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiProvidersConfigView {
    pub builtin: BuiltinAiConfigView,
    pub custom_acp: CustomAcpConfigView,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedVendorConfig {
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    default_model: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    auth_method: BuiltinAuthMethod,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedBuiltinConfig {
    #[serde(default)]
    vendor: BuiltinVendor,
    #[serde(default)]
    vendors: BTreeMap<String, PersistedVendorConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAiProvidersFile {
    #[serde(default = "default_config_version")]
    version: u32,
    #[serde(default)]
    builtin: PersistedBuiltinConfig,
    #[serde(default)]
    custom_acp: CustomAcpConfigView,
}

impl Default for PersistedAiProvidersFile {
    fn default() -> Self {
        Self {
            version: CONFIG_SCHEMA_VERSION,
            builtin: PersistedBuiltinConfig::default(),
            custom_acp: CustomAcpConfigView::default(),
        }
    }
}

#[derive(Debug, Clone)]
struct ResolvedBuiltinConfig {
    vendor: BuiltinVendor,
    base_url: String,
    default_model: String,
    api_key: String,
    auth_method: BuiltinAuthMethod,
}

// ---------------------------------------------------------------------------
// Security Validation & Masking Helpers
// ---------------------------------------------------------------------------

pub fn mask_api_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let len = chars.len();
    if len <= 8 {
        return Some("••••".to_string());
    }
    if len <= 12 {
        let prefix: String = chars[..2].iter().collect();
        let suffix: String = chars[len - 2..].iter().collect();
        return Some(format!("{prefix}••••{suffix}"));
    }
    let prefix: String = chars[..6].iter().collect();
    let suffix: String = chars[len - 4..].iter().collect();
    Some(format!("{prefix}••••{suffix}"))
}

fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "::1"
    )
}

fn is_loopback_url(raw: &str) -> bool {
    Url::parse(raw)
        .ok()
        .and_then(|u| u.host_str().map(is_loopback_host))
        .unwrap_or(false)
}

fn url_origin_key(raw: &str) -> Option<(String, String, Option<u16>)> {
    let parsed = Url::parse(raw.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    Some((
        parsed.scheme().to_ascii_lowercase(),
        host,
        parsed.port_or_known_default(),
    ))
}

pub fn validate_provider_base_url(raw: &str) -> Result<String, CommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("INVALID_BASE_URL", "Base URL 不能为空"));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(CommandError::new(
            "INVALID_BASE_URL",
            "Base URL 不能包含空格或控制字符",
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|e| {
        CommandError::new("INVALID_BASE_URL", format!("Base URL 格式无效: {e}"))
    })?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CommandError::new(
            "INVALID_BASE_URL",
            "Base URL 不能包含内嵌认证凭据",
        ));
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| CommandError::new("INVALID_BASE_URL", "Base URL 缺少有效主机名"))?;

    match parsed.scheme() {
        "https" => {}
        "http" => {
            if !is_loopback_host(host) {
                return Err(CommandError::new(
                    "INSECURE_BASE_URL",
                    "除本机回环地址（127.0.0.1 / localhost / [::1]）外，Base URL 必须使用 https://",
                ));
            }
        }
        other => {
            return Err(CommandError::new(
                "INVALID_BASE_URL",
                format!("不支持的协议 '{other}'，请使用 https:// 或本机回环 http://"),
            ));
        }
    }

    Ok(trimmed.trim_end_matches('/').to_string())
}

fn validate_custom_acp_config(input: &CustomAcpConfigView) -> Result<CustomAcpConfigView, CommandError> {
    if input.command.contains('\0')
        || input.command.contains('\r')
        || input.command.contains('\n')
    {
        return Err(CommandError::new(
            "INVALID_CUSTOM_ACP",
            "自定义 ACP 命令不能包含空字节或换行符",
        ));
    }
    if input.display_label.contains('\0')
        || input.display_label.contains('\r')
        || input.display_label.contains('\n')
    {
        return Err(CommandError::new(
            "INVALID_CUSTOM_ACP",
            "自定义 ACP 显示名称不能包含空字节或换行符",
        ));
    }
    for arg in &input.args {
        if arg.contains('\0') {
            return Err(CommandError::new(
                "INVALID_CUSTOM_ACP",
                "自定义 ACP 参数不能包含空字节",
            ));
        }
    }
    Ok(CustomAcpConfigView {
        command: input.command.trim().to_string(),
        args: input.args.clone(),
        display_label: input.display_label.trim().to_string(),
    })
}

fn ensure_private_parent_dir(dir: &Path) -> Result<(), CommandError> {
    if let Ok(meta) = std_fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "UNSAFE_CONFIG_PATH",
                format!("Refusing to use symlinked config directory: {}", dir.display()),
            ));
        }
        if !meta.is_dir() {
            return Err(CommandError::new(
                "UNSAFE_CONFIG_PATH",
                format!("Config parent path is not a directory: {}", dir.display()),
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std_fs::set_permissions(dir, std_fs::Permissions::from_mode(0o700));
        }
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let mut builder = std_fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(dir)
            .map_err(|e| CommandError::io("Failed to create AI providers config directory", e))?;
        let _ = std_fs::set_permissions(dir, std_fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        std_fs::create_dir_all(dir)
            .map_err(|e| CommandError::io("Failed to create AI providers config directory", e))?;
    }
    Ok(())
}

fn atomic_write_config_0600(path: &Path, bytes: &[u8]) -> Result<(), CommandError> {
    let parent = path.parent().ok_or_else(|| {
        CommandError::new("INVALID_CONFIG_PATH", "Config file path has no parent directory")
    })?;
    ensure_private_parent_dir(parent)?;

    if let Ok(meta) = std_fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(CommandError::new(
                "UNSAFE_CONFIG_PATH",
                format!("Refusing to overwrite symlinked config file: {}", path.display()),
            ));
        }
    }

    let mut tmp = NamedTempFile::new_in(parent)
        .map_err(|e| CommandError::io("Failed to create temp file for ai_providers.json", e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(std_fs::Permissions::from_mode(0o600))
            .map_err(|e| CommandError::io("Failed to set 0600 permissions on ai_providers.json", e))?;
    }
    tmp.write_all(bytes)
        .map_err(|e| CommandError::io("Failed to write ai_providers.json", e))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| CommandError::io("Failed to sync ai_providers.json", e))?;
    tmp.persist(path)
        .map_err(|e| CommandError::io("Failed to atomically replace ai_providers.json", e.error))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std_fs::set_permissions(path, std_fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Persistent Store (`<app_data_dir>/ai_providers.json`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct CachedModelProbe {
    cache_key: String,
    fetched_at: Instant,
    models: Vec<ProviderModelInfo>,
}

struct ActivePkceLogin {
    token: u64,
    cancel_tx: oneshot::Sender<()>,
}

struct AiProvidersStoreInner {
    config_path: StdMutex<PathBuf>,
    io_lock: StdMutex<()>,
    model_cache: StdMutex<Option<CachedModelProbe>>,
    pkce_active: Mutex<Option<ActivePkceLogin>>,
    next_pkce_token: AtomicU64,
}

#[derive(Clone)]
pub struct AiProvidersStore {
    inner: Arc<AiProvidersStoreInner>,
}

impl Default for AiProvidersStore {
    fn default() -> Self {
        Self::with_config_path(app_support_dir().join(AI_PROVIDERS_FILENAME))
    }
}

impl AiProvidersStore {
    pub fn with_config_path(path: PathBuf) -> Self {
        Self {
            inner: Arc::new(AiProvidersStoreInner {
                config_path: StdMutex::new(path),
                io_lock: StdMutex::new(()),
                model_cache: StdMutex::new(None),
                pkce_active: Mutex::new(None),
                next_pkce_token: AtomicU64::new(1),
            }),
        }
    }

    pub fn set_app_data_dir(&self, app_data_dir: PathBuf) {
        let mut guard = self
            .inner
            .config_path
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = app_data_dir.join(AI_PROVIDERS_FILENAME);
        drop(guard);
        self.invalidate_model_cache();
    }

    fn current_config_path(&self) -> PathBuf {
        self.inner
            .config_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn invalidate_model_cache(&self) {
        let mut cache = self
            .inner
            .model_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *cache = None;
    }

    fn get_cached_models(&self, cache_key: &str) -> Option<Vec<ProviderModelInfo>> {
        let cache = self
            .inner
            .model_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.as_ref().and_then(|entry| {
            if entry.cache_key == cache_key && entry.fetched_at.elapsed() < MODEL_CACHE_TTL {
                Some(entry.models.clone())
            } else {
                None
            }
        })
    }

    fn put_cached_models(&self, cache_key: String, models: Vec<ProviderModelInfo>) {
        let mut cache = self
            .inner
            .model_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *cache = Some(CachedModelProbe {
            cache_key,
            fetched_at: Instant::now(),
            models,
        });
    }

    fn load_persisted(&self) -> Result<PersistedAiProvidersFile, CommandError> {
        let _io = self.inner.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let path = self.current_config_path();
        self.load_persisted_unlocked(&path)
    }

    fn load_persisted_unlocked(&self, path: &Path) -> Result<PersistedAiProvidersFile, CommandError> {
        match std_fs::symlink_metadata(path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(CommandError::new(
                        "UNSAFE_CONFIG_PATH",
                        format!("Refusing to read non-regular config file: {}", path.display()),
                    ));
                }
                if meta.len() > MAX_CONFIG_FILE_BYTES {
                    return Err(CommandError::new(
                        "CONFIG_TOO_LARGE",
                        "ai_providers.json exceeds maximum supported size",
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(PersistedAiProvidersFile::default());
            }
            Err(e) => {
                return Err(CommandError::io("Failed to inspect ai_providers.json", e));
            }
        }

        let raw = std_fs::read_to_string(path)
            .map_err(|e| CommandError::io("Failed to read ai_providers.json", e))?;
        match serde_json::from_str::<PersistedAiProvidersFile>(&raw) {
            Ok(parsed) => Ok(parsed),
            Err(err) => {
                log::warn!("Failed to parse ai_providers.json; falling back to defaults: {err}");
                Ok(PersistedAiProvidersFile::default())
            }
        }
    }

    fn mutate_and_persist<F>(&self, f: F) -> Result<AiProvidersConfigView, CommandError>
    where
        F: FnOnce(&mut PersistedAiProvidersFile) -> Result<(), CommandError>,
    {
        let _io = self.inner.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let path = self.current_config_path();
        let mut data = self.load_persisted_unlocked(&path)?;
        f(&mut data)?;
        data.version = CONFIG_SCHEMA_VERSION;
        let bytes = serde_json::to_vec_pretty(&data).map_err(|e| {
            CommandError::new(
                "SERIALIZE_ERROR",
                format!("Failed to serialize ai_providers.json: {e}"),
            )
        })?;
        atomic_write_config_0600(&path, &bytes)?;
        self.invalidate_model_cache();
        Ok(build_config_view(&data))
    }

    pub fn get_config_view(&self) -> Result<AiProvidersConfigView, CommandError> {
        let data = self.load_persisted()?;
        Ok(build_config_view(&data))
    }

    pub fn get_custom_acp_config(&self) -> CustomAcpConfigView {
        self.load_persisted()
            .map(|d| d.custom_acp)
            .unwrap_or_default()
    }

    pub fn save_builtin_config(
        &self,
        input: SaveBuiltinAiConfigInput,
    ) -> Result<AiProvidersConfigView, CommandError> {
        self.mutate_and_persist(|data| {
            let vendor = input.vendor;
            data.builtin.vendor = vendor;
            let entry = data
                .builtin
                .vendors
                .entry(vendor.as_str().to_string())
                .or_insert_with(|| default_persisted_vendor(vendor));

            let previous_origin = url_origin_key(if entry.base_url.trim().is_empty() {
                vendor.default_base_url()
            } else {
                entry.base_url.as_str()
            });

            if let Some(raw_url) = input.base_url {
                let trimmed = raw_url.trim();
                if trimmed.is_empty() {
                    entry.base_url = vendor.default_base_url().to_string();
                } else {
                    entry.base_url = validate_provider_base_url(trimmed)?;
                }
            } else if entry.base_url.trim().is_empty() && vendor != BuiltinVendor::CustomOpenai {
                entry.base_url = vendor.default_base_url().to_string();
            }

            let next_origin = url_origin_key(&entry.base_url);
            let origin_changed = match (&previous_origin, &next_origin) {
                (Some(prev), Some(next)) => prev != next,
                (Some(_), None) => true,
                _ => false,
            };

            if let Some(raw_model) = input.default_model {
                let trimmed = raw_model.trim();
                if trimmed.is_empty() {
                    entry.default_model.clear();
                } else {
                    let _ = validate_optional_model_arg(
                        &TransportProtocol::BuiltinHttp,
                        Some(trimmed.to_string()),
                    )?;
                    entry.default_model = trimmed.to_string();
                }
            }

            if let Some(raw_key) = input.api_key {
                let trimmed = raw_key.trim();
                if trimmed.is_empty() {
                    entry.api_key.clear();
                    entry.auth_method = BuiltinAuthMethod::None;
                } else {
                    if trimmed.chars().any(|c| c.is_control()) {
                        return Err(CommandError::new(
                            "INVALID_API_KEY",
                            "API Key 不能包含换行符或控制字符",
                        ));
                    }
                    entry.api_key = trimmed.to_string();
                    entry.auth_method = BuiltinAuthMethod::ApiKey;
                }
            } else if origin_changed && !entry.api_key.is_empty() {
                entry.api_key.clear();
                entry.auth_method = BuiltinAuthMethod::None;
            }

            Ok(())
        })
    }

    fn save_openrouter_pkce_key(&self, api_key: String) -> Result<AiProvidersConfigView, CommandError> {
        let trimmed = api_key.trim();
        if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
            return Err(CommandError::new(
                "PKCE_INVALID_KEY",
                "OpenRouter 返回的 API Key 无效",
            ));
        }
        let key_owned = trimmed.to_string();
        self.mutate_and_persist(|data| {
            data.builtin.vendor = BuiltinVendor::Openrouter;
            let entry = data
                .builtin
                .vendors
                .entry(BuiltinVendor::Openrouter.as_str().to_string())
                .or_insert_with(|| default_persisted_vendor(BuiltinVendor::Openrouter));
            if entry.base_url.trim().is_empty() {
                entry.base_url = BuiltinVendor::Openrouter.default_base_url().to_string();
            }
            if entry.default_model.trim().is_empty() {
                entry.default_model = BuiltinVendor::Openrouter.default_model().to_string();
            }
            entry.api_key = key_owned;
            entry.auth_method = BuiltinAuthMethod::OpenrouterPkce;
            Ok(())
        })
    }

    pub fn save_custom_acp_config(
        &self,
        input: CustomAcpConfigView,
    ) -> Result<AiProvidersConfigView, CommandError> {
        let validated = validate_custom_acp_config(&input)?;
        self.mutate_and_persist(|data| {
            data.custom_acp = validated;
            Ok(())
        })
    }

    fn resolve_active_runtime_config(&self) -> Result<ResolvedBuiltinConfig, CommandError> {
        let data = self.load_persisted()?;
        let vendor = data.builtin.vendor;
        let stored = data.builtin.vendors.get(vendor.as_str());
        Ok(resolve_vendor_runtime(vendor, stored))
    }

    async fn register_pkce_cancel(&self) -> (u64, oneshot::Receiver<()>) {
        let token = self.inner.next_pkce_token.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel::<()>();
        let prev = self
            .inner
            .pkce_active
            .lock()
            .await
            .replace(ActivePkceLogin { token, cancel_tx: tx });
        if let Some(old) = prev {
            let _ = old.cancel_tx.send(());
        }
        (token, rx)
    }

    async fn clear_pkce_cancel_if(&self, token: u64) {
        let mut guard = self.inner.pkce_active.lock().await;
        if guard.as_ref().is_some_and(|a| a.token == token) {
            *guard = None;
        }
    }

    pub async fn cancel_pkce_login(&self) {
        if let Some(active) = self.inner.pkce_active.lock().await.take() {
            let _ = active.cancel_tx.send(());
        }
    }
}

fn default_persisted_vendor(vendor: BuiltinVendor) -> PersistedVendorConfig {
    PersistedVendorConfig {
        base_url: vendor.default_base_url().to_string(),
        default_model: vendor.default_model().to_string(),
        api_key: String::new(),
        auth_method: BuiltinAuthMethod::None,
    }
}

fn resolve_vendor_runtime(
    vendor: BuiltinVendor,
    stored: Option<&PersistedVendorConfig>,
) -> ResolvedBuiltinConfig {
    let base_url = stored
        .map(|s| s.base_url.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| vendor.default_base_url())
        .trim_end_matches('/')
        .to_string();
    let default_model = match stored {
        Some(s) => s.default_model.trim().to_string(),
        None => vendor.default_model().to_string(),
    };
    let api_key = stored
        .map(|s| s.api_key.trim().to_string())
        .unwrap_or_default();
    let auth_method = if api_key.is_empty() {
        BuiltinAuthMethod::None
    } else {
        match stored.map(|s| s.auth_method).unwrap_or(BuiltinAuthMethod::ApiKey) {
            BuiltinAuthMethod::None => BuiltinAuthMethod::ApiKey,
            other => other,
        }
    };
    ResolvedBuiltinConfig {
        vendor,
        base_url,
        default_model,
        api_key,
        auth_method,
    }
}

fn build_vendor_status_view(resolved: &ResolvedBuiltinConfig) -> BuiltinVendorStatusView {
    let has_api_key = !resolved.api_key.is_empty();
    BuiltinVendorStatusView {
        base_url: resolved.base_url.clone(),
        default_model: resolved.default_model.clone(),
        has_api_key,
        masked_api_key: mask_api_key(&resolved.api_key),
        auth_method: resolved.auth_method,
    }
}

fn build_config_view(data: &PersistedAiProvidersFile) -> AiProvidersConfigView {
    let mut vendors = BTreeMap::new();
    for vendor in BuiltinVendor::ALL {
        let resolved = resolve_vendor_runtime(vendor, data.builtin.vendors.get(vendor.as_str()));
        vendors.insert(
            vendor.as_str().to_string(),
            build_vendor_status_view(&resolved),
        );
    }
    let active_vendor = data.builtin.vendor;
    let active_resolved = resolve_vendor_runtime(
        active_vendor,
        data.builtin.vendors.get(active_vendor.as_str()),
    );
    let active_status = build_vendor_status_view(&active_resolved);
    AiProvidersConfigView {
        builtin: BuiltinAiConfigView {
            vendor: active_vendor,
            base_url: active_status.base_url,
            default_model: active_status.default_model,
            has_api_key: active_status.has_api_key,
            masked_api_key: active_status.masked_api_key,
            auth_method: active_status.auth_method,
            vendors,
        },
        custom_acp: data.custom_acp.clone(),
    }
}

// ---------------------------------------------------------------------------
// Connection Test & Model Discovery
// ---------------------------------------------------------------------------

fn model_probe_cache_key(cfg: &ResolvedBuiltinConfig) -> String {
    let key_hash = sha256_hex(cfg.api_key.as_bytes());
    format!(
        "{}|{}|{}|{}",
        cfg.vendor.as_str(),
        cfg.base_url,
        cfg.default_model,
        &key_hash[..16]
    )
}

fn fallback_models_for_config(cfg: &ResolvedBuiltinConfig) -> Vec<ProviderModelInfo> {
    let mut models = Vec::new();
    let provider_name = Some(cfg.vendor.display_label().to_string());
    let default_id = cfg.default_model.trim();

    if !default_id.is_empty() {
        let curated_label = cfg
            .vendor
            .curated_models()
            .iter()
            .find(|(id, _)| *id == default_id)
            .map(|(_, label)| (*label).to_string())
            .unwrap_or_else(|| default_id.to_string());
        models.push(ProviderModelInfo {
            id: default_id.to_string(),
            label: curated_label,
            provider_name: provider_name.clone(),
            is_default: true,
        });
    }

    for (id, label) in cfg.vendor.curated_models() {
        if models.iter().any(|m| m.id == *id) {
            continue;
        }
        models.push(ProviderModelInfo {
            id: (*id).to_string(),
            label: (*label).to_string(),
            provider_name: provider_name.clone(),
            is_default: models.is_empty() && default_id.is_empty(),
        });
    }

    models
}

fn mark_default_model(models: &mut [ProviderModelInfo], default_model: &str, auto_pick_first: bool) {
    let target = default_model.trim();
    let mut matched = false;
    for m in models.iter_mut() {
        if !target.is_empty() && m.id == target {
            m.is_default = true;
            matched = true;
        } else {
            m.is_default = false;
        }
    }
    if !matched && auto_pick_first {
        if let Some(first) = models.first_mut() {
            first.is_default = true;
        }
    }
}

fn parse_openai_models_list(
    val: &serde_json::Value,
    vendor: BuiltinVendor,
) -> Vec<ProviderModelInfo> {
    let provider_name = Some(vendor.display_label().to_string());
    let Some(arr) = val.get("data").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(id) = item
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if out.iter().any(|m: &ProviderModelInfo| m.id == id) {
            continue;
        }
        let label = item
            .get("name")
            .or_else(|| item.get("display_name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        out.push(ProviderModelInfo {
            id: id.to_string(),
            label,
            provider_name: provider_name.clone(),
            is_default: false,
        });
    }
    out
}

fn parse_ollama_tags_list(val: &serde_json::Value) -> Vec<ProviderModelInfo> {
    let Some(arr) = val.get("models").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(id) = item
            .get("name")
            .or_else(|| item.get("model"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if out.iter().any(|m: &ProviderModelInfo| m.id == id) {
            continue;
        }
        out.push(ProviderModelInfo {
            id: id.to_string(),
            label: id.to_string(),
            provider_name: Some("Ollama".to_string()),
            is_default: false,
        });
    }
    out
}

fn ollama_tags_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    let root = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
    format!("{root}/api/tags")
}

fn extract_http_error_summary(status: StatusCode, body: &str) -> String {
    let trimmed = body.trim();
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(msg) = val
            .get("error")
            .and_then(|e| {
                e.get("message")
                    .and_then(|m| m.as_str())
                    .or_else(|| e.as_str())
            })
            .or_else(|| val.get("message").and_then(|m| m.as_str()))
        {
            let clean = msg.trim();
            if !clean.is_empty() {
                return format!("HTTP {}: {}", status.as_u16(), truncate_preview(clean, 240));
            }
        }
    }
    if trimmed.is_empty() {
        format!("HTTP {}", status.as_u16())
    } else {
        format!("HTTP {}: {}", status.as_u16(), truncate_preview(trimmed, 240))
    }
}

async fn fetch_vendor_models(
    cfg: &ResolvedBuiltinConfig,
    timeout_dur: Duration,
) -> Result<Vec<ProviderModelInfo>, CommandError> {
    if cfg.base_url.trim().is_empty() {
        return Err(CommandError::new(
            "MISSING_BASE_URL",
            "请先配置有效的 API Base URL",
        ));
    }
    let base_url = validate_provider_base_url(&cfg.base_url)?;
    let client = client_for_url(&base_url);

    match cfg.vendor {
        BuiltinVendor::Ollama => {
            // Try OpenAI-compatible `/v1/models` first, then native Ollama `/api/tags`.
            let models_url = format!("{base_url}/models");
            let mut req = client.get(&models_url).timeout(timeout_dur);
            if !cfg.api_key.is_empty() {
                req = req.bearer_auth(&cfg.api_key);
            }
            let first_err = match req.send().await {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(val) = resp.json::<serde_json::Value>().await {
                        let mut models = parse_openai_models_list(&val, BuiltinVendor::Ollama);
                        mark_default_model(&mut models, &cfg.default_model, true);
                        return Ok(models);
                    }
                    None
                }
                Ok(resp) => Some(format!("HTTP {}", resp.status().as_u16())),
                Err(e) => Some(e.to_string()),
            };

            let tags_url = ollama_tags_url(&base_url);
            let mut tags_req = client.get(&tags_url).timeout(timeout_dur);
            if !cfg.api_key.is_empty() {
                tags_req = tags_req.bearer_auth(&cfg.api_key);
            }
            match tags_req.send().await {
                Ok(resp) if resp.status().is_success() => {
                    let val = resp.json::<serde_json::Value>().await.map_err(|e| {
                        CommandError::new(
                            "INVALID_RESPONSE",
                            format!("解析 Ollama 模型列表失败: {e}"),
                        )
                    })?;
                    let mut models = parse_ollama_tags_list(&val);
                    mark_default_model(&mut models, &cfg.default_model, true);
                    Ok(models)
                }
                Ok(resp) => {
                    let status = resp.status();
                    let body = resp.text().await.unwrap_or_default();
                    Err(CommandError::new(
                        "OLLAMA_ERROR",
                        format!(
                            "Ollama 返回错误（{}）",
                            extract_http_error_summary(status, &body)
                        ),
                    ))
                }
                Err(e) => {
                    let detail = first_err.unwrap_or_else(|| e.to_string());
                    Err(CommandError::new(
                        "OLLAMA_UNREACHABLE",
                        format!("无法连接本机 Ollama 服务，请确认 Ollama 已启动: {detail}"),
                    ))
                }
            }
        }
        BuiltinVendor::Anthropic => {
            if cfg.api_key.is_empty() {
                return Err(CommandError::new(
                    "MISSING_API_KEY",
                    "请先填写 Anthropic API Key",
                ));
            }
            let base = base_url.trim_end_matches('/');
            let parsed = Url::parse(base).ok();
            let relay = parsed
                .as_ref()
                .and_then(Url::host_str)
                .is_some_and(|host| !host.trim_end_matches('.').eq_ignore_ascii_case("api.anthropic.com"));
            let url = if let Some(prefix) = base.strip_suffix("/messages") {
                format!("{prefix}/models")
            } else if parsed.as_ref().is_some_and(|u| u.path().trim_matches('/').is_empty()) {
                format!("{base}/v1/models")
            } else {
                format!("{base}/models")
            };
            let mut bearer = false;
            let resp = loop {
                let req = client
                    .get(&url)
                    .header("anthropic-version", ANTHROPIC_VERSION)
                    .timeout(timeout_dur);
                let req = if bearer {
                    req.bearer_auth(&cfg.api_key)
                } else {
                    req.header("x-api-key", &cfg.api_key)
                };
                let response = req.send().await.map_err(|e| {
                    CommandError::new("NETWORK_ERROR", format!("连接 Anthropic 接口失败: {e}"))
                })?;
                if relay && !bearer && response.status() == StatusCode::UNAUTHORIZED {
                    bearer = true;
                    continue;
                }
                break response;
            };

            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                let body = resp.text().await.unwrap_or_default();
                return Err(CommandError::new(
                    "AUTH_FAILED",
                    format!(
                        "Anthropic API Key 鉴权失败: {}",
                        extract_http_error_summary(status, &body)
                    ),
                ));
            }
            if status == StatusCode::NOT_FOUND
                || status == StatusCode::METHOD_NOT_ALLOWED
                || status == StatusCode::NOT_IMPLEMENTED
            {
                return Ok(fallback_models_for_config(cfg));
            }
            if !status.is_success() {
                let body = resp.text().await.unwrap_or_default();
                return Err(CommandError::new(
                    "API_ERROR",
                    format!(
                        "Anthropic 接口返回错误: {}",
                        extract_http_error_summary(status, &body)
                    ),
                ));
            }
            let val = resp.json::<serde_json::Value>().await.map_err(|e| {
                CommandError::new("INVALID_RESPONSE", format!("解析 Anthropic 模型列表失败: {e}"))
            })?;
            let mut models = parse_openai_models_list(&val, BuiltinVendor::Anthropic);
            if models.is_empty() {
                return Ok(fallback_models_for_config(cfg));
            }
            mark_default_model(&mut models, &cfg.default_model, false);
            Ok(models)
        }
        BuiltinVendor::Openrouter
        | BuiltinVendor::Openai
        | BuiltinVendor::Gemini
        | BuiltinVendor::Deepseek
        | BuiltinVendor::CustomOpenai => {
            if cfg.api_key.is_empty() {
                return Err(CommandError::new(
                    "MISSING_API_KEY",
                    format!("请先配置 {} API Key", cfg.vendor.display_label()),
                ));
            }
            let base = base_url.trim_end_matches('/');
            let models_base = base
                .strip_suffix("/chat/completions")
                .or_else(|| base.strip_suffix("/responses"))
                .unwrap_or(base);
            let url = format!("{models_base}/models");
            let mut req = client
                .get(&url)
                .bearer_auth(&cfg.api_key)
                .timeout(timeout_dur);
            if cfg.vendor == BuiltinVendor::Openrouter {
                req = req
                    .header("HTTP-Referer", "https://beread.app")
                    .header("X-Title", "BeRead");
            }
            let resp = req.send().await.map_err(|e| {
                CommandError::new(
                    "NETWORK_ERROR",
                    format!("连接 {} 接口失败: {e}", cfg.vendor.display_label()),
                )
            })?;

            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                let body = resp.text().await.unwrap_or_default();
                return Err(CommandError::new(
                    "AUTH_FAILED",
                    format!(
                        "{} API Key 鉴权失败: {}",
                        cfg.vendor.display_label(),
                        extract_http_error_summary(status, &body)
                    ),
                ));
            }
            if !status.is_success() {
                let body = resp.text().await.unwrap_or_default();
                return Err(CommandError::new(
                    "API_ERROR",
                    format!(
                        "{} 接口返回错误: {}",
                        cfg.vendor.display_label(),
                        extract_http_error_summary(status, &body)
                    ),
                ));
            }
            let val = resp.json::<serde_json::Value>().await.map_err(|e| {
                CommandError::new(
                    "INVALID_RESPONSE",
                    format!("解析 {} 模型列表失败: {e}", cfg.vendor.display_label()),
                )
            })?;
            let mut models = parse_openai_models_list(&val, cfg.vendor);
            mark_default_model(
                &mut models,
                &cfg.default_model,
                cfg.default_model.trim().is_empty(),
            );
            Ok(models)
        }
    }
}

// ---------------------------------------------------------------------------
// OpenRouter OAuth PKCE Flow
// ---------------------------------------------------------------------------

fn generate_random_base64url(byte_len: usize) -> Result<String, CommandError> {
    let mut buf = vec![0u8; byte_len];
    getrandom::getrandom(&mut buf).map_err(|e| {
        CommandError::new("RNG_ERROR", format!("Failed to generate cryptographic randomness: {e}"))
    })?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

fn compute_pkce_s256_challenge(code_verifier: &str) -> String {
    let digest = Sha256::digest(code_verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

fn percent_encode_query_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_query_component(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_params(query: &str) -> BTreeMap<String, String> {
    let mut params = BTreeMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        params.insert(
            percent_decode_query_component(k),
            percent_decode_query_component(v),
        );
    }
    params
}

fn build_openrouter_auth_url(port: u16, state: &str, code_challenge: &str) -> String {
    let callback_url = format!("http://127.0.0.1:{port}{OPENROUTER_CALLBACK_PATH}?state={state}");
    format!(
        "{OPENROUTER_AUTH_URL}?callback_url={}&code_challenge={}&code_challenge_method=S256",
        percent_encode_query_component(&callback_url),
        percent_encode_query_component(code_challenge),
    )
}

async fn read_http_request_line(
    stream: &mut tokio::net::TcpStream,
) -> Result<(String, String), CommandError> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let read_fut = async {
        loop {
            let n = stream
                .read(&mut chunk)
                .await
                .map_err(|e| CommandError::io("Failed to read PKCE callback HTTP request", e))?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= MAX_PKCE_HTTP_REQ_BYTES {
                break;
            }
        }
        Ok::<(), CommandError>(())
    };
    tokio::time::timeout(Duration::from_secs(5), read_fut)
        .await
        .map_err(|_| CommandError::new("PKCE_CALLBACK_TIMEOUT", "读取本地回调请求超时"))??;

    let raw = String::from_utf8_lossy(&buf);
    let first_line = raw.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    Ok((method, target))
}

async fn write_http_html_response(
    stream: &mut tokio::net::TcpStream,
    status_line: &str,
    html_body: &str,
) {
    let body_bytes = html_body.as_bytes();
    let response = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body_bytes.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.write_all(body_bytes).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

const PKCE_SUCCESS_HTML_ZH: &str = r#"<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>BeRead · OpenRouter 授权成功</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f5;color:#1f2328}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px 32px;max-width:420px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#57606a;margin:0;line-height:1.6}</style></head>
<body><div class="card"><h1>OpenRouter 授权成功</h1><p>凭证已安全回传至 BeRead，现在可以关闭此浏览器标签页并返回应用。</p></div></body></html>"#;

const PKCE_ERROR_HTML_ZH: &str = r#"<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>BeRead · 授权校验失败</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f5;color:#1f2328}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px 32px;max-width:420px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 10px;color:#cf222e}p{font-size:14px;color:#57606a;margin:0;line-height:1.6}</style></head>
<body><div class="card"><h1>授权校验失败</h1><p>回调参数无效或状态不匹配，请关闭此页面并在 BeRead 中重新发起登录。</p></div></body></html>"#;

const PKCE_SUCCESS_HTML_EN: &str = r#"<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>BeRead · OpenRouter Connected</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f5;color:#1f2328}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px 32px;max-width:420px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#57606a;margin:0;line-height:1.6}</style></head>
<body><div class="card"><h1>OpenRouter Connected</h1><p>Your credentials were safely sent back to BeRead. You can close this browser tab and return to the app.</p></div></body></html>"#;

const PKCE_ERROR_HTML_EN: &str = r#"<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>BeRead · Authorization Failed</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f5;color:#1f2328}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px 32px;max-width:420px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 10px;color:#cf222e}p{font-size:14px;color:#57606a;margin:0;line-height:1.6}</style></head>
<body><div class="card"><h1>Authorization Failed</h1><p>The callback parameters were invalid or the state did not match. Close this page and start signing in again from BeRead.</p></div></body></html>"#;

fn pkce_callback_html(locale: Option<&str>) -> (&'static str, &'static str) {
    let is_english = locale
        .map(|raw| raw.trim().to_ascii_lowercase().starts_with("en"))
        .unwrap_or(false);
    if is_english {
        (PKCE_SUCCESS_HTML_EN, PKCE_ERROR_HTML_EN)
    } else {
        (PKCE_SUCCESS_HTML_ZH, PKCE_ERROR_HTML_ZH)
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_openrouter_pkce_login_inner<F>(
    store: &AiProvidersStore,
    listener: TcpListener,
    exchange_url: &str,
    timeout_dur: Duration,
    code_verifier: String,
    expected_state: String,
    auth_url: String,
    locale: Option<&str>,
    mut cancel_rx: oneshot::Receiver<()>,
    open_browser: F,
) -> Result<AiProvidersConfigView, CommandError>
where
    F: FnOnce(String) -> Result<(), CommandError>,
{
    let (pkce_success_html, pkce_error_html) = pkce_callback_html(locale);
    open_browser(auth_url)?;

    let deadline = tokio::time::Instant::now() + timeout_dur;
    let sleep = tokio::time::sleep_until(deadline);
    tokio::pin!(sleep);

    let auth_code = loop {
        tokio::select! {
            biased;
            _ = &mut cancel_rx => {
                return Err(CommandError::new("PKCE_CANCELLED", "已取消 OpenRouter 登录"));
            }
            _ = &mut sleep => {
                return Err(CommandError::new("PKCE_TIMEOUT", "OpenRouter 登录超时，请重试"));
            }
            accept_res = listener.accept() => {
                let (mut stream, _) = accept_res
                    .map_err(|e| CommandError::io("接收本地 PKCE 回调连接失败", e))?;
                let Ok((method, target)) = read_http_request_line(&mut stream).await else {
                    continue;
                };
                if method != "GET" {
                    write_http_html_response(&mut stream, "405 Method Not Allowed", pkce_error_html).await;
                    continue;
                }
                let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
                if path != OPENROUTER_CALLBACK_PATH {
                    write_http_html_response(&mut stream, "404 Not Found", "<html><body>Not Found</body></html>").await;
                    continue;
                }
                let params = parse_query_params(query);
                let got_state = params.get("state").map(String::as_str).unwrap_or("");
                if got_state != expected_state {
                    write_http_html_response(&mut stream, "400 Bad Request", pkce_error_html).await;
                    return Err(CommandError::new(
                        "PKCE_STATE_MISMATCH",
                        "OpenRouter 回调 state 校验失败（可能存在 CSRF 风险）",
                    ));
                }
                let code = params
                    .get("code")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let Some(code) = code else {
                    write_http_html_response(&mut stream, "400 Bad Request", pkce_error_html).await;
                    return Err(CommandError::new(
                        "PKCE_MISSING_CODE",
                        "OpenRouter 回调缺少授权 code",
                    ));
                };
                write_http_html_response(&mut stream, "200 OK", pkce_success_html).await;
                break code;
            }
        }
    };

    let exchange_body = serde_json::json!({
        "code": auth_code,
        "code_verifier": code_verifier,
        "code_challenge_method": "S256"
    });
    let client = client_for_url(exchange_url);
    let resp = client
        .post(exchange_url)
        .header("Content-Type", "application/json")
        .header("HTTP-Referer", "https://beread.app")
        .header("X-Title", "BeRead")
        .json(&exchange_body)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| {
            CommandError::new("PKCE_EXCHANGE_FAILED", format!("向 OpenRouter 换取密钥失败: {e}"))
        })?;

    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(CommandError::new(
            "PKCE_EXCHANGE_FAILED",
            format!(
                "OpenRouter 密钥换取失败: {}",
                extract_http_error_summary(status, &body)
            ),
        ));
    }

    let payload = resp.json::<serde_json::Value>().await.map_err(|e| {
        CommandError::new(
            "PKCE_EXCHANGE_FAILED",
            format!("解析 OpenRouter 密钥响应失败: {e}"),
        )
    })?;
    let key = payload
        .get("key")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CommandError::new(
                "PKCE_EXCHANGE_FAILED",
                "OpenRouter 密钥响应缺少有效的 key 字段",
            )
        })?
        .to_string();

    store.save_openrouter_pkce_key(key)
}

async fn run_openrouter_pkce_login_flow<F>(
    store: &AiProvidersStore,
    exchange_url: &str,
    timeout_dur: Duration,
    locale: Option<&str>,
    open_browser: F,
) -> Result<AiProvidersConfigView, CommandError>
where
    F: FnOnce(String) -> Result<(), CommandError>,
{
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| CommandError::io("绑定本地 PKCE 回调端口失败", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| CommandError::io("获取本地 PKCE 回调端口失败", e))?
        .port();

    let code_verifier = generate_random_base64url(32)?;
    let expected_state = generate_random_base64url(16)?;
    let code_challenge = compute_pkce_s256_challenge(&code_verifier);
    let auth_url = build_openrouter_auth_url(port, &expected_state, &code_challenge);

    let (token, cancel_rx) = store.register_pkce_cancel().await;
    let result = run_openrouter_pkce_login_inner(
        store,
        listener,
        exchange_url,
        timeout_dur,
        code_verifier,
        expected_state,
        auth_url,
        locale,
        cancel_rx,
        open_browser,
    )
    .await;
    store.clear_pkce_cancel_if(token).await;
    result
}

// ---------------------------------------------------------------------------
// 6 Tauri IPC Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_ai_providers_config(
    store: State<'_, AiProvidersStore>,
) -> Result<AiProvidersConfigView, CommandError> {
    let store = store.inner().clone();
    tokio::task::spawn_blocking(move || store.get_config_view())
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("读取 AI 配置任务失败: {e}")))?
}

#[tauri::command]
pub async fn save_builtin_ai_config(
    input: SaveBuiltinAiConfigInput,
    store: State<'_, AiProvidersStore>,
) -> Result<AiProvidersConfigView, CommandError> {
    let store = store.inner().clone();
    tokio::task::spawn_blocking(move || store.save_builtin_config(input))
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("保存内置 AI 配置任务失败: {e}")))?
}

#[tauri::command]
pub async fn test_builtin_ai_connection(
    store: State<'_, AiProvidersStore>,
) -> Result<Vec<ProviderModelInfo>, CommandError> {
    let store_ref = store.inner().clone();
    let cfg = tokio::task::spawn_blocking(move || store_ref.resolve_active_runtime_config())
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("读取 AI 配置任务失败: {e}")))??;
    let models = fetch_vendor_models(&cfg, MODEL_TEST_TIMEOUT).await?;
    let cache_key = model_probe_cache_key(&cfg);
    store.inner().put_cached_models(cache_key, models.clone());
    Ok(models)
}

#[tauri::command]
pub async fn start_openrouter_pkce_login(
    app: AppHandle,
    store: State<'_, AiProvidersStore>,
    locale: Option<String>,
) -> Result<AiProvidersConfigView, CommandError> {
    run_openrouter_pkce_login_flow(
        store.inner(),
        OPENROUTER_EXCHANGE_URL,
        PKCE_TIMEOUT,
        locale.as_deref(),
        move |auth_url| {
            app.opener()
                .open_url(&auth_url, None::<&str>)
                .map_err(|e| CommandError::new("OPEN_BROWSER_FAILED", format!("打开浏览器失败: {e}")))
        },
    )
    .await
}

#[tauri::command]
pub async fn cancel_openrouter_pkce_login(
    store: State<'_, AiProvidersStore>,
) -> Result<(), CommandError> {
    store.inner().cancel_pkce_login().await;
    Ok(())
}

#[tauri::command]
pub async fn save_custom_acp_config(
    input: CustomAcpConfigView,
    store: State<'_, AiProvidersStore>,
) -> Result<AiProvidersConfigView, CommandError> {
    let store = store.inner().clone();
    tokio::task::spawn_blocking(move || store.save_custom_acp_config(input))
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", format!("保存自定义 ACP 配置任务失败: {e}")))?
}

// ---------------------------------------------------------------------------
// 4 Vault-Sandboxed Surgical Tools
// ---------------------------------------------------------------------------

struct ToolSpec {
    name: &'static str,
    description: &'static str,
    parameters: serde_json::Value,
}

fn builtin_tool_specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "read_doc",
            description: "Read a Markdown document inside the active BeRead vault with 1-based line numbers (up to 400 lines per call).",
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Vault-relative path (or absolute path inside the vault) to a Markdown file."
                    },
                    "start_line": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-based inclusive start line (default 1)."
                    },
                    "end_line": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-based inclusive end line (capped at 400 lines per call)."
                    }
                },
                "required": ["path"]
            }),
        },
        ToolSpec {
            name: "search_vault",
            description: "Search across Markdown documents in the active BeRead vault for a query string and return matching paths, line numbers, and snippets.",
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Case-insensitive text query to search across the vault."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "description": "Maximum number of matches to return (default 20)."
                    }
                },
                "required": ["query"]
            }),
        },
        ToolSpec {
            name: "surgical_edit",
            description: "Apply a byte-preserving in-place replacement to a Markdown file in the vault. All untouched bytes, YAML frontmatter, blank lines, and line endings remain 100% identical.",
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Vault-relative path to the Markdown file to edit."
                    },
                    "old_text": {
                        "type": "string",
                        "description": "Exact existing text span to replace. Include enough surrounding context lines so it matches uniquely."
                    },
                    "new_text": {
                        "type": "string",
                        "description": "Replacement text for old_text."
                    },
                    "start_line_hint": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-based start line hint used to disambiguate repeated text within a +/-8 line window."
                    },
                    "end_line_hint": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-based end line hint paired with start_line_hint."
                    }
                },
                "required": ["path", "old_text", "new_text"]
            }),
        },
        ToolSpec {
            name: "upsert_html_block",
            description: "Insert or replace a self-contained Shadow DOM HTML block inside a Markdown document. Forbidden: <script>, javascript:, or external stylesheets (<link> / remote @import). Use inline <style> with var(--beread-*) semantic CSS variables.",
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Vault-relative path to the Markdown file."
                    },
                    "html_block": {
                        "type": "string",
                        "description": "Self-contained HTML block markup using inline <style> and var(--beread-*) variables."
                    },
                    "anchor_old_text": {
                        "type": "string",
                        "description": "Optional exact existing HTML block or Markdown anchor text to replace in-place."
                    },
                    "insert_after_line": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional 1-based line number after which to insert the HTML block (0 inserts at start of file)."
                    }
                },
                "required": ["path", "html_block"]
            }),
        },
    ]
}

fn openai_tools_json() -> serde_json::Value {
    serde_json::Value::Array(
        builtin_tool_specs()
            .into_iter()
            .map(|spec| {
                serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": spec.name,
                        "description": spec.description,
                        "parameters": spec.parameters
                    }
                })
            })
            .collect(),
    )
}

fn anthropic_tools_json() -> serde_json::Value {
    serde_json::Value::Array(
        builtin_tool_specs()
            .into_iter()
            .map(|spec| {
                serde_json::json!({
                    "name": spec.name,
                    "description": spec.description,
                    "input_schema": spec.parameters
                })
            })
            .collect(),
    )
}

struct ToolExecutionOutcome {
    ok: bool,
    content: String,
    summary: String,
    file_touch: Option<(String, &'static str)>,
}

fn resolve_vault_markdown_file(
    vault_root: &Path,
    requested_path: &str,
) -> Result<(PathBuf, String), CommandError> {
    let canon_root = std_fs::canonicalize(vault_root)
        .map_err(|e| CommandError::io("Failed to canonicalize vault root", e))?;
    let resolved = resolve_vault_path(&canon_root, requested_path, false)?;
    let meta = std_fs::metadata(&resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CommandError::new("NOT_FOUND", format!("File not found: {requested_path}"))
        } else {
            CommandError::io("Failed to inspect file", e)
        }
    })?;
    if !meta.is_file() {
        return Err(CommandError::new(
            "NOT_A_FILE",
            format!("Path is not a regular file: {requested_path}"),
        ));
    }
    let file_name = resolved
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CommandError::new("INVALID_PATH", "Invalid file name"))?;
    if !is_markdown_name(file_name) {
        return Err(CommandError::new(
            "UNSUPPORTED_FILE_TYPE",
            format!("Only Markdown files (.md, .markdown, .mdx) are accessible: {file_name}"),
        ));
    }
    let rel_path = normalize_rel_path(&canon_root, &resolved);
    Ok((resolved, rel_path))
}

fn find_all_byte_occurrences(haystack: &[u8], needle: &[u8]) -> Vec<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let first = needle[0];
    let mut pos = 0usize;
    while pos + needle.len() <= haystack.len() {
        let Some(rel) = memchr::memchr(first, &haystack[pos..=haystack.len() - needle.len()])
        else {
            break;
        };
        let idx = pos + rel;
        if &haystack[idx..idx + needle.len()] == needle {
            out.push(idx);
        }
        pos = idx + 1;
    }
    out
}

fn line_number_at_byte(buf: &[u8], offset: usize) -> usize {
    memchr::memchr_iter(b'\n', &buf[..offset.min(buf.len())]).count() + 1
}

fn detect_eol(bytes: &[u8]) -> &'static str {
    if bytes.windows(2).any(|w| w == b"\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

fn normalize_eol(text: &str, eol: &str) -> String {
    let lf = text.replace("\r\n", "\n").replace('\r', "\n");
    if eol == "\r\n" {
        lf.replace('\n', "\r\n")
    } else {
        lf
    }
}

fn locate_unique_span(
    bytes: &[u8],
    rel_path: &str,
    old_text: &str,
    new_text: &str,
    start_line_hint: Option<usize>,
    end_line_hint: Option<usize>,
) -> Result<(usize, usize, Vec<u8>, Vec<u8>), String> {
    if old_text.is_empty() {
        return Err("old_text cannot be empty".to_string());
    }

    let mut effective_old = old_text.as_bytes().to_vec();
    let mut effective_new = new_text.as_bytes().to_vec();
    let mut occurrences = find_all_byte_occurrences(bytes, &effective_old);

    if occurrences.is_empty() && detect_eol(bytes) == "\r\n" && old_text.contains('\n') && !old_text.contains("\r\n") {
        let crlf_old = old_text.replace('\n', "\r\n");
        let crlf_occ = find_all_byte_occurrences(bytes, crlf_old.as_bytes());
        if !crlf_occ.is_empty() {
            effective_old = crlf_old.into_bytes();
            if !new_text.contains("\r\n") {
                effective_new = new_text.replace('\n', "\r\n").into_bytes();
            }
            occurrences = crlf_occ;
        }
    }

    if occurrences.is_empty() {
        return Err(format!(
            "old_text was not found in '{rel_path}'. Call read_doc to verify the exact lines and characters before retrying."
        ));
    }

    let chosen_start = if occurrences.len() == 1 {
        occurrences[0]
    } else if start_line_hint.is_some() || end_line_hint.is_some() {
        let s_hint = start_line_hint.or(end_line_hint).unwrap_or(1).max(1);
        let e_hint = end_line_hint.or(start_line_hint).unwrap_or(s_hint).max(s_hint);
        let win_start = s_hint.saturating_sub(8).max(1);
        let win_end = e_hint.saturating_add(8);
        let filtered: Vec<usize> = occurrences
            .iter()
            .copied()
            .filter(|&off| {
                let line = line_number_at_byte(bytes, off);
                line >= win_start && line <= win_end
            })
            .collect();
        if filtered.len() == 1 {
            filtered[0]
        } else {
            let lines: Vec<String> = occurrences
                .iter()
                .map(|&off| format!("L{}", line_number_at_byte(bytes, off)))
                .collect();
            return Err(format!(
                "old_text matched {} locations in '{rel_path}' ({}) and could not be uniquely disambiguated around L{s_hint}-L{e_hint}. Include more surrounding context lines in old_text.",
                occurrences.len(),
                lines.join(", ")
            ));
        }
    } else {
        let lines: Vec<String> = occurrences
            .iter()
            .map(|&off| format!("L{}", line_number_at_byte(bytes, off)))
            .collect();
        return Err(format!(
            "old_text matched {} locations in '{rel_path}' ({}). Include more surrounding context lines in old_text or provide start_line_hint/end_line_hint.",
            occurrences.len(),
            lines.join(", ")
        ));
    };

    let end_byte = chosen_start + effective_old.len();
    Ok((chosen_start, end_byte, effective_old, effective_new))
}

fn validate_safe_html_block(html_block: &str) -> Result<(), String> {
    if html_block.trim().is_empty() {
        return Err("html_block cannot be empty".to_string());
    }
    let lower = html_block.to_ascii_lowercase();
    let collapsed: String = lower
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && !c.is_control())
        .collect();

    let has_script = lower.contains("<script") || collapsed.contains("<script");
    let has_js_uri = lower.contains("javascript:") || collapsed.contains("javascript:");
    let has_link_tag = lower.contains("<link") || collapsed.contains("<link");
    let has_remote_import = (lower.contains("@import") || collapsed.contains("@import"))
        && (lower.contains("http://")
            || lower.contains("https://")
            || collapsed.contains("url(//")
            || collapsed.contains("url(\"//")
            || collapsed.contains("url('//"));

    if has_script || has_js_uri || has_link_tag || has_remote_import {
        return Err(
            "Unsafe html_block rejected: <script>, javascript:, and external stylesheets (<link> / remote @import) are forbidden. Use self-contained HTML with inline <style> and var(--beread-*) semantic CSS variables for Shadow DOM and light/dark mode compatibility."
                .to_string(),
        );
    }
    Ok(())
}

fn byte_offset_after_line(bytes: &[u8], line_no: usize) -> usize {
    if line_no == 0 {
        return 0;
    }
    for (idx, nl_pos) in memchr::memchr_iter(b'\n', bytes).enumerate() {
        if idx + 1 == line_no {
            return nl_pos + 1;
        }
    }
    bytes.len()
}

#[derive(Clone, Default)]
struct TurnFileBaselines {
    by_path: Arc<StdMutex<BTreeMap<PathBuf, String>>>,
}

impl TurnFileBaselines {
    fn seed_from_vault(vault_root: &Path) -> Self {
        const MAX_SEEDED_FILES: usize = 4096;
        let _vault_read = vault_read_guard();
        let mut map = BTreeMap::new();
        let Ok(canon_root) = std_fs::canonicalize(vault_root) else {
            return Self::default();
        };
        let mut stack = vec![canon_root];
        while let Some(dir) = stack.pop() {
            if map.len() >= MAX_SEEDED_FILES {
                break;
            }
            let Ok(entries) = std_fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if map.len() >= MAX_SEEDED_FILES {
                    break;
                }
                let file_name = entry.file_name();
                let name_str = file_name.to_string_lossy();
                if name_str.starts_with('.') || should_skip_entry_name(&name_str) {
                    continue;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let path = entry.path();
                if ft.is_dir() {
                    stack.push(path);
                } else if ft.is_file() && is_markdown_name(&name_str) {
                    if let Ok(meta) = entry.metadata() {
                        if meta.len() <= MAX_DOC_READ_BYTES as u64 {
                            if let Ok(bytes) = std_fs::read(&path) {
                                let key = std_fs::canonicalize(&path).unwrap_or(path);
                                map.insert(key, sha256_hex(&bytes));
                            }
                        }
                    }
                }
            }
        }
        Self {
            by_path: Arc::new(StdMutex::new(map)),
        }
    }

    fn record(&self, canonical_path: PathBuf, sha256: String) {
        self.by_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(canonical_path, sha256);
    }

    fn expected_for(&self, canonical_path: &Path) -> Option<String> {
        self.by_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(canonical_path)
            .cloned()
    }
}

fn tool_read_doc(
    vault_root: &Path,
    args: &serde_json::Value,
    baselines: &TurnFileBaselines,
) -> ToolExecutionOutcome {
    let Some(path) = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return ToolExecutionOutcome {
            ok: false,
            content: "Missing required string parameter 'path'.".to_string(),
            summary: "Missing path".to_string(),
            file_touch: None,
        };
    };

    let (resolved, rel_path) = match resolve_vault_markdown_file(vault_root, path) {
        Ok(pair) => pair,
        Err(err) => {
            return ToolExecutionOutcome {
                ok: false,
                content: err.message.clone(),
                summary: err.message,
                file_touch: None,
            };
        }
    };

    let bytes = {
        let _vault_read = vault_read_guard();
        match std_fs::read(&resolved) {
            Ok(b) => b,
            Err(err) => {
                let msg = format!("Failed to read '{rel_path}': {err}");
                return ToolExecutionOutcome {
                    ok: false,
                    content: msg.clone(),
                    summary: msg,
                    file_touch: None,
                };
            }
        }
    };
    if bytes.len() > MAX_DOC_READ_BYTES {
        let msg = format!("Document '{rel_path}' exceeds maximum readable size of 4 MiB.");
        return ToolExecutionOutcome {
            ok: false,
            content: msg.clone(),
            summary: msg,
            file_touch: None,
        };
    }
    let doc_sha = sha256_hex(&bytes);
    let content = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(_) => {
            let msg = format!("Document '{rel_path}' is not valid UTF-8.");
            return ToolExecutionOutcome {
                ok: false,
                content: msg.clone(),
                summary: msg,
                file_touch: None,
            };
        }
    };
    baselines.record(resolved, doc_sha);

    let lines: Vec<&str> = content.lines().collect();
    let total_lines = lines.len();
    let start_line = args
        .get("start_line")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).max(1))
        .unwrap_or(1);
    let requested_end = args
        .get("end_line")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).max(start_line))
        .unwrap_or_else(|| start_line.saturating_add(MAX_READ_DOC_LINES - 1));
    let capped_end = requested_end
        .min(start_line.saturating_add(MAX_READ_DOC_LINES - 1))
        .min(total_lines);

    let mut out = String::new();
    use std::fmt::Write as _;
    if total_lines == 0 {
        let _ = writeln!(out, "File: {rel_path} (empty file, 0 lines)");
    } else if start_line > total_lines {
        let _ = writeln!(
            out,
            "File: {rel_path} (total {total_lines} lines; requested start_line {start_line} is past EOF)"
        );
    } else {
        let _ = writeln!(
            out,
            "File: {rel_path} (lines {start_line}-{capped_end} of {total_lines})"
        );
        for line_no in start_line..=capped_end {
            let _ = writeln!(out, "L{line_no}: {}", lines[line_no - 1]);
        }
        if capped_end < total_lines {
            let _ = writeln!(
                out,
                "[Truncated: {} more line(s) remaining. Call read_doc with start_line={} to continue.]",
                total_lines - capped_end,
                capped_end + 1
            );
        }
    }

    let summary = format!("Read {rel_path} ({total_lines} lines)");
    ToolExecutionOutcome {
        ok: true,
        content: truncate_preview(&out, MAX_TOOL_RESULT_CHARS),
        summary,
        file_touch: Some((rel_path, "read")),
    }
}

fn tool_search_vault(vault_root: &Path, args: &serde_json::Value) -> ToolExecutionOutcome {
    let Some(query) = args
        .get("query")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return ToolExecutionOutcome {
            ok: false,
            content: "Missing required string parameter 'query'.".to_string(),
            summary: "Missing query".to_string(),
            file_touch: None,
        };
    };
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, 50))
        .unwrap_or(20);

    match search_vault_in_root(vault_root, query) {
        Ok(mut matches) => {
            let total_found = matches.len();
            matches.truncate(limit);
            if matches.is_empty() {
                return ToolExecutionOutcome {
                    ok: true,
                    content: format!("No matches found for query: {query}"),
                    summary: "0 matches".to_string(),
                    file_touch: None,
                };
            }
            use std::fmt::Write as _;
            let mut out = String::new();
            let _ = writeln!(
                out,
                "Found {} match(es) for '{query}' (showing {}):",
                total_found,
                matches.len()
            );
            for m in &matches {
                let _ = writeln!(out, "{}:L{}: {}", m.rel_path, m.line, m.snippet);
            }
            ToolExecutionOutcome {
                ok: true,
                content: truncate_preview(&out, MAX_TOOL_RESULT_CHARS),
                summary: format!("{} match(es)", matches.len()),
                file_touch: None,
            }
        }
        Err(err) => ToolExecutionOutcome {
            ok: false,
            content: err.message.clone(),
            summary: err.message,
            file_touch: None,
        },
    }
}

fn tool_surgical_edit(
    vault_root: &Path,
    args: &serde_json::Value,
    baselines: &TurnFileBaselines,
) -> ToolExecutionOutcome {
    let Some(path) = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return ToolExecutionOutcome {
            ok: false,
            content: "Missing required string parameter 'path'.".to_string(),
            summary: "Missing path".to_string(),
            file_touch: None,
        };
    };
    let Some(old_text) = args.get("old_text").and_then(|v| v.as_str()) else {
        return ToolExecutionOutcome {
            ok: false,
            content: "Missing required string parameter 'old_text'.".to_string(),
            summary: "Missing old_text".to_string(),
            file_touch: None,
        };
    };
    let Some(new_text) = args.get("new_text").and_then(|v| v.as_str()) else {
        return ToolExecutionOutcome {
            ok: false,
            content: "Missing required string parameter 'new_text'.".to_string(),
            summary: "Missing new_text".to_string(),
            file_touch: None,
        };
    };
    let start_line_hint = args
        .get("start_line_hint")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize);
    let end_line_hint = args
        .get("end_line_hint")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize);

    let (resolved, rel_path) = match resolve_vault_markdown_file(vault_root, path) {
        Ok(pair) => pair,
        Err(err) => {
            return ToolExecutionOutcome {
                ok: false,
                content: err.message.clone(),
                summary: err.message,
                file_touch: None,
            };
        }
    };

    let explicit_expected_sha = args
        .get("expected_sha256")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    let vault_read = vault_read_guard();
    let _write_guard = acquire_file_write_guard(vault_read, &resolved);

    let bytes = match std_fs::read(&resolved) {
        Ok(b) => b,
        Err(err) => {
            let msg = format!("Failed to read '{rel_path}': {err}");
            return ToolExecutionOutcome {
                ok: false,
                content: msg.clone(),
                summary: msg,
                file_touch: None,
            };
        }
    };
    let actual_sha = sha256_hex(&bytes);
    if let Some(expected_sha) = explicit_expected_sha.or_else(|| baselines.expected_for(&resolved))
    {
        if actual_sha != expected_sha {
            let msg = format!(
                "CONFLICT: '{rel_path}' was modified externally before surgical_edit (expected sha256 {expected_sha}, found {actual_sha}). Call read_doc on '{rel_path}' to inspect the latest content before editing."
            );
            return ToolExecutionOutcome {
                ok: false,
                content: msg,
                summary: format!("Conflict on '{rel_path}': modified externally"),
                file_touch: None,
            };
        }
    }
    if std::str::from_utf8(&bytes).is_err() {
        let msg = format!("Document '{rel_path}' is not valid UTF-8.");
        return ToolExecutionOutcome {
            ok: false,
            content: msg.clone(),
            summary: msg,
            file_touch: None,
        };
    }

    let (start_byte, end_byte, expected_old, effective_new) = match locate_unique_span(
        &bytes,
        &rel_path,
        old_text,
        new_text,
        start_line_hint,
        end_line_hint,
    ) {
        Ok(span) => span,
        Err(msg) => {
            return ToolExecutionOutcome {
                ok: false,
                content: msg.clone(),
                summary: truncate_preview(&msg, 200),
                file_touch: None,
            };
        }
    };

    let start_line = line_number_at_byte(&bytes, start_byte);
    let end_line = line_number_at_byte(&bytes, end_byte.saturating_sub(1).max(start_byte));

    let patched = match apply_surgical_patch_bytes(
        &bytes,
        start_byte,
        end_byte,
        &expected_old,
        &effective_new,
    ) {
        Ok(buf) => buf,
        Err(err) => {
            return ToolExecutionOutcome {
                ok: false,
                content: err.message.clone(),
                summary: err.message,
                file_touch: None,
            };
        }
    };

    // Pass an empty SuppressionRegistry so BeRead's watcher reloads the updated
    // document on disk just like external agents do.
    let no_suppress = SuppressionRegistry::default();
    let meta = match atomic_write_bytes(&resolved, &patched, &no_suppress) {
        Ok(m) => m,
        Err(err) => {
            return ToolExecutionOutcome {
                ok: false,
                content: err.message.clone(),
                summary: err.message,
                file_touch: None,
            };
        }
    };
    baselines.record(resolved, meta.sha256);

    let delta = patched.len() as isize - bytes.len() as isize;
    let summary = format!("Edited {rel_path} (L{start_line}-L{end_line}, delta {delta:+} bytes)");
    ToolExecutionOutcome {
        ok: true,
        content: summary.clone(),
        summary,
        file_touch: Some((rel_path, "write")),
    }
}

fn tool_upsert_html_block(
    vault_root: &Path,
    args: &serde_json::Value,
    baselines: &TurnFileBaselines,
) -> ToolExecutionOutcome {
    let Some(path) = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return ToolExecutionOutcome {
            ok: false,
            content: "Missing required string parameter 'path'.".to_string(),
            summary: "Missing path".to_string(),
            file_touch: None,
        };
    };
    let Some(html_block) = args.get("html_block").and_then(|v| v.as_str()) else {
        return ToolExecutionOutcome {
            ok: false,
            content: "Missing required string parameter 'html_block'.".to_string(),
            summary: "Missing html_block".to_string(),
            file_touch: None,
        };
    };
    if let Err(msg) = validate_safe_html_block(html_block) {
        return ToolExecutionOutcome {
            ok: false,
            content: msg.clone(),
            summary: truncate_preview(&msg, 200),
            file_touch: None,
        };
    }

    let anchor_old_text = args
        .get("anchor_old_text")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let insert_after_line = args
        .get("insert_after_line")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize);

    if anchor_old_text.is_none() && insert_after_line.is_none() {
        let msg = "Provide either 'anchor_old_text' (for in-place replacement) or 'insert_after_line' (for insertion).";
        return ToolExecutionOutcome {
            ok: false,
            content: msg.to_string(),
            summary: msg.to_string(),
            file_touch: None,
        };
    }

    let (resolved, rel_path) = match resolve_vault_markdown_file(vault_root, path) {
        Ok(pair) => pair,
        Err(err) => {
            return ToolExecutionOutcome {
                ok: false,
                content: err.message.clone(),
                summary: err.message,
                file_touch: None,
            };
        }
    };

    let explicit_expected_sha = args
        .get("expected_sha256")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    let vault_read = vault_read_guard();
    let _write_guard = acquire_file_write_guard(vault_read, &resolved);

    let bytes = match std_fs::read(&resolved) {
        Ok(b) => b,
        Err(err) => {
            let msg = format!("Failed to read '{rel_path}': {err}");
            return ToolExecutionOutcome {
                ok: false,
                content: msg.clone(),
                summary: msg,
                file_touch: None,
            };
        }
    };
    let actual_sha = sha256_hex(&bytes);
    if let Some(expected_sha) = explicit_expected_sha.or_else(|| baselines.expected_for(&resolved))
    {
        if actual_sha != expected_sha {
            let msg = format!(
                "CONFLICT: '{rel_path}' was modified externally before upsert_html_block (expected sha256 {expected_sha}, found {actual_sha}). Call read_doc on '{rel_path}' to inspect the latest content before editing."
            );
            return ToolExecutionOutcome {
                ok: false,
                content: msg,
                summary: format!("Conflict on '{rel_path}': modified externally"),
                file_touch: None,
            };
        }
    }
    if std::str::from_utf8(&bytes).is_err() {
        let msg = format!("Document '{rel_path}' is not valid UTF-8.");
        return ToolExecutionOutcome {
            ok: false,
            content: msg.clone(),
            summary: msg,
            file_touch: None,
        };
    }

    let eol = detect_eol(&bytes);
    let normalized_html = normalize_eol(html_block, eol);

    let (patched, action_desc) = if let Some(anchor) = anchor_old_text {
        let (start_byte, end_byte, expected_old, effective_new) =
            match locate_unique_span(&bytes, &rel_path, anchor, &normalized_html, None, None) {
                Ok(span) => span,
                Err(msg) => {
                    return ToolExecutionOutcome {
                        ok: false,
                        content: msg.clone(),
                        summary: truncate_preview(&msg, 200),
                        file_touch: None,
                    };
                }
            };
        let patched = match apply_surgical_patch_bytes(
            &bytes,
            start_byte,
            end_byte,
            &expected_old,
            &effective_new,
        ) {
            Ok(b) => b,
            Err(err) => {
                return ToolExecutionOutcome {
                    ok: false,
                    content: err.message.clone(),
                    summary: err.message,
                    file_touch: None,
                };
            }
        };
        let line = line_number_at_byte(&bytes, start_byte);
        (patched, format!("Replaced HTML block in {rel_path} at L{line}"))
    } else {
        let line_no = insert_after_line.unwrap_or(0);
        let insert_pos = byte_offset_after_line(&bytes, line_no);
        let trimmed_html = normalized_html.trim_end_matches(&['\r', '\n'][..]);
        let before = &bytes[..insert_pos];
        let after = &bytes[insert_pos..];

        let prefix = if insert_pos == 0 {
            String::new()
        } else if before.ends_with(b"\r\n\r\n") || before.ends_with(b"\n\n") {
            String::new()
        } else if before.ends_with(b"\n") {
            eol.to_string()
        } else {
            format!("{eol}{eol}")
        };

        let suffix = if after.is_empty() {
            eol.to_string()
        } else if after.starts_with(b"\r\n") || after.starts_with(b"\n") {
            eol.to_string()
        } else {
            format!("{eol}{eol}")
        };

        let insertion = format!("{prefix}{trimmed_html}{suffix}");
        let patched = match apply_surgical_patch_bytes(
            &bytes,
            insert_pos,
            insert_pos,
            b"",
            insertion.as_bytes(),
        ) {
            Ok(b) => b,
            Err(err) => {
                return ToolExecutionOutcome {
                    ok: false,
                    content: err.message.clone(),
                    summary: err.message,
                    file_touch: None,
                };
            }
        };
        (
            patched,
            format!("Inserted HTML block into {rel_path} after L{line_no}"),
        )
    };

    let no_suppress = SuppressionRegistry::default();
    let meta = match atomic_write_bytes(&resolved, &patched, &no_suppress) {
        Ok(m) => m,
        Err(err) => {
            return ToolExecutionOutcome {
                ok: false,
                content: err.message.clone(),
                summary: err.message,
                file_touch: None,
            };
        }
    };
    baselines.record(resolved, meta.sha256);

    ToolExecutionOutcome {
        ok: true,
        content: action_desc.clone(),
        summary: action_desc,
        file_touch: Some((rel_path, "write")),
    }
}

fn execute_builtin_tool_with_baselines(
    vault_root: &Path,
    tool_name: &str,
    args: &serde_json::Value,
    baselines: &TurnFileBaselines,
) -> ToolExecutionOutcome {
    match tool_name {
        "read_doc" => tool_read_doc(vault_root, args, baselines),
        "search_vault" => tool_search_vault(vault_root, args),
        "surgical_edit" => tool_surgical_edit(vault_root, args, baselines),
        "upsert_html_block" => tool_upsert_html_block(vault_root, args, baselines),
        other => ToolExecutionOutcome {
            ok: false,
            content: format!(
                "Unknown tool '{other}'. Only read_doc, search_vault, surgical_edit, and upsert_html_block are available."
            ),
            summary: format!("Unknown tool '{other}'"),
            file_touch: None,
        },
    }
}

#[cfg(test)]
fn execute_builtin_tool(
    vault_root: &Path,
    tool_name: &str,
    args: &serde_json::Value,
) -> ToolExecutionOutcome {
    execute_builtin_tool_with_baselines(
        vault_root,
        tool_name,
        args,
        &TurnFileBaselines::default(),
    )
}

// ---------------------------------------------------------------------------
// Dual-Protocol Streaming SSE Engine (OpenAI-Compatible + Anthropic)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ToolCallRequest {
    id: String,
    name: String,
    arguments_json: String,
}

#[derive(Debug, Clone)]
enum ConvMessage {
    User(String),
    Assistant {
        text: String,
        tool_calls: Vec<ToolCallRequest>,
        reasoning_content: Option<String>,
        reasoning_details: Vec<serde_json::Value>,
        anthropic_thinking_blocks: Vec<serde_json::Value>,
        responses_output_items: Vec<serde_json::Value>,
    },
    ToolResult {
        call_id: String,
        content: String,
        is_error: bool,
    },
}

struct ModelStepResult {
    reasoning_content: Option<String>,
    reasoning_details: Vec<serde_json::Value>,
    anthropic_thinking_blocks: Vec<serde_json::Value>,
    responses_output_items: Vec<serde_json::Value>,
    assistant_text: String,
    tool_calls: Vec<ToolCallRequest>,
    usage: TurnUsage,
}

enum StepError {
    Cancelled,
    Api {
        code: String,
        message: String,
        recoverable: bool,
    },
}

fn build_builtin_system_prompt(vault_root: &Path, surface: Option<&str>) -> String {
    let vault_name = vault_root
        .file_name()
        .map(|n| n.to_string_lossy())
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| std::borrow::Cow::Borrowed("vault"));
    let mut prompt = format!(
        "You are BeRead's built-in Markdown microkernel assistant working inside vault `{}`.\n\
         - Scope: You only have 4 surgical tools: `read_doc`, `search_vault`, `surgical_edit`, and `upsert_html_block`. You have no shell or external filesystem access.\n\
         - Byte-preserving edits: Use `read_doc` first when needed, then call `surgical_edit` with exact context lines so untouched Markdown lines, YAML frontmatter, blank lines, and line endings stay byte-for-byte identical.\n\
         - Embedded HTML blocks: When inserting or updating interactive/visual HTML blocks via `upsert_html_block`, write self-contained HTML with inline `<style>` using `var(--beread-*)` semantic CSS variables for Shadow DOM isolation and light/dark mode compatibility. Never include `<script>`, `javascript:`, or external `<link>` stylesheets.\n\
         - Communication: Be concise, accurate, and reply in the user's language.",
        vault_name
    );
    if matches!(surface.map(str::trim), Some("capsule")) {
        prompt.push_str(
            "\n- Capsule surface: Apply requested edits directly to the targeted document span via `surgical_edit` or `upsert_html_block` unless the user asked a pure question.",
        );
    }
    prompt
}

async fn wait_for_cancel(cancel_flag: &AtomicBool, closed: &AtomicBool, notify: &Notify) {
    loop {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if cancel_flag.load(Ordering::SeqCst) || closed.load(Ordering::SeqCst) {
            return;
        }
        notified.await;
    }
}

fn build_openai_messages_json(system_prompt: &str, history: &[ConvMessage]) -> serde_json::Value {
    let mut msgs = Vec::with_capacity(history.len() + 1);
    msgs.push(serde_json::json!({
        "role": "system",
        "content": system_prompt
    }));
    for item in history {
        match item {
            ConvMessage::User(text) => {
                msgs.push(serde_json::json!({
                    "role": "user",
                    "content": text
                }));
            }
            ConvMessage::Assistant {
                text, tool_calls, reasoning_content, reasoning_details, ..
            } => {
                let mut msg = serde_json::json!({"role": "assistant", "content": text});
                if let Some(reasoning) = reasoning_content.as_ref().filter(|s| !s.is_empty()) {
                    msg["reasoning_content"] = serde_json::json!(reasoning);
                }
                if !reasoning_details.is_empty() {
                    msg["reasoning_details"] = serde_json::json!(reasoning_details);
                }
                if !tool_calls.is_empty() {
                    let calls: Vec<serde_json::Value> = tool_calls
                        .iter()
                        .map(|tc| {
                            serde_json::json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.name,
                                    "arguments": tc.arguments_json
                                }
                            })
                        })
                        .collect();
                    if text.is_empty() {
                        msg["content"] = serde_json::Value::Null;
                    }
                    msg["tool_calls"] = serde_json::Value::Array(calls);
                }
                msgs.push(msg);
            }
            ConvMessage::ToolResult {
                call_id, content, ..
            } => {
                msgs.push(serde_json::json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": content
                }));
            }
        }
    }
    serde_json::Value::Array(msgs)
}

fn build_anthropic_messages_json(history: &[ConvMessage]) -> serde_json::Value {
    let mut msgs = Vec::new();
    let mut pending_tool_results: Vec<serde_json::Value> = Vec::new();

    let flush_tool_results =
        |pending: &mut Vec<serde_json::Value>, out: &mut Vec<serde_json::Value>| {
            if !pending.is_empty() {
                let blocks = std::mem::take(pending);
                out.push(serde_json::json!({
                    "role": "user",
                    "content": blocks
                }));
            }
        };

    for item in history {
        match item {
            ConvMessage::ToolResult {
                call_id,
                content,
                is_error,
            } => {
                pending_tool_results.push(serde_json::json!({
                    "type": "tool_result",
                    "tool_use_id": call_id,
                    "content": content,
                    "is_error": is_error
                }));
            }
            ConvMessage::User(text) => {
                flush_tool_results(&mut pending_tool_results, &mut msgs);
                msgs.push(serde_json::json!({
                    "role": "user",
                    "content": text
                }));
            }
            ConvMessage::Assistant { text, tool_calls, anthropic_thinking_blocks, .. } => {
                flush_tool_results(&mut pending_tool_results, &mut msgs);
                let mut blocks = anthropic_thinking_blocks.clone();
                if !text.is_empty() {
                    blocks.push(serde_json::json!({
                        "type": "text",
                        "text": text
                    }));
                }
                for tc in tool_calls {
                    let parsed_input = serde_json::from_str::<serde_json::Value>(&tc.arguments_json)
                        .unwrap_or_else(|_| serde_json::json!({}));
                    blocks.push(serde_json::json!({
                        "type": "tool_use",
                        "id": tc.id,
                        "name": tc.name,
                        "input": parsed_input
                    }));
                }
                if blocks.is_empty() {
                    blocks.push(serde_json::json!({ "type": "text", "text": "" }));
                }
                msgs.push(serde_json::json!({
                    "role": "assistant",
                    "content": blocks
                }));
            }
        }
    }
    flush_tool_results(&mut pending_tool_results, &mut msgs);
    serde_json::Value::Array(msgs)
}

#[derive(Default)]
struct OpenAiPartialToolCall {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct OpenAiSseAccumulator {
    assistant_text: String,
    tool_calls: BTreeMap<usize, OpenAiPartialToolCall>,
    responses_output_items: BTreeMap<usize, serde_json::Value>,
    usage: TurnUsage,
    finish_reason: Option<String>,
    reasoning_content: Option<String>,
    reasoning_details: Vec<serde_json::Value>,
    done: bool,
}

fn process_openai_sse_data(
    data: &str,
    turn_id: &str,
    acc: &mut OpenAiSseAccumulator,
    coalescer: &mut DeltaCoalescer,
    on_event: &Channel<UnifiedAgentEvent>,
) -> Result<(), StepError> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if trimmed == "[DONE]" {
        acc.done = true;
        return Ok(());
    }

    let val: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Ok(()),
    };

    if let Some(err_obj) = val.get("error").filter(|e| !e.is_null()) {
        let msg = err_obj
            .get("message")
            .and_then(|m| m.as_str())
            .or_else(|| err_obj.as_str())
            .unwrap_or("Model API returned an error")
            .to_string();
        return Err(StepError::Api {
            code: "BUILTIN_API_ERROR".to_string(),
            message: msg,
            recoverable: true,
        });
    }

    if let Some(usage) = val.get("usage").filter(|u| u.is_object()) {
        if let Some(inp) = usage
            .get("prompt_tokens")
            .or_else(|| usage.get("input_tokens"))
            .and_then(|v| v.as_u64())
        {
            acc.usage.input_tokens = Some(inp);
        }
        if let Some(out) = usage
            .get("completion_tokens")
            .or_else(|| usage.get("output_tokens"))
            .and_then(|v| v.as_u64())
        {
            acc.usage.output_tokens = Some(out);
        }
    }

    let Some(choice) = val
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
    else {
        return Ok(());
    };
    if let Some(reason) = choice["finish_reason"].as_str().filter(|s| !s.is_empty()) {
        acc.finish_reason = Some(reason.to_owned());
    }
    let Some(delta) = choice.get("delta").filter(|v| v.is_object())
        .or_else(|| choice.get("message").filter(|v| v.is_object()))
    else {
        return Ok(());
    };
    if let Some(details) = delta["reasoning_details"].as_array() {
        acc.reasoning_details.extend_from_slice(details);
    }

    if let Some(thinking) = delta["reasoning_content"].as_str().filter(|s| !s.is_empty())
        .or_else(|| delta["reasoning"].as_str().filter(|s| !s.is_empty()))
    {
        acc.reasoning_content.get_or_insert_with(String::new).push_str(thinking);
        coalescer.send(
            UnifiedAgentEvent::ThinkingDelta {
                turn_id: turn_id.to_string(),
                text: thinking.to_string(),
            },
            on_event,
        );
    }

    let content = match &delta["content"] {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(parts) => parts.iter()
            .filter(|part| part["type"] == "text")
            .filter_map(|part| part["text"].as_str())
            .collect::<String>(),
        _ => String::new(),
    };
    if !content.is_empty() {
        acc.assistant_text.push_str(&content);
        coalescer.send(
            UnifiedAgentEvent::TextDelta {
                turn_id: turn_id.to_string(),
                text: content.to_string(),
            },
            on_event,
        );
    }

    if let Some(tc_arr) = delta.get("tool_calls").and_then(|v| v.as_array()) {
        for (fallback_idx, item) in tc_arr.iter().enumerate() {
            let idx = item
                .get("index")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or_else(|| {
                    let Some((&last, _)) = acc.tool_calls.last_key_value() else {
                        return fallback_idx;
                    };
                    if let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) {
                        return acc.tool_calls.iter()
                            .find_map(|(&i, call)| (call.id == id).then_some(i))
                            .unwrap_or(last + 1);
                    }
                    if tc_arr.len() == 1 { last } else { fallback_idx }
                });
            let entry = acc.tool_calls.entry(idx).or_default();
            if let Some(id) = item
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                entry.id = id.to_string();
            }
            if let Some(func) = item.get("function") {
                if let Some(name) = func
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    if entry.name.is_empty() {
                        entry.name.push_str(name);
                    } else if entry.name != name {
                        entry.name.push_str(name);
                    }
                }
                if let Some(arg_chunk) = func.get("arguments").and_then(|v| v.as_str()) {
                    entry.arguments.push_str(arg_chunk);
                } else if func["arguments"].is_object() {
                    entry.arguments = func["arguments"].to_string();
                }
            }
        }
    }

    Ok(())
}

#[derive(Default)]
struct AnthropicBlockState {
    kind: String,
    id: String,
    name: String,
    initial_input: Option<String>,
    input_json: Option<String>,
    thinking: String,
    signature: String,
    redacted: Option<serde_json::Value>,
}

#[derive(Default)]
struct AnthropicSseAccumulator {
    stop_reason: Option<String>,
    assistant_text: String,
    blocks: BTreeMap<usize, AnthropicBlockState>,
    usage: TurnUsage,
    done: bool,
}

fn process_anthropic_sse_data(
    event_hint: Option<&str>,
    data: &str,
    turn_id: &str,
    acc: &mut AnthropicSseAccumulator,
    coalescer: &mut DeltaCoalescer,
    on_event: &Channel<UnifiedAgentEvent>,
) -> Result<(), StepError> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let val: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Ok(()),
    };

    let event_type = val
        .get("type")
        .and_then(|v| v.as_str())
        .or(event_hint)
        .unwrap_or("");

    match event_type {
        "message_start" => {
            if let Some(u) = val.get("message").and_then(|m| m.get("usage")) {
                let base_in = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let cache_read = u
                    .get("cache_read_input_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let cache_create = u
                    .get("cache_creation_input_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let total_in = base_in + cache_read + cache_create;
                if total_in > 0 {
                    acc.usage.input_tokens = Some(total_in);
                }
            }
        }
        "content_block_start" => {
            let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if let Some(cb) = val.get("content_block") {
                let cb_type = cb.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let state = acc.blocks.entry(idx).or_default();
                state.kind = cb_type.to_string();
                match cb_type {
                    "tool_use" => {
                        state.id = cb
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        state.name = cb
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        state.initial_input = cb.get("input").filter(|v| v.is_object())
                            .map(ToString::to_string);
                    }
                    "redacted_thinking" if cb["data"].is_string() => {
                        state.redacted = Some(cb.clone());
                    }
                    "text" => {
                        if let Some(t) = cb
                            .get("text")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                        {
                            acc.assistant_text.push_str(t);
                            coalescer.send(
                                UnifiedAgentEvent::TextDelta {
                                    turn_id: turn_id.to_string(),
                                    text: t.to_string(),
                                },
                                on_event,
                            );
                        }
                    }
                    "thinking" => {
                        state.thinking = cb["thinking"].as_str().unwrap_or_default().to_owned();
                        state.signature = cb["signature"].as_str().unwrap_or_default().to_owned();
                        if let Some(t) = cb
                            .get("thinking")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                        {
                            coalescer.send(
                                UnifiedAgentEvent::ThinkingDelta {
                                    turn_id: turn_id.to_string(),
                                    text: t.to_string(),
                                },
                                on_event,
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
        "content_block_delta" => {
            let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if let Some(delta) = val.get("delta") {
                match delta.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                    "text_delta" => {
                        if let Some(text) = delta
                            .get("text")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                        {
                            acc.assistant_text.push_str(text);
                            coalescer.send(
                                UnifiedAgentEvent::TextDelta {
                                    turn_id: turn_id.to_string(),
                                    text: text.to_string(),
                                },
                                on_event,
                            );
                        }
                    }
                    "signature_delta" => {
                        if let Some(signature) = delta["signature"].as_str() {
                            acc.blocks.entry(idx).or_default().signature.push_str(signature);
                        }
                    }
                    "thinking_delta" => {
                        if let Some(thinking) = delta
                            .get("thinking")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                        {
                            acc.blocks.entry(idx).or_default().thinking.push_str(thinking);
                            coalescer.send(
                                UnifiedAgentEvent::ThinkingDelta {
                                    turn_id: turn_id.to_string(),
                                    text: thinking.to_string(),
                                },
                                on_event,
                            );
                        }
                    }
                    "input_json_delta" => {
                        if let Some(partial) = delta.get("partial_json").and_then(|v| v.as_str()) {
                            let state = acc.blocks.entry(idx).or_default();
                            state.input_json.get_or_insert_with(String::new).push_str(partial);
                        }
                    }
                    _ => {}
                }
            }
        }
        "message_delta" => {
            if let Some(reason) = val["delta"]["stop_reason"].as_str() {
                acc.stop_reason = Some(reason.to_owned());
            }
            if let Some(u) = val.get("usage") {
                if let Some(out) = u.get("output_tokens").and_then(|v| v.as_u64()) {
                    acc.usage.output_tokens = Some(out);
                }
            }
        }
        "message_stop" => {
            acc.done = true;
        }
        "error" => {
            let msg = val
                .get("error")
                .and_then(|e| e.get("message").and_then(|m| m.as_str()))
                .unwrap_or("Anthropic streaming error")
                .to_string();
            return Err(StepError::Api {
                code: "ANTHROPIC_STREAM_ERROR".to_string(),
                message: msg,
                recoverable: true,
            });
        }
        _ => {}
    }
    Ok(())
}

async fn consume_sse_response<F>(
    resp: reqwest::Response,
    cancel_flag: &AtomicBool,
    closed: &AtomicBool,
    cancel_notify: &Notify,
    mut on_sse_event: F,
) -> Result<(), StepError>
where
    F: FnMut(Option<&str>, &str) -> Result<bool, StepError>,
{
    let stream = resp.bytes_stream();
    tokio::pin!(stream);
    let mut raw_buf: Vec<u8> = Vec::new();
    let mut current_event: Option<String> = None;
    let mut data_buf = String::new();

    let dispatch_buffered =
        |ev: &mut Option<String>, data: &mut String, cb: &mut F| -> Result<bool, StepError> {
            if data.is_empty() {
                *ev = None;
                return Ok(false);
            }
            let payload = std::mem::take(data);
            let hint = ev.take();
            cb(hint.as_deref(), &payload)
        };

    loop {
        let next_chunk = tokio::select! {
            biased;
            _ = wait_for_cancel(cancel_flag, closed, cancel_notify) => {
                return Err(StepError::Cancelled);
            }
            item = tokio::time::timeout(STREAM_CHUNK_IDLE_TIMEOUT, stream.next()) => {
                match item {
                    Ok(chunk_opt) => chunk_opt,
                    Err(_) => {
                        return Err(StepError::Api {
                            code: "STREAM_TIMEOUT".to_string(),
                            message: "模型响应流超时（120 秒无新数据）".to_string(),
                            recoverable: true,
                        });
                    }
                }
            }
        };

        match next_chunk {
            Some(Ok(bytes)) => {
                raw_buf.extend_from_slice(&bytes);
                while let Some(nl_pos) = memchr::memchr(b'\n', &raw_buf) {
                    let mut line_bytes = raw_buf.drain(..=nl_pos).collect::<Vec<u8>>();
                    if line_bytes.last() == Some(&b'\n') {
                        line_bytes.pop();
                    }
                    if line_bytes.last() == Some(&b'\r') {
                        line_bytes.pop();
                    }
                    let line = String::from_utf8_lossy(&line_bytes);
                    if line.is_empty() {
                        if dispatch_buffered(&mut current_event, &mut data_buf, &mut on_sse_event)? {
                            return Ok(());
                        }
                    } else if let Some(rest) = line.strip_prefix(':') {
                        let _ = rest;
                    } else if let Some(ev_val) = line.strip_prefix("event:") {
                        current_event = Some(ev_val.trim().to_string());
                    } else if let Some(d_val) = line.strip_prefix("data:") {
                        let piece = d_val.strip_prefix(' ').unwrap_or(d_val);
                        if !data_buf.is_empty() {
                            data_buf.push('\n');
                        }
                        data_buf.push_str(piece);
                    }
                }
            }
            Some(Err(err)) => {
                return Err(StepError::Api {
                    code: "STREAM_READ_ERROR".to_string(),
                    message: format!("读取模型响应流失败: {err}"),
                    recoverable: true,
                });
            }
            None => {
                if !raw_buf.is_empty() {
                    let line = String::from_utf8_lossy(&raw_buf);
                    if let Some(d_val) = line.strip_prefix("data:") {
                        let piece = d_val.strip_prefix(' ').unwrap_or(d_val);
                        if !data_buf.is_empty() {
                            data_buf.push('\n');
                        }
                        data_buf.push_str(piece);
                    }
                    raw_buf.clear();
                }
                let _ = dispatch_buffered(&mut current_event, &mut data_buf, &mut on_sse_event)?;
                return Ok(());
            }
        }
    }
}

fn check_model_stop(reason: Option<&str>, text: &str, has_calls: bool) -> Result<(), StepError> {
    // Report length/max_tokens/incomplete truncation for both tool-call and text-only responses.
    match reason {
        Some("length" | "max_tokens" | "incomplete") => {
            let message = if has_calls {
                "模型输出达到长度限制，响应不完整。已跳过工具调用，请缩小请求范围后重试。"
            } else {
                "模型输出达到长度限制，回答已被截断。可让助手继续输出或缩小请求范围后重试。"
            };
            Err(StepError::Api {
                code: "RESPONSE_TRUNCATED".into(),
                message: message.into(),
                recoverable: true,
            })
        }
        Some("content_filter" | "refusal") if !has_calls && text.trim().is_empty() => {
            Err(StepError::Api {
                code: "CONTENT_FILTERED".into(),
                message: "模型拒绝了请求或响应被内容过滤，请调整请求后重试。".into(),
                recoverable: true,
            })
        }
        _ => Ok(()),
    }
}

async fn send_openai_request(
    cfg: &ResolvedBuiltinConfig,
    url: &str,
    body: &serde_json::Value,
    cancel_flag: &AtomicBool,
    closed: &AtomicBool,
    cancel_notify: &Notify,
) -> Result<reqwest::Response, StepError> {
    let client = client_for_url(url);
    let mut req = client.post(url).json(body);
    if !cfg.api_key.is_empty() {
        req = req.bearer_auth(&cfg.api_key);
    }
    if cfg.vendor == BuiltinVendor::Openrouter {
        req = req
            .header("HTTP-Referer", "https://beread.app")
            .header("X-Title", "BeRead");
    }

    let resp = tokio::select! {
        biased;
        _ = wait_for_cancel(cancel_flag, closed, cancel_notify) => {
            return Err(StepError::Cancelled);
        }
        res = req.send() => {
            res.map_err(|e| StepError::Api {
                code: "NETWORK_ERROR".to_string(),
                message: format!("请求 {} 失败: {e}", cfg.vendor.display_label()),
                recoverable: true,
            })?
        }
    };

    let status = resp.status();
    if !status.is_success() {
        let err_body = resp.text().await.unwrap_or_default();
        let code = if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            "AUTH_FAILED"
        } else {
            "BUILTIN_API_ERROR"
        };
        return Err(StepError::Api {
            code: code.to_string(),
            message: format!(
                "{} 返回错误: {}",
                cfg.vendor.display_label(),
                extract_http_error_summary(status, &err_body)
            ),
            recoverable: true,
        });
    }

    Ok(resp)
}

#[allow(clippy::too_many_arguments)]
async fn run_openai_responses_model_step(
    cfg: &ResolvedBuiltinConfig,
    model_id: &str,
    system_prompt: &str,
    history: &[ConvMessage],
    turn_id: &str,
    on_event: &Channel<UnifiedAgentEvent>,
    cancel_flag: &AtomicBool,
    closed: &AtomicBool,
    cancel_notify: &Notify,
) -> Result<ModelStepResult, StepError> {
    use serde_json::json;

    let mut input = Vec::new();
    for message in history {
        match message {
            ConvMessage::User(text) => input.push(json!({"role": "user", "content": text})),
            ConvMessage::Assistant {
                text,
                tool_calls,
                responses_output_items,
                ..
            } => {
                if !responses_output_items.is_empty() {
                    let mut replayed_call_ids: std::collections::HashSet<String> =
                        std::collections::HashSet::new();
                    for item in responses_output_items {
                        if item["type"] == "function_call" {
                            if let Some(cid) = item["call_id"].as_str().or_else(|| item["id"].as_str()) {
                                replayed_call_ids.insert(cid.to_string());
                            }
                        }
                        input.push(item.clone());
                    }
                    for call in tool_calls {
                        if !replayed_call_ids.contains(&call.id) {
                            input.push(json!({
                                "type": "function_call", "call_id": call.id,
                                "name": call.name, "arguments": call.arguments_json
                            }));
                        }
                    }
                } else {
                    if !text.is_empty() {
                        input.push(json!({"role": "assistant", "content": text}));
                    }
                    for call in tool_calls {
                        input.push(json!({
                            "type": "function_call", "call_id": call.id,
                            "name": call.name, "arguments": call.arguments_json
                        }));
                    }
                }
            }
            ConvMessage::ToolResult { call_id, content, .. } => input.push(json!({
                "type": "function_call_output", "call_id": call_id, "output": content
            })),
        }
    }
    let tools: Vec<_> = builtin_tool_specs().into_iter().map(|spec| json!({
        "type": "function", "name": spec.name,
        "description": spec.description, "parameters": spec.parameters
    })).collect();
    let body = json!({
        "model": model_id, "stream": true, "instructions": system_prompt,
        "input": input, "tools": tools
    });
    let url = cfg.base_url.trim().trim_end_matches('/');
    let resp = send_openai_request(cfg, url, &body, cancel_flag, closed, cancel_notify).await?;
    let mut acc = OpenAiSseAccumulator::default();
    let mut coalescer = DeltaCoalescer::default();
    let result = consume_sse_response(resp, cancel_flag, closed, cancel_notify, |hint, data| {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(data) else {
            return Ok(false);
        };
        let kind = event["type"].as_str().or(hint).unwrap_or_default();
        let index = event["output_index"].as_u64().unwrap_or_default() as usize;
        let response = &event["response"];
        match kind {
            "response.output_text.delta" | "response.reasoning_summary_text.delta"
            | "response.reasoning_text.delta" => {
                if let Some(text) = event["delta"].as_str() {
                    let delta = if kind == "response.output_text.delta" {
                        acc.assistant_text.push_str(text);
                        UnifiedAgentEvent::TextDelta { turn_id: turn_id.into(), text: text.into() }
                    } else {
                        acc.reasoning_content.get_or_insert_with(String::new).push_str(text);
                        UnifiedAgentEvent::ThinkingDelta { turn_id: turn_id.into(), text: text.into() }
                    };
                    coalescer.send(delta, on_event);
                }
            }
            "response.output_item.added" | "response.output_item.done" => {
                let item = &event["item"];
                if kind == "response.output_item.done" && item.is_object() {
                    acc.responses_output_items.insert(index, item.clone());
                }
                if item["type"] == "function_call" {
                    let call = acc.tool_calls.entry(index).or_default();
                    if let Some(id) = item["call_id"].as_str().or_else(|| item["id"].as_str()) {
                        call.id = id.into();
                    }
                    if let Some(name) = item["name"].as_str() {
                        call.name = name.into();
                    }
                    if let Some(args) = item["arguments"].as_str().filter(|s| !s.is_empty()) {
                        call.arguments = args.into();
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                if let Some(chunk) = event["delta"].as_str() {
                    acc.tool_calls.entry(index).or_default().arguments.push_str(chunk);
                }
            }
            "response.function_call_arguments.done" => {
                if let Some(args) = event["arguments"].as_str() {
                    acc.tool_calls.entry(index).or_default().arguments = args.into();
                }
            }
            "response.completed" | "response.incomplete" => {
                acc.done = true;
                if kind == "response.incomplete" || response["status"] == "incomplete" {
                    acc.finish_reason = Some("incomplete".into());
                }
                if let Some(output_items) = response["output"].as_array() {
                    for (idx, item) in output_items.iter().enumerate() {
                        if item.is_object() {
                            acc.responses_output_items
                                .entry(idx)
                                .or_insert_with(|| item.clone());
                        }
                    }
                }
                acc.usage.input_tokens = response["usage"]["input_tokens"].as_u64();
                acc.usage.output_tokens = response["usage"]["output_tokens"].as_u64();
            }
            "response.failed" | "error" => {
                return Err(StepError::Api {
                    code: "BUILTIN_API_ERROR".into(),
                    message: response["error"]["message"].as_str()
                        .or_else(|| event["error"]["message"].as_str())
                        .or_else(|| event["message"].as_str())
                        .unwrap_or("模型响应失败").into(),
                    recoverable: true,
                });
            }
            _ => {}
        }
        Ok(acc.done)
    }).await;
    coalescer.flush(on_event);
    result?;
    finish_openai_step(cfg, acc)
}

#[allow(clippy::too_many_arguments)]
async fn run_openai_model_step(
    cfg: &ResolvedBuiltinConfig,
    model_id: &str,
    system_prompt: &str,
    history: &[ConvMessage],
    turn_id: &str,
    on_event: &Channel<UnifiedAgentEvent>,
    cancel_flag: &AtomicBool,
    closed: &AtomicBool,
    cancel_notify: &Notify,
) -> Result<ModelStepResult, StepError> {
    let base = cfg.base_url.trim().trim_end_matches('/');
    if base.ends_with("/responses") {
        return run_openai_responses_model_step(
            cfg, model_id, system_prompt, history, turn_id, on_event,
            cancel_flag, closed, cancel_notify,
        ).await;
    }
    let url = if base.ends_with("/chat/completions") {
        base.to_owned()
    } else {
        format!("{base}/chat/completions")
    };
    let body = serde_json::json!({
        "model": model_id,
        "stream": true,
        "messages": build_openai_messages_json(system_prompt, history),
        "tools": openai_tools_json(),
        "tool_choice": "auto"
    });

    let resp = send_openai_request(cfg, &url, &body, cancel_flag, closed, cancel_notify).await?;
    let mut acc = OpenAiSseAccumulator::default();
    let mut coalescer = DeltaCoalescer::default();
    if resp.headers().get("content-type").and_then(|h| h.to_str().ok())
        .is_some_and(|s| s.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
    {
        let body = tokio::select! {
            _ = wait_for_cancel(cancel_flag, closed, cancel_notify) => return Err(StepError::Cancelled),
            result = resp.text() => result.map_err(|e| StepError::Api {
                code: "NETWORK_ERROR".into(),
                message: format!("读取模型响应失败: {e}"),
                recoverable: true,
            })?,
        };
        process_openai_sse_data(&body, turn_id, &mut acc, &mut coalescer, on_event)?;
        acc.done = serde_json::from_str::<serde_json::Value>(&body)
            .is_ok_and(|v| v["choices"][0]["message"].is_object());
        coalescer.flush(on_event);
    } else {
        let result = consume_sse_response(resp, cancel_flag, closed, cancel_notify, |_, data| {
            process_openai_sse_data(data, turn_id, &mut acc, &mut coalescer, on_event)?;
            Ok(acc.done)
        }).await;
        coalescer.flush(on_event);
        result?;
    }
    finish_openai_step(cfg, acc)
}

fn finish_openai_step(
    cfg: &ResolvedBuiltinConfig,
    acc: OpenAiSseAccumulator,
) -> Result<ModelStepResult, StepError> {
    check_model_stop(acc.finish_reason.as_deref(), &acc.assistant_text, !acc.tool_calls.is_empty())?;
    if !acc.done && acc.finish_reason.is_none() {
        return Err(StepError::Api {
            code: "STREAM_INTERRUPTED".to_string(),
            message: format!("{} 响应流在收到结束信号前意外中断", cfg.vendor.display_label()),
            recoverable: true,
        });
    }

    let tool_calls = acc
        .tool_calls
        .into_iter()
        .filter(|(_, tc)| !tc.name.trim().is_empty())
        .map(|(idx, tc)| ToolCallRequest {
            id: if tc.id.is_empty() {
                format!("builtin-call-{idx}")
            } else {
                tc.id
            },
            name: tc.name,
            arguments_json: if tc.arguments.trim().is_empty() {
                "{}".to_string()
            } else {
                tc.arguments
            },
        })
        .collect();

    Ok(ModelStepResult {
        reasoning_content: acc.reasoning_content,
        reasoning_details: acc.reasoning_details,
        anthropic_thinking_blocks: Vec::new(),
        responses_output_items: acc.responses_output_items.into_values().collect(),
        assistant_text: acc.assistant_text,
        tool_calls,
        usage: acc.usage,
    })
}

#[allow(clippy::too_many_arguments)]
async fn run_anthropic_model_step(
    cfg: &ResolvedBuiltinConfig,
    model_id: &str,
    system_prompt: &str,
    history: &[ConvMessage],
    turn_id: &str,
    on_event: &Channel<UnifiedAgentEvent>,
    cancel_flag: &AtomicBool,
    closed: &AtomicBool,
    cancel_notify: &Notify,
) -> Result<ModelStepResult, StepError> {
    let base = cfg.base_url.trim().trim_end_matches('/');
    let parsed = Url::parse(base).ok();
    let relay = parsed.as_ref().and_then(Url::host_str)
        .is_some_and(|host| !host.trim_end_matches('.').eq_ignore_ascii_case("api.anthropic.com"));
    let url = if base.ends_with("/messages") {
        base.to_owned()
    } else if parsed.as_ref().is_some_and(|u| u.path().trim_matches('/').is_empty()) {
        format!("{base}/v1/messages")
    } else {
        format!("{base}/messages")
    };
    let client = client_for_url(&url);
    let body = serde_json::json!({
        "model": model_id,
        "max_tokens": ANTHROPIC_MAX_TOKENS,
        "stream": true,
        "system": system_prompt,
        "messages": build_anthropic_messages_json(history),
        "tools": anthropic_tools_json()
    });

    let mut bearer = false;
    let resp = loop {
        let req = client.post(&url)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .json(&body);
        let req = if bearer {
            req.bearer_auth(&cfg.api_key)
        } else {
            req.header("x-api-key", &cfg.api_key)
        };
        let response = tokio::select! {
            biased;
            _ = wait_for_cancel(cancel_flag, closed, cancel_notify) => return Err(StepError::Cancelled),
            res = req.send() => res.map_err(|e| StepError::Api {
                code: "NETWORK_ERROR".to_string(),
                message: format!("请求 Anthropic 失败: {e}"),
                recoverable: true,
            })?,
        };
        if relay && !bearer && response.status() == StatusCode::UNAUTHORIZED {
            bearer = true;
            continue;
        }
        break response;
    };

    let status = resp.status();
    if !status.is_success() {
        let err_body = resp.text().await.unwrap_or_default();
        let code = if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            "AUTH_FAILED"
        } else {
            "ANTHROPIC_API_ERROR"
        };
        return Err(StepError::Api {
            code: code.to_string(),
            message: format!(
                "Anthropic 返回错误: {}",
                extract_http_error_summary(status, &err_body)
            ),
            recoverable: true,
        });
    }

    let mut acc = AnthropicSseAccumulator::default();
    let mut coalescer = DeltaCoalescer::default();
    let stream_res =
        consume_sse_response(resp, cancel_flag, closed, cancel_notify, |ev_hint, data| {
            process_anthropic_sse_data(ev_hint, data, turn_id, &mut acc, &mut coalescer, on_event)?;
            Ok(acc.done)
        })
        .await;
    coalescer.flush(on_event);
    stream_res?;
    check_model_stop(
        acc.stop_reason.as_deref(),
        &acc.assistant_text,
        acc.blocks.values().any(|b| b.kind == "tool_use"),
    )?;
    if !acc.done {
        return Err(StepError::Api {
            code: "STREAM_INTERRUPTED".to_string(),
            message: "Anthropic 响应流在收到 message_stop 前意外中断".to_string(),
            recoverable: true,
        });
    }

    let anthropic_thinking_blocks = acc.blocks.values().filter_map(|block| {
        match block.kind.as_str() {
            "thinking" => {
                let mut value = serde_json::json!({"type": "thinking", "thinking": block.thinking});
                if !block.signature.is_empty() {
                    value["signature"] = serde_json::json!(block.signature);
                }
                Some(value)
            }
            "redacted_thinking" => block.redacted.clone(),
            _ => None,
        }
    }).collect();
    let tool_calls = acc
        .blocks
        .into_iter()
        .filter(|(_, b)| b.kind == "tool_use" && !b.name.trim().is_empty())
        .map(|(idx, b)| ToolCallRequest {
            id: if b.id.is_empty() {
                format!("anthropic-call-{idx}")
            } else {
                b.id
            },
            name: b.name,
            arguments_json: b.input_json.or(b.initial_input)
                .filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "{}".into()),
        })
        .collect();

    Ok(ModelStepResult {
        assistant_text: acc.assistant_text,
        reasoning_content: None,
        reasoning_details: Vec::new(),
        anthropic_thinking_blocks,
        responses_output_items: Vec::new(),
        tool_calls,
        usage: acc.usage,
    })
}

fn add_usage(total: &mut TurnUsage, step: &TurnUsage) {
    if let Some(i) = step.input_tokens {
        total.input_tokens = Some(total.input_tokens.unwrap_or(0).saturating_add(i));
    }
    if let Some(o) = step.output_tokens {
        total.output_tokens = Some(total.output_tokens.unwrap_or(0).saturating_add(o));
    }
    if let Some(c) = step.cost_usd {
        total.cost_usd = Some(total.cost_usd.unwrap_or(0.0) + c);
    }
}

// ---------------------------------------------------------------------------
// BuiltinAdapter & BuiltinSessionHandle
// ---------------------------------------------------------------------------

pub struct BuiltinAdapter {
    store: AiProvidersStore,
}

impl BuiltinAdapter {
    pub fn new(store: AiProvidersStore) -> Self {
        Self { store }
    }
}

struct BuiltinSessionHandle {
    store: AiProvidersStore,
    vault_root: PathBuf,
    model_override: Option<String>,
    history: Arc<Mutex<Vec<ConvMessage>>>,
    active_cancel_flag: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cancel_notify: Arc<Notify>,
    turn_busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

#[async_trait]
impl AgentAdapter for BuiltinAdapter {
    fn id(&self) -> &'static str {
        "builtin"
    }

    fn display_name(&self) -> &'static str {
        "BeRead 内置助手"
    }

    fn binary_name(&self) -> &'static str {
        "builtin"
    }

    fn requires_executable(&self) -> bool {
        false
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::BuiltinHttp,
            supports_resume: true,
            supports_permission_gate: false,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: false,
            supports_system_prompt: true,
        }
    }

    async fn probe_models(&self, _executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        let store = self.store.clone();
        let cfg = tokio::task::spawn_blocking(move || store.resolve_active_runtime_config())
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;

        if cfg.vendor != BuiltinVendor::Ollama {
            if cfg.api_key.trim().is_empty() {
                return Err(());
            }
            if validate_provider_base_url(&cfg.base_url).is_err() {
                return Err(());
            }
        } else if validate_provider_base_url(&cfg.base_url).is_err() {
            return Err(());
        }

        let cache_key = model_probe_cache_key(&cfg);
        if let Some(cached) = self.store.get_cached_models(&cache_key) {
            return Ok(cached);
        }

        match fetch_vendor_models(&cfg, MODEL_PROBE_TIMEOUT).await {
            Ok(models) => {
                let effective = if models.is_empty() && cfg.vendor != BuiltinVendor::Ollama {
                    fallback_models_for_config(&cfg)
                } else {
                    models
                };
                self.store.put_cached_models(cache_key, effective.clone());
                Ok(effective)
            }
            Err(_) => {
                if cfg.vendor == BuiltinVendor::Ollama {
                    Err(())
                } else {
                    Ok(fallback_models_for_config(&cfg))
                }
            }
        }
    }

    async fn start_session(
        &self,
        _session_id: String,
        vault_root: PathBuf,
        _executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        let model_override =
            validate_optional_model_arg(&TransportProtocol::BuiltinHttp, config.model)?;
        let store_for_check = self.store.clone();
        let cfg = tokio::task::spawn_blocking(move || store_for_check.resolve_active_runtime_config())
            .await
            .map_err(|e| CommandError::new("TASK_ERROR", format!("读取内置 AI 配置失败: {e}")))??;

        if cfg.vendor != BuiltinVendor::Ollama && cfg.api_key.trim().is_empty() {
            return Err(CommandError::new(
                "BUILTIN_NOT_CONFIGURED",
                format!(
                    "内置助手尚未配置 {} 凭据，请在设置中登录或填写 API Key",
                    cfg.vendor.display_label()
                ),
            ));
        }
        let _ = validate_provider_base_url(&cfg.base_url)?;

        Ok(Arc::new(BuiltinSessionHandle {
            store: self.store.clone(),
            vault_root,
            model_override,
            history: Arc::new(Mutex::new(Vec::new())),
            active_cancel_flag: Arc::new(Mutex::new(None)),
            cancel_notify: Arc::new(Notify::new()),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        }))
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_builtin_turn_inner(
    store: &AiProvidersStore,
    vault_root: &Path,
    model_override: Option<&str>,
    history_arc: &Mutex<Vec<ConvMessage>>,
    req: TurnRequest,
    on_event: &Channel<UnifiedAgentEvent>,
    turn_cancelled: &AtomicBool,
    closed: &AtomicBool,
    cancel_notify: &Notify,
    attributed_writes: &mut Vec<String>,
) -> TurnOutcome {
    let is_cancelled = || turn_cancelled.load(Ordering::SeqCst) || closed.load(Ordering::SeqCst);

    let store_io = store.clone();
    let cfg = match tokio::task::spawn_blocking(move || store_io.resolve_active_runtime_config())
        .await
    {
        Ok(Ok(c)) => c,
        Ok(Err(err)) => {
            return TurnOutcome::Error {
                code: err.code,
                message: err.message,
                recoverable: true,
            };
        }
        Err(e) => {
            return TurnOutcome::Error {
                code: "TASK_ERROR".to_string(),
                message: format!("读取内置 AI 配置失败: {e}"),
                recoverable: true,
            };
        }
    };

    if cfg.vendor != BuiltinVendor::Ollama && cfg.api_key.trim().is_empty() {
        return TurnOutcome::Error {
            code: "MISSING_API_KEY".to_string(),
            message: format!(
                "内置助手尚未配置 {} API Key，请前往设置完成配置",
                cfg.vendor.display_label()
            ),
            recoverable: true,
        };
    }
    if let Err(err) = validate_provider_base_url(&cfg.base_url) {
        return TurnOutcome::Error {
            code: err.code,
            message: err.message,
            recoverable: true,
        };
    }

    let mut effective_model = model_override
        .map(ToOwned::to_owned)
        .or_else(|| normalize_optional_string(Some(cfg.default_model.clone())))
        .unwrap_or_default();

    if effective_model.is_empty() && cfg.vendor == BuiltinVendor::Ollama {
        match fetch_vendor_models(&cfg, MODEL_PROBE_TIMEOUT).await {
            Ok(models) => {
                if let Some(first) = models.first() {
                    effective_model = first.id.clone();
                } else {
                    return TurnOutcome::Error {
                        code: "OLLAMA_NO_MODELS".to_string(),
                        message: "本机 Ollama 尚未拉取任何模型，请先运行 `ollama pull <model>`"
                            .to_string(),
                        recoverable: true,
                    };
                }
            }
            Err(err) => {
                return TurnOutcome::Error {
                    code: err.code,
                    message: err.message,
                    recoverable: true,
                };
            }
        }
    }

    if effective_model.is_empty() {
        return TurnOutcome::Error {
            code: "MISSING_MODEL".to_string(),
            message: "请先在设置中填写或选择默认模型".to_string(),
            recoverable: true,
        };
    }

    let system_prompt = build_builtin_system_prompt(vault_root, req.surface.as_deref());

    let mut working_history = history_arc.lock().await.clone();
    let is_first_turn = working_history.is_empty();
    let user_content = if is_first_turn {
        let eff_handoff = resolve_handoff(req.handoff.as_deref(), req.fallback_handoff.as_deref());
        format_turn_prompt(&req.prompt, &req.context, eff_handoff)
    } else {
        format_context_prompt(&req.prompt, &req.context)
    };
    working_history.push(ConvMessage::User(user_content));

    let vr_for_seed = vault_root.to_path_buf();
    let baselines = tokio::task::spawn_blocking(move || TurnFileBaselines::seed_from_vault(&vr_for_seed))
        .await
        .unwrap_or_default();

    let mut total_usage = TurnUsage::default();
    let mut completed = false;

    for step in 0..=MAX_TOOL_ITERATIONS {
        if is_cancelled() {
            return TurnOutcome::Cancelled;
        }

        let step_res = match cfg.vendor {
            BuiltinVendor::Anthropic => {
                run_anthropic_model_step(
                    &cfg,
                    &effective_model,
                    &system_prompt,
                    &working_history,
                    &req.turn_id,
                    on_event,
                    turn_cancelled,
                    closed,
                    cancel_notify,
                )
                .await
            }
            _ => {
                run_openai_model_step(
                    &cfg,
                    &effective_model,
                    &system_prompt,
                    &working_history,
                    &req.turn_id,
                    on_event,
                    turn_cancelled,
                    closed,
                    cancel_notify,
                )
                .await
            }
        };

        let step_out = match step_res {
            Ok(s) => s,
            Err(StepError::Cancelled) => return TurnOutcome::Cancelled,
            Err(StepError::Api {
                code,
                message,
                recoverable,
            }) => {
                return TurnOutcome::Error {
                    code,
                    message,
                    recoverable,
                };
            }
        };

        add_usage(&mut total_usage, &step_out.usage);
        let normalized_calls: Vec<ToolCallRequest> = step_out
            .tool_calls
            .into_iter()
            .map(|mut tc| {
                if tc.id.is_empty() {
                    tc.id = Uuid::new_v4().to_string();
                }
                tc
            })
            .collect();
        working_history.push(ConvMessage::Assistant {
            text: step_out.assistant_text,
            reasoning_content: step_out.reasoning_content,
            reasoning_details: step_out.reasoning_details,
            anthropic_thinking_blocks: step_out.anthropic_thinking_blocks,
            responses_output_items: step_out.responses_output_items,
            tool_calls: normalized_calls.clone(),
        });

        if normalized_calls.is_empty() {
            completed = true;
            break;
        }

        if step == MAX_TOOL_ITERATIONS {
            // Do not leave an unpaired Assistant(tool_calls) frame in persisted history.
            working_history.pop();
            return TurnOutcome::Error {
                code: "MAX_TOOL_ITERATIONS".to_string(),
                message: format!(
                    "内置助手已达到单轮最多 {MAX_TOOL_ITERATIONS} 次工具调用上限"
                ),
                recoverable: true,
            };
        }

        for (tc_idx, tc) in normalized_calls.iter().enumerate() {
            if is_cancelled() {
                if tc_idx == 0 {
                    working_history.pop();
                } else {
                    for rem in &normalized_calls[tc_idx..] {
                        working_history.push(ConvMessage::ToolResult {
                            call_id: rem.id.clone(),
                            content: "Cancelled before execution.".to_string(),
                            is_error: true,
                        });
                    }
                    *history_arc.lock().await = working_history;
                }
                return TurnOutcome::Cancelled;
            }
            let call_id = tc.id.clone();
            let parsed_args = serde_json::from_str::<serde_json::Value>(&tc.arguments_json);
            let input_preview = truncate_preview(&tc.arguments_json, 200);
            let _ = on_event.send(UnifiedAgentEvent::ToolCallStart {
                turn_id: req.turn_id.clone(),
                call_id: call_id.clone(),
                tool_name: tc.name.clone(),
                input_preview,
            });

            let tool_outcome = match parsed_args {
                Ok(args_val) => {
                    let vr = vault_root.to_path_buf();
                    let tname = tc.name.clone();
                    let step_baselines = baselines.clone();
                    match tokio::task::spawn_blocking(move || {
                        execute_builtin_tool_with_baselines(&vr, &tname, &args_val, &step_baselines)
                    })
                    .await
                    {
                        Ok(res) => res,
                        Err(e) => ToolExecutionOutcome {
                            ok: false,
                            content: format!("Tool execution task failed: {e}"),
                            summary: "Tool task failed".to_string(),
                            file_touch: None,
                        },
                    }
                }
                Err(e) => {
                    let msg = format!("Invalid JSON tool arguments: {e}");
                    ToolExecutionOutcome {
                        ok: false,
                        content: msg.clone(),
                        summary: msg,
                        file_touch: None,
                    }
                }
            };

            if let Some((rel_path, kind)) = tool_outcome.file_touch {
                if kind != "read" {
                    push_unique_path(attributed_writes, &rel_path);
                }
                let _ = on_event.send(UnifiedAgentEvent::FileTouched {
                    turn_id: req.turn_id.clone(),
                    path: rel_path,
                    kind: kind.to_string(),
                });
            }

            let _ = on_event.send(UnifiedAgentEvent::ToolCallEnd {
                turn_id: req.turn_id.clone(),
                call_id: call_id.clone(),
                ok: tool_outcome.ok,
                summary: Some(truncate_preview(&tool_outcome.summary, 240)),
            });

            working_history.push(ConvMessage::ToolResult {
                call_id,
                content: tool_outcome.content,
                is_error: !tool_outcome.ok,
            });
        }

        // Persist completed tool call + result steps immediately so if a subsequent
        // model call fails or is cancelled, the next turn still knows what was written.
        *history_arc.lock().await = working_history.clone();
    }

    if completed {
        *history_arc.lock().await = working_history;
        let usage_opt = (total_usage.input_tokens.is_some()
            || total_usage.output_tokens.is_some()
            || total_usage.cost_usd.is_some())
        .then_some(total_usage);
        TurnOutcome::Complete {
            usage: usage_opt,
            silent_failure_hint: None,
        }
    } else {
        TurnOutcome::Cancelled
    }
}

#[async_trait]
impl AgentSessionHandle for BuiltinSessionHandle {
    fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    async fn send_turn(
        &self,
        req: TurnRequest,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnCompletion>,
    ) -> Result<(), CommandError> {
        let busy_guard = acquire_turn_slot(
            &self.closed,
            &self.turn_busy,
            None,
            "A BeRead built-in assistant turn is still running in this session",
        )?;

        let turn_cancelled = Arc::new(AtomicBool::new(false));
        *self.active_cancel_flag.lock().await = Some(turn_cancelled.clone());

        let store = self.store.clone();
        let vault_root = self.vault_root.clone();
        let model_override = self.model_override.clone();
        let history_arc = self.history.clone();
        let active_cancel_flag = self.active_cancel_flag.clone();
        let cancel_notify = self.cancel_notify.clone();
        let closed = self.closed.clone();

        tokio::spawn(async move {
            let mut busy_guard = busy_guard;
            let mut attributed_writes: Vec<String> = Vec::new();
            let outcome = execute_builtin_turn_inner(
                &store,
                &vault_root,
                model_override.as_deref(),
                &history_arc,
                req,
                &on_event,
                &turn_cancelled,
                &closed,
                &cancel_notify,
                &mut attributed_writes,
            )
            .await;

            {
                let mut guard = active_cancel_flag.lock().await;
                if guard
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &turn_cancelled))
                {
                    *guard = None;
                }
            }
            busy_guard.release();
            let _ = completion_tx.send(TurnCompletion::new(outcome, attributed_writes));
        });

        Ok(())
    }

    async fn cancel_turn(&self) -> Result<(), CommandError> {
        if let Some(flag) = self.active_cancel_flag.lock().await.as_ref() {
            flag.store(true, Ordering::SeqCst);
        }
        self.cancel_notify.notify_waiters();
        Ok(())
    }

    async fn respond_permission(
        &self,
        _request_id: String,
        _approved: bool,
    ) -> Result<(), CommandError> {
        Ok(())
    }

    async fn shutdown(&self) -> Result<(), CommandError> {
        self.closed.store(true, Ordering::SeqCst);
        self.cancel_turn().await
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};

    fn make_test_channel() -> (
        Channel<UnifiedAgentEvent>,
        Arc<StdMutex<Vec<UnifiedAgentEvent>>>,
    ) {
        let events = Arc::new(StdMutex::new(Vec::<UnifiedAgentEvent>::new()));
        let events_clone = events.clone();
        let channel = Channel::new(move |body: tauri::ipc::InvokeResponseBody| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                if let Ok(ev) = serde_json::from_str::<UnifiedAgentEvent>(&json) {
                    events_clone.lock().unwrap().push(ev);
                }
            }
            Ok(())
        });
        (channel, events)
    }

    #[test]
    fn ai_providers_store_persists_0600_isolates_vendors_and_masks_keys() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cfg_path = tmp.path().join("ai_providers.json");
        let store = AiProvidersStore::with_config_path(cfg_path.clone());

        // Initial defaults cover all 7 vendors.
        let initial = store.get_config_view().unwrap();
        assert_eq!(initial.builtin.vendor, BuiltinVendor::Openrouter);
        assert_eq!(initial.builtin.vendors.len(), 7);
        assert!(!initial.builtin.has_api_key);
        assert_eq!(initial.builtin.masked_api_key, None);
        assert_eq!(initial.builtin.auth_method, BuiltinAuthMethod::None);

        // Save OpenRouter key.
        let or_secret = "sk-or-v1-1234567890abcdef9a1f";
        let view1 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openrouter,
                base_url: None,
                default_model: Some("anthropic/claude-sonnet-4.6".to_string()),
                api_key: Some(or_secret.to_string()),
            })
            .unwrap();
        assert_eq!(view1.builtin.vendor, BuiltinVendor::Openrouter);
        assert!(view1.builtin.has_api_key);
        assert_eq!(
            view1.builtin.masked_api_key.as_deref(),
            Some("sk-or-••••9a1f")
        );
        assert_eq!(view1.builtin.auth_method, BuiltinAuthMethod::ApiKey);

        // Verify Unix 0600 file permissions.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std_fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "ai_providers.json must have 0600 permissions");
        }

        // Switch to Anthropic and save a different key -> OpenRouter key must remain intact.
        let ant_secret = "sk-ant-api03-abcdef1234567890wxyz";
        let view2 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Anthropic,
                base_url: None,
                default_model: Some("claude-opus-4-6".to_string()),
                api_key: Some(ant_secret.to_string()),
            })
            .unwrap();
        assert_eq!(view2.builtin.vendor, BuiltinVendor::Anthropic);
        assert_eq!(view2.builtin.default_model, "claude-opus-4-6");
        assert!(view2.builtin.vendors["openrouter"].has_api_key);
        assert_eq!(
            view2.builtin.vendors["openrouter"].masked_api_key.as_deref(),
            Some("sk-or-••••9a1f")
        );
        assert!(view2.builtin.vendors["anthropic"].has_api_key);

        // Serialized view MUST NEVER contain plaintext secrets.
        let serialized = serde_json::to_string(&view2).unwrap();
        assert!(!serialized.contains(or_secret));
        assert!(!serialized.contains(ant_secret));

        // Switching back with api_key: None preserves OpenRouter key.
        let view3 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openrouter,
                base_url: None,
                default_model: None,
                api_key: None,
            })
            .unwrap();
        assert!(view3.builtin.has_api_key);
        assert_eq!(
            view3.builtin.masked_api_key.as_deref(),
            Some("sk-or-••••9a1f")
        );

        // Passing api_key: Some("") clears key and resets auth_method to None.
        let view4 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openrouter,
                base_url: None,
                default_model: None,
                api_key: Some(String::new()),
            })
            .unwrap();
        assert!(!view4.builtin.has_api_key);
        assert_eq!(view4.builtin.masked_api_key, None);
        assert_eq!(view4.builtin.auth_method, BuiltinAuthMethod::None);
        // Anthropic key is still untouched!
        assert!(view4.builtin.vendors["anthropic"].has_api_key);

        // Custom ACP config rejects NUL bytes.
        assert!(store
            .save_custom_acp_config(CustomAcpConfigView {
                command: "bad\0cmd".to_string(),
                args: vec![],
                display_label: "Bad".to_string(),
            })
            .is_err());
        assert!(store
            .save_custom_acp_config(CustomAcpConfigView {
                command: "good-cmd".to_string(),
                args: vec!["ok".to_string(), "bad\0arg".to_string()],
                display_label: "Bad".to_string(),
            })
            .is_err());
        let saved_acp = store
            .save_custom_acp_config(CustomAcpConfigView {
                command: "my-acp".to_string(),
                args: vec!["--stdio".to_string()],
                display_label: "My ACP".to_string(),
            })
            .unwrap();
        assert_eq!(saved_acp.custom_acp.command, "my-acp");
        assert_eq!(saved_acp.custom_acp.args, vec!["--stdio"]);
        assert_eq!(saved_acp.custom_acp.display_label, "My ACP");
    }

    #[test]
    fn save_builtin_config_clears_api_key_when_base_url_origin_changes_without_new_key() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cfg_path = tmp.path().join("ai_providers.json");
        let store = AiProvidersStore::with_config_path(cfg_path);

        let initial_secret = "sk-openai-initial-1234567890abcd";
        let v1 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openai,
                base_url: Some("https://api.openai.com/v1".to_string()),
                default_model: Some("gpt-4.1".to_string()),
                api_key: Some(initial_secret.to_string()),
            })
            .unwrap();
        assert!(v1.builtin.has_api_key);
        assert_eq!(v1.builtin.auth_method, BuiltinAuthMethod::ApiKey);

        // Path-only change on the same scheme+host+port preserves the saved API key.
        let v2 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openai,
                base_url: Some("https://api.openai.com:443/v2".to_string()),
                default_model: None,
                api_key: None,
            })
            .unwrap();
        assert!(v2.builtin.has_api_key);
        assert_eq!(v2.builtin.auth_method, BuiltinAuthMethod::ApiKey);

        // Changing host without passing a new api_key MUST clear the previously saved key.
        let v3 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openai,
                base_url: Some("https://proxy.example.com/v1".to_string()),
                default_model: None,
                api_key: None,
            })
            .unwrap();
        assert!(!v3.builtin.has_api_key);
        assert_eq!(v3.builtin.masked_api_key, None);
        assert_eq!(v3.builtin.auth_method, BuiltinAuthMethod::None);

        // Passing a new api_key alongside an origin change saves the new key.
        let v4 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openai,
                base_url: Some("https://other.example.com/v1".to_string()),
                default_model: None,
                api_key: Some("sk-other-host-abcdef1234567890".to_string()),
            })
            .unwrap();
        assert!(v4.builtin.has_api_key);
        assert_eq!(v4.builtin.auth_method, BuiltinAuthMethod::ApiKey);

        // Changing port on the same host without passing a new api_key also clears the key.
        let v5 = store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Openai,
                base_url: Some("https://other.example.com:8443/v1".to_string()),
                default_model: None,
                api_key: None,
            })
            .unwrap();
        assert!(!v5.builtin.has_api_key);
        assert_eq!(v5.builtin.auth_method, BuiltinAuthMethod::None);
    }

    #[test]
    fn build_builtin_system_prompt_uses_only_vault_dir_name() {
        let prompt = build_builtin_system_prompt(
            Path::new("/Users/private-user/Documents/MyNotes"),
            None,
        );
        assert!(prompt.contains("vault `MyNotes`"));
        assert!(!prompt.contains("/Users/private-user"));
        assert!(!prompt.contains("private-user"));
    }

    #[test]
    fn base_url_validation_enforces_https_or_loopback() {
        assert_eq!(
            validate_provider_base_url("https://openrouter.ai/api/v1/").unwrap(),
            "https://openrouter.ai/api/v1"
        );
        assert_eq!(
            validate_provider_base_url("http://127.0.0.1:11434/v1").unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        assert_eq!(
            validate_provider_base_url("http://localhost:11434/v1/").unwrap(),
            "http://localhost:11434/v1"
        );
        assert_eq!(
            validate_provider_base_url("http://[::1]:11434/v1").unwrap(),
            "http://[::1]:11434/v1"
        );

        assert_eq!(
            validate_provider_base_url("http://api.openai.com/v1")
                .unwrap_err()
                .code,
            "INSECURE_BASE_URL"
        );
        assert_eq!(
            validate_provider_base_url("http://192.168.1.5:8080/v1")
                .unwrap_err()
                .code,
            "INSECURE_BASE_URL"
        );
        assert!(validate_provider_base_url("ftp://example.com/v1").is_err());
        assert!(validate_provider_base_url("https://user:pass@example.com/v1").is_err());
        assert!(validate_provider_base_url("").is_err());
    }

    async fn read_full_http_request(stream: &mut tokio::net::TcpStream) -> (String, String, String) {
        let mut reader = BufReader::new(stream);
        let mut req_line = String::new();
        reader.read_line(&mut req_line).await.unwrap();
        let mut headers = String::new();
        let mut content_len = 0usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            if line == "\r\n" || line == "\n" || line.is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("content-length") {
                    content_len = v.trim().parse().unwrap_or(0);
                }
            }
            headers.push_str(&line);
        }
        let mut body_bytes = vec![0u8; content_len];
        if content_len > 0 {
            reader.read_exact(&mut body_bytes).await.unwrap();
        }
        (
            req_line.trim().to_string(),
            headers,
            String::from_utf8_lossy(&body_bytes).into_owned(),
        )
    }

    #[tokio::test]
    async fn openrouter_pkce_flow_exchanges_code_and_rejects_csrf_state() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let store = AiProvidersStore::with_config_path(tmp.path().join("ai_providers.json"));

        // Mock OpenRouter key exchange endpoint.
        let exchange_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let exchange_port = exchange_listener.local_addr().unwrap().port();
        let exchange_url = format!("http://127.0.0.1:{exchange_port}/api/v1/auth/keys");
        let observed_challenge = Arc::new(StdMutex::new(String::new()));
        let challenge_check = observed_challenge.clone();

        let server_task = tokio::spawn(async move {
            let (mut sock, _) = exchange_listener.accept().await.unwrap();
            let (_req_line, _headers, body) = read_full_http_request(&mut sock).await;
            let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert_eq!(parsed["code"], "or_auth_code_777");
            assert_eq!(parsed["code_challenge_method"], "S256");
            let verifier = parsed["code_verifier"].as_str().unwrap();
            let expected_challenge = challenge_check.lock().unwrap().clone();
            assert_eq!(compute_pkce_s256_challenge(verifier), expected_challenge);

            let resp_body = r#"{"key":"sk-or-v1-pkce998877665544abcd"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let challenge_capture = observed_challenge.clone();
        let success_body_capture = Arc::new(StdMutex::new(String::new()));
        let success_body_writer = success_body_capture.clone();
        let view = run_openrouter_pkce_login_flow(
            &store,
            &exchange_url,
            Duration::from_secs(5),
            Some("en-US"),
            move |auth_url| {
                let parsed = Url::parse(&auth_url).unwrap();
                let params: BTreeMap<String, String> = parsed
                    .query_pairs()
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect();
                assert_eq!(params.get("code_challenge_method").map(String::as_str), Some("S256"));
                let challenge = params.get("code_challenge").cloned().unwrap();
                *challenge_capture.lock().unwrap() = challenge;
                let callback_url = params.get("callback_url").cloned().unwrap();

                tokio::spawn(async move {
                    let client = loopback_http_client();
                    // First simulate browser requesting /favicon.ico (must be ignored cleanly).
                    let cb_parsed = Url::parse(&callback_url).unwrap();
                    let favicon_url = format!(
                        "http://127.0.0.1:{}/favicon.ico",
                        cb_parsed.port().unwrap()
                    );
                    let fav_resp = client.get(&favicon_url).send().await.unwrap();
                    assert_eq!(fav_resp.status(), StatusCode::NOT_FOUND);

                    // Then deliver real callback with code.
                    let full_cb = format!("{callback_url}&code=or_auth_code_777");
                    let cb_resp = client.get(&full_cb).send().await.unwrap();
                    assert_eq!(cb_resp.status(), StatusCode::OK);
                    let cb_body = cb_resp.text().await.unwrap();
                    *success_body_writer.lock().unwrap() = cb_body;
                });
                Ok(())
            },
        )
        .await
        .unwrap();

        server_task.await.unwrap();
        let success_html = success_body_capture.lock().unwrap().clone();
        assert!(success_html.contains("lang=\"en\""));
        assert!(success_html.contains("OpenRouter Connected"));
        assert_eq!(view.builtin.vendor, BuiltinVendor::Openrouter);
        assert_eq!(view.builtin.auth_method, BuiltinAuthMethod::OpenrouterPkce);
        assert!(view.builtin.has_api_key);
        assert_eq!(
            view.builtin.masked_api_key.as_deref(),
            Some("sk-or-••••abcd")
        );

        // Verify CSRF state mismatch is rejected with localized English error HTML.
        let (err_html_tx, err_html_rx) = oneshot::channel::<String>();
        let csrf_err = run_openrouter_pkce_login_flow(
            &store,
            &exchange_url,
            Duration::from_secs(5),
            Some("en-US"),
            move |auth_url| {
                let parsed = Url::parse(&auth_url).unwrap();
                let cb_url = parsed
                    .query_pairs()
                    .find(|(k, _)| k == "callback_url")
                    .map(|(_, v)| v.into_owned())
                    .unwrap();
                let cb_parsed = Url::parse(&cb_url).unwrap();
                let forged = format!(
                    "http://127.0.0.1:{}{OPENROUTER_CALLBACK_PATH}?state=wrong_state&code=forged",
                    cb_parsed.port().unwrap()
                );
                tokio::spawn(async move {
                    let resp = loopback_http_client().get(&forged).send().await.unwrap();
                    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
                    let _ = err_html_tx.send(resp.text().await.unwrap());
                });
                Ok(())
            },
        )
        .await
        .unwrap_err();
        assert_eq!(csrf_err.code, "PKCE_STATE_MISMATCH");
        let err_html = err_html_rx.await.unwrap();
        assert!(err_html.contains("lang=\"en\""));
        assert!(err_html.contains("Authorization Failed"));

        // Chinese locale continues to render Chinese callback HTML.
        let (zh_success, zh_error) = pkce_callback_html(Some("zh-CN"));
        assert!(zh_success.contains("lang=\"zh-CN\""));
        assert!(zh_success.contains("OpenRouter 授权成功"));
        assert!(zh_error.contains("授权校验失败"));
    }

    #[test]
    fn surgical_tools_preserve_bytes_and_block_vault_escapes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        let outside = tmp.path().join("outside");
        std_fs::create_dir_all(&vault).unwrap();
        std_fs::create_dir_all(&outside).unwrap();

        let outside_secret = outside.join("secret.md");
        std_fs::write(&outside_secret, "TOP SECRET").unwrap();

        let note_path = vault.join("report.md");
        // Put the two identical "Metric: 42ms" lines far enough apart (L7 and L20)
        // so that the +/-8 line disambiguation window uniquely selects L20.
        let initial_bytes = concat!(
            "---\r\n",
            "title: Q3 Report\r\n",
            "---\r\n",
            "\r\n",
            "# Summary\r\n",
            "\r\n",
            "Metric: 42ms\r\n",
            "\r\n",
            "Line 9\r\n",
            "Line 10\r\n",
            "Line 11\r\n",
            "Line 12\r\n",
            "Line 13\r\n",
            "Line 14\r\n",
            "Line 15\r\n",
            "Line 16\r\n",
            "Line 17\r\n",
            "\r\n",
            "## Appendix\r\n",
            "Metric: 42ms\r\n",
        )
        .as_bytes();
        std_fs::write(&note_path, initial_bytes).unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_secret, vault.join("escape.md")).unwrap();
            let escape_read = execute_builtin_tool(
                &vault,
                "read_doc",
                &serde_json::json!({ "path": "escape.md" }),
            );
            assert!(!escape_read.ok);
        }

        // Path traversal blocked.
        let traversal = execute_builtin_tool(
            &vault,
            "read_doc",
            &serde_json::json!({ "path": "../outside/secret.md" }),
        );
        assert!(!traversal.ok);

        // read_doc returns numbered lines & FileTouched read.
        let read_res = execute_builtin_tool(
            &vault,
            "read_doc",
            &serde_json::json!({ "path": "report.md", "start_line": 1, "end_line": 20 }),
        );
        assert!(read_res.ok);
        assert!(read_res.content.contains("L7: Metric: 42ms"));
        assert_eq!(read_res.file_touch, Some(("report.md".to_string(), "read")));

        // search_vault finds matches.
        let search_res = execute_builtin_tool(
            &vault,
            "search_vault",
            &serde_json::json!({ "query": "42ms", "limit": 1 }),
        );
        assert!(search_res.ok);
        assert!(search_res.content.contains("report.md:L7:"));
        assert!(!search_res.content.contains("report.md:L20:"));

        // surgical_edit rejects ambiguous old_text without hint without mutating file.
        let ambig = execute_builtin_tool(
            &vault,
            "surgical_edit",
            &serde_json::json!({
                "path": "report.md",
                "old_text": "Metric: 42ms",
                "new_text": "Metric: 18ms"
            }),
        );
        assert!(!ambig.ok);
        assert_eq!(std_fs::read(&note_path).unwrap(), initial_bytes);

        // surgical_edit disambiguates via start_line_hint & preserves CRLF + frontmatter byte-for-byte.
        let edit_ok = execute_builtin_tool(
            &vault,
            "surgical_edit",
            &serde_json::json!({
                "path": "report.md",
                "old_text": "Metric: 42ms",
                "new_text": "Metric: 18ms",
                "start_line_hint": 20,
                "end_line_hint": 20
            }),
        );
        assert!(edit_ok.ok);
        assert_eq!(edit_ok.file_touch, Some(("report.md".to_string(), "write")));
        let after_edit = std_fs::read(&note_path).unwrap();
        let expected_after_edit = concat!(
            "---\r\n",
            "title: Q3 Report\r\n",
            "---\r\n",
            "\r\n",
            "# Summary\r\n",
            "\r\n",
            "Metric: 42ms\r\n",
            "\r\n",
            "Line 9\r\n",
            "Line 10\r\n",
            "Line 11\r\n",
            "Line 12\r\n",
            "Line 13\r\n",
            "Line 14\r\n",
            "Line 15\r\n",
            "Line 16\r\n",
            "Line 17\r\n",
            "\r\n",
            "## Appendix\r\n",
            "Metric: 18ms\r\n",
        )
        .as_bytes();
        assert_eq!(after_edit, expected_after_edit);

        // upsert_html_block blocks <script>, javascript:, and external <link>.
        for unsafe_html in [
            "<div><script>alert(1)</script></div>",
            "<a href=\"javascript:alert(1)\">x</a>",
            "<link rel=\"stylesheet\" href=\"https://evil.example/a.css\"><div>hi</div>",
        ] {
            let rej = execute_builtin_tool(
                &vault,
                "upsert_html_block",
                &serde_json::json!({
                    "path": "report.md",
                    "html_block": unsafe_html,
                    "insert_after_line": 7
                }),
            );
            assert!(!rej.ok, "expected unsafe HTML to be rejected: {unsafe_html}");
        }

        // upsert_html_block inserts valid Shadow DOM HTML block preserving CRLF & frontmatter.
        let card_v1 = "<div class=\"kpi\"><style>.kpi{color:var(--beread-fg)}</style><span>18ms</span></div>";
        let ins_ok = execute_builtin_tool(
            &vault,
            "upsert_html_block",
            &serde_json::json!({
                "path": "report.md",
                "html_block": card_v1,
                "insert_after_line": 7
            }),
        );
        assert!(ins_ok.ok);
        assert_eq!(ins_ok.file_touch, Some(("report.md".to_string(), "write")));
        let after_ins = std_fs::read_to_string(&note_path).unwrap();
        assert!(after_ins.starts_with("---\r\ntitle: Q3 Report\r\n---\r\n"));
        assert!(after_ins.contains(card_v1));
        assert!(after_ins.contains("Metric: 18ms\r\n"));

        // upsert_html_block replaces existing HTML block via anchor_old_text.
        let card_v2 = "<div class=\"kpi\"><style>.kpi{color:var(--beread-accent)}</style><span>12ms</span></div>";
        let rep_ok = execute_builtin_tool(
            &vault,
            "upsert_html_block",
            &serde_json::json!({
                "path": "report.md",
                "html_block": card_v2,
                "anchor_old_text": card_v1
            }),
        );
        assert!(rep_ok.ok);
        let after_rep = std_fs::read_to_string(&note_path).unwrap();
        assert!(!after_rep.contains("18ms</span>"));
        assert!(after_rep.contains("12ms</span>"));
        assert!(after_rep.starts_with("---\r\ntitle: Q3 Report\r\n---\r\n"));
    }

    async fn mock_model_step(
        vendor: BuiltinVendor,
        suffix: &str,
        content_type: &'static str,
        response: &'static str,
        retry: bool,
    ) -> Result<ModelStepResult, StepError> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let cfg = ResolvedBuiltinConfig {
            vendor,
            base_url: format!("http://{}{suffix}", listener.local_addr().unwrap()),
            default_model: "model".into(),
            api_key: "test-key".into(),
            auth_method: BuiltinAuthMethod::ApiKey,
        };
        let server = tokio::spawn(async move {
            if retry {
                let (mut first, _) = listener.accept().await.unwrap();
                let (_, headers, _) = read_full_http_request(&mut first).await;
                let headers = headers.to_ascii_lowercase();
                assert!(headers.contains("x-api-key: test-key"));
                assert!(!headers.contains("authorization:"));
                first.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await.unwrap();
            }
            let (mut socket, _) = listener.accept().await.unwrap();
            let (line, headers, _) = read_full_http_request(&mut socket).await;
            if vendor == BuiltinVendor::Anthropic {
                assert!(line.starts_with("POST /v1/messages "));
            } else {
                assert!(line.starts_with("POST /v1/chat/completions "));
            }
            if retry {
                let headers = headers.to_ascii_lowercase();
                assert!(headers.contains("authorization: bearer test-key"));
                assert!(!headers.contains("x-api-key:"));
            }
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                response.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
        });
        let (channel, _events) = make_test_channel();
        let flag = AtomicBool::new(false);
        let notify = Notify::new();
        let result = if vendor == BuiltinVendor::Anthropic {
            run_anthropic_model_step(&cfg, "model", "system", &[], "turn", &channel, &flag, &flag, &notify).await
        } else {
            run_openai_model_step(&cfg, "model", "system", &[], "turn", &channel, &flag, &flag, &notify).await
        };
        server.await.unwrap();
        result
    }

    #[tokio::test]
    async fn anthropic_relay_retries_with_only_bearer_and_keeps_initial_input() {
        let result = mock_model_step(BuiltinVendor::Anthropic, "/", "text/event-stream", concat!(
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read_doc\",\"input\":{\"path\":\"guide.md\"}}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        ), true).await;
        let Ok(step) = result else { panic!("relay request failed") };
        assert_eq!(step.tool_calls[0].arguments_json, r#"{"path":"guide.md"}"#);
    }

    #[tokio::test]
    async fn chat_json_accepts_parts_and_indexless_tool_objects() {
        let result = mock_model_step(
            BuiltinVendor::CustomOpenai, "/v1/chat/completions/", "application/json; charset=utf-8",
            r#"{"choices":[{"finish_reason":"tool_calls","message":{
                "content":[{"type":"text","text":"reading"}],"reasoning":"plan",
                "tool_calls":[{"id":"a","function":{"name":"read_doc","arguments":{"path":"a.md"}}},
                              {"id":"b","function":{"name":"read_doc","arguments":{"path":"b.md"}}}]
            }}]}"#, false,
        ).await;
        let Ok(step) = result else { panic!("JSON request failed") };
        assert_eq!(step.assistant_text, "reading");
        assert_eq!(step.reasoning_content.as_deref(), Some("plan"));
        assert_eq!(step.tool_calls[1].arguments_json, r#"{"path":"b.md"}"#);
    }

    #[tokio::test]
    async fn truncated_calls_are_rejected_before_execution() {
        let chat = mock_model_step(BuiltinVendor::CustomOpenai, "/v1", "text/event-stream", concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"reading\",\"tool_calls\":[{\"id\":\"a\",\"function\":{\"name\":\"read_doc\",\"arguments\":\"{\"}}]},\"finish_reason\":\"length\"}]}\n\n",
            "data: [DONE]\n\n"
        ), false).await;
        let chat_text_only = mock_model_step(BuiltinVendor::CustomOpenai, "/v1", "text/event-stream", concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"Partial answer that got cut off\"},\"finish_reason\":\"length\"}]}\n\n",
            "data: [DONE]\n\n"
        ), false).await;
        let anthropic = mock_model_step(BuiltinVendor::Anthropic, "/v1/messages", "text/event-stream", concat!(
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"name\":\"read_doc\",\"input\":{}}}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        ), false).await;
        let anthropic_text_only = mock_model_step(BuiltinVendor::Anthropic, "/v1/messages", "text/event-stream", concat!(
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"Cut off\"}}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        ), false).await;
        for result in [chat, chat_text_only, anthropic, anthropic_text_only] {
            assert!(matches!(result, Err(StepError::Api { code, .. }) if code == "RESPONSE_TRUNCATED"));
        }
    }

    #[tokio::test]
    async fn openai_sse_tool_loop_streams_thinking_edits_doc_and_completes() {
        exercise_openai_tool_loop(false).await;
    }

    #[tokio::test]
    async fn responses_sse_tool_loop_streams_thinking_edits_doc_and_completes() {
        exercise_openai_tool_loop(true).await;
    }

    async fn exercise_openai_tool_loop(responses: bool) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std_fs::create_dir_all(&vault).unwrap();
        let doc_path = vault.join("notes.md");
        std_fs::write(&doc_path, "---\ntitle: Demo\n---\n\nLatency: 50ms\n").unwrap();

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let suffix = if responses { "/v1/responses/" } else { "/v1" };
        let base_url = format!("http://127.0.0.1:{port}{suffix}");

        let mock_server = tokio::spawn(async move {
            if responses {
                use serde_json::json;
                let args = json!({
                    "path":"notes.md", "old_text":"Latency: 50ms", "new_text":"Latency: 25ms"
                }).to_string();
                for round in 0..2 {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let (line, _, body) = read_full_http_request(&mut socket).await;
                    assert!(line.starts_with("POST /v1/responses "));
                    let request: serde_json::Value = serde_json::from_str(&body).unwrap();
                    assert_eq!(request["stream"], true);
                    assert!(request["instructions"].is_string());
                    assert!(request["tools"][0]["name"].is_string());
                    let reasoning_item = json!({
                        "type": "reasoning",
                        "id": "rs_1",
                        "summary": [{"type": "summary_text", "text": "Checking doc..."}],
                        "encrypted_content": "enc_reasoning_blob"
                    });
                    let call_item = json!({
                        "type": "function_call",
                        "id": "fc_1",
                        "call_id": "call_1",
                        "name": "surgical_edit",
                        "arguments": args
                    });
                    let events = if round == 0 {
                        vec![
                            json!({"type":"response.reasoning_summary_text.delta","delta":"Checking doc..."}),
                            json!({"type":"response.output_item.done","output_index":0,"item":reasoning_item}),
                            json!({"type":"response.output_item.added","output_index":1,
                                "item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"surgical_edit","arguments":""}}),
                            json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":args}),
                            json!({"type":"response.function_call_arguments.done","output_index":1,"arguments":args}),
                            json!({"type":"response.output_item.done","output_index":1,"item":call_item}),
                            json!({"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":30}}}),
                        ]
                    } else {
                        let items = request["input"].as_array().unwrap();
                        assert_eq!(items.len(), 4);
                        assert_eq!(items[1], reasoning_item);
                        assert_eq!(items[2]["type"], "function_call");
                        assert_eq!(items[2]["call_id"], "call_1");
                        assert_eq!(items[2]["arguments"], args);
                        let result = items.last().unwrap();
                        assert_eq!(result["type"], "function_call_output");
                        assert_eq!(result["call_id"], "call_1");
                        assert!(result["output"].is_string());
                        vec![
                            json!({"type":"response.output_text.delta","delta":"Updated latency to 25ms."}),
                            json!({"type":"response.completed","response":{"usage":{"input_tokens":120,"output_tokens":15}}}),
                        ]
                    };
                    let stream: String = events.iter().map(|e| format!("data: {e}\n\n")).collect();
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{stream}",
                        stream.len()
                    );
                    socket.write_all(reply.as_bytes()).await.unwrap();
                }
                return;
            }
            // Request 1: return thinking delta + chunked surgical_edit tool call.
            let (mut s1, _) = listener.accept().await.unwrap();
            let (req_line1, headers1, body1) = read_full_http_request(&mut s1).await;
            assert!(req_line1.starts_with("POST /v1/chat/completions "));
            assert!(headers1.to_ascii_lowercase().contains("authorization: bearer test-openai-key"));
            let json1: serde_json::Value = serde_json::from_str(&body1).unwrap();
            assert_eq!(json1["tools"].as_array().unwrap().len(), 4);

            let sse1 = concat!(
                "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Checking doc...\",\"reasoning_details\":[{\"type\":\"reasoning.encrypted\",\"data\":\"opaque\"}]}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"surgical_edit\",\"arguments\":\"{\\\"path\\\":\\\"notes.md\\\",\"}}]}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"old_text\\\":\\\"Latency: 50ms\\\",\"}}]}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"new_text\\\":\\\"Latency: 25ms\\\"}\"}}]}}]}\n\n",
                "data: {\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":30}}\n\n",
                "data: [DONE]\n\n"
            );
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse1.len(),
                sse1
            );
            s1.write_all(resp1.as_bytes()).await.unwrap();
            s1.flush().await.unwrap();
            drop(s1);

            // Request 2: verify tool result is sent back and stream final text.
            let (mut s2, _) = listener.accept().await.unwrap();
            let (_req_line2, _headers2, body2) = read_full_http_request(&mut s2).await;
            let json2: serde_json::Value = serde_json::from_str(&body2).unwrap();
            let msgs = json2["messages"].as_array().unwrap();
            let assistant = msgs.iter().find(|m| m["role"] == "assistant").unwrap();
            assert_eq!(assistant["reasoning_content"], "Checking doc...");
            assert_eq!(assistant["reasoning_details"], serde_json::json!([
                {"type": "reasoning.encrypted", "data": "opaque"}
            ]));
            assert!(msgs.iter().any(|m| m["role"] == "tool" && m["tool_call_id"] == "call_1"));

            let sse2 = concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"Updated latency \"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"to 25ms.\"}}]}\n\n",
                "data: {\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":15}}\n\n",
                "data: [DONE]\n\n"
            );
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse2.len(),
                sse2
            );
            s2.write_all(resp2.as_bytes()).await.unwrap();
            s2.flush().await.unwrap();
            drop(s2);
        });

        let store = AiProvidersStore::with_config_path(tmp.path().join("ai_providers.json"));
        store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::CustomOpenai,
                base_url: Some(base_url),
                default_model: Some("test-model:v1".to_string()),
                api_key: Some("test-openai-key".to_string()),
            })
            .unwrap();

        let adapter = BuiltinAdapter::new(store);
        let handle = adapter
            .start_session(
                "s-builtin-oai".to_string(),
                vault.clone(),
                PathBuf::new(),
                SessionLaunchConfig {
                    provider_id: "builtin".to_string(),
                    vault_path: None,
                    model: Some("test-model:v1".to_string()),
                    executable_override: None,
                    resume_session_id: None,
                    permission_mode: crate::agent_bridge::AgentPermissionMode::VaultOnly,
                },
            )
            .await
            .unwrap();

        let (channel, events) = make_test_channel();
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                TurnRequest {
                    turn_id: "t-oai-1".to_string(),
                    prompt: "Change latency to 25ms".to_string(),
                    context: Vec::new(),
                    handoff: None,
                    fallback_handoff: None,
                    surface: Some("sidebar".to_string()),
                    snapshot_store: None,
                },
                channel,
                tx,
            )
            .await
            .unwrap();

        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("turn should complete")
            .unwrap();
        mock_server.await.unwrap();

        match completion.outcome {
            TurnOutcome::Complete { usage: Some(u), .. } => {
                assert_eq!(u.input_tokens, Some(220));
                assert_eq!(u.output_tokens, Some(45));
            }
            other => panic!("expected TurnOutcome::Complete with usage, got {other:?}"),
        }
        assert_eq!(completion.attributed_writes, vec!["notes.md".to_string()]);
        assert_eq!(
            std_fs::read_to_string(&doc_path).unwrap(),
            "---\ntitle: Demo\n---\n\nLatency: 25ms\n"
        );

        let evs = events.lock().unwrap();
        assert!(evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::ThinkingDelta { text, .. } if text.contains("Checking doc"))));
        assert!(evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::ToolCallStart { tool_name, .. } if tool_name == "surgical_edit")));
        assert!(evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { path, kind, .. } if path == "notes.md" && kind == "write")));
        assert!(evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::ToolCallEnd { ok: true, .. })));
        let combined_text: String = evs
            .iter()
            .filter_map(|e| match e {
                UnifiedAgentEvent::TextDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(combined_text, "Updated latency to 25ms.");
    }

    #[tokio::test]
    async fn anthropic_sse_tool_loop_streams_thinking_reads_doc_and_completes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std_fs::create_dir_all(&vault).unwrap();
        std_fs::write(vault.join("guide.md"), "# Guide\n\nBeRead microkernel.\n").unwrap();

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}/v1");

        let mock_server = tokio::spawn(async move {
            // Request 1: thinking + tool_use(read_doc)
            let (mut s1, _) = listener.accept().await.unwrap();
            let (req_line1, headers1, body1) = read_full_http_request(&mut s1).await;
            assert!(req_line1.starts_with("POST /v1/messages "));
            let h_lower = headers1.to_ascii_lowercase();
            assert!(h_lower.contains("x-api-key: sk-ant-test-key"));
            assert!(h_lower.contains("anthropic-version: 2023-06-01"));
            let json1: serde_json::Value = serde_json::from_str(&body1).unwrap();
            assert_eq!(json1["tools"].as_array().unwrap().len(), 4);

            let sse1 = concat!(
                "event: message_start\n",
                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":80}}}\n\n",
                "event: content_block_start\n",
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
                "event: content_block_delta\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Need to read guide.md\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"signed\"}}\n\n",
                "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"hidden\"}}\n\n",
                "event: content_block_start\n",
                "data: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"read_doc\",\"input\":{\"path\":\"wrong.md\"}}}\n\n",
                "event: content_block_delta\n",
                "data: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\"}}\n\n",
                "event: content_block_delta\n",
                "data: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"guide.md\\\"}\"}}\n\n",
                "event: message_delta\n",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":25}}\n\n",
                "event: message_stop\n",
                "data: {\"type\":\"message_stop\"}\n\n"
            );
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse1.len(),
                sse1
            );
            s1.write_all(resp1.as_bytes()).await.unwrap();
            s1.flush().await.unwrap();
            drop(s1);

            // Request 2: verify tool_result content and stream final answer.
            let (mut s2, _) = listener.accept().await.unwrap();
            let (_req_line2, _headers2, body2) = read_full_http_request(&mut s2).await;
            let json2: serde_json::Value = serde_json::from_str(&body2).unwrap();
            let msgs = json2["messages"].as_array().unwrap();
            let blocks = &msgs[msgs.len() - 2]["content"];
            assert_eq!(blocks[0], serde_json::json!({
                "type": "thinking", "thinking": "Need to read guide.md", "signature": "signed"
            }));
            assert_eq!(blocks[1], serde_json::json!({"type":"redacted_thinking","data":"hidden"}));
            assert_eq!(blocks[2]["input"], serde_json::json!({"path":"guide.md"}));
            let last_msg = msgs.last().unwrap();
            assert_eq!(last_msg["role"], "user");
            let tool_res = &last_msg["content"][0];
            assert_eq!(tool_res["type"], "tool_result");
            assert_eq!(tool_res["tool_use_id"], "toolu_1");
            assert!(tool_res["content"]
                .as_str()
                .unwrap()
                .contains("BeRead microkernel."));

            let sse2 = concat!(
                "event: message_start\n",
                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":140}}}\n\n",
                "event: content_block_start\n",
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                "event: content_block_delta\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Guide says: BeRead microkernel.\"}}\n\n",
                "event: message_delta\n",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n",
                "event: message_stop\n",
                "data: {\"type\":\"message_stop\"}\n\n"
            );
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse2.len(),
                sse2
            );
            s2.write_all(resp2.as_bytes()).await.unwrap();
            s2.flush().await.unwrap();
            drop(s2);
        });

        let store = AiProvidersStore::with_config_path(tmp.path().join("ai_providers.json"));
        store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::Anthropic,
                base_url: Some(base_url),
                default_model: Some("claude-sonnet-4-6".to_string()),
                api_key: Some("sk-ant-test-key".to_string()),
            })
            .unwrap();

        let adapter = BuiltinAdapter::new(store);
        let handle = adapter
            .start_session(
                "s-builtin-ant".to_string(),
                vault,
                PathBuf::new(),
                SessionLaunchConfig {
                    provider_id: "builtin".to_string(),
                    vault_path: None,
                    model: None,
                    executable_override: None,
                    resume_session_id: None,
                    permission_mode: crate::agent_bridge::AgentPermissionMode::VaultOnly,
                },
            )
            .await
            .unwrap();

        let (channel, events) = make_test_channel();
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                TurnRequest {
                    turn_id: "t-ant-1".to_string(),
                    prompt: "Summarize guide.md".to_string(),
                    context: Vec::new(),
                    handoff: None,
                    fallback_handoff: None,
                    surface: Some("sidebar".to_string()),
                    snapshot_store: None,
                },
                channel,
                tx,
            )
            .await
            .unwrap();

        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("anthropic turn should complete")
            .unwrap();
        mock_server.await.unwrap();

        match completion.outcome {
            TurnOutcome::Complete { usage: Some(u), .. } => {
                assert_eq!(u.input_tokens, Some(220));
                assert_eq!(u.output_tokens, Some(37));
            }
            other => panic!("expected Complete with usage, got {other:?}"),
        }
        assert!(completion.attributed_writes.is_empty());

        let evs = events.lock().unwrap();
        assert!(evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::ThinkingDelta { text, .. } if text.contains("read guide.md"))));
        assert!(evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { path, kind, .. } if path == "guide.md" && kind == "read")));
        let combined_text: String = evs
            .iter()
            .filter_map(|e| match e {
                UnifiedAgentEvent::TextDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(combined_text, "Guide says: BeRead microkernel.");
    }

    #[tokio::test]
    async fn builtin_rejects_external_write_conflict_truncated_sse_and_preserves_completed_tools_on_error() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std_fs::create_dir_all(&vault).unwrap();
        let doc_path = vault.join("conflict.md");
        std_fs::write(&doc_path, "# Title\n\nValue: 10\n").unwrap();

        // 1. External write after baseline seed/read_doc is rejected by both surgical_edit and upsert_html_block.
        let baselines = TurnFileBaselines::seed_from_vault(&vault);
        std_fs::write(&doc_path, "# Title\n\nValue: 10\nExternal concurrent note\n").unwrap();

        let edit_conflict = execute_builtin_tool_with_baselines(
            &vault,
            "surgical_edit",
            &serde_json::json!({
                "path": "conflict.md",
                "old_text": "Value: 10",
                "new_text": "Value: 99"
            }),
            &baselines,
        );
        assert!(!edit_conflict.ok);
        assert!(edit_conflict.content.contains("CONFLICT"));
        assert!(std_fs::read_to_string(&doc_path)
            .unwrap()
            .contains("External concurrent note"));

        let html_conflict = execute_builtin_tool_with_baselines(
            &vault,
            "upsert_html_block",
            &serde_json::json!({
                "path": "conflict.md",
                "html_block": "<div>card</div>",
                "insert_after_line": 1
            }),
            &baselines,
        );
        assert!(!html_conflict.ok);
        assert!(html_conflict.content.contains("CONFLICT"));
        assert!(std_fs::read_to_string(&doc_path)
            .unwrap()
            .contains("External concurrent note"));

        // Calling read_doc refreshes the baseline hash, allowing subsequent surgical_edit to succeed.
        let read_refresh = execute_builtin_tool_with_baselines(
            &vault,
            "read_doc",
            &serde_json::json!({ "path": "conflict.md" }),
            &baselines,
        );
        assert!(read_refresh.ok);
        let edit_after_refresh = execute_builtin_tool_with_baselines(
            &vault,
            "surgical_edit",
            &serde_json::json!({
                "path": "conflict.md",
                "old_text": "Value: 10",
                "new_text": "Value: 20"
            }),
            &baselines,
        );
        assert!(edit_after_refresh.ok);
        assert_eq!(
            std_fs::read_to_string(&doc_path).unwrap(),
            "# Title\n\nValue: 20\nExternal concurrent note\n"
        );

        // 2 & 3. Truncated SSE stream fails with STREAM_INTERRUPTED without executing tool calls,
        //        and completed tool steps are preserved in session history if a later model call fails.
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}/v1");

        let mock_server = tokio::spawn(async move {
            // Turn 1: truncated OpenAI SSE stream (no [DONE] and no finish_reason) with a tool call -> must NOT run tool!
            let (mut s1, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut s1).await;
            let truncated_sse = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"trunc_1\",\"type\":\"function\",\"function\":{\"name\":\"surgical_edit\",\"arguments\":\"{\\\"path\\\":\\\"conflict.md\\\",\\\"old_text\\\":\\\"Value: 20\\\",\\\"new_text\\\":\\\"SHOULD_NOT_WRITE\\\"}\"}}]}}]}\n\n";
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                truncated_sse.len(),
                truncated_sse
            );
            s1.write_all(resp1.as_bytes()).await.unwrap();
            drop(s1);

            // Turn 2 Step 0: valid tool call edits Value: 20 -> Value: 30, then Step 1 returns HTTP 500.
            let (mut s2, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut s2).await;
            let ok_tool_sse = concat!(
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_ok_1\",\"type\":\"function\",\"function\":{\"name\":\"surgical_edit\",\"arguments\":\"{\\\"path\\\":\\\"conflict.md\\\",\\\"old_text\\\":\\\"Value: 20\\\",\\\"new_text\\\":\\\"Value: 30\\\"}\"}}]}}]}\n\n",
                "data: [DONE]\n\n"
            );
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                ok_tool_sse.len(),
                ok_tool_sse
            );
            s2.write_all(resp2.as_bytes()).await.unwrap();
            drop(s2);

            let (mut s3, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut s3).await;
            let err_body = "{\"error\":{\"message\":\"upstream overloaded\"}}";
            let resp3 = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                err_body.len(),
                err_body
            );
            s3.write_all(resp3.as_bytes()).await.unwrap();
            drop(s3);

            // Turn 3: verify prior turn's completed tool call & result (call_ok_1) WERE preserved in history!
            let (mut s4, _) = listener.accept().await.unwrap();
            let (_, _, body4) = read_full_http_request(&mut s4).await;
            let json4: serde_json::Value = serde_json::from_str(&body4).unwrap();
            let msgs4 = json4["messages"].as_array().unwrap();
            assert!(
                msgs4.iter().any(|m| m["role"] == "tool" && m["tool_call_id"] == "call_ok_1"),
                "completed tool result must be preserved in history after subsequent step error"
            );
            let done_sse = concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"Confirmed 30.\"}}]}\n\n",
                "data: [DONE]\n\n"
            );
            let resp4 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                done_sse.len(),
                done_sse
            );
            s4.write_all(resp4.as_bytes()).await.unwrap();
            drop(s4);
        });

        let store = AiProvidersStore::with_config_path(tmp.path().join("ai_providers.json"));
        store
            .save_builtin_config(SaveBuiltinAiConfigInput {
                vendor: BuiltinVendor::CustomOpenai,
                base_url: Some(base_url),
                default_model: Some("test-m".to_string()),
                api_key: Some("k".to_string()),
            })
            .unwrap();
        let adapter = BuiltinAdapter::new(store);
        let handle = adapter
            .start_session(
                "s-hardening".to_string(),
                vault.clone(),
                PathBuf::new(),
                SessionLaunchConfig {
                    provider_id: "builtin".to_string(),
                    vault_path: None,
                    model: Some("test-m".to_string()),
                    executable_override: None,
                    resume_session_id: None,
                    permission_mode: crate::agent_bridge::AgentPermissionMode::VaultOnly,
                },
            )
            .await
            .unwrap();

        // Execute Turn 1 (truncated stream) -> STREAM_INTERRUPTED and file unchanged ("Value: 20").
        let (ch1, _) = make_test_channel();
        let (tx1, rx1) = oneshot::channel();
        handle
            .send_turn(
                TurnRequest {
                    turn_id: "t-h1".to_string(),
                    prompt: "Try truncated".to_string(),
                    context: Vec::new(),
                    handoff: None,
                    fallback_handoff: None,
                    surface: None,
                    snapshot_store: None,
                },
                ch1,
                tx1,
            )
            .await
            .unwrap();
        let comp1 = tokio::time::timeout(Duration::from_secs(5), rx1).await.unwrap().unwrap();
        assert!(matches!(
            comp1.outcome,
            TurnOutcome::Error { ref code, .. } if code == "STREAM_INTERRUPTED"
        ));
        assert!(std_fs::read_to_string(&doc_path).unwrap().contains("Value: 20"));

        // Execute Turn 2 (tool writes Value: 30, then Step 1 500s) -> Error, file has Value: 30.
        let (ch2, _) = make_test_channel();
        let (tx2, rx2) = oneshot::channel();
        handle
            .send_turn(
                TurnRequest {
                    turn_id: "t-h2".to_string(),
                    prompt: "Update to 30".to_string(),
                    context: Vec::new(),
                    handoff: None,
                    fallback_handoff: None,
                    surface: None,
                    snapshot_store: None,
                },
                ch2,
                tx2,
            )
            .await
            .unwrap();
        let comp2 = tokio::time::timeout(Duration::from_secs(5), rx2).await.unwrap().unwrap();
        assert!(matches!(comp2.outcome, TurnOutcome::Error { .. }));
        assert_eq!(comp2.attributed_writes, vec!["conflict.md".to_string()]);
        assert!(std_fs::read_to_string(&doc_path).unwrap().contains("Value: 30"));

        // Execute Turn 3 -> mock server asserts call_ok_1 tool result is present in history!
        let (ch3, _) = make_test_channel();
        let (tx3, rx3) = oneshot::channel();
        handle
            .send_turn(
                TurnRequest {
                    turn_id: "t-h3".to_string(),
                    prompt: "What did you just change?".to_string(),
                    context: Vec::new(),
                    handoff: None,
                    fallback_handoff: None,
                    surface: None,
                    snapshot_store: None,
                },
                ch3,
                tx3,
            )
            .await
            .unwrap();
        let comp3 = tokio::time::timeout(Duration::from_secs(5), rx3).await.unwrap().unwrap();
        assert!(matches!(comp3.outcome, TurnOutcome::Complete { .. }));
        mock_server.await.unwrap();
    }
}
