# BeRead

> **Written by AI, made to BeRead.**
> *由 AI 撰写，为人而读。*

[English](README.md) · [简体中文](README.zh-CN.md)

BeRead 是一款面向 AI 时代的轻量、克制、原生体验的 Markdown 阅读、审阅与微调工作区。产品以 macOS 为优先平台，基于 **Tauri 2 + Rust + 系统 WebKit** 构建，让本地纯 `.md` 文档既具备出色的阅读与视觉呈现，又能与本地 AI Agent 无缝协作。

---

## 核心理念

在 AI 时代，知识文档的工作流正在发生角色反转：

- **AI 承担更多的撰写与整理**：起草分析报告、综合调研材料、重构目录结构，并生成富视觉排版块。
- **人类专注于阅读、审阅、指挥与微调**：高效阅读高密度内容、向侧边栏 Agent 下达修改指令、审阅变更差异，并在页面上直接完成轻量的文字润色。

BeRead 围绕这一新循环而设计：提供安静舒朗的阅读排版、与本地 Agent 的低摩擦协作，以及不破坏原始 Markdown 文件的就地微调能力。

## 四大核心支柱

1. **优雅的 Markdown 与无标签 HTML 块就地编辑**
   支持常规 Markdown 与 Shadow DOM 隔离的嵌入式 HTML 视觉块（对比卡片、结构化简报、重点提示等）。点击渲染后的块内文字即可直接修改措辞，而不会瞬间坍缩成满屏源码标签。
2. **类 Claudian 的 AI Agent 侧边栏（三层无锁定接入体系）**
   提供原生集成的侧边协作面板与画布内聚光灯胶囊，通过 Rust 统一、供应商无关的协议同时支持三层 AI 接入：
   - **零门槛内置层**：**BeRead 内置助手**（Rust 原生流式 HTTPS 微内核 + 4 个受限文档手术刀工具 `read_doc`/`search_vault`/`surgical_edit`/`upsert_html_block`，支持 OpenRouter OAuth PKCE 一键授权、标准 BYOK API Key 与本地 Ollama；密钥仅存本地应用数据目录 `0600` 文件、永不进入 Vault、绝不开放任意 Shell 执行）。
   - **本地主力 CLI / App 桥接层**：`Claude Code (CLI)`、`Codex (CLI)`、`Agy (CLI)`、`pi (CLI)`、`DSH (CLI)` 与 `Tivano`。
   - **开放长尾扩展层**：**自定义 ACP 助手**（任意兼容 Agent Client Protocol JSON-RPC over stdio 的本地 Agent 命令）。
3. **视觉克制与阅读人体工学**
   从 `quiet-md` 的极简阅读理念中汲取灵感：克制的界面镀层、舒适的栏宽与行距、清晰的排版层级，让工具退居幕后，让内容成为绝对主角。
4. **Local-First 纯 `.md` 与渐进式用户自有同步**
   全部内容始终以本地文件夹中的纯 `.md` 文件保存，无专有数据库与平台锁定。同步能力按 **iCloud Drive → 原生 Rust Git 同步 → 客户端端到端加密 S3/R2** 渐进演进。

## 项目状态

**早期基础与架构设计阶段。**
当前仓库聚焦于确立产品 PRD、系统架构与核心子系统设计文档，随后将进入 Phase 0 原型验证与开发。

## 文档索引

- [产品需求与路线图（PRD）](docs/PRODUCT.md)
- [系统架构设计](docs/ARCHITECTURE.md)
- 子系统设计文档：
  - [HTML 视觉块编辑与字节级写回](docs/design/HTML_BLOCK_EDITING.md)
  - [AI Agent 侧边栏与 ACP 桥接](docs/design/AI_SIDEBAR.md)
  - [视觉系统与阅读排版规范](docs/design/VISUAL_SYSTEM.md)
  - [Local-First 存储与渐进同步](docs/design/SYNC.md)
- [编码 Agent 工程规范](AGENTS.md)

## 许可证

本项目采用 MITNC-1.0 许可证。详见 [LICENSE](LICENSE) 与 [https://github.com/the-shop/mitnc](https://github.com/the-shop/mitnc)。
