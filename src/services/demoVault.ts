export const DEMO_VAULT_ROOT = '/DemoVault';

export interface DemoDocumentSeed {
  path: string;
  content: string;
}

const WELCOME_MD = `---
title: Welcome to BeRead
beread_width: standard
author: BeRead Sample Vault
updated: 2026-12-01
---

# Welcome to BeRead

> **A reader for the AI era: agents create, you focus on reading** — Read structured Markdown and AI visual cards calmly, then switch to **Live Preview** (\`⌘2\`) whenever you want to refine wording directly inside a card.

BeRead keeps plain local \`.md\` files on disk as the single source of truth. AI agents can embed rich HTML visual blocks inside your notes, while you read without clutter and make surgical text edits without exposing raw \`<div>\` tags.

<div class="beread-kpi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;font-variant-numeric:tabular-nums;">
  <!-- 概览卡片 1：四种阅读与编辑视图 -->
  <div class="kpi-card" data-metric="reading-views" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:16px 18px;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
    <div class="kpi-label" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-bottom:6px;">Workspace Views · 视图模式</div>
    <div class="kpi-value" style="font-size:24px;font-weight:600;color:var(--beread-text-primary,#0f172a);line-height:1.25;">4 Modes</div>
    <div class="kpi-note" style="font-size:12px;color:var(--beread-accent-primary,#2563eb);margin-top:6px;">Read ⌘1 · Live ⌘2 · Source ⌘3 · Split ⌘⇧E</div>
  </div>
  <!-- 概览卡片 2：字节级外科手术写回 -->
  <div class="kpi-card" data-metric="byte-fidelity" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:16px 18px;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
    <div class="kpi-label" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-bottom:6px;">Surgical Writeback · 局部回写</div>
    <div class="kpi-value" style="font-size:24px;font-weight:600;color:var(--beread-text-primary,#0f172a);line-height:1.25;">100%</div>
    <div class="kpi-note" style="font-size:12px;color:var(--beread-status-added,#16a34a);margin-top:6px;">仅替换目标 UTF-8 字节区间</div>
  </div>
  <!-- 概览卡片 3：纯文本真源与隐私边界 -->
  <div class="kpi-card" data-metric="local-truth" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:16px 18px;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
    <div class="kpi-label" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-bottom:6px;">Source of Truth · 本地存储</div>
    <div class="kpi-value" style="font-size:24px;font-weight:600;color:var(--beread-text-primary,#0f172a);line-height:1.25;">Plain .md</div>
    <div class="kpi-note" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-top:6px;">外部编辑器与 CLI 随时直读直写</div>
  </div>
</div>

## Try Tag-Free Inline Editing

1. Press \`⌘2\` to switch from **Read** (\`⌘1\`) to **Live Preview**, then click any heading, value, or note inside the 3-card overview grid above and edit the text directly.
2. Press \`⌘3\` (**Source**) or \`⌘⇧E\` (**Split**) to inspect the underlying Markdown — only the edited UTF-8 span changed, while indentation, HTML comments, and YAML frontmatter stayed intact.
3. Press \`⌘J\` to open the **AI Assistant** sidebar (or select a passage in Read mode and press \`⌘L\`). After an agent edits a note, expand the block diff summary to undo individual blocks (**Undo** / **撤回**) or restore the entire turn in one click (**Undo Turn** / **撤销整轮**).

<div class="beread-checklist" style="background:var(--beread-bg-muted,#f8fafc);border:1px solid var(--beread-border-subtle,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:14px 18px;">
  <!-- 交互式快速上手清单 -->
  <div style="font-size:13px;font-weight:600;color:var(--beread-text-primary,#0f172a);margin-bottom:10px;">Quick Start Tour · 快速体验清单</div>
  <label style="display:flex;align-items:center;gap:8px;margin:6px 0;color:var(--beread-text-primary,#0f172a);font-size:14px;">
    <input type="checkbox" checked />
    <span>按 ⌘1 安静阅读文档，划选任意段落体验聚光灯 AI 胶囊（⌘L）</span>
  </label>
  <label style="display:flex;align-items:center;gap:8px;margin:6px 0;color:var(--beread-text-primary,#0f172a);font-size:14px;">
    <input type="checkbox" checked />
    <span>按 ⌘2 进入可视化编辑（Live Preview），点击上方 HTML 卡片文字原地改字</span>
  </label>
  <label style="display:flex;align-items:center;gap:8px;margin:6px 0;color:var(--beread-text-primary,#0f172a);font-size:14px;">
    <input type="checkbox" />
    <span>按 ⌘J 在 AI 侧边栏发起一次改稿，体验块级差异查看与「撤销整轮」</span>
  </label>
</div>

\`\`\`bash
# Every note in your Vault remains ordinary, Git-friendly Markdown
git diff --stat
\`\`\`
`;

const ARCHITECTURE_MD = `---
title: Architecture Brief
beread_width: wide
status: active
updated: 2026-12-01
---

# BeRead Architecture Brief

BeRead pairs a native **Tauri 2 (Rust)** backend with macOS **WKWebView** so AI agents and external tools can work directly on local \`.md\` files while complex HTML/CSS/SVG blocks render safely inside isolated Shadow DOM roots.

## Two-Layer Workspace Architecture

<section class="arch-compare" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;">
  <!-- 后端层：Tauri 2 + Rust 原生内核 -->
  <article style="background:var(--beread-bg-elevated,#ffffff);border:1.5px solid var(--beread-accent-primary,#2563eb);border-radius:var(--beread-radius-md,10px);padding:18px 20px;box-shadow:var(--beread-shadow-sm,0 1px 3px rgba(0,0,0,0.06));">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <strong style="font-size:15px;color:var(--beread-text-primary,#0f172a);">Rust Core (Tauri 2)</strong>
      <span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--beread-accent-soft,rgba(37,99,235,0.12));color:var(--beread-accent-primary,#2563eb);">System & I/O</span>
    </div>
    <p style="margin:0 0 12px;font-size:13.5px;color:var(--beread-text-secondary,#475569);line-height:1.6;">托管所有文件系统边界、并发文件监听、AI 进程/HTTPS 流式桥接与端到端加密同步。</p>
    <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--beread-text-primary,#1e293b);line-height:1.7;">
      <li>Vault 规范化路径沙箱与原子落盘</li>
      <li>FSEvents 去抖监听、自写抑制与改稿前快照</li>
      <li>独立于 Vault 之外的 0600 本地凭据隔离</li>
    </ul>
  </article>
  <!-- 前端层：macOS WKWebView + Shadow DOM -->
  <article style="background:var(--beread-bg-muted,#f8fafc);border:1px solid var(--beread-border-default,#cbd5e1);border-radius:var(--beread-radius-md,10px);padding:18px 20px;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <strong style="font-size:15px;color:var(--beread-text-primary,#0f172a);">macOS WKWebView + Shadow DOM</strong>
      <span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-subtle,#e2e8f0);color:var(--beread-text-secondary,#64748b);">Reading & UI</span>
    </div>
    <p style="margin:0 0 12px;font-size:13.5px;color:var(--beread-text-secondary,#475569);line-height:1.6;">复用 macOS 系统 WebKit 排版能力，在阅读态与 CodeMirror 6 可视化编辑态之间无缝切换。</p>
    <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--beread-text-secondary,#475569);line-height:1.7;">
      <li>Shadow DOM 样式隔离与 DOMPurify 净化</li>
      <li>Live Preview (⌘2) 下 HTML 文本节点无标签微调</li>
      <li>parse5 源码位置到 UTF-8 字节区间精确映射</li>
    </ul>
  </article>
</section>

## Four Load-Bearing Invariants

- **Byte-Preserving Surgical Edits**: Inline edits map \`parse5\` source offsets to exact UTF-8 byte ranges and patch only the targeted span.
- **Shadow DOM Isolation**: Embedded HTML blocks render inside isolated Shadow Roots with sanitized markup and \`--beread-*\` theme variables.
- **Provider-Neutral Agent Sidebar**: The built-in Rust assistant (OpenRouter PKCE / BYOK / Ollama), local CLI/App bridges (Claude Code, Codex, Agy, pi, DSH, Tivano), and Custom ACP agents share one unified streaming event and snapshot protocol, defaulting to Vault-only scope.
- **Concurrent Write Safety**: Content hash verification and dirty-buffer guards protect unsaved edits whenever external tools modify the same \`.md\` file on disk.

\`\`\`ts
// Surgical byte-range patch sent from WKWebView to Rust fs::apply_surgical_patch_bytes
const patch = {
  filePath: '/DemoVault/Welcome to BeRead.md',
  startByte: 760,
  endByte: 767,
  expectedOldUtf8: '4 Modes',
  newUtf8: 'Four Views',
};
\`\`\`
`;

const Q4_REVIEW_MD = `---
title: Q4 Product Review
beread_width: wide
quarter: 2026-Q4
owner: Reading & Knowledge Workflow
---

# Q4 Product Review

When AI agents help draft research memos, technical briefs, and weekly reviews, our day-to-day focus shifts from formatting raw markup to **calm reading, clear direction, diff review, and final-mile wording polish**.

## Workflow Capabilities Matrix

<div class="decision-matrix" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);overflow:hidden;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
  <!-- 示例结构化审阅矩阵：按 ⌘2 可直接点击单元格改字 -->
  <table style="width:100%;border-collapse:collapse;font-size:13.5px;text-align:left;font-variant-numeric:tabular-nums;">
    <thead>
      <tr style="background:var(--beread-bg-muted,#f8fafc);border-bottom:1px solid var(--beread-border-default,#e2e8f0);color:var(--beread-text-secondary,#475569);">
        <th style="padding:11px 14px;font-weight:600;">协作环节</th>
        <th style="padding:11px 14px;font-weight:600;">快捷入口</th>
        <th style="padding:11px 14px;font-weight:600;">当前状态</th>
        <th style="padding:11px 14px;font-weight:600;">使用要点</th>
      </tr>
    </thead>
    <tbody>
      <tr style="border-bottom:1px solid var(--beread-border-subtle,#f1f5f9);">
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">HTML 卡片无标签改字</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">⌘2 Live Preview</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:var(--beread-accent-soft,rgba(37,99,235,0.12));color:var(--beread-accent-primary,#2563eb);">已就绪</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">在可视化编辑模式下直接点击单元格文字修订，复杂重排交给 AI 侧栏</td>
      </tr>
      <tr style="border-bottom:1px solid var(--beread-border-subtle,#f1f5f9);">
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">改稿快照与撤回审阅</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">⌘J AI 助手</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:var(--beread-accent-soft,rgba(37,99,235,0.12));color:var(--beread-accent-primary,#2563eb);">已就绪</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">AI 改稿即时生效并记录前置快照，无需逐条点确认，随时可单块「撤回」或「撤销整轮」</td>
      </tr>
      <tr style="border-bottom:1px solid var(--beread-border-subtle,#f1f5f9);">
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">渐进式多端同步</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">⌘, 设置 → 同步</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:var(--beread-accent-soft,rgba(37,99,235,0.12));color:var(--beread-accent-primary,#2563eb);">已就绪</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">按需选用 iCloud Drive、本地 Git 同步或客户端端到端加密（E2EE）S3/R2 同步</td>
      </tr>
      <tr>
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">专有数据库与重型插件集市</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">设计边界</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:var(--beread-bg-muted,#f1f5f9);color:var(--beread-text-secondary,#475569);">刻意保持精简</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">坚守纯文本 .md 与安静阅读体验，拒绝封闭存储格式与运行时膨胀</td>
      </tr>
    </tbody>
  </table>
</div>

## Reading & Review Tips

- Use **Read** (\`⌘1\`) for distraction-free reading and text selection with the inline Spotlight Capsule (\`⌘L\`).
- Switch to **Live Preview** (\`⌘2\`) whenever you want to tweak wording inside Markdown paragraphs or embedded HTML tables like the matrix above.
- Use \`⌘⇧C\` to copy rich formatted content cleanly into Feishu or Notion documents, or \`⌘⇧P\` to print/export PDF.
`;

const PRODUCT_ROADBOOK_MD = `---
title: 产品研究路书（回溯）
beread_width: standard
category: 示例导览
updated: 2026-12-01
---

# 产品研究路书（回溯）

> 本篇串联了示例知识库中的阅读视图、页签跳转与本地协同要点。直接点击下方双向链接会在当前页签内覆盖跳转；按住 \`⌘\` 点击或鼠标中键点击可在新标签页并行对照阅读。

## 一、核心体验脉络

在以本地纯文本 Markdown 为唯一事实源的工作流中，日常高频动作主要是**沉浸阅读、跨篇对照、指示 AI 改稿与局部文字润色**：

1. **覆盖式页签与多篇对照**：默认单活动槽位覆盖切换，仅在手动固定（Pin）页签或显式新开标签（\`⌘T\` / \`⌘\`+点击 / 中键）时保留多标签，详见 [[顶栏与标签交互设计]]。
2. **局部字节回写与并发保护**：外部 CLI、同步工具与 AI 侧栏并发读写磁盘文件时，通过哈希校验、冲突提示与前置快照守护每一次改动，详见 [[本地同步与并发安全]]。
3. **静谧排版与四视图切换**：按 \`⌘1\` 安静阅读、按 \`⌘2\` 进入可视化编辑（Live Preview，可直接点击 HTML 卡片文字原地微调）、按 \`⌘3\` 查看源码、按 \`⌘⇧E\` 开启分栏对照，视觉细节见 [[产品手记/阅读器视觉规范手记|阅读器视觉规范手记]]。

## 二、典型动手路径

你可以沿着下面的链接立即体验覆盖式页签与固定标签的协作节奏：

- 先直接点击 [[顶栏与标签交互设计#覆盖式标签规则]]，观察当前未固定页签如何原地切换为目标文档。
- 右键当前页签选择**固定页签**，再点击 [本地同步与并发安全](./本地同步与并发安全.md)，确认已固定页签保持不动并在右侧自动新开活动页签。
- 按 \`⌘P\` 在当前页签快速跳转文件，按 \`⌘T\` 或点击顶栏 \`+\` 在新页签打开 [[产品手记/阅读器视觉规范手记|阅读器视觉规范手记]]。
- 如需体验英文示例与嵌入式 HTML 视觉卡片，可直接打开 [[Welcome to BeRead]]、[[Architecture Brief]] 与 [[Q4 Product Review]]。

## 三、常用操作速查

| 场景 | 默认行为 | 快捷手势 / 入口 | 延伸阅读 |
| --- | --- | --- | --- |
| 常规打开文档 | 覆盖当前未固定且干净的页签 | 单击文件树 / \`⌘P\` | [[顶栏与标签交互设计]] |
| 双篇并排核对 | 保留锚点文档并新开右侧页签 | 右键固定页签，或 \`⌘\`+点击 / \`⌘T\` | [[顶栏与标签交互设计#显式新开标签入口]] |
| 微调 HTML 卡片文字 | 不展开原始标签直接改字并局部回写 | 按 \`⌘2\` 切至可视化编辑后点击卡片文字 | [[Welcome to BeRead]] |
| 审阅 AI 改稿 | 改稿前自动快照，按需撤回无需逐条点确认 | AI 侧栏（\`⌘J\`）点击「撤回」或「撤销整轮」 | [[本地同步与并发安全]] |
`;

const TOPBAR_TAB_DESIGN_MD = `---
title: 顶栏与标签交互设计
beread_width: standard
category: 交互导览
updated: 2026-12-01
---

# 顶栏与标签交互设计

顶栏页签的目标不是复刻网页浏览器，而是让文档切换保持**低打扰、可预测、零清理负担**。总览导读见 [[产品研究路书（回溯）]]。

## 覆盖式标签规则

常规文档导航遵循以下三条清晰规则：

- **当前标签未固定且干净**：从左侧文件树、快速切换（\`⌘P\`）、全库搜索（\`⌘⇧F\`）或正文链接跳转时，直接在当前页签内替换为目标文档，避免不知不觉堆积十几个临时标签。
- **当前标签已固定**：固定页签视为长期参考锚点，点击其他文档不会覆盖它，而是复用右侧最近一个未固定页签或自动新建活动页签。
- **目标文档已在打开列表中**：无论是否固定，直接聚焦到已有页签，不产生重复页签。

## 显式新开标签入口

当需要多篇文档对照阅读时，所有导航入口均支持一致的新开手势：

1. **快捷键与顶栏**：按 \`⌘T\` 或点击顶栏新建页签按钮 \`+\`，以“新页签模式”唤起快速跳转。
2. **文件树侧栏**：使用 \`⌘\` / \`Ctrl\` + 点击、鼠标中键点击，或在右键菜单中选择**在新标签页打开**。
3. **正文与搜索**：在阅读模式（\`⌘1\`）与搜索弹窗中对双向链接（如 [[本地同步与并发安全]]）或相对 Markdown 链接使用 \`⌘\`+点击 / 中键点击；在可视化编辑模式（\`⌘2\`）中双向链接使用 \`⌘\`+点击，普通 Markdown 链接使用 \`⌘⇧\`+点击或中键。

## 与阅读视效的配合

- 页签与顶栏保持轻量齐平的层级，把视觉重心留给正文排版。
- 紧凑的右侧视图与工具控件为中英文长标题（如 [[产品研究路书（回溯）]]）预留充足显示空间。
- 排版与主题细节可继续阅读 [阅读器视觉规范手记](./产品手记/阅读器视觉规范手记.md)。
`;

const LOCAL_SYNC_SAFETY_MD = `---
title: 本地同步与并发安全
beread_width: standard
category: 架构与安全
updated: 2026-12-01
---

# 本地同步与并发安全

BeRead 始终以磁盘上的纯文本 \`.md\` 文件为唯一事实源。当你在前台阅读或微调文档时，终端 CLI 代理、外部编辑器或同步服务可能同时读写同一目录。架构概览见 [[Architecture Brief]] 与 [[产品研究路书（回溯）]]。

## 外科手术式局部回写

- 在可视化编辑模式（\`⌘2\`）下微调段落或 HTML 卡片文字时，只替换目标 UTF-8 字节区间，绝不将整篇文档经由有损 AST 重新序列化。
- 未触碰的 YAML Frontmatter、空行、列表缩进与 HTML 注释保持逐字节不变，生成的 \`git diff\` 干净清晰。
- 每次落盘前均校验期望旧文本与文件 SHA-256 指纹，一旦磁盘内容已发生外部变化即拒绝静默覆盖。

## 并发保护、撤回审阅与渐进同步

1. **磁盘监听与未保存保护**：文件监听器捕获外部写入后，干净页签会自动平滑刷新并保持阅读滚动锚点；若当前页签含有未保存编辑，则提示保留本地草稿或重新加载磁盘版本。
2. **改稿前快照与撤回式审阅**：AI 助手（\`⌘J\`）修改文档前会自动保存基准快照。修改完成后可在侧栏展开差异预览，对单个块点击**撤回**，或一键点击**撤销整轮**恢复至改稿前状态。
3. **渐进式用户自有同步**：除直接放入 iCloud Drive 目录或使用一键本地 Git 同步外，还可在设置中配置 S3 / Cloudflare R2 同步及客户端端到端加密（E2EE），并发编辑冲突会安全保留为 \`.conflict-*\` 副本而不破坏原稿。

相关排版与主题说明可继续查阅 [[产品手记/阅读器视觉规范手记|阅读器视觉规范手记]] 或返回 [[Welcome to BeRead]]。
`;

const VISUAL_SPEC_NOTE_MD = `---
title: 阅读器视觉规范手记
beread_width: standard
category: 产品手记
updated: 2026-12-01
---

# 阅读器视觉规范手记

> 本篇位于 \`产品手记/\` 子目录下，方便体验嵌套文件夹浏览、相对路径跳转与深浅色主题切换效果。

## 一、轻量克制的工作区界面

- **低噪声顶栏**：活动页签通过清晰的字重对比与细腻底边层次区分，让窗口边框与工具镀层自然退居幕后。
- **按需展开侧栏**：左侧目录树（\`⌘\\\`）与右侧 AI 助手（\`⌘J\`）均可随时收起；按 \`⌘⇧Enter\` 可一键进入专注阅读模式。
- **中英双语与快捷键定制**：在设置（\`⌘,\`）中可随时切换简体中文 / English 界面语言、主题外观、侧栏不透明度与自定义快捷键。

## 二、排版层级与 Shadow DOM 卡片

1. 正文默认采用舒展的标准阅读列宽（\`standard\`）；包含宽表格或多列卡片的文档可在 Frontmatter 中声明 \`beread_width: wide\`。
2. 中英文混排与代码片段保持清晰层次，减弱多余装饰线干扰。
3. 嵌入式 HTML 视觉卡片严格隔离在 Shadow DOM 中，通过 \`--beread-*\` 语义变量自动响应浅色与深色模式；按 \`⌘2\` 切至可视化编辑即可直接点击卡片内文字微调。

## 延伸阅读

- 返回总览：[[产品研究路书（回溯）]]
- 页签切换规则：[[顶栏与标签交互设计]]
- 并发写入与同步保护：[本地同步与并发安全](../本地同步与并发安全.md)
`;

export const INITIAL_DEMO_DOCUMENTS: ReadonlyArray<DemoDocumentSeed> = [
  {
    path: `${DEMO_VAULT_ROOT}/产品研究路书（回溯）.md`,
    content: PRODUCT_ROADBOOK_MD,
  },
  {
    path: `${DEMO_VAULT_ROOT}/顶栏与标签交互设计.md`,
    content: TOPBAR_TAB_DESIGN_MD,
  },
  {
    path: `${DEMO_VAULT_ROOT}/本地同步与并发安全.md`,
    content: LOCAL_SYNC_SAFETY_MD,
  },
  {
    path: `${DEMO_VAULT_ROOT}/产品手记/阅读器视觉规范手记.md`,
    content: VISUAL_SPEC_NOTE_MD,
  },
  {
    path: `${DEMO_VAULT_ROOT}/Welcome to BeRead.md`,
    content: WELCOME_MD,
  },
  {
    path: `${DEMO_VAULT_ROOT}/Architecture Brief.md`,
    content: ARCHITECTURE_MD,
  },
  {
    path: `${DEMO_VAULT_ROOT}/Q4 Product Review.md`,
    content: Q4_REVIEW_MD,
  },
];

export function createInitialDemoFilesMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const doc of INITIAL_DEMO_DOCUMENTS) {
    map.set(doc.path, doc.content);
  }
  return map;
}
