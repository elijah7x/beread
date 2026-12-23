# Changelog

All notable changes to BeRead are documented in this file.

## [Unreleased]

## [0.2.7] - 2026-12-23

### English

#### Bug fixes
- Files opened on their own now refresh when another app changes them, even with no vault open.
- Reopening BeRead with no vault open shows the last file again instead of a blank page.
- Restarting after an in-app update no longer leaves a second BeRead icon in the Dock next to the pinned one.

### 简体中文

#### 问题修复
- 单独打开的文件被其他程序修改后会实时刷新，没有打开知识库时也一样。
- 没有打开知识库时重新启动，上次打开的文件会正常显示，不再是一片空白。
- 应用内更新重启后，程序坞里不再在固定图标之外多出一个 BeRead。

## [0.2.6] - 2026-12-23

### English

#### Refinements
- The installer window has a new look: an open book, with BeRead on one page and Applications on the other.

#### Bug fixes
- A `<br>` at the end of a line no longer adds an extra blank row in reading or editing, so line spacing in AI-written documents stays even.

### 简体中文

#### 优化改进
- 安装窗口换了新设计：一本摊开的书，BeRead 与「应用程序」各在一页。

#### 问题修复
- 行尾的 `<br>` 在阅读和编辑时不再多出一行空白，AI 写的文档行距恢复整齐。

## [0.2.5] - 2026-12-23

### English

#### Bug fixes
- A table cell draft now follows its row when rows are reordered externally, and is never written into a different row.
- If the edited row is gone or cannot be identified, the draft is backed up with the document and a visible warning is shown.

### 简体中文

#### 问题修复
- 表格行被外部重新排序时，正在编辑的单元格草稿会跟随原来的行，不再写进别的行。
- 原来的行已被删除或无法确认时，草稿会连同文档一起备份，并弹出明确提示。

## [0.2.4] - 2026-12-22

### English

#### Bug fixes
- Fixed the 0.2.3 in-app update package, which downloaded but could not be installed.

### 简体中文

#### 问题修复
- 修复 0.2.3 的应用内更新包能下载但无法安装的问题。

## [0.2.3] - 2026-12-22

### English

#### Bug fixes
- Text typed while a vault is being switched is no longer lost: the last edits are saved first, and the editor pauses until the switch finishes.
- A tab that receives new text while it is being closed or removed by sync now stays open with that text.
- Choosing "Reload" on a file conflict now also backs up anything typed while the reload was running.
- Table cell edits are no longer dropped when you click a table button mid-edit, and are carried along or reported when the table changes underneath them.

### 简体中文

#### 问题修复
- 修复切换知识库期间输入的文字可能丢失的问题：会先保存最后的修改，切换完成前编辑区暂停输入。
- 标签页在关闭或被同步移除的过程中若又有新输入，现在会保持打开并保留内容。
- 文件冲突时选择重新加载，加载途中新输入的内容现在也会一并备份。
- 正在编辑表格单元格时点击表格按钮，不再丢失刚输入的内容；编辑途中表格发生变化时，草稿会随原单元格保留或给出提示。

## [0.2.2] - 2026-12-22

### English

#### Bug fixes
- Extended the input method fix to table cells, HTML blocks, the HTML source box, the AI composer, and sidebar naming: an interrupted composition no longer blocks keys or holds back edits.
- Clicking another line in the middle of a composition no longer leaves the edit unsaved until the next key press.
- Pressing Enter or Escape for an input method candidate no longer sends the selection prompt, submits the sync unlock form, or closes link and image popovers, menus, and draft notices.

### 简体中文

#### 问题修复
- 输入法卡死修复扩展到表格单元格、HTML 块、HTML 源码框、AI 输入框和侧栏命名：组词意外中断后，按键不再失效，修改也不再滞留。
- 组词途中点击其他行后，已输入内容会及时保存，不必等到下一次按键。
- 用回车或 Esc 操作输入法候选词时，不再误发圈选提问、误提交同步解锁，也不再误关链接与图片弹窗、菜单和草稿提示。

## [0.2.1] - 2026-12-22

### English

#### Bug fixes
- Fixed arrow keys, delete, and typing getting stuck, and edits not being saved promptly, after using an input method on a Live Preview line that contains `<br>` or other inline rendered content.

### 简体中文

#### 问题修复
- 修复可视化编辑中，在含有 `<br>` 等行内渲染内容的行使用输入法后，方向键、删除和输入全部失效，以及内容未能及时保存的问题。

## [0.2.0] - 2026-12-22

### English

#### New features
- Client-side end-to-end encrypted (E2EE) S3 and Cloudflare R2 vault sync with Argon2id passphrase wrapping, `BRK2-` recovery keys, `bereadsync1:` / `bereadsync2:` quick pairing codes, and non-destructive `.conflict-*` file preservation.
- Full bilingual Simplified Chinese and English user interface with automatic system-language detection and an in-app language switcher in Settings.
- First-launch desktop welcome screen for opening a local folder, opening standalone Markdown files, or exploring temporary sample notes.
- Release channel switching across Stable, Preview, and Beta with Minisign signature verification and automatic non-downgrade graduation.
- One-click redacted diagnostics summary export from the diagnostics panel.

#### Refinements
- Hardened three-tier AI sidebar compatibility and safety across the built-in Rust assistant (OpenRouter OAuth PKCE, BYOK HTTPS endpoints, local Ollama), local CLI/App bridges, and Custom ACP over stdio, enforcing default Vault-only scope, `0600` credential storage outside the Vault, and undo-first turn/block review.
- Refined Read, Live Preview, Source, and Split workflows alongside cover-unless-pinned tabs, customizable keyboard shortcuts, and a cleaner borderless settings layout.
- Locale-aware bilingual release notes presentation in the version view.
- Asynchronous `1 MB × 2` rolling log rotation (`beread.log` and `beread.log.1`) with expanded pre-write credential and home-path redaction.

#### Bug fixes
- Opening a folder that contains a Git repository no longer asks you to install Apple's developer tools; Git status stays hidden when Git isn't available.
- Settings scrollbars remain hidden while idle instead of staying visible on hover.
- Preserved unsaved drafts and saved vault preferences when concurrent external edits occur or a previously opened vault path is unavailable.

### 简体中文

#### 新功能
- 新增支持客户端端到端加密（E2EE）的 S3 / Cloudflare R2 知识库同步，提供 Argon2id 口令加密、`BRK2-` 恢复密钥、`bereadsync1:` / `bereadsync2:` 快捷配对码及不覆写正文的 `.conflict-*` 冲突副本保留。
- 新增完整简体中文与 English 双语界面，支持自动跟随系统语言及在设置中手动切换界面语言。
- 新增桌面端首次启动欢迎引导，支持直接打开本地文件夹、打开单个 Markdown 文件或体验临时示例笔记。
- 版本设置支持在 Stable、Preview 与 Beta 更新渠道间切换，配合 Minisign 签名校验并在切回更稳定渠道时保持不降级平滑过渡。
- 诊断面板支持一键导出已脱敏的诊断日志摘要。

#### 优化改进
- 增强三层 AI 侧边栏兼容性与安全边界：覆盖内置 Rust 助手（OpenRouter OAuth PKCE、BYOK HTTPS 接口、本地 Ollama）、本地 CLI/App 桥接与自定义 ACP 协议，默认启用仅限当前知识库（Vault-only）权限隔离、Vault 外部 `0600` 凭据存储与撤回式变更审阅。
- 打磨阅读、可视化编辑（Live Preview）、源码与分栏视图切换体验，优化覆盖式页签、自定义快捷键及去分割线的轻量设置页层级。
- 版本更新说明支持中英双语结构并按当前界面语言智能呈现。
- 本地滚动日志采用后台异步写入与 `1 MB × 2` 双文件轮转（`beread.log` 与 `beread.log.1`），并扩展落盘前凭据与主目录路径脱敏覆盖。

#### 问题修复
- 修复打开含 Git 仓库的文件夹时弹出 Apple 开发者工具安装提示的问题；没有可用的 Git 时会隐藏 Git 状态。
- 设置页面滚动条在静止状态下自动隐藏，不再因悬停持续显示。
- 修复外部并发改稿或历史知识库路径不可用时的边界保护，避免静默覆盖未保存草稿或冲掉已记住的知识库配置。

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
