# 视觉与排版系统契约（Visual & Typography System）

> **关联文档**：[ARCHITECTURE.md](../ARCHITECTURE.md) · [HTML_BLOCK_EDITING.md](./HTML_BLOCK_EDITING.md)  
> **设计原则**：延续 `quiet-md` 的安静、克制与低视觉噪音。窗口 chrome 服务内容阅读与编辑，AI 生成的文字和结构化信息块保持视觉主导。前端使用 macOS 系统 WKWebView，保持轻量启动；嵌入式 HTML 块使用 Shadow DOM 隔离。

本文记录当前实现中的窗口、TopBar TB3 页签、IC1 图标、页面排版、V2 视觉与独家元素（E2–E7）、智能宽表、透明度、聚光灯与 1:1 选区边界及 HTML 块样式契约。

---

## 1. macOS 窗口 chrome 与透明底座

### 1.1 原生窗口配置

- Tauri 窗口使用 `titleBarStyle: "Overlay"`、`hiddenTitle: true` 与 `transparent: true`。原生红绿灯按钮嵌入左侧托盘顶部，Rust 侧通过 `NSWindow` 校准按钮位置，并在窗口缩放和退出全屏后重新对齐。
- macOS 透明底座由 Tauri transparent window 与 `NSWindow` 配置共同完成：`setOpaque(false)`、保留窗口阴影，并设置 alpha 为 `0.002` 的背景色以维持透明区域的鼠标命中测试。
- 整个 WKWebView 后方使用与 Tivano 同类的原生 `NSVisualEffectView`，混合模式为 `behindWindow`、材质为 `underWindowBackground`、状态为 `active`。主平面和左侧托盘不再叠加 CSS `backdrop-filter`，避免在原生材质上重复模糊；其他浮层继续使用各自的 backdrop。
- `html`、`body`、`#root` 与应用外壳保持透明，让原生 `NSVisualEffectView` 与 CSS 表面共同形成最终底色。

### 1.2 顶栏、左栏与 AI 浮层

- **顶栏（TopBar TB3 · 极简底线锚点）**：`--topbar-h` 与 `--header-h` 均为 `54px`。顶栏没有独立填充，滚动内容在其下方淡出；用户可启用滚动自动隐藏，指针回到窗口顶部时可重新显示。顶栏彻底移除冗余路径面包屑，以等宽页签作为唯一文档定位器：
  - **单页签默认显示**：只要打开文档（`openTabs.length >= 1`）即展示行内页签栏，单页签时设置 `data-single-tab="true"` 并将激活底线锚点柔和降至 `0.72` 不透明度，避免切换多页签时布局跳动。
  - **等宽布局与分组**：未固定页签采用 `flex: 1 1 180px`、`min-width: 92px`、`max-width: 188px`、`height: 30px`；固定页签（`.is-pinned`）保持紧凑（`68px–108px`）并通过 `1px × 14px` 细竖线与普通页签分组。
  - **TB3 底线锚点与无抖动悬停**：激活页签保持透明背景与 `580` 字重，仅在底部居中（`bottom: 2px`）绘制 `18px × 2px` 圆头强调色短条（`--beread-accent-primary`）；悬停或聚焦时标题右缘以 `-webkit-mask-image` 柔隐，关闭按钮绝对定位浮现（不改变页签宽度），未保存蓝点在悬停时平滑让位给关闭按钮。
  - **Obsidian 式横向溢出与可搜索全页签弹层**：页签条（`.beread-inline-tabs-strip`）支持滚轮纵向转横向滚动与左右 `28px` 边缘渐隐遮罩（`data-can-scroll-left` / `data-can-scroll-right`）；右侧紧接不可压缩的 `+` 新建与 `v` 全页签列表按钮（附 `tabular-nums` 页签计数），其右保留至少 `48px` 专属窗口拖拽空白区（`.beread-topbar-drag-spacer`）。点击列表按钮弹出 `300px` 宽磨砂玻璃弹层（`.beread-tabs-popover`），支持按标题/父目录即时检索、键盘上下导航、激活/固定/未保存态指示与行内关闭。
- **IC1 界面图标系统**：所有应用 chrome 图标（`ChromeIcons.tsx`）统一采用 `24 × 24` viewBox、连续曲率圆角几何与 `1.6px` 圆头圆拐描边（`stroke-linecap: round; stroke-linejoin: round`），并叠加双色调微填充（Duotone Micro-Fill）层级：
  - 主填充层 `.beread-ic-tone`：亮色 `fill-opacity: 0.16` / 暗色 `0.21`；
  - 弱填充层 `.beread-ic-tone-subtle`：亮色 `0.12` / 暗色 `0.15`；
  - 强填充层 `.beread-ic-tone-strong`：亮色 `0.22` / 暗色 `0.28`；
  - 次级描边层 `.beread-ic-hier`：亮色 `opacity: 0.50` / 暗色 `0.55`，在不引入多色噪音的前提下区分主副结构。
- **左侧 Vault 托盘**：默认宽度为 `268px`，由 `--sidebar-w` 控制。用户可在 `210px–440px` 间拖拽调整，`Cmd+\` 展开或收起。托盘距窗口左、上、下边缘均为 `8px`，圆角为 `16px`。
  - **目录树轴线与缩进**：采用无三角符列表，托盘内侧留 `8px` 外槽、单行高 `28px`；根级目录与文档均起始于距托盘左缘 `16px`（与上方仓库标题共轴），每下钻一层统一缩进 `14px`，同级目录、文档与行内新建行共享同一左轴。
  - **层级区分与引导线**：所有层级目录使用 `13.5px / 560` 字重与主文字色，文档使用 `13.5px / 430` 字重与柔和叶色；展开目录在子项左侧绘制连续的 `1px` 竖向引导细线（`--beread-border-subtle`）。
  - **折叠计数与空目录**：折叠目录右侧以 `tabular-nums` 显示静默文档计数，悬停或聚焦行时与 `···` 操作按钮在同槽平滑切换，避免文本宽度抖动；空目录仅将标签弱化至 `45%` 不透明度，保持操作按钮、重命名与拖拽放置态的完整对比度。
  - **激活文档指示**：当前选中文档使用全宽柔和胶囊底色（`--beread-row-active`）与 `550` 字重，并在对应层级引导线中心叠加 `2.5px × 14px` 圆头强调色短竖条（根级文档贴左 `2px`）。
- **AI 助手**：使用右下固定定位的浮层，不参与文档栏宽分配。面板宽度为 `400px`，通过 `max-width: calc(100vw - 32px)` 适配窄窗口；当前不提供拖拽调宽。`Cmd+J` 打开或收起。
- **专注阅读**：`Cmd+Shift+Enter` 收起左侧托盘和 AI 浮层并弱化顶栏，`Esc` 可退出。退出后恢复进入前的左栏与 AI 打开状态。

---

## 2. 页面宽度与响应式布局

### 2.1 三档页面宽度

页面宽度作用于居中的内容列，实际宽度受编辑器可用空间约束：

| 预设 | 内容列最大宽度 | 当前用途 |
| :--- | :--- | :--- |
| **Standard（默认）** | `820px` | 默认阅读与编辑栏宽 |
| **Wide** | `1020px` | 为表格、图示和结构化 HTML 块提供更多横向空间 |
| **Full** | `100%` | 使用可用内容宽度，并保留响应式水平留白 |

`--beread-page-max-width` 的默认值为 `820px`，`--beread-active-page-width` 承载当前档位。内容列使用 `min(var(--beread-active-page-width, ...), 100%)` 避免超出可用空间。

### 2.2 编辑器容器与分屏

`.beread-editor-viewport` 是 inline-size 容器查询上下文，分屏方向由容器宽度决定：

- **容器 ≤ `859px`**：源码与阅读区域上下排列，分隔线转为水平方向。
- **容器 ≥ `860px`**：源码与阅读区域左右排列，各占可用宽度的一半。

内容列水平留白随容器收缩，范围为 `18px–64px`：

- 单栏及上下分屏使用 `clamp(18px, calc(10cqi - 30px), 64px)`。
- 左右分屏的每个窗格使用 `clamp(18px, calc(5cqi - 30px), 64px)`。

### 2.3 首个内容节点的顶部位置

阅读、Live Preview 和源码单栏视图的首个内容节点统一从编辑器视口顶部向下 `92px` 开始，即 `54px` 顶栏、`6px` 间隔与 `32px` 内容内边距之和：

- 阅读：滚动区顶部 `60px`，`.beread-reading-column` 再提供 `32px`。
- Live Preview：`.cm-scroller` 顶部 `60px`，`.cm-content` 再提供 `32px`。
- 源码：`.beread-source-wrap` 顶部 `60px`，源码 `.cm-scroller` 再提供 `32px`。

上下分屏时，上方源码窗格保持 `92px` 起点；下方阅读窗格没有顶栏，移除滚动区顶部间距与渐隐遮罩，首个内容节点距该窗格顶部 `32px`。

---

## 3. 中英混排与垂直节奏

### 3.1 字号与字体栈

正文基准字号为 `15px`，行高为 `1.65`。阅读、Live Preview 与源码视图共享这些排版基准；应用 chrome 使用独立的界面字号。

```css
:root {
  --beread-font-sans: -apple-system, 'SF Pro Text', 'PingFang SC',
    'Hiragino Sans GB', 'Noto Sans SC', sans-serif;
  --beread-font-serif: 'New York', 'Songti SC', 'STSong',
    'Noto Serif SC', Georgia, serif;
  --beread-font-mono: 'SF Mono', Menlo, Consolas, monospace;

  --beread-font-size-base: 15px;
  --beread-doc-font-size: 15px;
  --beread-reading-line-height: 1.65;
}
```

这些变量是字体语义 token，不对应 Modern Sans、Editorial Serif 等可切换字体预设。正文和标题使用 sans 栈，代码按语义使用 mono 栈。

### 3.2 标题与段落

- 阅读排版启用 `text-autospace: normal`，处理 WKWebView 支持的中西文自动间距。
- `h1` 为 `28px / 1.28`，`h2` 为 `25px / 1.32`，`h3` 为 `21px / 1.36`；后续标题继续通过 `--beread-doc-*` token 递减。
- **双层垂直节奏契约（Two-Tier Vertical Rhythm）**：
  - **Tier 1 · 顶层块间间距（`--beread-doc-p-gap: 18px`）**：作用于顶层段落与块级正文之间，确保块间分隔明显大于行内行距；段落紧邻列表时（`p:has(+ ul)` / `p:has(+ ol)`）由 `--beread-doc-lead-in-gap: 8px` 收紧引导距离。
  - **Tier 2 · 块内子元素间距（`--beread-doc-subblock-gap: 8px`）**：统一约束块容器内部的同级子块间距，包括列表项之间（`--beread-doc-li-gap` 作为向后兼容别名指向 `--beread-doc-subblock-gap`）、紧凑与多段落列表项内段落（`li`、`li > p`，末项清零）、以及普通引用块与 Callout 卡片内的同级段落与列表（`blockquote > :is(p, ul, ol)`，末项清零，`.beread-callout-title` 标题间距保持独立）。嵌套子列表 `li > ul` / `li > ol` 上间距为 `6px`，自定义圆点竖向偏移为 `0.825em`（与 `1.65` 行高中心对齐）。Live Preview 对 Callout 行的上下 `2px` 内边距做精确补偿，确保阅读模式、Live Preview、Shadow DOM 基线与独立 HTML 导出呈现一致的 `8px` 块内视觉节奏。
- 标题上下外边距依次为 `h1 42px / 16px`、`h2 36px / 14px`、`h3 28px / 12px`、`h4 22px / 10px`、`h5 18px / 8px`、`h6 16px / 8px`，首个块级节点清除顶部外边距；引用、代码块、Callout、表格、折叠块与公式/图表等块级元素统一采用 `20px` 上下外边距。
- Callout 卡片覆盖全部 27 个 GFM 与 Obsidian 官方类型及别名（含 `summary`、`tldr`、`hint`、`check`、`done`、`attention`、`fail`、`missing`、`cite`、`faq` 等），采用中性卡片底色（`--beread-bg-card`）、`1px` 内描边（`--beread-rim-subtle`）与 `12px` 圆角，取消大面积高饱和着色底板；内边距为 `13px 18px 13px 27px`，左侧通过 `::before` 绘制悬浮圆角竖条（`left: 11px; top: 11px; bottom: 11px; width: 4px; border-radius: 999px`），在亮暗模式下以 11 组语义色区分竖条与标题色。
- Shadow DOM 中表格数字使用 `font-variant-numeric: tabular-nums`，HTML 块宿主的上下间距为 `24px`。

### 3.3 Q3 刊物引文、D2 三微点分割线与 M3 雾霾冰川蓝高亮

- **Q3 · 刊物引文印记（普通引用块）**：仅作用于普通 `blockquote`（显式排除 C1 Callout）。采用 `1.5px` 左侧圆头极细竖线（`--beread-quote-line`）搭配左上角低不透明度衬线大引号 `“`（`48px`、`--beread-font-serif`、`--beread-quote-glyph`），左缩进 `22px`、行高 `1.72`；嵌套引用省略装饰大引号，仅保留简洁细竖线。
- **D2 · 居中三微点章节符（分割线）**：`<hr>` 高度 `14px`、上下外边距 `28px`，中央通过单个 `3.5px` 圆形伪元素配合左右 `±14px` `box-shadow` 绘制三颗微点（`--beread-hr-dot-color`），零额外 DOM 且保持章节呼吸感。
- **M3 · 雾霾冰川蓝高亮（文本高亮）**：`==text==` 与 `<mark>` 使用半透明冰川蓝底色（`--beread-mark-bg`）叠加底部 `1.5px` 内描边（`--beread-mark-rim`）、`4px` 圆角与 `box-decoration-break: clone`，支持跨行柔边；暗色模式自动提升对比度，高亮内嵌套 `<code>` 采用玻璃混合底色避免灰脏。

### 3.4 宽表智能列宽分配与悬停底置滑条

宽表布局由纯渲染期引擎（`smartTableLayout.ts`）驱动，**绝不改写磁盘上的 `.md` 原始字节**，在阅读模式（`.beread-table-frame > .beread-table-wrap > table`）与 Live Preview（`.beread-lp-table-frame > .beread-lp-table-scroll > table`）中保持一致：

1. **三档内容感知列宽分配**：采样表头及最多 30 行正文，按 `CJK = 1.0em`、`ASCII = 0.56em` 估算每列视觉宽度（取 `P85`、最大值与不可拆分 token 宽度兜底），将每列划入三档并注入 `<colgroup data-smart-colgroup="true">`：
   - **Compact（编号/状态/日期/短值）**：`P85 ≤ 6em` 且 `max ≤ 8em`，宽度约束在 `52px–112px`，自然短语安全不换行（`.is-smart-nowrap`），杜绝中文短列被压成单字竖排。
   - **Medium（名称/路径/中等短语）**：介于 Compact 与 Prose 之间，宽度约束在 `112px–196px`，自然换行。
   - **Prose（长段描述/摘要）**：`P85 > 18em` 或 `max > 24em`，保底 `240px`、目标区间 `280px–330px`，为长文保留舒适行宽。
2. **容器适配与溢出切换**：自然总宽 `≤ availableWidth` 时按档位权重（`prose 1.5` / `medium 1.15` / `compact 0.75`）等比分配余量，`data-overflow="false"`；超出容器时启用 `table-layout: fixed` 与 `data-overflow="true"`，保留各列舒适宽度并开放横向滚动，同时在左右边界按滚动状态呈现 `28px` 渐隐遮罩（`data-can-scroll-left` / `data-can-scroll-right`，消费 `--beread-table-fade-bg`）。
3. **悬停底置横向滑条（`.beread-table-xbar`）**：隐藏原生滚动条，溢出表框底部预留 `14px` 滑条槽位；默认透明，在指针悬停表框、横向滚动中（`.is-scrolling-x` 保持 `900ms`）或拖拽滑块（`.is-dragging-xbar`）时平滑显现。轨道默认高 `4px`（悬停/拖拽增至 `6px`），滑块最小宽 `36px`，支持轨道点击跳转与拖拽实时同步。

### 3.5 V2 独家元素（E2–E7）

六类增强 Markdown 元素在保持纯 `.md` 源码完全可读的前提下提供阅读模式与 Live Preview 双端语义化呈现：

| 代号 | 元素 | 阅读模式结构与视觉契约 | Live Preview 与边界约束 |
| :--- | :--- | :--- | :--- |
| **E2** | **分级标签 & 优先级徽章** | `#a/b/c` 渲染为 `22px` 高 `.beread-tag` 药丸：弱化 `#` 与 `/` 分隔符、父路径用次级墨色（`.beread-tag-parent`）、叶节点主色加粗（`.beread-tag-leaf`）；`#p0`–`#p3` 识别为 `data-tag-priority` 等宽优先级徽章（红/橙/强调蓝/中性灰）。 | 严格避开纯数字 `#123`、标题、URL `#hash`、行内代码与代码块；Live Preview 同步呈现分级胶囊并在光标进入时展露源码。 |
| **E3** | **笔记嵌入卡片 & 断链态** | `![[Note]]` 渲染为带左侧 `3px` 竖条、标题栏（标题 + 可选 `#Heading` 徽章 + `打开笔记` 按钮）与正文区的 `.beread-embed-card`；长篇嵌入显式标注折叠并提供展开/收起切换，内部相对资源与链接以被嵌入笔记路径为基准解析，外部文件变更时自动失效缓存刷新，HTML/PDF 导出与富文本复制自动展开嵌入正文并移除交互按钮。 | 接入 `isNoteResolved` 后，缺失链接 `[[Missing]]` 显示虚线下划线弱化态（`.is-unresolved`），缺失笔记或缺失 `#Heading` 章节均显示红虚线边框卡片（`.is-missing`）。 |
| **E4** | **辞典列表 & 释义浮卡** | `Term` / `: Definition` 渲染为双栏 Grid `<dl>`（`minmax(120px, 28%) 1fr`，`≤ 640px` 自动退化为单栏），条目间以 `0.5px` 细线分隔。`<abbr title="...">` 增强为 `.beread-abbr[data-tooltip][tabindex="0"]`，带强调色点状下划线，悬停或键盘聚焦弹出 `max-width: 280px` 磨砂玻璃释义浮卡。 | 列表块携带精确 `data-bk-start` / `data-bk-end` 行号；`<abbr>` 增强属性全部纳入 DOMPurify 白名单。 |
| **E5** | **Diff 代码轨道** | `diff` / `patch` 代码块渲染为 `.beread-code-block.is-diff`，自动提取文件路径与 `+N / -M` 增删统计至 `.beread-diff-header`，逐行渲染 `.beread-diff-line`（`.is-add` 绿轨、`3px` 左条；`.is-del` 红轨、`3px` 左条；`.is-hunk` 蓝轨小字；`.is-meta` 斜体弱化；`.is-ctx` 常规代码）。 | 消费 `--beread-diff-*` 亮暗语义 token；内容经严格 HTML 转义并保持纯 Markdown 渲染快路径。 |
| **E6** | **双态批注** | Obsidian 行内与多行 `%%...%%` 批注在阅读模式中完全静默消失，不残留空 `<p></p>`，且不偏移后续块的源行号映射。 | Live Preview 编辑态以低噪音柔和样式显露便于审阅修改；行内代码与 fenced 代码块内的 `%%...%%` 始终保持字面原文。 |
| **E7** | **Dataview 静态语义视图 & 内联字段** | `dataview` / `dataviewjs` 代码块不执行任意脚本、不引入外部数据库锁定，渲染为 `.beread-dataview-card` 静态语义卡片（含 `TABLE`/`LIST`/`TASK`/`CALENDAR`/`JS` 动词徽章与结构化 DQL 子句高亮）；`[key:: value]`、`(key:: value)` 与行首 `key:: value` 渲染为左灰底键槽 + 右正文值槽的 `.beread-inline-field` 胶囊。 | 消费 `--beread-dv-*` 语法 token；内联字段解析严格排除标题、URL 与代码片段。 |

---

## 4. 亮色、暗色与语义 token

外观设置只提供 **亮**、**暗**、**跟随系统**。系统模式通过 `prefers-color-scheme` 解析，根节点最终只设置 `data-color-mode="light"` 或 `data-color-mode="dark"`。

当前主题契约由语义 CSS Custom Properties 组成，不包含多套主题家族、六套主题切换或额外主题引擎：

- **表面**：`--beread-bg-window`、`--beread-bg-tray`、`--beread-bg-sidebar`、`--beread-bg-canvas`、`--beread-bg-card`、`--beread-bg-muted`、`--beread-bg-code`、`--beread-bg-chip`、`--beread-btn-bg`、`--beread-modal-scrim`。
- **文字**：`--beread-text-primary`、`--beread-text-secondary`、`--beread-text-tertiary`，以及侧栏和代码的专用文字 token。
- **边框与交互**：`--beread-border-subtle`、`--beread-border-default`、`--beread-bg-hover`、`--beread-bg-selected`、`--beread-switch-track`、`--beread-switch-knob`。
- **强调与状态**：链接、图标和选中态使用 `--beread-accent-primary`、`--beread-accent-soft`；主操作实色按钮统一使用 `--beread-action-bg`、`--beread-action-hover`、`--beread-on-action`；危险操作实色按钮统一使用 `--beread-danger-bg`、`--beread-danger-hover`、`--beread-on-danger`（白字对比度不低于 `4.83:1`）；文档与状态反馈使用 `--beread-status-added`、`--beread-status-modified`、`--beread-status-danger` 及对应柔底/边框 token。
- **文档排版与 V2 扩展语义**：`--beread-doc-text`、`--beread-doc-muted`、`--beread-doc-font-size`、`--beread-doc-p-gap`（Tier 1 块间间距）、`--beread-doc-subblock-gap`（Tier 2 块内子元素间距，含 `--beread-doc-li-gap` 别名）、标题、代码、引用与表格等 `--beread-doc-*` token；V2 新增 `--beread-quote-line` / `--beread-quote-glyph`（Q3）、`--beread-hr-dot-color`（D2）、`--beread-mark-bg` / `--beread-mark-rim` / `--beread-mark-text`（M3）、`--beread-table-fade-bg` 与 `--beread-xbar-*`（宽表渐隐与底置滑条）、`--beread-diff-*`（E5 Diff 轨道）、`--beread-dv-*`（E7 Dataview 语法）以及 11 组 C1 Callout 竖条与 WCAG AA 标题语义 token。
- **几何与动效**：`--beread-radius-*`（含 `--beread-radius-card: 16px`）、`--beread-shadow-*`、`--beread-ease`、`--beread-duration`。

### 4.1 卡片、头部与半透明表面规范

- **无描边半透明卡片**：分组卡片统一使用 `--beread-bg-card` 与 `16px` 圆角（`--beread-radius-card`），在玻璃态下不叠外描边；卡片内部行分隔线左侧缩进 `16px` 对齐正文、右侧贴边。
- **头部不填底色**：卡片头部、表格表头与代码块标题栏均不叠加灰底或着色条，仅以字重、字色与细分隔线区分层级。
- **玻璃底面不留不透明补丁**：次级容器、代码块、芯片徽章与标准按钮统一使用带 alpha 的半透明 token（`--beread-bg-muted`、`--beread-bg-code`、`--beread-bg-code-chip`、`--beread-bg-chip`、`--beread-btn-bg`），避免在原生磨砂窗口上出现生硬的实色方块；仅在 `prefers-reduced-transparency: reduce` 下回退为实色。
- **统一行动按钮语义**：所有主操作按钮消费 `--beread-action-bg` 系 token，所有实色危险按钮消费 `--beread-danger-bg` 系 token，不混用链接强调色或低对比红底。

`tokens.css` 定义亮暗基色与共享界面 token，`themes.css` 定义文档排版 token。阅读视图、编辑器与 Shadow DOM 桥接层消费同一组变量。

---

## 5. 窗口不透明度

### 5.1 raw 偏好与实际 alpha

用户偏好 `panelOpacity` 保留 `0…1` 的 raw 值，滑杆步进为 `0.01`。主窗口 scrim 直接采用 Tivano `WindowBackdrop.scrim` 的亮暗分段曲线：

```text
t = clamp(raw, 0, 1)
stock = light ? 0.18 : 0.26
alpha = t <= 0.5
  ? stock * (t / 0.5)
  : stock + (1 - stock) * ((t - 0.5) / 0.5)
```

默认 raw 值为 `0.92`，对应浅色 alpha `0.8688`、深色 alpha `0.8816`。raw 值用于偏好持久化；`applyPanelOpacity` 同时写入 `--beread-panel-alpha-light` 与 `--beread-panel-alpha-dark`，`--beread-panel-alpha` 在浅色模式引用前者、深色模式引用后者，因此切换亮暗无需重新拖动滑杆。

主平面和左侧托盘的磨砂由原生 `NSVisualEffectView` 提供，CSS `color-mix()` 继续承担 scrim。设置详情页使用与主平面相同的 scrim 和 tint 叠层，确保拖动预览与关闭设置后的主窗口一致。`--beread-bg-window` 消费主窗口 panel alpha；`--beread-bg-tray` 独立消费 `--beread-tray-alpha = 0.82 + 0.18 * t`，将侧栏变化压缩到 `0.82…1`，使其相对稳定并保留 100% 实色端点。raw 为 `0` 时主窗口 scrim alpha 为 `0`，保留原生磨砂；raw 为 `1`（100%）时主窗口与侧栏均为实色。中间值只调整 scrim alpha，不切换原生材质或模糊配方。

主平面以 `background-color` 承载 scrim，并通过 `background-image` 叠加 Tivano `WindowBackdrop` 最后的 `glassTint.opacity(0.12)`：浅色为 white 12%，深色为 `#1E1E20` 12%。tint 不使用伪元素，不覆盖内容层。

### 5.2 拖动预览与提交

- 滑杆输入通过 `requestAnimationFrame` 合并到下一帧，只预览最新 raw 值对应的 alpha；原生材质保持不变，不逐级改变 blur。
- 预览期间根节点设置 `data-panel-opacity-preview="true"`，主平面、阅读滚动区与左侧托盘关闭背景色过渡，避免拖动滞后。
- 指针松手或取消、键盘操作结束、控件失焦时提交；关闭设置也会提交尚未落盘的值。提交后清除预览状态并持久化 raw 偏好。
- 初始化、store 订阅、预览、提交与重置统一通过 `applyPanelOpacity` 写入亮暗 panel alpha 和独立 tray alpha，避免透明度映射漂移；原生材质不随滑杆开关。

### 5.3 减少透明度

`prefers-reduced-transparency: reduce` 下，窗口、托盘、侧栏、弹出层和浮层面板使用对应的亮暗实色 token，主平面 tint 关闭，相关 `backdrop-filter` 关闭。实色表面遮住后方的原生材质，而不是按 raw 值关闭原生视图；聚光灯对主平面和阅读滚动区的最终实色及无滤镜规则继续生效。该兜底不依赖用户选择的 raw 透明度。

---

## 6. 聚光灯、阅读模式 1:1 选区边界与减少动态效果

### 6.1 聚光灯与减少动态效果

- 聚光灯选中态默认保持静态。选中文本块保持完整不透明度与原始滤镜，选中框和纸面底板提供边界与层级。
- 非选中正文、HTML 块及相关上下文适度弱化；拖动预览与锁定状态可以使用不同的弱化程度，但不把持续动画作为默认选中反馈。
- 持续轨道动画只应用于 `.beread-spotlight-frame.is-thinking` 内的轨道，用于表达 AI 正在思考或流式处理。普通选中态不运行轨道动画。
- `prefers-reduced-motion: reduce` 下，聚光灯轨道、锁定脉冲及相关过渡均禁用；静态选中边界与内容层级继续保留。

### 6.2 阅读模式 1:1 字形紧贴 AI 框选 vs I-beam 文本选择边界

阅读模式将**常规文本复制**与**AI 块级框选（Spotlight Marquee）**严格绑定在 1:1 的指针与几何边界上，消除两种拖拽手势之间的抢占与误触发：

- **字形内 → 原生 I-beam 文本选择**：当指针位于实际渲染文本字形边界（glyph bounding box）内时，系统显示文本 I-beam 指针（`cursor: auto`）；按下并拖拽始终执行原生文本选区，释放后按需弹出轻量文本选区操作胶囊，不启动 AI 框选套索。
- **字形外空白 → AI 框选套索（Marquee）**：当指针位于字形边界之外的任意空白处（页面左右留白、未铺满的短行行尾空白、段落垂直间距、块间空隙）时，系统显示默认箭头指针（`cursor: default`）；按下并拖拽即进入 `.is-lasso-dragging`（`cursor: crosshair`）状态，拉出选框精准命中并锁定一个或多个正文块 / 嵌入式 HTML 块以发起 AI 协作。
- **单一事实源原则**：视觉指针形态（箭头 vs I-beam）与指针按下时的命中判定采用同一套字形紧贴几何边界，确保“看见 I-beam 必能选字、看见箭头必能拉框”。

---

## 7. AI HTML 块的 Shadow DOM 契约

### 7.1 隔离与安全边界

- 每个 `.beread-html-shadow-host` 使用 `attachShadow({ mode: 'open' })` 创建独立 Shadow Root，阅读和 Live Preview 都注入同一套桥接样式。
- HTML 块在注入前经过清理，移除脚本、嵌入式危险节点、事件处理器与不安全 URI；Tauri CSP 继续限制脚本、连接和表单行为。
- Shadow DOM 阻止块内样式污染应用 chrome 和相邻 Markdown，也阻止宿主排版选择器直接改坏块内布局。块内响应式布局通过宿主的 `container-type: inline-size` 使用容器查询。

### 7.2 Token 穿透与低特异性基线

CSS Custom Properties 可以跨 Shadow DOM 继承。HTML 块使用 `--beread-*` 与 `--beread-doc-*` token，并可提供通用 fallback，以适应独立预览和外部导出。

`shadowBridge.css` 注入每个 Shadow Root，使用 `:where()` 保持零特异性，便于块内样式覆盖：

```css
:host {
  display: block;
  margin-block: 24px;
  color: var(--beread-doc-text, var(--beread-text-primary, #1f2225));
  font-family: var(--beread-font-sans, sans-serif);
  font-size: var(--beread-doc-font-size, 15px);
  line-height: 1.6;
  container-type: inline-size;
}
```

桥接层还定义链接、图片、表格与代码的基础表现。表格使用独立边框、圆角和亮暗语义色，不依赖应用外部选择器。

### 7.3 就地编辑反馈

只有宿主带有 `data-editable="true"` 时，可编辑文本才显示悬停虚线或聚焦轮廓。普通阅读状态不显示编辑框；聚焦态使用强调色轮廓与轻量背景反馈。
