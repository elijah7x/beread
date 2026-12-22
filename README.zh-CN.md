# BeRead

> **AI 时代的阅读器，智能体创作，你专注阅读**

[English](README.md) · [简体中文](README.zh-CN.md)

BeRead 是一款面向 AI 时代、本地优先（Local-First）且克制安静的 macOS Markdown 阅读、审阅与轻量微调工作区。应用基于 **Tauri 2 + Rust + 系统原生 WebKit（`WKWebView`）** 构建，将本地纯文本 `.md` 文件夹化为舒适的阅读画布——让你从容审阅 AI Agent 生成的文档与可视化卡片，并在不触碰繁杂标签源码的前提下完成就地微调。

---

## 设计初衷

在 AI 深度参与创作的工作流中，人与知识文档的分工正在发生反转：

- **AI 承担更多的撰写与结构化整理**：起草调研报告、提炼会议与文献纪要、整理目录结构，并在 Markdown 中直接嵌入表现力丰富的 HTML 视觉块（指标卡片、对比矩阵、重点提示、流程图等）。
- **人类专注于阅读、指挥、审阅与微调**：安静阅读高密度内容、向侧边栏或画布胶囊中的 Agent 下达指令、核对块级变更差异，并在页面上直接润色最后一步的措辞与数字。

BeRead 专为这一新循环的后半程打造：提供舒朗低噪的阅读排版、无供应商锁定的 AI 协作侧栏，以及字节级外科手术式写回，确保每一份 `.md` 文档始终能与外部编辑器和终端 CLI 工具无缝互通。

---

## 核心特性

### 1. 本地优先的纯 `.md` 工作区
- **磁盘纯文本唯一事实源**：你的知识库始终是本地文件夹中的普通 `.md` 文件与媒体资源——无专有数据库、无需注册账号、零平台锁定。
- **四种无缝视图模式**：支持 **阅读 + AI 模式**（`⌘1`）、**可视化编辑模式 / Live Preview**（`⌘2`）、**源码模式**（`⌘3`）与 **分栏对照模式**（`⌘⇧E`，源码 + 阅读并排），并支持一键进入**专注阅读模式**（`⌘⇧Enter`）。
- **低打扰导航与导出**：默认单槽位覆盖式页签（固定页签或按住 `⌘` 点击时并行新开）、目录树、快速跳转（`⌘P`）、文档大纲、页内查找与替换（`⌘F` / `⌘⌥F`）、全库搜索（`⌘⇧F`）、一键复制为飞书 / Notion 富文本（`⌘⇧C`），以及 PDF 与独立 HTML 导出。

### 2. Shadow DOM 隔离的 AI HTML 视觉块与字节级局部写回
- **样式严格隔离**：嵌入式 HTML 视觉块在独立 Shadow DOM 根节点中渲染，配合 DOMPurify 净化、严格 CSP 边界与 `--beread-*` 主题语义变量，既自动适配浅色/深色主题，又绝不污染宿主界面或相邻 Markdown 排版。
- **无标签就地微调**：按 `⌘2` 切换至**可视化编辑模式（Live Preview）**后，直接点击 HTML 卡片或表格中的文字与复选框即可原地修改内容，卡片不会坍缩成满屏原始 `<div>` 标签。
- **字节级外科手术写回**：局部修订**仅替换**目标 UTF-8 字节区间；未触碰的 Markdown 段落、YAML Frontmatter、空行、列表符号与 HTML 注释保持逐字节完全一致。
- **外部并发写入安全**：内置文件系统监听与自写回声抑制、每次落盘前校验内容 SHA-256 指纹、未保存草稿遇外部修改时弹出冲突保护提示，并在每轮 AI 改稿前自动保留基准快照。

### 3. 三层无锁定的 AI 协作侧边栏
通过常驻右侧的 AI 助手侧边栏（`⌘J`）或画布选区聚光灯胶囊（`⌘L`），在统一的 Rust 事件协议下连接三层 AI 能力；默认启用**仅限当前知识库（`vault_only`）安全边界**，并提供无需繁琐确认的撤回式审阅（支持**撤销整轮**与单块**撤回**）：

1. **零门槛内置层 —— BeRead 内置助手**
   Rust 原生流式 HTTPS 微内核，仅开放 4 个受当前 Vault 路径沙箱严格约束的文档手术刀工具（`read_doc`、`search_vault`、`surgical_edit`、`upsert_html_block`），绝不开放任意 Shell 执行。支持 **OpenRouter OAuth PKCE** 一键登录授权、标准 **BYOK API Key**（OpenRouter、OpenAI、Anthropic、Gemini、DeepSeek 及自定义 OpenAI 兼容 HTTPS 接口）以及本地 **Ollama**。
2. **本地主力 CLI / App 桥接层**
   自动发现并流式连接本机已安装的 `Claude Code (CLI)`、`Codex (CLI)`、`Agy (CLI)`、`pi (CLI)`、`DSH (CLI)` 与 `Tivano`。
3. **开放长尾扩展层 —— 自定义 ACP 助手**
   支持接入任意遵循 Agent Client Protocol（ACP）JSON-RPC over `stdio` 协议的本地 Agent 可执行命令。

### 4. 渐进式用户自有同步
你可以完全离线使用本地文件夹，也可以按需叠加完全归自己掌控的同步方式：
- **iCloud Drive 协同**：自动识别 `.icloud` 云端占位文件并支持按需触发本地下载。
- **Git 仓库同步**：复用本机 Git 环境，一键查看仓库状态并在后台非交互式完成提交、拉取与推送。
- **客户端端到端加密（E2EE）S3 / Cloudflare R2 同步**：纯 Rust 实现的无锁多端同步引擎，同时支持标准 S3 兼容对象存储与零知识**端到端加密（E2EE v2）**（Argon2id 口令信封 + `BRK2-` 恢复密钥双封装、HKDF-SHA256 子密钥派生、ChaCha20-Poly1305 分块流式加密、XChaCha20-Poly1305 填充清单、`bereadsync1:` / `bereadsync2:` 快捷配对码，以及不破坏正文的 `.conflict-*` 冲突双保留机制）。

### 5. 静谧排版与中英双语界面
- 汲取 [quiet-md](https://github.com/s1dashu/quiet-md) 的极简阅读理念：舒展的行宽与留白、浅色/深色主题、可调侧栏不透明度与自定义快捷键。
- 原生完整支持**简体中文**与 **English** 双语界面，默认跟随 macOS 系统语言，也可在设置中随时手动切换。

---

## 系统要求

- **操作系统**：macOS 13.0（Ventura）及以上版本
- **处理器架构**：Apple Silicon（M 系列芯片 / `arm64`）

---

## 下载与安装

1. 前往 [**GitHub Releases**](https://github.com/elijah7x/beread/releases) 下载最新公证版 `.dmg` 安装镜像。
2. 打开 `.dmg`，将 **BeRead.app** 拖入 `/Applications`（应用程序）文件夹。
3. 启动 **BeRead**，在欢迎页选择打开本地文件夹、打开单个 Markdown 文件，或直接体验内置的临时示例笔记。

正式签名版本支持在应用内切换 **Stable**、**Preview** 与 **Beta** 更新渠道，所有更新包均经内嵌 Minisign 公钥密码学验签后再执行原子应用包替换。

---

## 从源码构建

### 环境准备
- Apple Silicon（`arm64`）Mac，运行 macOS 13.0+ 并已安装 Xcode Command Line Tools
- [Node.js](https://nodejs.org/) 20+ 与 [`pnpm`](https://pnpm.io/)
- [Rust](https://www.rust-lang.org/) 1.77+（`rustup` / `cargo`）

### 安装依赖与开发运行

```bash
# 安装前端依赖
pnpm install

# 启动 Vite 前端开发服务器（浏览器预览模式，自动加载 DemoVault）
pnpm dev

# 或启动完整原生 Tauri + WKWebView 桌面端开发窗口
pnpm tauri dev
```

### 本地打包 `.app` 应用

仓库默认开启了正式发版所需的更新产物签名（`bundle.createUpdaterArtifacts: true`）。外部贡献者在没有项目 Minisign 更新私钥的情况下本地打包时，可通过 `--config` 关闭更新归档产物以干净完成构建：

```bash
pnpm tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

构建完成后，应用包位于 `src-tauri/target/release/bundle/macos/BeRead.app`。

### 代码校验与测试

```bash
pnpm typecheck
pnpm test
pnpm build
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## 隐私与安全摘要

- **本地纯 `.md` 数据主权**：所有文档均以普通 `.md` 文件保存在你选择的本地目录中，BeRead 绝不将笔记内容迁入私有数据库。
- **密钥与凭据 `0600` 隔离存储**：API Key、OpenRouter PKCE 令牌、S3 访问凭据与 E2EE 包装密钥仅保存在本机 macOS `Application Support` 应用数据目录内（目录权限 `0700`、文件权限 `0600`，并启用 `O_NOFOLLOW` 拒绝符号链接），**永不写入你的 Vault 文件夹**。
- **Vault 路径沙箱与写前日志脱敏**：文件读写严格校验 Vault 根目录规范化路径；内置助手无任何 Shell 执行能力，外部 CLI/ACP 助手默认运行在 `vault_only` 权限范围；本地滚动诊断日志（位于 `~/Library/Logs/BeRead/`，严格限制在 `1 MB × 2` 以内）在落盘前自动脱敏令牌、密钥、邮箱与主目录路径，且绝不记录笔记正文、剪贴板文本或 AI 对话原文。
- **零遥测与显式联网**：应用不采集任何行为遥测数据；仅在你主动配置或触发对应功能（远程 AI 模型接口、Git 远端、S3/R2 存储桶或静态更新清单检查）时发起网络请求。

---

## 文档索引

- [产品需求与路线图（PRD）](docs/PRODUCT.md)
- [系统架构设计](docs/ARCHITECTURE.md)
- [多渠道版本更新与日志规范](docs/RELEASE_AND_LOGGING.md)
- [Tivano 桥接协议规范](docs/TIVANO_BRIDGE.md)
- 子系统设计文档：
  - [HTML 视觉块编辑与字节级写回](docs/design/HTML_BLOCK_EDITING.md)
  - [AI Agent 侧边栏与 ACP 桥接](docs/design/AI_SIDEBAR.md)
  - [视觉系统与阅读排版规范](docs/design/VISUAL_SYSTEM.md)
  - [Local-First 存储与渐进同步](docs/design/SYNC.md)
- [版本变更日志（CHANGELOG）](CHANGELOG.md)
- [编码 Agent 工程规范](AGENTS.md)

---

## 许可证

本项目采用源码可用（Source-Available）的 **MIT + NO CLAUDE License 1.0（`MITNC-1.0`）** 许可证。完整条款见 [LICENSE](LICENSE) 与 [https://github.com/the-shop/mitnc](https://github.com/the-shop/mitnc)。

前端与 Rust 第三方开源依赖的版权声明与许可证清单见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
