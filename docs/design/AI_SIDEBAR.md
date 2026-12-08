# AI 侧边栏与 Agent 协作架构（AI Sidebar）

> **关联文档**：[ARCHITECTURE.md](../ARCHITECTURE.md) · [HTML_BLOCK_EDITING.md](./HTML_BLOCK_EDITING.md)  
> **参考原型**：借鉴 MIT 开源项目 [`YishenTu/claudian`](https://github.com/YishenTu/claudian) 的核心范式——**以当前 Vault 目录作为 Agent 的工作目录（`cwd`），采用 Provider-Neutral 适配器契约把 UI 与具体 Agent CLI/协议彻底解耦。**

---

## 1. 设计目标与工作心智模型

传统 AI 笔记软件把 AI 做成「聊天复制粘贴框」或「绑定单一 API 的黑盒改写按钮」。BeRead 的 AI 侧边栏直接接入用户本地已经安装、配置好模型与工具链的编码/写作 Agent（**Claude Code、Codex、OpenCode** 等）：

1. **Vault 即 Workspace（`cwd`）**：用户打开 Vault 文件夹 `/Users/.../Notes`，Agent 子进程即以该目录作为 `cwd` 启动。Agent 可以原生检索跨文件上下文、读取附件、直接以专业工具编辑磁盘 `.md` 文件。
2. **侧边栏负责指令、上下文与审阅，主画布负责阅读与结果验收**：用户在主画布看到 AI 修改实时落盘后的最终排版（含嵌入式 HTML 卡片），并按块决定 Accept 或 Reject。

---

## 2. Provider-Neutral 适配器契约

为避免 UI 层耦合某个特定 Agent 的命令行参数或 JSON 输出格式，定义前后端统一的 **Provider-Neutral Adapter Contract**。

### 2.1 Rust 后端 `AgentAdapter` Trait

```rust
#[async_trait]
pub trait AgentAdapter: Send + Sync {
    /// 适配器唯一标识与能力声明
    fn id(&self) -> &'static str; // e.g. "claude-code", "codex", "opencode", "acp-custom"
    fn capabilities(&self) -> AdapterCapabilities;

    /// 在指定 Vault cwd 下启动或恢复会话进程
    async fn start_session(
        &self,
        config: SessionLaunchConfig,
        event_tx: tokio::sync::mpsc::Sender<UnifiedAgentEvent>,
    ) -> Result<Box<dyn AgentSessionHandle>, BridgeError>;
}

pub struct AdapterCapabilities {
    pub protocol: TransportProtocol,     // AcpStdio | JsonRpcStdio | CliStreamJson
    pub supports_resume: bool,
    pub supports_permission_gate: bool,
    pub supports_model_switch: bool,
    pub supports_thinking_stream: bool,
}
```

### 2.2 前端规范化流式事件协议（`UnifiedAgentEvent`）

无论底层是 Claude Code 的 `stream-json`、Codex 的 JSONL 事件流还是 OpenCode 的 ACP 事件，Rust `agent_bridge` 统一翻译为以下强类型事件，通过 Tauri 2 `ipc::Channel<UnifiedAgentEvent>` 低延迟推送到前端：

```ts
export type UnifiedAgentEvent =
  | { type: 'session_ready'; sessionId: string; providerId: string; model?: string }
  | { type: 'text_delta'; turnId: string; text: string }
  | { type: 'thinking_delta'; turnId: string; text: string }
  | { type: 'tool_call_start'; turnId: string; callId: string; toolName: string; inputPreview: string }
  | { type: 'tool_call_end'; turnId: string; callId: string; ok: boolean; summary?: string }
  | { type: 'permission_request'; turnId: string; requestId: string; action: 'write_file' | 'run_command' | 'external'; target: string; detail: string }
  | { type: 'file_touched'; turnId: string; path: string; kind: 'read' | 'write' | 'create' | 'delete' }
  | { type: 'turn_complete'; turnId: string; usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number } }
  | { type: 'turn_error'; turnId: string; code: string; message: string; recoverable: boolean };
```

---

## 3. Rust `tokio` 子进程托管与 ACP / JSON-RPC 桥接

```mermaid
sequenceDiagram
    participant UI as "Sidebar UI (TypeScript)"
    participant Bridge as "Rust agent_bridge (tokio)"
    participant Snaps as "Rust snapshots"
    participant Agent as "Agent Subprocess (Claude/Codex/OpenCode)"
    participant Disk as "Vault .md"

    UI->>Bridge: sendTurn(prompt, contextItems)
    Bridge->>Snaps: capturePreTurnBaseline(openFiles & vaultHead)
    Bridge->>Agent: stdin: ACP/JSON-RPC turn_request (含 cwd 与上下文)
    loop 流式执行
        Agent-->>Bridge: stdout NDJSON (thinking / text / tool_call)
        Bridge-->>UI: Tauri Channel: UnifiedAgentEvent
        opt 工具写盘或请求权限
            Agent->>Disk: 修改目标 .md (或请求 permission_request)
        end
    end
    Agent-->>Bridge: turn_complete
    Bridge->>Snaps: computeBlockDiffs(turnId)
    Bridge-->>UI: turn_complete + DiffSummary
```

### 3.1 关键系统工程细节
1. **macOS GUI 应用 `$PATH` 继承问题**：从 Finder / Launchpad 启动的 `.app` 进程默认 `PATH` 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，找不到 Homebrew (`/opt/homebrew/bin`)、nvm、cargo 或 `~/.local/bin` 下的 `claude` / `codex` / `opencode`。
   - **解法**：应用启动或首次探测适配器时，通过用户默认登录 Shell（`zsh -ilc 'echo $PATH'` 缓存一次，并补充常见标准路径 + 用户可覆盖的绝对可执行文件路径设置）解析 CLI 位置。
2. **生命周期与孤儿进程清理**：
   - 使用 `tokio::process::Command` 设置 `kill_on_drop(true)`，并在 macOS 上将子进程纳入独立进程组（`setsid`/`setpgid`）；用户取消 Turn 或关闭 Vault 窗口时先发 `SIGINT`/`SIGTERM` 并在 1.5s 超时后 `SIGKILL` 整组清理，防止僵尸 Node/Python Agent 进程残留占内存。
3. **ACP（Agent Client Protocol）优先策略**：
   - 对原生支持或通过轻量 shim 支持 ACP（JSON-RPC 2.0 over stdio）的 Agent（如 OpenCode、Claude Code ACP、Codex ACP），优先走标准 ACP `session/new`、`session/prompt`、`session/update` 与 `fs/*` / `permission` 回调，减少脆弱的 CLI 终端输出正则解析。
   - 降级适配层：对仅输出 NDJSON 流（如 `claude -p --output-format stream-json`）的模式，提供独立 parser 模块映射到同一套 `UnifiedAgentEvent`。

---

## 4. 上下文注入（Context Injection）

用户在侧边栏输入框可通过 4 种零摩擦方式注入精确上下文，最终由适配器拼装为结构化上下文头随 Prompt 发送（不破坏用户的自然语言指令可读性）：

| 注入方式 | 触发交互 | 注入载荷结构 |
| :--- | :--- | :--- |
| **`@` 文件引用** | 输入 `@` 弹出 Vault 文件模糊搜索列表（支持文件名与 `#标题` 锚点） | `{ kind: 'file', path: 'docs/q3-review.md' }` |
| **当前活动文档** | 随活动标签页动态吸附的文档锚点（可一键取消），供 AI 按需读取全文 | `{ kind: 'active_doc', path, cursorLine }` |
| **选中 Markdown 文本** | 在主画布选中几段文字后按 `Cmd+L`（或点击浮动「Ask AI」） | `{ kind: 'selection', path, startLine, endLine, excerpt }` |
| **点击的 HTML 块** | 点击 HTML 块工具条「让 AI 修改此块」（见 [HTML_BLOCK_EDITING.md](./HTML_BLOCK_EDITING.md)） | `{ kind: 'html_block', path, startLine, endLine, focusedNodeText?, rawHtmlByteLen }` |

### 4.1 透明上下文体验（Transparent Context UX）

1. **动态锚点与显式引用的视觉区分**：动态 `active_doc` 锚点代表当前焦点文档（AI 按需读取全文），随标签页切换自动更新；显式注入的 `selection`、`html_block` 与 `@` 文件引用为固定上下文，在界面上与动态锚点明确区分，并始终展示来源文件名与行号范围（`path:startLine-endLine`）。
2. **阅读面聚光灯胶囊（Spotlight Capsule）**：主画布内联呼出的提问胶囊明确标示正在引用当前活动文档，提交时直接延续当前 Vault 会话并更新 `active_doc` 锚点，不重置对话。
3. **已发送消息上下文标签**：用户消息发出后，气泡内保留紧凑的上下文标签（Context Tags），清晰记录该轮实际携带的文档、选区或 HTML 块来源，确保每轮交互可追溯。

> **工程细节**：注入 `startLine..endLine` 与 `path` 后，Agent 无需盲目全文检索即可用文件工具直达对应行号，显著降低 Token 消耗与误改概率。

---

## 5. Pre-Edit Snapshot 与块级 Diff Accept / Reject 工作流

这是 BeRead 区别于「让 Agent 直接裸改磁盘、改完听天由命」的核心安全网。

### 5.1 Pre-Turn 快照策略
- 在发送 `sendTurn` 前，Rust `snapshots` 对所有打开的文档及 Vault 内刚被修改的文件创建一份快照基准（若单文件未超阈值直接存内容寻址副本至 `.beread/snapshots/<turn_id>/`，或结合 Git HEAD/本地快照缓存）。
- 若 Agent 在执行中修改了之前未打开的文件：通过 ACP 工具拦截或 `watcher` 在首次发现文件变更时关联（或依赖 Turn 前轻量文件指纹索引对小型文本 Vault 做极速增量备份）。

### 5.2 块级 Diff 渲染与局部回滚（Block-Level Accept / Reject）
Turn 结束后（或单个文件变更落盘后），Rust `snapshots::diff` 将 `pre_turn_content` 与 `current_content` 按 **Markdown 逻辑块 + 嵌入式 HTML 块** 对齐切分，生成 `BlockDiff[]`：

- **主画布内联提示**：刚被 AI 修改或新增的 Markdown 段落 / HTML 块左侧显示柔和的垂直提示线（新增绿色系、修改琥珀色系），悬停或点击出现迷你审阅条：**[Accept] [Reject] [View Diff]**。
- **侧边栏汇总条**：列出本轮修改的 N 个文件与 M 个块，支持 **Accept All / Reject All (Revert Turn)**。
- **Reject 的精确实现**：
  - 当用户仅 Reject 某个文件内的第 2 个 HTML 块、同时保留第 1 个块和第 3 段的修改时，后端从 `pre_turn_content` 提取第 2 个块对应的原始字节切片，**仅替换**当前文件中该块的字节区间（走 `fs::surgical` 原子写盘 + 自写抑制），已接受的其余修改完好保留。

---

## 6. 可选低延迟直连 API 微编辑通道（Direct-API Micro-Edit Lane）

完整 Agent CLI（启动子进程 + 加载系统提示词 + 多轮工具调用）通常有 2–8 秒首字/改写延迟，适合「调研 Vault 并生成一篇图文并茂报告」的重任务；但对于轻量级动作（如选中一段话「润色语气」、或点击 HTML 卡片「把这 4 条指标翻成英文」），CLI 链路过重。

因此 BeRead 设计一条**可选、显式区分的辅助快速通道（Direct-API Micro-Edit Lane）**：
- **触发入口**：局部快捷动作（Inline Quick Edit `Cmd+K` / 右键「快速微调」）或侧边栏切换为 `Fast Lane`。
- **实现机制**：由 Rust `agent_bridge::direct_lane` 直接使用 `reqwest` 发起流式 HTTPS 请求至用户配置的 BYOK Endpoint（Anthropic Messages / OpenAI Responses / 本地 Ollama）。密钥存于 macOS Keychain，前端不可见。
- **严格隔离约束**：
  1. Direct Lane **无任何文件系统/Shell 工具权限**，只能接收当前选区或单个 HTML 块源码，流式返回替换后的新片段。
  2. 产出结果同样经过 **Block Diff Accept / Reject** 预览确认后才走 `fs::surgical` 写盘，不与 Agent CLI 混用权限边界。

---

## 7. Vault 级会话管理与持久化契约

### 7.1 Vault 级会话池与跨文档延续
- 会话以 **Vault** 为作用域维护，而非绑定单个文档标签页。
- 用户切换文档标签页或从阅读面聚光灯胶囊发起提问时，默认延续当前活跃会话，仅同步更新 `active_doc` 锚点，**不清空既有对话记录**。

### 7.2 多会话切换与单轮并发护栏
- **轻量多会话入口**：侧边栏保持聚焦的单线程视图；顶部提供 **History** 下拉菜单（展示会话标题、时间、所用模型及关联文档，支持按 **全部（All）** 与 **当前文档（Current Doc）** 筛选）与 **New Chat** 按钮。
- **单轮并发护栏（Single Active Turn Guardrail）**：同一 Vault 内同时仅允许一个活跃 Turn 执行，防止多个并发会话同时修改磁盘 `.md` 文件或污染快照基准。

### 7.3 对话中两级模型 / 提供商切换
在对话进行中切换模型或提供商时**不清空当前 UI 与时间线**，按两级策略平滑接续：
1. **同提供商切换模型**：继续复用现有 `externalSessionId`，在恢复会话时传入新模型参数（支持 Claude Code、Codex、Tivano），并在时间线中插入一条轻量内联提示。
2. **跨提供商切换或原生会话过期**：保留完整可见历史并插入内联交接提示；在新提供商或新会话的**首个 Turn** 自动注入紧凑的 `beread_handoff` 摘要（提炼近期对话轮次与已读写文件清单），保证上下文连续。

### 7.4 本地持久化与重启恢复
- **存储位置**：会话元数据与消息历史统一保存在 `app_support_dir()/sessions/`（macOS 为 `~/Library/Application Support/BeRead[ Dev]/sessions/`），不写入 Vault 目录，保持用户笔记库、Git 仓库与 iCloud 同步目录整洁。
- **重启恢复与降级**：应用重启后恢复最近一次活跃会话及其 `externalSessionId`；若底层 CLI 的原生会话已过期或失效，UI 仍完整保留本地历史（只读浏览），并在用户再次发送消息时自动走 `beread_handoff` 降级续接。

### 7.5 缓存与快照自动裁剪
- **启动与写入时自动清理**：扫描 `.beread/snapshots/` 与会话历史存储，按 Turn 数量、保留天数（Age）与总磁盘体积上限自动淘汰过期快照，并对会话历史条数执行保留上限裁剪。
- **手动清理入口**：在设置（Settings）中提供手动清理按钮，方便用户按需即时释放本地快照与会话缓存。
