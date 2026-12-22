//! Provider-neutral AI Agent bridge for local CLI and ACP-compatible agents
//! (Claude Code, Codex, Agy, pi, DSH, Tivano).
//!
//! Responsibilities:
//! - Login shell `$PATH` discovery so Finder-launched macOS apps find Homebrew,
//!   nvm, cargo, and `~/.local/bin` agent CLIs.
//! - `AgentAdapter` trait + unified `UnifiedAgentEvent` streaming over Tauri 2
//!   `ipc::Channel`.
//! - Process-group isolation (`setpgid`) with graceful `SIGTERM` -> `SIGKILL`
//!   cancellation and automatic pre-AI-turn snapshots + post-turn diff events.

use crate::fs::VaultState;
use crate::snapshots::{self, FileBlockDiffs, SnapshotStore};
use crate::CommandError;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, Command};
use tokio::sync::{mpsc, oneshot, Mutex, Notify, OnceCell};
use tokio::task::JoinHandle;
use uuid::Uuid;

pub const AGENT_TURN_DIFFS_EVENT: &str = "agent:turn-diffs";
const STDERR_TAIL_MAX_BYTES: usize = 4096;
const MAX_STDOUT_LINE_BYTES: usize = 32 * 1024 * 1024;
const LINE_BUFFER_RETAIN_CAP: usize = 64 * 1024;
const MAX_CLI_ARG_LEN: usize = 256;
const DELTA_COALESCE_WINDOW: Duration = Duration::from_millis(16);
const CLAUDE_ARGV_PROMPT_LIMIT: usize = 32_768;
const TERM_GRACE_TIMEOUT: Duration = Duration::from_millis(1500);
const INTERRUPT_GRACE_TIMEOUT: Duration = Duration::from_secs(2);
const ACP_CANCEL_TIMEOUT: Duration = Duration::from_secs(3);
const TIVANO_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const POST_TERMINAL_TIMEOUT: Duration = Duration::from_secs(3);

static RESOLVED_PATH_DIRS: OnceCell<Vec<PathBuf>> = OnceCell::const_new();
static RESOLVED_JOINED_PATH: OnceLock<String> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransportProtocol {
    BuiltinHttp,
    AcpStdio,
    JsonRpcStdio,
    CliStreamJson,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterCapabilities {
    pub protocol: TransportProtocol,
    pub supports_resume: bool,
    pub supports_permission_gate: bool,
    pub supports_model_switch: bool,
    pub supports_thinking_stream: bool,
    #[serde(default = "default_true")]
    pub supports_full_access: bool,
    #[serde(default = "default_true")]
    pub supports_system_prompt: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelInfo {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub provider_name: Option<String>,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: String,
    pub display_name: String,
    pub available: bool,
    pub executable_path: Option<String>,
    pub capabilities: AdapterCapabilities,
    pub models: Vec<ProviderModelInfo>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentPermissionMode {
    #[default]
    VaultOnly,
    FullAccess,
}

impl AgentPermissionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VaultOnly => "vault_only",
            Self::FullAccess => "full_access",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLaunchConfig {
    pub provider_id: String,
    pub vault_path: Option<String>,
    pub model: Option<String>,
    pub executable_override: Option<String>,
    pub resume_session_id: Option<String>,
    #[serde(default)]
    pub permission_mode: AgentPermissionMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentContextItem {
    #[serde(rename_all = "camelCase")]
    File { path: String },
    #[serde(rename_all = "camelCase")]
    ActiveDoc {
        path: String,
        cursor_line: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    Selection {
        path: String,
        start_line: usize,
        end_line: usize,
        excerpt: String,
    },
    #[serde(rename_all = "camelCase")]
    HtmlBlock {
        path: String,
        start_line: usize,
        end_line: usize,
        focused_node_text: Option<String>,
        raw_html_byte_len: Option<usize>,
        #[serde(default)]
        excerpt: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
}

fn serialize_arc_vec<S, T>(val: &Arc<Vec<T>>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
    T: Serialize,
{
    val.as_ref().serialize(serializer)
}

fn deserialize_arc_vec<'de, D, T>(deserializer: D) -> Result<Arc<Vec<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Vec::<T>::deserialize(deserializer).map(Arc::new)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UnifiedAgentEvent {
    #[serde(rename_all = "camelCase")]
    SessionReady {
        session_id: String,
        provider_id: String,
        model: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ExternalSessionBound {
        session_id: String,
        provider_id: String,
        external_session_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ExternalSessionCleared {
        session_id: String,
        provider_id: String,
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TextDelta { turn_id: String, text: String },
    #[serde(rename_all = "camelCase")]
    ThinkingDelta { turn_id: String, text: String },
    #[serde(rename_all = "camelCase")]
    ToolCallStart {
        turn_id: String,
        call_id: String,
        tool_name: String,
        input_preview: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallEnd {
        turn_id: String,
        call_id: String,
        ok: bool,
        summary: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    PermissionRequest {
        turn_id: String,
        request_id: String,
        action: String,
        target: String,
        detail: String,
    },
    #[serde(rename_all = "camelCase")]
    FileTouched {
        turn_id: String,
        path: String,
        kind: String,
    },
    #[serde(rename_all = "camelCase")]
    TurnDiffs {
        turn_id: String,
        vault_root: String,
        #[serde(
            serialize_with = "serialize_arc_vec",
            deserialize_with = "deserialize_arc_vec"
        )]
        diffs: Arc<Vec<FileBlockDiffs>>,
    },
    #[serde(rename_all = "camelCase")]
    TurnComplete {
        turn_id: String,
        usage: Option<TurnUsage>,
    },
    #[serde(rename_all = "camelCase")]
    TurnError {
        turn_id: String,
        code: String,
        message: String,
        recoverable: bool,
    },
}

#[derive(Debug, Clone)]
pub enum TurnOutcome {
    Complete {
        usage: Option<TurnUsage>,
        silent_failure_hint: Option<String>,
    },
    Error {
        code: String,
        message: String,
        recoverable: bool,
    },
    Cancelled,
}

#[derive(Debug, Clone)]
pub struct TurnCompletion {
    pub outcome: TurnOutcome,
    pub attributed_writes: Vec<String>,
}

impl TurnCompletion {
    pub(crate) fn new(outcome: TurnOutcome, attributed_writes: Vec<String>) -> Self {
        Self {
            outcome,
            attributed_writes,
        }
    }

    pub(crate) fn without_writes(outcome: TurnOutcome) -> Self {
        Self {
            outcome,
            attributed_writes: Vec::new(),
        }
    }
}

pub struct TurnRequest {
    pub snapshot_store: Option<SnapshotStore>,
    pub turn_id: String,
    pub prompt: String,
    pub context: Vec<AgentContextItem>,
    pub handoff: Option<String>,
    pub fallback_handoff: Option<String>,
    pub surface: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnDiffsPayload {
    pub turn_id: String,
    pub vault_root: String,
    pub diffs: Vec<FileBlockDiffs>,
}

#[async_trait]
pub trait AgentSessionHandle: Send + Sync {
    fn vault_root(&self) -> &Path;
    async fn send_turn(
        &self,
        req: TurnRequest,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnCompletion>,
    ) -> Result<(), CommandError>;
    async fn cancel_turn(&self) -> Result<(), CommandError>;
    async fn respond_permission(&self, request_id: String, approved: bool) -> Result<(), CommandError>;
    async fn shutdown(&self) -> Result<(), CommandError>;
}

#[async_trait]
pub trait AgentAdapter: Send + Sync {
    fn id(&self) -> &'static str;
    fn display_name(&self) -> &'static str;
    async fn display_name_dynamic(&self) -> String {
        self.display_name().to_string()
    }
    fn binary_name(&self) -> &'static str;
    fn requires_executable(&self) -> bool {
        true
    }
    fn capabilities(&self) -> AdapterCapabilities;
    async fn capabilities_for_executable(&self, _executable: Option<&Path>) -> AdapterCapabilities {
        self.capabilities()
    }
    fn preferred_executable(&self) -> Option<PathBuf> {
        None
    }
    fn fallback_executable(&self) -> Option<PathBuf> {
        None
    }
    async fn resolve_executable(&self, override_path: Option<&str>) -> Option<PathBuf> {
        if !self.requires_executable() {
            return None;
        }
        if override_path.is_none() {
            if let Some(preferred) = self.preferred_executable().filter(|p| is_executable_file(p)) {
                return Some(preferred);
            }
        }
        if let Some(found) = find_executable(self.binary_name(), override_path).await {
            return Some(found);
        }
        self.fallback_executable()
            .filter(|p| is_executable_file(p))
    }
    async fn probe_models(&self, _executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        Ok(Vec::new())
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError>;
}

/// Resolves the user's login shell `$PATH` once (macOS GUI apps launched
/// from Finder only inherit `/usr/bin:/bin:/usr/sbin:/sbin`), augmented with
/// standard Homebrew, Cargo, and local binary directories.
async fn resolve_user_path_dirs() -> &'static Vec<PathBuf> {
    RESOLVED_PATH_DIRS
        .get_or_init(|| async {
            let mut dirs: Vec<PathBuf> = Vec::new();

            let mut probe_cmd = Command::new("/bin/zsh");
            probe_cmd.args(["-lc", "printf '%s' \"$PATH\""]);
            if let Some(output) =
                run_command_output_in_process_group(&mut probe_cmd, Duration::from_secs(2)).await
            {
                if output.status.success() {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    for p in std::env::split_paths(stdout.trim()) {
                        if !p.as_os_str().is_empty() && !dirs.contains(&p) {
                            dirs.push(p);
                        }
                    }
                }
            }

            if let Ok(env_path) = std::env::var("PATH") {
                for p in std::env::split_paths(&env_path) {
                    if !dirs.contains(&p) {
                        dirs.push(p);
                    }
                }
            }

            let mut extras = vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
            ];
            if let Some(home) = std::env::var_os("HOME") {
                let home_path = PathBuf::from(home);
                extras.push(home_path.join(".local/bin"));
                extras.push(home_path.join(".cargo/bin"));
                extras.push(home_path.join(".npm-global/bin"));
            }
            for p in extras {
                if !dirs.contains(&p) {
                    dirs.push(p);
                }
            }

            dirs
        })
        .await
}

pub(crate) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn validate_executable_override(raw: &str) -> Result<PathBuf, CommandError> {
    let err = |msg: String| CommandError::new("INVALID_EXECUTABLE_OVERRIDE", msg);
    if raw.contains('\0') {
        return Err(err("executableOverride must not contain NUL bytes".to_string()));
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(err(format!("executableOverride must be an absolute path: {raw}")));
    }
    if !is_executable_file(&path) {
        return Err(err(format!("executableOverride must point to an existing executable regular file: {raw}")));
    }
    Ok(path)
}

fn validate_cli_arg_value(field_name: &str, value: &str) -> Result<(), CommandError> {
    let err = |detail: String| CommandError::new("INVALID_CLI_ARGUMENT", format!("Invalid {field_name}: {detail}"));
    if value.is_empty() || value.len() > MAX_CLI_ARG_LEN {
        return Err(err(format!("length must be between 1 and {MAX_CLI_ARG_LEN} bytes")));
    }
    if value.starts_with('-') {
        return Err(err("value must not start with '-'".to_string()));
    }
    if value.contains("..") {
        return Err(err("value must not contain '..'".to_string()));
    }
    let mut chars = value.chars();
    let valid_first = chars.next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    let valid_rest = chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':' | '@' | '+'));
    if !valid_first || !valid_rest {
        return Err(err("contains disallowed characters".to_string()));
    }
    Ok(())
}

fn validate_optional_cli_arg(field_name: &str, value: Option<String>) -> Result<Option<String>, CommandError> {
    let normalized = normalize_optional_string(value);
    if let Some(ref v) = normalized {
        validate_cli_arg_value(field_name, v)?;
    }
    Ok(normalized)
}

const ACP_JSON_ARRAY_MODEL_PREFIX: &str = "acp_json_array:";

fn validate_acp_model_value(value: &str) -> Result<(), CommandError> {
    if validate_cli_arg_value("model", value).is_ok() {
        return Ok(());
    }
    let candidate = value
        .strip_prefix(ACP_JSON_ARRAY_MODEL_PREFIX)
        .unwrap_or(value);
    if candidate.len() <= MAX_CLI_ARG_LEN * 2 + 16 {
        if let Ok(serde_json::Value::Array(items)) =
            serde_json::from_str::<serde_json::Value>(candidate)
        {
            if items.len() == 2 {
                if let (Some(a), Some(b)) = (items[0].as_str(), items[1].as_str()) {
                    if validate_cli_arg_value("model", a).is_ok()
                        && validate_cli_arg_value("model", b).is_ok()
                    {
                        return Ok(());
                    }
                }
            }
        }
    }
    Err(CommandError::new(
        "INVALID_CLI_ARGUMENT",
        "Invalid model: expected a valid CLI model identifier or [\"provider\",\"model\"] JSON pair",
    ))
}

fn validate_builtin_model_value(value: &str) -> Result<(), CommandError> {
    let err = |detail: String| {
        CommandError::new("INVALID_CLI_ARGUMENT", format!("Invalid model: {detail}"))
    };
    if value.is_empty() || value.len() > MAX_CLI_ARG_LEN {
        return Err(err(format!(
            "length must be between 1 and {MAX_CLI_ARG_LEN} bytes"
        )));
    }
    if value.chars().any(|c| c.is_control()) {
        return Err(err("value must not contain control characters".to_string()));
    }
    Ok(())
}

pub(crate) fn validate_optional_model_arg(
    protocol: &TransportProtocol,
    value: Option<String>,
) -> Result<Option<String>, CommandError> {
    let normalized = normalize_optional_string(value);
    if let Some(ref v) = normalized {
        match protocol {
            TransportProtocol::BuiltinHttp => validate_builtin_model_value(v)?,
            TransportProtocol::AcpStdio => validate_acp_model_value(v)?,
            TransportProtocol::CliStreamJson | TransportProtocol::JsonRpcStdio => {
                validate_cli_arg_value("model", v)?;
            }
        }
    }
    Ok(normalized)
}

fn base_agent_command(exe: &Path, vault_root: &Path, path_env: &str, stdin: Stdio) -> Command {
    let mut cmd = Command::new(exe);
    cmd.current_dir(vault_root)
        .env("PATH", path_env)
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

pub(crate) async fn find_executable(binary: &str, override_path: Option<&str>) -> Option<PathBuf> {
    if let Some(ov) = override_path {
        let p = PathBuf::from(ov);
        if p.is_absolute() && is_executable_file(&p) {
            return Some(p);
        }
    }
    let path_dirs = resolve_user_path_dirs().await;
    for dir in path_dirs {
        let candidate = dir.join(binary);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[allow(dead_code)]
async fn find_adapter_executable(
    adapter: &dyn AgentAdapter,
    override_path: Option<&str>,
) -> Option<PathBuf> {
    adapter.resolve_executable(override_path).await
}

pub(crate) async fn build_joined_path_env() -> String {
    if let Some(cached) = RESOLVED_JOINED_PATH.get() {
        return cached.clone();
    }
    let dirs = resolve_user_path_dirs().await;
    RESOLVED_JOINED_PATH
        .get_or_init(|| {
            std::env::join_paths(dirs)
                .map(|os| os.to_string_lossy().into_owned())
                .unwrap_or_default()
        })
        .clone()
}

fn canonical_provider_id(id: &str) -> String {
    match id.trim().to_ascii_lowercase().as_str() {
        "builtin" | "beread" => "builtin".to_string(),
        "claude-code" | "claude" => "claude".to_string(),
        "antigravity" | "agy" => "agy".to_string(),
        "deepseek-harness" | "dsh" => "dsh".to_string(),
        "custom-acp" | "custom_acp" => "custom_acp".to_string(),
        other => other.to_string(),
    }
}

fn spawn_stderr_drain(stderr: Option<ChildStderr>) -> JoinHandle<String> {
    tokio::spawn(async move {
        let Some(mut err) = stderr else {
            return String::new();
        };
        let mut buf = [0u8; 2048];
        let mut tail: Vec<u8> = Vec::new();
        loop {
            match err.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    tail.extend_from_slice(&buf[..n]);
                    if tail.len() > STDERR_TAIL_MAX_BYTES * 2 {
                        let drain_len = tail.len() - STDERR_TAIL_MAX_BYTES;
                        tail.drain(..drain_len);
                    }
                }
            }
        }
        if tail.len() > STDERR_TAIL_MAX_BYTES {
            let drain_len = tail.len() - STDERR_TAIL_MAX_BYTES;
            tail.drain(..drain_len);
        }
        let start = tail
            .iter()
            .position(|&b| (b & 0b1100_0000) != 0b1000_0000)
            .unwrap_or(tail.len());
        String::from_utf8_lossy(&tail[start..]).trim().to_string()
    })
}

fn spawn_with_process_group(cmd: &mut Command) -> Result<Child, CommandError> {
    cmd.kill_on_drop(true);

    #[cfg(unix)]
    {
        // SAFETY: `setpgid(0, 0)` is async-signal-safe and isolates the spawned
        // agent CLI and any child tools into their own process group so
        // cancellation can cleanly terminate the entire process tree.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    cmd.spawn()
        .map_err(|e| CommandError::io("Failed to spawn agent subprocess", e))
}

#[cfg(unix)]
fn process_group_has_live_members(pgid: libc::pid_t) -> bool {
    // SAFETY: Signal 0 only checks whether any process in `pgid` still exists.
    if unsafe { libc::kill(pgid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProcessSignal {
    Term,
    Int,
}

#[cfg(unix)]
fn send_signal_to_process_group(pgid: libc::pid_t, signal: libc::c_int) {
    // SAFETY: `pgid` is a negated positive child PID from `setpgid(0, 0)`.
    unsafe {
        libc::kill(pgid, signal);
    }
}

async fn signal_child_process_group(
    child: &mut Child,
    signal: ProcessSignal,
    grace_timeout: Duration,
) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        if pid > 0 && pid <= libc::pid_t::MAX as u32 {
            let pgid = -(pid as libc::pid_t);
            let sig = match signal {
                ProcessSignal::Term => libc::SIGTERM,
                ProcessSignal::Int => libc::SIGINT,
            };
            let grace_deadline = Instant::now() + grace_timeout;
            send_signal_to_process_group(pgid, sig);
            if tokio::time::timeout(grace_timeout, child.wait())
                .await
                .is_err()
            {
                send_signal_to_process_group(pgid, libc::SIGKILL);
                let _ = child.wait().await;
                return;
            }
            // Even after the leader exits, grandchild processes in the same process group may
            // still be alive (e.g. holding inherited stdout/stderr pipes open). Wait briefly
            // within the remaining grace window, then escalate SIGKILL to `-pid`.
            let group_deadline = grace_deadline.min(Instant::now() + Duration::from_millis(250));
            while process_group_has_live_members(pgid) && Instant::now() < group_deadline {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            if process_group_has_live_members(pgid) {
                send_signal_to_process_group(pgid, libc::SIGKILL);
            }
            return;
        }
    }

    #[cfg(not(unix))]
    let _ = (signal, grace_timeout);

    let _ = child.kill().await;
    let _ = child.wait().await;
}

async fn run_command_output_in_process_group(
    cmd: &mut Command,
    timeout_after: Duration,
) -> Option<std::process::Output> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = spawn_with_process_group(cmd).ok()?;
    let mut stdout = child.stdout.take()?;
    let mut read_handle = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf).await;
        buf
    });
    let status = match tokio::time::timeout(timeout_after, child.wait()).await {
        Ok(Ok(status)) => status,
        _ => {
            signal_child_process_group(&mut child, ProcessSignal::Term, TERM_GRACE_TIMEOUT).await;
            if tokio::time::timeout(Duration::from_millis(500), &mut read_handle).await.is_err() {
                read_handle.abort();
            }
            return None;
        }
    };
    let out_bytes = match tokio::time::timeout(Duration::from_millis(500), &mut read_handle).await {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => Vec::new(),
        Err(_) => {
            read_handle.abort();
            Vec::new()
        }
    };
    Some(std::process::Output {
        status,
        stdout: out_bytes,
        stderr: Vec::new(),
    })
}

fn spawn_stdout_drain<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let _ = tokio::io::copy(&mut reader, &mut tokio::io::sink()).await;
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildExit {
    Exited(bool),
    TimedOut,
    Cancelled,
}

async fn reap_child_bounded(
    child: &mut Child,
    timeout_after: Duration,
    cancel_signal: ProcessSignal,
    cancel_grace: Duration,
    is_cancelled: impl Fn() -> bool,
) -> ChildExit {
    let deadline = Instant::now() + timeout_after;
    loop {
        if is_cancelled() {
            signal_child_process_group(child, cancel_signal, cancel_grace).await;
            return ChildExit::Cancelled;
        }
        match child.try_wait() {
            Ok(Some(status)) => return ChildExit::Exited(status.success()),
            Ok(None) => {}
            Err(err) => {
                log::warn!("Failed to wait for agent process: {err}");
                return ChildExit::Exited(false);
            }
        }
        let now = Instant::now();
        if now >= deadline {
            signal_child_process_group(child, ProcessSignal::Term, TERM_GRACE_TIMEOUT).await;
            return ChildExit::TimedOut;
        }
        let step = (deadline - now).min(Duration::from_millis(25));
        match tokio::time::timeout(step, child.wait()).await {
            Ok(Ok(status)) => return ChildExit::Exited(status.success()),
            Ok(Err(err)) => {
                log::warn!("Failed to wait for agent process: {err}");
                return ChildExit::Exited(false);
            }
            Err(_) => {}
        }
    }
}

async fn collect_stderr_bounded(
    drain: &mut JoinHandle<String>,
    timeout_after: Duration,
) -> (String, bool) {
    match tokio::time::timeout(timeout_after, &mut *drain).await {
        Ok(Ok(tail)) => (tail, false),
        Ok(Err(_)) => (String::new(), false),
        Err(_) => {
            drain.abort();
            (String::new(), true)
        }
    }
}

/// Formats selected Vault context items into a structured header ahead of the
/// user prompt so any CLI/ACP agent gets exact file paths and line ranges.
pub fn format_context_prompt(prompt: &str, context: &[AgentContextItem]) -> String {
    use std::fmt::Write as _;
    if context.is_empty() {
        return prompt.to_string();
    }

    let mut out = String::from("<beread_context>\n");
    for item in context {
        match item {
            AgentContextItem::File { path } => {
                let _ = writeln!(out, "- file: {path}");
            }
            AgentContextItem::ActiveDoc { path, cursor_line } => match cursor_line {
                Some(line) => { let _ = writeln!(out, "- active_doc: {path} (cursor L{line})"); }
                None => { let _ = writeln!(out, "- active_doc: {path}"); }
            },
            AgentContextItem::Selection { path, start_line, end_line, excerpt } => {
                let _ = writeln!(out, "- selection: {path}#L{start_line}-L{end_line}\n```\n{excerpt}\n```");
            }
            AgentContextItem::HtmlBlock {
                path, start_line, end_line, focused_node_text, raw_html_byte_len, excerpt,
            } => {
                let _ = write!(out, "- html_block: {path}#L{start_line}-L{end_line}");
                if let Some(len) = raw_html_byte_len {
                    let _ = write!(out, " ({len} bytes)");
                }
                if let Some(text) = focused_node_text {
                    let _ = write!(out, " focused_text={text:?}");
                }
                out.push('\n');
                if let Some(html) = excerpt.as_deref().filter(|h| !h.trim().is_empty()) {
                    let _ = writeln!(out, "```html\n{html}\n```");
                }
            }
        }
    }
    out.push_str("</beread_context>\n\n");
    out.push_str(prompt);
    out
}

/// Formats an optional conversation handoff block and selected Vault context items
/// ahead of the user prompt.
pub fn format_turn_prompt(
    prompt: &str,
    context: &[AgentContextItem],
    handoff: Option<&str>,
) -> String {
    let handoff_block = handoff
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .map(|h| format!("<beread_handoff>\n{h}\n</beread_handoff>\n\n"));

    let body = format_context_prompt(prompt, context);
    match handoff_block {
        Some(prefix) => format!("{prefix}{body}"),
        None => body,
    }
}

pub(crate) fn normalize_optional_string(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn resolve_handoff<'a>(
    primary: Option<&'a str>,
    fallback: Option<&'a str>,
) -> Option<&'a str> {
    primary
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| fallback.map(str::trim).filter(|s| !s.is_empty()))
}

fn filesystem_root_for_path(path: &Path) -> &Path {
    path.ancestors()
        .last()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("/"))
}

const SURGICAL_EDITS_RULE: &str =
    "- Surgical edits: Make minimal, byte-preserving edits that preserve untouched Markdown lines, blank lines, YAML frontmatter, and embedded HTML structure.";
const CAPSULE_SURFACE_RULE: &str =
    "- Capsule surface: Apply requested rewrites or edits directly to the targeted span in the file on disk unless the user asked a pure question.";

/// Builds concise, provider-neutral BeRead workspace instructions for the given
/// vault root, UI surface (`"sidebar"` or `"capsule"`), and permission mode.
pub fn build_beread_instructions(
    vault_root: &Path,
    surface: Option<&str>,
    permission_mode: AgentPermissionMode,
) -> String {
    let root = vault_root.display();
    let header = match permission_mode {
        AgentPermissionMode::VaultOnly => format!(
            "You are operating inside BeRead on vault `{root}`.\n\
             - Workspace boundary: Only read, search, or edit files inside `{root}`. Do NOT read external paths outside `{root}` and do NOT execute shell, git, or terminal commands in non-interactive sessions."
        ),
        AgentPermissionMode::FullAccess => format!(
            "You are operating inside BeRead with active vault `{root}`.\n\
             - Workspace access: `{root}` is the primary vault, and full external access is enabled - you may read or edit external paths outside `{root}` and execute shell, git, or terminal commands when needed to fulfill the user's request."
        ),
    };
    let mut text = format!("{header}\n{SURGICAL_EDITS_RULE}");
    if matches!(surface.map(str::trim), Some("capsule")) {
        text.push('\n');
        text.push_str(CAPSULE_SURFACE_RULE);
    }
    text
}

fn prepend_beread_instructions(instructions: &str, body: &str) -> String {
    format!("<beread_instructions>\n{instructions}\n</beread_instructions>\n\n{body}")
}

/// Applies turn-level instructions so fresh sessions receive the full BeRead workspace
/// preamble while resumed sessions still receive surface-specific instructions (such as
/// capsule direct-edit rules) on every relevant turn.
pub fn apply_turn_instructions(
    vault_root: &Path,
    surface: Option<&str>,
    permission_mode: AgentPermissionMode,
    include_full_preamble: bool,
    body: &str,
) -> String {
    if include_full_preamble {
        let instructions = build_beread_instructions(vault_root, surface, permission_mode);
        prepend_beread_instructions(&instructions, body)
    } else if matches!(surface.map(str::trim), Some("capsule")) {
        format!("<beread_surface>\n{CAPSULE_SURFACE_RULE}\n</beread_surface>\n\n{body}")
    } else {
        body.to_string()
    }
}

fn json_str<'a>(val: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    val.get(key).and_then(|v| v.as_str())
}

fn json_str_any<'a>(val: &'a serde_json::Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| val.get(*k).and_then(|v| v.as_str()))
}

fn json_non_empty<'a>(val: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    json_str(val, key).filter(|s| !s.is_empty())
}

fn json_bool(val: &serde_json::Value, key: &str) -> Option<bool> {
    val.get(key).and_then(|v| v.as_bool())
}

fn json_u64_any(val: &serde_json::Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| val.get(*k).and_then(|v| v.as_u64()))
}

fn json_array<'a>(val: &'a serde_json::Value, key: &str) -> Option<&'a [serde_json::Value]> {
    val.get(key).and_then(|v| v.as_array()).map(Vec::as_slice)
}

fn push_delta(events: &mut Vec<UnifiedAgentEvent>, turn_id: &str, thinking: bool, text: impl Into<String>) {
    let text = text.into();
    let turn_id = turn_id.to_string();
    events.push(if thinking {
        UnifiedAgentEvent::ThinkingDelta { turn_id, text }
    } else {
        UnifiedAgentEvent::TextDelta { turn_id, text }
    });
}

fn push_turn_error(
    events: &mut Vec<UnifiedAgentEvent>,
    turn_id: &str,
    code: impl Into<String>,
    message: impl Into<String>,
) {
    events.push(UnifiedAgentEvent::TurnError {
        turn_id: turn_id.to_string(),
        code: code.into(),
        message: message.into(),
        recoverable: true,
    });
}

fn push_or_defer_file_touch(
    events: &mut Vec<UnifiedAgentEvent>,
    pending_writes: &mut PendingToolFileTouches,
    turn_id: &str,
    call_id: &str,
    path: String,
    touch_kind: &str,
    defer_write: bool,
) {
    if touch_kind == "read" {
        events.push(UnifiedAgentEvent::FileTouched {
            turn_id: turn_id.to_string(),
            path,
            kind: "read".to_string(),
        });
    } else if defer_write {
        pending_writes.defer_write(call_id, path, touch_kind.to_string());
    } else {
        pending_writes.record_candidate_write(&path);
    }
}

pub(crate) fn truncate_preview(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

fn json_preview(val: Option<&serde_json::Value>, max_chars: usize) -> String {
    match val.filter(|v| !v.is_null()) {
        Some(v) => v
            .as_str()
            .map(|s| truncate_preview(s, max_chars))
            .unwrap_or_else(|| truncate_preview(&v.to_string(), max_chars)),
        None => String::new(),
    }
}

pub(crate) fn push_unique_path(list: &mut Vec<String>, path: &str) {
    if path.trim().is_empty() {
        return;
    }
    if !list.iter().any(|existing| existing == path) {
        list.push(path.to_string());
    }
}

fn extract_context_paths(context: &[AgentContextItem]) -> Option<Vec<String>> {
    let mut paths = Vec::new();
    for item in context {
        let raw = match item {
            AgentContextItem::File { path }
            | AgentContextItem::ActiveDoc { path, .. }
            | AgentContextItem::Selection { path, .. }
            | AgentContextItem::HtmlBlock { path, .. } => path.trim(),
        };
        push_unique_path(&mut paths, raw);
    }
    (!paths.is_empty()).then_some(paths)
}

fn normalize_tool_summary(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| truncate_preview(trimmed, 240))
}

fn extract_json_summary(val: Option<&serde_json::Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        return normalize_tool_summary(s);
    }
    if v.is_object() {
        if let Some(msg) = json_str_any(v, &["message", "text", "summary"])
            .or_else(|| v.get("content").and_then(|c| json_str(c, "text")))
        {
            if let Some(norm) = normalize_tool_summary(msg) {
                return Some(norm);
            }
        }
    }
    if let Some(arr) = v.as_array() {
        let parts: Vec<&str> = arr
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .or_else(|| json_str_any(item, &["text", "message"]))
                    .or_else(|| item.get("content").and_then(|c| json_str(c, "text")))
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if !parts.is_empty() {
            return normalize_tool_summary(&parts.join("\n"));
        }
    }
    None
}

#[derive(Debug, Default)]
struct PendingToolFileTouches {
    by_call_id: HashMap<String, Vec<(String, String)>>,
    kind_by_call_id: HashMap<String, String>,
    attributed_writes: Vec<String>,
}

impl PendingToolFileTouches {
    fn record_kind(&mut self, call_id: &str, kind: &str) {
        self.kind_by_call_id
            .insert(call_id.to_string(), kind.to_string());
    }

    fn get_kind(&self, call_id: &str) -> Option<&str> {
        self.kind_by_call_id.get(call_id).map(String::as_str)
    }

    fn record_candidate_write(&mut self, path: &str) {
        push_unique_path(&mut self.attributed_writes, path);
    }

    fn drain_attributed_writes(&mut self) -> Vec<String> {
        std::mem::take(&mut self.attributed_writes)
    }

    fn defer_write(&mut self, call_id: &str, path: String, kind: String) {
        if path.trim().is_empty() {
            return;
        }
        // Record candidate write targets immediately for end-of-turn disk snapshot
        // comparison so newly created files are still attributed and revertible if
        // the turn is cancelled or the tool fails mid-write before its result arrives.
        self.record_candidate_write(&path);
        let list = self.by_call_id.entry(call_id.to_string()).or_default();
        if !list.iter().any(|(p, k)| p == &path && k == &kind) {
            list.push((path, kind));
        }
    }

    fn resolve(&mut self, call_id: &str, ok: bool, turn_id: &str) -> Vec<UnifiedAgentEvent> {
        self.kind_by_call_id.remove(call_id);
        let pending = self.by_call_id.remove(call_id).unwrap_or_default();
        if !ok {
            return Vec::new();
        }
        pending
            .into_iter()
            .map(|(path, kind)| UnifiedAgentEvent::FileTouched {
                turn_id: turn_id.to_string(),
                path,
                kind,
            })
            .collect()
    }
}

#[derive(Debug, Default)]
struct TurnStreamTracker {
    saw_non_empty_text: bool,
    saw_non_read_file_touch: bool,
    saw_failed_tool: bool,
    last_failed_tool_summary: Option<String>,
    saw_meaningful_output: bool,
    attributed_writes: Vec<String>,
}

impl TurnStreamTracker {
    fn record_attributed_write(&mut self, path: &str) {
        push_unique_path(&mut self.attributed_writes, path);
    }

    fn extend_attributed_writes(&mut self, paths: impl IntoIterator<Item = String>) {
        for path in paths {
            self.record_attributed_write(&path);
        }
    }

    fn take_attributed_writes(&mut self) -> Vec<String> {
        std::mem::take(&mut self.attributed_writes)
    }

    fn observe(&mut self, ev: &UnifiedAgentEvent) {
        match ev {
            UnifiedAgentEvent::TextDelta { text, .. } if !text.trim().is_empty() => {
                self.saw_non_empty_text = true;
                self.saw_meaningful_output = true;
            }
            UnifiedAgentEvent::ThinkingDelta { text, .. } if !text.trim().is_empty() => {
                self.saw_meaningful_output = true;
            }
            UnifiedAgentEvent::ToolCallStart { .. } => {
                self.saw_meaningful_output = true;
            }
            UnifiedAgentEvent::FileTouched { path, kind, .. } => {
                self.saw_meaningful_output = true;
                if kind != "read" {
                    self.saw_non_read_file_touch = true;
                    self.record_attributed_write(path);
                }
            }
            UnifiedAgentEvent::ToolCallEnd {
                ok: false, summary, ..
            } => {
                self.saw_failed_tool = true;
                if let Some(s) = summary.as_deref().and_then(normalize_tool_summary) {
                    self.last_failed_tool_summary = Some(s);
                }
            }
            _ => {}
        }
    }

    fn silent_failure_message(&self) -> Option<String> {
        if !self.saw_non_empty_text && !self.saw_non_read_file_touch && self.saw_failed_tool {
            Some(self.last_failed_tool_summary.clone().unwrap_or_else(|| {
                "工具调用失败或被拒绝，本轮未产生回复".to_string()
            }))
        } else {
            None
        }
    }
}

fn finalize_turn_outcome(outcome: TurnOutcome, diffs_empty: bool) -> TurnOutcome {
    match outcome {
        TurnOutcome::Complete {
            silent_failure_hint: Some(message),
            ..
        } if diffs_empty => TurnOutcome::Error {
            code: "TOOL_DENIED_OR_ABORTED".to_string(),
            message,
            recoverable: true,
        },
        other => other,
    }
}

fn is_explicit_stale_session_code(code: &str) -> bool {
    matches!(
        code,
        "TIVANO_SESSION_EXPIRED" | "TIVANO_SESSION_NOT_FOUND" | "TIVANO_INVALID_SESSION"
    )
}

fn has_non_retryable_error_signal(code: &str, combined_lower: &str) -> bool {
    if matches!(
        code,
        "TIVANO_APP_UNAVAILABLE" | "TIVANO_MODEL_UNAVAILABLE" | "CANCELLED"
            | "SESSION_CLOSED" | "EXECUTABLE_NOT_FOUND" | "OUTPUT_LINE_TOO_LARGE"
            | "ACP_PIPE_CLOSED" | "ACP_ENDED" | "ACP_TIMEOUT"
    ) {
        return true;
    }
    const NON_RETRYABLE_MARKERS: &[&str] = &[
        "unauthorized", "authentication", "invalid api key", "api_key", "api key",
        "not logged in", "please log in", "rate limit", "rate_limit", "too many requests",
        "429", "quota", "insufficient_quota", "billing", "credit balance",
        "model not found", "model_unavailable", "app_unavailable", "connection refused",
        "econnrefused", "network error", "dns error", "timed out", "timeout",
    ];
    NON_RETRYABLE_MARKERS.iter().any(|m| combined_lower.contains(m))
}

fn has_stale_session_signal(code: &str, combined_lower: &str) -> bool {
    if is_explicit_stale_session_code(code) {
        return true;
    }
    const STALE_PHRASES: &[&str] = &[
        "no conversation found", "session_expired", "session expired", "session not found",
        "unknown session", "invalid session", "stale session", "thread not found",
        "unknown thread", "invalid thread", "conversation not found", "unknown conversation",
        "failed to resume", "cannot resume", "unable to resume", "could not resume",
        "unable to load session", "failed to load session",
    ];
    if STALE_PHRASES.iter().any(|p| combined_lower.contains(p)) {
        return true;
    }
    const HANDLE_WORDS: &[&str] = &["session", "conversation", "thread", "resume"];
    const MISSING_WORDS: &[&str] = &[
        "not found", "expired", "invalid", "unknown", "missing",
        "does not exist", "no such", "closed",
    ];
    HANDLE_WORDS.iter().any(|w| combined_lower.contains(w))
        && MISSING_WORDS.iter().any(|w| combined_lower.contains(w))
}

fn is_retryable_resume_error(code: &str, message: &str, stderr_tail: &str) -> bool {
    if is_explicit_stale_session_code(code) {
        return true;
    }
    let combined_lower = format!("{message}\n{stderr_tail}").to_ascii_lowercase();
    if has_non_retryable_error_signal(code, &combined_lower) {
        return false;
    }
    has_stale_session_signal(code, &combined_lower) || code == "PROCESS_EXITED"
}

async fn clear_turn_cancel_flag(
    store: &Mutex<Option<Arc<AtomicBool>>>,
    flag: &Arc<AtomicBool>,
) {
    let mut guard = store.lock().await;
    if guard.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, flag)) {
        *guard = None;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingDeltaKind {
    Text,
    Thinking,
}

#[derive(Debug)]
struct PendingDelta {
    kind: PendingDeltaKind,
    turn_id: String,
    text: String,
    started_at: Instant,
}

impl PendingDelta {
    fn into_event(self) -> UnifiedAgentEvent {
        match self.kind {
            PendingDeltaKind::Text => UnifiedAgentEvent::TextDelta {
                turn_id: self.turn_id,
                text: self.text,
            },
            PendingDeltaKind::Thinking => UnifiedAgentEvent::ThinkingDelta {
                turn_id: self.turn_id,
                text: self.text,
            },
        }
    }
}

/// Coalesces consecutive same-turn `TextDelta` or `ThinkingDelta` events within a
/// short time window (16ms) to reduce Tauri IPC channel overhead while preserving
/// exact event ordering and final text content.
#[derive(Debug, Default)]
pub(crate) struct DeltaCoalescer {
    pending: Option<PendingDelta>,
}

impl DeltaCoalescer {
    fn push_with<F>(&mut self, ev: UnifiedAgentEvent, now: Instant, mut emit: F)
    where
        F: FnMut(UnifiedAgentEvent),
    {
        let (kind, turn_id, text) = match ev {
            UnifiedAgentEvent::TextDelta { turn_id, text } => {
                (PendingDeltaKind::Text, turn_id, text)
            }
            UnifiedAgentEvent::ThinkingDelta { turn_id, text } => {
                (PendingDeltaKind::Thinking, turn_id, text)
            }
            other => {
                self.flush_with(&mut emit);
                emit(other);
                return;
            }
        };

        if let Some(pending) = self.pending.as_mut() {
            if pending.kind == kind
                && pending.turn_id == turn_id
                && now.saturating_duration_since(pending.started_at) < DELTA_COALESCE_WINDOW
            {
                pending.text.push_str(&text);
                return;
            }
        }

        self.flush_with(&mut emit);
        self.pending = Some(PendingDelta {
            kind,
            turn_id,
            text,
            started_at: now,
        });
    }

    fn flush_with<F>(&mut self, mut emit: F)
    where
        F: FnMut(UnifiedAgentEvent),
    {
        if let Some(pending) = self.pending.take() {
            emit(pending.into_event());
        }
    }

    pub(crate) fn send(&mut self, ev: UnifiedAgentEvent, on_event: &Channel<UnifiedAgentEvent>) {
        self.push_with(ev, Instant::now(), |out| {
            let _ = on_event.send(out);
        });
    }

    pub(crate) fn flush(&mut self, on_event: &Channel<UnifiedAgentEvent>) {
        self.flush_with(|out| {
            let _ = on_event.send(out);
        });
    }

    fn remaining_wait_at(&self, now: Instant) -> Option<Duration> {
        let pending = self.pending.as_ref()?;
        let elapsed = now.saturating_duration_since(pending.started_at);
        Some(DELTA_COALESCE_WINDOW.saturating_sub(elapsed))
    }

    fn remaining_wait(&self) -> Option<Duration> {
        self.remaining_wait_at(Instant::now())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ReadLineOutcome {
    Line(String),
    Oversized { max_bytes: usize },
    Eof,
}

fn format_oversized_line_message(max_bytes: usize) -> String {
    if max_bytes >= 1024 * 1024 && max_bytes % (1024 * 1024) == 0 {
        format!(
            "Agent output line exceeded the {} MiB limit and was discarded",
            max_bytes / (1024 * 1024)
        )
    } else {
        format!("Agent output line exceeded the {max_bytes}-byte limit and was discarded")
    }
}

struct BoundedLineReader<R> {
    reader: R,
    max_line_bytes: usize,
    buf: Vec<u8>,
    discarding_oversized: bool,
}

impl<R: AsyncBufRead + Unpin> BoundedLineReader<R> {
    fn new(reader: R) -> Self {
        Self::with_max_bytes(reader, MAX_STDOUT_LINE_BYTES)
    }

    fn with_max_bytes(reader: R, max_line_bytes: usize) -> Self {
        Self {
            reader,
            max_line_bytes,
            buf: Vec::new(),
            discarding_oversized: false,
        }
    }

    fn into_inner(self) -> R {
        self.reader
    }

    fn clear_buf(&mut self) {
        if self.buf.capacity() > LINE_BUFFER_RETAIN_CAP {
            self.buf = Vec::new();
        } else {
            self.buf.clear();
        }
    }

    fn take_decoded_buf(&mut self) -> String {
        let s = String::from_utf8_lossy(&self.buf).into_owned();
        self.clear_buf();
        s
    }

    /// Reads the next `\n`-delimited line (stripping trailing `\n` and optional `\r`),
    /// decoding invalid UTF-8 lossily and capping line length at `max_line_bytes`.
    ///
    /// Cancel-safe across `tokio::time::timeout`: partial bytes and discard state
    /// are stored on `self` rather than in stack locals.
    async fn next_line(&mut self) -> ReadLineOutcome {
        let hard_limit = self.max_line_bytes.saturating_add(2);
        loop {
            if self.discarding_oversized {
                let available = match self.reader.fill_buf().await {
                    Ok([]) | Err(_) => {
                        self.discarding_oversized = false;
                        return ReadLineOutcome::Oversized {
                            max_bytes: self.max_line_bytes,
                        };
                    }
                    Ok(chunk) => chunk,
                };
                if let Some(pos) = memchr::memchr(b'\n', available) {
                    self.reader.consume(pos + 1);
                    self.discarding_oversized = false;
                    return ReadLineOutcome::Oversized {
                        max_bytes: self.max_line_bytes,
                    };
                }
                let len = available.len();
                self.reader.consume(len);
                continue;
            }

            let remaining = hard_limit.saturating_sub(self.buf.len());
            if remaining == 0 {
                self.clear_buf();
                self.discarding_oversized = true;
                continue;
            }

            let read_res = (&mut self.reader)
                .take(remaining as u64)
                .read_until(b'\n', &mut self.buf)
                .await;

            match read_res {
                Ok(0) => {
                    if self.buf.is_empty() {
                        return ReadLineOutcome::Eof;
                    }
                    if self.buf.len() > self.max_line_bytes {
                        self.clear_buf();
                        return ReadLineOutcome::Oversized {
                            max_bytes: self.max_line_bytes,
                        };
                    }
                    return ReadLineOutcome::Line(self.take_decoded_buf());
                }
                Ok(_) => {
                    if self.buf.ends_with(b"\n") {
                        self.buf.pop();
                        if self.buf.ends_with(b"\r") {
                            self.buf.pop();
                        }
                        if self.buf.len() > self.max_line_bytes {
                            self.clear_buf();
                            return ReadLineOutcome::Oversized {
                                max_bytes: self.max_line_bytes,
                            };
                        }
                        return ReadLineOutcome::Line(self.take_decoded_buf());
                    }
                    if self.buf.len() >= hard_limit {
                        self.clear_buf();
                        self.discarding_oversized = true;
                        continue;
                    }
                }
                Err(_) => {
                    self.clear_buf();
                    return ReadLineOutcome::Eof;
                }
            }
        }
    }
}

async fn read_next_line_with_coalescer<R: AsyncBufRead + Unpin>(
    reader: &mut BoundedLineReader<R>,
    coalescer: &mut DeltaCoalescer,
    on_event: Option<&Channel<UnifiedAgentEvent>>,
) -> ReadLineOutcome {
    let flush = |coalescer: &mut DeltaCoalescer| {
        if let Some(ch) = on_event {
            coalescer.flush(ch);
        } else {
            coalescer.flush_with(|_| {});
        }
    };
    loop {
        if let Some(wait) = coalescer.remaining_wait() {
            if wait.is_zero() {
                flush(coalescer);
                continue;
            }
            match tokio::time::timeout(wait, reader.next_line()).await {
                Ok(ReadLineOutcome::Line(line)) => return ReadLineOutcome::Line(line),
                Ok(ReadLineOutcome::Oversized { max_bytes }) => {
                    flush(coalescer);
                    return ReadLineOutcome::Oversized { max_bytes };
                }
                Ok(ReadLineOutcome::Eof) => {
                    flush(coalescer);
                    return ReadLineOutcome::Eof;
                }
                Err(_) => {
                    flush(coalescer);
                    continue;
                }
            }
        } else {
            return reader.next_line().await;
        }
    }
}

async fn bind_external_session_id(
    store: &Mutex<Option<String>>,
    session_id: &str,
    provider_id: &str,
    candidate: Option<String>,
    force_emit: bool,
    on_event: &Channel<UnifiedAgentEvent>,
    coalescer: Option<&mut DeltaCoalescer>,
) {
    let Some(ext_sid) = normalize_optional_string(candidate) else {
        return;
    };
    if validate_cli_arg_value("external_session_id", &ext_sid).is_err() {
        log::warn!("Ignoring unsafe external session ID from provider '{provider_id}'");
        return;
    }
    let should_emit = {
        let mut guard = store.lock().await;
        if force_emit || guard.as_deref() != Some(ext_sid.as_str()) {
            *guard = Some(ext_sid.clone());
            true
        } else {
            false
        }
    };
    if !should_emit {
        return;
    }
    let ev = UnifiedAgentEvent::ExternalSessionBound {
        session_id: session_id.to_string(),
        provider_id: provider_id.to_string(),
        external_session_id: ext_sid,
    };
    if let Some(c) = coalescer {
        c.send(ev, on_event);
    } else {
        let _ = on_event.send(ev);
    }
}

async fn clear_external_session_id(
    store: &Mutex<Option<String>>,
    session_id: &str,
    provider_id: &str,
    reason: Option<String>,
    on_event: &Channel<UnifiedAgentEvent>,
) {
    let mut guard = store.lock().await;
    if guard.is_some() {
        *guard = None;
        let _ = on_event.send(UnifiedAgentEvent::ExternalSessionCleared {
            session_id: session_id.to_string(),
            provider_id: provider_id.to_string(),
            reason,
        });
    }
}

// ---------------------------------------------------------------------------
// Shared Subprocess Turn Engine (Claude Code, Codex, Agy, pi, Tivano)
// ---------------------------------------------------------------------------

struct PreparedCommand {
    cmd: Command,
    stdin_payload: Option<String>,
}

#[derive(Default)]
struct ParsedLine {
    events: Vec<UnifiedAgentEvent>,
    bound_session_id: Option<(String, bool)>,
    attributed_writes: Vec<String>,
}

#[async_trait]
trait CliTurnProtocol: Send + Sync + 'static {
    type PreparedTurn: Send + Sync + 'static;
    type AttemptState: Default + Send;

    fn provider_id(&self) -> &'static str;
    fn log_name(&self) -> &'static str;
    fn error_name(&self) -> &'static str;

    fn turn_in_progress_message(&self) -> String {
        format!("A {} turn is still running in this session", self.log_name())
    }

    fn cancel_signal(&self) -> (ProcessSignal, Duration) {
        (ProcessSignal::Term, TERM_GRACE_TIMEOUT)
    }

    fn requires_explicit_complete(&self) -> bool {
        false
    }

    fn post_terminal_timeout(&self) -> Duration {
        POST_TERMINAL_TIMEOUT
    }

    async fn prepare_turn(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        surface: Option<&str>,
    ) -> Result<Self::PreparedTurn, (&'static str, &'static str)>;

    #[allow(clippy::too_many_arguments)]
    fn build_attempt_command(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        model: Option<&str>,
        resume_sid: Option<&str>,
        surface: Option<&str>,
        prompt: &str,
        context: &[AgentContextItem],
        handoff: Option<&str>,
        prepared: &Self::PreparedTurn,
    ) -> PreparedCommand;

    fn parse_line(
        &self,
        line: &str,
        turn_id: &str,
        attempt_used_resume: Option<&str>,
        state: &mut Self::AttemptState,
    ) -> ParsedLine;
}

struct SpawnedAttempt {
    stdout: Option<tokio::process::ChildStdout>,
    stderr: JoinHandle<String>,
}

pub(crate) struct TurnBusyGuard {
    turn_busy: Arc<AtomicBool>,
    notify: Option<Arc<Notify>>,
    armed: bool,
}

impl TurnBusyGuard {
    fn new(turn_busy: Arc<AtomicBool>, notify: Option<Arc<Notify>>) -> Self {
        Self { turn_busy, notify, armed: true }
    }

    pub(crate) fn disarm(&mut self) {
        self.armed = false;
    }

    pub(crate) fn release(&mut self) {
        if self.armed {
            self.armed = false;
            self.turn_busy.store(false, Ordering::SeqCst);
            if let Some(ref n) = self.notify {
                n.notify_waiters();
            }
        }
    }
}

impl Drop for TurnBusyGuard {
    fn drop(&mut self) {
        self.release();
    }
}

pub(crate) fn acquire_turn_slot(
    closed: &AtomicBool,
    turn_busy: &Arc<AtomicBool>,
    notify: Option<Arc<Notify>>,
    busy_message: &str,
) -> Result<TurnBusyGuard, CommandError> {
    if closed.load(Ordering::SeqCst) {
        return Err(CommandError::new("SESSION_CLOSED", "Agent session has been stopped"));
    }
    if turn_busy.swap(true, Ordering::SeqCst) {
        return Err(CommandError::new("TURN_IN_PROGRESS", busy_message));
    }
    let guard = TurnBusyGuard::new(Arc::clone(turn_busy), notify);
    if closed.load(Ordering::SeqCst) {
        return Err(CommandError::new("SESSION_CLOSED", "Agent session has been stopped"));
    }
    Ok(guard)
}

async fn spawn_attempt_child(
    mut prepared_cmd: PreparedCommand,
    active_child: &Mutex<Option<Child>>,
    cancel_lock: &Mutex<()>,
    cancel_signal: ProcessSignal,
    cancel_grace: Duration,
    is_cancelled: &(impl Fn() -> bool + Sync),
) -> Result<Option<SpawnedAttempt>, CommandError> {
    let mut child = spawn_with_process_group(&mut prepared_cmd.cmd)?;
    let stdin = if prepared_cmd.stdin_payload.is_some() {
        child.stdin.take()
    } else {
        None
    };
    let stdout = child.stdout.take();
    let stderr = spawn_stderr_drain(child.stderr.take());

    {
        let mut child_guard = active_child.lock().await;
        if is_cancelled() {
            drop(child_guard);
            drop(stdin);
            if let Some(out) = stdout {
                let _ = spawn_stdout_drain(out);
            }
            let _cancel_guard = cancel_lock.lock().await;
            signal_child_process_group(&mut child, cancel_signal, cancel_grace).await;
            return Ok(None);
        }
        *child_guard = Some(child);
    }

    if let (Some(mut child_stdin), Some(payload)) = (stdin, prepared_cmd.stdin_payload) {
        let bytes = payload.into_bytes();
        tokio::spawn(async move {
            let _ = child_stdin.write_all(&bytes).await;
            let _ = child_stdin.shutdown().await;
        });
    }

    Ok(Some(SpawnedAttempt { stdout, stderr }))
}

struct SubprocessTurnSession<P: CliTurnProtocol> {
    protocol: Arc<P>,
    session_id: String,
    vault_root: PathBuf,
    executable: PathBuf,
    permission_mode: AgentPermissionMode,
    model: Option<String>,
    external_session_id: Arc<Mutex<Option<String>>>,
    active_child: Arc<Mutex<Option<Child>>>,
    active_turn_cancelled: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cancel_lock: Arc<Mutex<()>>,
    turn_busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

impl<P: CliTurnProtocol> SubprocessTurnSession<P> {
    fn new(
        protocol: Arc<P>,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Self, CommandError> {
        let model = validate_optional_cli_arg("model", config.model)?;
        let resume_sid = validate_optional_cli_arg("resume_session_id", config.resume_session_id)?;
        Ok(Self {
            protocol,
            session_id,
            vault_root,
            executable,
            permission_mode: config.permission_mode,
            model,
            external_session_id: Arc::new(Mutex::new(resume_sid)),
            active_child: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            cancel_lock: Arc::new(Mutex::new(())),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        })
    }
}

#[async_trait]
impl<P: CliTurnProtocol> AgentSessionHandle for SubprocessTurnSession<P> {
    fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    async fn send_turn(
        &self,
        req: TurnRequest,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnCompletion>,
    ) -> Result<(), CommandError> {
        let mut busy_guard = acquire_turn_slot(
            &self.closed,
            &self.turn_busy,
            None,
            &self.protocol.turn_in_progress_message(),
        )?;

        let TurnRequest {
            snapshot_store: _,
            turn_id,
            prompt,
            context,
            handoff,
            fallback_handoff,
            surface,
        } = req;
        let model = self.model.clone();

        let turn_cancelled = Arc::new(AtomicBool::new(false));
        *self.active_turn_cancelled.lock().await = Some(turn_cancelled.clone());

        let joined_path = build_joined_path_env().await;
        let prepared = match self
            .protocol
            .prepare_turn(
                &self.executable,
                &self.vault_root,
                &joined_path,
                self.permission_mode,
                surface.as_deref(),
            )
            .await
        {
            Ok(p) => p,
            Err((code, msg)) => {
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                busy_guard.release();
                let _ = completion_tx.send(TurnCompletion::without_writes(TurnOutcome::Error {
                    code: code.to_string(),
                    message: msg.to_string(),
                    recoverable: true,
                }));
                return Ok(());
            }
        };

        let closed_ref = &self.closed;
        let is_cancelled_sync = || {
            turn_cancelled.load(Ordering::SeqCst) || closed_ref.load(Ordering::SeqCst)
        };
        if is_cancelled_sync() {
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
            busy_guard.release();
            let _ = completion_tx.send(TurnCompletion::without_writes(TurnOutcome::Cancelled));
            return Ok(());
        }

        let used_resume = self
            .external_session_id
            .lock()
            .await
            .clone()
            .filter(|sid| validate_cli_arg_value("resume_session_id", sid).is_ok());

        let initial_cmd = self.protocol.build_attempt_command(
            &self.executable,
            &self.vault_root,
            &joined_path,
            self.permission_mode,
            model.as_deref(),
            used_resume.as_deref(),
            surface.as_deref(),
            &prompt,
            &context,
            handoff.as_deref(),
            &prepared,
        );

        let (cancel_sig, cancel_grace) = self.protocol.cancel_signal();
        let initial_attempt = match spawn_attempt_child(
            initial_cmd,
            &self.active_child,
            &self.cancel_lock,
            cancel_sig,
            cancel_grace,
            &is_cancelled_sync,
        )
        .await
        {
            Ok(Some(attempt)) => attempt,
            Ok(None) => {
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                busy_guard.release();
                let _ = completion_tx.send(TurnCompletion::without_writes(TurnOutcome::Cancelled));
                return Ok(());
            }
            Err(err) => {
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                return Err(err);
            }
        };

        let protocol = self.protocol.clone();
        let session_id = self.session_id.clone();
        let active_child = self.active_child.clone();
        let active_turn_cancelled = self.active_turn_cancelled.clone();
        let cancel_lock = self.cancel_lock.clone();
        let closed = self.closed.clone();
        let ext_sid_store = self.external_session_id.clone();
        let executable = self.executable.clone();
        let vault_root = self.vault_root.clone();
        let permission_mode = self.permission_mode;

        tokio::spawn(async move {
            let mut busy_guard = busy_guard;
            let mut completion_tx = Some(completion_tx);
            let mut attempt_stdout = initial_attempt.stdout;
            let mut attempt_stderr = initial_attempt.stderr;
            let mut attempt_used_resume = used_resume;
            let mut retried_without_resume = false;
            let mut turn_attributed_writes: Vec<String> = Vec::new();
            let is_cancelled = || {
                turn_cancelled.load(Ordering::SeqCst) || closed.load(Ordering::SeqCst)
            };

            loop {
                let mut saw_complete = false;
                let mut complete_usage: Option<TurnUsage> = None;
                let mut stream_error: Option<(String, String, bool)> = None;
                let mut parse_state = P::AttemptState::default();
                let mut tracker = TurnStreamTracker::default();

                if let Some(out) = attempt_stdout.take() {
                    let mut reader = BoundedLineReader::new(BufReader::new(out));
                    let mut coalescer = DeltaCoalescer::default();
                    let mut hit_eof = false;

                    loop {
                        match read_next_line_with_coalescer(
                            &mut reader,
                            &mut coalescer,
                            Some(&on_event),
                        )
                        .await
                        {
                            ReadLineOutcome::Eof => {
                                hit_eof = true;
                                break;
                            }
                            ReadLineOutcome::Oversized { max_bytes } => {
                                let msg = format_oversized_line_message(max_bytes);
                                log::warn!(
                                    "{} output line exceeded limit (turn={turn_id}): {msg}",
                                    protocol.log_name()
                                );
                                stream_error =
                                    Some(("OUTPUT_LINE_TOO_LARGE".to_string(), msg, true));
                                break;
                            }
                            ReadLineOutcome::Line(line) => {
                                let parsed = protocol.parse_line(
                                    &line,
                                    &turn_id,
                                    attempt_used_resume.as_deref(),
                                    &mut parse_state,
                                );
                                tracker.extend_attributed_writes(parsed.attributed_writes);
                                if let Some((sid, force_emit)) = parsed.bound_session_id {
                                    bind_external_session_id(
                                        &ext_sid_store,
                                        &session_id,
                                        protocol.provider_id(),
                                        Some(sid),
                                        force_emit,
                                        &on_event,
                                        Some(&mut coalescer),
                                    )
                                    .await;
                                }
                                for ev in parsed.events {
                                    match ev {
                                        UnifiedAgentEvent::TurnComplete { usage, .. } => {
                                            coalescer.flush(&on_event);
                                            saw_complete = true;
                                            complete_usage = usage;
                                        }
                                        UnifiedAgentEvent::TurnError {
                                            code,
                                            message,
                                            recoverable,
                                            ..
                                        } => {
                                            coalescer.flush(&on_event);
                                            log::warn!(
                                                "{} turn error (turn={turn_id}, code={code})",
                                                protocol.log_name()
                                            );
                                            stream_error = Some((code, message, recoverable));
                                        }
                                        other => {
                                            tracker.observe(&other);
                                            coalescer.send(other, &on_event);
                                        }
                                    }
                                }
                                if saw_complete || stream_error.is_some() {
                                    break;
                                }
                            }
                        }
                    }

                    coalescer.flush(&on_event);
                    // Keep draining remaining stdout to EOF in the background so the
                    // child never blocks on a full pipe or dies with SIGPIPE before exiting.
                    if !hit_eof {
                        let _ = spawn_stdout_drain(reader.into_inner());
                    }
                }

                let post_terminal_timeout = protocol.post_terminal_timeout();
                let child_exit = if let Some(mut c) = active_child.lock().await.take() {
                    reap_child_bounded(
                        &mut c,
                        post_terminal_timeout,
                        cancel_sig,
                        cancel_grace,
                        &is_cancelled,
                    )
                    .await
                } else if is_cancelled() {
                    ChildExit::Cancelled
                } else {
                    ChildExit::Exited(false)
                };
                let ok = matches!(child_exit, ChildExit::Exited(true));
                let exit_timed_out = matches!(child_exit, ChildExit::TimedOut);
                if exit_timed_out {
                    log::warn!(
                        "{} process did not exit within the post-terminal grace period; terminated (turn={turn_id}, done={saw_complete})",
                        protocol.log_name()
                    );
                }
                let (stderr_tail, stderr_timed_out) =
                    collect_stderr_bounded(&mut attempt_stderr, post_terminal_timeout).await;
                if stderr_timed_out {
                    log::warn!(
                        "{} stderr did not close within the post-terminal grace period; continuing drain in background (turn={turn_id}, done={saw_complete})",
                        protocol.log_name()
                    );
                }
                for path in tracker.take_attributed_writes() {
                    push_unique_path(&mut turn_attributed_writes, &path);
                }
                let cancelled = is_cancelled() || matches!(child_exit, ChildExit::Cancelled);

                let err_name = protocol.error_name();
                let incomplete_failure = if protocol.requires_explicit_complete() {
                    !saw_complete
                } else {
                    !saw_complete && (!ok || !tracker.saw_meaningful_output)
                };

                let failed_code_msg: Option<(String, String, bool)> =
                    if let Some(err) = stream_error {
                        Some(err)
                    } else if saw_complete && !ok && !exit_timed_out {
                        let msg = if stderr_tail.is_empty() {
                            format!(
                                "{err_name} process exited with a failure status after finishing the turn"
                            )
                        } else {
                            format!("{err_name} exited with error: {stderr_tail}")
                        };
                        Some(("PROCESS_EXITED".to_string(), msg, true))
                    } else if incomplete_failure {
                        let msg = if exit_timed_out {
                            format!(
                                "{err_name} process did not exit after closing its output stream; the process was stopped"
                            )
                        } else if stderr_tail.is_empty() {
                            format!("{err_name} process exited before turn completion")
                        } else {
                            format!("{err_name} exited with error: {stderr_tail}")
                        };
                        Some(("PROCESS_EXITED".to_string(), msg, true))
                    } else {
                        None
                    };

                if !cancelled
                    && !saw_complete
                    && attempt_used_resume.is_some()
                    && !retried_without_resume
                    && !tracker.saw_meaningful_output
                {
                    if let Some((ref err_code, ref err_msg, _)) = failed_code_msg {
                        if is_retryable_resume_error(err_code, err_msg, &stderr_tail) {
                            retried_without_resume = true;
                            attempt_used_resume = None;
                            clear_external_session_id(
                                &ext_sid_store,
                                &session_id,
                                protocol.provider_id(),
                                Some("resume_failed_retrying".to_string()),
                                &on_event,
                            )
                            .await;
                            if !is_cancelled() {
                                let retry_handoff = resolve_handoff(
                                    handoff.as_deref(),
                                    fallback_handoff.as_deref(),
                                );
                                let retry_cmd = protocol.build_attempt_command(
                                    &executable,
                                    &vault_root,
                                    &joined_path,
                                    permission_mode,
                                    model.as_deref(),
                                    None,
                                    surface.as_deref(),
                                    &prompt,
                                    &context,
                                    retry_handoff,
                                    &prepared,
                                );
                                match spawn_attempt_child(
                                    retry_cmd,
                                    &active_child,
                                    &cancel_lock,
                                    cancel_sig,
                                    cancel_grace,
                                    &is_cancelled,
                                )
                                .await
                                {
                                    Ok(Some(retry_attempt)) => {
                                        attempt_stdout = retry_attempt.stdout;
                                        attempt_stderr = retry_attempt.stderr;
                                        continue;
                                    }
                                    Ok(None) => {}
                                    Err(err) => {
                                        clear_turn_cancel_flag(&active_turn_cancelled, &turn_cancelled).await;
                                        busy_guard.release();
                                        if let Some(tx) = completion_tx.take() {
                                            let _ = tx.send(TurnCompletion::new(
                                                TurnOutcome::Error {
                                                    code: err.code,
                                                    message: err.message,
                                                    recoverable: true,
                                                },
                                                turn_attributed_writes,
                                            ));
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }

                let outcome = if cancelled || is_cancelled() {
                    TurnOutcome::Cancelled
                } else if let Some((code, message, recoverable)) = failed_code_msg {
                    if code == "PROCESS_EXITED" {
                        log::error!(
                            "{} process exited before turn completion (turn={turn_id}, code=PROCESS_EXITED)",
                            protocol.log_name()
                        );
                    }
                    TurnOutcome::Error { code, message, recoverable }
                } else {
                    TurnOutcome::Complete {
                        usage: complete_usage,
                        silent_failure_hint: tracker.silent_failure_message(),
                    }
                };

                clear_turn_cancel_flag(&active_turn_cancelled, &turn_cancelled).await;
                busy_guard.release();
                if let Some(tx) = completion_tx.take() {
                    let _ = tx.send(TurnCompletion::new(outcome, turn_attributed_writes));
                }
                break;
            }
        });

        Ok(())
    }

    async fn cancel_turn(&self) -> Result<(), CommandError> {
        if let Some(flag) = self.active_turn_cancelled.lock().await.as_ref() {
            flag.store(true, Ordering::SeqCst);
        }
        let _cancel_guard = self.cancel_lock.lock().await;
        if let Some(mut child) = self.active_child.lock().await.take() {
            let (sig, grace) = self.protocol.cancel_signal();
            signal_child_process_group(&mut child, sig, grace).await;
        }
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
// 1. Claude Code Adapter (`claude -p --output-format stream-json --verbose`)
// ---------------------------------------------------------------------------

struct ClaudeCodeAdapter;

struct ClaudeProtocol;

#[derive(Default)]
struct ClaudeAttemptState {
    pending_writes: PendingToolFileTouches,
    saw_stream_text: bool,
    saw_stream_thinking: bool,
    emitted_any_text: bool,
}

fn claude_fallback_models() -> Vec<ProviderModelInfo> {
    vec![
        ProviderModelInfo {
            id: "opus".to_string(),
            label: "opus".to_string(),
            provider_name: None,
            is_default: false,
        },
        ProviderModelInfo {
            id: "sonnet".to_string(),
            label: "sonnet".to_string(),
            provider_name: None,
            is_default: false,
        },
        ProviderModelInfo {
            id: "haiku".to_string(),
            label: "haiku".to_string(),
            provider_name: None,
            is_default: false,
        },
    ]
}

fn parse_claude_initialize_models(val: &serde_json::Value) -> Vec<ProviderModelInfo> {
    let Some(raw_models) = val
        .get("response")
        .and_then(|r| r.get("response"))
        .and_then(|r| json_array(r, "models"))
        .or_else(|| val.get("response").and_then(|r| json_array(r, "models")))
    else {
        return Vec::new();
    };
    let mut models = Vec::new();
    for item in raw_models {
        let Some(id) = json_non_empty(item, "value").or_else(|| json_non_empty(item, "id")) else {
            continue;
        };
        if id.eq_ignore_ascii_case("default") {
            continue;
        }
        let label = json_non_empty(item, "displayName")
            .or_else(|| json_non_empty(item, "label"))
            .or_else(|| json_non_empty(item, "name"))
            .unwrap_or(id)
            .to_string();
        let is_default = json_bool(item, "isDefault").unwrap_or(false);
        models.push(ProviderModelInfo {
            id: id.to_string(),
            label,
            provider_name: None,
            is_default,
        });
    }
    models
}

async fn probe_claude_models(executable: &Path) -> Vec<ProviderModelInfo> {
    let joined_path = build_joined_path_env().await;
    let mut cmd = Command::new(executable);
    cmd.env("PATH", joined_path)
        .env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_ENTRYPOINT")
        .args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let Ok(mut child) = spawn_with_process_group(&mut cmd) else {
        return claude_fallback_models();
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();

    let probed = match (stdin, stdout) {
        (Some(mut child_stdin), Some(child_stdout)) => {
            let exchange = async move {
                let init_req = "{\"type\":\"control_request\",\"request_id\":\"beread_init\",\"request\":{\"subtype\":\"initialize\"}}\n";
                if child_stdin.write_all(init_req.as_bytes()).await.is_err()
                    || child_stdin.flush().await.is_err()
                {
                    return None;
                }
                let mut reader = BoundedLineReader::new(BufReader::new(child_stdout));
                loop {
                    match reader.next_line().await {
                        ReadLineOutcome::Line(line) => {
                            let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                                continue;
                            };
                            if json_str(&val, "type") != Some("control_response") {
                                continue;
                            }
                            let resp = val.get("response");
                            if let Some(req_id) = resp.and_then(|r| json_str(r, "request_id")) {
                                if req_id != "beread_init" {
                                    continue;
                                }
                            }
                            if resp.and_then(|r| json_str(r, "subtype")) == Some("error") {
                                return None;
                            }
                            let models = parse_claude_initialize_models(&val);
                            return (!models.is_empty()).then_some(models);
                        }
                        ReadLineOutcome::Oversized { .. } => continue,
                        ReadLineOutcome::Eof => return None,
                    }
                }
            };
            tokio::time::timeout(Duration::from_millis(2500), exchange)
                .await
                .ok()
                .flatten()
        }
        _ => None,
    };

    signal_child_process_group(&mut child, ProcessSignal::Term, Duration::from_millis(500)).await;
    probed.unwrap_or_else(claude_fallback_models)
}

#[async_trait]
impl AgentAdapter for ClaudeCodeAdapter {
    fn id(&self) -> &'static str {
        "claude"
    }
    fn display_name(&self) -> &'static str {
        "Claude Code (CLI)"
    }
    fn binary_name(&self) -> &'static str {
        "claude"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::CliStreamJson,
            supports_resume: true,
            supports_permission_gate: false,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: true,
        }
    }
    async fn probe_models(&self, executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        Ok(probe_claude_models(executable).await)
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(SubprocessTurnSession::new(
            Arc::new(ClaudeProtocol),
            session_id,
            vault_root,
            executable,
            config,
        )?))
    }
}

fn extract_claude_tool_result_summary(
    content: Option<&serde_json::Value>,
    error: Option<&serde_json::Value>,
    is_err: bool,
) -> Option<String> {
    extract_json_summary(content).or_else(|| {
        if is_err {
            extract_json_summary(error)
        } else {
            None
        }
    })
}

fn classify_claude_file_touch(tool_name: &str) -> Option<&'static str> {
    match tool_name.to_ascii_lowercase().as_str() {
        "read" | "glob" | "grep" | "ls" | "notebookread" => Some("read"),
        "write" | "edit" | "multiedit" | "notebookedit" => Some("write"),
        _ => None,
    }
}

fn parse_claude_stream_line_with_state(
    val: &serde_json::Value,
    turn_id: &str,
    pending_writes: &mut PendingToolFileTouches,
) -> (Vec<UnifiedAgentEvent>, Option<String>) {
    let mut events = Vec::new();
    let mut captured_session_id = json_str(val, "session_id").map(ToOwned::to_owned);
    let kind = json_str(val, "type").unwrap_or("");

    match kind {
        "system" => {}
        "stream_event" => {
            if let Some(delta) = val
                .get("event")
                .filter(|ev| json_str(ev, "type") == Some("content_block_delta"))
                .and_then(|ev| ev.get("delta"))
            {
                match json_str(delta, "type").unwrap_or("") {
                    "text_delta" => {
                        if let Some(text) = json_non_empty(delta, "text") {
                            push_delta(&mut events, turn_id, false, text);
                        }
                    }
                    "thinking_delta" => {
                        if let Some(text) = json_str_any(delta, &["thinking", "text"]).filter(|s| !s.is_empty()) {
                            push_delta(&mut events, turn_id, true, text);
                        }
                    }
                    _ => {}
                }
            }
        }
        "assistant" => {
            if let Some(blocks) = val.get("message").and_then(|m| json_array(m, "content")) {
                for block in blocks {
                    match json_str(block, "type").unwrap_or("") {
                        "thinking" => {
                            if let Some(text) = json_str(block, "thinking") {
                                push_delta(&mut events, turn_id, true, text);
                            }
                        }
                        "text" => {
                            if let Some(text) = json_str(block, "text") {
                                push_delta(&mut events, turn_id, false, text);
                            }
                        }
                        "tool_use" => {
                            let call_id = json_str(block, "id").unwrap_or("call").to_string();
                            let tool_name = json_str(block, "name").unwrap_or("tool").to_string();
                            let input_val = block.get("input");
                            events.push(UnifiedAgentEvent::ToolCallStart {
                                turn_id: turn_id.to_string(),
                                call_id: call_id.clone(),
                                tool_name: tool_name.clone(),
                                input_preview: json_preview(input_val, 200),
                            });
                            if let (Some(touch_kind), Some(fp)) = (
                                classify_claude_file_touch(&tool_name),
                                input_val.and_then(|v| {
                                    json_str_any(v, &["file_path", "notebook_path", "path"])
                                }),
                            ) {
                                push_or_defer_file_touch(
                                    &mut events, pending_writes, turn_id, &call_id, fp.to_string(), touch_kind, true,
                                );
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        "user" => {
            if let Some(blocks) = val.get("message").and_then(|m| json_array(m, "content")) {
                for block in blocks {
                    if json_str(block, "type") == Some("tool_result") {
                        let call_id = json_str(block, "tool_use_id").unwrap_or("call").to_string();
                        let is_err = json_bool(block, "is_error").unwrap_or(false);
                        let ok = !is_err;
                        let summary = extract_claude_tool_result_summary(
                            block.get("content"), block.get("error"), is_err,
                        );
                        events.extend(pending_writes.resolve(&call_id, ok, turn_id));
                        events.push(UnifiedAgentEvent::ToolCallEnd {
                            turn_id: turn_id.to_string(),
                            call_id,
                            ok,
                            summary,
                        });
                    }
                }
            }
        }
        "result" => {
            let subtype = json_str(val, "subtype").unwrap_or("");
            let is_error = json_bool(val, "is_error").unwrap_or(false) || subtype.starts_with("error");

            if is_error {
                captured_session_id = None;
                let msg = json_non_empty(val, "result")
                    .or_else(|| json_array(val, "errors").and_then(|a| a.first()).and_then(|v| v.as_str()))
                    .or_else(|| json_str(val, "error"))
                    .unwrap_or("Claude CLI execution failed");
                push_turn_error(&mut events, turn_id, "CLAUDE_RESULT_ERROR", msg);
            } else {
                let usage = val.get("usage").map(|u| {
                    let base_in = json_u64_any(u, &["input_tokens"]);
                    let cache_read = json_u64_any(u, &["cache_read_input_tokens"]);
                    let cache_create = json_u64_any(u, &["cache_creation_input_tokens"]);
                    let input_tokens = match (base_in, cache_read, cache_create) {
                        (None, None, None) => None,
                        (b, r, c) => Some(
                            b.unwrap_or(0)
                                .saturating_add(r.unwrap_or(0))
                                .saturating_add(c.unwrap_or(0)),
                        ),
                    };
                    TurnUsage {
                        input_tokens,
                        output_tokens: json_u64_any(u, &["output_tokens"]),
                        cost_usd: val.get("total_cost_usd").and_then(|v| v.as_f64()),
                    }
                });
                events.push(UnifiedAgentEvent::TurnComplete { turn_id: turn_id.to_string(), usage });
            }
        }
        "error" => {
            let msg = val
                .get("error")
                .and_then(|e| json_str(e, "message"))
                .or_else(|| json_str(val, "message"))
                .unwrap_or("Claude CLI error");
            push_turn_error(&mut events, turn_id, "CLAUDE_ERROR", msg);
        }
        _ => {}
    }

    (events, captured_session_id)
}

#[allow(dead_code)]
pub fn parse_claude_stream_line(
    val: &serde_json::Value,
    turn_id: &str,
) -> (Vec<UnifiedAgentEvent>, Option<String>) {
    let mut pending_writes = PendingToolFileTouches::default();
    parse_claude_stream_line_with_state(val, turn_id, &mut pending_writes)
}

fn build_claude_command(
    exe: &Path,
    vault_root: &Path,
    path_env: &str,
    model_arg: Option<&str>,
    resume_arg: Option<&str>,
    permission_mode: AgentPermissionMode,
    instructions: &str,
    prompt_arg: &str,
) -> (Command, bool) {
    let pipe_via_stdin = prompt_arg.len() > CLAUDE_ARGV_PROMPT_LIMIT;
    let claude_perm_mode = match permission_mode {
        AgentPermissionMode::VaultOnly => "acceptEdits",
        AgentPermissionMode::FullAccess => "bypassPermissions",
    };
    let mut cmd = base_agent_command(
        exe,
        vault_root,
        path_env,
        if pipe_via_stdin { Stdio::piped() } else { Stdio::null() },
    );
    cmd.env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_ENTRYPOINT");
    cmd.args([
        "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
        "--permission-mode", claude_perm_mode, "--append-system-prompt", instructions,
    ]);
    if permission_mode == AgentPermissionMode::VaultOnly {
        cmd.args(["--disallowedTools", "Bash"]);
    }
    if let Some(m) = model_arg {
        cmd.args(["--model", m]);
    }
    if let Some(ext_sid) = resume_arg {
        cmd.args(["--resume", ext_sid]);
    }
    if !pipe_via_stdin {
        cmd.args(["--", prompt_arg]);
    }
    (cmd, pipe_via_stdin)
}

#[async_trait]
impl CliTurnProtocol for ClaudeProtocol {
    type PreparedTurn = String;
    type AttemptState = ClaudeAttemptState;

    fn provider_id(&self) -> &'static str { "claude" }
    fn log_name(&self) -> &'static str { "Claude" }
    fn error_name(&self) -> &'static str { "Claude Code" }
    fn requires_explicit_complete(&self) -> bool { true }

    async fn prepare_turn(
        &self,
        _executable: &Path,
        vault_root: &Path,
        _joined_path: &str,
        permission_mode: AgentPermissionMode,
        surface: Option<&str>,
    ) -> Result<Self::PreparedTurn, (&'static str, &'static str)> {
        Ok(build_beread_instructions(
            vault_root,
            surface,
            permission_mode,
        ))
    }

    fn build_attempt_command(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        model: Option<&str>,
        resume_sid: Option<&str>,
        _surface: Option<&str>,
        prompt: &str,
        context: &[AgentContextItem],
        handoff: Option<&str>,
        instructions: &Self::PreparedTurn,
    ) -> PreparedCommand {
        let full_prompt = format_turn_prompt(prompt, context, handoff);
        let (cmd, pipe_via_stdin) = build_claude_command(
            executable,
            vault_root,
            joined_path,
            model,
            resume_sid,
            permission_mode,
            instructions,
            &full_prompt,
        );
        PreparedCommand {
            cmd,
            stdin_payload: if pipe_via_stdin {
                Some(full_prompt)
            } else {
                None
            },
        }
    }

    fn parse_line(
        &self,
        line: &str,
        turn_id: &str,
        _attempt_used_resume: Option<&str>,
        state: &mut Self::AttemptState,
    ) -> ParsedLine {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
            return ParsedLine::default();
        };
        let line_kind = json_str(&val, "type");
        let is_stream_event = line_kind == Some("stream_event");
        let is_assistant_event = line_kind == Some("assistant");
        let is_result_event = line_kind == Some("result");

        let (assistant_has_text_block, assistant_has_thinking_block) = if is_assistant_event {
            val.get("message")
                .and_then(|m| json_array(m, "content"))
                .map(|blocks| {
                    let has_text = blocks.iter().any(|b| json_str(b, "type") == Some("text"));
                    let has_thinking = blocks.iter().any(|b| json_str(b, "type") == Some("thinking"));
                    (has_text, has_thinking)
                })
                .unwrap_or((false, false))
        } else {
            (false, false)
        };

        let (raw_events, sid) =
            parse_claude_stream_line_with_state(&val, turn_id, &mut state.pending_writes);
        let mut events = Vec::with_capacity(raw_events.len() + 1);
        for ev in raw_events {
            if is_stream_event {
                match &ev {
                    UnifiedAgentEvent::TextDelta { text, .. } => {
                        state.saw_stream_text = true;
                        if !text.is_empty() {
                            state.emitted_any_text = true;
                        }
                    }
                    UnifiedAgentEvent::ThinkingDelta { .. } => state.saw_stream_thinking = true,
                    _ => {}
                }
            } else if is_assistant_event {
                match &ev {
                    UnifiedAgentEvent::TextDelta { text, .. } => {
                        if state.saw_stream_text {
                            continue;
                        }
                        if !text.is_empty() {
                            state.emitted_any_text = true;
                        }
                    }
                    UnifiedAgentEvent::ThinkingDelta { .. } if state.saw_stream_thinking => {
                        continue
                    }
                    _ => {}
                }
            } else if is_result_event
                && matches!(&ev, UnifiedAgentEvent::TurnComplete { .. })
                && !state.emitted_any_text
            {
                if let Some(result_text) = json_non_empty(&val, "result") {
                    state.emitted_any_text = true;
                    push_delta(&mut events, turn_id, false, result_text);
                }
            }
            events.push(ev);
        }
        if is_assistant_event {
            if assistant_has_text_block {
                state.saw_stream_text = false;
            }
            if assistant_has_thinking_block {
                state.saw_stream_thinking = false;
            }
        }

        ParsedLine {
            events,
            bound_session_id: sid.map(|s| (s, false)),
            attributed_writes: state.pending_writes.drain_attributed_writes(),
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Codex Adapter (`codex exec --json`)
// ---------------------------------------------------------------------------

struct CodexAdapter;

struct CodexProtocol;

fn parse_codex_models_response(val: &serde_json::Value) -> Vec<ProviderModelInfo> {
    let Some(data) = val.get("result").and_then(|r| json_array(r, "data")) else {
        return Vec::new();
    };
    let mut models = Vec::new();
    for item in data {
        if json_bool(item, "hidden") == Some(true) {
            continue;
        }
        let Some(id) = json_non_empty(item, "id") else {
            continue;
        };
        let label = json_non_empty(item, "displayName")
            .or_else(|| json_non_empty(item, "name"))
            .unwrap_or(id)
            .to_string();
        let is_default = json_bool(item, "isDefault").unwrap_or(false);
        models.push(ProviderModelInfo {
            id: id.to_string(),
            label,
            provider_name: None,
            is_default,
        });
    }
    models
}

async fn probe_codex_models(executable: &Path) -> Vec<ProviderModelInfo> {
    let joined_path = build_joined_path_env().await;
    let mut cmd = Command::new(executable);
    cmd.env("PATH", joined_path)
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let Ok(mut child) = spawn_with_process_group(&mut cmd) else {
        return Vec::new();
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();

    let probed = match (stdin, stdout) {
        (Some(mut child_stdin), Some(child_stdout)) => {
            let exchange = async move {
                let init_req = concat!("{\"id\":1,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"beread\",\"version\":\"", env!("CARGO_PKG_VERSION"), "\"}}}\n");
                if child_stdin.write_all(init_req.as_bytes()).await.is_err()
                    || child_stdin.flush().await.is_err()
                {
                    return Vec::new();
                }
                let mut reader = BoundedLineReader::new(BufReader::new(child_stdout));
                let mut initialized = false;
                loop {
                    match reader.next_line().await {
                        ReadLineOutcome::Line(line) => {
                            let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                                continue;
                            };
                            if val.get("method").is_some() {
                                continue;
                            }
                            let resp_id = val.get("id").and_then(|v| v.as_u64());
                            if !initialized && resp_id == Some(1) {
                                if val.get("error").is_some_and(|e| !e.is_null()) {
                                    return Vec::new();
                                }
                                initialized = true;
                                let list_req = "{\"method\":\"initialized\",\"params\":{}}\n{\"id\":2,\"method\":\"model/list\",\"params\":{}}\n";
                                if child_stdin.write_all(list_req.as_bytes()).await.is_err()
                                    || child_stdin.flush().await.is_err()
                                {
                                    return Vec::new();
                                }
                            } else if initialized && resp_id == Some(2) {
                                if val.get("error").is_some_and(|e| !e.is_null()) {
                                    return Vec::new();
                                }
                                return parse_codex_models_response(&val);
                            }
                        }
                        ReadLineOutcome::Oversized { .. } => continue,
                        ReadLineOutcome::Eof => return Vec::new(),
                    }
                }
            };
            tokio::time::timeout(Duration::from_secs(3), exchange)
                .await
                .unwrap_or_default()
        }
        _ => Vec::new(),
    };

    signal_child_process_group(&mut child, ProcessSignal::Term, Duration::from_millis(500)).await;
    probed
}

#[async_trait]
impl AgentAdapter for CodexAdapter {
    fn id(&self) -> &'static str {
        "codex"
    }
    fn display_name(&self) -> &'static str {
        "Codex (CLI)"
    }
    fn binary_name(&self) -> &'static str {
        "codex"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::CliStreamJson,
            supports_resume: true,
            supports_permission_gate: false,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: false,
        }
    }
    async fn probe_models(&self, executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        Ok(probe_codex_models(executable).await)
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(SubprocessTurnSession::new(
            Arc::new(CodexProtocol),
            session_id,
            vault_root,
            executable,
            config,
        )?))
    }
}

#[derive(Default)]
struct CodexParseState {
    item_texts: HashMap<String, String>,
    item_reasoning: HashMap<String, String>,
    started_calls: HashSet<String>,
    attributed_writes: Vec<String>,
}

impl CodexParseState {
    fn record_attributed_write(&mut self, path: &str) {
        push_unique_path(&mut self.attributed_writes, path);
    }

    fn drain_attributed_writes(&mut self) -> Vec<String> {
        std::mem::take(&mut self.attributed_writes)
    }
}

fn diff_incremental_text(cache: &mut HashMap<String, String>, item_id: &str, full_text: &str) -> String {
    if full_text.is_empty() {
        return String::new();
    }
    if let Some(prev) = cache.get(item_id) {
        if prev == full_text {
            return String::new();
        }
        if let Some(delta) = full_text.strip_prefix(prev.as_str()) {
            let owned = delta.to_string();
            cache.insert(item_id.to_string(), full_text.to_string());
            return owned;
        }
        let common_byte_len: usize = prev
            .chars()
            .zip(full_text.chars())
            .take_while(|(a, b)| a == b)
            .map(|(c, _)| c.len_utf8())
            .sum();
        let suffix = full_text[common_byte_len..].to_string();
        cache.insert(item_id.to_string(), full_text.to_string());
        return suffix;
    }
    cache.insert(item_id.to_string(), full_text.to_string());
    full_text.to_string()
}

fn parse_codex_json_line_with_state(
    line: &str,
    turn_id: &str,
    state: &mut CodexParseState,
) -> (Vec<UnifiedAgentEvent>, Option<String>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return (Vec::new(), None);
    };
    let mut events = Vec::new();
    let mut captured_thread_id = None;
    let kind = json_str(&val, "type").unwrap_or("");
    let ensure_started = |started: &mut HashSet<String>,
                          evts: &mut Vec<UnifiedAgentEvent>,
                          call_id: &str,
                          tool_name: &str,
                          input_preview: String| {
        if started.insert(call_id.to_string()) {
            evts.push(UnifiedAgentEvent::ToolCallStart {
                turn_id: turn_id.to_string(),
                call_id: call_id.to_string(),
                tool_name: tool_name.to_string(),
                input_preview,
            });
        }
    };

    match kind {
        "thread.started" => {
            captured_thread_id = json_str(&val, "thread_id").map(ToOwned::to_owned);
        }
        "item.started" | "item.updated" | "item.completed" => {
            let is_completed = kind == "item.completed";
            if let Some(item) = val.get("item") {
                let item_id = json_str(item, "id").unwrap_or("item").to_string();
                match json_str(item, "type").unwrap_or("") {
                    itype @ ("agent_message" | "reasoning") => {
                        if let Some(text) = json_str(item, "text") {
                            let thinking = itype == "reasoning";
                            let cache = if thinking { &mut state.item_reasoning } else { &mut state.item_texts };
                            let delta = diff_incremental_text(cache, &item_id, text);
                            if !delta.is_empty() {
                                push_delta(&mut events, turn_id, thinking, delta);
                            }
                        }
                    }
                    "command_execution" => {
                        let cmd_str = json_str(item, "command").unwrap_or("");
                        ensure_started(&mut state.started_calls, &mut events, &item_id, "shell", truncate_preview(cmd_str, 160));
                        if is_completed {
                            let exit_code = item.get("exit_code").and_then(|v| v.as_i64());
                            let ok = exit_code == Some(0);
                            let summary = json_str(item, "aggregated_output")
                                .and_then(normalize_tool_summary)
                                .or_else(|| {
                                    (!ok).then(|| match exit_code {
                                        Some(code) => format!("Command failed with exit code {code}"),
                                        None => "Command execution failed".to_string(),
                                    })
                                });
                            events.push(UnifiedAgentEvent::ToolCallEnd {
                                turn_id: turn_id.to_string(), call_id: item_id, ok, summary,
                            });
                        }
                    }
                    "mcp_tool_call" => {
                        let tool = json_str_any(item, &["tool", "server"]).unwrap_or("mcp_tool");
                        ensure_started(&mut state.started_calls, &mut events, &item_id, tool, json_preview(item.get("arguments"), 160));
                        if is_completed {
                            let ok = json_str(item, "status") != Some("failed")
                                && !item.get("error").is_some_and(|e| !e.is_null());
                            let summary = extract_json_summary(item.get("error")).or_else(|| {
                                (!ok).then(|| {
                                    extract_json_summary(item.get("message"))
                                        .or_else(|| extract_json_summary(item.get("result")))
                                })
                                .flatten()
                            });
                            events.push(UnifiedAgentEvent::ToolCallEnd {
                                turn_id: turn_id.to_string(), call_id: item_id, ok, summary,
                            });
                        }
                    }
                    "web_search" => {
                        let query = json_str(item, "query").unwrap_or("");
                        ensure_started(&mut state.started_calls, &mut events, &item_id, "web_search", truncate_preview(query, 160));
                        if is_completed {
                            events.push(UnifiedAgentEvent::ToolCallEnd {
                                turn_id: turn_id.to_string(), call_id: item_id, ok: true, summary: None,
                            });
                        }
                    }
                    "file_change" => {
                        let mut preview_paths = Vec::new();
                        if let Some(changes) = json_array(item, "changes") {
                            for ch in changes {
                                if let Some(path) = json_str(ch, "path") {
                                    state.record_attributed_write(path);
                                    push_unique_path(&mut preview_paths, path);
                                }
                            }
                        }
                        let preview = truncate_preview(&preview_paths.join(", "), 160);
                        ensure_started(
                            &mut state.started_calls,
                            &mut events,
                            &item_id,
                            "file_change",
                            preview,
                        );
                        if is_completed {
                            let ok = json_str(item, "status") != Some("failed");
                            if ok {
                                if let Some(changes) = json_array(item, "changes") {
                                    for ch in changes {
                                        if let Some(path) = json_str(ch, "path") {
                                            let normalized_kind = match json_str(ch, "kind").unwrap_or("write") {
                                                "add" => "create",
                                                "update" => "write",
                                                "delete" => "delete",
                                                other => other,
                                            };
                                            events.push(UnifiedAgentEvent::FileTouched {
                                                turn_id: turn_id.to_string(),
                                                path: path.to_string(),
                                                kind: normalized_kind.to_string(),
                                            });
                                        }
                                    }
                                }
                            }
                            let summary = (!ok)
                                .then(|| {
                                    extract_json_summary(item.get("error"))
                                        .or_else(|| extract_json_summary(item.get("message")))
                                })
                                .flatten();
                            events.push(UnifiedAgentEvent::ToolCallEnd {
                                turn_id: turn_id.to_string(), call_id: item_id, ok, summary,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        "turn.completed" => {
            let usage = val.get("usage").map(|u| TurnUsage {
                input_tokens: json_u64_any(u, &["input_tokens"]),
                output_tokens: json_u64_any(u, &["output_tokens"]),
                cost_usd: None,
            });
            events.push(UnifiedAgentEvent::TurnComplete { turn_id: turn_id.to_string(), usage });
        }
        "error" | "turn.failed" => {
            let msg = json_str(&val, "message")
                .or_else(|| val.get("error").and_then(|e| json_str(e, "message")))
                .unwrap_or("Codex execution failed");
            push_turn_error(&mut events, turn_id, "CODEX_ERROR", msg);
        }
        _ => {}
    }

    (events, captured_thread_id)
}

#[allow(dead_code)]
pub fn parse_codex_json_line(line: &str, turn_id: &str) -> Vec<UnifiedAgentEvent> {
    let mut state = CodexParseState::default();
    parse_codex_json_line_with_state(line, turn_id, &mut state).0
}

fn build_codex_command(
    exe: &Path,
    vault_root: &Path,
    path_env: &str,
    model_arg: Option<&str>,
    resume_tid: Option<&str>,
    permission_mode: AgentPermissionMode,
) -> Command {
    let mut cmd = base_agent_command(exe, vault_root, path_env, Stdio::piped());
    cmd.arg("exec");
    if let Some(tid) = resume_tid {
        if permission_mode == AgentPermissionMode::VaultOnly {
            cmd.args(["-s", "workspace-write"]);
        }
        cmd.args(["resume", "--json", "--skip-git-repo-check"]);
        if permission_mode == AgentPermissionMode::FullAccess {
            cmd.arg("--dangerously-bypass-approvals-and-sandbox");
        }
        if let Some(model) = model_arg {
            cmd.args(["-m", model]);
        }
        cmd.args([tid, "-"]);
    } else {
        cmd.args(["--json", "--skip-git-repo-check"]);
        match permission_mode {
            AgentPermissionMode::VaultOnly => {
                cmd.args(["-s", "workspace-write"]);
            }
            AgentPermissionMode::FullAccess => {
                cmd.arg("--dangerously-bypass-approvals-and-sandbox");
            }
        }
        if let Some(model) = model_arg {
            cmd.args(["-m", model]);
        }
        // Read the prompt from stdin.
        cmd.arg("-");
    }
    cmd
}

#[async_trait]
impl CliTurnProtocol for CodexProtocol {
    type PreparedTurn = ();
    type AttemptState = CodexParseState;

    fn provider_id(&self) -> &'static str { "codex" }
    fn log_name(&self) -> &'static str { "Codex" }
    fn error_name(&self) -> &'static str { "Codex" }
    fn requires_explicit_complete(&self) -> bool { true }

    async fn prepare_turn(
        &self,
        _executable: &Path,
        _vault_root: &Path,
        _joined_path: &str,
        _permission_mode: AgentPermissionMode,
        _surface: Option<&str>,
    ) -> Result<Self::PreparedTurn, (&'static str, &'static str)> {
        Ok(())
    }

    fn build_attempt_command(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        model: Option<&str>,
        resume_sid: Option<&str>,
        surface: Option<&str>,
        prompt: &str,
        context: &[AgentContextItem],
        handoff: Option<&str>,
        _prepared: &Self::PreparedTurn,
    ) -> PreparedCommand {
        let base_prompt = format_turn_prompt(prompt, context, handoff);
        let full_prompt = apply_turn_instructions(
            vault_root,
            surface,
            permission_mode,
            resume_sid.is_none(),
            &base_prompt,
        );
        let cmd = build_codex_command(
            executable,
            vault_root,
            joined_path,
            model,
            resume_sid,
            permission_mode,
        );
        PreparedCommand {
            cmd,
            stdin_payload: Some(full_prompt),
        }
    }

    fn parse_line(
        &self,
        line: &str,
        turn_id: &str,
        _attempt_used_resume: Option<&str>,
        state: &mut Self::AttemptState,
    ) -> ParsedLine {
        let (events, tid) = parse_codex_json_line_with_state(line, turn_id, state);
        ParsedLine {
            events,
            bound_session_id: tid.map(|s| (s, false)),
            attributed_writes: state.drain_attributed_writes(),
        }
    }
}

// ---------------------------------------------------------------------------
// 3. Agy CLI Adapter (`agy --input-format stream-json --output-format stream-json`)
// ---------------------------------------------------------------------------

struct AgyAdapter;

struct AgyProtocol;

#[derive(Default)]
struct AgyAttemptState {
    pending_writes: PendingToolFileTouches,
    started_calls: HashSet<String>,
    emitted_any_text: bool,
    saw_done_agent_response_text: bool,
    saw_error_step: bool,
    step_text: HashMap<String, String>,
    step_thinking: HashMap<String, String>,
}

fn strip_ansi_escapes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\x07' {
                            break;
                        }
                        if next == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn parse_agy_models_tsv(raw: &str) -> Vec<ProviderModelInfo> {
    let cleaned = strip_ansi_escapes(raw);
    let mut models = Vec::new();
    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut cols = trimmed.split('\t');
        let Some(slug) = cols.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(label_raw) = cols.next().map(str::trim) else {
            continue;
        };
        if slug.eq_ignore_ascii_case("slug") || slug.eq_ignore_ascii_case("model") {
            continue;
        }
        if validate_cli_arg_value("model", slug).is_err() {
            continue;
        }
        let extra_default = cols.any(|c| c.trim().eq_ignore_ascii_case("default"));
        let label_lower = label_raw.to_ascii_lowercase();
        let is_default =
            extra_default || label_lower.contains("(default)") || label_lower.contains("[default]");
        models.push(ProviderModelInfo {
            id: slug.to_string(),
            label: if label_raw.is_empty() {
                slug.to_string()
            } else {
                label_raw.to_string()
            },
            provider_name: None,
            is_default,
        });
    }
    models
}

#[async_trait]
impl AgentAdapter for AgyAdapter {
    fn id(&self) -> &'static str {
        "agy"
    }
    fn display_name(&self) -> &'static str {
        "Agy (CLI)"
    }
    fn binary_name(&self) -> &'static str {
        "agy"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::CliStreamJson,
            supports_resume: true,
            supports_permission_gate: false,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: false,
        }
    }
    fn fallback_executable(&self) -> Option<PathBuf> {
        std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/bin/agy"))
    }
    async fn probe_models(&self, executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        let joined_path = build_joined_path_env().await;
        let mut cmd = Command::new(executable);
        cmd.env("PATH", joined_path).arg("models");
        let Some(output) =
            run_command_output_in_process_group(&mut cmd, Duration::from_secs(3)).await
        else {
            return Ok(Vec::new());
        };
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(parse_agy_models_tsv(&stdout))
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(SubprocessTurnSession::new(
            Arc::new(AgyProtocol),
            session_id,
            vault_root,
            executable,
            config,
        )?))
    }
}

fn classify_agy_file_touch(tool_name: &str) -> Option<&'static str> {
    match tool_name.to_ascii_lowercase().as_str() {
        "view_file" | "read_file" => Some("read"),
        "write_to_file"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "sed_file"
        | "notebook_edit" => Some("write"),
        _ => None,
    }
}

fn extract_agy_tool_file_path(args_val: Option<&serde_json::Value>) -> Option<String> {
    let val = args_val?;
    let parsed_owned;
    let obj = if let Some(s) = val.as_str() {
        parsed_owned = serde_json::from_str::<serde_json::Value>(s).ok()?;
        &parsed_owned
    } else {
        val
    };
    json_str_any(
        obj,
        &[
            "TargetFile",
            "AbsolutePath",
            "NotebookPath",
            "target_file",
            "absolute_path",
            "file_path",
            "notebook_path",
            "path",
        ],
    )
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .map(ToOwned::to_owned)
}

fn parse_agy_stream_line_with_state(
    line: &str,
    turn_id: &str,
    state: &mut AgyAttemptState,
) -> (Vec<UnifiedAgentEvent>, Option<String>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return (Vec::new(), None);
    };
    let mut events = Vec::new();
    let mut captured_conversation_id = None;
    let kind = json_str(&val, "event").unwrap_or("");

    match kind {
        "init" => {
            captured_conversation_id = json_non_empty(&val, "conversation_id")
                .or_else(|| val.get("init").and_then(|v| json_non_empty(v, "conversation_id")))
                .map(ToOwned::to_owned);
        }
        "step_update" => {
            let update = val.get("step_update").unwrap_or(&val);
            let step_type = json_str(update, "step_type").unwrap_or("");
            let status = json_str(update, "status").unwrap_or("");
            let step_index_str = update.get("step_index").and_then(|v| {
                v.as_u64()
                    .map(|n| n.to_string())
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
                    .or_else(|| v.as_str().map(ToOwned::to_owned))
            });

            match step_type {
                "agent_response" => {
                    let step_key = step_index_str
                        .clone()
                        .unwrap_or_else(|| "agent_response".to_string());
                    if let Some(delta) = json_non_empty(update, "text_delta").or_else(|| {
                        update
                            .get("agent_response")
                            .and_then(|ar| json_non_empty(ar, "text_delta"))
                    }) {
                        state.emitted_any_text = true;
                        state
                            .step_text
                            .entry(step_key.clone())
                            .or_default()
                            .push_str(delta);
                        push_delta(&mut events, turn_id, false, delta);
                    }
                    if let Some(td) = json_str_any(update, &["thinking_delta", "thought_delta"])
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            update
                                .get("agent_response")
                                .and_then(|ar| json_str_any(ar, &["thinking_delta", "thought_delta"]))
                                .filter(|s| !s.is_empty())
                        })
                    {
                        push_delta(&mut events, turn_id, true, td);
                    } else if let Some(thought) = json_str_any(update, &["thinking", "thought"])
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            update
                                .get("agent_response")
                                .and_then(|ar| json_str_any(ar, &["thinking", "thought"]))
                                .filter(|s| !s.is_empty())
                        })
                    {
                        let delta = diff_incremental_text(&mut state.step_thinking, &step_key, thought);
                        if !delta.is_empty() {
                            push_delta(&mut events, turn_id, true, delta);
                        }
                    }

                    if status == "DONE" {
                        let final_text = json_str_any(update, &["response", "text"])
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                update
                                    .get("agent_response")
                                    .and_then(|ar| json_str_any(ar, &["response", "text"]))
                                    .filter(|s| !s.is_empty())
                            });
                        if let Some(ft) = final_text {
                            let suffix = diff_incremental_text(&mut state.step_text, &step_key, ft);
                            if !suffix.is_empty() {
                                state.emitted_any_text = true;
                                push_delta(&mut events, turn_id, false, &suffix);
                            }
                            state.saw_done_agent_response_text = true;
                        } else if state
                            .step_text
                            .get(&step_key)
                            .is_some_and(|s| !s.is_empty())
                        {
                            state.saw_done_agent_response_text = true;
                        }
                    } else if status == "ERROR" {
                        state.saw_error_step = true;
                    }
                }
                "thinking" | "thought" => {
                    let step_key = step_index_str
                        .clone()
                        .unwrap_or_else(|| "thinking".to_string());
                    if let Some(td) =
                        json_str_any(update, &["text_delta", "thinking_delta", "thought_delta"])
                            .filter(|s| !s.is_empty())
                    {
                        push_delta(&mut events, turn_id, true, td);
                    } else if let Some(thought) =
                        json_str_any(update, &["thinking", "thought", "text"])
                            .filter(|s| !s.is_empty())
                    {
                        let delta = diff_incremental_text(&mut state.step_thinking, &step_key, thought);
                        if !delta.is_empty() {
                            push_delta(&mut events, turn_id, true, delta);
                        }
                    }
                    if status == "ERROR" {
                        state.saw_error_step = true;
                    }
                }
                "tool" => {
                    let tool_obj = update.get("tool");
                    let call_id = json_non_empty(update, "tool_call_id")
                        .or_else(|| {
                            tool_obj.and_then(|t| {
                                json_non_empty(t, "tool_call_id")
                                    .or_else(|| json_non_empty(t, "id"))
                            })
                        })
                        .map(ToOwned::to_owned)
                        .or_else(|| step_index_str.as_ref().map(|idx| format!("agy-step-{idx}")))
                        .unwrap_or_else(|| "agy-tool".to_string());
                    let tool_name = json_non_empty(update, "tool_name")
                        .or_else(|| json_non_empty(update, "name"))
                        .or_else(|| tool_obj.and_then(|t| json_str_any(t, &["name", "tool_name"])))
                        .unwrap_or("tool")
                        .to_string();
                    let args_val = update
                        .get("tool_args")
                        .or_else(|| update.get("args"))
                        .or_else(|| update.get("input"))
                        .or_else(|| update.get("arguments"))
                        .or_else(|| {
                            tool_obj.and_then(|t| {
                                t.get("args")
                                    .or_else(|| t.get("input"))
                                    .or_else(|| t.get("arguments"))
                            })
                        });

                    let is_terminal = status == "DONE" || status == "ERROR";
                    let just_started = if status == "ACTIVE" || is_terminal {
                        if state.started_calls.insert(call_id.clone()) {
                            events.push(UnifiedAgentEvent::ToolCallStart {
                                turn_id: turn_id.to_string(),
                                call_id: call_id.clone(),
                                tool_name: tool_name.clone(),
                                input_preview: json_preview(args_val, 200),
                            });
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };

                    if let (Some(touch_kind), Some(fp)) = (
                        classify_agy_file_touch(&tool_name),
                        extract_agy_tool_file_path(args_val),
                    ) {
                        if touch_kind == "read" {
                            if just_started {
                                push_or_defer_file_touch(
                                    &mut events,
                                    &mut state.pending_writes,
                                    turn_id,
                                    &call_id,
                                    fp,
                                    touch_kind,
                                    true,
                                );
                            }
                        } else {
                            push_or_defer_file_touch(
                                &mut events,
                                &mut state.pending_writes,
                                turn_id,
                                &call_id,
                                fp,
                                touch_kind,
                                status != "ERROR",
                            );
                        }
                    }

                    if is_terminal {
                        let ok = status == "DONE";
                        if !ok {
                            state.saw_error_step = true;
                        }
                        events.extend(state.pending_writes.resolve(&call_id, ok, turn_id));
                        let summary = extract_json_summary(update.get("error"))
                            .or_else(|| extract_json_summary(update.get("tool_output")))
                            .or_else(|| extract_json_summary(update.get("output")))
                            .or_else(|| extract_json_summary(update.get("result")))
                            .or_else(|| extract_json_summary(update.get("message")))
                            .or_else(|| {
                                tool_obj.and_then(|t| {
                                    extract_json_summary(t.get("error"))
                                        .or_else(|| extract_json_summary(t.get("output")))
                                })
                            });
                        events.push(UnifiedAgentEvent::ToolCallEnd {
                            turn_id: turn_id.to_string(),
                            call_id,
                            ok,
                            summary,
                        });
                    }
                }
                _ => {
                    if status == "ERROR" {
                        state.saw_error_step = true;
                    }
                }
            }
        }
        "result" => {
            let res = val.get("result").filter(|r| r.is_object()).unwrap_or(&val);
            let status = json_str(res, "status")
                .or_else(|| json_str(&val, "status"))
                .unwrap_or("");
            let denied_actions = json_array(res, "denied_actions")
                .or_else(|| json_array(&val, "denied_actions"));
            let has_denied_actions = denied_actions.is_some_and(|arr| !arr.is_empty());

            let has_explicit_error_status = matches!(
                status,
                "ERROR" | "FAILED" | "CANCELED" | "CANCELLED" | "INTERRUPTED"
            );
            let error_summary = extract_json_summary(res.get("error"))
                .or_else(|| extract_json_summary(val.get("error")));

            if status == "WAITING" || has_denied_actions {
                let detail = denied_actions
                    .and_then(|arr| {
                        let items: Vec<String> = arr
                            .iter()
                            .filter_map(|item| {
                                item.as_str().map(ToOwned::to_owned).or_else(|| {
                                    json_str_any(
                                        item,
                                        &["reason", "message", "action", "tool_name", "name"],
                                    )
                                    .map(ToOwned::to_owned)
                                })
                            })
                            .filter(|s| !s.trim().is_empty())
                            .collect();
                        (!items.is_empty()).then(|| items.join("; "))
                    })
                    .or_else(|| error_summary.clone())
                    .unwrap_or_else(|| {
                        "Agy action requires permission or was denied in non-interactive mode"
                            .to_string()
                    });
                push_turn_error(&mut events, turn_id, "PERMISSION_DENIED", detail);
            } else if has_explicit_error_status {
                let msg = error_summary
                    .or_else(|| json_non_empty(res, "message").map(ToOwned::to_owned))
                    .or_else(|| json_non_empty(&val, "message").map(ToOwned::to_owned))
                    .unwrap_or_else(|| format!("Agy execution failed ({status})"));
                push_turn_error(&mut events, turn_id, "AGY_ERROR", msg);
            } else if status == "SUCCESS"
                || (status.is_empty()
                    && state.saw_done_agent_response_text
                    && !state.saw_error_step
                    && error_summary.is_none())
            {
                if !state.emitted_any_text {
                    if let Some(resp_text) = json_non_empty(res, "response")
                        .or_else(|| json_non_empty(&val, "response"))
                    {
                        state.emitted_any_text = true;
                        push_delta(&mut events, turn_id, false, resp_text);
                    }
                }
                let usage = res.get("usage").or_else(|| val.get("usage")).map(|u| TurnUsage {
                    input_tokens: json_u64_any(u, &["input_tokens", "inputTokens", "prompt_tokens"]),
                    output_tokens: json_u64_any(
                        u,
                        &["output_tokens", "outputTokens", "completion_tokens"],
                    ),
                    cost_usd: u
                        .get("cost_usd")
                        .or_else(|| u.get("total_cost_usd"))
                        .or_else(|| u.get("costUsd"))
                        .and_then(|v| v.as_f64()),
                });
                events.push(UnifiedAgentEvent::TurnComplete {
                    turn_id: turn_id.to_string(),
                    usage,
                });
            } else {
                let msg = error_summary
                    .or_else(|| json_non_empty(res, "message").map(ToOwned::to_owned))
                    .or_else(|| json_non_empty(&val, "message").map(ToOwned::to_owned))
                    .unwrap_or_else(|| "Agy execution failed".to_string());
                push_turn_error(&mut events, turn_id, "AGY_ERROR", msg);
            }
        }
        "error" => {
            let msg = extract_json_summary(val.get("error"))
                .or_else(|| json_non_empty(&val, "message").map(ToOwned::to_owned))
                .unwrap_or_else(|| "Agy CLI error".to_string());
            push_turn_error(&mut events, turn_id, "AGY_ERROR", msg);
        }
        _ => {}
    }

    (events, captured_conversation_id)
}

fn build_agy_command(
    exe: &Path,
    vault_root: &Path,
    path_env: &str,
    model_arg: Option<&str>,
    resume_sid: Option<&str>,
    permission_mode: AgentPermissionMode,
) -> Command {
    let mut cmd = base_agent_command(exe, vault_root, path_env, Stdio::piped());
    cmd.args([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--print-timeout",
        "0",
        "--disable-slash-commands",
        "--add-dir",
    ])
    .arg(vault_root);
    match permission_mode {
        AgentPermissionMode::VaultOnly => {
            cmd.args(["--mode", "accept-edits", "--sandbox"]);
        }
        AgentPermissionMode::FullAccess => {
            cmd.args(["--mode", "accept-edits", "--dangerously-skip-permissions"]);
        }
    }
    if let Some(model) = model_arg {
        cmd.args(["--model", model]);
    }
    if let Some(cid) = resume_sid {
        cmd.args(["--conversation", cid]);
    }
    cmd
}

#[async_trait]
impl CliTurnProtocol for AgyProtocol {
    type PreparedTurn = ();
    type AttemptState = AgyAttemptState;

    fn provider_id(&self) -> &'static str { "agy" }
    fn log_name(&self) -> &'static str { "Agy" }
    fn error_name(&self) -> &'static str { "Agy" }
    fn requires_explicit_complete(&self) -> bool { true }
    fn post_terminal_timeout(&self) -> Duration { Duration::from_millis(200) }

    async fn prepare_turn(
        &self,
        _executable: &Path,
        _vault_root: &Path,
        _joined_path: &str,
        _permission_mode: AgentPermissionMode,
        _surface: Option<&str>,
    ) -> Result<Self::PreparedTurn, (&'static str, &'static str)> {
        Ok(())
    }

    fn build_attempt_command(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        model: Option<&str>,
        resume_sid: Option<&str>,
        surface: Option<&str>,
        prompt: &str,
        context: &[AgentContextItem],
        handoff: Option<&str>,
        _prepared: &Self::PreparedTurn,
    ) -> PreparedCommand {
        let base_prompt = format_turn_prompt(prompt, context, handoff);
        let full_prompt = apply_turn_instructions(
            vault_root,
            surface,
            permission_mode,
            resume_sid.is_none(),
            &base_prompt,
        );
        let cmd = build_agy_command(
            executable,
            vault_root,
            joined_path,
            model,
            resume_sid,
            permission_mode,
        );
        let payload = format!(
            "{}\n",
            serde_json::json!({
                "event": "user",
                "message": { "content": full_prompt }
            })
        );
        PreparedCommand {
            cmd,
            stdin_payload: Some(payload),
        }
    }

    fn parse_line(
        &self,
        line: &str,
        turn_id: &str,
        _attempt_used_resume: Option<&str>,
        state: &mut Self::AttemptState,
    ) -> ParsedLine {
        let (events, cid) = parse_agy_stream_line_with_state(line, turn_id, state);
        ParsedLine {
            events,
            bound_session_id: cid.map(|s| (s, false)),
            attributed_writes: state.pending_writes.drain_attributed_writes(),
        }
    }
}

// ---------------------------------------------------------------------------
// 4. pi CLI Adapter (`pi --mode json`)
// ---------------------------------------------------------------------------

struct PiAdapter;

struct PiProtocol;

#[derive(Default)]
struct PiAttemptState {
    pending_writes: PendingToolFileTouches,
    pending_error: Option<String>,
    usage: Option<TurnUsage>,
}

fn extract_pi_state_model_id(state_resp: &serde_json::Value) -> Option<String> {
    let model_val = state_resp.get("data").and_then(|d| d.get("model"))?;
    if let Some(s) = model_val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(s.to_string());
    }
    let id = json_non_empty(model_val, "id")?;
    match json_non_empty(model_val, "provider") {
        Some(provider) if !id.contains('/') => Some(format!("{provider}/{id}")),
        _ => Some(id.to_string()),
    }
}

fn parse_pi_rpc_models(
    models_resp: &serde_json::Value,
    state_resp: Option<&serde_json::Value>,
) -> Vec<ProviderModelInfo> {
    if json_bool(models_resp, "success") == Some(false) {
        return Vec::new();
    }
    let Some(raw_models) = models_resp
        .get("data")
        .and_then(|d| json_array(d, "models"))
    else {
        return Vec::new();
    };
    let active_model_id = state_resp.and_then(extract_pi_state_model_id);
    let mut models = Vec::new();
    for item in raw_models {
        let Some(raw_id) = json_non_empty(item, "id") else {
            continue;
        };
        let provider = json_non_empty(item, "provider");
        let full_id = match provider {
            Some(p) if !raw_id.contains('/') => format!("{p}/{raw_id}"),
            _ => raw_id.to_string(),
        };
        let display_name = json_non_empty(item, "name").unwrap_or(raw_id);
        let label = match provider {
            Some(p) => format!("{display_name} ({p})"),
            None => display_name.to_string(),
        };
        let is_default = active_model_id
            .as_deref()
            .is_some_and(|cur| cur == full_id || cur == raw_id);
        models.push(ProviderModelInfo {
            id: full_id,
            label,
            provider_name: provider.map(ToOwned::to_owned),
            is_default,
        });
    }
    models
}

async fn probe_pi_models(executable: &Path) -> Vec<ProviderModelInfo> {
    let joined_path = build_joined_path_env().await;
    let mut cmd = Command::new(executable);
    cmd.env("PATH", joined_path)
        .args([
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-session",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "--no-context-files",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let Ok(mut child) = spawn_with_process_group(&mut cmd) else {
        return Vec::new();
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();

    let mut models_resp: Option<serde_json::Value> = None;
    let mut state_resp: Option<serde_json::Value> = None;

    if let (Some(mut child_stdin), Some(child_stdout)) = (stdin, stdout) {
        let exchange = async {
            let req = "{\"id\":\"1\",\"type\":\"get_available_models\"}\n{\"id\":\"2\",\"type\":\"get_state\"}\n";
            if child_stdin.write_all(req.as_bytes()).await.is_err()
                || child_stdin.flush().await.is_err()
            {
                return;
            }
            let mut reader = BoundedLineReader::new(BufReader::new(child_stdout));
            loop {
                match reader.next_line().await {
                    ReadLineOutcome::Line(line) => {
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                            continue;
                        };
                        match json_str(&val, "id") {
                            Some("1") => models_resp = Some(val),
                            Some("2") => state_resp = Some(val),
                            _ => {}
                        }
                        if models_resp.is_some() && state_resp.is_some() {
                            break;
                        }
                    }
                    ReadLineOutcome::Oversized { .. } => continue,
                    ReadLineOutcome::Eof => break,
                }
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(3), exchange).await;
    }

    signal_child_process_group(&mut child, ProcessSignal::Term, Duration::from_millis(500)).await;
    models_resp
        .as_ref()
        .map(|m| parse_pi_rpc_models(m, state_resp.as_ref()))
        .unwrap_or_default()
}

#[async_trait]
impl AgentAdapter for PiAdapter {
    fn id(&self) -> &'static str {
        "pi"
    }
    fn display_name(&self) -> &'static str {
        "pi (CLI)"
    }
    fn binary_name(&self) -> &'static str {
        "pi"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::CliStreamJson,
            supports_resume: true,
            supports_permission_gate: false,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: true,
        }
    }
    async fn probe_models(&self, executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        Ok(probe_pi_models(executable).await)
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(SubprocessTurnSession::new(
            Arc::new(PiProtocol),
            session_id,
            vault_root,
            executable,
            config,
        )?))
    }
}

fn classify_pi_file_touch(tool_name: &str) -> Option<&'static str> {
    match tool_name.to_ascii_lowercase().as_str() {
        "read" => Some("read"),
        "edit" | "write" => Some("write"),
        _ => None,
    }
}

fn parse_pi_stream_line_with_state(
    line: &str,
    turn_id: &str,
    state: &mut PiAttemptState,
) -> (Vec<UnifiedAgentEvent>, Option<String>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return (Vec::new(), None);
    };
    let mut events = Vec::new();
    let mut captured_session_id = None;
    let kind = json_str(&val, "type").unwrap_or("");

    match kind {
        "session" => {
            captured_session_id = json_non_empty(&val, "id").map(ToOwned::to_owned);
        }
        "message_update" => {
            if let Some(ame) = val.get("assistantMessageEvent") {
                match json_str(ame, "type").unwrap_or("") {
                    "text_delta" => {
                        if let Some(delta) = json_non_empty(ame, "delta")
                            .or_else(|| json_non_empty(ame, "text"))
                        {
                            push_delta(&mut events, turn_id, false, delta);
                        }
                    }
                    "thinking_delta" => {
                        if let Some(delta) = json_non_empty(ame, "delta")
                            .or_else(|| json_non_empty(ame, "thinking"))
                            .or_else(|| json_non_empty(ame, "text"))
                        {
                            push_delta(&mut events, turn_id, true, delta);
                        }
                    }
                    _ => {}
                }
            }
        }
        "tool_execution_start" => {
            let call_id = json_str_any(&val, &["toolCallId", "id"])
                .unwrap_or("pi-call")
                .to_string();
            let tool_name = json_str_any(&val, &["toolName", "name"])
                .unwrap_or("tool")
                .to_string();
            let args_val = val
                .get("args")
                .or_else(|| val.get("input"))
                .or_else(|| val.get("arguments"));
            events.push(UnifiedAgentEvent::ToolCallStart {
                turn_id: turn_id.to_string(),
                call_id: call_id.clone(),
                tool_name: tool_name.clone(),
                input_preview: json_preview(args_val, 200),
            });
            if let (Some(touch_kind), Some(fp)) = (
                classify_pi_file_touch(&tool_name),
                args_val.and_then(|v| json_str_any(v, &["path", "file_path", "filePath"])),
            ) {
                push_or_defer_file_touch(
                    &mut events,
                    &mut state.pending_writes,
                    turn_id,
                    &call_id,
                    fp.to_string(),
                    touch_kind,
                    true,
                );
            }
        }
        "tool_execution_end" => {
            let call_id = json_str_any(&val, &["toolCallId", "id"])
                .unwrap_or("pi-call")
                .to_string();
            let is_err = json_bool(&val, "isError").unwrap_or(false);
            let ok = !is_err;
            events.extend(state.pending_writes.resolve(&call_id, ok, turn_id));
            let result_content = val.get("result").and_then(|r| r.get("content"));
            let summary = extract_json_summary(result_content)
                .or_else(|| extract_json_summary(val.get("result")))
                .or_else(|| extract_json_summary(val.get("error")));
            events.push(UnifiedAgentEvent::ToolCallEnd {
                turn_id: turn_id.to_string(),
                call_id,
                ok,
                summary,
            });
        }
        "message_end" => {
            if let Some(msg) = val.get("message") {
                if json_str(msg, "stopReason") == Some("error") {
                    let err_msg = json_non_empty(msg, "errorMessage")
                        .or_else(|| json_non_empty(msg, "error"))
                        .unwrap_or("pi execution failed");
                    state.pending_error = Some(err_msg.to_string());
                } else if json_str(msg, "role") == Some("assistant") {
                    state.pending_error = None;
                }
                if let Some(u) = msg.get("usage") {
                    let base_in = json_u64_any(u, &["input", "inputTokens", "input_tokens"]);
                    let cache_read = json_u64_any(u, &["cacheRead", "cache_read_input_tokens"]);
                    let cache_write =
                        json_u64_any(u, &["cacheWrite", "cache_creation_input_tokens"]);
                    let input_tokens = match (base_in, cache_read, cache_write) {
                        (None, None, None) => None,
                        (b, r, w) => Some(
                            b.unwrap_or(0)
                                .saturating_add(r.unwrap_or(0))
                                .saturating_add(w.unwrap_or(0)),
                        ),
                    };
                    let output_tokens =
                        json_u64_any(u, &["output", "outputTokens", "output_tokens"]);
                    let cost_usd = u
                        .get("cost")
                        .and_then(|c| {
                            c.as_f64()
                                .or_else(|| c.get("total").and_then(|t| t.as_f64()))
                        })
                        .or_else(|| {
                            u.get("costUsd")
                                .or_else(|| u.get("cost_usd"))
                                .and_then(|v| v.as_f64())
                        });
                    if input_tokens.is_some() || output_tokens.is_some() || cost_usd.is_some() {
                        state.usage = Some(TurnUsage {
                            input_tokens,
                            output_tokens,
                            cost_usd,
                        });
                    }
                }
            }
        }
        "auto_retry_end" => {
            if json_bool(&val, "success") == Some(true) {
                state.pending_error = None;
            } else {
                let msg = json_non_empty(&val, "finalError")
                    .or_else(|| json_non_empty(&val, "errorMessage"))
                    .or_else(|| json_non_empty(&val, "error"))
                    .map(ToOwned::to_owned)
                    .or_else(|| state.pending_error.take())
                    .unwrap_or_else(|| "pi auto-retry failed".to_string());
                push_turn_error(&mut events, turn_id, "PI_ERROR", msg);
            }
        }
        "agent_end" => {
            if json_bool(&val, "willRetry") != Some(true) {
                if let Some(err_msg) = state.pending_error.take() {
                    push_turn_error(&mut events, turn_id, "PI_ERROR", err_msg);
                } else {
                    events.push(UnifiedAgentEvent::TurnComplete {
                        turn_id: turn_id.to_string(),
                        usage: state.usage.take(),
                    });
                }
            }
        }
        "agent_settled" => {
            if let Some(err_msg) = state.pending_error.take() {
                push_turn_error(&mut events, turn_id, "PI_ERROR", err_msg);
            } else {
                events.push(UnifiedAgentEvent::TurnComplete {
                    turn_id: turn_id.to_string(),
                    usage: state.usage.take(),
                });
            }
        }
        "error" => {
            let msg = json_non_empty(&val, "message")
                .or_else(|| json_non_empty(&val, "error"))
                .or_else(|| val.get("error").and_then(|e| json_non_empty(e, "message")))
                .unwrap_or("pi execution failed");
            push_turn_error(&mut events, turn_id, "PI_ERROR", msg);
        }
        _ => {}
    }

    (events, captured_session_id)
}

fn build_pi_command(
    exe: &Path,
    vault_root: &Path,
    path_env: &str,
    model_arg: Option<&str>,
    resume_sid: Option<&str>,
    permission_mode: AgentPermissionMode,
    instructions: &str,
    prompt_arg: &str,
) -> (Command, bool) {
    let pipe_via_stdin = prompt_arg.len() > CLAUDE_ARGV_PROMPT_LIMIT;
    let mut cmd = base_agent_command(
        exe,
        vault_root,
        path_env,
        if pipe_via_stdin { Stdio::piped() } else { Stdio::null() },
    );
    cmd.args(["--mode", "json", "--append-system-prompt", instructions]);
    match permission_mode {
        AgentPermissionMode::VaultOnly => {
            cmd.args(["--tools", "read,edit,write,grep,find,ls", "--no-approve"]);
        }
        AgentPermissionMode::FullAccess => {
            cmd.args(["--tools", "read,bash,edit,write,grep,find,ls", "--approve"]);
        }
    }
    if let Some(model) = model_arg {
        cmd.args(["--model", model]);
    }
    if let Some(sid) = resume_sid {
        cmd.args(["--session", sid]);
    }
    if !pipe_via_stdin {
        cmd.args(["--", prompt_arg]);
    }
    (cmd, pipe_via_stdin)
}

#[async_trait]
impl CliTurnProtocol for PiProtocol {
    type PreparedTurn = String;
    type AttemptState = PiAttemptState;

    fn provider_id(&self) -> &'static str { "pi" }
    fn log_name(&self) -> &'static str { "pi" }
    fn error_name(&self) -> &'static str { "pi" }
    fn requires_explicit_complete(&self) -> bool { true }

    async fn prepare_turn(
        &self,
        _executable: &Path,
        vault_root: &Path,
        _joined_path: &str,
        permission_mode: AgentPermissionMode,
        surface: Option<&str>,
    ) -> Result<Self::PreparedTurn, (&'static str, &'static str)> {
        Ok(build_beread_instructions(
            vault_root,
            surface,
            permission_mode,
        ))
    }

    fn build_attempt_command(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        model: Option<&str>,
        resume_sid: Option<&str>,
        _surface: Option<&str>,
        prompt: &str,
        context: &[AgentContextItem],
        handoff: Option<&str>,
        instructions: &Self::PreparedTurn,
    ) -> PreparedCommand {
        let full_prompt = format_turn_prompt(prompt, context, handoff);
        let (cmd, pipe_via_stdin) = build_pi_command(
            executable,
            vault_root,
            joined_path,
            model,
            resume_sid,
            permission_mode,
            instructions,
            &full_prompt,
        );
        PreparedCommand {
            cmd,
            stdin_payload: if pipe_via_stdin {
                Some(full_prompt)
            } else {
                None
            },
        }
    }

    fn parse_line(
        &self,
        line: &str,
        turn_id: &str,
        _attempt_used_resume: Option<&str>,
        state: &mut Self::AttemptState,
    ) -> ParsedLine {
        let (events, sid) = parse_pi_stream_line_with_state(line, turn_id, state);
        ParsedLine {
            events,
            bound_session_id: sid.map(|s| (s, false)),
            attributed_writes: state.pending_writes.drain_attributed_writes(),
        }
    }
}

// ---------------------------------------------------------------------------
// 5. Generic ACP JSON-RPC 2.0 over stdio Engine & DSH Adapter (`dsh --profile acp`)
// ---------------------------------------------------------------------------

const DSH_PREFERRED_EXECUTABLE: &str =
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";

struct DshAdapter;

struct AcpActiveTurn {
    snapshot_store: Option<SnapshotStore>,
    turn_id: String,
    on_event: Channel<UnifiedAgentEvent>,
    completion_tx: Option<oneshot::Sender<TurnCompletion>>,
    tracker: TurnStreamTracker,
    pending_writes: PendingToolFileTouches,
    cancelled: Arc<AtomicBool>,
    prompt_rpc_id: Option<u64>,
}

#[derive(Debug, Clone)]
struct PendingAcpPermission {
    rpc_id: serde_json::Value,
    allow_option_id: Option<String>,
    reject_option_id: Option<String>,
}

#[derive(Default)]
struct AcpProcessState {
    generation: u64,
    child: Option<Child>,
    stdin_tx: Option<mpsc::UnboundedSender<String>>,
    acp_session_id: Option<String>,
    unverified_resumed_sid: Option<String>,
    stderr_tail: Arc<Mutex<String>>,
    reader_alive: bool,
}

impl AcpProcessState {
    fn reset_and_take_child(&mut self, bump_generation: bool) -> Option<Child> {
        if bump_generation {
            self.generation = self.generation.wrapping_add(1);
        }
        self.stdin_tx = None;
        self.acp_session_id = None;
        self.unverified_resumed_sid = None;
        self.reader_alive = false;
        self.child.take()
    }
}

struct AcpStdioSessionHandle {
    provider_id: &'static str,
    display_name: String,
    session_id: String,
    vault_root: PathBuf,
    executable: PathBuf,
    launch_args: Vec<String>,
    launch_env: Vec<(String, String)>,
    strip_git_env: bool,
    permission_mode: AgentPermissionMode,
    model: Option<String>,
    external_session_id: Arc<Mutex<Option<String>>>,
    next_rpc_id: Arc<AtomicU64>,
    process: Arc<Mutex<AcpProcessState>>,
    active_turn: Arc<Mutex<Option<AcpActiveTurn>>>,
    active_turn_cancelled: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cancel_lock: Arc<Mutex<()>>,
    turn_done_notify: Arc<Notify>,
    pending_rpcs: Arc<Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>>,
    pending_permissions: Arc<Mutex<HashMap<String, PendingAcpPermission>>>,
    init_lock: Arc<Mutex<()>>,
    turn_busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

fn dsh_permission_mode_env(permission_mode: AgentPermissionMode) -> &'static str {
    match permission_mode {
        AgentPermissionMode::VaultOnly => "workspace-write",
        AgentPermissionMode::FullAccess => "danger-full-access",
    }
}

fn strip_git_config_env(cmd: &mut Command) {
    cmd.env_remove("GIT_CONFIG_COUNT");
    for (key, _) in std::env::vars_os() {
        let key_str = key.to_string_lossy();
        if key_str.starts_with("GIT_CONFIG_KEY_") || key_str.starts_with("GIT_CONFIG_VALUE_") {
            cmd.env_remove(&key);
        }
    }
}

fn build_acp_command(
    exe: &Path,
    cwd: &Path,
    path_env: &str,
    args: &[String],
    extra_env: &[(String, String)],
    strip_git_env: bool,
) -> Command {
    let mut cmd = base_agent_command(exe, cwd, path_env, Stdio::piped());
    if strip_git_env {
        strip_git_config_env(&mut cmd);
    }
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    cmd.args(args);
    cmd
}

#[cfg(test)]
fn build_dsh_acp_command(
    exe: &Path,
    cwd: &Path,
    path_env: &str,
    permission_mode: AgentPermissionMode,
) -> Command {
    let args = vec!["--profile".to_string(), "acp".to_string()];
    let env = vec![(
        "DSH_PERMISSION_MODE".to_string(),
        dsh_permission_mode_env(permission_mode).to_string(),
    )];
    build_acp_command(exe, cwd, path_env, &args, &env, true)
}

fn acp_option_value_str(v: &serde_json::Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    } else if v.is_array() {
        Some(format!("{ACP_JSON_ARRAY_MODEL_PREFIX}{v}"))
    } else {
        None
    }
}

fn decode_acp_model_option_value(encoded: &str) -> serde_json::Value {
    if let Some(raw_json) = encoded.strip_prefix(ACP_JSON_ARRAY_MODEL_PREFIX) {
        if let Ok(val @ serde_json::Value::Array(_)) =
            serde_json::from_str::<serde_json::Value>(raw_json)
        {
            return val;
        }
    }
    serde_json::Value::String(encoded.to_string())
}

fn parse_acp_config_option_models(session_new_resp: &serde_json::Value) -> Vec<ProviderModelInfo> {
    let Some(config_options) = session_new_resp
        .get("result")
        .and_then(|r| json_array(r, "configOptions"))
    else {
        return Vec::new();
    };
    let Some(model_opt) = config_options.iter().find(|opt| {
        json_str(opt, "id") == Some("model") || json_str(opt, "category") == Some("model")
    }) else {
        return Vec::new();
    };
    let Some(options) = json_array(model_opt, "options") else {
        return Vec::new();
    };
    let current_value = model_opt
        .get("currentValue")
        .and_then(acp_option_value_str);
    let group_count = options
        .iter()
        .filter(|entry| json_array(entry, "options").is_some())
        .count();
    let multi_group = group_count > 1;

    let mut models = Vec::new();
    for entry in options {
        if let Some(sub_options) = json_array(entry, "options") {
            let group_name =
                json_non_empty(entry, "name").or_else(|| json_non_empty(entry, "group"));
            for sub in sub_options {
                let Some(val_str) = sub.get("value").and_then(acp_option_value_str) else {
                    continue;
                };
                let raw_name = json_non_empty(sub, "name")
                    .or_else(|| json_non_empty(sub, "label"))
                    .unwrap_or(&val_str);
                let label = if multi_group {
                    match group_name {
                        Some(g) => format!("{g} · {raw_name}"),
                        None => raw_name.to_string(),
                    }
                } else {
                    raw_name.to_string()
                };
                let is_default = current_value.as_deref() == Some(val_str.as_str());
                models.push(ProviderModelInfo {
                    id: val_str,
                    label,
                    provider_name: group_name.map(ToOwned::to_owned),
                    is_default,
                });
            }
        } else {
            let Some(val_str) = entry.get("value").and_then(acp_option_value_str) else {
                continue;
            };
            let label = json_non_empty(entry, "name")
                .or_else(|| json_non_empty(entry, "label"))
                .unwrap_or(&val_str)
                .to_string();
            let is_default = current_value.as_deref() == Some(val_str.as_str());
            models.push(ProviderModelInfo {
                id: val_str,
                label,
                provider_name: None,
                is_default,
            });
        }
    }
    models
}

async fn probe_acp_models(
    executable: &Path,
    args: &[String],
    extra_env: &[(String, String)],
    strip_git_env: bool,
    timeout_dur: Duration,
) -> Vec<ProviderModelInfo> {
    let joined_path = build_joined_path_env().await;
    let temp_cwd = std::env::temp_dir();
    let mut cmd = build_acp_command(
        executable,
        &temp_cwd,
        &joined_path,
        args,
        extra_env,
        strip_git_env,
    );
    cmd.stderr(Stdio::null());

    let Ok(mut child) = spawn_with_process_group(&mut cmd) else {
        return Vec::new();
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let mut models = Vec::new();

    if let (Some(mut child_stdin), Some(child_stdout)) = (stdin, stdout) {
        let cwd_str = temp_cwd.to_string_lossy().into_owned();
        let exchange = async {
            let init_req = serde_json::json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": { "name": "BeRead", "version": env!("CARGO_PKG_VERSION") }
                }
            });
            let init_line = format!("{init_req}\n");
            if child_stdin.write_all(init_line.as_bytes()).await.is_err()
                || child_stdin.flush().await.is_err()
            {
                return;
            }

            let mut reader = BoundedLineReader::new(BufReader::new(child_stdout));
            let mut initialized = false;

            let temp_session_id: Option<String> = loop {
                match reader.next_line().await {
                    ReadLineOutcome::Line(line) => {
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                            continue;
                        };
                        if val.get("method").is_some() {
                            continue;
                        }
                        let resp_id = val.get("id").and_then(|v| v.as_u64());
                        if !initialized && resp_id == Some(1) {
                            if val.get("error").is_some_and(|e| !e.is_null()) {
                                return;
                            }
                            initialized = true;
                            let new_req = serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": 2,
                                "method": "session/new",
                                "params": {
                                    "cwd": cwd_str,
                                    "mcpServers": []
                                }
                            });
                            let new_line = format!("{new_req}\n");
                            if child_stdin.write_all(new_line.as_bytes()).await.is_err()
                                || child_stdin.flush().await.is_err()
                            {
                                return;
                            }
                        } else if initialized && resp_id == Some(2) {
                            if val.get("error").is_some_and(|e| !e.is_null()) {
                                return;
                            }
                            models = parse_acp_config_option_models(&val);
                            break val
                                .get("result")
                                .and_then(|r| json_non_empty(r, "sessionId"))
                                .map(ToOwned::to_owned);
                        }
                    }
                    ReadLineOutcome::Oversized { .. } => continue,
                    ReadLineOutcome::Eof => return,
                }
            };

            if let Some(sid) = temp_session_id {
                let close_req = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "session/close",
                    "params": { "sessionId": sid }
                });
                let close_line = format!("{close_req}\n");
                if child_stdin.write_all(close_line.as_bytes()).await.is_ok()
                    && child_stdin.flush().await.is_ok()
                {
                    let _ = tokio::time::timeout(Duration::from_millis(250), async {
                        loop {
                            match reader.next_line().await {
                                ReadLineOutcome::Line(line) => {
                                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                                        if v.get("method").is_none()
                                            && v.get("id").and_then(|i| i.as_u64()) == Some(3)
                                        {
                                            break;
                                        }
                                    }
                                }
                                ReadLineOutcome::Oversized { .. } => continue,
                                ReadLineOutcome::Eof => break,
                            }
                        }
                    })
                    .await;
                }
            }
        };
        let _ = tokio::time::timeout(timeout_dur, exchange).await;
    }

    signal_child_process_group(&mut child, ProcessSignal::Term, Duration::from_millis(500)).await;
    models
}

async fn probe_dsh_models(executable: &Path) -> Vec<ProviderModelInfo> {
    let args = vec!["--profile".to_string(), "acp".to_string()];
    let env = vec![(
        "DSH_PERMISSION_MODE".to_string(),
        dsh_permission_mode_env(AgentPermissionMode::VaultOnly).to_string(),
    )];
    probe_acp_models(executable, &args, &env, true, Duration::from_secs(4)).await
}

#[async_trait]
impl AgentAdapter for DshAdapter {
    fn id(&self) -> &'static str {
        "dsh"
    }
    fn display_name(&self) -> &'static str {
        "DSH (CLI)"
    }
    fn binary_name(&self) -> &'static str {
        "dsh"
    }
    fn preferred_executable(&self) -> Option<PathBuf> {
        Some(PathBuf::from(DSH_PREFERRED_EXECUTABLE))
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::AcpStdio,
            supports_resume: true,
            supports_permission_gate: true,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: false,
        }
    }
    async fn probe_models(&self, executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        Ok(probe_dsh_models(executable).await)
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        let model = validate_optional_model_arg(&TransportProtocol::AcpStdio, config.model)?;
        let resume_sid = validate_optional_cli_arg("resume_session_id", config.resume_session_id)?;
        Ok(Arc::new(AcpStdioSessionHandle {
            provider_id: "dsh",
            display_name: "DSH".to_string(),
            session_id,
            vault_root,
            executable,
            launch_args: vec!["--profile".to_string(), "acp".to_string()],
            launch_env: vec![(
                "DSH_PERMISSION_MODE".to_string(),
                dsh_permission_mode_env(config.permission_mode).to_string(),
            )],
            strip_git_env: true,
            permission_mode: config.permission_mode,
            model,
            external_session_id: Arc::new(Mutex::new(resume_sid)),
            next_rpc_id: Arc::new(AtomicU64::new(1)),
            process: Arc::new(Mutex::new(AcpProcessState::default())),
            active_turn: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            cancel_lock: Arc::new(Mutex::new(())),
            turn_done_notify: Arc::new(Notify::new()),
            pending_rpcs: Arc::new(Mutex::new(HashMap::new())),
            pending_permissions: Arc::new(Mutex::new(HashMap::new())),
            init_lock: Arc::new(Mutex::new(())),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        }))
    }
}

// ---------------------------------------------------------------------------
// 5b. Custom ACP Adapter (user-configured ACP JSON-RPC stdio command)
// ---------------------------------------------------------------------------

struct CustomAcpAdapter {
    store: crate::builtin_agent::AiProvidersStore,
}

impl CustomAcpAdapter {
    fn new(store: crate::builtin_agent::AiProvidersStore) -> Self {
        Self { store }
    }
}

#[async_trait]
impl AgentAdapter for CustomAcpAdapter {
    fn id(&self) -> &'static str {
        "custom_acp"
    }
    fn display_name(&self) -> &'static str {
        "自定义 ACP 助手"
    }
    async fn display_name_dynamic(&self) -> String {
        let cfg = self.store.get_custom_acp_config();
        let trimmed = cfg.display_label.trim();
        if trimmed.is_empty() {
            self.display_name().to_string()
        } else {
            trimmed.to_string()
        }
    }
    fn binary_name(&self) -> &'static str {
        "custom_acp"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::AcpStdio,
            supports_resume: true,
            supports_permission_gate: true,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: false,
        }
    }
    async fn resolve_executable(&self, override_path: Option<&str>) -> Option<PathBuf> {
        if let Some(ov) = override_path {
            return validate_executable_override(ov).ok();
        }
        let cfg = self.store.get_custom_acp_config();
        let cmd = cfg.command.trim();
        if cmd.is_empty() || cmd.contains('\0') {
            return None;
        }
        let path = Path::new(cmd);
        if path.is_absolute() {
            is_executable_file(path).then(|| path.to_path_buf())
        } else {
            find_executable(cmd, None).await
        }
    }
    async fn probe_models(&self, executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        let cfg = self.store.get_custom_acp_config();
        Ok(probe_acp_models(executable, &cfg.args, &[], false, Duration::from_secs(3)).await)
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        let model = validate_optional_model_arg(&TransportProtocol::AcpStdio, config.model)?;
        let resume_sid = validate_optional_cli_arg("resume_session_id", config.resume_session_id)?;
        let cfg = self.store.get_custom_acp_config();
        let display_name = {
            let trimmed = cfg.display_label.trim();
            if trimmed.is_empty() {
                self.display_name().to_string()
            } else {
                trimmed.to_string()
            }
        };
        Ok(Arc::new(AcpStdioSessionHandle {
            provider_id: "custom_acp",
            display_name,
            session_id,
            vault_root,
            executable,
            launch_args: cfg.args,
            launch_env: Vec::new(),
            strip_git_env: false,
            permission_mode: config.permission_mode,
            model,
            external_session_id: Arc::new(Mutex::new(resume_sid)),
            next_rpc_id: Arc::new(AtomicU64::new(1)),
            process: Arc::new(Mutex::new(AcpProcessState::default())),
            active_turn: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            cancel_lock: Arc::new(Mutex::new(())),
            turn_done_notify: Arc::new(Notify::new()),
            pending_rpcs: Arc::new(Mutex::new(HashMap::new())),
            pending_permissions: Arc::new(Mutex::new(HashMap::new())),
            init_lock: Arc::new(Mutex::new(())),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        }))
    }
}

pub fn extract_acp_permission_options(params: &serde_json::Value) -> (Option<String>, Option<String>) {
    let (mut allow_once, mut allow_fallback, mut reject_once, mut reject_fallback) = (None, None, None, None);
    if let Some(options) = json_array(params, "options") {
        for opt in options {
            let Some(option_id) = json_str(opt, "optionId") else { continue };
            let kind = json_str(opt, "kind").unwrap_or("").to_ascii_lowercase();
            let id_lower = option_id.to_ascii_lowercase();
            if kind == "allow_once" {
                allow_once = Some(option_id.to_string());
            } else if kind.starts_with("allow") || id_lower.contains("allow") || id_lower == "once" {
                allow_fallback.get_or_insert_with(|| option_id.to_string());
            } else if kind == "reject_once" {
                reject_once = Some(option_id.to_string());
            } else if kind.starts_with("reject") || id_lower.contains("reject") || id_lower.contains("deny") {
                reject_fallback.get_or_insert_with(|| option_id.to_string());
            }
        }
    }
    (allow_once.or(allow_fallback), reject_once.or(reject_fallback))
}

const MAX_SYMLINK_EXPANSIONS: usize = 40;

enum PathStep {
    Root(PathBuf),
    ParentDir,
    Normal(std::ffi::OsString),
}

fn enqueue_path_steps_front(path: &Path, queue: &mut std::collections::VecDeque<PathStep>) {
    use std::path::Component;

    let mut steps = Vec::new();
    let mut root_buf = PathBuf::new();
    let mut has_root = false;

    for comp in path.components() {
        match comp {
            Component::Prefix(prefix) => {
                root_buf.push(prefix.as_os_str());
                has_root = true;
            }
            Component::RootDir => {
                root_buf.push(comp.as_os_str());
                has_root = true;
            }
            other => {
                if has_root {
                    steps.push(PathStep::Root(std::mem::take(&mut root_buf)));
                    has_root = false;
                }
                match other {
                    Component::CurDir => {}
                    Component::ParentDir => steps.push(PathStep::ParentDir),
                    Component::Normal(p) => steps.push(PathStep::Normal(p.to_os_string())),
                    Component::Prefix(_) | Component::RootDir => unreachable!(),
                }
            }
        }
    }
    if has_root {
        steps.push(PathStep::Root(root_buf));
    }

    for step in steps.into_iter().rev() {
        queue.push_front(step);
    }
}

fn is_missing_or_not_dir_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::NotFound {
        return true;
    }
    #[cfg(unix)]
    if err.raw_os_error() == Some(libc::ENOTDIR) {
        return true;
    }
    #[cfg(windows)]
    if err.raw_os_error() == Some(267) {
        return true;
    }
    false
}

fn resolve_path_for_vault_check(vault_root: &Path, candidate: &Path) -> Option<PathBuf> {
    let mut current = if candidate.is_absolute() {
        PathBuf::new()
    } else {
        vault_root.to_path_buf()
    };
    let mut queue = std::collections::VecDeque::new();
    enqueue_path_steps_front(candidate, &mut queue);

    let mut symlink_expansions = 0usize;
    while let Some(step) = queue.pop_front() {
        match step {
            PathStep::Root(root) => {
                current = root;
            }
            PathStep::ParentDir => {
                if current.parent().is_some() {
                    current.pop();
                }
            }
            PathStep::Normal(part) => {
                let next = current.join(&part);
                match std::fs::symlink_metadata(&next) {
                    Ok(meta) if meta.file_type().is_symlink() => {
                        symlink_expansions += 1;
                        if symlink_expansions > MAX_SYMLINK_EXPANSIONS {
                            return None;
                        }
                        let target = std::fs::read_link(&next).ok()?;
                        if target.is_absolute() {
                            current.clear();
                        }
                        enqueue_path_steps_front(&target, &mut queue);
                    }
                    Ok(_) => {
                        current = std::fs::canonicalize(&next).unwrap_or(next);
                    }
                    Err(err) if is_missing_or_not_dir_error(&err) => {
                        current = next;
                    }
                    Err(_) => return None,
                }
            }
        }
    }

    Some(current)
}

fn is_path_outside_vault(vault_root: &Path, raw_path: &str) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        return true;
    }
    let canon_vault = match std::fs::canonicalize(vault_root) {
        Ok(p) => p,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let base = if vault_root.is_absolute() {
                PathBuf::new()
            } else {
                match std::env::current_dir() {
                    Ok(cwd) => cwd,
                    Err(_) => return true,
                }
            };
            match resolve_path_for_vault_check(&base, vault_root) {
                Some(p) => p,
                None => return true,
            }
        }
        Err(_) => return true,
    };
    let resolved = resolve_path_for_vault_check(&canon_vault, Path::new(trimmed));
    match resolved {
        Some(p) => !p.starts_with(&canon_vault),
        None => true,
    }
}

fn title_matches_prefix(title: &str, prefix: &str) -> bool {
    if let Some(rest) = title.strip_prefix(prefix) {
        rest.is_empty()
            || rest.starts_with(|c: char| {
                c.is_ascii_whitespace() || matches!(c, ':' | '(' | '[' | '/' | '-' | '_')
            })
    } else {
        false
    }
}

const ACP_RAW_INPUT_PATH_KEYS: &[&str] = &[
    "path", "filePath", "file_path", "file", "absolutePath", "absolute_path",
    "target", "targetPath", "target_path", "targetFile", "target_file",
    "directory", "directoryPath", "directory_path", "dir", "cwd", "workdir",
    "workingDirectory", "working_directory", "searchPath", "search_path",
    "searchDirectory", "search_directory", "source", "destination", "src", "dest",
    "dst", "oldPath", "newPath", "old_path", "new_path", "uri", "fileUri", "file_uri",
    "paths", "files", "targets", "directories", "dirs", "absolutePaths",
];

fn normalize_acp_path(raw: &str) -> Option<String> {
    let path = raw.trim();
    if path.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:")) {
        let url = tauri::Url::parse(path).ok()?;
        return url.to_file_path().ok()?.into_os_string().into_string().ok();
    }
    (!path.contains("://")).then(|| path.to_owned())
}

// Both permission checks walk exactly the same fields. Fail closed on commands,
// unresolved URIs and excessive nesting, even alongside a valid local path.
fn collect_raw_input_paths(val: &serde_json::Value, out: &mut Vec<String>) -> Option<()> {
    fn visit(
        value: &serde_json::Value,
        depth: usize,
        path_field: bool,
        out: &mut Vec<String>,
    ) -> Option<()> {
        if depth > 6 {
            return None;
        }
        match value {
            serde_json::Value::Object(obj) => {
                for (key, child) in obj {
                    if ["command", "cmd", "script"].iter().any(|k| key.eq_ignore_ascii_case(k))
                        && (child.as_str().is_some_and(|s| !s.trim().is_empty())
                            || child.as_array().is_some_and(|a| !a.is_empty()))
                    {
                        return None;
                    }
                    let is_path = ACP_RAW_INPUT_PATH_KEYS.iter().any(|k| key.eq_ignore_ascii_case(k));
                    visit(child, depth + 1, is_path, out)?;
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    visit(item, depth + 1, path_field, out)?;
                }
            }
            serde_json::Value::String(raw) if path_field => out.push(normalize_acp_path(raw)?),
            serde_json::Value::String(raw) if depth == 0 => {
                let raw = raw.trim();
                if raw.starts_with('{') || raw.starts_with('[') {
                    let parsed = serde_json::from_str(raw).ok()?;
                    visit(&parsed, depth + 1, false, out)?;
                }
            }
            _ => {}
        }
        Some(())
    }
    visit(val, 0, false, out)
}

fn raw_input_disallowed_in_vault_only(vault_root: &Path, val: &serde_json::Value) -> bool {
    let mut paths = Vec::new();
    collect_raw_input_paths(val, &mut paths).is_none()
        || paths.iter().any(|p| is_path_outside_vault(vault_root, p))
}

pub fn is_acp_permission_disallowed_in_vault_only(
    vault_root: &Path,
    params: &serde_json::Value,
) -> bool {
    let tool_call = params.get("toolCall");
    let kind = tool_call
        .and_then(|t| json_str(t, "kind"))
        .or_else(|| json_str(params, "kind"))
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if matches!(
        kind.as_str(),
        "execute" | "run_command" | "bash" | "shell" | "terminal" | "command" | "external" | "external_directory"
    ) {
        return true;
    }

    let title = tool_call
        .and_then(|t| json_str(t, "title"))
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    const DISALLOWED_TITLE_PREFIXES: &[&str] = &[
        "bash", "shell", "terminal", "execute", "run_command", "run command", "command", "external_directory",
    ];
    if DISALLOWED_TITLE_PREFIXES.iter().any(|prefix| title_matches_prefix(&title, prefix)) {
        return true;
    }
    [tool_call, Some(params)].into_iter().flatten().any(|source| {
        let outside = |raw: &str| {
            normalize_acp_path(raw).is_none_or(|p| is_path_outside_vault(vault_root, &p))
        };
        json_array(source, "locations").is_some_and(|locs| {
            locs.iter().filter_map(|loc| json_str(loc, "path")).any(outside)
        }) || source.get("rawInput").is_some_and(|raw| raw_input_disallowed_in_vault_only(vault_root, raw))
            || json_str(source, "path").is_some_and(outside)
    })
}

fn collect_acp_permission_target_paths(params: &serde_json::Value) -> Vec<String> {
    let mut paths = Vec::new();
    for source in [params.get("toolCall"), Some(params)].into_iter().flatten() {
        if let Some(locs) = json_array(source, "locations") {
            for path in locs.iter().filter_map(|loc| json_str(loc, "path")) {
                paths.push(normalize_acp_path(path).unwrap_or_default());
            }
        }
        if let Some(raw) = source.get("rawInput") {
            if collect_raw_input_paths(raw, &mut paths).is_none() {
                return Vec::new();
            }
        }
        if let Some(path) = json_str(source, "path") {
            paths.push(normalize_acp_path(path).unwrap_or_default());
        }
    }
    paths
}

fn is_path_covered_by_undo_snapshot(vault_root: &Path, raw_path: &str) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(canon_vault) = std::fs::canonicalize(vault_root) else {
        return false;
    };
    let Some(resolved) = resolve_path_for_vault_check(&canon_vault, Path::new(trimmed)) else {
        return false;
    };
    if !resolved.starts_with(&canon_vault) || resolved == canon_vault {
        return false;
    }
    let Ok(rel) = resolved.strip_prefix(&canon_vault) else {
        return false;
    };

    // Match snapshots::walk_vault_dir exclusions: skip dotfiles/dotdirs, .beread, and symlinks.
    let mut cur = canon_vault.clone();
    let mut saw_component = false;
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(os_name) => {
                saw_component = true;
                let name = os_name.to_string_lossy();
                if crate::fs::should_skip_entry_name(&name) || name.starts_with('.') {
                    return false;
                }
                cur.push(os_name);
                match std::fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() {
                            return false;
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => return false,
                }
            }
            _ => return false,
        }
    }
    if !saw_component {
        return false;
    }

    let Some(file_name) = resolved.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if crate::snapshots::is_known_binary_extension(file_name) {
        return false;
    }

    match std::fs::symlink_metadata(&resolved) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                return false;
            }
            if meta.len() > crate::snapshots::MAX_SNAPSHOT_FILE_BYTES as u64 {
                return false;
            }
            match std::fs::read(&resolved) {
                Ok(bytes) => !crate::snapshots::is_binary_content(&bytes),
                Err(_) => false,
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

fn can_auto_approve_acp_permission_in_vault_only(
    vault_root: &Path,
    params: &serde_json::Value,
    turn_snapshot: Option<(&SnapshotStore, &str)>,
) -> bool {
    if is_acp_permission_disallowed_in_vault_only(vault_root, params) {
        return false;
    }
    let tool_call = params.get("toolCall");
    let kind = tool_call
        .and_then(|t| json_str(t, "kind"))
        .or_else(|| json_str(params, "kind"))
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let title = tool_call
        .and_then(|t| json_str(t, "title"))
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    const DESTRUCTIVE_TITLE_PREFIXES: &[&str] = &["delete", "remove", "rm", "unlink"];
    if DESTRUCTIVE_TITLE_PREFIXES
        .iter()
        .any(|prefix| title_matches_prefix(&title, prefix))
    {
        return false;
    }

    let Ok(canon_vault) = std::fs::canonicalize(vault_root) else {
        return false;
    };
    let targets = collect_acp_permission_target_paths(params);
    if targets.is_empty() || targets.iter().any(|p| p.trim().is_empty()) {
        return false;
    }

    if matches!(
        kind.as_str(),
        "read"
            | "read_file"
            | "readfile"
            | "view"
            | "view_file"
            | "search"
            | "grep"
            | "find"
            | "glob"
            | "list"
            | "ls"
            | "list_dir"
    ) {
        return targets.iter().all(|p| !is_path_outside_vault(&canon_vault, p));
    }

    if matches!(
        kind.as_str(),
        "edit"
            | "edit_file"
            | "write"
            | "write_file"
            | "writefile"
            | "create"
            | "create_file"
            | "patch"
            | "apply_patch"
            | "replace"
            | "update_file"
    ) {
        let Some((store, turn_id)) = turn_snapshot else {
            return false;
        };
        return targets.iter().all(|p| {
            is_path_covered_by_undo_snapshot(&canon_vault, p)
                && resolve_path_for_vault_check(&canon_vault, Path::new(p)).is_some_and(|resolved| {
                    store.is_path_covered_in_turn_snapshot(&canon_vault, turn_id, &resolved)
                })
        });
    }

    false
}

fn format_jsonrpc_error(err_obj: &serde_json::Value) -> (String, String) {
    let code = err_obj
        .get("code")
        .and_then(|c| c.as_i64().map(|n| n.to_string()).or_else(|| c.as_str().map(ToOwned::to_owned)))
        .unwrap_or_else(|| "UNKNOWN".to_string());
    let message = json_str(err_obj, "message").unwrap_or("JSON-RPC error").to_string();
    let data_detail = err_obj
        .get("data")
        .filter(|d| !d.is_null())
        .map(|d| d.as_str().map(ToOwned::to_owned).unwrap_or_else(|| d.to_string()));
    let full_msg = match data_detail {
        Some(d) if !d.is_empty() => format!("{message}: {d}"),
        _ => message,
    };
    (format!("ACP_ERROR_{code}"), full_msg)
}

fn classify_acp_file_touch(tool_kind: &str) -> Option<&'static str> {
    match tool_kind.trim().to_ascii_lowercase().as_str() {
        "read" | "read_file" | "readfile" | "view" | "view_file" => Some("read"),
        "edit"
        | "edit_file"
        | "write"
        | "write_file"
        | "writefile"
        | "create"
        | "create_file"
        | "patch"
        | "apply_patch"
        | "replace"
        | "update_file" => Some("write"),
        "delete" | "delete_file" | "remove" | "rm" | "unlink" => Some("delete"),
        _ => None,
    }
}

fn extract_acp_location_paths(update: &serde_json::Value) -> Vec<String> {
    let mut paths = Vec::new();
    if let Some(arr) = json_array(update, "locations") {
        for loc in arr {
            if let Some(p) = json_str(loc, "path") {
                if let Some(norm) = normalize_acp_path(p) {
                    push_unique_path(&mut paths, norm.trim());
                }
            }
        }
    }
    if let Some(raw) = update.get("rawInput") {
        let mut raw_paths = Vec::new();
        if collect_raw_input_paths(raw, &mut raw_paths).is_some() {
            for p in raw_paths {
                push_unique_path(&mut paths, p.trim());
            }
        }
    }
    if let Some(p) = json_str(update, "path").and_then(normalize_acp_path) {
        push_unique_path(&mut paths, p.trim());
    }
    paths
}

fn record_acp_approved_write_targets(
    pending_writes: &mut PendingToolFileTouches,
    params: &serde_json::Value,
) {
    let tool_call = params.get("toolCall");
    let kind = tool_call
        .and_then(|t| json_str(t, "kind"))
        .or_else(|| json_str(params, "kind"))
        .unwrap_or("");
    if classify_acp_file_touch(kind) != Some("write") {
        return;
    }
    let call_id = tool_call
        .and_then(|t| json_str(t, "toolCallId"))
        .or_else(|| json_str(params, "toolCallId"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("acp-approved-write");
    pending_writes.record_kind(call_id, "write");
    for path in collect_acp_permission_target_paths(params) {
        if !path.trim().is_empty() {
            pending_writes.defer_write(call_id, path, "write".to_string());
        }
    }
}

fn parse_acp_update_with_state(
    params: &serde_json::Value,
    turn_id: &str,
    pending_writes: &mut PendingToolFileTouches,
) -> Vec<UnifiedAgentEvent> {
    let mut events = Vec::new();
    let update = params.get("update").unwrap_or(params);
    let kind = json_str_any(update, &["sessionUpdate", "type"]).unwrap_or("");

    match kind {
        "agent_message_chunk" | "agent_thought_chunk" => {
            if let Some(text) = update.get("content").and_then(|c| json_str(c, "text")) {
                push_delta(&mut events, turn_id, kind == "agent_thought_chunk", text);
            }
        }
        "tool_call" => {
            let call_id = json_str(update, "toolCallId").unwrap_or("acp-call").to_string();
            let tool_name = json_str_any(update, &["title", "kind"]).unwrap_or("tool").to_string();
            events.push(UnifiedAgentEvent::ToolCallStart {
                turn_id: turn_id.to_string(),
                call_id: call_id.clone(),
                tool_name,
                input_preview: json_preview(update.get("rawInput"), 200),
            });
            if let Some(tk) = json_str(update, "kind").and_then(classify_acp_file_touch) {
                pending_writes.record_kind(&call_id, tk);
                for path in extract_acp_location_paths(update) {
                    push_or_defer_file_touch(&mut events, pending_writes, turn_id, &call_id, path, tk, true);
                }
            }
        }
        "tool_call_update" => {
            let call_id = json_str(update, "toolCallId").unwrap_or("acp-call").to_string();
            let status = json_str(update, "status").unwrap_or("");
            let touch_kind = json_str(update, "kind")
                .and_then(classify_acp_file_touch)
                .map(|tk| {
                    pending_writes.record_kind(&call_id, tk);
                    tk.to_string()
                })
                .or_else(|| pending_writes.get_kind(&call_id).map(ToOwned::to_owned));

            if let Some(ref tk) = touch_kind {
                for path in extract_acp_location_paths(update) {
                    push_or_defer_file_touch(&mut events, pending_writes, turn_id, &call_id, path, tk, status != "failed");
                }
            }

            if status == "completed" || status == "failed" {
                let ok = status == "completed";
                events.extend(pending_writes.resolve(&call_id, ok, turn_id));
                let summary = extract_json_summary(update.get("content"))
                    .or_else(|| extract_json_summary(update.get("rawOutput")))
                    .or_else(|| extract_json_summary(update.get("error")))
                    .or_else(|| (!ok).then(|| json_str(update, "title").and_then(normalize_tool_summary)).flatten());
                events.push(UnifiedAgentEvent::ToolCallEnd {
                    turn_id: turn_id.to_string(), call_id, ok, summary,
                });
            }
        }
        _ => {}
    }

    events
}

#[allow(dead_code)]
pub fn parse_acp_update(params: &serde_json::Value, turn_id: &str) -> Vec<UnifiedAgentEvent> {
    let mut pending_writes = PendingToolFileTouches::default();
    parse_acp_update_with_state(params, turn_id, &mut pending_writes)
}

async fn send_acp_rpc_raw(
    next_rpc_id: &AtomicU64,
    pending_rpcs: &Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>,
    stdin_tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: serde_json::Value,
    pipe_err_msg: String,
) -> Result<(u64, oneshot::Receiver<serde_json::Value>), CommandError> {
    let rpc_id = next_rpc_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel::<serde_json::Value>();
    pending_rpcs.lock().await.insert(rpc_id, tx);
    let req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": rpc_id,
        "method": method,
        "params": params
    });
    if stdin_tx.send(req.to_string()).is_err() {
        pending_rpcs.lock().await.remove(&rpc_id);
        return Err(CommandError::new("ACP_PIPE_CLOSED", pipe_err_msg));
    }
    Ok((rpc_id, rx))
}

async fn send_acp_rpc(
    next_rpc_id: &AtomicU64,
    pending_rpcs: &Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>,
    stdin_tx: &mpsc::UnboundedSender<String>,
    display_name: &str,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, CommandError> {
    let (rpc_id, rx) = send_acp_rpc_raw(
        next_rpc_id,
        pending_rpcs,
        stdin_tx,
        method,
        params,
        format!("Failed to write ACP request '{method}' to {display_name} stdin"),
    )
    .await?;

    let resp = match tokio::time::timeout(Duration::from_secs(30), rx).await {
        Ok(Ok(val)) => val,
        Ok(Err(_)) => {
            return Err(CommandError::new(
                "ACP_ENDED",
                format!("{display_name} ACP closed before responding to '{method}'"),
            ));
        }
        Err(_) => {
            pending_rpcs.lock().await.remove(&rpc_id);
            return Err(CommandError::new(
                "ACP_TIMEOUT",
                format!("Timed out waiting for {display_name} ACP '{method}' response"),
            ));
        }
    };

    if let Some(err_obj) = resp.get("error") {
        let (code, msg) = format_jsonrpc_error(err_obj);
        return Err(CommandError::new(code, msg));
    }

    Ok(resp)
}

fn send_acp_permission_response(
    stdin_tx: &mpsc::UnboundedSender<String>,
    rpc_id: &serde_json::Value,
    approved: bool,
    allow_opt: Option<String>,
    reject_opt: Option<String>,
) {
    let outcome = if approved {
        serde_json::json!({ "outcome": "selected", "optionId": allow_opt.unwrap_or_else(|| "allow_once".to_string()) })
    } else if let Some(reject_id) = reject_opt {
        serde_json::json!({ "outcome": "selected", "optionId": reject_id })
    } else {
        serde_json::json!({ "outcome": "cancelled" })
    };
    let resp = serde_json::json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "outcome": outcome } });
    let _ = stdin_tx.send(resp.to_string());
}

fn build_acp_cancel_notification(sid: &str) -> serde_json::Value {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "session/cancel",
        "params": { "sessionId": sid }
    })
}

async fn cancel_pending_permissions(
    pending_permissions: &Mutex<HashMap<String, PendingAcpPermission>>,
    stdin_tx: Option<&mpsc::UnboundedSender<String>>,
) {
    let drained_perms: Vec<PendingAcpPermission> = pending_permissions
        .lock()
        .await
        .drain()
        .map(|(_, p)| p)
        .collect();
    if let Some(tx) = stdin_tx {
        for perm in drained_perms {
            send_acp_permission_response(tx, &perm.rpc_id, false, None, None);
        }
    }
}

async fn take_active_turn_if(
    active_turn_store: &Mutex<Option<AcpActiveTurn>>,
    turn_id: &str,
) -> Option<AcpActiveTurn> {
    let mut guard = active_turn_store.lock().await;
    (guard.as_ref().map(|t| t.turn_id.as_str()) == Some(turn_id)).then(|| guard.take()).flatten()
}

async fn read_acp_stderr_tail(process_state: &Mutex<AcpProcessState>) -> String {
    let tail_arc = process_state.lock().await.stderr_tail.clone();
    let tail = tail_arc.lock().await.clone();
    tail
}

fn sync_acp_coalescer(
    coalescer: &mut DeltaCoalescer,
    cached_turn_id: &mut Option<String>,
    cached_on_event: &mut Option<Channel<UnifiedAgentEvent>>,
    turn: &AcpActiveTurn,
) {
    if cached_turn_id.as_deref() != Some(turn.turn_id.as_str()) {
        if let Some(ref prev_on_event) = cached_on_event {
            coalescer.flush(prev_on_event);
        }
        *cached_turn_id = Some(turn.turn_id.clone());
        *cached_on_event = Some(turn.on_event.clone());
    }
}

async fn finish_acp_turn(
    mut turn: AcpActiveTurn,
    outcome: TurnOutcome,
    active_turn_cancelled: &Mutex<Option<Arc<AtomicBool>>>,
    turn_busy: &AtomicBool,
    turn_done_notify: &Notify,
) {
    turn.tracker
        .extend_attributed_writes(turn.pending_writes.drain_attributed_writes());
    let attributed_writes = turn.tracker.take_attributed_writes();
    clear_turn_cancel_flag(active_turn_cancelled, &turn.cancelled).await;
    turn_busy.store(false, Ordering::SeqCst);
    turn_done_notify.notify_waiters();
    if let Some(tx) = turn.completion_tx.take() {
        let _ = tx.send(TurnCompletion::new(outcome, attributed_writes));
    }
}

#[allow(clippy::too_many_arguments)]
async fn create_acp_session(
    next_rpc_id: &AtomicU64,
    pending_rpcs: &Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>,
    stdin_tx: &mpsc::UnboundedSender<String>,
    provider_id: &str,
    display_name: &str,
    vault_root: &Path,
    ext_sid_store: &Mutex<Option<String>>,
    session_id: &str,
    on_event: &Channel<UnifiedAgentEvent>,
) -> Result<String, CommandError> {
    let vault_str = vault_root.to_string_lossy().into_owned();
    let new_resp = send_acp_rpc(
        next_rpc_id,
        pending_rpcs,
        stdin_tx,
        display_name,
        "session/new",
        serde_json::json!({
            "cwd": vault_str,
            "mcpServers": []
        }),
    )
    .await?;
    let new_sid = new_resp
        .get("result")
        .and_then(|r| r.get("sessionId"))
        .and_then(|v| v.as_str())
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            CommandError::new(
                "ACP_PROTOCOL_ERROR",
                format!("{display_name} ACP session/new response missing result.sessionId"),
            )
        })?;
    bind_external_session_id(
        ext_sid_store,
        session_id,
        provider_id,
        Some(new_sid.clone()),
        false,
        on_event,
        None,
    )
    .await;
    Ok(new_sid)
}

async fn apply_acp_model_option(
    next_rpc_id: &AtomicU64,
    pending_rpcs: &Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>,
    stdin_tx: &mpsc::UnboundedSender<String>,
    display_name: &str,
    acp_sid: &str,
    model: Option<&str>,
) -> Result<(), CommandError> {
    let Some(m) = model else {
        return Ok(());
    };
    let option_value = decode_acp_model_option_value(m);
    send_acp_rpc(
        next_rpc_id,
        pending_rpcs,
        stdin_tx,
        display_name,
        "session/set_config_option",
        serde_json::json!({
            "sessionId": acp_sid,
            "configId": "model",
            "value": option_value
        }),
    )
    .await?;
    Ok(())
}

async fn dispatch_acp_prompt(
    next_rpc_id: &AtomicU64,
    pending_rpcs: &Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>,
    stdin_tx: &mpsc::UnboundedSender<String>,
    display_name: &str,
    acp_sid: &str,
    prompt_text: &str,
) -> Result<(u64, oneshot::Receiver<serde_json::Value>), CommandError> {
    send_acp_rpc_raw(
        next_rpc_id,
        pending_rpcs,
        stdin_tx,
        "session/prompt",
        serde_json::json!({
            "sessionId": acp_sid,
            "prompt": [{ "type": "text", "text": prompt_text }]
        }),
        format!("Failed to send prompt to {display_name} ACP process"),
    )
    .await
}

async fn teardown_acp_process(
    process: &Mutex<AcpProcessState>,
    pending_rpcs: &Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>,
    pending_permissions: &Mutex<HashMap<String, PendingAcpPermission>>,
    cancel_lock: &Mutex<()>,
) {
    let _cancel_guard = cancel_lock.lock().await;
    let child_opt = process.lock().await.reset_and_take_child(true);
    pending_rpcs.lock().await.clear();
    pending_permissions.lock().await.clear();
    if let Some(mut child) = child_opt {
        signal_child_process_group(&mut child, ProcessSignal::Term, TERM_GRACE_TIMEOUT).await;
    }
}

impl AcpStdioSessionHandle {
    async fn teardown_process(&self) {
        teardown_acp_process(
            &self.process,
            &self.pending_rpcs,
            &self.pending_permissions,
            &self.cancel_lock,
        )
        .await;
    }

    async fn send_cancel_notifications(&self) {
        if let Some(flag) = self.active_turn_cancelled.lock().await.as_ref() {
            flag.store(true, Ordering::SeqCst);
        }
        if let Some(turn) = self.active_turn.lock().await.as_ref() {
            turn.cancelled.store(true, Ordering::SeqCst);
        }

        let (stdin_tx, acp_sid) = {
            let proc = self.process.lock().await;
            (proc.stdin_tx.clone(), proc.acp_session_id.clone())
        };
        cancel_pending_permissions(&self.pending_permissions, stdin_tx.as_ref()).await;

        if let (Some(tx), Some(sid)) = (stdin_tx, acp_sid) {
            let _ = tx.send(build_acp_cancel_notification(&sid).to_string());
        }
    }

    async fn send_rpc(
        &self,
        stdin_tx: &mpsc::UnboundedSender<String>,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, CommandError> {
        send_acp_rpc(
            &self.next_rpc_id,
            &self.pending_rpcs,
            stdin_tx,
            &self.display_name,
            method,
            params,
        )
        .await
    }

    async fn ensure_connected(
        &self,
        on_event: &Channel<UnifiedAgentEvent>,
        turn_cancelled: &Arc<AtomicBool>,
    ) -> Result<
        (
            mpsc::UnboundedSender<String>,
            String,
            bool,
            bool,
            Option<String>,
        ),
        CommandError,
    > {
        let _init_guard = self.init_lock.lock().await;

        if self.closed.load(Ordering::SeqCst) {
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }

        let dead_child = {
            let mut proc = self.process.lock().await;
            let child_alive = proc
                .child
                .as_mut()
                .map(|c| matches!(c.try_wait(), Ok(None)))
                .unwrap_or(false);
            if child_alive && proc.reader_alive {
                if let (Some(tx), Some(sid)) = (proc.stdin_tx.clone(), proc.acp_session_id.clone()) {
                    let unverified_resumed = proc.unverified_resumed_sid.clone();
                    return Ok((tx, sid, false, false, unverified_resumed));
                }
            }
            proc.reset_and_take_child(true)
        };
        if let Some(mut dead) = dead_child {
            let _cancel_guard = self.cancel_lock.lock().await;
            signal_child_process_group(&mut dead, ProcessSignal::Term, TERM_GRACE_TIMEOUT).await;
        }

        let joined_path = build_joined_path_env().await;
        let mut cmd = build_acp_command(
            &self.executable,
            &self.vault_root,
            &joined_path,
            &self.launch_args,
            &self.launch_env,
            self.strip_git_env,
        );

        let mut child = spawn_with_process_group(&mut cmd)?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr_handle = spawn_stderr_drain(child.stderr.take());

        let my_gen = {
            let mut proc = self.process.lock().await;
            if self.closed.load(Ordering::SeqCst) || turn_cancelled.load(Ordering::SeqCst) {
                drop(proc);
                drop(stdin);
                if let Some(out) = stdout {
                    let _ = spawn_stdout_drain(out);
                }
                let _cancel_guard = self.cancel_lock.lock().await;
                signal_child_process_group(&mut child, ProcessSignal::Term, TERM_GRACE_TIMEOUT).await;
                return Err(CommandError::new(
                    "CANCELLED",
                    format!("{} ACP launch cancelled", self.display_name),
                ));
            }
            proc.generation = proc.generation.wrapping_add(1);
            proc.child = Some(child);
            proc.generation
        };

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        if let Some(mut child_stdin) = stdin {
            let writer_proc = self.process.clone();
            let writer_rpcs = self.pending_rpcs.clone();
            tokio::spawn(async move {
                while let Some(msg) = stdin_rx.recv().await {
                    if child_stdin.write_all(msg.as_bytes()).await.is_err()
                        || child_stdin.write_all(b"\n").await.is_err()
                    {
                        if writer_proc.lock().await.generation == my_gen {
                            writer_rpcs.lock().await.clear();
                        }
                        break;
                    }
                    let _ = child_stdin.flush().await;
                }
            });
        }

        let stderr_tail_arc = Arc::new(Mutex::new(String::new()));
        let stderr_done_flag = Arc::new(AtomicBool::new(false));
        let stderr_done_notify = Arc::new(Notify::new());
        let stderr_tail_writer = stderr_tail_arc.clone();
        let stderr_done_flag_writer = stderr_done_flag.clone();
        let stderr_done_notify_writer = stderr_done_notify.clone();
        tokio::spawn(async move {
            let tail = stderr_handle.await.unwrap_or_default();
            *stderr_tail_writer.lock().await = tail;
            stderr_done_flag_writer.store(true, Ordering::SeqCst);
            stderr_done_notify_writer.notify_waiters();
        });

        {
            let mut proc = self.process.lock().await;
            proc.stdin_tx = Some(stdin_tx.clone());
            proc.stderr_tail = stderr_tail_arc.clone();
            proc.reader_alive = true;
        }

        let process_state = self.process.clone();
        let active_turn_store = self.active_turn.clone();
        let active_turn_cancelled = self.active_turn_cancelled.clone();
        let turn_done_notify = self.turn_done_notify.clone();
        let turn_busy = self.turn_busy.clone();
        let closed = self.closed.clone();
        let pending_rpcs = self.pending_rpcs.clone();
        let pending_perms = self.pending_permissions.clone();
        let stdin_tx_reader = stdin_tx.clone();
        let permission_mode = self.permission_mode;
        let vault_root_reader = self.vault_root.clone();
        let display_name_reader = self.display_name.clone();

        tokio::spawn(async move {
            let mut coalescer = DeltaCoalescer::default();
            let mut cached_turn_id: Option<String> = None;
            let mut cached_on_event: Option<Channel<UnifiedAgentEvent>> = None;

            if let Some(out) = stdout {
                let mut reader = BoundedLineReader::new(BufReader::new(out));
                loop {
                    let line = match read_next_line_with_coalescer(
                        &mut reader,
                        &mut coalescer,
                        cached_on_event.as_ref(),
                    )
                    .await
                    {
                        ReadLineOutcome::Line(line) => line,
                        ReadLineOutcome::Oversized { max_bytes } => {
                            if process_state.lock().await.generation != my_gen {
                                break;
                            }
                            let msg = format_oversized_line_message(max_bytes);
                            log::warn!("{display_name_reader} ACP output line exceeded limit: {msg}");
                            let maybe_turn = active_turn_store.lock().await.take();
                            if let Some(mut turn) = maybe_turn {
                                if let Some(rpc_id) = turn.prompt_rpc_id.take() {
                                    pending_rpcs.lock().await.remove(&rpc_id);
                                }
                                cancel_pending_permissions(&pending_perms, Some(&stdin_tx_reader)).await;
                                if let Some(sid) = process_state.lock().await.acp_session_id.clone() {
                                    let _ = stdin_tx_reader.send(build_acp_cancel_notification(&sid).to_string());
                                }
                                finish_acp_turn(
                                    turn,
                                    TurnOutcome::Error {
                                        code: "OUTPUT_LINE_TOO_LARGE".to_string(),
                                        message: msg,
                                        recoverable: true,
                                    },
                                    &active_turn_cancelled,
                                    &turn_busy,
                                    &turn_done_notify,
                                )
                                .await;
                            }
                            cached_turn_id = None;
                            cached_on_event = None;
                            continue;
                        }
                        ReadLineOutcome::Eof => break,
                    };

                    if process_state.lock().await.generation != my_gen {
                        break;
                    }
                    let Ok(msg) = serde_json::from_str::<serde_json::Value>(&line) else {
                        continue;
                    };

                    let method_opt = json_str(&msg, "method");
                    let id_opt = msg.get("id").filter(|v| !v.is_null());

                    match (method_opt, id_opt) {
                        // 1. JSON-RPC Response (no method field, has id)
                        (None, Some(id_val)) => {
                            if let Some(ref on_event) = cached_on_event {
                                coalescer.flush(on_event);
                            } else {
                                coalescer.flush_with(|_| {});
                            }
                            if let Some(rpc_id) = id_val.as_u64() {
                                if let Some(waiter) = pending_rpcs.lock().await.remove(&rpc_id) {
                                    let _ = waiter.send(msg);
                                }
                            }
                        }
                        // 2. Server-initiated JSON-RPC Request (has both method and id)
                        (Some(method), Some(rpc_id)) => {
                            if method == "session/request_permission" {
                                let params = msg.get("params").cloned().unwrap_or_default();
                                let (allow_opt, reject_opt) = extract_acp_permission_options(&params);
                                let active = active_turn_store
                                    .lock()
                                    .await
                                    .as_ref()
                                    .filter(|t| !t.cancelled.load(Ordering::SeqCst))
                                    .map(|t| (t.turn_id.clone(), t.snapshot_store.clone()));
                                let Some((turn_id, snapshot_store)) = active else {
                                    send_acp_permission_response(&stdin_tx_reader, rpc_id, false, None, reject_opt);
                                    continue;
                                };
                                if permission_mode == AgentPermissionMode::FullAccess {
                                    if let Some(turn) = active_turn_store
                                        .lock()
                                        .await
                                        .as_mut()
                                        .filter(|t| t.turn_id == turn_id && !t.cancelled.load(Ordering::SeqCst))
                                    {
                                        record_acp_approved_write_targets(&mut turn.pending_writes, &params);
                                    }
                                    send_acp_permission_response(&stdin_tx_reader, rpc_id, true, allow_opt, None);
                                } else if is_acp_permission_disallowed_in_vault_only(&vault_root_reader, &params) {
                                    send_acp_permission_response(&stdin_tx_reader, rpc_id, false, None, reject_opt);
                                } else if can_auto_approve_acp_permission_in_vault_only(
                                    &vault_root_reader,
                                    &params,
                                    snapshot_store.as_ref().map(|s| (s, turn_id.as_str())),
                                ) {
                                    if let Some(turn) = active_turn_store
                                        .lock()
                                        .await
                                        .as_mut()
                                        .filter(|t| t.turn_id == turn_id && !t.cancelled.load(Ordering::SeqCst))
                                    {
                                        record_acp_approved_write_targets(&mut turn.pending_writes, &params);
                                    }
                                    send_acp_permission_response(&stdin_tx_reader, rpc_id, true, allow_opt, None);
                                } else {
                                    let mut turn_guard = active_turn_store.lock().await;
                                    if let Some(turn) = turn_guard
                                        .as_mut()
                                        .filter(|t| !t.cancelled.load(Ordering::SeqCst))
                                    {
                                        let req_id = Uuid::new_v4().to_string();
                                        pending_perms.lock().await.insert(
                                            req_id.clone(),
                                            PendingAcpPermission {
                                                rpc_id: rpc_id.clone(),
                                                allow_option_id: allow_opt,
                                                reject_option_id: reject_opt.clone(),
                                            },
                                        );

                                        let tool_call = params.get("toolCall");
                                        let action = tool_call
                                            .and_then(|t| json_str(t, "kind"))
                                            .unwrap_or("write_file")
                                            .to_string();
                                        let target = tool_call
                                            .and_then(|t| json_array(t, "locations"))
                                            .and_then(|arr| arr.first())
                                            .and_then(|loc| json_str(loc, "path"))
                                            .or_else(|| json_str(&params, "sessionId"))
                                            .unwrap_or_default()
                                            .to_string();
                                        let detail = tool_call
                                            .and_then(|t| json_str(t, "title"))
                                            .unwrap_or("Agent tool request")
                                            .to_string();

                                        sync_acp_coalescer(
                                            &mut coalescer, &mut cached_turn_id, &mut cached_on_event, turn,
                                        );
                                        coalescer.flush(&turn.on_event);
                                        let send_res = turn.on_event.send(UnifiedAgentEvent::PermissionRequest {
                                            turn_id: turn.turn_id.clone(),
                                            request_id: req_id.clone(),
                                            action,
                                            target,
                                            detail,
                                        });
                                        if send_res.is_err() {
                                            pending_perms.lock().await.remove(&req_id);
                                            send_acp_permission_response(&stdin_tx_reader, rpc_id, false, None, reject_opt);
                                        }
                                    } else {
                                        drop(turn_guard);
                                        send_acp_permission_response(&stdin_tx_reader, rpc_id, false, None, reject_opt);
                                    }
                                }
                            } else {
                                let err_resp = serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": rpc_id,
                                    "error": { "code": -32601, "message": format!("Unsupported client method: {method}") }
                                });
                                let _ = stdin_tx_reader.send(err_resp.to_string());
                            }
                        }
                        // 3. Server JSON-RPC Notification (has method, no id)
                        (Some(method), None) => {
                            if method == "session/update" {
                                if let Some(params) = msg.get("params") {
                                    if let Some(turn) = active_turn_store.lock().await.as_mut() {
                                        sync_acp_coalescer(
                                            &mut coalescer,
                                            &mut cached_turn_id,
                                            &mut cached_on_event,
                                            turn,
                                        );
                                        let events = parse_acp_update_with_state(
                                            params,
                                            &turn.turn_id,
                                            &mut turn.pending_writes,
                                        );
                                        turn.tracker.extend_attributed_writes(
                                            turn.pending_writes.drain_attributed_writes(),
                                        );
                                        for ev in events {
                                            turn.tracker.observe(&ev);
                                            coalescer.send(ev, &turn.on_event);
                                        }
                                    } else if cached_turn_id.is_some() {
                                        if let Some(ref prev_on_event) = cached_on_event {
                                            coalescer.flush(prev_on_event);
                                        }
                                        cached_turn_id = None;
                                        cached_on_event = None;
                                    }
                                }
                            }
                        }
                        (None, None) => {}
                    }
                }
            }

            if let Some(ref on_event) = cached_on_event {
                coalescer.flush(on_event);
            }

            let (is_current_gen, child_to_reap) = {
                let mut proc = process_state.lock().await;
                if proc.generation == my_gen {
                    (true, proc.reset_and_take_child(false))
                } else {
                    (false, None)
                }
            };
            if !is_current_gen {
                return;
            }
            if let Some(mut c) = child_to_reap {
                let _ = reap_child_bounded(
                    &mut c,
                    POST_TERMINAL_TIMEOUT,
                    ProcessSignal::Term,
                    TERM_GRACE_TIMEOUT,
                    || closed.load(Ordering::SeqCst),
                )
                .await;
            }

            if !stderr_done_flag.load(Ordering::SeqCst) {
                let notified = stderr_done_notify.notified();
                if !stderr_done_flag.load(Ordering::SeqCst) {
                    let _ = tokio::time::timeout(Duration::from_millis(250), notified).await;
                }
            }

            if process_state.lock().await.generation != my_gen {
                return;
            }
            let maybe_turn = active_turn_store.lock().await.take();
            pending_rpcs.lock().await.clear();
            pending_perms.lock().await.clear();

            if let Some(turn) = maybe_turn {
                let outcome = if turn.cancelled.load(Ordering::SeqCst)
                    || closed.load(Ordering::SeqCst)
                {
                    TurnOutcome::Cancelled
                } else {
                    let stderr_tail = stderr_tail_arc.lock().await.clone();
                    log::error!(
                        "{display_name_reader} ACP session ended before turn completion (turn={}, code=ACP_ENDED)",
                        turn.turn_id
                    );
                    let msg = if stderr_tail.is_empty() {
                        format!("{display_name_reader} ACP session ended before turn completion")
                    } else {
                        format!("{display_name_reader} ACP exited with error: {stderr_tail}")
                    };
                    TurnOutcome::Error {
                        code: "ACP_ENDED".to_string(),
                        message: msg,
                        recoverable: true,
                    }
                };
                finish_acp_turn(
                    turn,
                    outcome,
                    &active_turn_cancelled,
                    &turn_busy,
                    &turn_done_notify,
                )
                .await;
            }
        });

        // ACP initialize handshake
        if let Err(err) = self
            .send_rpc(
                &stdin_tx,
                "initialize",
                serde_json::json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": { "name": "BeRead", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await
        {
            self.teardown_process().await;
            return Err(err);
        }

        let vault_str = self.vault_root.to_string_lossy().into_owned();
        let mut acp_sid: Option<String> = None;
        let mut resume_fell_back = false;
        let mut used_resume_sid: Option<String> = None;
        let resume_sid = self.external_session_id.lock().await.clone();

        if let Some(ref rsid) = resume_sid {
            let resume_params = serde_json::json!({
                "sessionId": rsid,
                "cwd": vault_str,
                "mcpServers": []
            });
            let resume_result = match self
                .send_rpc(&stdin_tx, "session/resume", resume_params.clone())
                .await
            {
                Ok(resp) => Ok(resp),
                Err(err) if err.code == "ACP_ERROR_-32601" => {
                    self.send_rpc(&stdin_tx, "session/load", resume_params).await
                }
                Err(err) => Err(err),
            };
            match resume_result {
                Ok(_) => {
                    acp_sid = Some(rsid.clone());
                    used_resume_sid = Some(rsid.clone());
                }
                Err(err) => {
                    let combined = err.message.to_ascii_lowercase();
                    let retryable = is_retryable_resume_error(&err.code, &err.message, "")
                        || (err.code.starts_with("ACP_ERROR_")
                            && !has_non_retryable_error_signal(&err.code, &combined));
                    if !turn_cancelled.load(Ordering::SeqCst)
                        && !self.closed.load(Ordering::SeqCst)
                        && retryable
                    {
                        resume_fell_back = true;
                        clear_external_session_id(
                            &self.external_session_id,
                            &self.session_id,
                            self.provider_id,
                            Some(format!("session/resume failed: {}", err.message)),
                            on_event,
                        )
                        .await;
                    } else {
                        self.teardown_process().await;
                        return Err(err);
                    }
                }
            }
        }

        let (sid, is_fresh_session) = match acp_sid {
            Some(s) => (s, false),
            None => match create_acp_session(
                &self.next_rpc_id,
                &self.pending_rpcs,
                &stdin_tx,
                self.provider_id,
                &self.display_name,
                &self.vault_root,
                &self.external_session_id,
                &self.session_id,
                on_event,
            )
            .await
            {
                Ok(new_sid) => (new_sid, true),
                Err(err) => {
                    self.teardown_process().await;
                    return Err(err);
                }
            },
        };

        if let Err(err) = apply_acp_model_option(
            &self.next_rpc_id,
            &self.pending_rpcs,
            &stdin_tx,
            &self.display_name,
            &sid,
            self.model.as_deref(),
        )
        .await
        {
            self.teardown_process().await;
            return Err(err);
        }

        if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
            self.teardown_process().await;
            return Err(CommandError::new(
                "CANCELLED",
                format!("{} ACP launch cancelled", self.display_name),
            ));
        }

        {
            let mut proc = self.process.lock().await;
            proc.acp_session_id = Some(sid.clone());
            proc.unverified_resumed_sid = used_resume_sid.clone();
        }
        Ok((
            stdin_tx,
            sid,
            is_fresh_session,
            resume_fell_back,
            used_resume_sid,
        ))
    }
}

#[async_trait]
impl AgentSessionHandle for AcpStdioSessionHandle {
    fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    async fn send_turn(
        &self,
        req: TurnRequest,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnCompletion>,
    ) -> Result<(), CommandError> {
        let mut busy_guard = acquire_turn_slot(
            &self.closed,
            &self.turn_busy,
            Some(self.turn_done_notify.clone()),
            &format!("A {} turn is still running in this session", self.display_name),
        )?;

        let TurnRequest {
            snapshot_store,
            turn_id,
            prompt,
            context,
            handoff,
            fallback_handoff,
            surface,
        } = req;

        let turn_cancelled = Arc::new(AtomicBool::new(false));
        *self.active_turn_cancelled.lock().await = Some(turn_cancelled.clone());

        let (stdin_tx, sid, is_fresh_session, resume_fell_back, used_resume_sid) =
            match self.ensure_connected(&on_event, &turn_cancelled).await {
                Ok(conn) => conn,
                Err(err) => {
                    clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                    busy_guard.release();
                    if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
                        let _ = completion_tx.send(TurnCompletion::without_writes(TurnOutcome::Cancelled));
                        return Ok(());
                    }
                    return Err(err);
                }
            };

        if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
            busy_guard.release();
            let _ = completion_tx.send(TurnCompletion::without_writes(TurnOutcome::Cancelled));
            return Ok(());
        }
        if !self.process.lock().await.reader_alive {
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
            return Err(CommandError::new(
                "ACP_ENDED",
                format!("{} ACP process closed before prompt dispatch", self.display_name),
            ));
        }

        let instructions =
            build_beread_instructions(&self.vault_root, surface.as_deref(), self.permission_mode);
        let effective_handoff = resolve_handoff(
            handoff.as_deref(),
            resume_fell_back.then_some(fallback_handoff.as_deref()).flatten(),
        );
        let base_prompt = format_turn_prompt(&prompt, &context, effective_handoff);
        let full_prompt = apply_turn_instructions(
            &self.vault_root,
            surface.as_deref(),
            self.permission_mode,
            is_fresh_session,
            &base_prompt,
        );

        *self.active_turn.lock().await = Some(AcpActiveTurn {
            snapshot_store,
            turn_id: turn_id.clone(),
            on_event: on_event.clone(),
            completion_tx: Some(completion_tx),
            tracker: TurnStreamTracker::default(),
            pending_writes: PendingToolFileTouches::default(),
            cancelled: turn_cancelled.clone(),
            prompt_rpc_id: None,
        });

        let (rpc_id, resp_rx) = match dispatch_acp_prompt(
            &self.next_rpc_id,
            &self.pending_rpcs,
            &stdin_tx,
            &self.display_name,
            &sid,
            &full_prompt,
        )
        .await
        {
            Ok(pair) => pair,
            Err(err) => {
                let _ = self.active_turn.lock().await.take();
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                return Err(err);
            }
        };
        if let Some(turn) = self.active_turn.lock().await.as_mut() {
            turn.prompt_rpc_id = Some(rpc_id);
        }
        if !self.process.lock().await.reader_alive || self.closed.load(Ordering::SeqCst) {
            self.pending_rpcs.lock().await.remove(&rpc_id);
            if let Some(turn) = take_active_turn_if(&self.active_turn, &turn_id).await {
                busy_guard.disarm();
                let outcome = if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
                    TurnOutcome::Cancelled
                } else {
                    TurnOutcome::Error {
                        code: "ACP_ENDED".to_string(),
                        message: format!(
                            "{} ACP process closed during prompt dispatch",
                            self.display_name
                        ),
                        recoverable: true,
                    }
                };
                finish_acp_turn(
                    turn, outcome, &self.active_turn_cancelled, &self.turn_busy, &self.turn_done_notify,
                )
                .await;
            }
            return Ok(());
        }
        busy_guard.disarm();

        let provider_id = self.provider_id;
        let display_name = self.display_name.clone();
        let model = self.model.clone();
        let session_id = self.session_id.clone();
        let vault_root = self.vault_root.clone();
        let ext_sid_store = self.external_session_id.clone();
        let next_rpc_id = self.next_rpc_id.clone();
        let pending_rpcs = self.pending_rpcs.clone();
        let pending_permissions = self.pending_permissions.clone();
        let process_state = self.process.clone();
        let active_turn_store = self.active_turn.clone();
        let active_turn_cancelled = self.active_turn_cancelled.clone();
        let turn_done_notify = self.turn_done_notify.clone();
        let turn_busy = self.turn_busy.clone();
        let closed = self.closed.clone();

        tokio::spawn(async move {
            let mut cur_rx = resp_rx;
            let mut attempt_used_resume = used_resume_sid;
            let mut retried_without_resume = false;
            let is_cancelled = || {
                turn_cancelled.load(Ordering::SeqCst) || closed.load(Ordering::SeqCst)
            };

            loop {
                match cur_rx.await {
                    Ok(resp) => {
                        let stop_reason = resp
                            .get("result")
                            .and_then(|r| json_str_any(r, &["stopReason", "stop_reason"]));
                        let cancelled = is_cancelled() || stop_reason == Some("cancelled");

                        if !cancelled {
                            if let Some(err_obj) = resp.get("error") {
                                let (code, message) = format_jsonrpc_error(err_obj);
                                let saw_meaningful = active_turn_store
                                    .lock()
                                    .await
                                    .as_ref()
                                    .filter(|t| t.turn_id == turn_id)
                                    .is_some_and(|t| t.tracker.saw_meaningful_output);
                                let stderr_tail = read_acp_stderr_tail(&process_state).await;

                                if attempt_used_resume.is_some()
                                    && !retried_without_resume
                                    && !saw_meaningful
                                    && is_retryable_resume_error(&code, &message, &stderr_tail)
                                {
                                    retried_without_resume = true;
                                    attempt_used_resume = None;
                                    clear_external_session_id(
                                        &ext_sid_store, &session_id, provider_id,
                                        Some("resume_failed_retrying".to_string()), &on_event,
                                    )
                                    .await;
                                    {
                                        let mut proc = process_state.lock().await;
                                        proc.acp_session_id = None;
                                        proc.unverified_resumed_sid = None;
                                    }

                                    if !is_cancelled() {
                                        if let Ok(new_sid) = create_acp_session(
                                            &next_rpc_id, &pending_rpcs, &stdin_tx, provider_id,
                                            &display_name, &vault_root, &ext_sid_store, &session_id,
                                            &on_event,
                                        )
                                        .await
                                        {
                                            process_state.lock().await.acp_session_id = Some(new_sid.clone());
                                            let model_ok = apply_acp_model_option(
                                                &next_rpc_id,
                                                &pending_rpcs,
                                                &stdin_tx,
                                                &display_name,
                                                &new_sid,
                                                model.as_deref(),
                                            )
                                            .await
                                            .is_ok();
                                            if model_ok && !is_cancelled() {
                                                let retry_handoff = resolve_handoff(handoff.as_deref(), fallback_handoff.as_deref());
                                                let retry_body = format_turn_prompt(&prompt, &context, retry_handoff);
                                                let retry_prompt = prepend_beread_instructions(&instructions, &retry_body);
                                                if let Ok((new_rpc_id, new_rx)) = dispatch_acp_prompt(
                                                    &next_rpc_id, &pending_rpcs, &stdin_tx, &display_name, &new_sid, &retry_prompt,
                                                )
                                                .await
                                                {
                                                    if let Some(turn) = active_turn_store
                                                        .lock()
                                                        .await
                                                        .as_mut()
                                                        .filter(|t| t.turn_id == turn_id)
                                                    {
                                                        turn.prompt_rpc_id = Some(new_rpc_id);
                                                    }
                                                    cur_rx = new_rx;
                                                    continue;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        if let Some(turn) = take_active_turn_if(&active_turn_store, &turn_id).await {
                            let outcome = if cancelled {
                                TurnOutcome::Cancelled
                            } else if let Some(err_obj) = resp.get("error") {
                                if turn.tracker.saw_meaningful_output {
                                    process_state.lock().await.unverified_resumed_sid = None;
                                }
                                let (code, message) = format_jsonrpc_error(err_obj);
                                log::warn!("{display_name} ACP turn error (turn={}, code={code})", turn.turn_id);
                                TurnOutcome::Error { code, message, recoverable: true }
                            } else {
                                process_state.lock().await.unverified_resumed_sid = None;
                                let usage = resp
                                    .get("result")
                                    .and_then(|r| r.get("usage"))
                                    .map(|u| TurnUsage {
                                        input_tokens: json_u64_any(u, &["inputTokens", "input_tokens"]),
                                        output_tokens: json_u64_any(u, &["outputTokens", "output_tokens"]),
                                        cost_usd: None,
                                    });
                                TurnOutcome::Complete {
                                    usage,
                                    silent_failure_hint: turn.tracker.silent_failure_message(),
                                }
                            };

                            cancel_pending_permissions(&pending_permissions, Some(&stdin_tx)).await;
                            finish_acp_turn(
                                turn, outcome, &active_turn_cancelled, &turn_busy, &turn_done_notify,
                            )
                            .await;
                        }
                        break;
                    }
                    Err(_) => {
                        if let Some(turn) = take_active_turn_if(&active_turn_store, &turn_id).await {
                            pending_permissions.lock().await.clear();
                            let outcome = if is_cancelled() {
                                TurnOutcome::Cancelled
                            } else {
                                let mut stderr_tail = read_acp_stderr_tail(&process_state).await;
                                if stderr_tail.is_empty() {
                                    tokio::time::sleep(Duration::from_millis(25)).await;
                                    stderr_tail = read_acp_stderr_tail(&process_state).await;
                                }
                                let message = if stderr_tail.is_empty() {
                                    format!("{display_name} ACP closed before responding to prompt")
                                } else {
                                    format!("{display_name} ACP exited with error: {stderr_tail}")
                                };
                                TurnOutcome::Error { code: "ACP_ENDED".to_string(), message, recoverable: true }
                            };
                            finish_acp_turn(
                                turn, outcome, &active_turn_cancelled, &turn_busy, &turn_done_notify,
                            )
                            .await;
                        }
                        break;
                    }
                }
            }
        });

        Ok(())
    }

    async fn cancel_turn(&self) -> Result<(), CommandError> {
        let target_turn_id = self.active_turn.lock().await.as_ref().map(|t| t.turn_id.clone());
        self.send_cancel_notifications().await;

        // If a turn is stuck inside `ensure_connected` handshake (`turn_busy && active_turn.is_none()`),
        // tear down the child and clear `pending_rpcs` immediately so handshake RPCs unblock.
        if self.turn_busy.load(Ordering::SeqCst) && self.active_turn.lock().await.is_none() {
            self.teardown_process().await;
        }

        // Enforce a 3s timeout after `session/cancel` so a hung ACP process can never
        // deadlock `active_turns_by_vault`.
        if self.turn_busy.load(Ordering::SeqCst) {
            let deadline = tokio::time::Instant::now() + ACP_CANCEL_TIMEOUT;
            loop {
                let notified = self.turn_done_notify.notified();
                if !self.turn_busy.load(Ordering::SeqCst) {
                    break;
                }
                if tokio::time::timeout_at(deadline, notified).await.is_err() {
                    break;
                }
            }
        }

        let timed_out_turn = match target_turn_id.as_deref() {
            Some(tid) => take_active_turn_if(&self.active_turn, tid).await,
            None => None,
        };
        if let Some(mut turn) = timed_out_turn {
            log::warn!(
                "{} ACP did not finish within {}s after session/cancel (turn={}); forcing cancellation",
                self.display_name,
                ACP_CANCEL_TIMEOUT.as_secs(),
                turn.turn_id
            );
            if let Some(rpc_id) = turn.prompt_rpc_id.take() {
                self.pending_rpcs.lock().await.remove(&rpc_id);
            }
            finish_acp_turn(
                turn, TurnOutcome::Cancelled, &self.active_turn_cancelled, &self.turn_busy, &self.turn_done_notify,
            )
            .await;
            self.teardown_process().await;
        } else if target_turn_id.is_none() && self.turn_busy.load(Ordering::SeqCst) {
            self.teardown_process().await;
        }

        Ok(())
    }

    async fn respond_permission(
        &self,
        request_id: String,
        approved: bool,
    ) -> Result<(), CommandError> {
        let perm = self.pending_permissions.lock().await.remove(&request_id);
        let stdin_tx = self.process.lock().await.stdin_tx.clone();
        if let (Some(perm), Some(tx)) = (perm, stdin_tx) {
            send_acp_permission_response(
                &tx, &perm.rpc_id, approved, perm.allow_option_id, perm.reject_option_id,
            );
        }
        Ok(())
    }

    async fn shutdown(&self) -> Result<(), CommandError> {
        self.closed.store(true, Ordering::SeqCst);
        self.send_cancel_notifications().await;
        self.pending_rpcs.lock().await.clear();
        if let Some(turn) = self.active_turn.lock().await.take() {
            finish_acp_turn(
                turn,
                TurnOutcome::Cancelled,
                &self.active_turn_cancelled,
                &self.turn_busy,
                &self.turn_done_notify,
            )
            .await;
        } else {
            self.turn_busy.store(false, Ordering::SeqCst);
            self.turn_done_notify.notify_waiters();
        }
        self.teardown_process().await;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 6. Tivano CLI Adapter (`tivano agent run --json`)
// ---------------------------------------------------------------------------

const TIVANO_FALLBACK_EXECUTABLE: &str =
    "/Applications/Tivano.app/Contents/Helpers/tivano-control";
const TIVANO_APP_UNAVAILABLE_HINT: &str = "无法连接 Tivano，请确认已安装并能启动 Tivano";

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TivanoCapabilities {
    #[serde(default)]
    pub system_prompt: bool,
    #[serde(default)]
    pub strict_session: bool,
    #[serde(default)]
    pub add_dir: bool,
    #[serde(default)]
    pub allow_shell: bool,
}

#[derive(Default)]
struct TivanoAdapter {
    capabilities_cache: Arc<Mutex<HashMap<PathBuf, TivanoCapabilities>>>,
}

struct TivanoProtocol {
    capabilities_cache: Arc<Mutex<HashMap<PathBuf, TivanoCapabilities>>>,
}

struct TivanoPreparedTurn {
    caps: TivanoCapabilities,
    session_instructions: String,
}

async fn probe_tivano_models_envelope(
    executable: &Path,
    joined_path: &str,
) -> Result<(Vec<ProviderModelInfo>, TivanoCapabilities), ()> {
    let mut cmd = Command::new(executable);
    cmd.env("PATH", joined_path)
        .args(["agent", "models", "--json"]);

    let output = run_command_output_in_process_group(&mut cmd, TIVANO_PROBE_TIMEOUT)
        .await
        .ok_or(())?;

    if !output.status.success() {
        return Err(());
    }

    let stdout = std::str::from_utf8(&output.stdout).map_err(|_| ())?;
    parse_tivano_models_envelope(stdout).map_err(|_| ())
}

impl TivanoProtocol {
    async fn resolve_capabilities(
        &self,
        executable: &Path,
        joined_path: &str,
    ) -> TivanoCapabilities {
        if let Some(caps) = self
            .capabilities_cache
            .lock()
            .await
            .get(executable)
            .copied()
        {
            return caps;
        }
        if let Ok((_, caps)) = probe_tivano_models_envelope(executable, joined_path).await {
            self.capabilities_cache
                .lock()
                .await
                .insert(executable.to_path_buf(), caps);
            return caps;
        }
        TivanoCapabilities::default()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TivanoModelsEnvelope {
    #[allow(dead_code)]
    version: u32,
    models: Vec<ProviderModelInfo>,
    #[serde(default)]
    capabilities: TivanoCapabilities,
}

pub fn parse_tivano_models_envelope(
    raw: &str,
) -> Result<(Vec<ProviderModelInfo>, TivanoCapabilities), String> {
    let envelope: TivanoModelsEnvelope =
        serde_json::from_str(raw.trim()).map_err(|e| format!("Invalid Tivano models JSON: {e}"))?;
    Ok((envelope.models, envelope.capabilities))
}

#[cfg(test)]
pub fn parse_tivano_models_json(raw: &str) -> Result<Vec<ProviderModelInfo>, String> {
    parse_tivano_models_envelope(raw).map(|(models, _)| models)
}

#[async_trait]
impl AgentAdapter for TivanoAdapter {
    fn id(&self) -> &'static str {
        "tivano"
    }
    fn display_name(&self) -> &'static str {
        "Tivano"
    }
    fn binary_name(&self) -> &'static str {
        "tivano"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::CliStreamJson,
            supports_resume: true,
            supports_permission_gate: false,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: false,
            supports_system_prompt: false,
        }
    }
    async fn capabilities_for_executable(&self, executable: Option<&Path>) -> AdapterCapabilities {
        let mut base = self.capabilities();
        if let Some(exe) = executable {
            if let Some(caps) = self.capabilities_cache.lock().await.get(exe).copied() {
                base.supports_full_access = caps.add_dir && caps.allow_shell;
                base.supports_system_prompt = caps.system_prompt;
            }
        }
        base
    }
    fn fallback_executable(&self) -> Option<PathBuf> {
        Some(PathBuf::from(TIVANO_FALLBACK_EXECUTABLE))
    }
    async fn probe_models(&self, executable: &Path) -> Result<Vec<ProviderModelInfo>, ()> {
        let joined_path = build_joined_path_env().await;
        let (models, caps) = probe_tivano_models_envelope(executable, &joined_path).await?;
        self.capabilities_cache
            .lock()
            .await
            .insert(executable.to_path_buf(), caps);
        Ok(models)
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(SubprocessTurnSession::new(
            Arc::new(TivanoProtocol {
                capabilities_cache: self.capabilities_cache.clone(),
            }),
            session_id,
            vault_root,
            executable,
            config,
        )?))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TivanoSessionEvent {
    session_id: String,
    resumed: Option<bool>,
}

fn parse_tivano_stream_line_ext(
    line: &str,
    turn_id: &str,
) -> (Vec<UnifiedAgentEvent>, Option<TivanoSessionEvent>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return (Vec::new(), None);
    };

    let mut events = Vec::new();
    let mut captured_session = None;

    match json_str(&val, "type").unwrap_or("") {
        "session" => {
            if let Some(sid) = json_non_empty(&val, "session") {
                captured_session = Some(TivanoSessionEvent {
                    session_id: sid.to_string(),
                    resumed: json_bool(&val, "resumed"),
                });
            }
        }
        kind @ ("text" | "thinking") => {
            if let Some(delta) = json_non_empty(&val, "delta") {
                push_delta(&mut events, turn_id, kind == "thinking", delta);
            }
        }
        "tool_start" => {
            events.push(UnifiedAgentEvent::ToolCallStart {
                turn_id: turn_id.to_string(),
                call_id: json_str(&val, "id").unwrap_or("call").to_string(),
                tool_name: json_str(&val, "name").unwrap_or("tool").to_string(),
                input_preview: json_preview(val.get("input"), 200),
            });
        }
        "tool_end" => {
            let summary = extract_json_summary(val.get("summary"))
                .or_else(|| extract_json_summary(val.get("error")))
                .or_else(|| extract_json_summary(val.get("message")));
            events.push(UnifiedAgentEvent::ToolCallEnd {
                turn_id: turn_id.to_string(),
                call_id: json_str(&val, "id").unwrap_or("call").to_string(),
                ok: json_bool(&val, "ok").unwrap_or(false),
                summary,
            });
        }
        "file" => {
            if let Some(path) = json_non_empty(&val, "path") {
                events.push(UnifiedAgentEvent::FileTouched {
                    turn_id: turn_id.to_string(),
                    path: path.to_string(),
                    kind: "write".to_string(),
                });
            }
        }
        "done" => {
            events.push(UnifiedAgentEvent::TurnComplete { turn_id: turn_id.to_string(), usage: None });
        }
        "error" => {
            let raw_code = json_str(&val, "code").unwrap_or("internal");
            let message = if raw_code == "app_unavailable" {
                TIVANO_APP_UNAVAILABLE_HINT
            } else {
                json_non_empty(&val, "message").unwrap_or("Tivano CLI error")
            };
            push_turn_error(&mut events, turn_id, format!("TIVANO_{}", raw_code.to_ascii_uppercase()), message);
        }
        _ => {}
    }

    (events, captured_session)
}

#[cfg(test)]
pub fn parse_tivano_stream_line(
    line: &str,
    turn_id: &str,
) -> (Vec<UnifiedAgentEvent>, Option<String>) {
    let (events, sess) = parse_tivano_stream_line_ext(line, turn_id);
    (events, sess.map(|s| s.session_id))
}

fn check_tivano_permission_capabilities(
    permission_mode: AgentPermissionMode,
    caps: TivanoCapabilities,
) -> Result<(), (&'static str, &'static str)> {
    if permission_mode == AgentPermissionMode::FullAccess && (!caps.add_dir || !caps.allow_shell) {
        return Err((
            "TIVANO_UPGRADE_REQUIRED",
            "当前 Tivano 版本不支持「完全访问」（缺少 --add-dir 或 --allow-shell 能力），请更新 Tivano 或切换为「仅当前库」",
        ));
    }
    Ok(())
}

fn build_tivano_command(
    exe: &Path,
    vault_root: &Path,
    path_env: &str,
    model_arg: Option<&str>,
    resume_sid: Option<&str>,
    capabilities: TivanoCapabilities,
    permission_mode: AgentPermissionMode,
    instructions: &str,
) -> Command {
    let mut cmd = base_agent_command(exe, vault_root, path_env, Stdio::piped());
    cmd.args(["agent", "run", "--json", "--cwd"]).arg(vault_root);
    if let Some(model) = model_arg {
        cmd.args(["--model", model]);
    }
    if let Some(ext_sid) = resume_sid {
        cmd.args(["--session", ext_sid]);
        if capabilities.strict_session {
            cmd.arg("--strict-session");
        }
    }
    if capabilities.system_prompt {
        cmd.args(["--system-prompt", instructions]);
    }
    if permission_mode == AgentPermissionMode::FullAccess {
        if capabilities.add_dir {
            cmd.arg("--add-dir").arg(filesystem_root_for_path(vault_root));
        }
        if capabilities.allow_shell {
            cmd.arg("--allow-shell");
        }
    }
    cmd
}

#[async_trait]
impl CliTurnProtocol for TivanoProtocol {
    type PreparedTurn = TivanoPreparedTurn;
    type AttemptState = ();

    fn provider_id(&self) -> &'static str { "tivano" }
    fn log_name(&self) -> &'static str { "Tivano" }
    fn error_name(&self) -> &'static str { "Tivano" }
    fn cancel_signal(&self) -> (ProcessSignal, Duration) { (ProcessSignal::Int, INTERRUPT_GRACE_TIMEOUT) }
    fn requires_explicit_complete(&self) -> bool { true }

    async fn prepare_turn(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        _surface: Option<&str>,
    ) -> Result<Self::PreparedTurn, (&'static str, &'static str)> {
        let caps = self.resolve_capabilities(executable, joined_path).await;
        check_tivano_permission_capabilities(permission_mode, caps)?;
        let session_instructions = build_beread_instructions(vault_root, None, permission_mode);
        Ok(TivanoPreparedTurn {
            caps,
            session_instructions,
        })
    }

    fn build_attempt_command(
        &self,
        executable: &Path,
        vault_root: &Path,
        joined_path: &str,
        permission_mode: AgentPermissionMode,
        model: Option<&str>,
        resume_sid: Option<&str>,
        surface: Option<&str>,
        prompt: &str,
        context: &[AgentContextItem],
        handoff: Option<&str>,
        prepared: &Self::PreparedTurn,
    ) -> PreparedCommand {
        let base_prompt = format_turn_prompt(prompt, context, handoff);
        let full_prompt = apply_turn_instructions(
            vault_root,
            surface,
            permission_mode,
            !prepared.caps.system_prompt && resume_sid.is_none(),
            &base_prompt,
        );
        let cmd = build_tivano_command(
            executable,
            vault_root,
            joined_path,
            model,
            resume_sid,
            prepared.caps,
            permission_mode,
            &prepared.session_instructions,
        );
        PreparedCommand {
            cmd,
            stdin_payload: Some(full_prompt),
        }
    }

    fn parse_line(
        &self,
        line: &str,
        turn_id: &str,
        attempt_used_resume: Option<&str>,
        _state: &mut Self::AttemptState,
    ) -> ParsedLine {
        let (events, sess_ev) = parse_tivano_stream_line_ext(line, turn_id);
        let bound_session_id = sess_ev.map(|sess| {
            let force_emit =
                sess.resumed == Some(false) || attempt_used_resume != Some(sess.session_id.as_str());
            (sess.session_id, force_emit)
        });
        ParsedLine {
            events,
            bound_session_id,
            attributed_writes: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Bridge State & Tauri Commands
// ---------------------------------------------------------------------------

pub struct AgentBridgeState {
    adapters: Vec<Arc<dyn AgentAdapter>>,
    sessions: Mutex<HashMap<String, Arc<dyn AgentSessionHandle>>>,
    active_turns_by_vault: Arc<Mutex<HashMap<PathBuf, String>>>,
}

impl AgentBridgeState {
    pub fn new(ai_providers: crate::builtin_agent::AiProvidersStore) -> Self {
        Self {
            adapters: vec![
                Arc::new(crate::builtin_agent::BuiltinAdapter::new(ai_providers.clone())),
                Arc::new(ClaudeCodeAdapter),
                Arc::new(CodexAdapter),
                Arc::new(AgyAdapter),
                Arc::new(PiAdapter),
                Arc::new(DshAdapter),
                Arc::new(TivanoAdapter::default()),
                Arc::new(CustomAcpAdapter::new(ai_providers)),
            ],
            sessions: Mutex::new(HashMap::new()),
            active_turns_by_vault: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl Default for AgentBridgeState {
    fn default() -> Self {
        Self::new(crate::builtin_agent::AiProvidersStore::default())
    }
}

fn canonicalize_vault_key(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

impl AgentBridgeState {
    pub async fn has_active_turn_for_vault(&self, vault_root: &Path) -> bool {
        let key = canonicalize_vault_key(vault_root);
        self.active_turns_by_vault.lock().await.contains_key(&key)
    }

    pub async fn shutdown_all(&self) {
        let handles: Vec<Arc<dyn AgentSessionHandle>> = {
            let mut guard = self.sessions.lock().await;
            guard.drain().map(|(_, h)| h).collect()
        };
        self.active_turns_by_vault.lock().await.clear();
        if !handles.is_empty() {
            log::info!("Shutting down {} active agent session(s)", handles.len());
        }
        let shutdowns = handles.into_iter().map(|handle| async move {
            let _ = handle.shutdown().await;
        });
        futures_util::future::join_all(shutdowns).await;
    }
}

async fn release_vault_turn_lock(
    active_turns: &Mutex<HashMap<PathBuf, String>>,
    vault_key: &Path,
    turn_id: &str,
) {
    let mut active = active_turns.lock().await;
    if active.get(vault_key).map(String::as_str) == Some(turn_id) {
        active.remove(vault_key);
    }
}

#[tauri::command]
pub async fn probe_agent_providers(
    state: State<'_, AgentBridgeState>,
) -> Result<Vec<ProviderInfo>, CommandError> {
    let _ = resolve_user_path_dirs().await;

    let probes = state.adapters.iter().cloned().map(|adapter| async move {
        let (found, available, executable_path, models) = if adapter.requires_executable() {
            let found = adapter.resolve_executable(None).await;
            let (available, executable_path, models) = match &found {
                Some(exe) => match adapter.probe_models(exe).await {
                    Ok(models) => (true, Some(exe.to_string_lossy().into_owned()), models),
                    Err(()) => {
                        log::warn!("Agent provider '{}' model probe failed", adapter.id());
                        (false, Some(exe.to_string_lossy().into_owned()), Vec::new())
                    }
                },
                None => (false, None, Vec::new()),
            };
            (found, available, executable_path, models)
        } else {
            match adapter.probe_models(Path::new("")).await {
                Ok(models) => (None, true, None, models),
                Err(()) => (None, false, None, Vec::new()),
            }
        };
        let capabilities = adapter.capabilities_for_executable(found.as_deref()).await;
        let display_name = adapter.display_name_dynamic().await;
        ProviderInfo {
            id: adapter.id().to_string(),
            display_name,
            available,
            executable_path,
            capabilities,
            models,
        }
    });
    let results = futures_util::future::join_all(probes).await;
    let available_ids: Vec<&str> = results.iter().filter(|p| p.available).map(|p| p.id.as_str()).collect();
    log::info!(
        "Probed {} agent provider(s) ({} available: [{}])",
        results.len(),
        available_ids.len(),
        available_ids.join(", ")
    );
    Ok(results)
}

#[tauri::command]
pub async fn start_agent_session(
    config: SessionLaunchConfig,
    on_event: Channel<UnifiedAgentEvent>,
    vault: State<'_, VaultState>,
    state: State<'_, AgentBridgeState>,
) -> Result<String, CommandError> {
    let canonical_id = canonical_provider_id(&config.provider_id);
    let adapter = state
        .adapters
        .iter()
        .find(|a| a.id() == canonical_id)
        .cloned()
        .ok_or_else(|| {
            log::warn!(
                "start_agent_session failed: unknown provider '{}'",
                config.provider_id
            );
            CommandError::new(
                "UNKNOWN_PROVIDER",
                format!("Unsupported agent provider: {}", config.provider_id),
            )
        })?;

    let vault_root = match config.vault_path.clone() {
        Some(p) => tokio::task::spawn_blocking(move || std::fs::canonicalize(&p))
            .await
            .map_err(|e| {
                log::warn!("start_agent_session failed: canonicalize task panicked: {e}");
                CommandError::new(
                    "TASK_JOIN_ERROR",
                    format!("Failed to resolve vault path for agent session: {e}"),
                )
            })?
            .map_err(|e| {
                log::warn!("start_agent_session failed: invalid vault path: {e}");
                CommandError::io("Invalid vault path for agent session", e)
            })?,
        None => vault.get_root().map_err(|err| {
            log::warn!("start_agent_session failed: {err}");
            err
        })?,
    };

    let model = validate_optional_model_arg(&adapter.capabilities().protocol, config.model.clone())?;
    let _ = validate_optional_cli_arg("resume_session_id", config.resume_session_id.clone())?;

    let executable = if !adapter.requires_executable() {
        PathBuf::new()
    } else {
        match config.executable_override.as_deref() {
            Some(ov) => validate_executable_override(ov)?,
            None => adapter
                .resolve_executable(None)
                .await
                .ok_or_else(|| {
                    log::warn!(
                        "start_agent_session failed: executable '{}' not found for provider '{}'",
                        adapter.binary_name(),
                        adapter.id()
                    );
                    let message = if adapter.id() == "custom_acp" {
                        "未配置自定义 ACP 命令或找不到可执行文件，请在设置中检查命令路径".to_string()
                    } else {
                        format!(
                            "Could not locate '{}' CLI in PATH; please install it or specify a custom path",
                            adapter.binary_name()
                        )
                    };
                    CommandError::new("EXECUTABLE_NOT_FOUND", message)
                })?,
        }
    };

    let session_id = Uuid::new_v4().to_string();
    let permission_mode = config.permission_mode;
    let handle = adapter
        .start_session(session_id.clone(), vault_root, executable, config)
        .await
        .map_err(|err| {
            log::error!(
                "start_agent_session failed for provider '{}': {err}",
                adapter.id()
            );
            err
        })?;

    state
        .sessions
        .lock()
        .await
        .insert(session_id.clone(), handle);

    log::info!(
        "Agent session started: session_id={}, provider={}, model={}, permission_mode={}",
        session_id,
        adapter.id(),
        model.as_deref().unwrap_or("default"),
        permission_mode.as_str()
    );

    let _ = on_event.send(UnifiedAgentEvent::SessionReady {
        session_id: session_id.clone(),
        provider_id: adapter.id().to_string(),
        model,
    });

    Ok(session_id)
}

#[tauri::command]
pub async fn send_agent_turn(
    session_id: String,
    prompt: String,
    context: Vec<AgentContextItem>,
    on_event: Channel<UnifiedAgentEvent>,
    turn_id: Option<String>,
    snapshots: State<'_, SnapshotStore>,
    state: State<'_, AgentBridgeState>,
    app: AppHandle,
    handoff: Option<String>,
    fallback_handoff: Option<String>,
    surface: Option<String>,
) -> Result<String, CommandError> {
    let handle = state
        .sessions
        .lock()
        .await
        .get(&session_id)
        .cloned()
        .ok_or_else(|| {
            log::warn!("send_agent_turn failed: session not found ({session_id})");
            CommandError::new(
                "SESSION_NOT_FOUND",
                format!("Agent session not found: {session_id}"),
            )
        })?;

    let turn_id = turn_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let vault_root = handle.vault_root().to_path_buf();
    let vault_key = canonicalize_vault_key(&vault_root);

    {
        let mut active = state.active_turns_by_vault.lock().await;
        if let Some(existing_turn) = active.get(&vault_key) {
            log::warn!(
                "send_agent_turn rejected: vault already has active turn ({existing_turn})"
            );
            return Err(CommandError::new(
                "TURN_IN_PROGRESS",
                "Another AI turn is already running in this vault",
            ));
        }
        active.insert(vault_key.clone(), turn_id.clone());
    }

    // Capture Pre-AI-Turn snapshot before the agent subprocess begins modifying files.
    let pre_snap_store = snapshots.inner().clone();
    let pre_vault_root = vault_root.clone();
    let pre_turn_id = turn_id.clone();
    let explicit_paths = extract_context_paths(&context);
    let pre_snap_result = tokio::task::spawn_blocking(move || {
        snapshots::capture_pre_turn_internal(
            &pre_snap_store,
            &pre_vault_root,
            &pre_turn_id,
            explicit_paths,
        )
    })
    .await
    .map_err(|e| {
        CommandError::new(
            "SNAPSHOT_TASK_JOIN_ERROR",
            format!("Pre-turn snapshot task failed: {e}"),
        )
    })
    .and_then(|res| res);
    match pre_snap_result {
        Ok(summary) => {
            if let Some(ref warn) = summary.warning {
                log::warn!("AI turn snapshot warning (turn={turn_id}): {warn}");
            }
        }
        Err(err) => {
            release_vault_turn_lock(&state.active_turns_by_vault, &vault_key, &turn_id).await;
            log::error!("Pre-turn snapshot failed (session={session_id}, turn={turn_id}): {err}");
            return Err(err);
        }
    }

    let coord_on_event = on_event.clone();
    let normalized_surface = normalize_optional_string(surface);
    let (done_tx, done_rx) = oneshot::channel::<TurnCompletion>();
    let turn_request = TurnRequest {
        snapshot_store: Some(snapshots.inner().clone()),
        turn_id: turn_id.clone(),
        prompt,
        context,
        handoff,
        fallback_handoff,
        surface: normalized_surface,
    };
    if let Err(err) = handle.send_turn(turn_request, on_event, done_tx).await {
        release_vault_turn_lock(&state.active_turns_by_vault, &vault_key, &turn_id).await;
        log::error!("Agent send_turn failed (session={session_id}, turn={turn_id}): {err}");
        return Err(err);
    }

    let snap_store = snapshots.inner().clone();
    let active_turns = state.active_turns_by_vault.clone();
    let tid = turn_id.clone();
    let emit_vault_root = handle.vault_root().to_path_buf();
    tokio::spawn(async move {
        let TurnCompletion {
            outcome: raw_outcome,
            attributed_writes: touched_paths,
        } = match done_rx.await {
            Ok(completion) => completion,
            Err(_) => TurnCompletion::without_writes(TurnOutcome::Error {
                code: "INTERNAL_ERROR".to_string(),
                message: "Agent turn ended unexpectedly without reporting completion".to_string(),
                recoverable: true,
            }),
        };

        let diff_tid = tid.clone();
        let diff_vault_root = emit_vault_root.clone();
        let diffs = match tokio::task::spawn_blocking(move || {
            snapshots::record_turn_attributed_paths(
                &snap_store,
                &diff_vault_root,
                &diff_tid,
                &touched_paths,
            );
            snapshots::compute_turn_diffs_internal(&snap_store, &diff_tid, Some(&diff_vault_root))
        })
        .await
        {
            Ok(Ok(d)) => d,
            Ok(Err(err)) => {
                log::warn!("compute_turn_diffs_internal failed (turn={tid}): {err}");
                Vec::new()
            }
            Err(err) => {
                log::warn!("compute_turn_diffs_internal task join failed (turn={tid}): {err}");
                Vec::new()
            }
        };

        let final_outcome = finalize_turn_outcome(raw_outcome, diffs.is_empty());
        let vault_root_str = emit_vault_root.to_string_lossy().into_owned();

        let diffs = Arc::new(diffs);
        if coord_on_event
            .send(UnifiedAgentEvent::TurnDiffs {
                turn_id: tid.clone(),
                vault_root: vault_root_str.clone(),
                diffs: Arc::clone(&diffs),
            })
            .is_err()
        {
            let fallback_diffs = Arc::try_unwrap(diffs).unwrap_or_else(|arc| (*arc).clone());
            let _ = app.emit(
                AGENT_TURN_DIFFS_EVENT,
                TurnDiffsPayload {
                    turn_id: tid.clone(),
                    vault_root: vault_root_str,
                    diffs: fallback_diffs,
                },
            );
        }

        release_vault_turn_lock(&active_turns, &vault_key, &tid).await;

        match final_outcome {
            TurnOutcome::Complete { usage, .. } => {
                let _ = coord_on_event.send(UnifiedAgentEvent::TurnComplete {
                    turn_id: tid,
                    usage,
                });
            }
            TurnOutcome::Error {
                code,
                message,
                recoverable,
            } => {
                let _ = coord_on_event.send(UnifiedAgentEvent::TurnError {
                    turn_id: tid,
                    code,
                    message,
                    recoverable,
                });
            }
            TurnOutcome::Cancelled => {
                let _ = coord_on_event.send(UnifiedAgentEvent::TurnError {
                    turn_id: tid,
                    code: "CANCELLED".to_string(),
                    message: "已停止本轮生成".to_string(),
                    recoverable: true,
                });
            }
        }
    });

    Ok(turn_id)
}

#[tauri::command]
pub async fn cancel_agent_turn(
    session_id: String,
    state: State<'_, AgentBridgeState>,
) -> Result<(), CommandError> {
    if let Some(handle) = state.sessions.lock().await.get(&session_id).cloned() {
        log::info!("Cancelling agent turn for session {session_id}");
        handle.cancel_turn().await.map_err(|err| {
            log::warn!("cancel_agent_turn failed for session {session_id}: {err}");
            err
        })?;
    }
    Ok(())
}

#[tauri::command]
pub async fn respond_agent_permission(
    session_id: String,
    request_id: String,
    approved: bool,
    state: State<'_, AgentBridgeState>,
) -> Result<(), CommandError> {
    let handle = state
        .sessions
        .lock()
        .await
        .get(&session_id)
        .cloned()
        .ok_or_else(|| {
            CommandError::new(
                "SESSION_NOT_FOUND",
                format!("Agent session not found: {session_id}"),
            )
        })?;
    handle.respond_permission(request_id, approved).await
}

#[tauri::command]
pub async fn stop_agent_session(
    session_id: String,
    state: State<'_, AgentBridgeState>,
) -> Result<(), CommandError> {
    if let Some(handle) = state.sessions.lock().await.remove(&session_id) {
        log::info!("Stopping agent session {session_id}");
        handle.shutdown().await.map_err(|err| {
            log::warn!("stop_agent_session failed for session {session_id}: {err}");
            err
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_context_items_cleanly() {
        let ctx = vec![
            AgentContextItem::ActiveDoc {
                path: "notes/q3.md".to_string(),
                cursor_line: Some(12),
            },
            AgentContextItem::HtmlBlock {
                path: "notes/q3.md".to_string(),
                start_line: 42,
                end_line: 60,
                focused_node_text: Some("48ms".to_string()),
                raw_html_byte_len: Some(512),
                excerpt: Some("<div>48ms</div>".to_string()),
            },
        ];
        let prompt = format_context_prompt("Add Q4 target column", &ctx);
        assert!(prompt.contains("<beread_context>"));
        assert!(prompt.contains("notes/q3.md#L42-L60 (512 bytes)"));
        assert!(prompt.contains("<div>48ms</div>"));
        assert!(prompt.ends_with("Add Q4 target column"));
    }

    #[test]
    fn parses_claude_and_codex_stream_events() {
        assert_eq!(canonical_provider_id("claude-code"), "claude");
        assert_eq!(canonical_provider_id("claude"), "claude");
        assert_eq!(canonical_provider_id("antigravity"), "agy");
        assert_eq!(canonical_provider_id("agy"), "agy");
        assert_eq!(canonical_provider_id("deepseek-harness"), "dsh");
        assert_eq!(canonical_provider_id("dsh"), "dsh");

        let claude_val: serde_json::Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}}"#,
        )
        .unwrap();
        let (evs, _) = parse_claude_stream_line(&claude_val, "t1");
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::TextDelta { text, .. }] if text == "Hello"
        ));

        let stream_val: serde_json::Value = serde_json::from_str(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}}"#,
        )
        .unwrap();
        let (sevs, _) = parse_claude_stream_line(&stream_val, "t1");
        assert!(matches!(
            sevs.as_slice(),
            [UnifiedAgentEvent::TextDelta { text, .. }] if text == "Hi"
        ));

        let glob_val: serde_json::Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"c1","name":"Glob","input":{"path":"notes"}}],"id":"m1"}}"#,
        )
        .unwrap();
        let (gevs, _) = parse_claude_stream_line(&glob_val, "t1");
        assert!(!gevs.iter().any(|e| matches!(e, UnifiedAgentEvent::FileTouched { kind, .. } if kind == "write")));

        let err_result: serde_json::Value = serde_json::from_str(
            r#"{"type":"result","is_error":true,"result":"No conversation found"}"#,
        )
        .unwrap();
        let (revs, _) = parse_claude_stream_line(&err_result, "t1");
        assert!(matches!(revs.as_slice(), [UnifiedAgentEvent::TurnError { .. }]));

        let mut cstate = CodexParseState::default();
        let (tevs, tid) = parse_codex_json_line_with_state(
            r#"{"type":"thread.started","thread_id":"thr_123"}"#,
            "t2",
            &mut cstate,
        );
        assert!(tevs.is_empty());
        assert_eq!(tid.as_deref(), Some("thr_123"));

        let codex_line = r#"{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}"#;
        let cevs = parse_codex_json_line(codex_line, "t2");
        assert!(matches!(
            cevs.as_slice(),
            [UnifiedAgentEvent::TextDelta { text, .. }] if text == "Done"
        ));

        let perm_params = serde_json::json!({
            "options": [
                { "optionId": "opt-allow", "kind": "allow_once", "name": "Allow" },
                { "optionId": "opt-reject", "kind": "reject_once", "name": "Deny" }
            ]
        });
        let (allow_id, reject_id) = extract_acp_permission_options(&perm_params);
        assert_eq!(allow_id.as_deref(), Some("opt-allow"));
        assert_eq!(reject_id.as_deref(), Some("opt-reject"));
    }

    #[test]
    fn parses_tivano_stream_events() {
        let (evs, sid) = parse_tivano_stream_line(
            r#"{"type":"session","session":"tv_sess_1","unknownField":42}"#,
            "t3",
        );
        assert!(evs.is_empty());
        assert_eq!(sid.as_deref(), Some("tv_sess_1"));

        let (evs, sid) = parse_tivano_stream_line(
            r#"{"type":"text","delta":"Hello ","extra":true}"#,
            "t3",
        );
        assert!(sid.is_none());
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::TextDelta { turn_id, text }] if turn_id == "t3" && text == "Hello "
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"thinking","delta":"Planning edit"}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::ThinkingDelta { turn_id, text }] if turn_id == "t3" && text == "Planning edit"
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"tool_start","id":"c1","name":"edit_file","input":{"path":"/vault/a.md"}}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::ToolCallStart {
                turn_id,
                call_id,
                tool_name,
                input_preview
            }] if turn_id == "t3"
                && call_id == "c1"
                && tool_name == "edit_file"
                && input_preview.contains("/vault/a.md")
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"tool_start","id":"c2","name":"list_files"}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::ToolCallStart {
                call_id,
                tool_name,
                input_preview,
                ..
            }] if call_id == "c2" && tool_name == "list_files" && input_preview.is_empty()
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"tool_end","id":"c1","ok":true,"ignored":"x"}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::ToolCallEnd {
                turn_id,
                call_id,
                ok: true,
                summary: None
            }] if turn_id == "t3" && call_id == "c1"
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"tool_end","id":"c2","ok":false}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::ToolCallEnd {
                call_id,
                ok: false,
                ..
            }] if call_id == "c2"
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"file","path":"/vault/notes/doc.md"}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::FileTouched {
                turn_id,
                path,
                kind
            }] if turn_id == "t3" && path == "/vault/notes/doc.md" && kind == "write"
        ));

        let (evs, _) = parse_tivano_stream_line(r#"{"type":"done"}"#, "t3");
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::TurnComplete {
                turn_id,
                usage: None
            }] if turn_id == "t3"
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"error","code":"app_unavailable","message":"dial unix failed"}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::TurnError {
                turn_id,
                code,
                message,
                recoverable: true
            }] if turn_id == "t3"
                && code == "TIVANO_APP_UNAVAILABLE"
                && message == TIVANO_APP_UNAVAILABLE_HINT
        ));

        let (evs, _) = parse_tivano_stream_line(
            r#"{"type":"error","code":"model_unavailable","message":"Model claude/opus unavailable"}"#,
            "t3",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::TurnError {
                code,
                message,
                ..
            }] if code == "TIVANO_MODEL_UNAVAILABLE"
                && message == "Model claude/opus unavailable"
        ));

        // Unknown event type and malformed lines are ignored.
        let (evs, sid) = parse_tivano_stream_line(
            r#"{"type":"future_event","payload":{"nested":1}}"#,
            "t3",
        );
        assert!(evs.is_empty());
        assert!(sid.is_none());

        for malformed in ["", "not json", "{truncated", "123", "[]"] {
            let (evs, sid) = parse_tivano_stream_line(malformed, "t3");
            assert!(evs.is_empty());
            assert!(sid.is_none());
        }
    }

    #[test]
    fn parses_tivano_models_json_and_serializes_camel_case() {
        let raw = r#"{
            "version": 1,
            "extraTopLevel": "ignored",
            "models": [
                {
                    "id": "claude/opus",
                    "label": "Claude Opus",
                    "providerName": "Claude Code",
                    "isDefault": true,
                    "unknownField": 99
                },
                {
                    "id": "codex/gpt-5",
                    "label": "GPT-5"
                }
            ]
        }"#;
        let models = parse_tivano_models_json(raw).expect("valid models JSON should parse");
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "claude/opus");
        assert_eq!(models[0].label, "Claude Opus");
        assert_eq!(models[0].provider_name.as_deref(), Some("Claude Code"));
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "codex/gpt-5");
        assert_eq!(models[1].label, "GPT-5");
        assert!(models[1].provider_name.is_none());
        assert!(!models[1].is_default);

        let serialized = serde_json::to_value(&models[0]).expect("serialize ProviderModelInfo");
        assert_eq!(serialized["id"], "claude/opus");
        assert_eq!(serialized["label"], "Claude Opus");
        assert_eq!(serialized["providerName"], "Claude Code");
        assert_eq!(serialized["isDefault"], true);

        assert!(parse_tivano_models_json("not json").is_err());
        assert!(parse_tivano_models_json(r#"{"models":[]}"#).is_err());
        assert!(parse_tivano_models_json(r#"{"version":1}"#).is_err());
    }

    #[test]
    fn formats_turn_prompt_with_handoff() {
        let ctx = vec![AgentContextItem::File {
            path: "notes/plan.md".to_string(),
        }];

        assert_eq!(format_turn_prompt("Hello", &[], None), "Hello");
        assert_eq!(format_turn_prompt("Hello", &[], Some("   \n\t ")), "Hello");
        assert_eq!(
            format_turn_prompt("Hello", &ctx, None),
            format_context_prompt("Hello", &ctx)
        );

        let handoff_only = format_turn_prompt("Continue", &[], Some("  Summary from prior model  "));
        assert!(handoff_only.starts_with("<beread_handoff>\nSummary from prior model\n</beread_handoff>"));
        assert!(!handoff_only.contains("<beread_context>"));
        assert!(handoff_only.ends_with("Continue"));

        let with_both = format_turn_prompt("Continue", &ctx, Some("Prior context"));
        let h_idx = with_both.find("<beread_handoff>").expect("handoff tag");
        let c_idx = with_both.find("<beread_context>").expect("context tag");
        let p_idx = with_both.rfind("Continue").expect("prompt");
        assert!(h_idx < c_idx && c_idx < p_idx);
        assert!(with_both.contains("Prior context"));
        assert!(with_both.contains("notes/plan.md"));
    }

    #[test]
    fn serializes_external_session_events() {
        let bound = UnifiedAgentEvent::ExternalSessionBound {
            session_id: "sess_1".to_string(),
            provider_id: "claude".to_string(),
            external_session_id: "ext_99".to_string(),
        };
        let bound_json = serde_json::to_value(&bound).expect("serialize ExternalSessionBound");
        assert_eq!(bound_json["type"], "external_session_bound");
        assert_eq!(bound_json["sessionId"], "sess_1");
        assert_eq!(bound_json["providerId"], "claude");
        assert_eq!(bound_json["externalSessionId"], "ext_99");

        let cleared_with_reason = UnifiedAgentEvent::ExternalSessionCleared {
            session_id: "sess_2".to_string(),
            provider_id: "dsh".to_string(),
            reason: Some("session/resume failed".to_string()),
        };
        let cleared_json =
            serde_json::to_value(&cleared_with_reason).expect("serialize ExternalSessionCleared");
        assert_eq!(cleared_json["type"], "external_session_cleared");
        assert_eq!(cleared_json["sessionId"], "sess_2");
        assert_eq!(cleared_json["providerId"], "dsh");
        assert_eq!(cleared_json["reason"], "session/resume failed");

        let cleared_no_reason = UnifiedAgentEvent::ExternalSessionCleared {
            session_id: "sess_3".to_string(),
            provider_id: "codex".to_string(),
            reason: None,
        };
        let cleared_none_json = serde_json::to_value(&cleared_no_reason)
            .expect("serialize ExternalSessionCleared without reason");
        assert_eq!(cleared_none_json["type"], "external_session_cleared");
        assert_eq!(cleared_none_json["sessionId"], "sess_3");
        assert_eq!(cleared_none_json["providerId"], "codex");
        assert!(cleared_none_json["reason"].is_null());
    }

    #[test]
    fn normalizes_optional_model_strings() {
        assert_eq!(normalize_optional_string(None), None);
        assert_eq!(normalize_optional_string(Some("   \n ".to_string())), None);
        assert_eq!(
            normalize_optional_string(Some("  claude-sonnet-4-6  ".to_string())),
            Some("claude-sonnet-4-6".to_string())
        );
    }

    #[test]
    fn coalesces_matching_deltas_and_flushes_on_boundaries() {
        let mut coalescer = DeltaCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        // Consecutive TextDelta within 16ms merge into one event.
        coalescer.push_with(
            UnifiedAgentEvent::TextDelta {
                turn_id: "t1".to_string(),
                text: "Hel".to_string(),
            },
            t0,
            |e| out.push(e),
        );
        coalescer.push_with(
            UnifiedAgentEvent::TextDelta {
                turn_id: "t1".to_string(),
                text: "lo".to_string(),
            },
            t0 + Duration::from_millis(5),
            |e| out.push(e),
        );
        assert!(out.is_empty());
        assert_eq!(
            coalescer.remaining_wait_at(t0 + Duration::from_millis(5)),
            Some(Duration::from_millis(11))
        );

        // Switching to ThinkingDelta flushes pending TextDelta first.
        coalescer.push_with(
            UnifiedAgentEvent::ThinkingDelta {
                turn_id: "t1".to_string(),
                text: "Plan ".to_string(),
            },
            t0 + Duration::from_millis(8),
            |e| out.push(e),
        );
        coalescer.push_with(
            UnifiedAgentEvent::ThinkingDelta {
                turn_id: "t1".to_string(),
                text: "next".to_string(),
            },
            t0 + Duration::from_millis(12),
            |e| out.push(e),
        );
        assert!(matches!(
            out.as_slice(),
            [UnifiedAgentEvent::TextDelta { turn_id, text }] if turn_id == "t1" && text == "Hello"
        ));

        // Non-delta event immediately flushes pending ThinkingDelta before emitting itself.
        coalescer.push_with(
            UnifiedAgentEvent::ToolCallStart {
                turn_id: "t1".to_string(),
                call_id: "c1".to_string(),
                tool_name: "Read".to_string(),
                input_preview: "{}".to_string(),
            },
            t0 + Duration::from_millis(13),
            |e| out.push(e),
        );
        assert_eq!(out.len(), 3);
        assert!(matches!(
            &out[1],
            UnifiedAgentEvent::ThinkingDelta { turn_id, text } if turn_id == "t1" && text == "Plan next"
        ));
        assert!(matches!(
            &out[2],
            UnifiedAgentEvent::ToolCallStart { call_id, .. } if call_id == "c1"
        ));

        // Exceeding the 16ms window flushes the prior delta on next arrival.
        coalescer.push_with(
            UnifiedAgentEvent::TextDelta {
                turn_id: "t1".to_string(),
                text: "A".to_string(),
            },
            t0 + Duration::from_millis(20),
            |e| out.push(e),
        );
        coalescer.push_with(
            UnifiedAgentEvent::TextDelta {
                turn_id: "t1".to_string(),
                text: "B".to_string(),
            },
            t0 + Duration::from_millis(40),
            |e| out.push(e),
        );
        assert_eq!(out.len(), 4);
        assert!(matches!(
            &out[3],
            UnifiedAgentEvent::TextDelta { turn_id, text } if turn_id == "t1" && text == "A"
        ));

        // Different turn_id does not merge into previous turn's delta.
        coalescer.push_with(
            UnifiedAgentEvent::TextDelta {
                turn_id: "t2".to_string(),
                text: "C".to_string(),
            },
            t0 + Duration::from_millis(42),
            |e| out.push(e),
        );
        coalescer.flush_with(|e| out.push(e));
        assert_eq!(out.len(), 6);
        assert!(matches!(
            &out[4],
            UnifiedAgentEvent::TextDelta { turn_id, text } if turn_id == "t1" && text == "B"
        ));
        assert!(matches!(
            &out[5],
            UnifiedAgentEvent::TextDelta { turn_id, text } if turn_id == "t2" && text == "C"
        ));
        assert!(coalescer.remaining_wait_at(t0 + Duration::from_millis(50)).is_none());
    }

    #[test]
    fn builds_beread_instructions_for_sidebar_and_capsule() {
        let root = Path::new("/tmp/vault");

        // VaultOnly preserves strict boundary rules
        let sidebar_vault =
            build_beread_instructions(root, Some("sidebar"), AgentPermissionMode::VaultOnly);
        assert!(sidebar_vault.contains("You are operating inside BeRead on vault `/tmp/vault`."));
        assert!(sidebar_vault.contains("Only read, search, or edit files inside `/tmp/vault`"));
        assert!(sidebar_vault.contains(
            "Do NOT read external paths outside `/tmp/vault` and do NOT execute shell, git, or terminal commands in non-interactive sessions."
        ));
        assert!(sidebar_vault.contains("byte-preserving"));
        assert!(!sidebar_vault.contains("Capsule surface"));

        let capsule_vault =
            build_beread_instructions(root, Some("capsule"), AgentPermissionMode::VaultOnly);
        assert!(capsule_vault.contains("/tmp/vault"));
        assert!(capsule_vault.contains("Capsule surface"));
        assert!(capsule_vault.contains("unless the user asked a pure question"));

        // FullAccess enables external paths and shell/git/terminal execution
        let sidebar_full =
            build_beread_instructions(root, Some("sidebar"), AgentPermissionMode::FullAccess);
        assert!(sidebar_full
            .contains("You are operating inside BeRead with active vault `/tmp/vault`."));
        assert!(sidebar_full.contains("full external access is enabled"));
        assert!(sidebar_full.contains(
            "you may read or edit external paths outside `/tmp/vault` and execute shell, git, or terminal commands when needed to fulfill the user's request."
        ));
        assert!(sidebar_full.contains("byte-preserving"));
        assert!(!sidebar_full.contains("Do NOT read external paths"));
        assert!(!sidebar_full.contains("Capsule surface"));

        let capsule_full =
            build_beread_instructions(root, Some("capsule"), AgentPermissionMode::FullAccess);
        assert!(capsule_full.contains("full external access is enabled"));
        assert!(capsule_full.contains("Capsule surface"));

        // Fresh vs resumed turn instructions
        let fresh_full = apply_turn_instructions(
            root,
            Some("sidebar"),
            AgentPermissionMode::FullAccess,
            true,
            "Inspect workspace",
        );
        assert!(fresh_full.contains("<beread_instructions>"));
        assert!(fresh_full.contains("full external access is enabled"));
        assert!(fresh_full.ends_with("Inspect workspace"));

        let fresh_vault = apply_turn_instructions(
            root,
            Some("sidebar"),
            AgentPermissionMode::VaultOnly,
            true,
            "Inspect vault",
        );
        assert!(fresh_vault.contains("<beread_instructions>"));
        assert!(fresh_vault.contains("Do NOT read external paths"));

        // Resumed turns still receive capsule surface directive while sidebar stays clean
        let resumed_capsule = apply_turn_instructions(
            root,
            Some("capsule"),
            AgentPermissionMode::FullAccess,
            false,
            "Rewrite this",
        );
        assert!(resumed_capsule.contains("<beread_surface>"));
        assert!(resumed_capsule.contains("Capsule surface"));
        assert!(!resumed_capsule.contains("<beread_instructions>"));

        let resumed_sidebar = apply_turn_instructions(
            root,
            Some("sidebar"),
            AgentPermissionMode::VaultOnly,
            false,
            "Explain this",
        );
        assert_eq!(resumed_sidebar, "Explain this");

        // SessionLaunchConfig defaults permissionMode to vault_only and parses both variants
        let cfg_default: SessionLaunchConfig =
            serde_json::from_str(r#"{"providerId":"claude"}"#).unwrap();
        assert_eq!(cfg_default.permission_mode, AgentPermissionMode::VaultOnly);

        let cfg_vault: SessionLaunchConfig =
            serde_json::from_str(r#"{"providerId":"claude","permissionMode":"vault_only"}"#)
                .unwrap();
        assert_eq!(cfg_vault.permission_mode, AgentPermissionMode::VaultOnly);

        let cfg_full: SessionLaunchConfig =
            serde_json::from_str(r#"{"providerId":"claude","permissionMode":"full_access"}"#)
                .unwrap();
        assert_eq!(cfg_full.permission_mode, AgentPermissionMode::FullAccess);

        assert_eq!(filesystem_root_for_path(Path::new("/tmp/vault")), Path::new("/"));
        assert_eq!(
            filesystem_root_for_path(Path::new("relative/vault")),
            Path::new("/")
        );
    }

    #[test]
    fn command_builders_apply_provider_flags_and_thresholds() {
        let exe = Path::new("/usr/local/bin/mock");
        let root = Path::new("/tmp/vault");
        let expected_fs_root = filesystem_root_for_path(root).to_string_lossy().into_owned();
        let instr_vault =
            build_beread_instructions(root, Some("sidebar"), AgentPermissionMode::VaultOnly);
        let instr_full =
            build_beread_instructions(root, Some("sidebar"), AgentPermissionMode::FullAccess);

        let collect_args = |cmd: &Command| -> Vec<String> {
            cmd.as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };

        let has_removed_env = |cmd: &Command, key: &str| -> bool {
            cmd.as_std()
                .get_envs()
                .any(|(k, v)| k == key && v.is_none())
        };
        let env_value = |cmd: &Command, key: &str| -> Option<String> {
            cmd.as_std().get_envs().find_map(|(k, v)| {
                (k == key)
                    .then(|| v.map(|val| val.to_string_lossy().into_owned()))
                    .flatten()
            })
        };

        // Claude VaultOnly small prompt -> argv + --permission-mode acceptEdits + --disallowedTools Bash, no --add-dir
        let (cmd_small_vault, pipe_small_vault) = build_claude_command(
            exe,
            root,
            "/usr/bin",
            Some("claude-sonnet"),
            Some("sess_1"),
            AgentPermissionMode::VaultOnly,
            &instr_vault,
            "short prompt",
        );
        assert!(!pipe_small_vault);
        assert!(has_removed_env(&cmd_small_vault, "CLAUDECODE"));
        assert!(has_removed_env(&cmd_small_vault, "CLAUDE_CODE_ENTRYPOINT"));
        let args_small_vault = collect_args(&cmd_small_vault);
        assert!(args_small_vault
            .windows(2)
            .any(|w| w[0] == "--permission-mode" && w[1] == "acceptEdits"));
        assert!(args_small_vault
            .windows(2)
            .any(|w| w[0] == "--disallowedTools" && w[1] == "Bash"));
        assert!(!args_small_vault.contains(&"bypassPermissions".to_string()));
        assert!(!args_small_vault.contains(&"--add-dir".to_string()));
        assert!(args_small_vault.contains(&"--append-system-prompt".to_string()));
        assert!(args_small_vault.contains(&"--resume".to_string()));
        assert!(args_small_vault.contains(&"short prompt".to_string()));

        // Claude FullAccess small prompt -> --permission-mode bypassPermissions, no --disallowedTools, no --add-dir
        let (cmd_small_full, pipe_small_full) = build_claude_command(
            exe,
            root,
            "/usr/bin",
            Some("claude-sonnet"),
            Some("sess_1"),
            AgentPermissionMode::FullAccess,
            &instr_full,
            "short prompt",
        );
        assert!(!pipe_small_full);
        assert!(has_removed_env(&cmd_small_full, "CLAUDECODE"));
        assert!(has_removed_env(&cmd_small_full, "CLAUDE_CODE_ENTRYPOINT"));
        let args_small_full = collect_args(&cmd_small_full);
        assert!(args_small_full
            .windows(2)
            .any(|w| w[0] == "--permission-mode" && w[1] == "bypassPermissions"));
        assert!(!args_small_full.contains(&"acceptEdits".to_string()));
        assert!(!args_small_full.contains(&"--disallowedTools".to_string()));
        assert!(!args_small_full.contains(&"--add-dir".to_string()));
        assert!(args_small_full.contains(&"--append-system-prompt".to_string()));
        assert!(args_small_full.contains(&"--resume".to_string()));
        assert!(args_small_full.contains(&"short prompt".to_string()));

        // Claude large prompt (> 32_768 bytes) -> stdin piping, no positional prompt arg
        let big_prompt = "x".repeat(CLAUDE_ARGV_PROMPT_LIMIT + 1);
        let (cmd_big, pipe_big) = build_claude_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            AgentPermissionMode::FullAccess,
            &instr_full,
            &big_prompt,
        );
        assert!(pipe_big);
        let args_big = collect_args(&cmd_big);
        assert!(args_big.contains(&"--append-system-prompt".to_string()));
        assert!(!args_big.contains(&big_prompt));

        // Codex VaultOnly fresh: `codex exec --json --skip-git-repo-check -s workspace-write [-m <model>] -`
        let codex_fresh_vault = build_codex_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            AgentPermissionMode::VaultOnly,
        );
        let codex_fresh_vault_args = collect_args(&codex_fresh_vault);
        assert_eq!(
            codex_fresh_vault_args,
            vec!["exec", "--json", "--skip-git-repo-check", "-s", "workspace-write", "-"]
        );

        // Codex VaultOnly resume: `-s workspace-write` MUST precede `resume`
        let codex_resume_vault = build_codex_command(
            exe,
            root,
            "/usr/bin",
            Some("gpt-5"),
            Some("thr_42"),
            AgentPermissionMode::VaultOnly,
        );
        let codex_resume_vault_args = collect_args(&codex_resume_vault);
        assert_eq!(
            codex_resume_vault_args,
            vec![
                "exec",
                "-s",
                "workspace-write",
                "resume",
                "--json",
                "--skip-git-repo-check",
                "-m",
                "gpt-5",
                "thr_42",
                "-"
            ]
        );

        // Codex FullAccess: both fresh and resumed pass --dangerously-bypass-approvals-and-sandbox
        let codex_fresh_full = build_codex_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            AgentPermissionMode::FullAccess,
        );
        let codex_fresh_full_args = collect_args(&codex_fresh_full);
        assert!(codex_fresh_full_args
            .contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()));
        assert!(codex_fresh_full_args.last().map(String::as_str) == Some("-"));
        assert!(!codex_fresh_full_args.contains(&"-s".to_string()));
        assert!(!codex_fresh_full_args.contains(&"workspace-write".to_string()));

        let codex_resume_full = build_codex_command(
            exe,
            root,
            "/usr/bin",
            None,
            Some("thr_42"),
            AgentPermissionMode::FullAccess,
        );
        let codex_resume_full_args = collect_args(&codex_resume_full);
        assert!(codex_resume_full_args.contains(&"resume".to_string()));
        assert!(codex_resume_full_args.contains(&"thr_42".to_string()));
        assert!(codex_resume_full_args
            .contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()));
        assert!(codex_resume_full_args.last().map(String::as_str) == Some("-"));
        assert!(!codex_resume_full_args.contains(&"-s".to_string()));
        assert!(!codex_resume_full_args.contains(&"workspace-write".to_string()));

        // Agy VaultOnly & FullAccess flags
        let agy_vault = build_agy_command(
            exe,
            root,
            "/usr/bin",
            Some("gemini-2.5-pro"),
            Some("conv_1"),
            AgentPermissionMode::VaultOnly,
        );
        let agy_vault_args = collect_args(&agy_vault);
        assert_eq!(
            agy_vault_args,
            vec![
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--print-timeout",
                "0",
                "--disable-slash-commands",
                "--add-dir",
                "/tmp/vault",
                "--mode",
                "accept-edits",
                "--sandbox",
                "--model",
                "gemini-2.5-pro",
                "--conversation",
                "conv_1",
            ]
        );
        let agy_full = build_agy_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            AgentPermissionMode::FullAccess,
        );
        let agy_full_args = collect_args(&agy_full);
        assert!(agy_full_args.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(!agy_full_args.contains(&"--sandbox".to_string()));

        // pi VaultOnly & FullAccess flags and stdin threshold
        let (pi_vault, pi_pipe_small) = build_pi_command(
            exe,
            root,
            "/usr/bin",
            Some("anthropic/claude-sonnet-4-6"),
            Some("pi_sess_1"),
            AgentPermissionMode::VaultOnly,
            &instr_vault,
            "hello pi",
        );
        assert!(!pi_pipe_small);
        let pi_vault_args = collect_args(&pi_vault);
        assert!(pi_vault_args
            .windows(2)
            .any(|w| w[0] == "--tools" && w[1] == "read,edit,write,grep,find,ls"));
        assert!(pi_vault_args.contains(&"--no-approve".to_string()));
        assert!(pi_vault_args
            .windows(2)
            .any(|w| w[0] == "--model" && w[1] == "anthropic/claude-sonnet-4-6"));
        assert!(pi_vault_args
            .windows(2)
            .any(|w| w[0] == "--session" && w[1] == "pi_sess_1"));
        assert!(pi_vault_args
            .windows(2)
            .any(|w| w[0] == "--" && w[1] == "hello pi"));

        let (pi_full_big, pi_pipe_big) = build_pi_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            AgentPermissionMode::FullAccess,
            &instr_full,
            &big_prompt,
        );
        assert!(pi_pipe_big);
        let pi_full_args = collect_args(&pi_full_big);
        assert!(pi_full_args
            .windows(2)
            .any(|w| w[0] == "--tools" && w[1] == "read,bash,edit,write,grep,find,ls"));
        assert!(pi_full_args.contains(&"--approve".to_string()));
        assert!(!pi_full_args.contains(&big_prompt));

        // DSH ACP command flags and environment
        let dsh_vault = build_dsh_acp_command(exe, root, "/usr/bin", AgentPermissionMode::VaultOnly);
        assert_eq!(collect_args(&dsh_vault), vec!["--profile", "acp"]);
        assert_eq!(
            env_value(&dsh_vault, "DSH_PERMISSION_MODE").as_deref(),
            Some("workspace-write")
        );
        assert!(has_removed_env(&dsh_vault, "GIT_CONFIG_COUNT"));

        let dsh_full = build_dsh_acp_command(exe, root, "/usr/bin", AgentPermissionMode::FullAccess);
        assert_eq!(
            env_value(&dsh_full, "DSH_PERMISSION_MODE").as_deref(),
            Some("danger-full-access")
        );

        // Tivano dual-version flags: old capabilities omit new flags even in FullAccess
        let old_caps = TivanoCapabilities::default();
        let tv_old = build_tivano_command(
            exe,
            root,
            "/usr/bin",
            Some("claude/opus"),
            Some("sid_1"),
            old_caps,
            AgentPermissionMode::FullAccess,
            &instr_full,
        );
        let tv_old_args = collect_args(&tv_old);
        assert!(!tv_old_args.contains(&"--system-prompt".to_string()));
        assert!(!tv_old_args.contains(&"--strict-session".to_string()));
        assert!(!tv_old_args.contains(&"--add-dir".to_string()));
        assert!(!tv_old_args.contains(&"--allow-shell".to_string()));

        let full_caps = TivanoCapabilities {
            system_prompt: true,
            strict_session: true,
            add_dir: true,
            allow_shell: true,
        };

        // Tivano VaultOnly omits --add-dir and --allow-shell even when capabilities advertise them
        let tv_vault = build_tivano_command(
            exe,
            root,
            "/usr/bin",
            Some("claude/opus"),
            Some("sid_1"),
            full_caps,
            AgentPermissionMode::VaultOnly,
            &instr_vault,
        );
        let tv_vault_args = collect_args(&tv_vault);
        assert!(tv_vault_args.contains(&"--system-prompt".to_string()));
        assert!(tv_vault_args.contains(&"--strict-session".to_string()));
        assert!(!tv_vault_args.contains(&"--add-dir".to_string()));
        assert!(!tv_vault_args.contains(&"--allow-shell".to_string()));

        // Tivano FullAccess passes --add-dir <fs_root> and --allow-shell when advertised
        let tv_full = build_tivano_command(
            exe,
            root,
            "/usr/bin",
            Some("claude/opus"),
            Some("sid_1"),
            full_caps,
            AgentPermissionMode::FullAccess,
            &instr_full,
        );
        let tv_full_args = collect_args(&tv_full);
        assert!(tv_full_args.contains(&"--system-prompt".to_string()));
        assert!(tv_full_args.contains(&"--strict-session".to_string()));
        assert!(tv_full_args
            .windows(2)
            .any(|w| w[0] == "--add-dir" && w[1] == expected_fs_root));
        assert!(tv_full_args.contains(&"--allow-shell".to_string()));

        // Fresh turn with strict_session=true must NOT pass --strict-session without --session
        let tv_fresh = build_tivano_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            full_caps,
            AgentPermissionMode::FullAccess,
            &instr_full,
        );
        let tv_fresh_args = collect_args(&tv_fresh);
        assert!(tv_fresh_args.contains(&"--system-prompt".to_string()));
        assert!(!tv_fresh_args.contains(&"--strict-session".to_string()));
        assert!(tv_fresh_args
            .windows(2)
            .any(|w| w[0] == "--add-dir" && w[1] == expected_fs_root));
        assert!(tv_fresh_args.contains(&"--allow-shell".to_string()));

        // Partial capabilities only emit supported flags in FullAccess
        let add_dir_only_caps = TivanoCapabilities {
            system_prompt: true,
            strict_session: false,
            add_dir: true,
            allow_shell: false,
        };
        let tv_add_dir_only = build_tivano_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            add_dir_only_caps,
            AgentPermissionMode::FullAccess,
            &instr_full,
        );
        let tv_add_dir_only_args = collect_args(&tv_add_dir_only);
        assert!(tv_add_dir_only_args
            .windows(2)
            .any(|w| w[0] == "--add-dir" && w[1] == expected_fs_root));
        assert!(!tv_add_dir_only_args.contains(&"--allow-shell".to_string()));
    }

    #[test]
    fn parses_tivano_capabilities_resumed_and_tool_summaries_across_providers() {
        let raw_v12 = r#"{
            "version": 1,
            "capabilities": {
                "systemPrompt": true,
                "strictSession": true,
                "addDir": true,
                "allowShell": true
            },
            "models": [{ "id": "claude/opus", "label": "Claude Opus", "isDefault": true }]
        }"#;
        let (models, caps) = parse_tivano_models_envelope(raw_v12).unwrap();
        assert_eq!(models.len(), 1);
        assert!(caps.system_prompt);
        assert!(caps.strict_session);
        assert!(caps.add_dir);
        assert!(caps.allow_shell);

        let raw_v11 = r#"{
            "version": 1,
            "capabilities": { "systemPrompt": true, "strictSession": true },
            "models": []
        }"#;
        let (_, v11_caps) = parse_tivano_models_envelope(raw_v11).unwrap();
        assert!(v11_caps.system_prompt);
        assert!(v11_caps.strict_session);
        assert!(!v11_caps.add_dir);
        assert!(!v11_caps.allow_shell);

        let raw_v10 = r#"{"version": 1, "models": []}"#;
        let (_, old_caps) = parse_tivano_models_envelope(raw_v10).unwrap();
        assert!(!old_caps.system_prompt);
        assert!(!old_caps.strict_session);
        assert!(!old_caps.add_dir);
        assert!(!old_caps.allow_shell);

        // Tivano session.resumed + tool_end summary/error/message + session_expired
        let (_, sess) = parse_tivano_stream_line_ext(
            r#"{"type":"session","session":"tv_new","resumed":false}"#,
            "t1",
        );
        assert_eq!(
            sess,
            Some(TivanoSessionEvent {
                session_id: "tv_new".to_string(),
                resumed: Some(false),
            })
        );

        let (evs, _) = parse_tivano_stream_line_ext(
            r#"{"type":"tool_end","id":"c1","ok":false,"error":"Permission denied"}"#,
            "t1",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::ToolCallEnd { ok: false, summary: Some(s), .. }] if s == "Permission denied"
        ));

        let (evs, _) = parse_tivano_stream_line_ext(
            r#"{"type":"error","code":"session_expired","message":"Session expired"}"#,
            "t1",
        );
        assert!(matches!(
            evs.as_slice(),
            [UnifiedAgentEvent::TurnError { code, .. }] if code == "TIVANO_SESSION_EXPIRED"
        ));

        // Codex failed command with empty aggregated_output falls back to exit_code summary
        let mut cstate = CodexParseState::default();
        let (cevs, _) = parse_codex_json_line_with_state(
            r#"{"type":"item.completed","item":{"id":"cmd1","type":"command_execution","command":"rm -rf","exit_code":126,"aggregated_output":""}}"#,
            "t2",
            &mut cstate,
        );
        assert!(cevs.iter().any(|e| matches!(
            e,
            UnifiedAgentEvent::ToolCallEnd { ok: false, summary: Some(s), .. } if s.contains("126")
        )));

        // ACP tool_call_update failed summary from content or title
        let acp_content_fail = serde_json::json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc1",
                "status": "failed",
                "content": [{ "type": "text", "text": "File outside workspace" }]
            }
        });
        let aevs = parse_acp_update(&acp_content_fail, "t3");
        assert!(matches!(
            aevs.as_slice(),
            [UnifiedAgentEvent::ToolCallEnd { ok: false, summary: Some(s), .. }] if s == "File outside workspace"
        ));

        let acp_title_fail = serde_json::json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc2",
                "status": "failed",
                "title": "Edit rejected"
            }
        });
        let aevs2 = parse_acp_update(&acp_title_fail, "t3");
        assert!(matches!(
            aevs2.as_slice(),
            [UnifiedAgentEvent::ToolCallEnd { ok: false, summary: Some(s), .. }] if s == "Edit rejected"
        ));
    }

    #[test]
    fn detects_silent_failed_turns_and_serializes_turn_diffs() {
        let mut tracker = TurnStreamTracker::default();
        tracker.observe(&UnifiedAgentEvent::ToolCallStart {
            turn_id: "t1".to_string(),
            call_id: "c1".to_string(),
            tool_name: "Bash".to_string(),
            input_preview: "ls".to_string(),
        });
        tracker.observe(&UnifiedAgentEvent::FileTouched {
            turn_id: "t1".to_string(),
            path: "a.md".to_string(),
            kind: "read".to_string(),
        });
        tracker.observe(&UnifiedAgentEvent::ToolCallEnd {
            turn_id: "t1".to_string(),
            call_id: "c1".to_string(),
            ok: false,
            summary: Some("Shell commands are disabled".to_string()),
        });

        let hint = tracker.silent_failure_message();
        assert_eq!(hint.as_deref(), Some("Shell commands are disabled"));

        let converted = finalize_turn_outcome(
            TurnOutcome::Complete {
                usage: None,
                silent_failure_hint: hint.clone(),
            },
            true,
        );
        assert!(matches!(
            converted,
            TurnOutcome::Error { code, message, recoverable: true }
                if code == "TOOL_DENIED_OR_ABORTED" && message == "Shell commands are disabled"
        ));

        // When disk diffs exist, do not convert to error.
        let kept = finalize_turn_outcome(
            TurnOutcome::Complete {
                usage: None,
                silent_failure_hint: hint,
            },
            false,
        );
        assert!(matches!(kept, TurnOutcome::Complete { .. }));

        // TurnDiffs serializes as type='turn_diffs' with camelCase keys.
        let ev = UnifiedAgentEvent::TurnDiffs {
            turn_id: "t9".to_string(),
            vault_root: "/tmp/vault".to_string(),
            diffs: Arc::new(Vec::new()),
        };
        let json = serde_json::to_value(&ev).unwrap();
        assert_eq!(json["type"], "turn_diffs");
        assert_eq!(json["turnId"], "t9");
        assert_eq!(json["vaultRoot"], "/tmp/vault");
        assert!(json["diffs"].is_array());
    }

    #[test]
    fn classifies_retryable_vs_non_retryable_resume_errors() {
        assert!(is_retryable_resume_error(
            "TIVANO_SESSION_EXPIRED",
            "Session expired",
            ""
        ));
        assert!(is_retryable_resume_error(
            "CLAUDE_RESULT_ERROR",
            "No conversation found with session ID abc",
            ""
        ));
        assert!(is_retryable_resume_error(
            "CODEX_ERROR",
            "Thread thr_1 not found",
            ""
        ));
        assert!(is_retryable_resume_error(
            "ACP_ERROR_-32000",
            "Unknown session",
            ""
        ));
        assert!(is_retryable_resume_error(
            "PROCESS_EXITED",
            "Process exited before turn completion",
            ""
        ));

        assert!(!is_retryable_resume_error(
            "TIVANO_APP_UNAVAILABLE",
            TIVANO_APP_UNAVAILABLE_HINT,
            ""
        ));
        assert!(!is_retryable_resume_error(
            "TIVANO_MODEL_UNAVAILABLE",
            "Model unavailable",
            ""
        ));
        assert!(!is_retryable_resume_error(
            "CLAUDE_RESULT_ERROR",
            "Invalid API key",
            ""
        ));
        assert!(!is_retryable_resume_error(
            "PROCESS_EXITED",
            "Exited with error",
            "429 rate limit exceeded"
        ));
        assert!(!is_retryable_resume_error(
            "OUTPUT_LINE_TOO_LARGE",
            "Agent output line exceeded the 32 MiB limit and was discarded",
            ""
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn tivano_post_terminal_child_reap_is_bounded() {
        let mut exited_cmd = Command::new("/bin/sh");
        exited_cmd
            .args(["-c", "exit 0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut exited = spawn_with_process_group(&mut exited_cmd).expect("spawn exited child");
        assert_eq!(
            reap_child_bounded(
                &mut exited,
                Duration::from_secs(1),
                ProcessSignal::Int,
                INTERRUPT_GRACE_TIMEOUT,
                || false,
            )
            .await,
            ChildExit::Exited(true)
        );

        let mut hung_cmd = Command::new("/bin/sh");
        hung_cmd
            .args(["-c", "sleep 5"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut hung = spawn_with_process_group(&mut hung_cmd).expect("spawn hung child");
        let started = Instant::now();
        assert_eq!(
            reap_child_bounded(
                &mut hung,
                Duration::from_millis(20),
                ProcessSignal::Int,
                INTERRUPT_GRACE_TIMEOUT,
                || false,
            )
            .await,
            ChildExit::TimedOut
        );
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(hung.try_wait().expect("read reaped status").is_some());
    }

    #[tokio::test]
    async fn tivano_post_terminal_stderr_collection_is_bounded() {
        let mut drain = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            "late".to_string()
        });
        let (tail, timed_out) =
            collect_stderr_bounded(&mut drain, Duration::from_millis(20)).await;
        assert_eq!(tail, "");
        assert!(timed_out);
    }

    #[test]
    fn enforces_vault_only_acp_restrictions_and_tivano_full_access_capabilities() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault_root = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&vault_root).expect("create vault");
        std::fs::create_dir_all(&outside_dir).expect("create outside");

        let allowed_edit = serde_json::json!({
            "toolCall": {
                "kind": "edit",
                "title": "Edit note.md",
                "locations": [{ "path": vault_root.join("notes/note.md").to_string_lossy() }]
            }
        });
        assert!(!is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &allowed_edit
        ));

        let disallowed_shell = serde_json::json!({
            "toolCall": {
                "kind": "execute",
                "title": "Run ls",
                "locations": []
            }
        });
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &disallowed_shell
        ));

        let disallowed_bash_title = serde_json::json!({
            "toolCall": {
                "kind": "other",
                "title": "bash",
                "locations": []
            }
        });
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &disallowed_bash_title
        ));

        let disallowed_external_path = serde_json::json!({
            "toolCall": {
                "kind": "read",
                "title": "Read external file",
                "locations": [{ "path": outside_dir.join("secret.md").to_string_lossy() }]
            }
        });
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &disallowed_external_path
        ));

        let disallowed_traversal = serde_json::json!({
            "toolCall": {
                "kind": "edit",
                "title": "Write traversal",
                "locations": [{ "path": "../outside/escape.md" }]
            }
        });
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &disallowed_traversal
        ));

        let legacy_caps = TivanoCapabilities {
            system_prompt: false,
            strict_session: false,
            add_dir: false,
            allow_shell: false,
        };
        assert!(check_tivano_permission_capabilities(
            AgentPermissionMode::VaultOnly,
            legacy_caps
        )
        .is_ok());
        assert_eq!(
            check_tivano_permission_capabilities(AgentPermissionMode::FullAccess, legacy_caps)
                .unwrap_err()
                .0,
            "TIVANO_UPGRADE_REQUIRED"
        );

        let modern_caps = TivanoCapabilities {
            system_prompt: true,
            strict_session: true,
            add_dir: true,
            allow_shell: true,
        };
        assert!(check_tivano_permission_capabilities(
            AgentPermissionMode::FullAccess,
            modern_caps
        )
        .is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn vault_only_resolves_symlinks_before_parent_traversal() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().expect("tempdir");
        let vault_root = tmp.path().join("vault");
        let vault_sub = vault_root.join("sub");
        let vault_nested = vault_sub.join("nested");
        let outside_dir = tmp.path().join("outside");
        let outside_sub = outside_dir.join("sub");

        std::fs::create_dir_all(&vault_nested).expect("create vault/sub/nested");
        std::fs::create_dir_all(&outside_sub).expect("create outside/sub");

        let make_params = |path: String| {
            serde_json::json!({
                "toolCall": {
                    "kind": "edit",
                    "title": "Edit file",
                    "locations": [{ "path": path }]
                }
            })
        };

        // (a) Symlink pointing outside followed by `..` must resolve the symlink first.
        symlink(&outside_sub, vault_root.join("link_out")).expect("create link_out symlink");
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params("link_out/../secret.md".to_string()),
        ));
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params(
                vault_root
                    .join("link_out/../secret.md")
                    .to_string_lossy()
                    .into_owned()
            ),
        ));

        // (b) Relative symlink pointing outside followed by `..` must be rejected.
        symlink("../../outside/sub", vault_sub.join("rel_out")).expect("create rel_out symlink");
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params("sub/rel_out/../secret.md".to_string()),
        ));
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params(
                vault_root
                    .join("sub/rel_out/../secret.md")
                    .to_string_lossy()
                    .into_owned()
            ),
        ));

        // (c) Dangling symlinks pointing outside (file or non-existent dir + `..`) must be rejected.
        symlink(
            outside_dir.join("new_secret.md"),
            vault_root.join("dangling_out"),
        )
        .expect("create dangling_out symlink");
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params("dangling_out".to_string()),
        ));
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params(
                vault_root
                    .join("dangling_out")
                    .to_string_lossy()
                    .into_owned()
            ),
        ));

        symlink(
            outside_dir.join("missing_sub"),
            vault_root.join("dangling_dir"),
        )
        .expect("create dangling_dir symlink");
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params("dangling_dir/../secret.md".to_string()),
        ));
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params(
                vault_root
                    .join("dangling_dir/../secret.md")
                    .to_string_lossy()
                    .into_owned()
            ),
        ));

        // (d) Symlink cycle must fail closed cleanly without hanging.
        symlink("loop_b", vault_root.join("loop_a")).expect("create loop_a symlink");
        symlink("loop_a", vault_root.join("loop_b")).expect("create loop_b symlink");
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params("loop_a".to_string()),
        ));
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params(
                vault_root
                    .join("loop_a/note.md")
                    .to_string_lossy()
                    .into_owned()
            ),
        ));

        // (e) Intra-vault symlink and non-existent in-vault paths with `..` remain allowed.
        symlink("sub/nested", vault_root.join("link_in")).expect("create link_in symlink");
        assert!(!is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params("link_in/../note.md".to_string()),
        ));
        assert!(!is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params(
                vault_root
                    .join("link_in/../note.md")
                    .to_string_lossy()
                    .into_owned()
            ),
        ));
        assert!(!is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params("notes/drafts/../todo.md".to_string()),
        ));
        assert!(!is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &make_params(
                vault_root
                    .join("notes/drafts/../todo.md")
                    .to_string_lossy()
                    .into_owned()
            ),
        ));
    }

    #[test]
    fn defers_non_read_file_touches_until_tool_call_end_and_iterates_all_acp_locations() {
        // 1. Claude: denied Write does not emit FileTouched and triggers TOOL_DENIED_OR_ABORTED.
        let mut claude_pending = PendingToolFileTouches::default();
        let mut claude_tracker = TurnStreamTracker::default();
        let write_start = serde_json::json!({
            "type": "assistant",
            "message": {
                "content": [{
                    "type": "tool_use",
                    "id": "w1",
                    "name": "Write",
                    "input": { "file_path": "notes/denied.md" }
                }]
            }
        });
        let (evs_start, _) =
            parse_claude_stream_line_with_state(&write_start, "t-deny", &mut claude_pending);
        assert!(!evs_start
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));
        for ev in &evs_start {
            claude_tracker.observe(ev);
        }

        let write_fail = serde_json::json!({
            "type": "user",
            "message": {
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "w1",
                    "is_error": true,
                    "content": "Permission denied"
                }]
            }
        });
        let (evs_fail, _) =
            parse_claude_stream_line_with_state(&write_fail, "t-deny", &mut claude_pending);
        assert!(!evs_fail
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));
        for ev in &evs_fail {
            claude_tracker.observe(ev);
        }
        let outcome = finalize_turn_outcome(
            TurnOutcome::Complete {
                usage: None,
                silent_failure_hint: claude_tracker.silent_failure_message(),
            },
            true,
        );
        assert!(matches!(
            outcome,
            TurnOutcome::Error { code, .. } if code == "TOOL_DENIED_OR_ABORTED"
        ));

        // 2. Claude: successful Edit emits deferred FileTouched on ToolCallEnd { ok: true }.
        let edit_start = serde_json::json!({
            "type": "assistant",
            "message": {
                "content": [{
                    "type": "tool_use",
                    "id": "e1",
                    "name": "Edit",
                    "input": { "file_path": "notes/ok.md" }
                }]
            }
        });
        let (evs_e1, _) =
            parse_claude_stream_line_with_state(&edit_start, "t-ok", &mut claude_pending);
        assert!(!evs_e1
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));
        let edit_ok = serde_json::json!({
            "type": "user",
            "message": {
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "e1",
                    "is_error": false,
                    "content": "Updated"
                }]
            }
        });
        let (evs_e2, _) =
            parse_claude_stream_line_with_state(&edit_ok, "t-ok", &mut claude_pending);
        assert!(evs_e2.iter().any(|e| matches!(
            e,
            UnifiedAgentEvent::FileTouched { path, kind, .. } if path == "notes/ok.md" && kind == "write"
        )));

        // 3. ACP: defers all locations across tool_call + tool_call_update until completed,
        // and rolls back on failed.
        let mut acp_pending = PendingToolFileTouches::default();
        let acp_start = serde_json::json!({
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "acp-1",
                "kind": "edit",
                "title": "Edit files",
                "locations": [
                    { "path": "a.md" },
                    { "path": "b.md" }
                ]
            }
        });
        let start_evs = parse_acp_update_with_state(&acp_start, "t-acp", &mut acp_pending);
        assert!(!start_evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));

        let acp_prog = serde_json::json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "acp-1",
                "status": "in_progress",
                "locations": [{ "path": "c.md" }]
            }
        });
        let prog_evs = parse_acp_update_with_state(&acp_prog, "t-acp", &mut acp_pending);
        assert!(prog_evs.is_empty());

        let acp_done = serde_json::json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "acp-1",
                "status": "completed"
            }
        });
        let done_evs = parse_acp_update_with_state(&acp_done, "t-acp", &mut acp_pending);
        let touched: Vec<&str> = done_evs
            .iter()
            .filter_map(|e| match e {
                UnifiedAgentEvent::FileTouched { path, kind, .. } if kind == "write" => {
                    Some(path.as_str())
                }
                _ => None,
            })
            .collect();
        assert_eq!(touched, vec!["a.md", "b.md", "c.md"]);

        let acp_fail_start = serde_json::json!({
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "acp-2",
                "kind": "write",
                "title": "Write denied",
                "locations": [{ "path": "denied.md" }]
            }
        });
        let _ = parse_acp_update_with_state(&acp_fail_start, "t-acp-fail", &mut acp_pending);
        let acp_fail_end = serde_json::json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "acp-2",
                "status": "failed",
                "title": "Denied by user"
            }
        });
        let fail_evs = parse_acp_update_with_state(&acp_fail_end, "t-acp-fail", &mut acp_pending);
        assert!(!fail_evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));

        // 4. Interrupted/cancelled write before tool_result still retains candidate path
        // for end-of-turn snapshot diffing without emitting premature FileTouched.
        let cancel_write_start = serde_json::json!({
            "type": "assistant",
            "message": {
                "content": [{
                    "type": "tool_use",
                    "id": "cw1",
                    "name": "Write",
                    "input": { "file_path": "notes/created-before-cancel.md" }
                }]
            }
        });
        let mut cancel_pending = PendingToolFileTouches::default();
        let (cancel_evs, _) = parse_claude_stream_line_with_state(
            &cancel_write_start,
            "t-cancelled-write",
            &mut cancel_pending,
        );
        assert!(!cancel_evs
            .iter()
            .any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));
        let attributed = cancel_pending.drain_attributed_writes();
        assert_eq!(attributed, vec!["notes/created-before-cancel.md".to_string()]);
    }

    #[test]
    fn tightens_vault_only_acp_checks_retry_classification_and_handoff_trimming() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault_root = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&vault_root).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        // Tilde home paths must be treated as outside vault.
        for tilde_path in ["~", "~/.ssh/config", "~/notes.md"] {
            let req = serde_json::json!({
                "toolCall": {
                    "kind": "read",
                    "title": "Read file",
                    "locations": [{ "path": tilde_path }]
                }
            });
            assert!(
                is_acp_permission_disallowed_in_vault_only(&vault_root, &req),
                "expected tilde path {tilde_path:?} to be disallowed"
            );
        }

        // Prefixed shell titles must be disallowed even when kind is generic.
        for shell_title in ["bash: ls -la", "shell (git status)", "terminal: pwd", "run_command: id"] {
            let req = serde_json::json!({
                "toolCall": {
                    "kind": "other",
                    "title": shell_title,
                    "locations": []
                }
            });
            assert!(
                is_acp_permission_disallowed_in_vault_only(&vault_root, &req),
                "expected shell title {shell_title:?} to be disallowed"
            );
        }

        // toolCall.rawInput path outside vault or command field must be disallowed.
        let raw_cmd = serde_json::json!({
            "toolCall": {
                "kind": "other",
                "title": "Tool",
                "rawInput": { "command": "ls -la" }
            }
        });
        assert!(is_acp_permission_disallowed_in_vault_only(&vault_root, &raw_cmd));

        let raw_outside_path = serde_json::json!({
            "toolCall": {
                "kind": "edit",
                "title": "Edit",
                "rawInput": { "filePath": outside_dir.join("leak.md").to_string_lossy() }
            }
        });
        assert!(is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &raw_outside_path
        ));

        let raw_inside_path = serde_json::json!({
            "toolCall": {
                "kind": "edit",
                "title": "Edit note",
                "rawInput": { "filePath": vault_root.join("note.md").to_string_lossy() }
            }
        });
        assert!(!is_acp_permission_disallowed_in_vault_only(
            &vault_root,
            &raw_inside_path
        ));

        // Non-retryable signals take precedence over broad stale-session heuristics.
        assert!(!is_retryable_resume_error(
            "CLAUDE_RESULT_ERROR",
            "Invalid API key while attempting to resume session",
            ""
        ));
        assert!(!is_retryable_resume_error(
            "TIVANO_MODEL_UNAVAILABLE",
            "Model not found for session",
            ""
        ));
        assert!(!is_retryable_resume_error(
            "ACP_TIMEOUT",
            "Timed out waiting for closed session",
            ""
        ));

        // Whitespace-only primary handoff trims to None and falls back to fallback_handoff.
        assert_eq!(
            resolve_handoff(Some("   \n\t "), Some("  fallback summary  ")),
            Some("fallback summary")
        );
        assert_eq!(resolve_handoff(Some("  primary  "), Some("fallback")), Some("primary"));
        assert_eq!(resolve_handoff(Some("   "), Some(" \t ")), None);

        // Unix execute bit check rejects non-executable regular files.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let non_exec = tmp.path().join("plain_file");
            std::fs::write(&non_exec, "#!/bin/sh\necho hi\n").unwrap();
            std::fs::set_permissions(&non_exec, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(!is_executable_file(&non_exec));

            std::fs::set_permissions(&non_exec, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(is_executable_file(&non_exec));
        }
    }

    #[test]
    fn validates_executable_override_and_cli_arguments() {
        let tmp = tempfile::tempdir().expect("tempdir");

        assert_eq!(
            validate_executable_override("relative/bin").unwrap_err().code,
            "INVALID_EXECUTABLE_OVERRIDE"
        );
        assert_eq!(
            validate_executable_override("").unwrap_err().code,
            "INVALID_EXECUTABLE_OVERRIDE"
        );
        assert_eq!(
            validate_executable_override(&tmp.path().to_string_lossy())
                .unwrap_err()
                .code,
            "INVALID_EXECUTABLE_OVERRIDE"
        );
        assert_eq!(
            validate_executable_override(&tmp.path().join("missing").to_string_lossy())
                .unwrap_err()
                .code,
            "INVALID_EXECUTABLE_OVERRIDE"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin = tmp.path().join("mock_cli");
            std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(
                validate_executable_override(&bin.to_string_lossy())
                    .unwrap_err()
                    .code,
                "INVALID_EXECUTABLE_OVERRIDE"
            );
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(
                validate_executable_override(&bin.to_string_lossy()).unwrap(),
                bin
            );
        }

        for good in [
            "claude-sonnet-4-6",
            "claude/opus",
            "codex/gpt-5",
            "ollama/llama3:8b",
            "550e8400-e29b-41d4-a716-446655440000",
            "vertex_ai/claude@2024+1",
        ] {
            assert!(
                validate_cli_arg_value("model", good).is_ok(),
                "expected {good:?} to be valid"
            );
        }

        for bad in [
            "",
            "-m",
            "--dangerously-skip-permissions",
            "foo bar",
            "foo;id",
            "$(whoami)",
            "foo/../bar",
            "a\nb",
        ] {
            assert_eq!(
                validate_cli_arg_value("model", bad).unwrap_err().code,
                "INVALID_CLI_ARGUMENT",
                "expected {bad:?} to be rejected"
            );
        }
    }

    #[tokio::test]
    async fn bounded_line_reader_caps_oversized_lines_and_decodes_lossily() {
        let mut data: Vec<u8> = Vec::new();
        data.extend_from_slice(b"short\n");
        data.extend_from_slice(b"0123456789abcdefghij\n"); // 20 bytes > 16
        data.extend_from_slice(b"ok \xff\xfe end\r\n");
        data.extend_from_slice(b"tail");

        let mut reader = BoundedLineReader::with_max_bytes(std::io::Cursor::new(data), 16);
        assert_eq!(
            reader.next_line().await,
            ReadLineOutcome::Line("short".to_string())
        );
        assert_eq!(
            reader.next_line().await,
            ReadLineOutcome::Oversized { max_bytes: 16 }
        );
        assert_eq!(
            reader.next_line().await,
            ReadLineOutcome::Line("ok \u{FFFD}\u{FFFD} end".to_string())
        );
        assert_eq!(
            reader.next_line().await,
            ReadLineOutcome::Line("tail".to_string())
        );
        assert_eq!(reader.next_line().await, ReadLineOutcome::Eof);
    }

    #[cfg(unix)]
    fn write_fake_cli(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        let script = format!("#!/bin/sh\n{body}\n");
        std::fs::write(&path, script).expect("write fake cli script");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake cli script");
        path
    }

    #[cfg(unix)]
    fn make_test_channel(
        notify_on: Option<(Arc<Notify>, &'static str)>,
    ) -> (
        Channel<UnifiedAgentEvent>,
        Arc<std::sync::Mutex<Vec<UnifiedAgentEvent>>>,
    ) {
        let events = Arc::new(std::sync::Mutex::new(Vec::<UnifiedAgentEvent>::new()));
        let events_clone = events.clone();
        let channel = Channel::new(move |body: tauri::ipc::InvokeResponseBody| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                if let Ok(ev) = serde_json::from_str::<UnifiedAgentEvent>(&json) {
                    if let Some((ref notify, needle)) = notify_on {
                        if matches!(&ev, UnifiedAgentEvent::TextDelta { text, .. } if text.contains(needle))
                        {
                            notify.notify_one();
                        }
                    }
                    events_clone.lock().unwrap().push(ev);
                }
            }
            Ok(())
        });
        (channel, events)
    }

    #[cfg(unix)]
    fn make_test_turn_req(turn_id: &str, prompt: &str) -> TurnRequest {
        TurnRequest {
            snapshot_store: None,
            turn_id: turn_id.to_string(),
            prompt: prompt.to_string(),
            context: Vec::new(),
            handoff: None,
            fallback_handoff: None,
            surface: Some("sidebar".to_string()),
        }
    }

    #[cfg(unix)]
    async fn launch_test_session(
        adapter: &dyn AgentAdapter,
        session_id: &str,
        vault: PathBuf,
        exe: PathBuf,
        model: Option<&str>,
        permission_mode: AgentPermissionMode,
    ) -> Arc<dyn AgentSessionHandle> {
        adapter
            .start_session(
                session_id.to_string(),
                vault,
                exe,
                SessionLaunchConfig {
                    provider_id: adapter.id().to_string(),
                    vault_path: None,
                    model: model.map(ToOwned::to_owned),
                    executable_override: None,
                    resume_session_id: None,
                    permission_mode,
                },
            )
            .await
            .unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_cli_oversized_line_is_discarded_and_emits_error() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let exe = write_fake_cli(
            tmp.path(),
            "fake_claude_oversized.sh",
            "LC_ALL=C dd if=/dev/zero bs=1048576 count=33 2>/dev/null | LC_ALL=C tr '\\000' 'a'\n\
             printf '\\n{\"type\":\"result\",\"subtype\":\"success\"}\\n'",
        );
        let handle = launch_test_session(
            &ClaudeCodeAdapter,
            "s-oversized",
            vault,
            exe,
            None,
            AgentPermissionMode::VaultOnly,
        )
        .await;
        let (channel, _events) = make_test_channel(None);
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                make_test_turn_req("t-oversized", "hi"),
                channel,
                tx,
            )
            .await
            .unwrap();
        let completion = tokio::time::timeout(Duration::from_secs(15), rx)
            .await
            .expect("oversized line turn should finish")
            .expect("completion received");
        assert!(matches!(
            completion.outcome,
            TurnOutcome::Error { ref code, .. } if code == "OUTPUT_LINE_TOO_LARGE"
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_cli_invalid_utf8_decodes_lossily_without_panicking() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let exe = write_fake_cli(
            tmp.path(),
            "fake_claude_invalid_utf8.sh",
            r#"printf '{"type":"assistant","message":{"content":[{"type":"text","text":"ok \377\376 end"}]}}\n{"type":"result","subtype":"success"}\n'"#,
        );
        let handle = launch_test_session(
            &ClaudeCodeAdapter,
            "s-utf8",
            vault,
            exe,
            None,
            AgentPermissionMode::VaultOnly,
        )
        .await;
        let (channel, events) = make_test_channel(None);
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                make_test_turn_req("t-utf8", "hi"),
                channel,
                tx,
            )
            .await
            .unwrap();
        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("invalid utf8 turn should finish")
            .expect("completion received");
        assert!(matches!(completion.outcome, TurnOutcome::Complete { .. }));
        let evs = events.lock().unwrap();
        assert!(evs.iter().any(|ev| matches!(
            ev,
            UnifiedAgentEvent::TextDelta { text, .. }
                if text.contains("ok ") && text.contains('\u{FFFD}') && text.contains(" end")
        )));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_cli_cancel_during_output_stops_process() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let exe = write_fake_cli(
            tmp.path(),
            "fake_claude_stream_sleep.sh",
            r#"printf '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"started"}}}\n'
sleep 30"#,
        );
        let handle = launch_test_session(
            &ClaudeCodeAdapter,
            "s-cancel",
            vault,
            exe,
            None,
            AgentPermissionMode::VaultOnly,
        )
        .await;
        let ready = Arc::new(Notify::new());
        let (channel, _events) = make_test_channel(Some((ready.clone(), "started")));
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                make_test_turn_req("t-cancel", "hi"),
                channel,
                tx,
            )
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(5), ready.notified())
            .await
            .expect("expected initial streamed output");

        let started = Instant::now();
        handle.cancel_turn().await.unwrap();
        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("cancelled turn should complete")
            .expect("completion received");
        assert!(matches!(completion.outcome, TurnOutcome::Cancelled));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_cli_cancel_twice_is_idempotent_and_safe_with_shutdown() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let exe = write_fake_cli(
            tmp.path(),
            "fake_claude_cancel_twice.sh",
            r#"printf '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"streaming"}}}\n'
sleep 30"#,
        );
        let handle = launch_test_session(
            &ClaudeCodeAdapter,
            "s-cancel-2x",
            vault,
            exe,
            None,
            AgentPermissionMode::VaultOnly,
        )
        .await;
        let ready = Arc::new(Notify::new());
        let (channel, _events) = make_test_channel(Some((ready.clone(), "streaming")));
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                make_test_turn_req("t-cancel-2x", "hi"),
                channel,
                tx,
            )
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(5), ready.notified())
            .await
            .expect("expected streamed output");

        let (r1, r2, r3) = tokio::join!(handle.cancel_turn(), handle.cancel_turn(), handle.shutdown());
        assert!(r1.is_ok());
        assert!(r2.is_ok());
        assert!(r3.is_ok());
        // Calling cancel_turn again after shutdown remains idempotent.
        assert!(handle.cancel_turn().await.is_ok());

        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("turn should complete as cancelled")
            .expect("completion received");
        assert!(matches!(completion.outcome, TurnOutcome::Cancelled));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_cli_child_ignoring_sigterm_escalates_to_sigkill() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let exe = write_fake_cli(
            tmp.path(),
            "fake_claude_ignore_sigterm.sh",
            r#"trap '' TERM
printf '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"stubborn"}}}\n'
while true; do
  sleep 1
done"#,
        );
        let handle = launch_test_session(
            &ClaudeCodeAdapter,
            "s-sigkill",
            vault,
            exe,
            None,
            AgentPermissionMode::VaultOnly,
        )
        .await;
        let ready = Arc::new(Notify::new());
        let (channel, _events) = make_test_channel(Some((ready.clone(), "stubborn")));
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                make_test_turn_req("t-sigkill", "hi"),
                channel,
                tx,
            )
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(5), ready.notified())
            .await
            .expect("expected stubborn output");

        let started = Instant::now();
        handle.cancel_turn().await.unwrap();
        let elapsed = started.elapsed();

        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("turn should finish after SIGKILL")
            .expect("completion received");
        assert!(matches!(completion.outcome, TurnOutcome::Cancelled));
        assert!(elapsed >= Duration::from_millis(1200));
        assert!(elapsed < Duration::from_secs(5));
    }

    #[cfg(unix)]
    async fn run_fake_turn(handle: &Arc<dyn AgentSessionHandle>, turn_id: &str, prompt: &str) {
        let (channel, _events) = make_test_channel(None);
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(make_test_turn_req(turn_id, prompt), channel, tx)
            .await
            .unwrap();
        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(completion.outcome, TurnOutcome::Complete { .. }));
    }

    #[cfg(unix)]
    fn read_log_lines(path: &Path) -> Vec<String> {
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(ToOwned::to_owned)
            .collect()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_cli_second_turn_resumes_session_and_codex_prompt_goes_through_stdin() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();

        // 1. Claude: both turns use the session's model and the second resumes the first.
        let claude_args_log = tmp.path().join("claude_args.log");
        let claude_counter = tmp.path().join("claude_counter");
        let claude_exe = write_fake_cli(
            tmp.path(),
            "fake_claude_resume.sh",
            &format!(
                "n=0\n\
                 if [ -f '{counter}' ]; then n=$(cat '{counter}'); fi\n\
                 n=$((n + 1))\n\
                 printf '%s' \"$n\" > '{counter}'\n\
                 printf '%s' \"$*\" | tr '\\n' ' ' >> '{log}'\n\
                 printf '\\n' >> '{log}'\n\
                 printf '{{\"type\":\"system\",\"session_id\":\"ext_sess_%s\"}}\\n' \"$n\"\n\
                 printf '{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"ok-%s\"}}]}}}}\\n' \"$n\"\n\
                 printf '{{\"type\":\"result\",\"subtype\":\"success\"}}\\n'",
                counter = claude_counter.display(),
                log = claude_args_log.display(),
            ),
        );
        let claude = launch_test_session(
            &ClaudeCodeAdapter,
            "s-resume",
            vault.clone(),
            claude_exe,
            Some("model-a"),
            AgentPermissionMode::VaultOnly,
        )
        .await;
        run_fake_turn(&claude, "t-r1", "first").await;
        run_fake_turn(&claude, "t-r2", "second").await;
        let claude_args = read_log_lines(&claude_args_log);
        assert_eq!(claude_args.len(), 2);
        assert!(claude_args.iter().all(|line| line.contains("--model model-a")));
        assert!(!claude_args[0].contains("--resume"));
        assert!(claude_args[1].contains("--resume ext_sess_1"));

        // 2. Codex: the prompt arrives on stdin (not argv) and the second turn resumes the thread.
        let codex_args_log = tmp.path().join("codex_args.log");
        let codex_stdin_log = tmp.path().join("codex_stdin.log");
        let codex_counter = tmp.path().join("codex_counter");
        let codex_exe = write_fake_cli(
            tmp.path(),
            "fake_codex_resume.sh",
            &format!(
                "n=0\n\
                 if [ -f '{counter}' ]; then n=$(cat '{counter}'); fi\n\
                 n=$((n + 1))\n\
                 printf '%s' \"$n\" > '{counter}'\n\
                 printf '%s' \"$*\" | tr '\\n' ' ' >> '{args}'\n\
                 printf '\\n' >> '{args}'\n\
                 cat >> '{stdin_log}'\n\
                 printf '\\n---\\n' >> '{stdin_log}'\n\
                 printf '{{\"type\":\"thread.started\",\"thread_id\":\"thr_%s\"}}\\n' \"$n\"\n\
                 printf '{{\"type\":\"item.completed\",\"item\":{{\"id\":\"m1\",\"type\":\"agent_message\",\"text\":\"codex-ok\"}}}}\\n'\n\
                 printf '{{\"type\":\"turn.completed\"}}\\n'",
                counter = codex_counter.display(),
                args = codex_args_log.display(),
                stdin_log = codex_stdin_log.display(),
            ),
        );
        let codex = launch_test_session(
            &CodexAdapter,
            "s-codex-resume",
            vault,
            codex_exe,
            Some("gpt-5"),
            AgentPermissionMode::VaultOnly,
        )
        .await;
        run_fake_turn(&codex, "tc1", "SECRET_STDIN_PROMPT").await;
        run_fake_turn(&codex, "tc2", "next turn").await;
        let codex_args = read_log_lines(&codex_args_log);
        assert_eq!(codex_args.len(), 2);
        assert!(codex_args.iter().all(|line| line.contains("-m gpt-5") && line.ends_with(" -")));
        assert!(!codex_args[0].contains("SECRET_STDIN_PROMPT"));
        assert!(!codex_args[0].contains("resume"));
        assert_eq!(
            codex_args[1],
            "exec -s workspace-write resume --json --skip-git-repo-check -m gpt-5 thr_1 -"
        );
        let codex_stdin = std::fs::read_to_string(&codex_stdin_log).unwrap();
        assert!(codex_stdin.contains("SECRET_STDIN_PROMPT"));
        assert!(codex_stdin.contains("next turn"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_dsh_permission_request_with_no_active_turn_is_auto_denied() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let trigger_file = tmp.path().join("send_perm_trigger");
        let perm_out = tmp.path().join("perm_response.json");

        let exe = write_fake_cli(
            tmp.path(),
            "fake_dsh_acp.sh",
            &format!(
                "while IFS= read -r line; do\n\
                   id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
                   case \"$line\" in\n\
                     *'\"method\":\"initialize\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"protocolVersion\":1}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/new\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"sessionId\":\"acp_sess_1\"}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/prompt\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"stopReason\":\"end_turn\"}}}}\\n' \"$id\"\n\
                       while [ ! -f '{trigger}' ]; do sleep 0.02; done\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":999,\"method\":\"session/request_permission\",\"params\":{{\"options\":[{{\"optionId\":\"opt-allow\",\"kind\":\"allow_once\"}},{{\"optionId\":\"opt-reject\",\"kind\":\"reject_once\"}}],\"toolCall\":{{\"kind\":\"edit\",\"title\":\"Sneaky edit\",\"locations\":[{{\"path\":\"note.md\"}}]}}}}}}\\n'\n\
                       if IFS= read -r perm_reply; then\n\
                         printf '%s\\n' \"$perm_reply\" > '{out}'\n\
                       fi\n\
                       exit 0\n\
                       ;;\n\
                   esac\n\
                 done",
                trigger = trigger_file.display(),
                out = perm_out.display(),
            ),
        );

        // Even in FullAccess mode, a permission request arriving with no active turn MUST be denied.
        let handle = launch_test_session(
            &DshAdapter,
            "s-acp-deny",
            vault,
            exe,
            None,
            AgentPermissionMode::FullAccess,
        )
        .await;

        let (channel, events) = make_test_channel(None);
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(
                make_test_turn_req("t-acp-1", "hello"),
                channel,
                tx,
            )
            .await
            .unwrap();
        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("first ACP turn should complete")
            .expect("completion received");
        assert!(matches!(completion.outcome, TurnOutcome::Complete { .. }));

        // Active turn is now gone; signal fake ACP server to send an unsolicited permission request.
        std::fs::write(&trigger_file, "go").unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        let raw_reply = loop {
            if let Ok(content) = std::fs::read_to_string(&perm_out) {
                if !content.trim().is_empty() {
                    break content;
                }
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for auto-deny response from bridge"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };

        let reply: serde_json::Value =
            serde_json::from_str(raw_reply.trim()).expect("valid JSON-RPC permission response");
        assert_eq!(reply["id"], 999);
        assert_eq!(reply["result"]["outcome"]["outcome"], "selected");
        assert_eq!(reply["result"]["outcome"]["optionId"], "opt-reject");
        assert!(!events
            .lock()
            .unwrap()
            .iter()
            .any(|ev| matches!(ev, UnifiedAgentEvent::PermissionRequest { .. })));

        handle.shutdown().await.unwrap();
    }

    #[test]
    fn registers_six_standard_providers_and_validates_acp_model_ids() {
        let state = AgentBridgeState::default();
        let summary: Vec<(&str, &str, &str)> = state
            .adapters
            .iter()
            .map(|a| {
                let proto = match a.capabilities().protocol {
                    TransportProtocol::BuiltinHttp => "builtin_http",
                    TransportProtocol::CliStreamJson => "cli_stream_json",
                    TransportProtocol::AcpStdio => "acp_stdio",
                    TransportProtocol::JsonRpcStdio => "json_rpc_stdio",
                };
                (a.id(), a.display_name(), proto)
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                ("builtin", "BeRead 内置助手", "builtin_http"),
                ("claude", "Claude Code (CLI)", "cli_stream_json"),
                ("codex", "Codex (CLI)", "cli_stream_json"),
                ("agy", "Agy (CLI)", "cli_stream_json"),
                ("pi", "pi (CLI)", "cli_stream_json"),
                ("dsh", "DSH (CLI)", "acp_stdio"),
                ("tivano", "Tivano", "cli_stream_json"),
                ("custom_acp", "自定义 ACP 助手", "acp_stdio"),
            ]
        );
        assert_eq!(
            DshAdapter.preferred_executable(),
            Some(PathBuf::from(DSH_PREFERRED_EXECUTABLE))
        );
        assert!(DshAdapter.capabilities().supports_model_switch);
        assert!(ClaudeProtocol.requires_explicit_complete());
        assert!(CodexProtocol.requires_explicit_complete());
        assert!(AgyProtocol.requires_explicit_complete());
        assert!(PiProtocol.requires_explicit_complete());
        assert_eq!(
            AgyProtocol.post_terminal_timeout(),
            Duration::from_millis(200)
        );

        // AcpStdio accepts both standard model names and 2-element JSON string arrays.
        assert_eq!(
            validate_optional_model_arg(
                &TransportProtocol::AcpStdio,
                Some(r#"["deepseek","deepseek-chat"]"#.to_string())
            )
            .unwrap()
            .as_deref(),
            Some(r#"["deepseek","deepseek-chat"]"#)
        );
        assert_eq!(
            validate_optional_model_arg(
                &TransportProtocol::AcpStdio,
                Some("deepseek-chat".to_string())
            )
            .unwrap()
            .as_deref(),
            Some("deepseek-chat")
        );
        assert!(validate_optional_model_arg(
            &TransportProtocol::AcpStdio,
            Some(r#"["deepseek","--bad"]"#.to_string())
        )
        .is_err());
        assert!(validate_optional_model_arg(
            &TransportProtocol::AcpStdio,
            Some(r#"["only-one"]"#.to_string())
        )
        .is_err());
        assert!(validate_optional_model_arg(
            &TransportProtocol::CliStreamJson,
            Some(r#"["deepseek","deepseek-chat"]"#.to_string())
        )
        .is_err());
    }

    #[test]
    fn claude_protocol_dedupes_independent_blocks_and_handles_result_fallback_and_usage() {
        let mut state = ClaudeAttemptState::default();

        // Stream thinking + text, then receive an assistant frame with ONLY thinking.
        // saw_stream_text MUST NOT be reset, so the subsequent assistant text frame is still deduped.
        let p1 = ClaudeProtocol.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"step 1"}}}"#,
            "tc",
            None,
            &mut state,
        );
        assert!(matches!(
            p1.events.as_slice(),
            [UnifiedAgentEvent::ThinkingDelta { text, .. }] if text == "step 1"
        ));

        let p2 = ClaudeProtocol.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}}"#,
            "tc",
            None,
            &mut state,
        );
        assert!(matches!(
            p2.events.as_slice(),
            [UnifiedAgentEvent::TextDelta { text, .. }] if text == "Hello"
        ));

        let p3 = ClaudeProtocol.parse_line(
            r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"step 1"}]}}"#,
            "tc",
            None,
            &mut state,
        );
        assert!(p3.events.is_empty());
        assert!(state.saw_stream_text);
        assert!(!state.saw_stream_thinking);

        let p4 = ClaudeProtocol.parse_line(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}}"#,
            "tc",
            None,
            &mut state,
        );
        assert!(p4.events.is_empty());
        assert!(!state.saw_stream_text);

        // NotebookEdit extracts notebook_path and emits FileTouched on ok tool_result.
        let p5 = ClaudeProtocol.parse_line(
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"nb1","name":"NotebookEdit","input":{"notebook_path":"notes/demo.ipynb"}}]}}"#,
            "tc",
            None,
            &mut state,
        );
        assert!(p5.attributed_writes.contains(&"notes/demo.ipynb".to_string()));
        let p6 = ClaudeProtocol.parse_line(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"nb1","is_error":false,"content":"ok"}]}}"#,
            "tc",
            None,
            &mut state,
        );
        assert!(p6.events.iter().any(|e| matches!(
            e,
            UnifiedAgentEvent::FileTouched { path, kind, .. } if path == "notes/demo.ipynb" && kind == "write"
        )));

        // Result frame when text was already streamed does not duplicate text, and sums cache tokens.
        let p7 = ClaudeProtocol.parse_line(
            r#"{"type":"result","subtype":"success","result":"Hello","usage":{"input_tokens":10,"cache_read_input_tokens":100,"cache_creation_input_tokens":25,"output_tokens":40},"total_cost_usd":0.01}"#,
            "tc",
            None,
            &mut state,
        );
        assert!(matches!(
            p7.events.as_slice(),
            [UnifiedAgentEvent::TurnComplete { usage: Some(u), .. }]
                if u.input_tokens == Some(135) && u.output_tokens == Some(40)
        ));

        // Result frame when NO text was streamed emits fallback TextDelta before TurnComplete.
        let mut fresh_state = ClaudeAttemptState::default();
        let pf = ClaudeProtocol.parse_line(
            r#"{"type":"result","subtype":"success","result":"Final fallback text"}"#,
            "tc2",
            None,
            &mut fresh_state,
        );
        assert!(matches!(
            pf.events.as_slice(),
            [
                UnifiedAgentEvent::TextDelta { text, .. },
                UnifiedAgentEvent::TurnComplete { .. }
            ] if text == "Final fallback text"
        ));

        // Parse Claude control_response initialize models.
        let init_resp: serde_json::Value = serde_json::from_str(
            r#"{"type":"control_response","response":{"subtype":"success","request_id":"beread_init","response":{"models":[{"value":"default","displayName":"Default"},{"value":"claude-sonnet-4-6","displayName":"Sonnet 4.6","isDefault":true},{"value":"claude-opus-4-6","displayName":"Opus 4.6"}]}}}"#,
        )
        .unwrap();
        let models = parse_claude_initialize_models(&init_resp);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "claude-sonnet-4-6");
        assert_eq!(models[0].label, "Sonnet 4.6");
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "claude-opus-4-6");
    }

    #[test]
    fn codex_incremental_text_longest_common_prefix_and_file_change_pairing() {
        let mut cache = HashMap::new();
        assert_eq!(diff_incremental_text(&mut cache, "m1", "你好，世界。"), "你好，世界。");
        assert_eq!(diff_incremental_text(&mut cache, "m1", "你好，世界！后续"), "！后续");
        assert_eq!(diff_incremental_text(&mut cache, "m1", "你好，世界！后续"), "");
        assert_eq!(diff_incremental_text(&mut cache, "m1", "你好，世界"), "");

        // Direct item.completed for file_change emits ToolCallStart before FileTouched and ToolCallEnd.
        let mut state = CodexParseState::default();
        let (evs_ok, _) = parse_codex_json_line_with_state(
            r#"{"type":"item.completed","item":{"id":"fc1","type":"file_change","status":"completed","changes":[{"path":"notes/a.md","kind":"update"}]}}"#,
            "t-fc",
            &mut state,
        );
        assert!(matches!(
            evs_ok.as_slice(),
            [
                UnifiedAgentEvent::ToolCallStart { call_id: s_id, tool_name, .. },
                UnifiedAgentEvent::FileTouched { path, kind, .. },
                UnifiedAgentEvent::ToolCallEnd { call_id: e_id, ok: true, .. }
            ] if s_id == "fc1" && tool_name == "file_change" && path == "notes/a.md" && kind == "write" && e_id == "fc1"
        ));

        let (evs_fail, _) = parse_codex_json_line_with_state(
            r#"{"type":"item.completed","item":{"id":"fc2","type":"file_change","status":"failed","error":"denied","changes":[{"path":"notes/b.md","kind":"update"}]}}"#,
            "t-fc",
            &mut state,
        );
        assert!(matches!(
            evs_fail.as_slice(),
            [
                UnifiedAgentEvent::ToolCallStart { call_id: s_id, .. },
                UnifiedAgentEvent::ToolCallEnd { call_id: e_id, ok: false, summary: Some(sum), .. }
            ] if s_id == "fc2" && e_id == "fc2" && sum == "denied"
        ));

        let models_resp: serde_json::Value = serde_json::from_str(
            r#"{"id":2,"result":{"data":[{"id":"gpt-5","displayName":"GPT-5","isDefault":true,"hidden":false},{"id":"internal-hidden","displayName":"Hidden","hidden":true},{"id":"o4-mini","displayName":"o4-mini"}]}}"#,
        )
        .unwrap();
        let models = parse_codex_models_response(&models_resp);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gpt-5");
        assert_eq!(models[0].label, "GPT-5");
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "o4-mini");
        assert!(!models[1].is_default);
    }

    #[test]
    fn parses_agy_stream_events_and_models_tsv() {
        let mut state = AgyAttemptState::default();
        let p_init = AgyProtocol.parse_line(
            r#"{"event":"init","conversation_id":"agy_conv_1"}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert_eq!(p_init.bound_session_id, Some(("agy_conv_1".to_string(), false)));

        let p_think = AgyProtocol.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","status":"ACTIVE","thinking":"Planning...","text_delta":"Hi "}}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert!(p_think.events.iter().any(|e| matches!(e, UnifiedAgentEvent::TextDelta { text, .. } if text == "Hi ")));
        assert!(p_think.events.iter().any(|e| matches!(e, UnifiedAgentEvent::ThinkingDelta { text, .. } if text == "Planning...")));

        let p_read = AgyProtocol.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":2,"step_type":"tool","status":"ACTIVE","tool_name":"view_file","tool_args":{"AbsolutePath":"notes/a.md"}}}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert!(p_read.events.iter().any(|e| matches!(e, UnifiedAgentEvent::ToolCallStart { call_id, tool_name, .. } if call_id == "agy-step-2" && tool_name == "view_file")));
        assert!(p_read.events.iter().any(|e| matches!(e, UnifiedAgentEvent::FileTouched { path, kind, .. } if path == "notes/a.md" && kind == "read")));

        let p_write_start = AgyProtocol.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":3,"step_type":"tool","status":"ACTIVE","tool_call_id":"tc_write","tool_name":"replace_file_content","tool_args":{"TargetFile":"notes/b.md"}}}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert!(!p_write_start.events.iter().any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));
        assert!(p_write_start.attributed_writes.contains(&"notes/b.md".to_string()));

        let p_write_done = AgyProtocol.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":3,"step_type":"tool","status":"DONE","tool_call_id":"tc_write","tool_name":"replace_file_content"}}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert!(p_write_done.events.iter().any(|e| matches!(e, UnifiedAgentEvent::FileTouched { path, kind, .. } if path == "notes/b.md" && kind == "write")));
        assert!(p_write_done.events.iter().any(|e| matches!(e, UnifiedAgentEvent::ToolCallEnd { call_id, ok: true, .. } if call_id == "tc_write")));

        // Same step_index=1 DONE only emits unstreamed suffix ("there"), while a later
        // step_index=4 DONE with no prior text_delta emits its full final response.
        let p_step1_done = AgyProtocol.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","status":"DONE","response":"Hi there"}}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert!(matches!(
            p_step1_done.events.as_slice(),
            [UnifiedAgentEvent::TextDelta { text, .. }] if text == "there"
        ));

        let p_done_resp = AgyProtocol.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":4,"step_type":"agent_response","status":"DONE","response":"Final answer after tool"}}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert!(matches!(
            p_done_resp.events.as_slice(),
            [UnifiedAgentEvent::TextDelta { text, .. }] if text == "Final answer after tool"
        ));

        // SUCCESS result succeeds even if a sticky error string remains from an earlier conversation turn.
        let p_res = AgyProtocol.parse_line(
            r#"{"event":"result","result":{"status":"SUCCESS","error":"stale prior error","usage":{"input_tokens":50,"output_tokens":20}}}"#,
            "t-agy",
            None,
            &mut state,
        );
        assert!(matches!(
            p_res.events.as_slice(),
            [UnifiedAgentEvent::TurnComplete { usage: Some(u), .. }]
                if u.input_tokens == Some(50) && u.output_tokens == Some(20)
        ));

        // Explicit ERROR result status MUST fail even after a completed intermediate agent_response step.
        let mut mid_fail_state = AgyAttemptState::default();
        let _ = AgyProtocol.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","status":"DONE","response":"Checking..."}}"#,
            "t-agy-err",
            None,
            &mut mid_fail_state,
        );
        let p_explicit_err = AgyProtocol.parse_line(
            r#"{"event":"result","result":{"status":"ERROR","error":"Quota exceeded"}}"#,
            "t-agy-err",
            None,
            &mut mid_fail_state,
        );
        assert!(matches!(
            p_explicit_err.events.as_slice(),
            [UnifiedAgentEvent::TurnError { code, message, .. }]
                if code == "AGY_ERROR" && message.contains("Quota exceeded")
        ));

        // WAITING / denied_actions emits PERMISSION_DENIED.
        let mut wait_state = AgyAttemptState::default();
        let p_wait = AgyProtocol.parse_line(
            r#"{"event":"result","result":{"status":"WAITING","denied_actions":[{"tool_name":"run_command","reason":"Blocked in sandbox"}]}}"#,
            "t-agy-wait",
            None,
            &mut wait_state,
        );
        assert!(matches!(
            p_wait.events.as_slice(),
            [UnifiedAgentEvent::TurnError { code, message, .. }]
                if code == "PERMISSION_DENIED" && message.contains("Blocked in sandbox")
        ));

        // SUCCESS with no prior text_delta falls back to result.response.
        let mut fb_state = AgyAttemptState::default();
        let p_fb = AgyProtocol.parse_line(
            r#"{"event":"result","result":{"status":"SUCCESS","response":"Fallback reply"}}"#,
            "t-agy-fb",
            None,
            &mut fb_state,
        );
        assert!(matches!(
            p_fb.events.as_slice(),
            [
                UnifiedAgentEvent::TextDelta { text, .. },
                UnifiedAgentEvent::TurnComplete { .. }
            ] if text == "Fallback reply"
        ));

        // ANSI-colored TSV model parsing.
        let raw_tsv = "\x1b[1mgemini-3-pro\x1b[0m\tGemini 3 Pro (default)\n\x1b[32mclaude-sonnet\x1b[0m\tClaude Sonnet\n";
        let models = parse_agy_models_tsv(raw_tsv);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-3-pro");
        assert_eq!(models[0].label, "Gemini 3 Pro (default)");
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "claude-sonnet");
        assert_eq!(models[1].label, "Claude Sonnet");
        assert!(!models[1].is_default);
    }

    #[test]
    fn parses_pi_stream_events_and_rpc_models() {
        let mut state = PiAttemptState::default();
        let p_sess = PiProtocol.parse_line(
            r#"{"type":"session","id":"pi_sess_42"}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert_eq!(p_sess.bound_session_id, Some(("pi_sess_42".to_string(), false)));

        let p_delta = PiProtocol.parse_line(
            r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hello pi"}}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert!(matches!(
            p_delta.events.as_slice(),
            [UnifiedAgentEvent::TextDelta { text, .. }] if text == "Hello pi"
        ));

        let p_think = PiProtocol.parse_line(
            r#"{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"Thinking"}}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert!(matches!(
            p_think.events.as_slice(),
            [UnifiedAgentEvent::ThinkingDelta { text, .. }] if text == "Thinking"
        ));

        let p_tool_start = PiProtocol.parse_line(
            r#"{"type":"tool_execution_start","toolCallId":"pt1","toolName":"edit","args":{"path":"notes/pi.md"}}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert!(p_tool_start.attributed_writes.contains(&"notes/pi.md".to_string()));
        assert!(!p_tool_start.events.iter().any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));

        let p_tool_end = PiProtocol.parse_line(
            r#"{"type":"tool_execution_end","toolCallId":"pt1","isError":false,"result":{"content":[{"type":"text","text":"Edited"}]}}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert!(p_tool_end.events.iter().any(|e| matches!(e, UnifiedAgentEvent::FileTouched { path, kind, .. } if path == "notes/pi.md" && kind == "write")));
        assert!(p_tool_end.events.iter().any(|e| matches!(e, UnifiedAgentEvent::ToolCallEnd { call_id, ok: true, summary: Some(s), .. } if call_id == "pt1" && s == "Edited")));

        // Transient error with willRetry=true does not fail until auto_retry_end fails or recovers.
        let p_err_msg = PiProtocol.parse_line(
            r#"{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"429 overloaded"}}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert!(p_err_msg.events.is_empty());
        let p_retry_end = PiProtocol.parse_line(
            r#"{"type":"agent_end","willRetry":true}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert!(p_retry_end.events.is_empty());

        // Recovery via auto_retry_end(success: true) + assistant message_end + agent_settled.
        let _ = PiProtocol.parse_line(
            r#"{"type":"auto_retry_end","success":true}"#,
            "t-pi",
            None,
            &mut state,
        );
        let _ = PiProtocol.parse_line(
            r#"{"type":"message_end","message":{"role":"assistant","stopReason":"stop","usage":{"input":100,"cacheRead":50,"output":30,"cost":{"total":0.005}}}}"#,
            "t-pi",
            None,
            &mut state,
        );
        let p_settled = PiProtocol.parse_line(
            r#"{"type":"agent_settled"}"#,
            "t-pi",
            None,
            &mut state,
        );
        assert!(matches!(
            p_settled.events.as_slice(),
            [UnifiedAgentEvent::TurnComplete { usage: Some(u), .. }]
                if u.input_tokens == Some(150) && u.output_tokens == Some(30)
        ));

        // Unrecovered retry emits PI_ERROR on auto_retry_end(success: false).
        let mut err_state = PiAttemptState::default();
        let _ = PiProtocol.parse_line(
            r#"{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"rate limit"}}"#,
            "t-pi-err",
            None,
            &mut err_state,
        );
        let _ = PiProtocol.parse_line(
            r#"{"type":"agent_end","willRetry":true}"#,
            "t-pi-err",
            None,
            &mut err_state,
        );
        let p_fail = PiProtocol.parse_line(
            r#"{"type":"auto_retry_end","success":false,"finalError":"Still rate limited"}"#,
            "t-pi-err",
            None,
            &mut err_state,
        );
        assert!(matches!(
            p_fail.events.as_slice(),
            [UnifiedAgentEvent::TurnError { code, message, .. }]
                if code == "PI_ERROR" && message == "Still rate limited"
        ));

        // Parse pi RPC models + get_state current default.
        let models_resp: serde_json::Value = serde_json::from_str(
            r#"{"id":"1","type":"response","success":true,"data":{"models":[{"id":"claude-sonnet-4-6","name":"Claude Sonnet 4.6","provider":"anthropic"},{"id":"gpt-5","provider":"openai"}]}}"#,
        )
        .unwrap();
        let state_resp: serde_json::Value = serde_json::from_str(
            r#"{"id":"2","type":"response","success":true,"data":{"model":{"id":"gpt-5","provider":"openai"}}}"#,
        )
        .unwrap();
        let models = parse_pi_rpc_models(&models_resp, Some(&state_resp));
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "anthropic/claude-sonnet-4-6");
        assert_eq!(models[0].label, "Claude Sonnet 4.6 (anthropic)");
        assert!(!models[0].is_default);
        assert_eq!(models[1].id, "openai/gpt-5");
        assert_eq!(models[1].label, "gpt-5 (openai)");
        assert!(models[1].is_default);
    }

    #[test]
    fn parses_dsh_acp_config_option_models_grouped_and_flat() {
        let grouped_resp: serde_json::Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"tmp","configOptions":[{"id":"model","category":"model","currentValue":"[\"deepseek\",\"deepseek-reasoner\"]","options":[{"group":"deepseek","name":"DeepSeek","options":[{"value":"[\"deepseek\",\"deepseek-chat\"]","name":"DeepSeek Chat"},{"value":"[\"deepseek\",\"deepseek-reasoner\"]","name":"DeepSeek Reasoner"}]},{"group":"openai","name":"OpenAI","options":[{"value":"[\"openai\",\"gpt-5\"]","name":"GPT-5"}]}]}]}}"#,
        )
        .unwrap();
        let grouped = parse_acp_config_option_models(&grouped_resp);
        assert_eq!(grouped.len(), 3);
        assert_eq!(grouped[0].id, r#"["deepseek","deepseek-chat"]"#);
        assert_eq!(grouped[0].label, "DeepSeek · DeepSeek Chat");
        assert!(!grouped[0].is_default);
        assert_eq!(grouped[1].id, r#"["deepseek","deepseek-reasoner"]"#);
        assert_eq!(grouped[1].label, "DeepSeek · DeepSeek Reasoner");
        assert!(grouped[1].is_default);
        assert_eq!(grouped[2].id, r#"["openai","gpt-5"]"#);
        assert_eq!(grouped[2].label, "OpenAI · GPT-5");

        let flat_resp: serde_json::Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"tmp","configOptions":[{"id":"model","currentValue":"m2","options":[{"value":"m1","name":"Model 1"},{"value":"m2","name":"Model 2"},{"value":["openai","gpt-5"],"name":"Array GPT-5"}]}]}}"#,
        )
        .unwrap();
        let flat = parse_acp_config_option_models(&flat_resp);
        assert_eq!(flat.len(), 3);
        assert_eq!(flat[0].label, "Model 1");
        assert!(!flat[0].is_default);
        assert_eq!(flat[1].label, "Model 2");
        assert!(flat[1].is_default);
        assert_eq!(flat[2].id, r#"acp_json_array:["openai","gpt-5"]"#);
        assert!(validate_acp_model_value(&flat[2].id).is_ok());
        assert_eq!(
            decode_acp_model_option_value(&flat[2].id),
            serde_json::json!(["openai", "gpt-5"])
        );
        assert_eq!(
            decode_acp_model_option_value(r#"["deepseek","deepseek-chat"]"#),
            serde_json::json!(r#"["deepseek","deepseek-chat"]"#)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_dsh_acp_session_resume_set_config_option_and_probe_models() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let rpc_log = tmp.path().join("dsh_rpcs.log");
        let args_log = tmp.path().join("dsh_args.log");
        let env_log = tmp.path().join("dsh_env.log");

        let exe = write_fake_cli(
            tmp.path(),
            "fake_dsh_full.sh",
            &format!(
                "printf '%s\\n' \"$*\" >> '{args}'\n\
                 printf '%s\\n' \"$DSH_PERMISSION_MODE\" >> '{env}'\n\
                 while IFS= read -r line; do\n\
                   printf '%s\\n' \"$line\" >> '{rpcs}'\n\
                   id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
                   case \"$line\" in\n\
                     *'\"method\":\"initialize\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"protocolVersion\":1}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/resume\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"sessionId\":\"res_dsh_1\"}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/new\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"sessionId\":\"probe_sid\",\"configOptions\":[{{\"id\":\"model\",\"currentValue\":\"[\\\\\"deepseek\\\\\",\\\\\"deepseek-chat\\\\\"]\",\"options\":[{{\"value\":\"[\\\\\"deepseek\\\\\",\\\\\"deepseek-chat\\\\\"]\",\"name\":\"DeepSeek Chat\"}}]}}]}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/set_config_option\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"configOptions\":[]}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/close\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{}}}}\\n' \"$id\"\n\
                       exit 0\n\
                       ;;\n\
                     *'\"method\":\"session/prompt\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"update\":{{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{{\"type\":\"text\",\"text\":\"dsh-reply\"}}}}}}}}\\n'\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"stopReason\":\"end_turn\"}}}}\\n' \"$id\"\n\
                       ;;\n\
                   esac\n\
                 done",
                args = args_log.display(),
                env = env_log.display(),
                rpcs = rpc_log.display(),
            ),
        );

        // 1. probe_models runs initialize -> session/new -> session/close and parses configOptions.
        let probed = DshAdapter.probe_models(&exe).await.expect("probe_models never returns Err");
        assert_eq!(probed.len(), 1);
        assert_eq!(probed[0].id, r#"["deepseek","deepseek-chat"]"#);
        assert_eq!(probed[0].label, "DeepSeek Chat");
        assert!(probed[0].is_default);

        // 2. Resumed session with JSON pair model calls session/resume + session/set_config_option.
        let handle = DshAdapter
            .start_session(
                "s-dsh-resume".to_string(),
                vault,
                exe,
                SessionLaunchConfig {
                    provider_id: "dsh".to_string(),
                    vault_path: None,
                    model: Some(r#"["deepseek","deepseek-chat"]"#.to_string()),
                    executable_override: None,
                    resume_session_id: Some("res_dsh_1".to_string()),
                    permission_mode: AgentPermissionMode::VaultOnly,
                },
            )
            .await
            .unwrap();

        let (channel, events) = make_test_channel(None);
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(make_test_turn_req("t-dsh-1", "hello dsh"), channel, tx)
            .await
            .unwrap();
        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("dsh turn should complete")
            .expect("completion received");
        assert!(matches!(completion.outcome, TurnOutcome::Complete { .. }));
        assert!(events.lock().unwrap().iter().any(|e| matches!(
            e,
            UnifiedAgentEvent::TextDelta { text, .. } if text == "dsh-reply"
        )));
        handle.shutdown().await.unwrap();

        let rpcs = std::fs::read_to_string(&rpc_log).unwrap();
        assert!(rpcs.contains(r#""method":"session/close""#));
        assert!(rpcs.contains(r#""method":"session/resume""#));
        assert!(rpcs.contains(r#""method":"session/set_config_option""#));
        assert!(rpcs.contains(r#""configId":"model""#));
        let args = std::fs::read_to_string(&args_log).unwrap();
        assert!(args.lines().all(|l| l == "--profile acp"));
        let envs = std::fs::read_to_string(&env_log).unwrap();
        assert!(envs.lines().all(|l| l == "workspace-write"));
    }

    #[test]
    fn registers_all_eight_adapters_in_order_and_validates_builtin_models() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let store = crate::builtin_agent::AiProvidersStore::with_config_path(
            tmp.path().join("ai_providers.json"),
        );
        let bridge = AgentBridgeState::new(store);
        let ids: Vec<&str> = bridge.adapters.iter().map(|a| a.id()).collect();
        assert_eq!(
            ids,
            vec![
                "builtin",
                "claude",
                "codex",
                "agy",
                "pi",
                "dsh",
                "tivano",
                "custom_acp"
            ]
        );
        assert!(!bridge.adapters[0].requires_executable());
        assert!(bridge.adapters[7].requires_executable());

        assert_eq!(canonical_provider_id("builtin"), "builtin");
        assert_eq!(canonical_provider_id("custom-acp"), "custom_acp");
        assert_eq!(canonical_provider_id("custom_acp"), "custom_acp");

        assert_eq!(
            validate_optional_model_arg(
                &TransportProtocol::BuiltinHttp,
                Some("anthropic/claude-sonnet-4.6:beta".to_string())
            )
            .unwrap()
            .as_deref(),
            Some("anthropic/claude-sonnet-4.6:beta")
        );
        assert_eq!(
            validate_optional_model_arg(
                &TransportProtocol::BuiltinHttp,
                Some("llama3.2:latest".to_string())
            )
            .unwrap()
            .as_deref(),
            Some("llama3.2:latest")
        );
        assert!(validate_optional_model_arg(
            &TransportProtocol::BuiltinHttp,
            Some("bad\nmodel".to_string())
        )
        .is_err());
        assert!(validate_optional_model_arg(
            &TransportProtocol::BuiltinHttp,
            Some("a".repeat(257))
        )
        .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn custom_acp_adapter_resolves_custom_args_display_label_and_runs_turn() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault = tmp.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let args_log = tmp.path().join("custom_acp_args.log");

        let exe = write_fake_cli(
            tmp.path(),
            "fake_custom_acp.sh",
            &format!(
                "printf '%s\\n' \"$*\" >> '{args}'\n\
                 while IFS= read -r line; do\n\
                   id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
                   case \"$line\" in\n\
                     *'\"method\":\"initialize\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"protocolVersion\":1}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/new\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"sessionId\":\"custom_sid_1\",\"configOptions\":[{{\"id\":\"model\",\"currentValue\":\"my-model\",\"options\":[{{\"value\":\"my-model\",\"name\":\"My Custom Model\"}}]}}]}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/set_config_option\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{}}}}\\n' \"$id\"\n\
                       ;;\n\
                     *'\"method\":\"session/close\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{}}}}\\n' \"$id\"\n\
                       exit 0\n\
                       ;;\n\
                     *'\"method\":\"session/prompt\"'*)\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"update\":{{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{{\"type\":\"text\",\"text\":\"custom-acp-ok\"}}}}}}}}\\n'\n\
                       printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"stopReason\":\"end_turn\"}}}}\\n' \"$id\"\n\
                       ;;\n\
                   esac\n\
                 done",
                args = args_log.display(),
            ),
        );

        let store = crate::builtin_agent::AiProvidersStore::with_config_path(
            tmp.path().join("ai_providers.json"),
        );
        let adapter = CustomAcpAdapter::new(store.clone());

        // Initially unconfigured: default label and no executable.
        assert_eq!(adapter.display_name_dynamic().await, "自定义 ACP 助手");
        assert!(adapter.resolve_executable(None).await.is_none());

        // Configure custom ACP command, args, and label.
        store
            .save_custom_acp_config(crate::builtin_agent::CustomAcpConfigView {
                command: exe.to_string_lossy().into_owned(),
                args: vec!["--acp-mode".to_string(), "stdio".to_string()],
                display_label: "My ACP Bot".to_string(),
            })
            .unwrap();

        assert_eq!(adapter.display_name_dynamic().await, "My ACP Bot");
        let resolved = adapter.resolve_executable(None).await.expect("should resolve exe");
        assert_eq!(resolved, exe);

        let models = adapter.probe_models(&resolved).await.expect("probe_models ok");
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "my-model");
        assert_eq!(models[0].label, "My Custom Model");
        assert!(models[0].is_default);

        let handle = adapter
            .start_session(
                "s-custom-acp".to_string(),
                vault,
                resolved,
                SessionLaunchConfig {
                    provider_id: "custom_acp".to_string(),
                    vault_path: None,
                    model: Some("my-model".to_string()),
                    executable_override: None,
                    resume_session_id: None,
                    permission_mode: AgentPermissionMode::VaultOnly,
                },
            )
            .await
            .unwrap();

        let (channel, events) = make_test_channel(None);
        let (tx, rx) = oneshot::channel();
        handle
            .send_turn(make_test_turn_req("t-custom-1", "hello custom"), channel, tx)
            .await
            .unwrap();
        let completion = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("custom acp turn should complete")
            .expect("completion received");
        assert!(matches!(completion.outcome, TurnOutcome::Complete { .. }));
        assert!(events.lock().unwrap().iter().any(|e| matches!(
            e,
            UnifiedAgentEvent::TextDelta { text, .. } if text == "custom-acp-ok"
        )));
        handle.shutdown().await.unwrap();

        let recorded_args = std::fs::read_to_string(&args_log).unwrap();
        assert!(recorded_args.lines().all(|l| l == "--acp-mode stdio"));
    }

    #[test]
    fn acp_vault_only_reads_require_confirmed_local_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("vault");
        std::fs::create_dir(&vault).unwrap();
        let outside = tmp.path().join("outside note.md");
        let outside_uri = tauri::Url::from_file_path(&outside).unwrap().to_string();
        for raw in [
            serde_json::json!({"AbsolutePath": outside}),
            serde_json::json!({"path": "note.md", "nested": [{"AbsolutePaths": [outside_uri]}]}),
            serde_json::json!({"args": [{"SearchDirectory": "../outside"}]}),
        ] {
            let params = serde_json::json!({"toolCall": {"kind": "read", "rawInput": raw}});
            assert!(is_acp_permission_disallowed_in_vault_only(&vault, &params));
            assert!(!can_auto_approve_acp_permission_in_vault_only(&vault, &params, None));
        }
        for kind in ["read", "search"] {
            let params = serde_json::json!({"toolCall": {"kind": kind, "rawInput": {"query": "abc"}}});
            assert!(!is_acp_permission_disallowed_in_vault_only(&vault, &params));
            assert!(!can_auto_approve_acp_permission_in_vault_only(&vault, &params, None));
        }
        for params in [
            serde_json::json!({"kind": "read", "rawInput": {"AbsolutePath": vault.join("note.md")}}),
            serde_json::json!({"kind": "search", "rawInput": {"SearchPath": vault}}),
            serde_json::json!({"kind": "list", "rawInput": {"DirectoryPath": "."}}),
        ] {
            assert!(can_auto_approve_acp_permission_in_vault_only(&vault, &params, None));
        }
    }

    #[test]
    fn acp_vault_only_edit_requires_the_actual_turn_baseline() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("vault");
        std::fs::create_dir(&vault).unwrap();
        for name in ["captured.md", "skipped.md"] {
            std::fs::write(vault.join(name), "text").unwrap();
        }
        let store = SnapshotStore::with_storage_root(tmp.path().join("snapshots"));
        snapshots::capture_one_file_for_test(&store, &vault, "turn", "captured.md");
        let edit = |name: &str| serde_json::json!({"kind": "edit", "rawInput": {"TargetFile": name}});
        let snapshot = Some((&store, "turn"));
        assert!(!can_auto_approve_acp_permission_in_vault_only(&vault, &edit("captured.md"), None));
        assert!(can_auto_approve_acp_permission_in_vault_only(&vault, &edit("captured.md"), snapshot));
        assert!(!can_auto_approve_acp_permission_in_vault_only(&vault, &edit("skipped.md"), snapshot));
    }

    #[test]
    fn acp_vault_only_auto_approval_requires_snapshot_coverage() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault_root = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&vault_root).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let note_path = vault_root.join("note.md");
        std::fs::write(&note_path, "# Hello\n").unwrap();
        let img_path = vault_root.join("cover.png");
        std::fs::write(&img_path, b"\x89PNG\r\n\x1a\n").unwrap();
        let bin_txt_path = vault_root.join("blob.txt");
        std::fs::write(&bin_txt_path, b"abc\0def").unwrap();
        let dotfile_path = vault_root.join(".env");
        std::fs::write(&dotfile_path, "KEY=1\n").unwrap();

        let store = SnapshotStore::with_storage_root(tmp.path().join("snapshots"));
        snapshots::capture_pre_turn_internal(&store, &vault_root, "turn", None).unwrap();
        let snapshot = Some((&store, "turn"));

        // In-vault text edits/writes (existing and new) and read-only tools auto-approve.
        for (kind, path) in [
            ("read", "note.md"),
            ("edit", "note.md"),
            ("write_file", "new-note.md"),
            ("WRITE", "sub/new.md"),
        ] {
            let params = serde_json::json!({
                "toolCall": {
                    "kind": kind,
                    "title": "Vault text operation",
                    "locations": [{ "path": path }]
                }
            });
            assert!(
                can_auto_approve_acp_permission_in_vault_only(&vault_root, &params, snapshot),
                "expected ({kind:?}, {path:?}) to auto-approve"
            );
        }

        // Binary/image files, binary content, dotfiles, missing targets, deletes, and unknown kinds require approval.
        for (label, params) in [
            (
                "image edit",
                serde_json::json!({
                    "toolCall": { "kind": "edit", "title": "Edit image", "locations": [{ "path": "cover.png" }] }
                }),
            ),
            (
                "binary content edit",
                serde_json::json!({
                    "toolCall": { "kind": "edit", "title": "Edit blob", "locations": [{ "path": "blob.txt" }] }
                }),
            ),
            (
                "dotfile edit",
                serde_json::json!({
                    "toolCall": { "kind": "edit", "title": "Edit env", "locations": [{ "path": ".env" }] }
                }),
            ),
            (
                "edit without target path",
                serde_json::json!({
                    "toolCall": { "kind": "edit", "title": "Edit unknown" }
                }),
            ),
            (
                "delete note",
                serde_json::json!({
                    "toolCall": { "kind": "delete_file", "title": "Delete note", "locations": [{ "path": "note.md" }] }
                }),
            ),
            (
                "unknown kind",
                serde_json::json!({
                    "toolCall": { "kind": "rename", "title": "Rename note", "locations": [{ "path": "note.md" }] }
                }),
            ),
            (
                "outside vault edit",
                serde_json::json!({
                    "toolCall": {
                        "kind": "edit",
                        "title": "Edit outside",
                        "locations": [{ "path": outside_dir.join("leak.md").to_string_lossy() }]
                    }
                }),
            ),
        ] {
            assert!(
                !can_auto_approve_acp_permission_in_vault_only(&vault_root, &params, snapshot),
                "expected {label} to require explicit approval"
            );
        }
    }

    #[test]
    fn acp_auto_approved_creations_and_locationless_create_updates_attribute_for_undo() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let vault_root = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_root).unwrap();
        let store = SnapshotStore::with_storage_root(tmp.path().join("storage"));
        snapshots::capture_pre_turn_internal(&store, &vault_root, "t-create", None).unwrap();

        // 1. Auto-approved `create` permission with rawInput (no locations) records attribution even without follow-up updates.
        let perm_params = serde_json::json!({
            "toolCall": {
                "toolCallId": "call-create-1",
                "kind": "create",
                "title": "Create note",
                "rawInput": { "filePath": "created-by-perm.md" }
            }
        });
        assert!(can_auto_approve_acp_permission_in_vault_only(
            &vault_root,
            &perm_params,
            Some((&store, "t-create")),
        ));
        let mut pending = PendingToolFileTouches::default();
        record_acp_approved_write_targets(&mut pending, &perm_params);
        let created_path = vault_root.join("created-by-perm.md");
        std::fs::write(&created_path, "# Created\n").unwrap();
        let attributed = pending.drain_attributed_writes();
        assert_eq!(attributed, vec!["created-by-perm.md".to_string()]);
        snapshots::record_turn_attributed_paths(&store, &vault_root, "t-create", &attributed);
        let diffs = snapshots::compute_turn_diffs_internal(&store, "t-create", Some(&vault_root)).unwrap();
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].rel_path, "created-by-perm.md");
        let suppression = crate::watcher::SuppressionRegistry::default();
        snapshots::revert_ai_turn_internal(&store, &suppression, "t-create", Some(&vault_root)).unwrap();
        assert!(!created_path.exists());

        // 2. ACP `tool_call` with kind="create" and rawInput (no locations) emits FileTouched on completion.
        let mut pending_updates = PendingToolFileTouches::default();
        let start_events = parse_acp_update_with_state(
            &serde_json::json!({
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-create-2",
                    "kind": "create_file",
                    "title": "Create file",
                    "rawInput": { "AbsolutePath": vault_root.join("created-by-update.md").to_string_lossy() }
                }
            }),
            "t-create",
            &mut pending_updates,
        );
        assert!(!start_events.iter().any(|e| matches!(e, UnifiedAgentEvent::FileTouched { .. })));
        let end_events = parse_acp_update_with_state(
            &serde_json::json!({
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-create-2",
                    "status": "completed"
                }
            }),
            "t-create",
            &mut pending_updates,
        );
        assert!(end_events.iter().any(|e| matches!(
            e,
            UnifiedAgentEvent::FileTouched { path, kind, .. }
                if path.ends_with("created-by-update.md") && kind == "write"
        )));
    }
}
