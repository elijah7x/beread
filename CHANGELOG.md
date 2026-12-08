# Changelog

All notable changes to BeRead are documented in this file.

## [Unreleased]

### English

#### New features
- Release channel switching across Stable, Preview, and Beta with automatic non-downgrade graduation.
- One-click redacted diagnostics log export from the diagnostics panel.

#### Refinements
- Bilingual release notes presentation prioritizing Simplified Chinese in the version view.
- Automatic 1 MB × 2 rolling log rotation with expanded credential and path redaction.

#### Bug fixes
- Settings scrollbars remain hidden while idle instead of staying visible on hover.

### 简体中文

#### 新功能
- 版本设置支持在 Stable、Preview 与 Beta 更新渠道间切换，切回更稳定渠道时保持不降级平滑过渡。
- 诊断面板支持一键导出已脱敏的诊断日志。

#### 优化改进
- 版本更新说明支持中英双语结构并优先呈现简体中文内容。
- 本地滚动日志调整为 1 MB × 2 双文件轮转，并扩展凭据与路径脱敏覆盖。

#### 问题修复
- 设置页面滚动条在静止状态下自动隐藏，不再因悬停持续显示。

## [0.1.0] - 2026-12-01

### English

#### New features
- Local-first Markdown reading and editing workspace with folder tree navigation, quick switching, outline, and full-text search.
- Interactive visual cards rendered inside Markdown documents while preserving the original plain-text format.
- Built-in AI assistant sidebar for document Q&A and rewriting around the active note or selected passage.
- Automatic pre-edit snapshots before AI revisions with block-level diff review and one-click restore.
- In-app update checking and restart-to-install workflow.

#### Refinements
- Native macOS window styling with calm reading typography and flexible page width controls.
- One-click Git repository sync and on-demand iCloud Drive document downloads.

### 简体中文

#### 新功能
- 本地优先的 Markdown 阅读与编辑工作区，支持目录树浏览、快速切换、文档大纲与全文检索。
- 文档内直接呈现与微调可视化卡片块，同时保持原始 Markdown 纯文本格式不变。
- 内置 AI 助手侧边栏，围绕当前文档与选中内容进行问答与改写。
- AI 改稿前自动保留修订快照，支持逐块对比差异与一键恢复。
- 应用内版本检查与重启更新流程。

#### 优化改进
- 贴合 macOS 窗口风格的简洁界面、舒展的阅读排版与灵活的页面宽度调节。
- 一键同步本地 Git 仓库与按需下载 iCloud Drive 文档。
