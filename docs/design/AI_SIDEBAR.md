# AI 侧边栏与 Agent 协作架构（AI Sidebar）

> **关联文档**：[ARCHITECTURE.md](../ARCHITECTURE.md) · [HTML_BLOCK_EDITING.md](./HTML_BLOCK_EDITING.md)  
> **参考原型**：借鉴 MIT 开源项目 [`YishenTu/claudian`](https://github.com/YishenTu/claudian) 的核心范式——**以当前 Vault 目录作为 Agent 的工作目录（`cwd`），采用 Provider-Neutral 适配器契约把 UI 与具体 Agent CLI/协议彻底解耦。**

---

## 1. 设计目标与工作心智模型

传统 AI 笔记软件把 AI 做成「聊天复制粘贴框」或「绑定单一 API 的黑盒改写按钮」。BeRead 采用**三层无锁定 AI 接入体系**，既让非终端用户开箱即用，又完整承接重度用户的本地 Agent 工作流与长尾协议生态：

- **零门槛内置层（`BeRead 内置助手`）**：基于 Rust 原生流式 HTTPS 与 4 个受限文档手术刀工具（`read_doc`、`search_vault`、`surgical_edit`、`upsert_html_block`）的内嵌微内核（`src-tauri/src/builtin_agent.rs`），支持 **OpenRouter OAuth PKCE 一键授权**、**标准 BYOK API Key** 与**本地 Ollama**；密钥仅存本地应用数据目录 `0600` 文件、永不进入 Vault，且绝不开放任意 Shell 执行。
- **本地主力 CLI / App 桥接层**：直接接入用户本地已经安装、配置好模型与工具链的主力 Agent——**Claude Code (CLI)、Codex (CLI)、Agy (CLI)、pi (CLI)、DSH (CLI) 与 Tivano**。
- **开放长尾扩展层（`自定义 ACP 助手`）**：支持配置任意兼容 **Agent Client Protocol（ACP，JSON-RPC 2.0 over stdio）** 的本地 Agent 命令，无须改动 BeRead 即可接入自定义或新兴本地 Agent。

三层后端共享同一套工作心智模型与安全网：

1. **Vault 即 Workspace（`cwd`）**：用户打开 Vault 文件夹 `/Users/.../Notes`，外部 CLI/ACP 子进程即以该目录作为 `cwd` 启动，内置助手的 4 个文档工具亦严格限定于该 Vault 路径沙箱之内，均围绕磁盘纯 `.md` 文件直接协作。
2. **侧边栏与聚光灯胶囊负责指令、上下文与审阅，主画布负责阅读与结果验收**：用户既可在侧边栏多轮对话，也可在主画布呼出聚光灯胶囊针对当前 Markdown 段落或 HTML 视觉块一键发起语义快捷动作，在主画布实时看到落盘后的最终排版并按块决定 Accept 或 Reject。
3. **默认 Agent 入口收口至设置页**：默认助手统一在**设置 → AI 助手**中切换（含内置助手配置、主力 CLI/App 探测与自定义 ACP 命令配置），对话输入栏仅保留当前助手的模型与访问权限选择以保持阅读界面极简。

---

## 2. Provider-Neutral 适配器契约

为避免 UI 层耦合某个特定 Agent 的命令行参数或 JSON 输出格式，定义前后端统一的 **Provider-Neutral Adapter Contract**。

### 2.1 Rust 后端 `AgentAdapter` Trait

```rust
#[async_trait]
pub trait AgentAdapter: Send + Sync {
    /// 适配器唯一标识与能力声明
    fn id(&self) -> &'static str; // e.g. "builtin", "claude", "codex", "agy", "pi", "dsh", "tivano", "custom_acp"
    fn capabilities(&self) -> AdapterCapabilities;

    /// 在指定 Vault cwd 下启动或恢复会话进程
    async fn start_session(
        &self,
        config: SessionLaunchConfig,
        event_tx: tokio::sync::mpsc::Sender<UnifiedAgentEvent>,
    ) -> Result<Box<dyn AgentSessionHandle>, BridgeError>;
}

pub struct AdapterCapabilities {
    pub protocol: TransportProtocol,     // BuiltinHttp | AcpStdio | JsonRpcStdio | CliStreamJson
    pub supports_resume: bool,
    pub supports_permission_gate: bool,
    pub supports_model_switch: bool,
    pub supports_thinking_stream: bool,
}
```

### 2.2 前端规范化流式事件协议（`UnifiedAgentEvent`）

无论底层是 `builtin_agent.rs` 的原生 HTTPS 流式与文档手术刀工具事件、本地主力后端（Claude Code (CLI)、Codex (CLI)、Agy (CLI)、pi (CLI)、DSH (CLI)、Tivano）的结构化事件流，还是 `自定义 ACP 助手` 的标准 ACP JSON-RPC 事件流，Rust `agent_bridge` 均统一翻译为以下强类型事件，通过 Tauri 2 `ipc::Channel<UnifiedAgentEvent>` 低延迟推送到前端：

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
    participant Agent as "Agent Backend (CLI / App / Custom ACP / Builtin)"
    participant Disk as "Vault .md"

    UI->>Bridge: sendTurn(prompt, contextItems)
    Bridge->>Snaps: capturePreTurnBaseline(openFiles & vaultHead)
    Bridge->>Agent: stdin / HTTPS: turn_request (含 cwd 与上下文)
    loop 流式执行
        Agent-->>Bridge: stdout NDJSON / HTTPS 流 (thinking / text / tool_call)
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
1. **macOS GUI 应用 `$PATH` 继承问题**：从 Finder / Launchpad 启动的 `.app` 进程默认 `PATH` 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，找不到 Homebrew (`/opt/homebrew/bin`)、nvm、cargo 或 `~/.local/bin` 下的 `claude` / `codex` / `agy` / `pi` / `dsh` / `tivano`。
   - **解法**：应用启动或首次探测适配器时，通过用户默认登录 Shell（`zsh -ilc 'echo $PATH'` 缓存一次，并补充常见标准路径 + 用户可覆盖的绝对可执行文件路径设置）解析 CLI 位置。
2. **生命周期与孤儿进程清理**：
   - 使用 `tokio::process::Command` 设置 `kill_on_drop(true)`，并在 macOS 上将子进程纳入独立进程组（`setsid`/`setpgid`）；用户取消 Turn 或关闭 Vault 窗口时先发 `SIGINT`/`SIGTERM` 并在 1.5s 超时后 `SIGKILL` 整组清理，防止僵尸 Node/Python Agent 进程残留占内存。
3. **结构化 CLI 流与开放长尾 ACP 统一适配**：
   - 针对本地主力桥接层的 6 个后端（Claude Code (CLI)、Codex (CLI)、Agy (CLI)、pi (CLI)、DSH (CLI) 与 Tivano），优先消费各 CLI 提供的结构化 NDJSON / JSONL / JSON-RPC 事件流，并通过独立 parser 映射到同一套 `UnifiedAgentEvent`，避免脆弱的终端文本正则解析。
   - **自定义 ACP 助手（开放长尾扩展层）**：通过标准 ACP（Agent Client Protocol，JSON-RPC 2.0 over stdio）协议适配器，用户可在**设置 → AI 助手**中直接配置任意兼容 ACP 的本地 Agent 命令、参数与工作目录环境；该进程复用与内置 CLI 适配器完全相同的登录 `$PATH` 解析、进程组清理、Pre-Turn 快照与块级 Diff 审阅链路。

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
2. **阅读面聚光灯胶囊（Spotlight Capsule）**：主画布内联呼出的提问胶囊明确标示正在引用当前活动文档与锁定目标块，提交时直接延续当前 Vault 会话并更新 `active_doc` 锚点，不重置对话。
3. **已发送消息上下文标签**：用户消息发出后，气泡内保留紧凑的上下文标签（Context Tags），清晰记录该轮实际携带的文档、选区或 HTML 块来源，确保每轮交互可追溯。

### 4.2 聚光灯胶囊与划词工具条的双模式语义快捷动作

为降低阅读审阅过程中的指令输入摩擦，主画布在**聚光灯胶囊（Spotlight Capsule）**与**划词浮动工具条**中提供上下文感知的**双模式语义快捷动作**，根据当前聚焦目标类型自动切换高相关预设，同时保留自由输入框承接自定义要求：

| 目标模式 | 锁定上下文 | 典型语义快捷动作 | 底层落盘与验收契约 |
| :--- | :--- | :--- | :--- |
| **Markdown 段落模式（`prose`）** | 当前段落 / 划词选区的 `path:startLine-endLine` 与原文摘录 | 聚焦文字与信息表达优化：如**润色改写、精简提炼、翻译/解释**，以及将高密度说明、对比或流程**一键转为嵌入式 HTML 视觉块** | 延续当前 Vault 会话发送上下文指令；修改走字节保真局部写回（内置助手可调用 `surgical_edit` 或 `upsert_html_block`），未改动行零污染 |
| **HTML 视觉块模式（`html`）** | 目标 HTML 块的 `path:startLine-endLine`、块边界标识与结构上下文 | 聚焦视觉卡片的语义迭代：如**优化视觉层级/重排版、微调数据或信息结构、适配阅读主题配色、转为纯 Markdown** | 仅定位并更新目标 HTML 块区间（内置助手走 `upsert_html_block` / `surgical_edit`），产出经 Shadow DOM 沙箱隔离渲染并进入块级 **Accept / Reject** 审阅 |

- **划词直达与无重置续接**：在正文选中文本后，划词工具条既支持一键触发高频语义快捷动作，也可带入精确选区打开聚光灯胶囊补充说明；无论由划词工具条还是块级聚光灯触发，均直接续接当前 Vault 活跃会话并触发 Pre-AI-Turn 快照。
- **遵循克制的产品边界**：HTML 视觉块的复杂版式迭代通过自然语言与语义快捷动作交由 AI 完成，页面本身仅保留无标签就地文本微调，不引入重型可视化拖拽或 CSS 属性面板。

> **工程细节**：注入 `startLine..endLine` 与 `path` 后，无论外部 CLI/ACP Agent 还是内置助手均可直达目标行号或 HTML 块边界，显著降低 Token 消耗与误改概率。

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

## 6. BeRead 内置微内核助手契约（`builtin_agent.rs`）

对于尚未安装本地编码 CLI、或希望以最低配置门槛完成文档审阅与改稿的用户，BeRead 在 Rust 后端内置了轻量级文档微内核助手（`src-tauri/src/builtin_agent.rs`）。它通过 `agent_bridge` 与外部 CLI / 自定义 ACP 共享完全一致的 `UnifiedAgentEvent` 流式协议、Pre-AI-Turn 快照与块级 Diff 审阅工作流，无需启动任何外部子进程即可开箱工作。

### 6.1 三种无锁定模型接入方式
1. **OpenRouter OAuth PKCE 一键授权**：在**设置 → AI 助手**中通过标准 OAuth 2.0 PKCE 流程完成浏览器授权并自动换取密钥，零手工粘贴即可按需切换多家模型。
2. **标准 BYOK API Key**：支持用户自备 API Key、Base URL 与模型标识（兼容主流 OpenAI / Anthropic 协议端点），直接走 Rust 原生流式 HTTPS 请求。
3. **本地 Ollama**：直连本地 Ollama 服务端点，无须云端密钥即可运行本地开源模型，保障完全离线与隐私可控。

### 6.2 4 个受限文档手术刀工具（Restricted Document Scalpel Tools）
`builtin_agent.rs` 采用最小权限微内核设计，仅向模型暴露 4 个面向 Markdown 文档协作的受限工具，所有路径参数均强制通过 Rust `fs::vault` 沙箱校验，所有写入均复用 `fs::surgical` 字节保真写回与自写抑制：

| 工具名 | 权限范围 | 能力与工程约束 |
| :--- | :--- | :--- |
| `read_doc` | 只读（Vault 沙箱内） | 读取当前 Vault 内指定 `.md` 文件（支持按行号范围分页读取），供模型精确核对上下文。 |
| `search_vault` | 只读（Vault 沙箱内） | 在当前 Vault 范围内检索文档名称或文本内容匹配行，返回相对路径、行号与上下文片段。 |
| `surgical_edit` | 字节保真局部写 | 对目标 `.md` 文件的指定精确文本/行区间执行外科手术式替换；校验基准哈希防覆盖外部改动，未触及行、Frontmatter 与缩进保持字节级不变。 |
| `upsert_html_block` | HTML 块级局部写 | 在目标 `.md` 指定位置插入新的嵌入式 HTML 视觉块，或按精确块边界原地更新既有 HTML 块，保持周围 Markdown 字节级零污染，产出由 Shadow DOM 沙箱隔离渲染。 |

### 6.3 安全、凭证与权限硬约束
1. **绝不开放任意 Shell 执行**：内置微内核不提供终端命令执行工具，亦不允许读取或修改当前 Vault 根目录之外的文件；需要通用终端/代码库能力时由用户显式切换至本地 CLI / 自定义 ACP 助手。
2. **凭证仅存本地 `0600` 文件、永不进 Vault**：OpenRouter OAuth PKCE 换取的密钥与 BYOK API Key 仅持久化在本地应用数据目录（`app_support_dir()`，如 macOS `~/Library/Application Support/BeRead[ Dev]/`）下权限严格限定为 `0600` 的配置文件中，**永不写入 Vault 目录**，避免随 Git、iCloud 或 S3/R2 同步泄露。
3. **统一的快照与审阅安全网**：内置助手每次 Turn 同样受单轮并发护栏约束，自动创建 Pre-AI-Turn 快照，写入结果通过统一事件流触发画布与侧边栏的块级 **Accept / Reject** 与一键整轮回滚。

---

## 7. Vault 级会话管理与持久化契约

### 7.1 Vault 级会话池与跨文档延续
- 会话以 **Vault** 为作用域维护，而非绑定单个文档标签页。
- 用户切换文档标签页或从阅读面聚光灯胶囊发起提问时，默认延续当前活跃会话，仅同步更新 `active_doc` 锚点，**不清空既有对话记录**。

### 7.2 多会话切换与单轮并发护栏
- **轻量多会话入口**：侧边栏保持聚焦的单线程视图；顶部提供 **History** 下拉菜单（展示会话标题、时间、所用模型及关联文档，支持按 **全部（All）** 与 **当前文档（Current Doc）** 筛选）与 **New Chat** 按钮。
- **单轮并发护栏（Single Active Turn Guardrail）**：同一 Vault 内同时仅允许一个活跃 Turn 执行，防止多个并发会话同时修改磁盘 `.md` 文件或污染快照基准。

### 7.3 默认 Agent 切换入口与两级模型 / 提供商续接
- **入口约束**：默认 Agent 统一在**设置 → AI 助手**中切换，对话输入栏仅保留当前助手的模型与访问权限选择以保持阅读界面极简。
- **无损续接策略**：无论用户在对话输入栏切换当前助手的模型，还是前往**设置 → AI 助手**切换默认 Agent，均**不清空当前 UI 与时间线**，按两级策略平滑接续：
  1. **同助手切换模型**：对于 `BeRead 内置助手` 及支持同会话切模型的本地后端（如 Claude Code (CLI)、Codex (CLI) 等），继续复用现有会话并在下轮请求中传入新模型参数；对于将外部会话绑定到启动模型的后端（如 Tivano），则释放旧 `externalSessionId` 并以新模型发起 `start_agent_session`，同时携带 `beread_handoff` 摘要续接，并在时间线中插入一条轻量内联提示。
  2. **切换默认 Agent 或原生会话过期**：在设置页跨层切换默认助手（内置助手 / 本地 CLI 与 App / 自定义 ACP）或底层原生会话过期时，保留完整可见历史并插入内联交接提示；在新助手或新会话的**首个 Turn** 自动注入紧凑的 `beread_handoff` 摘要（提炼近期对话轮次与已读写文件清单），保证上下文连续。

### 7.4 本地持久化与重启恢复
- **存储位置**：会话元数据与消息历史统一保存在 `app_support_dir()/sessions/`（macOS 为 `~/Library/Application Support/BeRead[ Dev]/sessions/`），不写入 Vault 目录，保持用户笔记库、Git 仓库与 iCloud 同步目录整洁。
- **重启恢复与降级**：应用重启后恢复最近一次活跃会话及其 `externalSessionId`；若底层 CLI 的原生会话已过期或失效，UI 仍完整保留本地历史（只读浏览），并在用户再次发送消息时自动走 `beread_handoff` 降级续接。

### 7.5 缓存与快照自动裁剪
- **启动与写入时自动清理**：扫描 `.beread/snapshots/` 与会话历史存储，按 Turn 数量、保留天数（Age）与总磁盘体积上限自动淘汰过期快照，并对会话历史条数执行保留上限裁剪。
- **手动清理入口**：在设置（Settings）中提供手动清理按钮，方便用户按需即时释放本地快照与会话缓存。
