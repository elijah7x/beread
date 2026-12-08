# 嵌入式 HTML 块无标签就地编辑设计（HTML Block Editing）

> **关联文档**：[ARCHITECTURE.md](../ARCHITECTURE.md) · [VISUAL_SYSTEM.md](./VISUAL_SYSTEM.md)  
> **核心目标**：AI 在 `.md` 中写入富排版 HTML 块（卡片、表格、指标看板、SVG 图解），BeRead 将其高保真渲染为安静文档的一部分；用户点击其中任意文字即可**不露出任何 HTML 标签**地直接修改文案或数字，并精确回写原 `.md` 字节区间，零污染其余内容。

---

## 1. 端到端数据流概览

```text
原始 .md 字节流 (UTF-8)
  │
  ▼ [1. Markdown HTML 块识别] ── 提取块区间 [blockStartByte, blockEndByte] & 行号
  │
  ▼ [2. parse5 AST 解析] ─────── 开启 sourceCodeLocationInfo，保留精确源码字节/行列偏移
  │
  ▼ [3. 安全净化与 ID 绑定] ──── 剔除脚本/危险属性；为可编辑 TextNode 分配 nodeId -> byteRange
  │
  ▼ [4. Shadow DOM 渲染] ─────── attachShadow({ mode: 'open' }) + 注入语义化主题 CSS 变量
  │
  ▼ [5. 点击触发就地编辑] ─────── 目标元素启用 contenteditable="plaintext-only"，零标签可见
  │
  ▼ [6. 外科手术式字节回写] ──── 仅替换目标 TextNode 的 [rawStartByte, rawEndByte]，原子写盘
```

---

## 2. Markdown HTML 块识别与字节偏移基准

### 2.1 识别范围
BeRead 遵循 CommonMark HTML Block 规范（Type 1–7），重点识别以下可独立视觉呈现的块级单元：
1. **原生块级 HTML**：`<div ...>...</div>`、`<section>`、`<article>`、`<table>`、`<figure>`、`<details>`、`<blockquote>`、`<svg ...>...</svg>`（含前导 `<style>...</style>` 与紧邻容器组合）。
2. **显式渲染围栏（可选扩展）**：` ```html render `（若用户或 AI 使用带 `render` 标记的代码围栏，提取其内部内容区间同样纳入 HTML 块渲染管线；普通 ` ```html ` 仍按高亮代码块显示）。
3. **行内 HTML 排除**：段落内部夹杂的 `<span>`、`<kbd>`、`<sup>`、`<br>` 仍交由 Markdown 行内引擎处理，不切分为独立 Shadow DOM 块。

### 2.2 UTF-8 字节与 UTF-16 索引映射（关键工程约束）
- **JavaScript / TypeScript 与 `parse5`** 内部字符串偏移基于 **UTF-16 Code Units**。
- **磁盘 `.md` 文件、Rust 后端与 Git/行号系统**基于 **UTF-8 Bytes**。
- 中日韩文字（UTF-8 占 3 字节，UTF-16 占 1 unit）与 Emoji（UTF-8 占 4 字节，UTF-16 占 2 units）会导致两者偏移迅速错位。

因此 `writeback.ts` 在解析每个 HTML 块时必须构建一份 `OffsetMapper`：

```ts
export interface HtmlBlockSlice {
  blockId: string;
  /** 块在整篇 .md 文件中的 UTF-8 字节范围 [startByte, endByte) */
  fileStartByte: number;
  fileEndByte: number;
  /** 1-based 行号范围，用于 AI 侧边栏上下文注入 */
  startLine: number;
  endLine: number;
  /** 原始 UTF-8 切片文本 */
  rawHtml: string;
}

/** 将块内 parse5 返回的 UTF-16 偏移精确转换为整篇 .md 的 UTF-8 字节偏移 */
export function utf16OffsetToFileByte(
  rawHtml: string,
  utf16Offset: number,
  blockFileStartByte: number
): number;
```

实现上可在块加载时单次扫描 `rawHtml`，生成稀疏 UTF-16 -> UTF-8 累加偏移表（每 64 个码元一个锚点，O(1) 均摊查询），避免长 HTML 块每次回写重复 `TextEncoder` 编码前缀。

---

## 3. HTML AST 解析与精确源码定位

选用 **`parse5`**（配合 `sourceCodeLocationInfo: true`）作为核心 HTML 解析器，必要时可转换为 `hast`（`hast-util-from-parse5`）供上层查询。

### 3.1 必须保留的定位字段
`parse5` 在开启 `sourceCodeLocationInfo: true` 后，每个节点（含 `Element` 与 `TextNode`）均携带 `sourceCodeLocation`：
- `startOffset` / `endOffset`（块内 UTF-16 字符偏移）
- `startLine` / `startCol` / `endLine` / `endCol`

**针对 `TextNode` 的关键边界规则**：
1. **属性与标签名只读**：`Element.attrs` 的定位仅用于复选框 `<input type="checkbox">` 的 `checked` 增删，绝不暴露给文本编辑。
2. **空白与缩进保留**：如果原始 HTML 是：
   ```html
   <div class="metric-card">
     <span class="label">
       月度活跃用户
     </span>
   </div>
   ```
   `TextNode` 的原始切片包含首尾换行与缩进空白（`\n      月度活跃用户\n    `）。绑定编辑范围时必须**剥离前导/尾随结构空白**，记录仅覆盖有效内容区间的 `trimmedStartOffset..trimmedEndOffset`：
   - 渲染与编辑时用户看到的是 `"月度活跃用户"`；
   - 回写时只替换 `月度活跃用户` 那几个字节，**外层的 `\n      ` 和 `\n    ` 缩进原封不动**！
3. **HTML 实体处理**：若原始文本包含 `&amp;`、`&lt;`、`&gt;`、`&nbsp;`，`parse5` 会解码为 `&`、`<`、`>`、`\u00A0` 供渲染；回写时使用最小必要转义（`&` -> `&amp;`，`<` -> `&lt;`，`>` -> `&gt;`），不无故把普通中文或标点转成数字实体。

---

## 4. Shadow DOM 样式隔离与安全策略

### 4.1 Shadow DOM 封装结构
每个检测到的 HTML 块在文档流中渲染为一个宿主元素 `<beread-html-block>`，挂载 `attachShadow({ mode: 'open' })`：

```html
<beread-html-block data-block-id="blk-3" data-start-line="42" data-end-line="89">
  #shadow-root (open)
    <style data-beread-host-tokens>/* 注入语义化 CSS 变量与低优先级基线 */</style>
    <div class="beread-html-root">
      <!-- 净化后的 AI HTML 内容（含块内自带 <style>） -->
    </div>
</beread-html-block>
```

**隔离收益**：
- AI 块内随意写的 `.card { ... }`、`table { ... }`、`* { box-sizing: border-box; }` 被完全锁在 `#shadow-root` 内，**零概率污染** BeRead 顶栏、侧边栏或前后 Markdown 段落。
- 外层 Markdown 样式（如 `p { margin: ... }`）不会穿透破坏 AI 精心构造的 Grid/Flexbox 卡片内部间距；仅通过可继承属性与 CSS Custom Properties（见 [VISUAL_SYSTEM.md](./VISUAL_SYSTEM.md)）实现视觉协调。

### 4.2 安全策略（Security Policy）

| 能力项 | **V1 策略（静态 HTML + CSS + 内联 SVG）** | **V2+ 远期扩展（如需交互式 JS 组件）** |
| :--- | :--- | :--- |
| `<script>` / `on*` 事件属性 | **严格剥离**（Sanitizer 在挂载前移除节点与 `onclick`/`onload`/`onerror` 等属性） | 仅允许在显式授权块内降级至 `<iframe sandbox="allow-scripts">`（禁止 `allow-same-origin`） |
| `<iframe>`, `<object>`, `<embed>` | **禁止挂载**（转为安全占位提示） | 同上，仅 sandboxed iframe 隔离边界，通过 `postMessage` 同步高度与主题 |
| URI 协议校验 | `href` / `src` 仅允许 `https:`, `http:`, `mailto:`, `#anchor`, 相对 Vault 资产路径及安全图片 `data:image/(png\|jpeg\|webp\|gif)`；阻断 `javascript:`、`vbscript:`、`data:text/html` | 同左 |
| 内联 `<svg>` | 允许静态 SVG 元素与 `<style>`；剔除 `<script>`、`<foreignObject>`（防绕过 HTML 注入）及外部 `<use href="http://...">` | 同左 |
| 网络请求控制 | 可配置「离线阅读严格模式」，通过容器策略或代理拦截第三方外链图片/字体探测 | 同左 |

> **关键设计原则**：Sanitizer **只作用于送入 Shadow DOM 渲染的克隆节点树**，**绝不修改**磁盘上的原始 `.md` AST 偏移表（即：即使过滤掉某个危险属性，真实 `TextNode` 的 `nodeId -> fileByteRange` 映射依然指向原文件未过滤的准确字节位置）。

---

## 5. 可编辑 TextNode 绑定与就地编辑交互

### 5.1 节点绑定规则
AST 遍历器为每个符合条件的文本节点生成稳定 ID（如 `blk-3:t-14`），并在渲染后的 DOM 宿主元素或文本包装节点上绑定映射关系：

- **可编辑节点**：
  - 元素 `<p>`, `<span>`, `<div>`（纯文本/混合内联叶子文本）, `<h1>`–`<h6>`, `<li>`, `<td>`, `<th>`, `<caption>`, `<figcaption>`, `<summary>`, `<a>`（仅改链接展示文本，不改 `href`）, `<strong>`, `<em>`, `<code>`, `<small>`。
  - `<input type="checkbox">`：点击切换时，直接计算其开始标签内的 `checked` 属性增删字节区间，完成状态同步。
- **不可编辑节点（只读）**：
  - `<style>`, `<noscript>`, `<!-- HTML 注释 -->`。
  - 纯布局容器间的空白文本节点。
  - 复杂几何 `<svg>` 内部节点在 V1 默认只读（可选后续放开 `<svg><text>` 单行文本）。

### 5.2 混合文本节点处理（Mixed Children）
如果一个 `<div>` 内同时包含文本和子标签，例如：
```html
<p>当前延迟为 <strong>12ms</strong>，优于目标值。</p>
```
这里有 3 个独立 `TextNode`（`"当前延迟为 "`、`"12ms"`、`"，优于目标值。"`）。
- 点击 `"12ms"` 时，直接在 `<strong>` 上开启 `contenteditable="plaintext-only"`，光标落于 `12ms` 内。
- 点击 `"当前延迟为 "` 这类无独立包裹标签的裸 `TextNode` 时，Shadow DOM 渲染器在构造 DOM 时会用轻量透明内联外壳 `<span data-beread-text-id="blk-3:t-1" style="display:contents">`（或纯无样式 inline span）包裹该 `TextNode`，从而既不破坏原有 CSS 布局与选择器（`display: contents` 尽可能透明，若影响 flex 项则按需激活），又能精确将 `contenteditable="plaintext-only"` 挂载上去。

### 5.3 `contenteditable="plaintext-only"` 行为规范
点击文本节点进入编辑态时：
1. **无标签编辑**：节点上激活 `contenteditable="plaintext-only"`，Mac WKWebView 原生支持该属性，**自动屏蔽**所有富文本粘贴（`Cmd+B`/`Cmd+I` 格式化、`Cmd+V` 富文本样式），只允许纯文本输入。
2. **精确落点**：捕获鼠标 `click` 坐标，通过 `shadowRoot.caretPositionFromPoint(x, y)`（或 WebKit `document.caretRangeFromPoint`）把输入光标准确落在用户点击的字符缝隙，而非跳到句首或句尾。
3. **IME 组词保护**：监听 `compositionstart` / `compositionend`；拼音/日文假名组词未上屏前，**不触发**字节回写与 Dirty 标记提交，防止把半成品字母写进 `.md`。
4. **按键约定**：
   - `Escape`：退出当前节点编辑态（提交已改内容或按需失焦）。
   - `Enter`：在单行标题/标签/表格单元格 (`th`/`td`/`h1-h6`/`span`) 中默认**提交并退出编辑**（`Shift+Enter` 可选插入换行或禁用）；在多行段落 (`p`/`li`) 中插入纯文本换行符 `\n`（不生成 `<div>`/`<br>` 污染 HTML 结构）。
   - `Cmd+V`：拦截粘贴，仅读取 `clipboardData.getData('text/plain')` 插入当前光标。

---

## 6. 外科手术式字节回写（Surgical Byte-Range Writeback）

### 6.1 回写协议
当用户完成一次节点修改（失去焦点 `blur`、按 `Escape`/`Enter` 提交或触发 300ms 输入停顿去抖自动同步）时：

```ts
export interface SurgicalTextPatch {
  filePath: string;
  blockId: string;
  nodeId: string;
  /** 原始文件中的精确 UTF-8 字节区间 [startByte, endByte) */
  startByte: number;
  endByte: number;
  /** 期望旧文本字节（用于并发乐观锁校验，防止错位写入） */
  expectedOldUtf8: Uint8Array;
  /** 经最小 HTML 实体转义后的新 UTF-8 字节 */
  newUtf8: Uint8Array;
}
```

Rust 后端 `fs::surgical` 收到补丁后执行：
1. 校验当前内存/磁盘基准字节流在 `[startByte, endByte)` 区间是否严格等于 `expectedOldUtf8`（乐观锁校验，绝不在偏移失效时盲写）。
2. 将 `buffer[..startByte] + newUtf8 + buffer[endByte..]` 拼装为新缓冲区，通过 `SuppressionRegistry` 登记摘要后执行原子写盘。
3. 前端同时执行 **Incremental Offset Shift**：对于位于同一块内且 `offset > startByte` 的其余 `TextNode`，全部加上 `deltaBytes = newUtf8.length - (endByte - startByte)`，无需重新销毁重建整个 Shadow DOM（光标与页面渲染零闪烁！）。

### 6.2 实际效果示例

**AI 生成的原始 `.md` 片段（第 42–49 行）：**
```markdown
## Q3 性能指标

<div class="kpi-grid" style="display:grid;grid-template-columns:repeat(2,1fr);gap:12px">
  <!-- P99 延迟卡片 -->
  <div class="kpi-card" data-metric="latency">
    <span class="title">P99 首屏延迟</span>
    <strong class="value">48ms</strong>
  </div>
</div>
```

用户点击页面上的 **`48ms`**，直接改为 **`32ms`**。  
**回写后的 `.md` Diff**：
```diff
   <div class="kpi-card" data-metric="latency">
     <span class="title">P99 首屏延迟</span>
-    <strong class="value">48ms</strong>
+    <strong class="value">32ms</strong>
   </div>
```
所有缩进（4 空格）、属性（`class="value"`、`data-metric="latency"`）、HTML 注释（`<!-- P99 延迟卡片 -->`）、内联 Grid 样式以及上下文 Markdown 标题**逐字节保持原样**。

---

## 7. Undo / Redo 栈集成

由于浏览器在 `contenteditable` 元素失焦或重建后原生的文本级撤销栈容易丢失，BeRead 采用 **文档级统一 Undo 协调器（`undoCoordinator.ts`）**：
1. **编辑中**：在单次聚焦输入会话内保留原生输入撤销体验；节点提交补丁时，向统一撤销栈压入一条可逆原子事务：
   ```ts
   interface HtmlTextEditTransaction {
     kind: 'html-text-patch';
     blockId: string;
     nodeId: string;
     startByte: number;
     oldBytes: Uint8Array;
     newBytes: Uint8Array;
     timestamp: number;
   }
   ```
2. **跨节点连续撤销 (`Cmd+Z`)**：按 `Cmd+Z` 时，撤销协调器按逆序把 `newBytes` 换回 `oldBytes`，更新后续偏移并高亮定位到刚恢复的 `nodeId`（若块内其他行曾有改动，按栈序精确还原字节偏移）。
3. **与 AI Turn 快照的层级关系**：AI Turn 级别的大幅改写属于 `Pre-AI-Turn Snapshot` 事务（见 [AI_SIDEBAR.md](./AI_SIDEBAR.md)），不会把用户的细碎打字撤销栈冲毁。

---

## 8. 严格的编辑边界规则（Edit Boundary Rule）

BeRead 明确划分**「人手就地微调」**与**「委托 AI 改结构」**的边界，避免把 BeRead 做成笨重的低代码拖拽 HTML 编辑器：

| 操作类型 | 允许就地直接编辑？ | 处理方式 |
| :--- | :---: | :--- |
| 修改文案、标题、段落、表格单元格内容 | **是** | 点击即改（`contenteditable="plaintext-only"`） |
| 修改数字、百分比、日期、KPI 指标、链接展示词 | **是** | 点击即改 |
| 切换 HTML 内嵌复选框勾选状态 | **是** | 点击切换并外科手术增删 `checked` 属性 |
| 增删表格行列 / 增减卡片数量 | **否** | 一键点击块右上角 **「让 AI 改布局」** |
| 修改 Grid/Flex 布局、配色、圆角、SVG 图形结构 | **否** | 一键点击 **「让 AI 改布局」** |
| 删除整个 HTML 块 | **是** | 选中整块外框按 `Backspace/Delete`（可 `Cmd+Z` 恢复） |

### 一键委托 AI 改结构交互
当鼠标悬停在任意 HTML 块上时，右上角浮现极简半透明工具条（仅 2 个动作，平时隐形）：
1. **「让 AI 修改此块 (Ask AI)」**：一键打开/聚焦右侧 AI 侧边栏，并将当前块的精确上下文芯片（`filePath` + `L42-L89` + 可选当前选中的子元素文案/class 提示）自动注入输入框，用户只需打字说 `"再加一列对比 Q4 目标，把警告色改成琥珀色"` 即可由 AI Agent 直接改造 HTML 源码。
2. **「查看/编辑源码 (Raw HTML)」**：仅作为紧急逃生舱（Escape Hatch），在原地临时展开该块对应的局部源码编辑器，平时默认隐藏。
