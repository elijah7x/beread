# BeRead 系统架构设计（System Architecture）

> **定位**：AI 时代的阅读器，智能体创作，你专注阅读（Local-first Markdown 阅读、轻量微调与 AI 协作桌面端应用）。  
> **技术栈**：Tauri 2（Rust 后端）+ macOS 原生 `WKWebView`（前端宿主）+ TypeScript。
>
> **现状对齐说明（Current Status Alignment）**：下文第 3、4 节保留了 Phase 0 原型立项时的基础目录蓝图与编辑器选型评估记录。当前正式代码库已在此架构不变量之上完整演进落地：
> - **前端 `src/`** 已扩展为完整的 React 19 + Zustand + CodeMirror 6 工作区，包括 `src/components/`（阅读 / Live Preview 可视化编辑 / 源码 / 分栏四视图、覆盖式页签、AI 协作侧栏与画布胶囊、设置/诊断/版本更新界面）、`src/editor/` 与 `src/editor/livePreview/`（已锁定 CodeMirror 6 Live Preview 混合引擎与自定义块级挂件）、`src/html_blocks/`（`parse5` 偏移映射、Shadow DOM 隔离与 UTF-8 外科手术写回）、`src/stores/`（`vaultStore` / `agentStore` / `appMetaStore`）、`src/services/`（Tauri IPC 桥与浏览器预览 `demoBridge` / `demoVault`）、`src/i18n/`（简体中文与 English 双语运行时）、`src/styles/` 与 `src/utils/`。
> - **后端 `src-tauri/src/`** 采用扁平化生产模块组织：`fs.rs`、`watcher.rs`、`agent_bridge.rs`、`builtin_agent.rs`、`snapshots.rs`、`chat_sessions.rs`、`git_sync.rs`、`s3_sync.rs` + `s3_crypto.rs`（含客户端 E2EE v2）、`updater.rs`（`tauri-plugin-updater` + Minisign 验签）、`logging.rs`（`1 MB × 2` 异步写前脱敏滚动日志）与 `proxy_rules.rs`。

---

## 1. 核心架构选型与依据

BeRead 的核心场景是：**本地 AI Agent 在磁盘上生成并修改包含大段富表现力嵌入式 HTML（卡片、对比表、仪表盘、流程图 SVG）的 `.md` 文件，用户在极简安静的桌面界面中阅读、审阅 Diff，并对 HTML 块内的文本做无标签就地微调。**

这一场景对渲染层与宿主层提出了两个看似矛盾的硬约束：
1. **完整的现代 Web 排版引擎**：AI 生成的 HTML 块广泛依赖 CSS Grid、Flexbox、CSS Variables、SVG 矢量图形与精确文本选区，必须具备完整的 HTML5/CSS3/DOM/Shadow DOM 保真度。
2. **原生桌面级的轻量化与响应速度**：作为常驻型本地阅读与协作工具，冷启动、内存占用与滚动帧率必须接近原生应用，不能成为吞噬数百 MB 内存的重型浏览器壳。

### 1.1 技术栈对比决策

| 维度 | **Tauri 2 + macOS WKWebView（选定）** | **Electron (Chromium + Node.js)** | **GPUI / 纯自绘 Rust UI** |
| :--- | :--- | :--- | :--- |
| **常驻内存占用** | **~10–15 MB**（Tauri Rust 宿主 + 复用系统级 WebKit 框架，仅计入单页渲染进程开销） | ~150–300+ MB（每个窗口捆绑独立 Chromium + V8 + Node 运行时） | ~15–30 MB（纯原生 Metal 绘制） |
| **安装包体积** | **~8–15 MB**（无内嵌浏览器二进制） | ~100–180 MB | ~10–25 MB |
| **AI HTML 块保真度** | **100% 原生保真**：完整支持 HTML5/CSS3/Grid/Flex/SVG/Shadow DOM 及 `contenteditable="plaintext-only"` | 100% 原生保真 | **极弱**：缺少标准浏览器布局引擎；渲染任意 AI HTML/CSS/SVG 相当于重写半个浏览器内核 |
| **GPU 加速与系统集成** | 直接走 macOS WebKit + CoreAnimation / Metal 合成，天然支持 `NSVisualEffectView` 毛玻璃、原生日历/字体平滑与高刷 ProMotion | 跨平台一致但对 macOS 原生材质/字体渲染整合成本高 | 原生 Metal 性能极佳，但富文本选区与中文 IME 兼容工作量大 |
| **并发与系统能力** | Rust `tokio` 原生管理子进程（Agent CLI）、FSEvents 文件监听与加密同步，无 Node GIL/单线程阻塞 | Node.js 事件循环易受大文件解析/加密拖累 | Rust 原生优势相同 |

**结论**：V1 以 **macOS + WKWebView** 为首要交付目标，通过 Tauri 2 复用系统内建 WebKit，兼顾 ~10–15 MB 的轻量底座与零折扣的 HTML/CSS/SVG 渲染能力；同时 Tauri 2 的跨平台抽象层保留未来向 Windows（WebView2）与 Linux（WebKitGTK）扩展的通道。

---

## 2. 总体系统拓扑

```mermaid
flowchart LR
    subgraph Disk["本地文件系统 (Plain .md Source of Truth)"]
        Vault["Vault 文件夹 (*.md, assets/)"]
        SnapStore["AppSupport/turn-snapshots/ (增量内容寻址快照)"]
    end

    subgraph Rust["src-tauri (Rust Backend / tokio)"]
        FS["fs (原子读写 / 路径沙箱)"]
        Watcher["watcher (FSEvents + 去抖)"]
        Bridge["agent_bridge (三层 AI 路由 / CLI / ACP)"]
        Builtin["builtin_agent (HTTPS 流式 + 4 手术刀工具)"]
        Sync["sync (iCloud / Git / R2 E2EE)"]
        Snaps["snapshots (Pre-AI-Turn 快照)"]
    end

    subgraph WebView["src (macOS WKWebView / TypeScript)"]
        State["state (全局状态与并发状态机)"]
        Editor["editor (Markdown 文档控制器)"]
        HTMLBlocks["html_blocks (parse5 + Shadow DOM + 字节回写)"]
        Sidebar["sidebar (Claudian 式 AI 侧边栏)"]
        Themes["themes (quiet-md 视觉与 Token 桥接)"]
    end

    subgraph LLM["直连模型端点 (内置助手)"]
        DirectLLM["OpenRouter (PKCE) / BYOK API / 本地 Ollama"]
    end

    subgraph Agents["外部 AI Agent 进程 (本地主力 CLI/App + 自定义 ACP)"]
        CC["Claude Code (CLI)"]
        Codex["Codex (CLI)"]
        Agy["Agy (CLI)"]
        Pi["pi (CLI)"]
        DSH["DSH (CLI)"]
        Tivano["Tivano"]
        CustomACP["自定义 ACP 助手 (JSON-RPC stdio)"]
    end

    Vault <--> FS
    Vault --> Watcher
    SnapStore <--> Snaps
    FS <--> Sync
    Bridge <--> Builtin
    Builtin <-->|"HTTPS 流式"| DirectLLM
    Builtin -->|"受限 4 工具走 fs/surgical"| FS
    Bridge <-->|"stdio (CLI Stream / ACP JSON-RPC)"| Agents
    Agents -->|"直接读写 Vault .md"| Vault

    Rust <-->|"Tauri IPC (Commands + Typed Channel)"| WebView
    State <--> Editor
    State <--> HTMLBlocks
    State <--> Sidebar
    Themes --> Editor
    Themes --> HTMLBlocks
```

### 分层职责边界
- **磁盘层（Single Source of Truth）**：所有文档始终是纯文本 `.md`，无专有数据库锁定。外部 CLI/ACP Agent、内置微内核与用户通过同一份磁盘文件协作。
- **Rust 后端层**：负责所有高权限/高并发/IO 密集操作——原子文件读写、FSEvents 监听与自写抑制、三层无锁定 AI 接入路由（零门槛 `BeRead 内置助手` 微内核、本地主力 CLI/App 子进程托管与开放长尾 `自定义 ACP 助手` 桥接）、流式事件转发、AI 轮次前快照、以及渐进式同步引擎。
- **WebView 前端层**：纯表现与交互协调层——Markdown 渲染与编辑、HTML 块 AST 解析与 Shadow DOM 隔离渲染、无标签文本节点编辑及精确字节增量计算、阅读画布聚光灯胶囊上下文快捷动作、AI 侧边栏流式呈现与 Diff 审阅 UI。

---

## 3. 推荐仓库与模块结构

```text
beread/
├── src-tauri/                          # Rust 后端 (Tauri 2)
│   ├── Cargo.toml
│   ├── tauri.conf.json                 # 窗口 chrome、CSP 与 capabilities 入口
│   ├── capabilities/                   # 最小权限原则的 Tauri 2 权限清单
│   └── src/
│       ├── main.rs / lib.rs            # 应用初始化、插件注册、状态注入
│       ├── fs/                         # 文件系统层
│       │   ├── mod.rs
│       │   ├── atomic.rs               # tempfile + fsync + atomic rename 写入
│       │   ├── surgical.rs             # UTF-8 字节区间精确替换与 CRLF/LF 校验
│       │   ├── vault.rs                # Vault 目录树索引、路径越界(traversal)校验
│       │   └── coordinator.rs          # macOS NSFileCoordinator FFI 封装
│       ├── watcher/                    # 文件监控层
│       │   ├── mod.rs
│       │   ├── debouncer.rs            # 150-250ms FSEvents 事件合并与去抖
│       │   └── suppression.rs          # 自写 SHA-256 摘要与租约窗口抑制表
│       ├── agent_bridge.rs             # Provider-Neutral AI 通信桥：主力 CLI/App + 自定义 ACP (JSON-RPC stdio) + 统一事件流
│       ├── builtin_agent.rs            # 零门槛内置微内核助手：Rust 流式 HTTPS (OpenRouter PKCE / BYOK / Ollama) + 4 个受限文档手术刀工具
│       ├── snapshots/                  # 回滚与 Diff 快照层
│       │   ├── mod.rs
│       │   ├── store.rs                # Pre-AI-Turn 基准内容保存与 LRU 淘汰
│       │   └── diff.rs                 # 块级 (Block-level) 结构化 Diff 生成
│       └── sync/                       # 渐进式同步引擎
│           ├── mod.rs
│           ├── icloud.rs               # V1: .icloud 占位符检测与冲突副本
│           ├── git_sync.rs             # V2: git2/gix 后台自动提交与安全 rebase
│           └── r2_e2ee.rs              # V3: S3/R2 内容寻址 + Argon2id / ChaCha20-Poly1305 分块流式加密与 XChaCha20-Poly1305 清单信封
│
├── src/                                # TypeScript 前端 (WKWebView)
│   ├── main.ts
│   ├── state/                          # 核心状态管理
│   │   ├── vaultStore.ts               # 当前 Vault、文件树、打开的标签页
│   │   ├── documentStateMachine.ts     # 并发编辑与外部文件监听状态机
│   │   └── sessionStore.ts             # AI 会话、流式消息与待审阅 Diff
│   ├── editor/                         # Markdown 文档引擎抽象与实现
│   │   ├── engine.ts                   # 编辑器适配接口 (锁定 V1 前解耦)
│   │   ├── scrollAnchor.ts             # 重载/切换时的滚动位置与选区锚定
│   │   └── undoCoordinator.ts          # 本地编辑 Undo 与 AI 轮次回滚协调
│   ├── html_blocks/                    # 嵌入式 HTML 块核心引擎
│   │   ├── detector.ts                 # CommonMark HTML 块识别与字节边界提取
│   │   ├── astParser.ts                # parse5 + exact sourceCodeLocation 解析
│   │   ├── shadowRenderer.ts           # Shadow DOM 挂载、样式注入与安全净化
│   │   ├── inlineTextEditor.ts         # TextNode ID 绑定与 plaintext-only 编辑
│   │   └── writeback.ts                # UTF-16 <-> UTF-8 偏移映射与外科手术回写
│   ├── sidebar/                        # Claudian 风格 AI 侧边栏
│   │   ├── SidebarPanel.tsx
│   │   ├── ContextMention.tsx          # @ 文件引用与选中 HTML 块注入
│   │   ├── StreamTurnView.tsx          # 流式文本、思考折叠、工具调用卡片
│   │   └── DiffReviewBar.tsx           # 块级 Accept / Reject 审阅条
│   └── themes/                         # quiet-md 视觉体系
│       ├── tokens.css                  # 语义化 CSS Custom Properties 定义
│       ├── presets/                    # Calm Light/Dark, Craft, Feishu, Notion, Obsidian
│       └── shadowBridge.css            # 注入 Shadow DOM :host 的低优先级基线样式
│
└── docs/
    ├── ARCHITECTURE.md
    └── design/
        ├── HTML_BLOCK_EDITING.md
        ├── AI_SIDEBAR.md
        ├── VISUAL_SYSTEM.md
        └── SYNC.md
```

---

## 4. 前端编辑器引擎选型备忘（V1 锁定前评估）

BeRead 对前端文档引擎的诉求不同于常规笔记软件：**它既要像 Typora/Craft 一样安静阅读并即时渲染 Markdown，又必须把嵌入式 HTML 块的源码字节范围（byte range）1:1 严丝合缝地保留在文档缓冲区中，以支持后续无标签回写与外部 AI 修改热重载。**

锁定 V1 引擎前，须基于以下标准对 **CodeMirror 6** 与 **Tiptap / ProseMirror**（并参考 **VMark**、**SoloMD**、**Milkdown** 的工程实践）进行 PoC 对比：

| 评估维度 | **CodeMirror 6 (Live-Preview 混合模式)** | **Tiptap / ProseMirror (Schema AST 模式)** |
| :--- | :--- | :--- |
| **底层数据模型** | **纯文本字符/行流**（与磁盘 `.md` 完全同构，无序列化失真） | **ProseMirror Node Tree**（载入时 parse，保存时 serialize 回 `.md`） |
| **源码字节偏移保真** | **天然 100% 精确**：每个装饰器/HTML 块挂件直接对应 `from..to` 偏移，零格式漂移 | **高风险**：默认 Markdown 序列化会重排列表缩进、空行、表格对齐，极易污染 Git Diff；必须为 `HtmlBlockNode` 保留 `rawSource` 原子属性并做增量补丁 |
| **嵌入式 HTML 块挂载** | 通过 `WidgetType` + `Decoration.replace` 将连续 HTML 行替换为 Shadow DOM 挂载点，光标跨过或点击内部节点独立接管 | 通过自定义 `NodeView`（`atom: true`）渲染 Shadow DOM，内部事件需 `stopEvent` 隔离 |
| **大文档与极简阅读感** | 虚拟视口渲染极快；但原生表格/跨段落 WYSIWYG 选区需额外装饰器打磨（参考 SoloMD） | 阅读态与富文本选区体验最接近 Craft/Notion（参考 Milkdown、VMark） |
| **CJK 输入法 (IME)** | 长期经受中文编辑器验证，但多行 Replace Widget 边界的光标移动需谨慎处理 | ProseMirror 对 IME 组合输入在块边界偶发 DOM 同步冲突，需严格测试 macOS WKWebView 表现 |
| **参考项目启发** | **SoloMD**（轻量极速、纯文本真源思想） | **VMark**（Tauri + ProseMirror 混合架构）、**Milkdown**（模块化插件与 Remark 管线） |

### V1 锁定前 PoC 准入闸门（Gate Criteria）
在最终锁定 CodeMirror 6 还是 ProseMirror（或阅读态自研渲染器 + 局部编辑态）之前，必须通过 4 项基准测试：
1. **往返零污染（Zero-Churn Round-trip）**：打开含 500 行复杂 Markdown + 5 个 AI HTML 块的真实文件，仅修改其中一个 HTML 块内的 3 个汉字并保存，`.md` 的 `git diff` **只能有那 1 行发生变化**，其余 499 行字节级完全不变。
2. **CJK IME 稳定性**：在 macOS WKWebView 下使用系统中文拼音输入法在 Markdown 段落及 HTML `contenteditable="plaintext-only"` 节点中连续输入、选词、撤销，无光标跳动或重复上屏。
3. **100KB 文档滚动帧率**：含 20 个 Shadow DOM SVG/Grid 块的文档在 WKWebView 下保持 60/120fps 流畅滚动。
4. **热重载无闪烁**：外部进程每秒向 `.md` 写入 1 次更新时，可视区滚动位置与已展开状态稳定保留。

> **当前工程倾向**：若采用 **CodeMirror 6 Live-Preview**（或「静默阅读态 DOM + 按块激活的 CM6/Inline 局部编辑器」双态架构），可从根源消除 ProseMirror 全量序列化造成的字节偏移漂移，更契合 BeRead 的字节级外科手术回写模型；具体由 V1 PoC 数据最终拍板。

---

## 5. 核心机制：并发编辑与外部文件监听状态机

BeRead 最关键的并发不变量是：**AI Agent 随时可能在后台直接改写磁盘上的 `.md` 文件，与此同时用户可能正在前台阅读该文件，甚至光标正停留在某个 HTML 块的文本节点里进行微调。** 绝不允许静默覆盖用户输入，也不允许 BeRead 自身的保存触发死循环重载。

### 5.1 文档并发状态机（Document State Machine）

每个打开的文档实例在前端 `documentStateMachine.ts` 与后端 `watcher` 协同下，严格处于以下 6 个互斥状态之一：

```mermaid
stateDiagram-v2
    [*] --> CLEAN : 加载磁盘文件 (记录 baseHash)

    CLEAN --> USER_DIRTY : 用户编辑 Markdown 或 HTML TextNode
    CLEAN --> SELF_WRITING : 触发内部原子保存/AI Diff Reject写盘
    CLEAN --> EXTERNAL_CHANGED : Watcher 检测到磁盘变化 (hash != baseHash)

    EXTERNAL_CHANGED --> CLEAN : 自动热重载 + 锚点恢复滚动位置

    USER_DIRTY --> SELF_WRITING : 用户保存 (Cmd+S / 自动保存去抖结束)
    USER_DIRTY --> CONFLICT_PENDING : Watcher 检测到磁盘外部变化 (hash != baseHash)

    SELF_WRITING --> CLEAN : 写入成功 & 摘要匹配抑制令牌 (更新 baseHash)
    SELF_WRITING --> USER_DIRTY : 写入期间用户继续产生新输入

    CONFLICT_PENDING --> CLEAN : 用户选择「采纳磁盘最新版」或完成块级合并
    CONFLICT_PENDING --> SELF_WRITING : 用户选择「保留本地版本并覆盖磁盘」
```

> **说明**：`AI_TURN_ACTIVE` 为会话级并行标记（Orthogonal Flag），可与 `CLEAN` / `USER_DIRTY` 共存。当 `AI_TURN_ACTIVE == true` 时，状态机进入「AI 写入观察模式」：
> - Turn 启动瞬间，Rust `snapshots` 自动对 Vault 中已打开或即将涉及的文件建立 **Pre-AI-Turn Snapshot**。
> - 若 AI Turn 期间用户处于 `CLEAN`，磁盘每次去抖落盘均直接热重载并保留滚动锚点；若用户在 AI 运行期间主动开始编辑（转为 `USER_DIRTY`），则立刻弹出轻量锁定提示或转入 `CONFLICT_PENDING` 保护，绝不丢弃用户按键。

### 5.2 五项核心防护机制

#### 1) 自写抑制（Self-Write Suppression）
- BeRead 执行任何写盘操作（用户保存、HTML 块外科手术回写、Diff Reject 还原）前，Rust `fs::atomic` 计算待写入内容的 `SHA-256`，将其登记到 `SuppressionRegistry`（携带 `path`, `content_sha256`, `expires_at = now + 2000ms`）。
- 当 `notify` / FSEvents 收到该路径的 `Modify` / `Rename`（原子重命名替换）事件并读取当前文件哈希时，若命中 `SuppressionRegistry` 且未过期，则判定为**自写回声**，直接更新状态机确认落盘完成，**不触发** `EXTERNAL_CHANGED` 重载。

#### 2) 监听去抖与事件合并（Debounce & Coalescing）
- macOS FSEvents 在原子写（写临时文件 -> `rename` 覆盖）或 AI 连续多次调用 `Edit` 工具时，会在数毫秒内发出多个碎裂事件。
- Rust `watcher::debouncer` 对同一路径开启 **180ms 滑动去抖窗口**（最大等待上限 600ms 防饿死）；窗口到期后仅读取一次最新文件元数据与哈希再向前端派发单个 `FileChangedOnDisk` 事件。

#### 3) 脏缓冲区守卫（Dirty-Buffer Guard）
- 只要前端处于 `USER_DIRTY`（包含 HTML 块 `contenteditable` 处于聚焦编辑中且未提交、`compositionstart` 中文输入法组词中、或 Markdown 缓冲区存在未落盘改动），**禁止自动重载 DOM**。
- 收到外部变更事件时，立即将状态切为 `CONFLICT_PENDING`，在顶部显示非阻断式状态条：
  - **重新载入磁盘版本**（先将本地未保存内容另存为 `.beread/snapshots/unsaved-...` 再重载，确保永不丢稿）
  - **保留我的当前编辑**（暂不覆盖磁盘，允许用户继续写完后手动覆盖或对照）
  - **对比差异（Diff）**（并排或块级对比磁盘新版与本地脏缓冲）

#### 4) 滚动位置与阅读锚点保持（Scroll & Anchor Preservation）
- 触发 `EXTERNAL_CHANGED -> CLEAN` 热重载前，`scrollAnchor.ts` 采集当前视口顶部最接近的**语义锚点**，按优先级降级：
  1. 视口内第一个可见 HTML 块的块索引或锚点指纹（tag + 首行文本哈希）及其相对视口顶部的偏移 `deltaY`。
  2. 最近一个 Markdown 标题（`headingText` + 同名序号）及其偏移 `deltaY`。
  3. 回退为文档百分比比例 `scrollTop / scrollHeight`。
- DOM 更新完成后，在单次 `requestAnimationFrame` 内通过新树定位相同锚点并恢复 `scrollTop = newAnchorTop - deltaY`，避免 AI 在文档前半部分或后半部分追加内容时页面跳回顶部。

#### 5) Pre-AI-Turn 撤销快照（Pre-AI-Turn Undo Snapshots）
- 外部 Agent 通过文件系统直接修改 `.md`，天然**不在**前端编辑器的 `Cmd+Z` 内存栈中。如果 AI 一次改坏了 3 个文件或删除了某个复杂 HTML 块，仅靠编辑器 Undo 无法挽回。
- 因此在每次 AI Turn 发起时，Rust `snapshots` 服务记录一份轻量前置快照（`turn_id -> map<PathBuf, SnapshotEntry>`，支持只保存首次变更前内容）。
- Turn 结束后，用户既可以在 AI 侧边栏对单块执行 **Reject**，也可以一键执行 **Revert Entire AI Turn**，将受影响文件原子恢复至 Turn 开始前状态，同时在后端生成逆向操作记录。

---

## 6. 安全边界与 Tauri Capabilities

- **最小文件系统作用域**：Rust `fs::vault` 对所有来自前端的路径参数执行 `canonicalize()` 校验，强制要求目标路径位于当前已打开 Vault 根目录之内（`.beread/` 内部快照目录除外），阻断 `../` 与符号链接逃逸。
- **CSP（Content Security Policy）**：`tauri.conf.json` 配置严格 CSP，禁止前端加载未授权远程脚本 (`script-src 'self'`)；AI 生成的 HTML 块默认处于静态沙箱化 Shadow DOM 中（详见 [HTML_BLOCK_EDITING.md](./design/HTML_BLOCK_EDITING.md)）。
- **IPC 契约与凭证隔离**：Agent 子进程管理、内置微内核 HTTPS 请求与加解密密钥全部留在 Rust 后端。`BeRead 内置助手` 的 OpenRouter OAuth PKCE 令牌与 BYOK API Key 仅存储在本地应用数据目录（`app_support_dir()`）下权限为 `0600` 的独立文件中，**永不写入 Vault 目录**；内置微内核仅开放 `read_doc`、`search_vault`、`surgical_edit`、`upsert_html_block` 4 个受 Vault 路径沙箱约束的文档手术刀工具，**绝不开放任意 Shell 执行**，前端 TypeScript 同样不拥有任意 Shell 执行权限。
