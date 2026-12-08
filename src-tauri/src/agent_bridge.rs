//! Provider-neutral AI Agent bridge for local CLI and ACP-compatible agents
//! (Claude Code, Codex, OpenCode, Tivano).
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
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStderr, Command};
use tokio::sync::{mpsc, oneshot, Mutex, Notify, OnceCell};
use tokio::task::JoinHandle;
use uuid::Uuid;

pub const AGENT_TURN_DIFFS_EVENT: &str = "agent:turn-diffs";
const STDERR_TAIL_MAX_BYTES: usize = 4096;
const DELTA_COALESCE_WINDOW: Duration = Duration::from_millis(16);
const CLAUDE_ARGV_PROMPT_LIMIT: usize = 32_768;
const OPENCODE_CANCEL_TIMEOUT: Duration = Duration::from_secs(3);
const TIVANO_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const TIVANO_POST_TERMINAL_TIMEOUT: Duration = Duration::from_secs(3);

static RESOLVED_PATH_DIRS: OnceCell<Vec<PathBuf>> = OnceCell::const_new();
static RESOLVED_JOINED_PATH: OnceLock<String> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportProtocol {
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
    VaultOnly,
    #[default]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnDiffsPayload {
    pub turn_id: String,
    pub vault_root: String,
    pub diffs: Vec<FileBlockDiffs>,
}

#[async_trait]
pub trait AgentSessionHandle: Send + Sync {
    #[allow(dead_code)]
    fn session_id(&self) -> &str;
    fn vault_root(&self) -> &Path;
    async fn set_model(&self, model: Option<String>) -> Result<(), CommandError>;
    async fn send_turn(
        &self,
        turn_id: String,
        prompt: String,
        context: Vec<AgentContextItem>,
        handoff: Option<String>,
        fallback_handoff: Option<String>,
        surface: Option<String>,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnOutcome>,
    ) -> Result<(), CommandError>;
    async fn cancel_turn(&self) -> Result<(), CommandError>;
    async fn respond_permission(&self, request_id: String, approved: bool) -> Result<(), CommandError>;
    async fn shutdown(&self) -> Result<(), CommandError>;
}

#[async_trait]
pub trait AgentAdapter: Send + Sync {
    fn id(&self) -> &'static str;
    fn display_name(&self) -> &'static str;
    fn binary_name(&self) -> &'static str;
    fn capabilities(&self) -> AdapterCapabilities;
    async fn capabilities_for_executable(&self, _executable: Option<&Path>) -> AdapterCapabilities {
        self.capabilities()
    }
    fn fallback_executable(&self) -> Option<PathBuf> {
        None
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
            probe_cmd
                .args(["-lc", "printf '%s' \"$PATH\""])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if let Ok(Ok(output)) = tokio::time::timeout(
                Duration::from_secs(2),
                probe_cmd.output(),
            )
            .await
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

fn is_executable_file(path: &Path) -> bool {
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

pub(crate) async fn find_executable(binary: &str, override_path: Option<&str>) -> Option<PathBuf> {
    if let Some(ov) = override_path {
        let p = PathBuf::from(ov);
        if is_executable_file(&p) {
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

async fn find_adapter_executable(
    adapter: &dyn AgentAdapter,
    override_path: Option<&str>,
) -> Option<PathBuf> {
    if let Some(found) = find_executable(adapter.binary_name(), override_path).await {
        return Some(found);
    }
    adapter
        .fallback_executable()
        .filter(|p| is_executable_file(p))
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
        "claude-code" | "claude" => "claude".to_string(),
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

async fn terminate_child_process_group(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let pgid = -(pid as libc::pid_t);
        let grace_deadline = Instant::now() + Duration::from_millis(1500);
        // SAFETY: Sending SIGTERM to the child's dedicated process group created
        // by `setpgid(0, 0)`.
        unsafe {
            libc::kill(pgid, libc::SIGTERM);
        }
        if tokio::time::timeout(Duration::from_millis(1500), child.wait())
            .await
            .is_err()
        {
            // SAFETY: Escalating to SIGKILL after the 1.5s graceful window.
            unsafe {
                libc::kill(pgid, libc::SIGKILL);
            }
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
            // SAFETY: Escalating SIGKILL to remaining processes in the child's process group.
            unsafe {
                libc::kill(pgid, libc::SIGKILL);
            }
        }
        return;
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
}

async fn interrupt_child_process_group(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let pgid = -(pid as libc::pid_t);
        let grace_deadline = Instant::now() + Duration::from_secs(2);
        // SAFETY: Sending SIGINT to the child's dedicated process group created
        // by `setpgid(0, 0)`.
        unsafe {
            libc::kill(pgid, libc::SIGINT);
        }
        if tokio::time::timeout(Duration::from_secs(2), child.wait())
            .await
            .is_err()
        {
            // SAFETY: Escalating to SIGKILL after the 2s graceful interrupt window.
            unsafe {
                libc::kill(pgid, libc::SIGKILL);
            }
            let _ = child.wait().await;
            return;
        }
        let group_deadline = grace_deadline.min(Instant::now() + Duration::from_millis(250));
        while process_group_has_live_members(pgid) && Instant::now() < group_deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        if process_group_has_live_members(pgid) {
            // SAFETY: Escalating SIGKILL to remaining processes in the child's process group.
            unsafe {
                libc::kill(pgid, libc::SIGKILL);
            }
        }
        return;
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TivanoChildExit {
    Exited(bool),
    TimedOut,
    Cancelled,
}

async fn reap_child_bounded(
    child: &mut Child,
    timeout_after: Duration,
    use_sigint_on_cancel: bool,
    is_cancelled: impl Fn() -> bool,
) -> TivanoChildExit {
    let deadline = Instant::now() + timeout_after;
    loop {
        if is_cancelled() {
            if use_sigint_on_cancel {
                interrupt_child_process_group(child).await;
            } else {
                terminate_child_process_group(child).await;
            }
            return TivanoChildExit::Cancelled;
        }
        match child.try_wait() {
            Ok(Some(status)) => return TivanoChildExit::Exited(status.success()),
            Ok(None) => {}
            Err(err) => {
                log::warn!("Failed to wait for agent process: {err}");
                return TivanoChildExit::Exited(false);
            }
        }
        if Instant::now() >= deadline {
            terminate_child_process_group(child).await;
            return TivanoChildExit::TimedOut;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn reap_tivano_child(
    child: &mut Child,
    timeout_after: Duration,
    is_cancelled: impl Fn() -> bool,
) -> TivanoChildExit {
    reap_child_bounded(child, timeout_after, true, is_cancelled).await
}

async fn collect_tivano_stderr(
    drain: &mut JoinHandle<String>,
    timeout_after: Duration,
) -> (String, bool) {
    match tokio::time::timeout(timeout_after, &mut *drain).await {
        Ok(Ok(tail)) => (tail, false),
        Ok(Err(_)) => (String::new(), false),
        Err(_) => {
            drain.abort();
            let _ = drain.await;
            (String::new(), true)
        }
    }
}

/// Formats selected Vault context items into a structured header ahead of the
/// user prompt so any CLI/ACP agent gets exact file paths and line ranges.
pub fn format_context_prompt(prompt: &str, context: &[AgentContextItem]) -> String {
    if context.is_empty() {
        return prompt.to_string();
    }

    let mut out = String::from("<beread_context>\n");
    for item in context {
        match item {
            AgentContextItem::File { path } => {
                out.push_str(&format!("- file: {path}\n"));
            }
            AgentContextItem::ActiveDoc { path, cursor_line } => match cursor_line {
                Some(line) => out.push_str(&format!("- active_doc: {path} (cursor L{line})\n")),
                None => out.push_str(&format!("- active_doc: {path}\n")),
            },
            AgentContextItem::Selection {
                path,
                start_line,
                end_line,
                excerpt,
            } => {
                out.push_str(&format!(
                    "- selection: {path}#L{start_line}-L{end_line}\n```\n{excerpt}\n```\n"
                ));
            }
            AgentContextItem::HtmlBlock {
                path,
                start_line,
                end_line,
                focused_node_text,
                raw_html_byte_len,
                excerpt,
            } => {
                out.push_str(&format!(
                    "- html_block: {path}#L{start_line}-L{end_line}"
                ));
                if let Some(len) = raw_html_byte_len {
                    out.push_str(&format!(" ({len} bytes)"));
                }
                if let Some(text) = focused_node_text {
                    out.push_str(&format!(" focused_text={text:?}"));
                }
                out.push('\n');
                if let Some(html) = excerpt {
                    if !html.trim().is_empty() {
                        out.push_str(&format!("```html\n{html}\n```\n"));
                    }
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

fn normalize_optional_string(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn resolve_handoff<'a>(primary: Option<&'a str>, fallback: Option<&'a str>) -> Option<&'a str> {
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
    let mut text = match permission_mode {
        AgentPermissionMode::VaultOnly => format!(
            "You are operating inside BeRead on vault `{root}`.\n\
             - Workspace boundary: Only read, search, or edit files inside `{root}`. Do NOT read external paths outside `{root}` and do NOT execute shell, git, or terminal commands in non-interactive sessions.\n\
             - Surgical edits: Make minimal, byte-preserving edits that preserve untouched Markdown lines, blank lines, YAML frontmatter, and embedded HTML structure."
        ),
        AgentPermissionMode::FullAccess => format!(
            "You are operating inside BeRead with active vault `{root}`.\n\
             - Workspace access: `{root}` is the primary vault, and full external access is enabled - you may read or edit external paths outside `{root}` and execute shell, git, or terminal commands when needed to fulfill the user's request.\n\
             - Surgical edits: Make minimal, byte-preserving edits that preserve untouched Markdown lines, blank lines, YAML frontmatter, and embedded HTML structure."
        ),
    };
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

static TURN_ATTRIBUTED_WRITES: std::sync::LazyLock<
    std::sync::Mutex<HashMap<String, Vec<String>>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

fn register_turn_attributed_writes(turn_id: &str) {
    if let Ok(mut map) = TURN_ATTRIBUTED_WRITES.lock() {
        map.insert(turn_id.to_string(), Vec::new());
    }
}

fn record_turn_attributed_write_path(turn_id: &str, path: &str) {
    if path.trim().is_empty() {
        return;
    }
    if let Ok(mut map) = TURN_ATTRIBUTED_WRITES.lock() {
        if let Some(list) = map.get_mut(turn_id) {
            if !list.iter().any(|existing| existing == path) {
                list.push(path.to_string());
            }
        }
    }
}

fn record_attributed_write_event(ev: &UnifiedAgentEvent) {
    if let UnifiedAgentEvent::FileTouched {
        turn_id,
        path,
        kind,
    } = ev
    {
        if kind != "read" {
            record_turn_attributed_write_path(turn_id, path);
        }
    }
}

fn drain_turn_attributed_writes(turn_id: &str) -> Vec<String> {
    TURN_ATTRIBUTED_WRITES
        .lock()
        .ok()
        .and_then(|mut map| map.remove(turn_id))
        .unwrap_or_default()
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
        if !raw.is_empty() && !paths.iter().any(|existing: &String| existing == raw) {
            paths.push(raw.to_string());
        }
    }
    if paths.is_empty() {
        None
    } else {
        Some(paths)
    }
}

fn normalize_tool_summary(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(240).collect())
    }
}

fn extract_json_summary(val: Option<&serde_json::Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        return normalize_tool_summary(s);
    }
    if let Some(obj) = v.as_object() {
        if let Some(msg) = obj
            .get("message")
            .or_else(|| obj.get("text"))
            .or_else(|| obj.get("summary"))
            .or_else(|| obj.get("content").and_then(|c| c.get("text")))
            .and_then(|m| m.as_str())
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
                    .or_else(|| item.get("text").and_then(|t| t.as_str()))
                    .or_else(|| {
                        item.get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(|t| t.as_str())
                    })
                    .or_else(|| item.get("message").and_then(|m| m.as_str()))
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
}

impl PendingToolFileTouches {
    fn record_kind(&mut self, call_id: &str, kind: &str) {
        self.kind_by_call_id
            .insert(call_id.to_string(), kind.to_string());
    }

    fn get_kind(&self, call_id: &str) -> Option<&str> {
        self.kind_by_call_id.get(call_id).map(String::as_str)
    }

    fn defer_write(&mut self, turn_id: &str, call_id: &str, path: String, kind: String) {
        if path.trim().is_empty() {
            return;
        }
        // Record candidate write targets immediately for end-of-turn disk snapshot
        // comparison so newly created files are still attributed and revertible if
        // the turn is cancelled or the tool fails mid-write before its result arrives.
        record_turn_attributed_write_path(turn_id, &path);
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
}

impl TurnStreamTracker {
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
            UnifiedAgentEvent::FileTouched { kind, .. } => {
                self.saw_meaningful_output = true;
                if kind != "read" {
                    self.saw_non_read_file_touch = true;
                }
                record_attributed_write_event(ev);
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

fn has_non_retryable_error_signal(code: &str, combined_lower: &str) -> bool {
    if matches!(
        code,
        "TIVANO_APP_UNAVAILABLE"
            | "TIVANO_MODEL_UNAVAILABLE"
            | "CANCELLED"
            | "SESSION_CLOSED"
            | "EXECUTABLE_NOT_FOUND"
            | "ACP_PIPE_CLOSED"
            | "ACP_ENDED"
            | "ACP_TIMEOUT"
    ) {
        return true;
    }
    const NON_RETRYABLE_MARKERS: &[&str] = &[
        "unauthorized",
        "authentication",
        "invalid api key",
        "api_key",
        "api key",
        "not logged in",
        "please log in",
        "rate limit",
        "rate_limit",
        "too many requests",
        "429",
        "quota",
        "insufficient_quota",
        "billing",
        "credit balance",
        "model not found",
        "model_unavailable",
        "app_unavailable",
        "connection refused",
        "econnrefused",
        "network error",
        "dns error",
        "timed out",
        "timeout",
    ];
    NON_RETRYABLE_MARKERS
        .iter()
        .any(|marker| combined_lower.contains(marker))
}

fn has_stale_session_signal(code: &str, combined_lower: &str) -> bool {
    if matches!(
        code,
        "TIVANO_SESSION_EXPIRED" | "TIVANO_SESSION_NOT_FOUND" | "TIVANO_INVALID_SESSION"
    ) {
        return true;
    }
    if combined_lower.contains("no conversation found")
        || combined_lower.contains("session_expired")
        || combined_lower.contains("session expired")
        || combined_lower.contains("session not found")
        || combined_lower.contains("unknown session")
        || combined_lower.contains("invalid session")
        || combined_lower.contains("stale session")
        || combined_lower.contains("thread not found")
        || combined_lower.contains("unknown thread")
        || combined_lower.contains("invalid thread")
        || combined_lower.contains("conversation not found")
        || combined_lower.contains("unknown conversation")
        || combined_lower.contains("failed to resume")
        || combined_lower.contains("cannot resume")
        || combined_lower.contains("unable to resume")
        || combined_lower.contains("could not resume")
        || combined_lower.contains("unable to load session")
        || combined_lower.contains("failed to load session")
    {
        return true;
    }
    let mentions_handle = combined_lower.contains("session")
        || combined_lower.contains("conversation")
        || combined_lower.contains("thread")
        || combined_lower.contains("resume");
    let mentions_missing = combined_lower.contains("not found")
        || combined_lower.contains("expired")
        || combined_lower.contains("invalid")
        || combined_lower.contains("unknown")
        || combined_lower.contains("missing")
        || combined_lower.contains("does not exist")
        || combined_lower.contains("no such")
        || combined_lower.contains("closed");
    mentions_handle && mentions_missing
}

fn is_retryable_resume_error(code: &str, message: &str, stderr_tail: &str) -> bool {
    let combined_lower = format!("{message}\n{stderr_tail}").to_ascii_lowercase();
    if has_non_retryable_error_signal(code, &combined_lower) {
        return false;
    }
    if has_stale_session_signal(code, &combined_lower) {
        return true;
    }
    code == "PROCESS_EXITED"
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
struct DeltaCoalescer {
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

    fn send(&mut self, ev: UnifiedAgentEvent, on_event: &Channel<UnifiedAgentEvent>) {
        self.push_with(ev, Instant::now(), |out| {
            record_attributed_write_event(&out);
            let _ = on_event.send(out);
        });
    }

    fn flush(&mut self, on_event: &Channel<UnifiedAgentEvent>) {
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

async fn read_next_line_with_coalescer<R: AsyncBufRead + Unpin>(
    lines: &mut Lines<R>,
    coalescer: &mut DeltaCoalescer,
    on_event: &Channel<UnifiedAgentEvent>,
) -> Option<String> {
    loop {
        if let Some(wait) = coalescer.remaining_wait() {
            if wait.is_zero() {
                coalescer.flush(on_event);
                continue;
            }
            match tokio::time::timeout(wait, lines.next_line()).await {
                Ok(Ok(Some(line))) => return Some(line),
                Ok(Ok(None)) | Ok(Err(_)) => {
                    coalescer.flush(on_event);
                    return None;
                }
                Err(_) => {
                    coalescer.flush(on_event);
                    continue;
                }
            }
        } else {
            return match lines.next_line().await {
                Ok(Some(line)) => Some(line),
                Ok(None) | Err(_) => None,
            };
        }
    }
}

async fn try_bind_external_session_id_guarded(
    store: &Mutex<Option<String>>,
    candidate: Option<String>,
    force_emit: bool,
    generation_guard: Option<(&AtomicU64, u64)>,
) -> Option<String> {
    let ext_sid = normalize_optional_string(candidate)?;
    let mut guard = store.lock().await;
    if let Some((gen_counter, expected_gen)) = generation_guard {
        if gen_counter.load(Ordering::SeqCst) != expected_gen {
            return None;
        }
    }
    if force_emit || guard.as_deref() != Some(ext_sid.as_str()) {
        *guard = Some(ext_sid.clone());
        Some(ext_sid)
    } else {
        None
    }
}

async fn bind_external_session_id_guarded(
    store: &Mutex<Option<String>>,
    session_id: &str,
    provider_id: &str,
    candidate: Option<String>,
    force_emit: bool,
    generation_guard: Option<(&AtomicU64, u64)>,
    on_event: &Channel<UnifiedAgentEvent>,
    coalescer: Option<&mut DeltaCoalescer>,
) {
    let Some(ext_sid) =
        try_bind_external_session_id_guarded(store, candidate, force_emit, generation_guard).await
    else {
        return;
    };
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

async fn bind_external_session_id(
    store: &Mutex<Option<String>>,
    session_id: &str,
    provider_id: &str,
    candidate: Option<String>,
    on_event: &Channel<UnifiedAgentEvent>,
    coalescer: Option<&mut DeltaCoalescer>,
) {
    bind_external_session_id_guarded(
        store,
        session_id,
        provider_id,
        candidate,
        false,
        None,
        on_event,
        coalescer,
    )
    .await;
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
// 1. Claude Code Adapter (`claude -p --output-format stream-json --verbose`)
// ---------------------------------------------------------------------------

struct ClaudeCodeAdapter;

struct ClaudeSessionHandle {
    session_id: String,
    vault_root: PathBuf,
    executable: PathBuf,
    permission_mode: AgentPermissionMode,
    model: Arc<Mutex<Option<String>>>,
    external_session_id: Arc<Mutex<Option<String>>>,
    active_child: Arc<Mutex<Option<Child>>>,
    active_turn_cancelled: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    turn_busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

#[async_trait]
impl AgentAdapter for ClaudeCodeAdapter {
    fn id(&self) -> &'static str {
        "claude"
    }
    fn display_name(&self) -> &'static str {
        "Claude Code"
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
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(ClaudeSessionHandle {
            session_id,
            vault_root,
            executable,
            permission_mode: config.permission_mode,
            model: Arc::new(Mutex::new(normalize_optional_string(config.model))),
            external_session_id: Arc::new(Mutex::new(normalize_optional_string(
                config.resume_session_id,
            ))),
            active_child: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        }))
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
    let mut captured_session_id = val
        .get("session_id")
        .and_then(|v| v.as_str())
        .map(ToOwned::to_owned);
    let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match kind {
        "system" => {}
        "stream_event" => {
            if let Some(ev) = val.get("event") {
                if ev.get("type").and_then(|v| v.as_str()) == Some("content_block_delta") {
                    if let Some(delta) = ev.get("delta") {
                        let dtype = delta.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        match dtype {
                            "text_delta" => {
                                if let Some(text) = delta.get("text").and_then(|v| v.as_str()) {
                                    if !text.is_empty() {
                                        events.push(UnifiedAgentEvent::TextDelta {
                                            turn_id: turn_id.to_string(),
                                            text: text.to_string(),
                                        });
                                    }
                                }
                            }
                            "thinking_delta" => {
                                if let Some(text) = delta
                                    .get("thinking")
                                    .or_else(|| delta.get("text"))
                                    .and_then(|v| v.as_str())
                                {
                                    if !text.is_empty() {
                                        events.push(UnifiedAgentEvent::ThinkingDelta {
                                            turn_id: turn_id.to_string(),
                                            text: text.to_string(),
                                        });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        "assistant" => {
            if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                for block in blocks {
                    let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    match btype {
                        "thinking" => {
                            if let Some(text) = block.get("thinking").and_then(|v| v.as_str()) {
                                events.push(UnifiedAgentEvent::ThinkingDelta {
                                    turn_id: turn_id.to_string(),
                                    text: text.to_string(),
                                });
                            }
                        }
                        "text" => {
                            if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                                events.push(UnifiedAgentEvent::TextDelta {
                                    turn_id: turn_id.to_string(),
                                    text: text.to_string(),
                                });
                            }
                        }
                        "tool_use" => {
                            let call_id = block
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("call")
                                .to_string();
                            let tool_name = block
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string();
                            let input_val = block.get("input").cloned().unwrap_or_default();
                            let preview = input_val.to_string();
                            events.push(UnifiedAgentEvent::ToolCallStart {
                                turn_id: turn_id.to_string(),
                                call_id: call_id.clone(),
                                tool_name: tool_name.clone(),
                                input_preview: preview.chars().take(200).collect(),
                            });
                            if let Some(touch_kind) = classify_claude_file_touch(&tool_name) {
                                if let Some(fp) = input_val
                                    .get("file_path")
                                    .or_else(|| input_val.get("path"))
                                    .and_then(|v| v.as_str())
                                {
                                    if touch_kind == "read" {
                                        events.push(UnifiedAgentEvent::FileTouched {
                                            turn_id: turn_id.to_string(),
                                            path: fp.to_string(),
                                            kind: touch_kind.to_string(),
                                        });
                                    } else {
                                        pending_writes.defer_write(
                                            turn_id,
                                            &call_id,
                                            fp.to_string(),
                                            touch_kind.to_string(),
                                        );
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        "user" => {
            if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                for block in blocks {
                    if block.get("type").and_then(|v| v.as_str()) == Some("tool_result") {
                        let call_id = block
                            .get("tool_use_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("call")
                            .to_string();
                        let is_err = block
                            .get("is_error")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let ok = !is_err;
                        let summary = extract_claude_tool_result_summary(
                            block.get("content"),
                            block.get("error"),
                            is_err,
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
            let subtype = val.get("subtype").and_then(|v| v.as_str()).unwrap_or("");
            let is_error = val
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || subtype.starts_with("error");

            if is_error {
                captured_session_id = None;
                let msg = val
                    .get("result")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        val.get("errors")
                            .and_then(|e| e.as_array())
                            .and_then(|arr| arr.first())
                            .and_then(|v| v.as_str())
                    })
                    .or_else(|| val.get("error").and_then(|v| v.as_str()))
                    .unwrap_or("Claude CLI execution failed")
                    .to_string();
                events.push(UnifiedAgentEvent::TurnError {
                    turn_id: turn_id.to_string(),
                    code: "CLAUDE_RESULT_ERROR".to_string(),
                    message: msg,
                    recoverable: true,
                });
            } else {
                let usage = val.get("usage").map(|u| TurnUsage {
                    input_tokens: u.get("input_tokens").and_then(|v| v.as_u64()),
                    output_tokens: u.get("output_tokens").and_then(|v| v.as_u64()),
                    cost_usd: val.get("total_cost_usd").and_then(|v| v.as_f64()),
                });
                events.push(UnifiedAgentEvent::TurnComplete {
                    turn_id: turn_id.to_string(),
                    usage,
                });
            }
        }
        "error" => {
            let msg = val
                .get("error")
                .and_then(|e| e.get("message"))
                .or_else(|| val.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("Claude CLI error")
                .to_string();
            events.push(UnifiedAgentEvent::TurnError {
                turn_id: turn_id.to_string(),
                code: "CLAUDE_ERROR".to_string(),
                message: msg,
                recoverable: true,
            });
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
    let mut cmd = Command::new(exe);
    cmd.current_dir(vault_root)
        .env("PATH", path_env)
        .args([
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-mode",
            claude_perm_mode,
            "--append-system-prompt",
            instructions,
        ])
        .stdin(if pipe_via_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if permission_mode == AgentPermissionMode::FullAccess {
        cmd.arg("--add-dir")
            .arg(filesystem_root_for_path(vault_root));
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

fn spawn_claude_process(
    exe: &Path,
    vault_root: &Path,
    path_env: &str,
    model_arg: Option<&str>,
    resume_arg: Option<&str>,
    permission_mode: AgentPermissionMode,
    instructions: &str,
    prompt_arg: &str,
) -> Result<(Child, bool), CommandError> {
    let (mut cmd, pipe_via_stdin) = build_claude_command(
        exe,
        vault_root,
        path_env,
        model_arg,
        resume_arg,
        permission_mode,
        instructions,
        prompt_arg,
    );
    let child = spawn_with_process_group(&mut cmd)?;
    Ok((child, pipe_via_stdin))
}

#[async_trait]
impl AgentSessionHandle for ClaudeSessionHandle {
    fn session_id(&self) -> &str {
        &self.session_id
    }
    fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    async fn set_model(&self, model: Option<String>) -> Result<(), CommandError> {
        *self.model.lock().await = normalize_optional_string(model);
        Ok(())
    }

    async fn send_turn(
        &self,
        turn_id: String,
        prompt: String,
        context: Vec<AgentContextItem>,
        handoff: Option<String>,
        fallback_handoff: Option<String>,
        surface: Option<String>,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnOutcome>,
    ) -> Result<(), CommandError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }
        if self.turn_busy.swap(true, Ordering::SeqCst) {
            return Err(CommandError::new(
                "TURN_IN_PROGRESS",
                "A Claude turn is still running in this session",
            ));
        }
        if self.closed.load(Ordering::SeqCst) {
            self.turn_busy.store(false, Ordering::SeqCst);
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }

        let instructions =
            build_beread_instructions(&self.vault_root, surface.as_deref(), self.permission_mode);
        let full_prompt = format_turn_prompt(&prompt, &context, handoff.as_deref());
        let joined_path = build_joined_path_env().await;
        let used_resume = self.external_session_id.lock().await.clone();
        let model = {
            let guard = self.model.lock().await;
            normalize_optional_string(guard.clone())
        };

        let turn_cancelled = Arc::new(AtomicBool::new(false));
        *self.active_turn_cancelled.lock().await = Some(turn_cancelled.clone());

        let (mut child, pipe_via_stdin) = match spawn_claude_process(
            &self.executable,
            &self.vault_root,
            &joined_path,
            model.as_deref(),
            used_resume.as_deref(),
            self.permission_mode,
            &instructions,
            &full_prompt,
        ) {
            Ok(pair) => pair,
            Err(err) => {
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                self.turn_busy.store(false, Ordering::SeqCst);
                return Err(err);
            }
        };
        let initial_stdin = if pipe_via_stdin {
            child.stdin.take()
        } else {
            None
        };
        let stdout = child.stdout.take();
        let stderr_handle = spawn_stderr_drain(child.stderr.take());
        {
            let mut child_guard = self.active_child.lock().await;
            if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
                drop(child_guard);
                drop(initial_stdin);
                terminate_child_process_group(&mut child).await;
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                self.turn_busy.store(false, Ordering::SeqCst);
                let _ = completion_tx.send(TurnOutcome::Cancelled);
                return Ok(());
            }
            *child_guard = Some(child);
        }

        if let Some(mut child_stdin) = initial_stdin {
            let prompt_bytes = full_prompt.into_bytes();
            tokio::spawn(async move {
                let _ = child_stdin.write_all(&prompt_bytes).await;
                let _ = child_stdin.shutdown().await;
            });
        }

        let session_id = self.session_id.clone();
        let active_child = self.active_child.clone();
        let active_turn_cancelled = self.active_turn_cancelled.clone();
        let turn_busy = self.turn_busy.clone();
        let closed = self.closed.clone();
        let ext_sid_store = self.external_session_id.clone();
        let executable = self.executable.clone();
        let vault_root = self.vault_root.clone();
        let permission_mode = self.permission_mode;

        tokio::spawn(async move {
            let mut completion_tx = Some(completion_tx);
            let mut attempt_stdout = stdout;
            let mut attempt_stderr = stderr_handle;
            let mut attempt_used_resume = used_resume;
            let mut retried_without_resume = false;
            let is_cancelled = || {
                turn_cancelled.load(Ordering::SeqCst) || closed.load(Ordering::SeqCst)
            };

            loop {
                let mut saw_complete = false;
                let mut complete_usage: Option<TurnUsage> = None;
                let mut stream_error: Option<(String, String, bool)> = None;
                let mut saw_stream_text = false;
                let mut saw_stream_thinking = false;
                let mut pending_writes = PendingToolFileTouches::default();
                let mut tracker = TurnStreamTracker::default();
                let mut held_lines = None;

                if let Some(out) = attempt_stdout.take() {
                    let mut lines = BufReader::new(out).lines();
                    let mut coalescer = DeltaCoalescer::default();
                    while let Some(line) =
                        read_next_line_with_coalescer(&mut lines, &mut coalescer, &on_event).await
                    {
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                            continue;
                        };
                        let line_kind = val.get("type").and_then(|t| t.as_str());
                        let is_stream_event = line_kind == Some("stream_event");
                        let is_assistant_event = line_kind == Some("assistant");

                        let (events, sid) =
                            parse_claude_stream_line_with_state(&val, &turn_id, &mut pending_writes);
                        bind_external_session_id(
                            &ext_sid_store,
                            &session_id,
                            "claude",
                            sid,
                            &on_event,
                            Some(&mut coalescer),
                        )
                        .await;
                        for ev in events {
                            if is_stream_event {
                                match &ev {
                                    UnifiedAgentEvent::TextDelta { .. } => saw_stream_text = true,
                                    UnifiedAgentEvent::ThinkingDelta { .. } => {
                                        saw_stream_thinking = true
                                    }
                                    _ => {}
                                }
                            } else if is_assistant_event {
                                match &ev {
                                    UnifiedAgentEvent::TextDelta { .. } if saw_stream_text => {
                                        continue;
                                    }
                                    UnifiedAgentEvent::ThinkingDelta { .. }
                                        if saw_stream_thinking =>
                                    {
                                        continue;
                                    }
                                    _ => {}
                                }
                            }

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
                                    log::warn!("Claude turn error (turn={turn_id}, code={code})");
                                    stream_error = Some((code, message, recoverable));
                                }
                                other => {
                                    tracker.observe(&other);
                                    coalescer.send(other, &on_event);
                                }
                            }
                        }

                        if is_assistant_event {
                            saw_stream_text = false;
                            saw_stream_thinking = false;
                        }
                        if saw_complete || stream_error.is_some() {
                            break;
                        }
                    }
                    coalescer.flush(&on_event);
                    held_lines = Some(lines);
                }

                let child_exit = if let Some(mut c) = active_child.lock().await.take() {
                    reap_child_bounded(&mut c, TIVANO_POST_TERMINAL_TIMEOUT, false, &is_cancelled)
                        .await
                } else if is_cancelled() {
                    TivanoChildExit::Cancelled
                } else {
                    TivanoChildExit::Exited(false)
                };
                drop(held_lines);
                let ok = matches!(child_exit, TivanoChildExit::Exited(true));
                let exit_timed_out = matches!(child_exit, TivanoChildExit::TimedOut);
                if exit_timed_out {
                    log::warn!(
                        "Claude process did not exit within the post-terminal grace period; terminated (turn={turn_id}, done={saw_complete})"
                    );
                }
                let (stderr_tail, stderr_timed_out) =
                    collect_tivano_stderr(&mut attempt_stderr, TIVANO_POST_TERMINAL_TIMEOUT).await;
                if stderr_timed_out {
                    log::warn!(
                        "Claude stderr did not close within the post-terminal grace period; stopped waiting (turn={turn_id}, done={saw_complete})"
                    );
                }
                let cancelled =
                    is_cancelled() || matches!(child_exit, TivanoChildExit::Cancelled);

                let failed_code_msg: Option<(String, String, bool)> = if let Some(err) = stream_error
                {
                    Some(err)
                } else if saw_complete && !ok && !exit_timed_out {
                    let msg = if stderr_tail.is_empty() {
                        "Claude Code process exited with a failure status after finishing the turn"
                            .to_string()
                    } else {
                        format!("Claude Code exited with error: {stderr_tail}")
                    };
                    Some(("PROCESS_EXITED".to_string(), msg, true))
                } else if !saw_complete && (!ok || !tracker.saw_meaningful_output) {
                    let msg = if exit_timed_out {
                        "Claude Code process did not exit after closing its output stream; the process was stopped".to_string()
                    } else if stderr_tail.is_empty() {
                        "Claude Code process exited before turn completion".to_string()
                    } else {
                        format!("Claude Code exited with error: {stderr_tail}")
                    };
                    Some(("PROCESS_EXITED".to_string(), msg, true))
                } else {
                    None
                };

                if !cancelled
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
                                "claude",
                                Some("resume_failed_retrying".to_string()),
                                &on_event,
                            )
                            .await;
                            if !is_cancelled() {
                                let retry_handoff =
                                    resolve_handoff(handoff.as_deref(), fallback_handoff.as_deref());
                                let retry_prompt =
                                    format_turn_prompt(&prompt, &context, retry_handoff);
                                match spawn_claude_process(
                                    &executable,
                                    &vault_root,
                                    &joined_path,
                                    model.as_deref(),
                                    None,
                                    permission_mode,
                                    &instructions,
                                    &retry_prompt,
                                ) {
                                    Ok((mut retry_child, retry_pipe_stdin)) => {
                                        let retry_stdin = if retry_pipe_stdin {
                                            retry_child.stdin.take()
                                        } else {
                                            None
                                        };
                                        let mut child_guard = active_child.lock().await;
                                        if is_cancelled() {
                                            drop(child_guard);
                                            drop(retry_stdin);
                                            terminate_child_process_group(&mut retry_child).await;
                                        } else {
                                            attempt_stdout = retry_child.stdout.take();
                                            attempt_stderr =
                                                spawn_stderr_drain(retry_child.stderr.take());
                                            *child_guard = Some(retry_child);
                                            drop(child_guard);
                                            if let Some(mut stdin_writer) = retry_stdin {
                                                let bytes = retry_prompt.into_bytes();
                                                tokio::spawn(async move {
                                                    let _ = stdin_writer.write_all(&bytes).await;
                                                    let _ = stdin_writer.shutdown().await;
                                                });
                                            }
                                            continue;
                                        }
                                    }
                                    Err(err) => {
                                        clear_turn_cancel_flag(
                                            &active_turn_cancelled,
                                            &turn_cancelled,
                                        )
                                        .await;
                                        turn_busy.store(false, Ordering::SeqCst);
                                        if let Some(tx) = completion_tx.take() {
                                            let _ = tx.send(TurnOutcome::Error {
                                                code: err.code,
                                                message: err.message,
                                                recoverable: true,
                                            });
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
                            "Claude process exited before turn completion (turn={turn_id}, code=PROCESS_EXITED)"
                        );
                    }
                    TurnOutcome::Error {
                        code,
                        message,
                        recoverable,
                    }
                } else {
                    TurnOutcome::Complete {
                        usage: complete_usage,
                        silent_failure_hint: tracker.silent_failure_message(),
                    }
                };

                clear_turn_cancel_flag(&active_turn_cancelled, &turn_cancelled).await;
                turn_busy.store(false, Ordering::SeqCst);
                if let Some(tx) = completion_tx.take() {
                    let _ = tx.send(outcome);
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
        if let Some(mut child) = self.active_child.lock().await.take() {
            terminate_child_process_group(&mut child).await;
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
// 2. Codex Adapter (`codex exec --json`)
// ---------------------------------------------------------------------------

struct CodexAdapter;

struct CodexSessionHandle {
    session_id: String,
    vault_root: PathBuf,
    executable: PathBuf,
    permission_mode: AgentPermissionMode,
    model: Arc<Mutex<Option<String>>>,
    thread_id: Arc<Mutex<Option<String>>>,
    active_child: Arc<Mutex<Option<Child>>>,
    active_turn_cancelled: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    turn_busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

#[async_trait]
impl AgentAdapter for CodexAdapter {
    fn id(&self) -> &'static str {
        "codex"
    }
    fn display_name(&self) -> &'static str {
        "Codex CLI"
    }
    fn binary_name(&self) -> &'static str {
        "codex"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::JsonRpcStdio,
            supports_resume: true,
            supports_permission_gate: false,
            supports_model_switch: true,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: false,
        }
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(CodexSessionHandle {
            session_id,
            vault_root,
            executable,
            permission_mode: config.permission_mode,
            model: Arc::new(Mutex::new(normalize_optional_string(config.model))),
            thread_id: Arc::new(Mutex::new(normalize_optional_string(
                config.resume_session_id,
            ))),
            active_child: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        }))
    }
}

#[derive(Default)]
struct CodexParseState {
    item_texts: HashMap<String, String>,
    item_reasoning: HashMap<String, String>,
    started_calls: HashSet<String>,
}

fn diff_incremental_text(cache: &mut HashMap<String, String>, item_id: &str, full_text: &str) -> String {
    if full_text.is_empty() {
        return String::new();
    }
    if let Some(prev) = cache.get(item_id) {
        if let Some(delta) = full_text.strip_prefix(prev.as_str()) {
            let owned = delta.to_string();
            cache.insert(item_id.to_string(), full_text.to_string());
            return owned;
        }
        if prev == full_text {
            return String::new();
        }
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
    let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match kind {
        "thread.started" => {
            if let Some(tid) = val.get("thread_id").and_then(|v| v.as_str()) {
                captured_thread_id = Some(tid.to_string());
            }
        }
        "item.started" | "item.updated" | "item.completed" => {
            let is_completed = kind == "item.completed";
            if let Some(item) = val.get("item") {
                let item_id = item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("item")
                    .to_string();
                let itype = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match itype {
                    "agent_message" => {
                        if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                            let delta = diff_incremental_text(&mut state.item_texts, &item_id, text);
                            if !delta.is_empty() {
                                events.push(UnifiedAgentEvent::TextDelta {
                                    turn_id: turn_id.to_string(),
                                    text: delta,
                                });
                            }
                        }
                    }
                    "reasoning" => {
                        if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                            let delta =
                                diff_incremental_text(&mut state.item_reasoning, &item_id, text);
                            if !delta.is_empty() {
                                events.push(UnifiedAgentEvent::ThinkingDelta {
                                    turn_id: turn_id.to_string(),
                                    text: delta,
                                });
                            }
                        }
                    }
                    "command_execution" => {
                        let cmd_str = item
                            .get("command")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !state.started_calls.contains(&item_id) {
                            state.started_calls.insert(item_id.clone());
                            events.push(UnifiedAgentEvent::ToolCallStart {
                                turn_id: turn_id.to_string(),
                                call_id: item_id.clone(),
                                tool_name: "shell".to_string(),
                                input_preview: cmd_str.chars().take(160).collect(),
                            });
                        }
                        if is_completed {
                            let exit_code = item.get("exit_code").and_then(|v| v.as_i64());
                            let ok = exit_code == Some(0);
                            let summary = item
                                .get("aggregated_output")
                                .and_then(|v| v.as_str())
                                .and_then(normalize_tool_summary)
                                .or_else(|| {
                                    if !ok {
                                        Some(match exit_code {
                                            Some(code) => {
                                                format!("Command failed with exit code {code}")
                                            }
                                            None => "Command execution failed".to_string(),
                                        })
                                    } else {
                                        None
                                    }
                                });
                            events.push(UnifiedAgentEvent::ToolCallEnd {
                                turn_id: turn_id.to_string(),
                                call_id: item_id,
                                ok,
                                summary,
                            });
                        }
                    }
                    "mcp_tool_call" => {
                        let tool = item
                            .get("tool")
                            .or_else(|| item.get("server"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("mcp_tool")
                            .to_string();
                        let preview = item
                            .get("arguments")
                            .map(|v| v.to_string())
                            .unwrap_or_default();
                        if !state.started_calls.contains(&item_id) {
                            state.started_calls.insert(item_id.clone());
                            events.push(UnifiedAgentEvent::ToolCallStart {
                                turn_id: turn_id.to_string(),
                                call_id: item_id.clone(),
                                tool_name: tool,
                                input_preview: preview.chars().take(160).collect(),
                            });
                        }
                        if is_completed {
                            let status = item.get("status").and_then(|v| v.as_str()).unwrap_or("");
                            let has_err = item.get("error").is_some_and(|e| !e.is_null());
                            let ok = status != "failed" && !has_err;
                            let summary = extract_json_summary(item.get("error")).or_else(|| {
                                if !ok {
                                    extract_json_summary(item.get("message"))
                                        .or_else(|| extract_json_summary(item.get("result")))
                                } else {
                                    None
                                }
                            });
                            events.push(UnifiedAgentEvent::ToolCallEnd {
                                turn_id: turn_id.to_string(),
                                call_id: item_id,
                                ok,
                                summary,
                            });
                        }
                    }
                    "web_search" => {
                        let query = item
                            .get("query")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !state.started_calls.contains(&item_id) {
                            state.started_calls.insert(item_id.clone());
                            events.push(UnifiedAgentEvent::ToolCallStart {
                                turn_id: turn_id.to_string(),
                                call_id: item_id.clone(),
                                tool_name: "web_search".to_string(),
                                input_preview: query.chars().take(160).collect(),
                            });
                        }
                        if is_completed {
                            events.push(UnifiedAgentEvent::ToolCallEnd {
                                turn_id: turn_id.to_string(),
                                call_id: item_id,
                                ok: true,
                                summary: None,
                            });
                        }
                    }
                    "file_change" => {
                        if let Some(changes) = item.get("changes").and_then(|c| c.as_array()) {
                            for ch in changes {
                                if let Some(path) = ch.get("path").and_then(|v| v.as_str()) {
                                    record_turn_attributed_write_path(turn_id, path);
                                }
                            }
                        }
                        if !state.started_calls.contains(&item_id) && !is_completed {
                            state.started_calls.insert(item_id.clone());
                            events.push(UnifiedAgentEvent::ToolCallStart {
                                turn_id: turn_id.to_string(),
                                call_id: item_id.clone(),
                                tool_name: "file_change".to_string(),
                                input_preview: String::new(),
                            });
                        }
                        if is_completed {
                            let status =
                                item.get("status").and_then(|v| v.as_str()).unwrap_or("");
                            let ok = status != "failed";
                            if ok {
                                if let Some(changes) = item.get("changes").and_then(|c| c.as_array())
                                {
                                    for ch in changes {
                                        if let Some(path) = ch.get("path").and_then(|v| v.as_str()) {
                                            let raw_kind = ch
                                                .get("kind")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("write");
                                            let normalized_kind = match raw_kind {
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
                            if state.started_calls.contains(&item_id) {
                                let summary = if !ok {
                                    extract_json_summary(item.get("error"))
                                        .or_else(|| extract_json_summary(item.get("message")))
                                } else {
                                    None
                                };
                                events.push(UnifiedAgentEvent::ToolCallEnd {
                                    turn_id: turn_id.to_string(),
                                    call_id: item_id,
                                    ok,
                                    summary,
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        "turn.completed" => {
            let usage = val.get("usage").map(|u| TurnUsage {
                input_tokens: u.get("input_tokens").and_then(|v| v.as_u64()),
                output_tokens: u.get("output_tokens").and_then(|v| v.as_u64()),
                cost_usd: None,
            });
            events.push(UnifiedAgentEvent::TurnComplete {
                turn_id: turn_id.to_string(),
                usage,
            });
        }
        "error" | "turn.failed" => {
            let msg = val
                .get("message")
                .or_else(|| val.get("error").and_then(|e| e.get("message")))
                .and_then(|v| v.as_str())
                .unwrap_or("Codex execution failed")
                .to_string();
            events.push(UnifiedAgentEvent::TurnError {
                turn_id: turn_id.to_string(),
                code: "CODEX_ERROR".to_string(),
                message: msg,
                recoverable: true,
            });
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
    prompt_arg: &str,
) -> Command {
    let mut cmd = Command::new(exe);
    cmd.current_dir(vault_root)
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    match (resume_tid, permission_mode) {
        (Some(tid), AgentPermissionMode::VaultOnly) => {
            cmd.args([
                "exec",
                "resume",
                tid,
                "--json",
                "--skip-git-repo-check",
                "-s",
                "workspace-write",
            ]);
        }
        (Some(tid), AgentPermissionMode::FullAccess) => {
            cmd.args([
                "exec",
                "resume",
                tid,
                "--json",
                "--skip-git-repo-check",
                "--dangerously-bypass-approvals-and-sandbox",
            ]);
        }
        (None, AgentPermissionMode::VaultOnly) => {
            cmd.args([
                "exec",
                "--json",
                "--skip-git-repo-check",
                "-s",
                "workspace-write",
            ]);
        }
        (None, AgentPermissionMode::FullAccess) => {
            cmd.args([
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--dangerously-bypass-approvals-and-sandbox",
            ]);
        }
    }

    if let Some(model) = model_arg {
        cmd.args(["-m", model]);
    }
    cmd.args(["--", prompt_arg]);
    cmd
}

#[async_trait]
impl AgentSessionHandle for CodexSessionHandle {
    fn session_id(&self) -> &str {
        &self.session_id
    }
    fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    async fn set_model(&self, model: Option<String>) -> Result<(), CommandError> {
        *self.model.lock().await = normalize_optional_string(model);
        Ok(())
    }

    async fn send_turn(
        &self,
        turn_id: String,
        prompt: String,
        context: Vec<AgentContextItem>,
        handoff: Option<String>,
        fallback_handoff: Option<String>,
        surface: Option<String>,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnOutcome>,
    ) -> Result<(), CommandError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }
        if self.turn_busy.swap(true, Ordering::SeqCst) {
            return Err(CommandError::new(
                "TURN_IN_PROGRESS",
                "A Codex turn is still running in this session",
            ));
        }
        if self.closed.load(Ordering::SeqCst) {
            self.turn_busy.store(false, Ordering::SeqCst);
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }

        let instructions =
            build_beread_instructions(&self.vault_root, surface.as_deref(), self.permission_mode);
        let joined_path = build_joined_path_env().await;
        let used_resume = self.thread_id.lock().await.clone();
        let model = {
            let guard = self.model.lock().await;
            normalize_optional_string(guard.clone())
        };

        let base_prompt = format_turn_prompt(&prompt, &context, handoff.as_deref());
        let full_prompt = apply_turn_instructions(
            &self.vault_root,
            surface.as_deref(),
            self.permission_mode,
            used_resume.is_none(),
            &base_prompt,
        );

        let turn_cancelled = Arc::new(AtomicBool::new(false));
        *self.active_turn_cancelled.lock().await = Some(turn_cancelled.clone());

        let mut cmd = build_codex_command(
            &self.executable,
            &self.vault_root,
            &joined_path,
            model.as_deref(),
            used_resume.as_deref(),
            self.permission_mode,
            &full_prompt,
        );
        let mut child = match spawn_with_process_group(&mut cmd) {
            Ok(c) => c,
            Err(err) => {
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                self.turn_busy.store(false, Ordering::SeqCst);
                return Err(err);
            }
        };
        let stdout = child.stdout.take();
        let stderr_handle = spawn_stderr_drain(child.stderr.take());
        {
            let mut child_guard = self.active_child.lock().await;
            if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
                drop(child_guard);
                terminate_child_process_group(&mut child).await;
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                self.turn_busy.store(false, Ordering::SeqCst);
                let _ = completion_tx.send(TurnOutcome::Cancelled);
                return Ok(());
            }
            *child_guard = Some(child);
        }

        let session_id = self.session_id.clone();
        let active_child = self.active_child.clone();
        let active_turn_cancelled = self.active_turn_cancelled.clone();
        let turn_busy = self.turn_busy.clone();
        let closed = self.closed.clone();
        let thread_id_store = self.thread_id.clone();
        let executable = self.executable.clone();
        let vault_root = self.vault_root.clone();
        let permission_mode = self.permission_mode;

        tokio::spawn(async move {
            let mut completion_tx = Some(completion_tx);
            let mut attempt_stdout = stdout;
            let mut attempt_stderr = stderr_handle;
            let mut attempt_used_resume = used_resume;
            let mut retried_without_resume = false;
            let is_cancelled = || {
                turn_cancelled.load(Ordering::SeqCst) || closed.load(Ordering::SeqCst)
            };

            loop {
                let mut saw_complete = false;
                let mut complete_usage: Option<TurnUsage> = None;
                let mut stream_error: Option<(String, String, bool)> = None;
                let mut parse_state = CodexParseState::default();
                let mut tracker = TurnStreamTracker::default();
                let mut held_lines = None;

                if let Some(out) = attempt_stdout.take() {
                    let mut lines = BufReader::new(out).lines();
                    let mut coalescer = DeltaCoalescer::default();
                    while let Some(line) =
                        read_next_line_with_coalescer(&mut lines, &mut coalescer, &on_event).await
                    {
                        let (evs, captured_tid) =
                            parse_codex_json_line_with_state(&line, &turn_id, &mut parse_state);
                        bind_external_session_id(
                            &thread_id_store,
                            &session_id,
                            "codex",
                            captured_tid,
                            &on_event,
                            Some(&mut coalescer),
                        )
                        .await;
                        for ev in evs {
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
                                    log::warn!("Codex turn error (turn={turn_id}, code={code})");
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
                    coalescer.flush(&on_event);
                    held_lines = Some(lines);
                }

                let child_exit = if let Some(mut c) = active_child.lock().await.take() {
                    reap_child_bounded(&mut c, TIVANO_POST_TERMINAL_TIMEOUT, false, &is_cancelled)
                        .await
                } else if is_cancelled() {
                    TivanoChildExit::Cancelled
                } else {
                    TivanoChildExit::Exited(false)
                };
                drop(held_lines);
                let ok = matches!(child_exit, TivanoChildExit::Exited(true));
                let exit_timed_out = matches!(child_exit, TivanoChildExit::TimedOut);
                if exit_timed_out {
                    log::warn!(
                        "Codex process did not exit within the post-terminal grace period; terminated (turn={turn_id}, done={saw_complete})"
                    );
                }
                let (stderr_tail, stderr_timed_out) =
                    collect_tivano_stderr(&mut attempt_stderr, TIVANO_POST_TERMINAL_TIMEOUT).await;
                if stderr_timed_out {
                    log::warn!(
                        "Codex stderr did not close within the post-terminal grace period; stopped waiting (turn={turn_id}, done={saw_complete})"
                    );
                }
                let cancelled =
                    is_cancelled() || matches!(child_exit, TivanoChildExit::Cancelled);

                let failed_code_msg: Option<(String, String, bool)> = if let Some(err) = stream_error
                {
                    Some(err)
                } else if saw_complete && !ok && !exit_timed_out {
                    let msg = if stderr_tail.is_empty() {
                        "Codex process exited with a failure status after finishing the turn"
                            .to_string()
                    } else {
                        format!("Codex exited with error: {stderr_tail}")
                    };
                    Some(("PROCESS_EXITED".to_string(), msg, true))
                } else if !saw_complete && (!ok || !tracker.saw_meaningful_output) {
                    let msg = if exit_timed_out {
                        "Codex process did not exit after closing its output stream; the process was stopped".to_string()
                    } else if stderr_tail.is_empty() {
                        "Codex process exited before turn completion".to_string()
                    } else {
                        format!("Codex exited with error: {stderr_tail}")
                    };
                    Some(("PROCESS_EXITED".to_string(), msg, true))
                } else {
                    None
                };

                if !cancelled
                    && attempt_used_resume.is_some()
                    && !retried_without_resume
                    && !tracker.saw_meaningful_output
                {
                    if let Some((ref err_code, ref err_msg, _)) = failed_code_msg {
                        if is_retryable_resume_error(err_code, err_msg, &stderr_tail) {
                            retried_without_resume = true;
                            attempt_used_resume = None;
                            clear_external_session_id(
                                &thread_id_store,
                                &session_id,
                                "codex",
                                Some("resume_failed_retrying".to_string()),
                                &on_event,
                            )
                            .await;
                            if !is_cancelled() {
                                let retry_handoff =
                                    resolve_handoff(handoff.as_deref(), fallback_handoff.as_deref());
                                let retry_body =
                                    format_turn_prompt(&prompt, &context, retry_handoff);
                                let retry_prompt =
                                    prepend_beread_instructions(&instructions, &retry_body);
                                let mut retry_cmd = build_codex_command(
                                    &executable,
                                    &vault_root,
                                    &joined_path,
                                    model.as_deref(),
                                    None,
                                    permission_mode,
                                    &retry_prompt,
                                );
                                match spawn_with_process_group(&mut retry_cmd) {
                                    Ok(mut retry_child) => {
                                        let mut child_guard = active_child.lock().await;
                                        if is_cancelled() {
                                            drop(child_guard);
                                            terminate_child_process_group(&mut retry_child).await;
                                        } else {
                                            attempt_stdout = retry_child.stdout.take();
                                            attempt_stderr =
                                                spawn_stderr_drain(retry_child.stderr.take());
                                            *child_guard = Some(retry_child);
                                            drop(child_guard);
                                            continue;
                                        }
                                    }
                                    Err(err) => {
                                        clear_turn_cancel_flag(
                                            &active_turn_cancelled,
                                            &turn_cancelled,
                                        )
                                        .await;
                                        turn_busy.store(false, Ordering::SeqCst);
                                        if let Some(tx) = completion_tx.take() {
                                            let _ = tx.send(TurnOutcome::Error {
                                                code: err.code,
                                                message: err.message,
                                                recoverable: true,
                                            });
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
                            "Codex process exited before turn completion (turn={turn_id}, code=PROCESS_EXITED)"
                        );
                    }
                    TurnOutcome::Error {
                        code,
                        message,
                        recoverable,
                    }
                } else {
                    TurnOutcome::Complete {
                        usage: complete_usage,
                        silent_failure_hint: tracker.silent_failure_message(),
                    }
                };

                clear_turn_cancel_flag(&active_turn_cancelled, &turn_cancelled).await;
                turn_busy.store(false, Ordering::SeqCst);
                if let Some(tx) = completion_tx.take() {
                    let _ = tx.send(outcome);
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
        if let Some(mut child) = self.active_child.lock().await.take() {
            terminate_child_process_group(&mut child).await;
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
// 3. OpenCode ACP Adapter (`opencode acp` JSON-RPC 2.0 over stdio)
// ---------------------------------------------------------------------------

struct OpenCodeAdapter;

struct OpenCodeActiveTurn {
    turn_id: String,
    on_event: Channel<UnifiedAgentEvent>,
    completion_tx: Option<oneshot::Sender<TurnOutcome>>,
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
struct OpenCodeProcessState {
    child: Option<Child>,
    stdin_tx: Option<mpsc::UnboundedSender<String>>,
    acp_session_id: Option<String>,
    unverified_resumed_sid: Option<String>,
    stderr_tail: Arc<Mutex<String>>,
    reader_alive: bool,
}

struct OpenCodeSessionHandle {
    session_id: String,
    vault_root: PathBuf,
    executable: PathBuf,
    permission_mode: AgentPermissionMode,
    external_session_id: Arc<Mutex<Option<String>>>,
    next_rpc_id: Arc<AtomicU64>,
    process: Arc<Mutex<OpenCodeProcessState>>,
    active_turn: Arc<Mutex<Option<OpenCodeActiveTurn>>>,
    active_turn_cancelled: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    turn_done_notify: Arc<Notify>,
    pending_rpcs: Arc<Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>>,
    pending_permissions: Arc<Mutex<HashMap<String, PendingAcpPermission>>>,
    init_lock: Arc<Mutex<()>>,
    turn_busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

#[async_trait]
impl AgentAdapter for OpenCodeAdapter {
    fn id(&self) -> &'static str {
        "opencode"
    }
    fn display_name(&self) -> &'static str {
        "OpenCode (ACP)"
    }
    fn binary_name(&self) -> &'static str {
        "opencode"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            protocol: TransportProtocol::AcpStdio,
            supports_resume: true,
            supports_permission_gate: true,
            supports_model_switch: false,
            supports_thinking_stream: true,
            supports_full_access: true,
            supports_system_prompt: false,
        }
    }
    async fn start_session(
        &self,
        session_id: String,
        vault_root: PathBuf,
        executable: PathBuf,
        config: SessionLaunchConfig,
    ) -> Result<Arc<dyn AgentSessionHandle>, CommandError> {
        Ok(Arc::new(OpenCodeSessionHandle {
            session_id,
            vault_root,
            executable,
            permission_mode: config.permission_mode,
            external_session_id: Arc::new(Mutex::new(normalize_optional_string(
                config.resume_session_id,
            ))),
            next_rpc_id: Arc::new(AtomicU64::new(1)),
            process: Arc::new(Mutex::new(OpenCodeProcessState::default())),
            active_turn: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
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
    let mut allow_once: Option<String> = None;
    let mut allow_fallback: Option<String> = None;
    let mut reject_once: Option<String> = None;
    let mut reject_fallback: Option<String> = None;

    if let Some(options) = params.get("options").and_then(|v| v.as_array()) {
        for opt in options {
            let Some(option_id) = opt.get("optionId").and_then(|v| v.as_str()) else {
                continue;
            };
            let kind = opt
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let id_lower = option_id.to_ascii_lowercase();

            if kind == "allow_once" {
                allow_once = Some(option_id.to_string());
            } else if kind.starts_with("allow") || id_lower.contains("allow") || id_lower == "once" {
                if allow_fallback.is_none() {
                    allow_fallback = Some(option_id.to_string());
                }
            } else if kind == "reject_once" {
                reject_once = Some(option_id.to_string());
            } else if kind.starts_with("reject")
                || id_lower.contains("reject")
                || id_lower.contains("deny")
            {
                if reject_fallback.is_none() {
                    reject_fallback = Some(option_id.to_string());
                }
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
                        current = next;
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

fn raw_input_disallowed_in_vault_only(vault_root: &Path, val: &serde_json::Value) -> bool {
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if trimmed.starts_with('{') {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                return raw_input_disallowed_in_vault_only(vault_root, &parsed);
            }
        }
        return false;
    }
    let Some(obj) = val.as_object() else {
        return false;
    };
    for cmd_key in ["command", "cmd", "script"] {
        if let Some(v) = obj.get(cmd_key) {
            let non_empty = v.as_str().is_some_and(|s| !s.trim().is_empty())
                || v.as_array().is_some_and(|a| !a.is_empty());
            if non_empty {
                return true;
            }
        }
    }
    const PATH_KEYS: &[&str] = &[
        "path",
        "filePath",
        "file_path",
        "file",
        "target",
        "targetPath",
        "target_path",
        "directory",
        "dir",
        "cwd",
        "workdir",
        "workingDirectory",
        "working_directory",
        "source",
        "destination",
        "src",
        "dest",
        "dst",
        "oldPath",
        "newPath",
        "old_path",
        "new_path",
    ];
    for key in PATH_KEYS {
        if let Some(p) = obj.get(*key).and_then(|v| v.as_str()) {
            if is_path_outside_vault(vault_root, p) {
                return true;
            }
        }
    }
    for arr_key in ["paths", "files"] {
        if let Some(arr) = obj.get(arr_key).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(p) = item.as_str() {
                    if is_path_outside_vault(vault_root, p) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

pub fn is_acp_permission_disallowed_in_vault_only(
    vault_root: &Path,
    params: &serde_json::Value,
) -> bool {
    let tool_call = params.get("toolCall");
    let kind = tool_call
        .and_then(|t| t.get("kind"))
        .or_else(|| params.get("kind"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if matches!(
        kind.as_str(),
        "execute"
            | "run_command"
            | "bash"
            | "shell"
            | "terminal"
            | "command"
            | "external"
            | "external_directory"
    ) {
        return true;
    }

    let title = tool_call
        .and_then(|t| t.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    const DISALLOWED_TITLE_PREFIXES: &[&str] = &[
        "bash",
        "shell",
        "terminal",
        "execute",
        "run_command",
        "run command",
        "command",
        "external_directory",
    ];
    if DISALLOWED_TITLE_PREFIXES
        .iter()
        .any(|prefix| title_matches_prefix(&title, prefix))
    {
        return true;
    }

    if let Some(locations) = tool_call
        .and_then(|t| t.get("locations"))
        .and_then(|l| l.as_array())
    {
        for loc in locations {
            if let Some(p) = loc.get("path").and_then(|v| v.as_str()) {
                if is_path_outside_vault(vault_root, p) {
                    return true;
                }
            }
        }
    }

    if let Some(raw_input) = tool_call
        .and_then(|t| t.get("rawInput"))
        .or_else(|| params.get("rawInput"))
    {
        if raw_input_disallowed_in_vault_only(vault_root, raw_input) {
            return true;
        }
    }

    if let Some(p) = params.get("path").and_then(|v| v.as_str()) {
        if is_path_outside_vault(vault_root, p) {
            return true;
        }
    }

    false
}

fn format_jsonrpc_error(err_obj: &serde_json::Value) -> (String, String) {
    let code = err_obj
        .get("code")
        .map(|c| {
            c.as_i64()
                .map(|n| n.to_string())
                .or_else(|| c.as_str().map(ToOwned::to_owned))
                .unwrap_or_else(|| "UNKNOWN".to_string())
        })
        .unwrap_or_else(|| "UNKNOWN".to_string());
    let message = err_obj
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("JSON-RPC error")
        .to_string();
    let data_detail = err_obj
        .get("data")
        .filter(|d| !d.is_null())
        .map(|d| {
            d.as_str()
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| d.to_string())
        });
    let full_msg = match data_detail {
        Some(d) if !d.is_empty() => format!("{message}: {d}"),
        _ => message,
    };
    (format!("ACP_ERROR_{code}"), full_msg)
}

fn classify_acp_file_touch(tool_kind: &str) -> Option<&'static str> {
    match tool_kind {
        "read" => Some("read"),
        "edit" | "write" => Some("write"),
        "delete" => Some("delete"),
        _ => None,
    }
}

fn extract_acp_location_paths(update: &serde_json::Value) -> Vec<String> {
    let mut paths = Vec::new();
    if let Some(arr) = update.get("locations").and_then(|l| l.as_array()) {
        for loc in arr {
            if let Some(p) = loc
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !paths.iter().any(|existing| existing == p) {
                    paths.push(p.to_string());
                }
            }
        }
    }
    paths
}

fn parse_acp_update_with_state(
    params: &serde_json::Value,
    turn_id: &str,
    pending_writes: &mut PendingToolFileTouches,
) -> Vec<UnifiedAgentEvent> {
    let mut events = Vec::new();
    let update = params.get("update").unwrap_or(params);
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    match kind {
        "agent_message_chunk" => {
            if let Some(text) = update
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(|v| v.as_str())
            {
                events.push(UnifiedAgentEvent::TextDelta {
                    turn_id: turn_id.to_string(),
                    text: text.to_string(),
                });
            }
        }
        "agent_thought_chunk" => {
            if let Some(text) = update
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(|v| v.as_str())
            {
                events.push(UnifiedAgentEvent::ThinkingDelta {
                    turn_id: turn_id.to_string(),
                    text: text.to_string(),
                });
            }
        }
        "tool_call" => {
            let call_id = update
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or("acp-call")
                .to_string();
            let tool_name = update
                .get("title")
                .or_else(|| update.get("kind"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let preview = update
                .get("rawInput")
                .map(|v| v.to_string())
                .unwrap_or_default();
            events.push(UnifiedAgentEvent::ToolCallStart {
                turn_id: turn_id.to_string(),
                call_id: call_id.clone(),
                tool_name,
                input_preview: preview.chars().take(200).collect(),
            });
            let tool_kind = update.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(tk) = classify_acp_file_touch(tool_kind) {
                pending_writes.record_kind(&call_id, tk);
                for path in extract_acp_location_paths(update) {
                    if tk == "read" {
                        events.push(UnifiedAgentEvent::FileTouched {
                            turn_id: turn_id.to_string(),
                            path,
                            kind: tk.to_string(),
                        });
                    } else {
                        pending_writes.defer_write(turn_id, &call_id, path, tk.to_string());
                    }
                }
            }
        }
        "tool_call_update" => {
            let call_id = update
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or("acp-call")
                .to_string();
            let status = update.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let touch_kind = update
                .get("kind")
                .and_then(|v| v.as_str())
                .and_then(classify_acp_file_touch)
                .map(|tk| {
                    pending_writes.record_kind(&call_id, tk);
                    tk.to_string()
                })
                .or_else(|| pending_writes.get_kind(&call_id).map(ToOwned::to_owned));

            if let Some(ref tk) = touch_kind {
                for path in extract_acp_location_paths(update) {
                    if tk == "read" {
                        events.push(UnifiedAgentEvent::FileTouched {
                            turn_id: turn_id.to_string(),
                            path,
                            kind: tk.clone(),
                        });
                    } else if status != "failed" {
                        pending_writes.defer_write(turn_id, &call_id, path, tk.clone());
                    } else {
                        record_turn_attributed_write_path(turn_id, &path);
                    }
                }
            }

            if status == "completed" || status == "failed" {
                let ok = status == "completed";
                events.extend(pending_writes.resolve(&call_id, ok, turn_id));
                let summary = extract_json_summary(update.get("content"))
                    .or_else(|| extract_json_summary(update.get("rawOutput")))
                    .or_else(|| extract_json_summary(update.get("error")))
                    .or_else(|| {
                        if !ok {
                            update
                                .get("title")
                                .and_then(|v| v.as_str())
                                .and_then(normalize_tool_summary)
                        } else {
                            None
                        }
                    });
                events.push(UnifiedAgentEvent::ToolCallEnd {
                    turn_id: turn_id.to_string(),
                    call_id,
                    ok,
                    summary,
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

async fn send_acp_rpc(
    next_rpc_id: &AtomicU64,
    pending_rpcs: &Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>,
    stdin_tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, CommandError> {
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
        return Err(CommandError::new(
            "ACP_PIPE_CLOSED",
            format!("Failed to write ACP request '{method}' to OpenCode stdin"),
        ));
    }

    let resp = match tokio::time::timeout(Duration::from_secs(30), rx).await {
        Ok(Ok(val)) => val,
        Ok(Err(_)) => {
            return Err(CommandError::new(
                "ACP_ENDED",
                format!("OpenCode ACP closed before responding to '{method}'"),
            ));
        }
        Err(_) => {
            pending_rpcs.lock().await.remove(&rpc_id);
            return Err(CommandError::new(
                "ACP_TIMEOUT",
                format!("Timed out waiting for OpenCode ACP '{method}' response"),
            ));
        }
    };

    if let Some(err_obj) = resp.get("error") {
        let (code, msg) = format_jsonrpc_error(err_obj);
        return Err(CommandError::new(code, msg));
    }

    Ok(resp)
}

impl OpenCodeSessionHandle {
    async fn teardown_process(&self) {
        self.pending_rpcs.lock().await.clear();
        self.pending_permissions.lock().await.clear();
        let child_opt = {
            let mut proc = self.process.lock().await;
            proc.stdin_tx = None;
            proc.acp_session_id = None;
            proc.unverified_resumed_sid = None;
            proc.reader_alive = false;
            proc.child.take()
        };
        if let Some(mut child) = child_opt {
            terminate_child_process_group(&mut child).await;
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

        {
            let mut proc = self.process.lock().await;
            let child_alive = proc
                .child
                .as_mut()
                .map(|c| matches!(c.try_wait(), Ok(None)))
                .unwrap_or(false);
            if child_alive && proc.reader_alive {
                if let (Some(tx), Some(sid)) = (proc.stdin_tx.clone(), proc.acp_session_id.clone())
                {
                    let unverified_resumed = proc.unverified_resumed_sid.clone();
                    return Ok((tx, sid, false, false, unverified_resumed));
                }
            }
            if let Some(mut dead) = proc.child.take() {
                terminate_child_process_group(&mut dead).await;
            }
            proc.stdin_tx = None;
            proc.acp_session_id = None;
            proc.unverified_resumed_sid = None;
            proc.reader_alive = false;
        }

        let joined_path = build_joined_path_env().await;
        let mut cmd = Command::new(&self.executable);
        cmd.current_dir(&self.vault_root)
            .env("PATH", joined_path)
            .arg("acp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = spawn_with_process_group(&mut cmd)?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr_handle = spawn_stderr_drain(child.stderr.take());

        {
            let mut proc = self.process.lock().await;
            if self.closed.load(Ordering::SeqCst) || turn_cancelled.load(Ordering::SeqCst) {
                drop(proc);
                drop(stdin);
                drop(stdout);
                terminate_child_process_group(&mut child).await;
                return Err(CommandError::new(
                    "CANCELLED",
                    "OpenCode ACP launch cancelled",
                ));
            }
            proc.child = Some(child);
        }

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        if let Some(mut child_stdin) = stdin {
            tokio::spawn(async move {
                while let Some(msg) = stdin_rx.recv().await {
                    if child_stdin.write_all(msg.as_bytes()).await.is_err() {
                        break;
                    }
                    if child_stdin.write_all(b"\n").await.is_err() {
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

        tokio::spawn(async move {
            let mut coalescer = DeltaCoalescer::default();
            let mut cached_turn_id: Option<String> = None;
            let mut cached_on_event: Option<Channel<UnifiedAgentEvent>> = None;

            if let Some(out) = stdout {
                let mut lines = BufReader::new(out).lines();
                loop {
                    let next_line = loop {
                        if let Some(wait) = coalescer.remaining_wait() {
                            if wait.is_zero() {
                                if let Some(ref on_event) = cached_on_event {
                                    coalescer.flush(on_event);
                                } else {
                                    coalescer.flush_with(|_| {});
                                }
                                continue;
                            }
                            match tokio::time::timeout(wait, lines.next_line()).await {
                                Ok(Ok(Some(line))) => break Some(line),
                                Ok(Ok(None)) | Ok(Err(_)) => {
                                    if let Some(ref on_event) = cached_on_event {
                                        coalescer.flush(on_event);
                                    } else {
                                        coalescer.flush_with(|_| {});
                                    }
                                    break None;
                                }
                                Err(_) => {
                                    if let Some(ref on_event) = cached_on_event {
                                        coalescer.flush(on_event);
                                    } else {
                                        coalescer.flush_with(|_| {});
                                    }
                                    continue;
                                }
                            }
                        } else {
                            break match lines.next_line().await {
                                Ok(Some(line)) => Some(line),
                                Ok(None) | Err(_) => None,
                            };
                        }
                    };

                    let Some(line) = next_line else {
                        break;
                    };

                    let Ok(msg) = serde_json::from_str::<serde_json::Value>(&line) else {
                        continue;
                    };

                    let method_opt = msg.get("method").and_then(|v| v.as_str());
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
                                let (allow_opt, reject_opt) =
                                    extract_acp_permission_options(&params);
                                if permission_mode == AgentPermissionMode::FullAccess {
                                    let option_id =
                                        allow_opt.unwrap_or_else(|| "allow_once".to_string());
                                    let resp = serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "id": rpc_id,
                                        "result": {
                                            "outcome": {
                                                "outcome": "selected",
                                                "optionId": option_id
                                            }
                                        }
                                    });
                                    let _ = stdin_tx_reader.send(resp.to_string());
                                } else if is_acp_permission_disallowed_in_vault_only(
                                    &vault_root_reader,
                                    &params,
                                ) {
                                    let outcome = if let Some(reject_id) = reject_opt {
                                        serde_json::json!({
                                            "outcome": "selected",
                                            "optionId": reject_id
                                        })
                                    } else {
                                        serde_json::json!({ "outcome": "cancelled" })
                                    };
                                    let resp = serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "id": rpc_id,
                                        "result": { "outcome": outcome }
                                    });
                                    let _ = stdin_tx_reader.send(resp.to_string());
                                } else {
                                    let req_id = Uuid::new_v4().to_string();
                                    pending_perms.lock().await.insert(
                                        req_id.clone(),
                                        PendingAcpPermission {
                                            rpc_id: rpc_id.clone(),
                                            allow_option_id: allow_opt,
                                            reject_option_id: reject_opt,
                                        },
                                    );

                                    let action = params
                                        .get("toolCall")
                                        .and_then(|t| t.get("kind"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("write_file")
                                        .to_string();
                                    let target = params
                                        .get("toolCall")
                                        .and_then(|t| t.get("locations"))
                                        .and_then(|l| l.as_array())
                                        .and_then(|arr| arr.first())
                                        .and_then(|loc| loc.get("path"))
                                        .and_then(|v| v.as_str())
                                        .map(ToOwned::to_owned)
                                        .or_else(|| {
                                            params
                                                .get("sessionId")
                                                .and_then(|v| v.as_str())
                                                .map(ToOwned::to_owned)
                                        })
                                        .unwrap_or_default();
                                    let detail = params
                                        .get("toolCall")
                                        .and_then(|t| t.get("title"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("Agent tool request")
                                        .to_string();

                                    if let Some(turn) = active_turn_store.lock().await.as_mut() {
                                        if cached_turn_id.as_deref() != Some(turn.turn_id.as_str())
                                        {
                                            if let Some(ref prev_on_event) = cached_on_event {
                                                coalescer.flush(prev_on_event);
                                            }
                                            cached_turn_id = Some(turn.turn_id.clone());
                                            cached_on_event = Some(turn.on_event.clone());
                                        }
                                        let turn_id = turn.turn_id.clone();
                                        coalescer.send(
                                            UnifiedAgentEvent::PermissionRequest {
                                                turn_id,
                                                request_id: req_id,
                                                action,
                                                target,
                                                detail,
                                            },
                                            &turn.on_event,
                                        );
                                    }
                                }
                            } else {
                                let err_resp = serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": rpc_id,
                                    "error": {
                                        "code": -32601,
                                        "message": format!("Unsupported client method: {method}")
                                    }
                                });
                                let _ = stdin_tx_reader.send(err_resp.to_string());
                            }
                        }
                        // 3. Server JSON-RPC Notification (has method, no id)
                        (Some(method), None) => {
                            if method == "session/update" {
                                if let Some(params) = msg.get("params") {
                                    if let Some(turn) = active_turn_store.lock().await.as_mut() {
                                        if cached_turn_id.as_deref() != Some(turn.turn_id.as_str())
                                        {
                                            if let Some(ref prev_on_event) = cached_on_event {
                                                coalescer.flush(prev_on_event);
                                            }
                                            cached_turn_id = Some(turn.turn_id.clone());
                                            cached_on_event = Some(turn.on_event.clone());
                                        }
                                        let events = parse_acp_update_with_state(
                                            params,
                                            &turn.turn_id,
                                            &mut turn.pending_writes,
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

            let child_to_reap = {
                let mut proc = process_state.lock().await;
                proc.reader_alive = false;
                proc.stdin_tx = None;
                proc.acp_session_id = None;
                proc.unverified_resumed_sid = None;
                proc.child.take()
            };
            if let Some(mut c) = child_to_reap {
                let _ = reap_child_bounded(&mut c, TIVANO_POST_TERMINAL_TIMEOUT, false, || {
                    closed.load(Ordering::SeqCst)
                })
                .await;
            }

            if !stderr_done_flag.load(Ordering::SeqCst) {
                let notified = stderr_done_notify.notified();
                if !stderr_done_flag.load(Ordering::SeqCst) {
                    let _ = tokio::time::timeout(Duration::from_millis(250), notified).await;
                }
            }

            let maybe_turn = active_turn_store.lock().await.take();
            pending_rpcs.lock().await.clear();
            pending_perms.lock().await.clear();

            if let Some(mut turn) = maybe_turn {
                clear_turn_cancel_flag(&active_turn_cancelled, &turn.cancelled).await;
                turn_busy.store(false, Ordering::SeqCst);
                turn_done_notify.notify_waiters();

                let outcome = if turn.cancelled.load(Ordering::SeqCst)
                    || closed.load(Ordering::SeqCst)
                {
                    TurnOutcome::Cancelled
                } else {
                    let stderr_tail = stderr_tail_arc.lock().await.clone();
                    log::error!(
                        "OpenCode ACP session ended before turn completion (turn={}, code=ACP_ENDED)",
                        turn.turn_id
                    );
                    let msg = if stderr_tail.is_empty() {
                        "OpenCode ACP session ended before turn completion".to_string()
                    } else {
                        format!("OpenCode ACP exited with error: {stderr_tail}")
                    };
                    TurnOutcome::Error {
                        code: "ACP_ENDED".to_string(),
                        message: msg,
                        recoverable: true,
                    }
                };
                if let Some(tx) = turn.completion_tx.take() {
                    let _ = tx.send(outcome);
                }
            }
        });

        // ACP initialize handshake
        if let Err(err) = self
            .send_rpc(
                &stdin_tx,
                "initialize",
                serde_json::json!({
                    "protocolVersion": 1,
                    "clientInfo": { "name": "BeRead", "version": "0.1.0" }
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
            match self
                .send_rpc(
                    &stdin_tx,
                    "session/load",
                    serde_json::json!({
                        "sessionId": rsid,
                        "cwd": vault_str,
                        "mcpServers": []
                    }),
                )
                .await
            {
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
                            "opencode",
                            Some(format!("session/load failed: {}", err.message)),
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
            None => {
                let new_resp = match self
                    .send_rpc(
                        &stdin_tx,
                        "session/new",
                        serde_json::json!({
                            "cwd": vault_str,
                            "mcpServers": []
                        }),
                    )
                    .await
                {
                    Ok(resp) => resp,
                    Err(err) => {
                        self.teardown_process().await;
                        return Err(err);
                    }
                };
                let new_sid = match new_resp
                    .get("result")
                    .and_then(|r| r.get("sessionId"))
                    .and_then(|v| v.as_str())
                {
                    Some(s) => s.to_string(),
                    None => {
                        self.teardown_process().await;
                        return Err(CommandError::new(
                            "ACP_PROTOCOL_ERROR",
                            "OpenCode ACP session/new response missing result.sessionId",
                        ));
                    }
                };
                bind_external_session_id(
                    &self.external_session_id,
                    &self.session_id,
                    "opencode",
                    Some(new_sid.clone()),
                    on_event,
                    None,
                )
                .await;
                (new_sid, true)
            }
        };

        if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
            self.teardown_process().await;
            return Err(CommandError::new(
                "CANCELLED",
                "OpenCode ACP launch cancelled",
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
impl AgentSessionHandle for OpenCodeSessionHandle {
    fn session_id(&self) -> &str {
        &self.session_id
    }
    fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    async fn set_model(&self, _model: Option<String>) -> Result<(), CommandError> {
        Ok(())
    }

    async fn send_turn(
        &self,
        turn_id: String,
        prompt: String,
        context: Vec<AgentContextItem>,
        handoff: Option<String>,
        fallback_handoff: Option<String>,
        surface: Option<String>,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnOutcome>,
    ) -> Result<(), CommandError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }
        if self.turn_busy.swap(true, Ordering::SeqCst) {
            return Err(CommandError::new(
                "TURN_IN_PROGRESS",
                "An OpenCode turn is still running in this session",
            ));
        }
        if self.closed.load(Ordering::SeqCst) {
            self.turn_busy.store(false, Ordering::SeqCst);
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }

        let turn_cancelled = Arc::new(AtomicBool::new(false));
        *self.active_turn_cancelled.lock().await = Some(turn_cancelled.clone());

        let (stdin_tx, sid, is_fresh_session, resume_fell_back, used_resume_sid) =
            match self.ensure_connected(&on_event, &turn_cancelled).await {
                Ok(conn) => conn,
                Err(err) => {
                    clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                    self.turn_busy.store(false, Ordering::SeqCst);
                    self.turn_done_notify.notify_waiters();
                    if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
                        let _ = completion_tx.send(TurnOutcome::Cancelled);
                        return Ok(());
                    }
                    return Err(err);
                }
            };

        if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
            self.turn_busy.store(false, Ordering::SeqCst);
            self.turn_done_notify.notify_waiters();
            let _ = completion_tx.send(TurnOutcome::Cancelled);
            return Ok(());
        }

        let instructions =
            build_beread_instructions(&self.vault_root, surface.as_deref(), self.permission_mode);
        let effective_handoff = resolve_handoff(
            handoff.as_deref(),
            if resume_fell_back {
                fallback_handoff.as_deref()
            } else {
                None
            },
        );
        let base_prompt = format_turn_prompt(&prompt, &context, effective_handoff);
        let full_prompt = apply_turn_instructions(
            &self.vault_root,
            surface.as_deref(),
            self.permission_mode,
            is_fresh_session,
            &base_prompt,
        );

        let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
        let (resp_tx, resp_rx) = oneshot::channel::<serde_json::Value>();
        self.pending_rpcs.lock().await.insert(rpc_id, resp_tx);

        *self.active_turn.lock().await = Some(OpenCodeActiveTurn {
            turn_id: turn_id.clone(),
            on_event: on_event.clone(),
            completion_tx: Some(completion_tx),
            tracker: TurnStreamTracker::default(),
            pending_writes: PendingToolFileTouches::default(),
            cancelled: turn_cancelled.clone(),
            prompt_rpc_id: Some(rpc_id),
        });

        let prompt_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "session/prompt",
            "params": {
                "sessionId": sid,
                "prompt": [{ "type": "text", "text": full_prompt }]
            }
        });

        if stdin_tx.send(prompt_req.to_string()).is_err() {
            self.pending_rpcs.lock().await.remove(&rpc_id);
            let _ = self.active_turn.lock().await.take();
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
            self.turn_busy.store(false, Ordering::SeqCst);
            self.turn_done_notify.notify_waiters();
            return Err(CommandError::new(
                "ACP_PIPE_CLOSED",
                "Failed to send prompt to OpenCode ACP process",
            ));
        }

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
                            .and_then(|r| r.get("stopReason").or_else(|| r.get("stop_reason")))
                            .and_then(|v| v.as_str());
                        let cancelled = is_cancelled() || stop_reason == Some("cancelled");

                        if !cancelled {
                            if let Some(err_obj) = resp.get("error") {
                                let (code, message) = format_jsonrpc_error(err_obj);
                                let saw_meaningful = {
                                    let guard = active_turn_store.lock().await;
                                    guard
                                        .as_ref()
                                        .filter(|t| t.turn_id == turn_id)
                                        .map(|t| t.tracker.saw_meaningful_output)
                                        .unwrap_or(false)
                                };
                                let stderr_tail = {
                                    let tail_arc = process_state.lock().await.stderr_tail.clone();
                                    let tail = tail_arc.lock().await.clone();
                                    tail
                                };

                                if attempt_used_resume.is_some()
                                    && !retried_without_resume
                                    && !saw_meaningful
                                    && is_retryable_resume_error(&code, &message, &stderr_tail)
                                {
                                    retried_without_resume = true;
                                    attempt_used_resume = None;
                                    clear_external_session_id(
                                        &ext_sid_store,
                                        &session_id,
                                        "opencode",
                                        Some("resume_failed_retrying".to_string()),
                                        &on_event,
                                    )
                                    .await;
                                    {
                                        let mut proc = process_state.lock().await;
                                        proc.acp_session_id = None;
                                        proc.unverified_resumed_sid = None;
                                    }

                                    if !is_cancelled() {
                                        let vault_str = vault_root.to_string_lossy().into_owned();
                                        let new_res = send_acp_rpc(
                                            &next_rpc_id,
                                            &pending_rpcs,
                                            &stdin_tx,
                                            "session/new",
                                            serde_json::json!({
                                                "cwd": vault_str,
                                                "mcpServers": []
                                            }),
                                        )
                                        .await;

                                        if let Ok(new_resp) = new_res {
                                            if let Some(new_sid) = new_resp
                                                .get("result")
                                                .and_then(|r| r.get("sessionId"))
                                                .and_then(|v| v.as_str())
                                                .map(ToOwned::to_owned)
                                            {
                                                bind_external_session_id(
                                                    &ext_sid_store,
                                                    &session_id,
                                                    "opencode",
                                                    Some(new_sid.clone()),
                                                    &on_event,
                                                    None,
                                                )
                                                .await;
                                                process_state.lock().await.acp_session_id =
                                                    Some(new_sid.clone());

                                                if !is_cancelled() {
                                                    let retry_handoff = resolve_handoff(
                                                        handoff.as_deref(),
                                                        fallback_handoff.as_deref(),
                                                    );
                                                    let retry_body = format_turn_prompt(
                                                        &prompt,
                                                        &context,
                                                        retry_handoff,
                                                    );
                                                    let retry_prompt =
                                                        prepend_beread_instructions(
                                                            &instructions,
                                                            &retry_body,
                                                        );
                                                    let new_rpc_id = next_rpc_id
                                                        .fetch_add(1, Ordering::Relaxed);
                                                    let (new_tx, new_rx) =
                                                        oneshot::channel::<serde_json::Value>();
                                                    pending_rpcs
                                                        .lock()
                                                        .await
                                                        .insert(new_rpc_id, new_tx);
                                                    {
                                                        let mut guard =
                                                            active_turn_store.lock().await;
                                                        if let Some(turn) = guard
                                                            .as_mut()
                                                            .filter(|t| t.turn_id == turn_id)
                                                        {
                                                            turn.prompt_rpc_id = Some(new_rpc_id);
                                                        }
                                                    }
                                                    let retry_req = serde_json::json!({
                                                        "jsonrpc": "2.0",
                                                        "id": new_rpc_id,
                                                        "method": "session/prompt",
                                                        "params": {
                                                            "sessionId": new_sid,
                                                            "prompt": [{ "type": "text", "text": retry_prompt }]
                                                        }
                                                    });
                                                    if stdin_tx
                                                        .send(retry_req.to_string())
                                                        .is_ok()
                                                    {
                                                        cur_rx = new_rx;
                                                        continue;
                                                    } else {
                                                        pending_rpcs
                                                            .lock()
                                                            .await
                                                            .remove(&new_rpc_id);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        let maybe_turn = {
                            let mut guard = active_turn_store.lock().await;
                            if guard.as_ref().map(|t| t.turn_id.as_str()) == Some(turn_id.as_str())
                            {
                                guard.take()
                            } else {
                                None
                            }
                        };

                        if let Some(mut turn) = maybe_turn {
                            let outcome = if cancelled {
                                TurnOutcome::Cancelled
                            } else if let Some(err_obj) = resp.get("error") {
                                if turn.tracker.saw_meaningful_output {
                                    process_state.lock().await.unverified_resumed_sid = None;
                                }
                                let (code, message) = format_jsonrpc_error(err_obj);
                                log::warn!(
                                    "OpenCode ACP turn error (turn={}, code={code})",
                                    turn.turn_id
                                );
                                TurnOutcome::Error {
                                    code,
                                    message,
                                    recoverable: true,
                                }
                            } else {
                                process_state.lock().await.unverified_resumed_sid = None;
                                let usage = resp
                                    .get("result")
                                    .and_then(|r| r.get("usage"))
                                    .map(|u| TurnUsage {
                                        input_tokens: u
                                            .get("inputTokens")
                                            .or_else(|| u.get("input_tokens"))
                                            .and_then(|v| v.as_u64()),
                                        output_tokens: u
                                            .get("outputTokens")
                                            .or_else(|| u.get("output_tokens"))
                                            .and_then(|v| v.as_u64()),
                                        cost_usd: None,
                                    });
                                TurnOutcome::Complete {
                                    usage,
                                    silent_failure_hint: turn.tracker.silent_failure_message(),
                                }
                            };

                            let drained_perms: Vec<PendingAcpPermission> = {
                                let mut perms = pending_permissions.lock().await;
                                perms.drain().map(|(_, p)| p).collect()
                            };
                            for perm in drained_perms {
                                let cancel_resp = serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": perm.rpc_id,
                                    "result": { "outcome": { "outcome": "cancelled" } }
                                });
                                let _ = stdin_tx.send(cancel_resp.to_string());
                            }

                            clear_turn_cancel_flag(&active_turn_cancelled, &turn_cancelled).await;
                            turn_busy.store(false, Ordering::SeqCst);
                            turn_done_notify.notify_waiters();

                            if let Some(tx) = turn.completion_tx.take() {
                                let _ = tx.send(outcome);
                            }
                        }
                        break;
                    }
                    Err(_) => {
                        let maybe_turn = {
                            let mut guard = active_turn_store.lock().await;
                            if guard.as_ref().map(|t| t.turn_id.as_str()) == Some(turn_id.as_str())
                            {
                                guard.take()
                            } else {
                                None
                            }
                        };
                        if let Some(mut turn) = maybe_turn {
                            pending_permissions.lock().await.clear();
                            clear_turn_cancel_flag(&active_turn_cancelled, &turn_cancelled).await;
                            turn_busy.store(false, Ordering::SeqCst);
                            turn_done_notify.notify_waiters();
                            let outcome = if is_cancelled() {
                                TurnOutcome::Cancelled
                            } else {
                                let mut stderr_tail = {
                                    let tail_arc = process_state.lock().await.stderr_tail.clone();
                                    let tail = tail_arc.lock().await.clone();
                                    tail
                                };
                                if stderr_tail.is_empty() {
                                    tokio::time::sleep(Duration::from_millis(25)).await;
                                    let tail_arc = process_state.lock().await.stderr_tail.clone();
                                    stderr_tail = tail_arc.lock().await.clone();
                                }
                                let message = if stderr_tail.is_empty() {
                                    "OpenCode ACP closed before responding to prompt".to_string()
                                } else {
                                    format!("OpenCode ACP exited with error: {stderr_tail}")
                                };
                                TurnOutcome::Error {
                                    code: "ACP_ENDED".to_string(),
                                    message,
                                    recoverable: true,
                                }
                            };
                            if let Some(tx) = turn.completion_tx.take() {
                                let _ = tx.send(outcome);
                            }
                        }
                        break;
                    }
                }
            }
        });

        Ok(())
    }

    async fn cancel_turn(&self) -> Result<(), CommandError> {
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

        let drained_perms: Vec<PendingAcpPermission> = {
            let mut perms = self.pending_permissions.lock().await;
            perms.drain().map(|(_, p)| p).collect()
        };

        if let Some(tx) = &stdin_tx {
            for perm in drained_perms {
                let resp = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": perm.rpc_id,
                    "result": { "outcome": { "outcome": "cancelled" } }
                });
                let _ = tx.send(resp.to_string());
            }

            if let Some(sid) = acp_sid {
                let cancel_notif = serde_json::json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": sid }
                });
                let _ = tx.send(cancel_notif.to_string());
            }
        }

        // If a turn is stuck inside `ensure_connected` handshake (`turn_busy && active_turn.is_none()`),
        // tear down the child and clear `pending_rpcs` immediately so handshake RPCs unblock.
        if self.turn_busy.load(Ordering::SeqCst) && self.active_turn.lock().await.is_none() {
            self.teardown_process().await;
        }

        // Enforce a 3s timeout after `session/cancel` so a hung ACP process can never
        // deadlock `active_turns_by_vault`.
        if self.turn_busy.load(Ordering::SeqCst) {
            let deadline = tokio::time::Instant::now() + OPENCODE_CANCEL_TIMEOUT;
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

        if let Some(mut turn) = self.active_turn.lock().await.take() {
            log::warn!(
                "OpenCode ACP did not finish within {}s after session/cancel (turn={}); forcing cancellation",
                OPENCODE_CANCEL_TIMEOUT.as_secs(),
                turn.turn_id
            );
            if let Some(rpc_id) = turn.prompt_rpc_id.take() {
                self.pending_rpcs.lock().await.remove(&rpc_id);
            }
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn.cancelled).await;
            self.turn_busy.store(false, Ordering::SeqCst);
            self.turn_done_notify.notify_waiters();
            if let Some(tx) = turn.completion_tx.take() {
                let _ = tx.send(TurnOutcome::Cancelled);
            }
            self.teardown_process().await;
        } else if self.turn_busy.load(Ordering::SeqCst) {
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
            let outcome = if approved {
                let option_id = perm
                    .allow_option_id
                    .unwrap_or_else(|| "allow_once".to_string());
                serde_json::json!({ "outcome": "selected", "optionId": option_id })
            } else if let Some(reject_id) = perm.reject_option_id {
                serde_json::json!({ "outcome": "selected", "optionId": reject_id })
            } else {
                serde_json::json!({ "outcome": "cancelled" })
            };
            let resp = serde_json::json!({
                "jsonrpc": "2.0",
                "id": perm.rpc_id,
                "result": { "outcome": outcome }
            });
            let _ = tx.send(resp.to_string());
        }
        Ok(())
    }

    async fn shutdown(&self) -> Result<(), CommandError> {
        self.closed.store(true, Ordering::SeqCst);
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
        let drained_perms: Vec<PendingAcpPermission> = {
            let mut perms = self.pending_permissions.lock().await;
            perms.drain().map(|(_, p)| p).collect()
        };
        if let Some(tx) = &stdin_tx {
            for perm in drained_perms {
                let resp = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": perm.rpc_id,
                    "result": { "outcome": { "outcome": "cancelled" } }
                });
                let _ = tx.send(resp.to_string());
            }
            if let Some(sid) = acp_sid {
                let cancel_notif = serde_json::json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": sid }
                });
                let _ = tx.send(cancel_notif.to_string());
            }
        }

        self.pending_rpcs.lock().await.clear();
        if let Some(mut turn) = self.active_turn.lock().await.take() {
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn.cancelled).await;
            self.turn_busy.store(false, Ordering::SeqCst);
            self.turn_done_notify.notify_waiters();
            if let Some(tx) = turn.completion_tx.take() {
                let _ = tx.send(TurnOutcome::Cancelled);
            }
        } else {
            self.turn_busy.store(false, Ordering::SeqCst);
            self.turn_done_notify.notify_waiters();
        }
        let child_opt = {
            let mut proc = self.process.lock().await;
            proc.stdin_tx = None;
            proc.acp_session_id = None;
            proc.unverified_resumed_sid = None;
            proc.reader_alive = false;
            proc.child.take()
        };
        if let Some(mut child) = child_opt {
            terminate_child_process_group(&mut child).await;
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 4. Tivano CLI Adapter (`tivano agent run --json`)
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

struct TivanoSessionHandle {
    session_id: String,
    vault_root: PathBuf,
    executable: PathBuf,
    permission_mode: AgentPermissionMode,
    model: Arc<Mutex<Option<String>>>,
    model_generation: Arc<AtomicU64>,
    external_session_id: Arc<Mutex<Option<String>>>,
    capabilities_cache: Arc<Mutex<HashMap<PathBuf, TivanoCapabilities>>>,
    active_child: Arc<Mutex<Option<Child>>>,
    active_turn_cancelled: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    active_event_channel: Arc<Mutex<Option<Channel<UnifiedAgentEvent>>>>,
    pending_session_cleared_reason: Arc<Mutex<Option<String>>>,
    /// Set for the whole life of a turn's reader task; a second turn is refused until it clears.
    turn_busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

async fn probe_tivano_models_envelope(
    executable: &Path,
    joined_path: &str,
) -> Result<(Vec<ProviderModelInfo>, TivanoCapabilities), ()> {
    let mut cmd = Command::new(executable);
    cmd.env("PATH", joined_path)
        .args(["agent", "models", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let output = tokio::time::timeout(TIVANO_PROBE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;

    if !output.status.success() {
        return Err(());
    }

    let stdout = std::str::from_utf8(&output.stdout).map_err(|_| ())?;
    parse_tivano_models_envelope(stdout).map_err(|_| ())
}

impl TivanoSessionHandle {
    async fn resolve_capabilities(&self, joined_path: &str) -> TivanoCapabilities {
        if let Some(caps) = self
            .capabilities_cache
            .lock()
            .await
            .get(&self.executable)
            .copied()
        {
            return caps;
        }
        if let Ok((_, caps)) = probe_tivano_models_envelope(&self.executable, joined_path).await {
            self.capabilities_cache
                .lock()
                .await
                .insert(self.executable.clone(), caps);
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
        Ok(Arc::new(TivanoSessionHandle {
            session_id,
            vault_root,
            executable,
            permission_mode: config.permission_mode,
            model: Arc::new(Mutex::new(normalize_optional_string(config.model))),
            model_generation: Arc::new(AtomicU64::new(0)),
            external_session_id: Arc::new(Mutex::new(normalize_optional_string(
                config.resume_session_id,
            ))),
            capabilities_cache: self.capabilities_cache.clone(),
            active_child: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            active_event_channel: Arc::new(Mutex::new(None)),
            pending_session_cleared_reason: Arc::new(Mutex::new(None)),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        }))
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
    let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match kind {
        "session" => {
            if let Some(sid) = val
                .get("session")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                captured_session = Some(TivanoSessionEvent {
                    session_id: sid.to_string(),
                    resumed: val.get("resumed").and_then(|v| v.as_bool()),
                });
            }
        }
        "text" => {
            if let Some(delta) = val.get("delta").and_then(|v| v.as_str()) {
                if !delta.is_empty() {
                    events.push(UnifiedAgentEvent::TextDelta {
                        turn_id: turn_id.to_string(),
                        text: delta.to_string(),
                    });
                }
            }
        }
        "thinking" => {
            if let Some(delta) = val.get("delta").and_then(|v| v.as_str()) {
                if !delta.is_empty() {
                    events.push(UnifiedAgentEvent::ThinkingDelta {
                        turn_id: turn_id.to_string(),
                        text: delta.to_string(),
                    });
                }
            }
        }
        "tool_start" => {
            let call_id = val
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("call")
                .to_string();
            let tool_name = val
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let input_preview = match val.get("input").filter(|v| !v.is_null()) {
                Some(v) => {
                    let s = v
                        .as_str()
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| v.to_string());
                    s.chars().take(200).collect()
                }
                None => String::new(),
            };
            events.push(UnifiedAgentEvent::ToolCallStart {
                turn_id: turn_id.to_string(),
                call_id,
                tool_name,
                input_preview,
            });
        }
        "tool_end" => {
            let call_id = val
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("call")
                .to_string();
            let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let summary = extract_json_summary(val.get("summary"))
                .or_else(|| extract_json_summary(val.get("error")))
                .or_else(|| extract_json_summary(val.get("message")));
            events.push(UnifiedAgentEvent::ToolCallEnd {
                turn_id: turn_id.to_string(),
                call_id,
                ok,
                summary,
            });
        }
        "file" => {
            if let Some(path) = val
                .get("path")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                events.push(UnifiedAgentEvent::FileTouched {
                    turn_id: turn_id.to_string(),
                    path: path.to_string(),
                    kind: "write".to_string(),
                });
            }
        }
        "done" => {
            events.push(UnifiedAgentEvent::TurnComplete {
                turn_id: turn_id.to_string(),
                usage: None,
            });
        }
        "error" => {
            let raw_code = val
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("internal");
            let message = if raw_code == "app_unavailable" {
                TIVANO_APP_UNAVAILABLE_HINT.to_string()
            } else {
                val.get("message")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Tivano CLI error")
                    .to_string()
            };
            let code = match raw_code {
                "app_unavailable" => "TIVANO_APP_UNAVAILABLE".to_string(),
                "model_unavailable" => "TIVANO_MODEL_UNAVAILABLE".to_string(),
                "session_expired" => "TIVANO_SESSION_EXPIRED".to_string(),
                "bad_request" => "TIVANO_BAD_REQUEST".to_string(),
                "internal" => "TIVANO_INTERNAL".to_string(),
                other => format!("TIVANO_{}", other.to_ascii_uppercase()),
            };
            events.push(UnifiedAgentEvent::TurnError {
                turn_id: turn_id.to_string(),
                code,
                message,
                recoverable: true,
            });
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
    let mut cmd = Command::new(exe);
    cmd.current_dir(vault_root)
        .env("PATH", path_env)
        .args(["agent", "run", "--json", "--cwd"])
        .arg(vault_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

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
            cmd.arg("--add-dir")
                .arg(filesystem_root_for_path(vault_root));
        }
        if capabilities.allow_shell {
            cmd.arg("--allow-shell");
        }
    }
    cmd
}

#[async_trait]
impl AgentSessionHandle for TivanoSessionHandle {
    fn session_id(&self) -> &str {
        &self.session_id
    }
    fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    async fn set_model(&self, model: Option<String>) -> Result<(), CommandError> {
        let normalized = normalize_optional_string(model);
        let changed = {
            let mut guard = self.model.lock().await;
            if *guard != normalized {
                *guard = normalized;
                self.model_generation.fetch_add(1, Ordering::SeqCst);
                true
            } else {
                false
            }
        };
        if changed {
            let had_session = self.external_session_id.lock().await.take().is_some();
            if had_session {
                let reason = Some("model_changed".to_string());
                if let Some(ch) = self.active_event_channel.lock().await.as_ref() {
                    let _ = ch.send(UnifiedAgentEvent::ExternalSessionCleared {
                        session_id: self.session_id.clone(),
                        provider_id: "tivano".to_string(),
                        reason,
                    });
                    *self.pending_session_cleared_reason.lock().await = None;
                } else {
                    *self.pending_session_cleared_reason.lock().await = reason;
                }
            }
        }
        Ok(())
    }

    async fn send_turn(
        &self,
        turn_id: String,
        prompt: String,
        context: Vec<AgentContextItem>,
        handoff: Option<String>,
        fallback_handoff: Option<String>,
        surface: Option<String>,
        on_event: Channel<UnifiedAgentEvent>,
        completion_tx: oneshot::Sender<TurnOutcome>,
    ) -> Result<(), CommandError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }
        if self.turn_busy.swap(true, Ordering::SeqCst) {
            return Err(CommandError::new(
                "TURN_IN_PROGRESS",
                "A Tivano turn is still running in this session",
            ));
        }
        if self.closed.load(Ordering::SeqCst) {
            self.turn_busy.store(false, Ordering::SeqCst);
            return Err(CommandError::new(
                "SESSION_CLOSED",
                "Agent session has been stopped",
            ));
        }

        if let Some(reason) = self.pending_session_cleared_reason.lock().await.take() {
            let _ = on_event.send(UnifiedAgentEvent::ExternalSessionCleared {
                session_id: self.session_id.clone(),
                provider_id: "tivano".to_string(),
                reason: Some(reason),
            });
        }

        let turn_cancelled = Arc::new(AtomicBool::new(false));
        *self.active_turn_cancelled.lock().await = Some(turn_cancelled.clone());
        *self.active_event_channel.lock().await = Some(on_event.clone());

        let joined_path = build_joined_path_env().await;
        let caps = self.resolve_capabilities(&joined_path).await;
        if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
            *self.active_event_channel.lock().await = None;
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
            self.turn_busy.store(false, Ordering::SeqCst);
            let _ = completion_tx.send(TurnOutcome::Cancelled);
            return Ok(());
        }
        if let Err((code, msg)) = check_tivano_permission_capabilities(self.permission_mode, caps) {
            *self.active_event_channel.lock().await = None;
            clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
            self.turn_busy.store(false, Ordering::SeqCst);
            let _ = completion_tx.send(TurnOutcome::Error {
                code: code.to_string(),
                message: msg.to_string(),
                recoverable: true,
            });
            return Ok(());
        }

        let session_instructions =
            build_beread_instructions(&self.vault_root, None, self.permission_mode);
        let used_resume = self.external_session_id.lock().await.clone();
        let (model, turn_model_gen) = {
            let guard = self.model.lock().await;
            (
                normalize_optional_string(guard.clone()),
                self.model_generation.load(Ordering::SeqCst),
            )
        };

        let base_prompt = format_turn_prompt(&prompt, &context, handoff.as_deref());
        let full_prompt = apply_turn_instructions(
            &self.vault_root,
            surface.as_deref(),
            self.permission_mode,
            !caps.system_prompt && used_resume.is_none(),
            &base_prompt,
        );

        let mut cmd = build_tivano_command(
            &self.executable,
            &self.vault_root,
            &joined_path,
            model.as_deref(),
            used_resume.as_deref(),
            caps,
            self.permission_mode,
            &session_instructions,
        );

        let mut child = match spawn_with_process_group(&mut cmd) {
            Ok(c) => c,
            Err(e) => {
                *self.active_event_channel.lock().await = None;
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                self.turn_busy.store(false, Ordering::SeqCst);
                return Err(e);
            }
        };
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr_handle = spawn_stderr_drain(child.stderr.take());
        {
            let mut child_guard = self.active_child.lock().await;
            if turn_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
                drop(child_guard);
                drop(stdin);
                interrupt_child_process_group(&mut child).await;
                *self.active_event_channel.lock().await = None;
                clear_turn_cancel_flag(&self.active_turn_cancelled, &turn_cancelled).await;
                self.turn_busy.store(false, Ordering::SeqCst);
                let _ = completion_tx.send(TurnOutcome::Cancelled);
                return Ok(());
            }
            *child_guard = Some(child);
        }

        if let Some(mut child_stdin) = stdin {
            let prompt_bytes = full_prompt.into_bytes();
            tokio::spawn(async move {
                let _ = child_stdin.write_all(&prompt_bytes).await;
                let _ = child_stdin.shutdown().await;
            });
        }

        let session_id = self.session_id.clone();
        let active_child = self.active_child.clone();
        let active_turn_cancelled = self.active_turn_cancelled.clone();
        let active_event_channel = self.active_event_channel.clone();
        let ext_sid_store = self.external_session_id.clone();
        let model_generation = self.model_generation.clone();
        let turn_busy = self.turn_busy.clone();
        let closed = self.closed.clone();
        let executable = self.executable.clone();
        let vault_root = self.vault_root.clone();
        let permission_mode = self.permission_mode;

        tokio::spawn(async move {
            let mut completion_tx = Some(completion_tx);
            let mut attempt_stdout = stdout;
            let mut attempt_stderr = stderr_handle;
            let mut attempt_used_resume = used_resume;
            let mut retried_without_resume = false;
            let is_cancelled = || {
                turn_cancelled.load(Ordering::SeqCst) || closed.load(Ordering::SeqCst)
            };

            loop {
                let mut saw_complete = false;
                let mut complete_usage: Option<TurnUsage> = None;
                let mut stream_error: Option<(String, String, bool)> = None;
                let mut tracker = TurnStreamTracker::default();
                let mut held_lines = None;

                if let Some(out) = attempt_stdout.take() {
                    let mut lines = BufReader::new(out).lines();
                    let mut coalescer = DeltaCoalescer::default();
                    while let Some(line) =
                        read_next_line_with_coalescer(&mut lines, &mut coalescer, &on_event).await
                    {
                        let (events, sess_ev) = parse_tivano_stream_line_ext(&line, &turn_id);
                        if let Some(sess) = sess_ev {
                            let force_emit = sess.resumed == Some(false)
                                || attempt_used_resume.as_deref()
                                    != Some(sess.session_id.as_str());
                            bind_external_session_id_guarded(
                                &ext_sid_store,
                                &session_id,
                                "tivano",
                                Some(sess.session_id),
                                force_emit,
                                Some((model_generation.as_ref(), turn_model_gen)),
                                &on_event,
                                Some(&mut coalescer),
                            )
                            .await;
                        }
                        for ev in events {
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
                                    log::warn!("Tivano turn error (turn={turn_id}, code={code})");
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
                    coalescer.flush(&on_event);
                    held_lines = Some(lines);
                }

                let child_exit = if let Some(mut c) = active_child.lock().await.take() {
                    reap_tivano_child(&mut c, TIVANO_POST_TERMINAL_TIMEOUT, &is_cancelled).await
                } else if is_cancelled() {
                    TivanoChildExit::Cancelled
                } else {
                    TivanoChildExit::Exited(false)
                };
                drop(held_lines);
                let ok = matches!(child_exit, TivanoChildExit::Exited(true));
                let exit_timed_out = matches!(child_exit, TivanoChildExit::TimedOut);
                if exit_timed_out {
                    log::warn!(
                        "Tivano process did not exit within the post-terminal grace period; terminated (turn={turn_id}, done={saw_complete})"
                    );
                }
                let (stderr_tail, stderr_timed_out) =
                    collect_tivano_stderr(&mut attempt_stderr, TIVANO_POST_TERMINAL_TIMEOUT).await;
                if stderr_timed_out {
                    log::warn!(
                        "Tivano stderr did not close within the post-terminal grace period; stopped waiting (turn={turn_id}, done={saw_complete})"
                    );
                }
                let cancelled =
                    is_cancelled() || matches!(child_exit, TivanoChildExit::Cancelled);

                let failed_code_msg: Option<(String, String, bool)> = if let Some(err) = stream_error
                {
                    Some(err)
                } else if saw_complete && !ok && !exit_timed_out {
                    let msg = if stderr_tail.is_empty() {
                        "Tivano exited with a failure status after finishing the turn".to_string()
                    } else {
                        format!("Tivano exited with error: {stderr_tail}")
                    };
                    Some(("PROCESS_EXITED".to_string(), msg, true))
                } else if !saw_complete {
                    let msg = if exit_timed_out {
                        "Tivano process did not exit after closing its output stream; the process was stopped".to_string()
                    } else if stderr_tail.is_empty() {
                        "Tivano process exited before turn completion".to_string()
                    } else {
                        format!("Tivano exited with error: {stderr_tail}")
                    };
                    Some(("PROCESS_EXITED".to_string(), msg, true))
                } else {
                    None
                };

                if !cancelled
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
                                "tivano",
                                Some("resume_failed_retrying".to_string()),
                                &on_event,
                            )
                            .await;
                            if !is_cancelled() {
                                let retry_handoff =
                                    resolve_handoff(handoff.as_deref(), fallback_handoff.as_deref());
                                let retry_body =
                                    format_turn_prompt(&prompt, &context, retry_handoff);
                                let retry_prompt = apply_turn_instructions(
                                    &vault_root,
                                    surface.as_deref(),
                                    permission_mode,
                                    !caps.system_prompt,
                                    &retry_body,
                                );
                                let mut retry_cmd = build_tivano_command(
                                    &executable,
                                    &vault_root,
                                    &joined_path,
                                    model.as_deref(),
                                    None,
                                    caps,
                                    permission_mode,
                                    &session_instructions,
                                );
                                match spawn_with_process_group(&mut retry_cmd) {
                                    Ok(mut retry_child) => {
                                        let retry_stdin = retry_child.stdin.take();
                                        let mut child_guard = active_child.lock().await;
                                        if is_cancelled() {
                                            drop(child_guard);
                                            drop(retry_stdin);
                                            interrupt_child_process_group(&mut retry_child).await;
                                        } else {
                                            attempt_stdout = retry_child.stdout.take();
                                            attempt_stderr =
                                                spawn_stderr_drain(retry_child.stderr.take());
                                            *child_guard = Some(retry_child);
                                            drop(child_guard);
                                            if let Some(mut stdin_writer) = retry_stdin {
                                                let bytes = retry_prompt.into_bytes();
                                                tokio::spawn(async move {
                                                    let _ = stdin_writer.write_all(&bytes).await;
                                                    let _ = stdin_writer.shutdown().await;
                                                });
                                            }
                                            continue;
                                        }
                                    }
                                    Err(err) => {
                                        *active_event_channel.lock().await = None;
                                        clear_turn_cancel_flag(
                                            &active_turn_cancelled,
                                            &turn_cancelled,
                                        )
                                        .await;
                                        turn_busy.store(false, Ordering::SeqCst);
                                        if let Some(tx) = completion_tx.take() {
                                            let _ = tx.send(TurnOutcome::Error {
                                                code: err.code,
                                                message: err.message,
                                                recoverable: true,
                                            });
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
                            "Tivano process exited before turn completion (turn={turn_id}, code=PROCESS_EXITED)"
                        );
                    }
                    TurnOutcome::Error {
                        code,
                        message,
                        recoverable,
                    }
                } else {
                    TurnOutcome::Complete {
                        usage: complete_usage,
                        silent_failure_hint: tracker.silent_failure_message(),
                    }
                };

                *active_event_channel.lock().await = None;
                clear_turn_cancel_flag(&active_turn_cancelled, &turn_cancelled).await;
                turn_busy.store(false, Ordering::SeqCst);
                if let Some(tx) = completion_tx.take() {
                    let _ = tx.send(outcome);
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
        if let Some(mut child) = self.active_child.lock().await.take() {
            interrupt_child_process_group(&mut child).await;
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
// Bridge State & Tauri Commands
// ---------------------------------------------------------------------------

pub struct AgentBridgeState {
    adapters: Vec<Arc<dyn AgentAdapter>>,
    sessions: Mutex<HashMap<String, Arc<dyn AgentSessionHandle>>>,
    active_turns_by_vault: Arc<Mutex<HashMap<PathBuf, String>>>,
}

impl Default for AgentBridgeState {
    fn default() -> Self {
        Self {
            adapters: vec![
                Arc::new(ClaudeCodeAdapter),
                Arc::new(CodexAdapter),
                Arc::new(OpenCodeAdapter),
                Arc::new(TivanoAdapter::default()),
            ],
            sessions: Mutex::new(HashMap::new()),
            active_turns_by_vault: Arc::new(Mutex::new(HashMap::new())),
        }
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

#[tauri::command]
pub async fn probe_agent_providers(
    state: State<'_, AgentBridgeState>,
) -> Result<Vec<ProviderInfo>, CommandError> {
    let _ = resolve_user_path_dirs().await;

    let mut handles = Vec::with_capacity(state.adapters.len());
    for adapter in state.adapters.iter().cloned() {
        handles.push(tokio::spawn(async move {
            let found = find_adapter_executable(adapter.as_ref(), None).await;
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
            let capabilities = adapter.capabilities_for_executable(found.as_deref()).await;
            ProviderInfo {
                id: adapter.id().to_string(),
                display_name: adapter.display_name().to_string(),
                available,
                executable_path,
                capabilities,
                models,
            }
        }));
    }

    let mut results = Vec::with_capacity(handles.len());
    for handle in handles {
        if let Ok(info) = handle.await {
            results.push(info);
        }
    }
    let available_ids: Vec<&str> = results
        .iter()
        .filter(|p| p.available)
        .map(|p| p.id.as_str())
        .collect();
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

    let vault_root = match &config.vault_path {
        Some(p) => std::fs::canonicalize(p).map_err(|e| {
            log::warn!("start_agent_session failed: invalid vault path: {e}");
            CommandError::io("Invalid vault path for agent session", e)
        })?,
        None => vault.get_root().map_err(|err| {
            log::warn!("start_agent_session failed: {err}");
            err
        })?,
    };

    let executable = find_adapter_executable(
        adapter.as_ref(),
        config.executable_override.as_deref(),
    )
    .await
    .ok_or_else(|| {
        log::warn!(
            "start_agent_session failed: executable '{}' not found for provider '{}'",
            adapter.binary_name(),
            adapter.id()
        );
        CommandError::new(
            "EXECUTABLE_NOT_FOUND",
            format!(
                "Could not locate '{}' CLI in PATH; please install it or specify a custom path",
                adapter.binary_name()
            ),
        )
    })?;

    let session_id = Uuid::new_v4().to_string();
    let model = normalize_optional_string(config.model.clone());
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
    if let Err(err) = pre_snap_result {
        let mut active = state.active_turns_by_vault.lock().await;
        if active.get(&vault_key).map(String::as_str) == Some(turn_id.as_str()) {
            active.remove(&vault_key);
        }
        log::error!("Pre-turn snapshot failed (session={session_id}, turn={turn_id}): {err}");
        return Err(err);
    }

    let coord_on_event = on_event.clone();
    let normalized_surface = normalize_optional_string(surface);
    register_turn_attributed_writes(&turn_id);
    let (done_tx, done_rx) = oneshot::channel::<TurnOutcome>();
    if let Err(err) = handle
        .send_turn(
            turn_id.clone(),
            prompt,
            context,
            handoff,
            fallback_handoff,
            normalized_surface,
            on_event,
            done_tx,
        )
        .await
    {
        let _ = drain_turn_attributed_writes(&turn_id);
        let mut active = state.active_turns_by_vault.lock().await;
        if active.get(&vault_key).map(String::as_str) == Some(turn_id.as_str()) {
            active.remove(&vault_key);
        }
        log::error!("Agent send_turn failed (session={session_id}, turn={turn_id}): {err}");
        return Err(err);
    }

    let snap_store = snapshots.inner().clone();
    let active_turns = state.active_turns_by_vault.clone();
    let tid = turn_id.clone();
    let emit_vault_root = handle.vault_root().to_path_buf();
    tokio::spawn(async move {
        let raw_outcome = match done_rx.await {
            Ok(outcome) => outcome,
            Err(_) => TurnOutcome::Error {
                code: "INTERNAL_ERROR".to_string(),
                message: "Agent turn ended unexpectedly without reporting completion".to_string(),
                recoverable: true,
            },
        };

        let touched_paths = drain_turn_attributed_writes(&tid);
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

        {
            let mut active = active_turns.lock().await;
            if active.get(&vault_key).map(String::as_str) == Some(tid.as_str()) {
                active.remove(&vault_key);
            }
        }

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
pub async fn set_agent_session_model(
    session_id: String,
    model: Option<String>,
    state: State<'_, AgentBridgeState>,
) -> Result<(), CommandError> {
    let handle = state
        .sessions
        .lock()
        .await
        .get(&session_id)
        .cloned()
        .ok_or_else(|| {
            log::warn!("set_agent_session_model failed: session not found ({session_id})");
            CommandError::new(
                "SESSION_NOT_FOUND",
                format!("Agent session not found: {session_id}"),
            )
        })?;
    handle.set_model(model).await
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
            provider_id: "opencode".to_string(),
            reason: Some("session/load failed".to_string()),
        };
        let cleared_json =
            serde_json::to_value(&cleared_with_reason).expect("serialize ExternalSessionCleared");
        assert_eq!(cleared_json["type"], "external_session_cleared");
        assert_eq!(cleared_json["sessionId"], "sess_2");
        assert_eq!(cleared_json["providerId"], "opencode");
        assert_eq!(cleared_json["reason"], "session/load failed");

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

        // SessionLaunchConfig defaults permissionMode to full_access and parses both variants
        let cfg_default: SessionLaunchConfig =
            serde_json::from_str(r#"{"providerId":"claude"}"#).unwrap();
        assert_eq!(cfg_default.permission_mode, AgentPermissionMode::FullAccess);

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

        // Claude VaultOnly small prompt -> argv + --permission-mode acceptEdits, no --add-dir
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
        let args_small_vault = collect_args(&cmd_small_vault);
        assert!(args_small_vault
            .windows(2)
            .any(|w| w[0] == "--permission-mode" && w[1] == "acceptEdits"));
        assert!(!args_small_vault.contains(&"bypassPermissions".to_string()));
        assert!(!args_small_vault.contains(&"--add-dir".to_string()));
        assert!(args_small_vault.contains(&"--append-system-prompt".to_string()));
        assert!(args_small_vault.contains(&"--resume".to_string()));
        assert!(args_small_vault.contains(&"short prompt".to_string()));

        // Claude FullAccess small prompt -> --permission-mode bypassPermissions + --add-dir <root>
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
        let args_small_full = collect_args(&cmd_small_full);
        assert!(args_small_full
            .windows(2)
            .any(|w| w[0] == "--permission-mode" && w[1] == "bypassPermissions"));
        assert!(!args_small_full.contains(&"acceptEdits".to_string()));
        assert!(args_small_full
            .windows(2)
            .any(|w| w[0] == "--add-dir" && w[1] == expected_fs_root));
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

        // Codex VaultOnly: both fresh and resume pass -s workspace-write
        let codex_fresh_vault = build_codex_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            AgentPermissionMode::VaultOnly,
            "hi",
        );
        let codex_fresh_vault_args = collect_args(&codex_fresh_vault);
        assert!(codex_fresh_vault_args.contains(&"-s".to_string()));
        assert!(codex_fresh_vault_args.contains(&"workspace-write".to_string()));
        assert!(!codex_fresh_vault_args
            .contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()));

        let codex_resume_vault = build_codex_command(
            exe,
            root,
            "/usr/bin",
            None,
            Some("thr_42"),
            AgentPermissionMode::VaultOnly,
            "continue",
        );
        let codex_resume_vault_args = collect_args(&codex_resume_vault);
        assert!(codex_resume_vault_args.contains(&"resume".to_string()));
        assert!(codex_resume_vault_args.contains(&"thr_42".to_string()));
        assert!(codex_resume_vault_args.contains(&"-s".to_string()));
        assert!(codex_resume_vault_args.contains(&"workspace-write".to_string()));
        assert!(!codex_resume_vault_args
            .contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()));

        // Codex FullAccess: both fresh and resumed pass --dangerously-bypass-approvals-and-sandbox
        let codex_fresh_full = build_codex_command(
            exe,
            root,
            "/usr/bin",
            None,
            None,
            AgentPermissionMode::FullAccess,
            "hi",
        );
        let codex_fresh_full_args = collect_args(&codex_fresh_full);
        assert!(codex_fresh_full_args
            .contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()));
        assert!(!codex_fresh_full_args.contains(&"-s".to_string()));
        assert!(!codex_fresh_full_args.contains(&"workspace-write".to_string()));

        let codex_resume_full = build_codex_command(
            exe,
            root,
            "/usr/bin",
            None,
            Some("thr_42"),
            AgentPermissionMode::FullAccess,
            "continue",
        );
        let codex_resume_full_args = collect_args(&codex_resume_full);
        assert!(codex_resume_full_args.contains(&"resume".to_string()));
        assert!(codex_resume_full_args.contains(&"thr_42".to_string()));
        assert!(codex_resume_full_args
            .contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()));
        assert!(!codex_resume_full_args.contains(&"-s".to_string()));
        assert!(!codex_resume_full_args.contains(&"workspace-write".to_string()));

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

        // OpenCode tool_call_update failed summary from content or title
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
    }

    #[tokio::test]
    async fn tivano_set_model_clears_external_session_id_only_on_change() {
        let adapter = TivanoAdapter::default();
        let handle = TivanoSessionHandle {
            session_id: "s1".to_string(),
            vault_root: PathBuf::from("/tmp/vault"),
            executable: PathBuf::from("/usr/local/bin/tivano"),
            permission_mode: AgentPermissionMode::FullAccess,
            model: Arc::new(Mutex::new(Some("claude/opus".to_string()))),
            model_generation: Arc::new(AtomicU64::new(0)),
            external_session_id: Arc::new(Mutex::new(Some("tv_sid_1".to_string()))),
            capabilities_cache: adapter.capabilities_cache.clone(),
            active_child: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            active_event_channel: Arc::new(Mutex::new(None)),
            pending_session_cleared_reason: Arc::new(Mutex::new(None)),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        };

        // Same normalized model preserves external_session_id.
        handle
            .set_model(Some("  claude/opus  ".to_string()))
            .await
            .unwrap();
        assert_eq!(
            handle.external_session_id.lock().await.as_deref(),
            Some("tv_sid_1")
        );
        assert!(handle.pending_session_cleared_reason.lock().await.is_none());

        // Different model clears external_session_id and queues cleared reason.
        handle
            .set_model(Some("codex/gpt-5".to_string()))
            .await
            .unwrap();
        assert!(handle.external_session_id.lock().await.is_none());
        assert_eq!(
            handle.pending_session_cleared_reason.lock().await.as_deref(),
            Some("model_changed")
        );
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
            reap_tivano_child(&mut exited, Duration::from_secs(1), || false).await,
            TivanoChildExit::Exited(true)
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
            reap_tivano_child(&mut hung, Duration::from_millis(20), || false).await,
            TivanoChildExit::TimedOut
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
            collect_tivano_stderr(&mut drain, Duration::from_millis(20)).await;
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

    #[tokio::test]
    async fn tivano_model_generation_prevents_stale_session_rebind() {
        let adapter = TivanoAdapter::default();
        let handle = TivanoSessionHandle {
            session_id: "s-gen".to_string(),
            vault_root: PathBuf::from("/tmp/vault"),
            executable: PathBuf::from("/usr/local/bin/tivano"),
            permission_mode: AgentPermissionMode::FullAccess,
            model: Arc::new(Mutex::new(Some("claude/opus".to_string()))),
            model_generation: Arc::new(AtomicU64::new(0)),
            external_session_id: Arc::new(Mutex::new(None)),
            capabilities_cache: adapter.capabilities_cache.clone(),
            active_child: Arc::new(Mutex::new(None)),
            active_turn_cancelled: Arc::new(Mutex::new(None)),
            active_event_channel: Arc::new(Mutex::new(None)),
            pending_session_cleared_reason: Arc::new(Mutex::new(None)),
            turn_busy: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
        };

        let gen_at_turn_start = handle.model_generation.load(Ordering::SeqCst);
        // Switching model advances generation while an earlier turn is still in flight.
        handle
            .set_model(Some("codex/gpt-5".to_string()))
            .await
            .unwrap();
        assert_ne!(
            handle.model_generation.load(Ordering::SeqCst),
            gen_at_turn_start
        );

        // Late session event from the stale turn must NOT re-bind external_session_id.
        let stale = try_bind_external_session_id_guarded(
            &handle.external_session_id,
            Some("stale_sid".to_string()),
            true,
            Some((handle.model_generation.as_ref(), gen_at_turn_start)),
        )
        .await;
        assert!(stale.is_none());
        assert!(handle.external_session_id.lock().await.is_none());

        // Session event matching the current generation binds cleanly.
        let cur_gen = handle.model_generation.load(Ordering::SeqCst);
        let fresh = try_bind_external_session_id_guarded(
            &handle.external_session_id,
            Some("fresh_sid".to_string()),
            true,
            Some((handle.model_generation.as_ref(), cur_gen)),
        )
        .await;
        assert_eq!(fresh.as_deref(), Some("fresh_sid"));
        assert_eq!(
            handle.external_session_id.lock().await.as_deref(),
            Some("fresh_sid")
        );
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

        // 3. OpenCode ACP: defers all locations across tool_call + tool_call_update until completed,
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
        register_turn_attributed_writes("t-cancelled-write");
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
        let attributed = drain_turn_attributed_writes("t-cancelled-write");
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
}
