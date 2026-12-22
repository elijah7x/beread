# Tivano CLI Bridge Contract

BeRead integrates with local AI agents behind a provider-neutral `AgentAdapter`
trait (`src-tauri/src/agent_bridge.rs`). Alongside Claude Code (CLI), Codex
(CLI), Agy (CLI), pi (CLI), and DSH (CLI), the `tivano` adapter drives the
Tivano CLI as a per-turn subprocess
that streams NDJSON events over `stdout` and edits files directly inside the
vault on disk. BeRead's existing pre-turn snapshot and post-turn diff pipeline
handles change review and revert unchanged.

---

## 1. Binary Lookup

When probing or starting a `tivano` session, BeRead locates the CLI binary in
order:

1. Explicit `executableOverride` in `SessionLaunchConfig` (if provided and the
   path points to an existing file).
2. `tivano` on the user's resolved login-shell `$PATH`.
3. Fallback absolute path on macOS:
   `/Applications/Tivano.app/Contents/Helpers/tivano-control` (if the file
   exists).

---

## 2. Model Discovery (`probe_agent_providers`)

Command:

```text
<exe> agent models --json
```

- Timeout: **15 seconds** (allows cold Tivano app launch).
- Probing runs concurrently with all other registered providers so discovery
  latency does not accumulate.
- On success, the CLI prints **one JSON object** to `stdout` and exits `0`:

```json
{
  "version": 1,
  "capabilities": {
    "systemPrompt": true,
    "strictSession": true,
    "addDir": true,
    "allowShell": true
  },
  "models": [
    {
      "id": "claude/opus",
      "label": "Claude Opus",
      "providerName": "Claude Code",
      "isDefault": true
    }
  ]
}
```

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `version` | integer | Yes | Schema version (`1`). |
| `capabilities` | object | No | Optional CLI protocol feature flags (defaults to `{ "systemPrompt": false, "strictSession": false, "addDir": false, "allowShell": false }` for older versions such as Tivano 3.0.26). |
| `capabilities.systemPrompt` | boolean | No | When `true`, CLI accepts `--system-prompt <instructions>` on `agent run`. |
| `capabilities.strictSession` | boolean | No | When `true`, CLI accepts `--strict-session` alongside `--session <sid>` to fail with `session_expired` instead of silently starting a new session. |
| `capabilities.addDir` | boolean | No | When `true`, CLI accepts `--add-dir <path>` on `agent run` to allow access to paths outside `--cwd`. |
| `capabilities.allowShell` | boolean | No | When `true`, CLI accepts `--allow-shell` on `agent run` to permit shell/terminal command execution. |
| `models` | array | Yes | Available model descriptors. |
| `models[].id` | string | Yes | Opaque model identifier passed back via `--model`. |
| `models[].label` | string | Yes | Display label for UI selection. |
| `models[].providerName` | string \| null | No | Optional upstream provider label (e.g., `"Claude Code"`). |
| `models[].isDefault` | boolean | No | Whether this model is the default choice (`false` if omitted). |

**Availability & capability caching rule:** A non-zero exit code, timeout, or
unparsable JSON marks the `tivano` provider `available: false` (for example,
older Tivano versions without the `agent` subcommand). Capabilities parsed
during `probe_agent_providers` are cached per executable on `TivanoAdapter` /
`TivanoProtocol`. If a session created via `start_agent_session` runs a turn
before `probe_agent_providers` has populated the cache for its executable (for
example, when starting a session directly or using `executableOverride`), it
lazily probes `<exe> agent models --json` with the same 15-second timeout and
caches the parsed `capabilities` before falling back to all-`false` defaults.

---

## 3. Running a Turn (`send_turn`)

Command:

```text
<exe> agent run --json --cwd <vault_root> [--model <id>] [--session <sid>] [--strict-session] [--system-prompt <instructions>] [--add-dir <fs_root>] [--allow-shell]
```

- **Working directory**: Both process `cwd` and `--cwd` are set to the
  canonicalized `<vault_root>`.
- **Workspace instructions (dual-version support)**:
  - When `capabilities.systemPrompt` is `true`, BeRead passes concise
    provider-neutral workspace instructions via `--system-prompt <instructions>`.
  - Otherwise (e.g. Tivano 3.0.26), BeRead prepends
    `<beread_instructions>...</beread_instructions>` to the `stdin` prompt on
    the first turn of any non-resumed session and on a resume fallback retry.
- **Prompt delivery**: The full prompt (already wrapped with
  `<beread_context>` by `format_context_prompt`, plus optional
  `<beread_handoff>` and fallback `<beread_instructions>`) is written to
  `stdin`, and `stdin` is immediately closed (EOF).
- **App lifecycle**: If the Tivano desktop app is not running, the Tivano CLI
  launches it hidden and waits internally. BeRead performs no app-launch
  management and imposes no extra first-event stall timeout.
- **Session resume & strict mode**: When the CLI emits a `session` event,
  BeRead remembers the `session` ID and passes `--session <sid>` on subsequent
  turns in the same BeRead session. When `capabilities.strictSession` is `true`,
  BeRead also passes `--strict-session` while resuming. If a resumed turn fails
  before meaningful output with a retryable resume error (such as
  `session_expired` / `TIVANO_SESSION_EXPIRED` or process exit before output)
  and was not cancelled by the user, BeRead clears the stored session ID and
  performs a 1-shot retry without `--session` using the handoff/fallback handoff
  and fresh workspace instructions. BeRead never wipes `externalSessionId` on
  user cancellation, non-resume errors (`app_unavailable`, `model_unavailable`),
  or errors after meaningful output. If the CLI emits `session` with
  `resumed: false` or a different session ID than requested, BeRead updates the
  stored ID and emits `external_session_bound`.
- **Model switch**: Model selection is bound at session launch via
  `start_agent_session` (`SessionLaunchConfig.model`, choosing from models
  discovered by `probe_agent_providers`). Because Tivano binds its external
  session ID to the launched model, switching models drops the stored Tivano
  `externalSessionId` and starts a fresh session via `start_agent_session`
  (with `resumeSessionId: null` and the new `model`), passing `<beread_handoff>`
  on the next turn instead of reusing a stale `--session` from the previous
  model.
- **Permissions (`SessionLaunchConfig.permissionMode`)**:
  - `SessionLaunchConfig.permissionMode` accepts `"full_access"` (default when
    omitted) or `"vault_only"`.
  - In `"full_access"` mode, BeRead passes `--add-dir <fs_root>` (the
    filesystem root ancestor of `<vault_root>`, e.g. `/` on Unix) when
    `capabilities.addDir` is `true`, and passes `--allow-shell` when
    `capabilities.allowShell` is `true`. Workspace instructions also state that
    external file access and shell/git/terminal commands are enabled.
  - In `"vault_only"` mode, BeRead omits both `--add-dir` and `--allow-shell`,
    keeping the agent scoped to `--cwd <vault_root>` with shell commands
    refused, and workspace instructions restrict operations to `<vault_root>`.
  - Older Tivano CLIs that do not advertise both `addDir` and `allowShell`
    report `capabilities.supportsFullAccess: false` during provider probing (so
    the UI disables `"full_access"` and falls back to `"vault_only"`), and
    `send_turn` rejects `"full_access"` turns with `TIVANO_UPGRADE_REQUIRED`
    rather than running silently without external/shell permissions.
  - File edits inside permitted paths are auto-accepted on the Tivano side;
    BeRead advertises `supportsPermissionGate: false` and performs no
    interactive permission gating for this provider.
- **Completion**: The CLI must emit a `done` event and exit `0`. If the process
  exits without emitting `done` (or an explicit `error` event), BeRead emits a
  `turn_error` (`PROCESS_EXITED`) even if the exit status was `0`. After `done`
  or `error`, BeRead stops reading stdout and allows up to 3 seconds for the
  process and stderr to finish. A process that remains running is terminated as
  a process group; a stderr drain that remains open is aborted. An already
  received `done` remains a successful business outcome after this forced
  cleanup, while an explicit `error` remains an error. The final outcome then
  goes to the coordinator so it can emit the terminal event and release the
  vault lock. If a turn finishes as `done` with zero non-empty text, zero
  non-read file touches, zero disk diffs, and at least one failed tool
  (`ok: false`), BeRead surfaces `TOOL_DENIED_OR_ABORTED` using the last failed
  tool summary.

---

## 4. NDJSON Event Schema (`stdout`)

`stdout` is newline-delimited JSON (one JSON object per line).

| Tivano Event JSON | Mapped `UnifiedAgentEvent` | Notes |
| :--- | :--- | :--- |
| `{"type":"session","session":"<sid>","resumed":true\|false}` | `external_session_bound` | `resumed` is optional. Remembered and passed via `--session` on the next turn; emits `external_session_bound` when binding a new ID or when `resumed` is `false`. |
| `{"type":"text","delta":"..."}` | `text_delta` | Empty deltas are skipped. |
| `{"type":"thinking","delta":"..."}` | `thinking_delta` | Empty deltas are skipped. |
| `{"type":"tool_start","id":"...","name":"...","input":<any?>}` | `tool_call_start` | `input` is optional arbitrary JSON; formatted and truncated to 200 chars for `inputPreview`. |
| `{"type":"tool_end","id":"...","ok":true\|false,"summary":"..."}` | `tool_call_end` | Optional `summary` (falling back to `error` or `message`) is extracted into `ToolCallEnd.summary`. |
| `{"type":"file","path":"<abs path>"}` | `file_touched` | Mapped with `kind: "write"`. |
| `{"type":"done"}` | `turn_complete` | `usage` is `null`. Coordinator computes diffs and emits `turn_diffs` before `turn_complete`. Process should exit `0` immediately after. |
| `{"type":"error","code":"...","message":"..."}` | `turn_error` | See Error Codes below. |

---

## 5. Error Codes

| `code` | Mapped `TurnError.code` | User-Facing Message |
| :--- | :--- | :--- |
| `app_unavailable` | `TIVANO_APP_UNAVAILABLE` | Localized hint: `无法连接 Tivano，请确认已安装并能启动 Tivano` |
| `model_unavailable` | `TIVANO_MODEL_UNAVAILABLE` | `message` from event |
| `session_expired` | `TIVANO_SESSION_EXPIRED` | `message` from event (triggers 1-shot fresh retry when resuming before meaningful output) |
| `bad_request` | `TIVANO_BAD_REQUEST` | `message` from event |
| `internal` | `TIVANO_INTERNAL` | `message` from event |
| *(other)* | `TIVANO_<UPPERCASE>` | `message` from event (fallback: `"Tivano CLI error"`) |

---

## 6. Cancellation Semantics

BeRead spawns each turn subprocess in its own Unix process group
(`setpgid(0, 0)`):

1. On `cancel_turn` or `shutdown`, BeRead sends **`SIGINT`** to the child
   process group so the Tivano CLI can interrupt the active turn and exit
   cleanly.
2. If the process has not exited within **2 seconds**, BeRead escalates to
   **`SIGKILL`**.

---

## 7. Forward Compatibility

- **Unknown event types**: Any NDJSON line whose `type` is not listed above is
  silently ignored.
- **Unknown fields**: Extra properties on any NDJSON event object or on the
  `models --json` response are silently ignored.
- **Malformed lines**: Non-JSON or empty lines on `stdout` are ignored without
  aborting the stream.
