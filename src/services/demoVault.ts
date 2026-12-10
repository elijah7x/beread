export const DEMO_VAULT_ROOT = '/DemoVault';

export interface DemoDocumentSeed {
  path: string;
  content: string;
}

const WELCOME_MD = `---
title: Welcome to BeRead
beread_width: standard
author: BeRead Demo Vault
updated: 2026-11-22
---

# Welcome to BeRead

> *Written by AI, made to BeRead.* — 安静阅读 AI 生成的结构化 Markdown，点击卡片里的任何文字或数字即可无标签就地微调。

BeRead treats plain local \`.md\` files on disk as the single source of truth. AI agents can write rich embedded HTML visual blocks directly inside your notes, while you read calmly and make surgical text tweaks without ever seeing raw \`<div>\` tags.

<div class="beread-kpi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;font-variant-numeric:tabular-nums;">
  <!-- 指标卡片 1：首屏渲染延迟 -->
  <div class="kpi-card" data-metric="render-latency" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:16px 18px;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
    <div class="kpi-label" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-bottom:6px;">P99 首屏渲染延迟</div>
    <div class="kpi-value" style="font-size:26px;font-weight:600;color:var(--beread-text-primary,#0f172a);line-height:1.2;">14ms</div>
    <div class="kpi-note" style="font-size:12px;color:var(--beread-status-added,#16a34a);margin-top:6px;">较上月优化 38%</div>
  </div>
  <!-- 指标卡片 2：字节回写保真度 -->
  <div class="kpi-card" data-metric="byte-fidelity" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:16px 18px;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
    <div class="kpi-label" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-bottom:6px;">未修改行零污染率</div>
    <div class="kpi-value" style="font-size:26px;font-weight:600;color:var(--beread-text-primary,#0f172a);line-height:1.2;">100%</div>
    <div class="kpi-note" style="font-size:12px;color:var(--beread-accent-primary,#2563eb);margin-top:6px;">仅改写目标 UTF-8 区间</div>
  </div>
  <!-- 指标卡片 3：常驻内存占用 -->
  <div class="kpi-card" data-metric="memory-rss" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:16px 18px;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
    <div class="kpi-label" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-bottom:6px;">WKWebView 常驻内存</div>
    <div class="kpi-value" style="font-size:26px;font-weight:600;color:var(--beread-text-primary,#0f172a);line-height:1.2;">12.4 MB</div>
    <div class="kpi-note" style="font-size:12px;color:var(--beread-text-secondary,#64748b);margin-top:6px;">复用 macOS 系统 WebKit</div>
  </div>
</div>

## Try Tag-Free Inline Editing

1. Click any number or Chinese label in the 3-column KPI grid above (for example \`14ms\` or \`较上月优化 38%\`) and type directly.
2. Switch to **Source** mode in the top bar to verify that only those exact bytes changed — indentation, HTML comments, and YAML frontmatter stay untouched.
3. Open the **AI Sidebar** on the right and ask the simulated agent to update a metric or summarize this brief, then test **Revert Turn**.

<div class="beread-checklist" style="background:var(--beread-bg-muted,#f8fafc);border:1px solid var(--beread-border-subtle,#e2e8f0);border-radius:var(--beread-radius-md,10px);padding:14px 18px;">
  <!-- 交互式任务检查清单 -->
  <div style="font-size:13px;font-weight:600;color:var(--beread-text-primary,#0f172a);margin-bottom:10px;">V1 Daily-Driver 核心闭环检查</div>
  <label style="display:flex;align-items:center;gap:8px;margin:6px 0;color:var(--beread-text-primary,#0f172a);font-size:14px;">
    <input type="checkbox" checked />
    <span>Shadow DOM 样式隔离：浅色/深色外观与窗口不透明度即时穿透</span>
  </label>
  <label style="display:flex;align-items:center;gap:8px;margin:6px 0;color:var(--beread-text-primary,#0f172a);font-size:14px;">
    <input type="checkbox" checked />
    <span>外科手术式回写：中文 IME 组词与 UTF-8 偏移精确对齐</span>
  </label>
  <label style="display:flex;align-items:center;gap:8px;margin:6px 0;color:var(--beread-text-primary,#0f172a);font-size:14px;">
    <input type="checkbox" />
    <span>在右侧 AI 侧边栏发起一次修改并体验 Revert Turn</span>
  </label>
</div>

\`\`\`bash
# Every file in your Vault remains ordinary Markdown
git diff --stat
\`\`\`
`;

const ARCHITECTURE_MD = `---
title: Architecture Brief
beread_width: wide
status: active
updated: 2026-11-22
---

# BeRead Architecture Brief

BeRead combines **Tauri 2 (Rust)** with macOS native **WKWebView** so local AI agents can freely edit Markdown files on disk while the reader renders complex HTML/CSS/SVG blocks cleanly inside Shadow DOM roots.

## Runtime Comparison

<section class="arch-compare" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;">
  <!-- 选定方案：Tauri 2 + macOS WKWebView -->
  <article style="background:var(--beread-bg-elevated,#ffffff);border:1.5px solid var(--beread-accent-primary,#2563eb);border-radius:var(--beread-radius-md,10px);padding:18px 20px;box-shadow:var(--beread-shadow-sm,0 1px 3px rgba(0,0,0,0.06));">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <strong style="font-size:15px;color:var(--beread-text-primary,#0f172a);">Tauri 2 + WKWebView</strong>
      <span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--beread-accent-soft,rgba(37,99,235,0.12));color:var(--beread-accent-primary,#2563eb);">Selected</span>
    </div>
    <p style="margin:0 0 12px;font-size:13.5px;color:var(--beread-text-secondary,#475569);line-height:1.6;">复用系统级 WebKit 与 Rust tokio 异步宿主，兼顾原生桌面轻量与完整 CSS Grid / Shadow DOM 保真度。</p>
    <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--beread-text-primary,#1e293b);line-height:1.7;">
      <li>安装包体积：约 10 MB</li>
      <li>原生支持 contenteditable="plaintext-only"</li>
      <li>Rust 托管 FSEvents 去抖与 Pre-Turn 快照</li>
    </ul>
  </article>
  <!-- 备选对比：Electron + Chromium -->
  <article style="background:var(--beread-bg-muted,#f8fafc);border:1px solid var(--beread-border-default,#cbd5e1);border-radius:var(--beread-radius-md,10px);padding:18px 20px;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <strong style="font-size:15px;color:var(--beread-text-primary,#0f172a);">Electron + Chromium</strong>
      <span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-subtle,#e2e8f0);color:var(--beread-text-secondary,#64748b);">Rejected</span>
    </div>
    <p style="margin:0 0 12px;font-size:13.5px;color:var(--beread-text-secondary,#475569);line-height:1.6;">每个窗口捆绑独立 Chromium 与 Node.js 运行时，作为常驻阅读与协作工具内存与包体开销过高。</p>
    <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--beread-text-secondary,#475569);line-height:1.7;">
      <li>安装包体积：120–180 MB</li>
      <li>常驻内存：180–300+ MB</li>
      <li>缺少 macOS 原生材质轻量集成</li>
    </ul>
  </article>
</section>

## Four Load-Bearing Invariants

- **Byte-Preserving Surgical Edits**: Inline edits map UTF-16 \`parse5\` offsets to UTF-8 file byte ranges and replace only the target span.
- **Shadow DOM Isolation**: Every AI HTML block renders inside an open Shadow Root with sanitized nodes and \`--beread-*\` CSS tokens.
- **Provider-Neutral Agent Sidebar**: Claude Code (CLI), Codex (CLI), Agy (CLI), pi (CLI), DSH (CLI), and Tivano run behind a single \`UnifiedAgentEvent\` stream contract.
- **Concurrent Write Safety**: Dirty-buffer guards prevent overwriting unsaved human edits when external CLIs touch the same \`.md\` file.

\`\`\`ts
// Surgical patch contract between WKWebView and Rust fs::surgical
const patch = {
  filePath: '/DemoVault/Welcome to BeRead.md',
  startByte: 1024,
  endByte: 1028,
  expectedOldText: '14ms',
  newText: '11ms',
};
\`\`\`
`;

const Q4_REVIEW_MD = `---
title: Q4 Product Review
beread_width: wide
quarter: 2026-Q4
owner: Product & Engineering
---

# Q4 Product Review

As AI agents increasingly draft research memos, RFCs, and weekly reviews, the human role shifts from typing every line to **reading, directing agents, reviewing diffs, and making final-mile text tweaks**.

## Product Decision Matrix

<div class="decision-matrix" style="background:var(--beread-bg-elevated,#ffffff);border:1px solid var(--beread-border-default,#e2e8f0);border-radius:var(--beread-radius-md,10px);overflow:hidden;box-shadow:var(--beread-shadow-sm,0 1px 2px rgba(0,0,0,0.04));">
  <!-- Q4 产品边界与优先级决策矩阵 -->
  <table style="width:100%;border-collapse:collapse;font-size:13.5px;text-align:left;font-variant-numeric:tabular-nums;">
    <thead>
      <tr style="background:var(--beread-bg-muted,#f8fafc);border-bottom:1px solid var(--beread-border-default,#e2e8f0);color:var(--beread-text-secondary,#475569);">
        <th style="padding:11px 14px;font-weight:600;">能力项</th>
        <th style="padding:11px 14px;font-weight:600;">目标版本</th>
        <th style="padding:11px 14px;font-weight:600;">结论</th>
        <th style="padding:11px 14px;font-weight:600;">核心取舍说明</th>
      </tr>
    </thead>
    <tbody>
      <tr style="border-bottom:1px solid var(--beread-border-subtle,#f1f5f9);">
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">HTML 块无标签文本微调</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">V1 MVP</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:var(--beread-accent-soft,rgba(37,99,235,0.12));color:var(--beread-accent-primary,#2563eb);">必须交付</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">点击直接改文案与数字，复杂布局调整一键交给侧边栏 AI</td>
      </tr>
      <tr style="border-bottom:1px solid var(--beread-border-subtle,#f1f5f9);">
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">Pre-AI-Turn 快照与回滚</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">V1 MVP</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:var(--beread-accent-soft,rgba(37,99,235,0.12));color:var(--beread-accent-primary,#2563eb);">必须交付</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">Agent 改写磁盘前保留基准快照，支持单轮一键回退</td>
      </tr>
      <tr style="border-bottom:1px solid var(--beread-border-subtle,#f1f5f9);">
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">Rust 原生 Git 自动同步</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">V2</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:var(--beread-bg-muted,#f1f5f9);color:var(--beread-text-secondary,#475569);">延后一阶</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">V1 先以本地文件夹 + iCloud 目录协同验证核心闭环</td>
      </tr>
      <tr>
        <td style="padding:11px 14px;font-weight:500;color:var(--beread-text-primary,#0f172a);">可视化拖拽建站 / 插件集市</td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#64748b);">Non-Goal</td>
        <td style="padding:11px 14px;"><span style="padding:2px 8px;border-radius:999px;font-size:12px;background:rgba(220,38,38,0.08);color:var(--beread-status-danger,#dc2626);">明确不做</span></td>
        <td style="padding:11px 14px;color:var(--beread-text-secondary,#475569);">保持安静阅读定位，拒绝重型编辑器与第三方运行时膨胀</td>
      </tr>
    </tbody>
  </table>
</div>

## Next Quarter Focus

- Validate zero-churn round-trip edits across 500-line documents with mixed CJK prose and SVG diagrams.
- Tune \`quiet-md\` typography tokens across light/dark appearances and 0–100% window opacity levels.
- Expand ACP / JSON-RPC adapter coverage for local \`claude\`, \`codex\`, \`agy\`, \`pi\`, and \`dsh\` binaries.
`;

const PRODUCT_ROADBOOK_MD = `---
title: 产品研究路书（回溯）
beread_width: standard
category: 产品研究
updated: 2026-12-01
---

# 产品研究路书（回溯）

> 本篇用于串联阅读体验、顶栏标签与本地协同的核心演进结论。直接点击下方双向链接会在当前页签内覆盖跳转；按住 \`⌘\` 点击或中键点击可在新标签页并行对照阅读。

## 一、核心设计脉络

在以本地 Markdown 为唯一事实源的工作流中，用户大部分时间处于**连续阅读、回溯引用与局部校对**状态，而非像浏览器一样同时堆积十几个网页标签。围绕这一判断，当前版本的演进收束在三条主线上：

1. **顶栏与覆盖式标签模型**：默认单槽位覆盖切换，仅在手动固定（Pin）或显式新开标签（\`⌘T\` / \`⌘\`+点击 / 中键）时保留并行标签，详见 [[顶栏与标签交互设计]]。
2. **本地并发与回写安全**：外部 CLI 与 AI 侧栏随时会改写磁盘文件，必须通过哈希校验与局部字节替换守住未保存改动，详见 [[本地同步与并发安全]]。
3. **静谧阅读排版体系**：在浅色、深色与半透明窗口之间维持克制的文字层级与低噪声工具 chrome，详见 [[产品手记/阅读器视觉规范手记|阅读器视觉规范手记]]。

## 二、典型对照路径

你可以沿着下面的链接验证覆盖式切换与固定标签的协作节奏：

- 先直接点击 [[顶栏与标签交互设计#覆盖式标签规则]]，观察当前标签页如何原地替换为目标文档。
- 右键当前标签选择**固定页签**，再点击 [本地同步与并发安全](./本地同步与并发安全.md)，确认已固定页签保持不动并新开右侧活动标签。
- 按 \`⌘P\` 在当前标签快速跳转，按 \`⌘T\` 或点击顶栏 \`+\` 在新标签页打开 [[产品手记/阅读器视觉规范手记|阅读器视觉规范手记]]。
- 如需回看英文基线文档，可直接对照 [[Welcome to BeRead]]、[[Architecture Brief]] 与 [[Q4 Product Review]]。

## 三、阶段决策摘录

| 主题 | 旧行为 | 现行约定 | 对应文档 |
| --- | --- | --- | --- |
| 打开新文档 | 每次点击都追加新标签 | 默认覆盖当前未固定标签 | [[顶栏与标签交互设计]] |
| 并行对照阅读 | 依赖不断关闭多余标签 | 固定关键页签或 \`⌘\`+点击新开 | [[顶栏与标签交互设计#显式新开标签入口]] |
| 外部磁盘改动 | 容易触发整篇重写风险 | 仅替换目标字节区间并保留快照 | [[本地同步与并发安全]] |
| 顶栏视觉重量 | 凸起胶囊块叠加右侧宽控件 | 齐平编辑式标签与紧凑控件组 | [[产品手记/阅读器视觉规范手记|阅读器视觉规范手记]] |
`;

const TOPBAR_TAB_DESIGN_MD = `---
title: 顶栏与标签交互设计
beread_width: standard
category: 交互规范
updated: 2026-12-01
---

# 顶栏与标签交互设计

顶栏的目标不是复刻浏览器，而是让文档切换保持**低打扰、可预测、零清理负担**。完整背景见 [[产品研究路书（回溯）]]。

## 覆盖式标签规则

借鉴 Obsidian 的单活动槽位习惯，常规导航遵循以下三条状态转移：

- **当前标签未固定且干净**：从侧栏、快速切换（\`⌘P\`）、全文搜索或正文中直接点击链接时，直接在当前标签内替换为目标文档。
- **当前标签已固定**：固定标签视为长期锚点，点击其他文档不会覆盖它，而是复用右侧最近一个未固定标签或自动新建活动标签。
- **目标文档已在打开列表中**：无论是否固定，直接聚焦已有标签，不产生重复标签页。

## 显式新开标签入口

当需要两篇文档并排核对时，所有常见入口保持一致的新开手势：

1. **快捷键与顶栏**：\`⌘T\` 或顶栏新建标签按钮打开新标签模式快速切换器。
2. **文件树侧栏**：\`⌘\` / \`Ctrl\` + 点击、鼠标中键点击，或右键菜单顶部**在新标签页打开**。
3. **正文与搜索**：阅读态与搜索弹窗中对双向链接（如 [[本地同步与并发安全]]）或相对 Markdown 链接使用 \`⌘\`+点击 / 中键点击；实时预览态中双向链接用 \`⌘\`+点击，普通 Markdown 链接用 \`⌘⇧\`+点击或中键。

## 与视觉规范的配合

- 取消凸起的孤岛胶囊标签，改为与顶栏底边齐平的轻量页签层级。
- 收敛右侧操作区占位，把水平空间留给中文长标题（如 [[产品研究路书（回溯）]]）与多标签对照。
- 色彩与边框细节见 [阅读器视觉规范手记](./产品手记/阅读器视觉规范手记.md)。
`;

const LOCAL_SYNC_SAFETY_MD = `---
title: 本地同步与并发安全
beread_width: standard
category: 架构设计
updated: 2026-12-01
---

# 本地同步与并发安全

BeRead 始终以磁盘上的纯文本 \`.md\` 文件为唯一事实源。当用户阅读文档的同时，终端代理、外部编辑器或云盘同步工具可能并发修改同一文件。整体架构背景见 [[Architecture Brief]] 与 [[产品研究路书（回溯）]]。

## 外科手术式局部回写

- 局部文本修订只替换目标 UTF-8 字节区间，不经由有损 AST 重新序列化整篇文档。
- 未触碰的 YAML Frontmatter、空行、列表缩进与注释保持逐字节不变。
- 写入前校验期望旧文本与内容指纹，若与磁盘现状不一致则拒绝静默覆盖。

## 并发冲突与撤回保护

1. **磁盘监听去抖**：文件监听捕获外部更新后，仅对干净缓冲区无感刷新；若当前缓冲区存在未保存编辑，立即弹出冲突横幅交由用户决定保留本地或重载磁盘。
2. **Pre-Turn 快照**：AI 侧栏改写文件前保留基准快照，支持单轮一键回退，与局部手动撤回互不干扰。
3. **多标签脏状态隔离**：在 [[顶栏与标签交互设计]] 定义的多标签场景下，切换标签不会丢失后台未保存草稿，且在触发替换前尊重脏状态保护。

相关界面规范可继续查阅 [[产品手记/阅读器视觉规范手记|阅读器视觉规范手记]] 或回到 [[Welcome to BeRead]]。
`;

const VISUAL_SPEC_NOTE_MD = `---
title: 阅读器视觉规范手记
beread_width: standard
category: 产品手记
updated: 2026-12-01
---

# 阅读器视觉规范手记

> 归档于 \`产品手记/\` 目录，用于验证嵌套文件夹展示、相对路径跳转与深浅色主题一致性。

## 一、编辑式顶栏层级

- **去凸起化**：活动标签通过清晰的文字对比度与贴边底线/微表面层次区分，不再使用高阴影凸起块。
- **右侧控件减重**：将低频动作折叠或紧凑排列，减少图标边框与多余留白，保证在窄窗口下仍能完整展示中文文档标题。
- **历史导航克制存在**：前进/后退按钮与侧栏开关保持统一触控尺寸与低饱和态，仅在悬停时浮现轻背景。

## 二、中文排版与可读性

1. 正文行宽默认遵循标准阅读列宽（\`standard\`），长表格与对比卡片可按需声明 \`beread_width: wide\`。
2. 中英文混排保留清晰字重区分，行内代码与链接弱化装饰线，避免喧宾夺主。
3. 嵌入式 HTML 卡片严格运行在 Shadow DOM 中，通过 \`--beread-*\` 语义变量自动响应浅色与深色模式。

## 延伸阅读

- 返回总览：[[产品研究路书（回溯）]]
- 标签状态机细节：[[顶栏与标签交互设计]]
- 并发写入与冲突保护：[本地同步与并发安全](../本地同步与并发安全.md)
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
