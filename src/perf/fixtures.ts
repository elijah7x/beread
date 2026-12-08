/**
 * Deterministic Markdown benchmark fixtures for BeRead rendering performance tests.
 *
 * All fixtures are generated without randomness so repeated benchmark runs
 * compare byte-for-byte identical inputs across code changes.
 *
 * Line counts are exact (`doc.split('\n').length === targetLines`) with a
 * non-empty final line so UTF-8 line-span indexing matches line count 1:1.
 */

interface CodeSnippet {
  lang: string;
  lines: readonly string[];
}

const PRIMARY_CODE_SNIPPETS: readonly CodeSnippet[] = [
  {
    lang: 'typescript',
    lines: [
      'export interface SegmentMetrics {',
      '  readonly markdownCount: number;',
      '  readonly htmlBlockCount: number;',
      '  readonly elapsedMs: number;',
      '}',
      '',
      'export function summarizeSegments(counts: readonly number[]): number {',
      '  let total = 0;',
      '  for (let i = 0; i < counts.length; i++) {',
      '    total += counts[i];',
      '  }',
      '  return total;',
      '}',
    ],
  },
  {
    lang: 'rust',
    lines: [
      'pub struct ByteRange {',
      '    pub start: usize,',
      '    pub end: usize,',
      '}',
      '',
      'pub fn is_valid_range(range: &ByteRange, file_len: usize) -> bool {',
      '    range.start <= range.end && range.end <= file_len',
      '}',
      '',
      'pub fn span_len(range: &ByteRange) -> usize {',
      '    range.end.saturating_sub(range.start)',
      '}',
    ],
  },
  {
    lang: 'python',
    lines: [
      'from dataclasses import dataclass',
      '',
      '@dataclass(frozen=True)',
      'class BenchSample:',
      '    name: str',
      '    mean_ms: float',
      '    p99_ms: float',
      '',
      'def regression_ratio(before: BenchSample, after: BenchSample) -> float:',
      '    if before.mean_ms <= 0:',
      '        return 1.0',
      '    return after.mean_ms / before.mean_ms',
    ],
  },
  {
    lang: 'sql',
    lines: [
      'SELECT',
      '  doc_scale,',
      '  stage_name,',
      '  ROUND(AVG(duration_ms), 2) AS avg_ms,',
      '  MAX(duration_ms) AS worst_ms',
      'FROM render_bench_runs',
      'WHERE environment = \'jsdom\'',
      '  AND commit_sha IS NOT NULL',
      'GROUP BY doc_scale, stage_name',
      'ORDER BY doc_scale ASC, avg_ms DESC;',
    ],
  },
];

const SECONDARY_CODE_SNIPPETS: readonly CodeSnippet[] = [
  {
    lang: 'css',
    lines: [
      '.beread-reading-column {',
      '  max-width: var(--beread-page-width, 760px);',
      '  margin: 0 auto;',
      '  padding: 32px 24px 96px;',
      '  line-height: 1.72;',
      '  color: var(--beread-text-primary);',
      '}',
    ],
  },
  {
    lang: 'json',
    lines: [
      '{',
      '  "suite": "beread-render-perf",',
      '  "scales": [1000, 10000, 50000],',
      '  "htmlBlockIntervalLines": 200,',
      '  "deterministic": true',
      '}',
    ],
  },
  {
    lang: 'bash',
    lines: [
      '# Run JS-side rendering benchmarks before and after a change',
      'pnpm exec vitest bench --run src/perf',
      '',
      '# Type-check all source and benchmark files',
      'pnpm run typecheck',
    ],
  },
  {
    lang: 'yaml',
    lines: [
      'benchmark:',
      '  target_runtime: wkwebview',
      '  js_harness: vitest-jsdom',
      '  invariants:',
      '    - byte_preserving_surgical_edits',
      '    - shadow_dom_isolation',
    ],
  },
];

const SECONDARY_CALLOUTS = [
  {
    kind: 'TIP',
    body: '在引入新的渲染预处理步骤前，先对比 10k 与 50k 行的 `open document total` 耗时基线。',
  },
  {
    kind: 'WARNING',
    body: '避免在每次击键或滚动时重新对整篇文档执行 `DOMPurify.sanitize` 或全量 AST 重建。',
  },
  {
    kind: 'IMPORTANT',
    body: '任何就地编辑都只能修改目标 UTF-8 字节区间，未触及的 Markdown 行与 frontmatter 必须保持字节完全一致。',
  },
] as const;

const PLAIN_SENTENCES: readonly string[] = [
  '本地优先的 Markdown 阅读器需要在打开数万行文档时保持极低的脚本阻塞时间，从而让滚动与切换文件始终顺滑。',
  'Local-first reading workflows treat plain filesystem Markdown files as the single source of truth without hidden database state.',
  '当文档包含大量中英文混排段落时，UTF-16 索引与 UTF-8 字节偏移之间的换算必须一次线性扫描完成，避免重复编码开销。',
  'Predictable memory allocation matters just as much as raw parsing speed when users switch rapidly across dozens of large notes.',
  '在实际知识库场景里，一篇长笔记往往会持续累积会议纪要、架构复盘、设计草稿与阶段性结论，行数很容易突破一万行。',
  'Keeping the reading surface minimal ensures that every millisecond spent in JavaScript translates directly into clear typography.',
  '外部工具或终端里的代理随时可能改写磁盘上的文档，因此渲染管线既要快，也要能无损配合基于哈希和字节区间的校验流程。',
  'Deterministic benchmark fixtures allow engineers to spot subtle regressions before new editing features reach daily reading workflows.',
];

function buildFrontmatter(targetLines: number): string[] {
  return [
    '---',
    `title: "BeRead 性能基准文档 (${targetLines} lines) 🚀"`,
    'beread_width: wide',
    'author: BeRead Perf Suite',
    'tags: [benchmark, markdown, performance]',
    '---',
    '',
  ];
}

function buildHtmlCardBlock(sectionIndex: number): string[] {
  const latencyMs = 22 + ((sectionIndex * 7) % 38);
  const throughput = 140 + ((sectionIndex * 13) % 90);
  const firstChecked = sectionIndex % 2 === 0 ? ' checked' : '';
  const secondChecked = sectionIndex % 3 === 0 ? ' checked /' : '';

  return [
    '<style>',
    `  .kpi-grid-${sectionIndex} { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }`,
    `  .kpi-grid-${sectionIndex} > .kpi-card { border: 1px solid var(--beread-border-default); border-radius: 10px; padding: 12px 14px; }`,
    `  .kpi-grid-${sectionIndex} .title { font-size: 12px; opacity: 0.72; }`,
    `  .kpi-grid-${sectionIndex} .value { font-size: 20px; font-weight: 600; }`,
    '</style>',
    '',
    `<div class="kpi-grid-${sectionIndex}" data-section="sec-${sectionIndex}" data-expr="a > b">`,
    `  <!-- 第 ${sectionIndex} 节性能指标卡片 -->`,
    `  <div class="kpi-card" data-metric="latency-${sectionIndex}">`,
    `    <span class="title">P99 首屏延迟 (Section ${sectionIndex})</span>`,
    `    <strong class="value">${latencyMs}ms</strong>`,
    '    <p class="summary">保持未改动 Markdown 原样 &amp; 支持字节级外科回写。</p>',
    '  </div>',
    `  <div class="kpi-card" data-metric="checklist-${sectionIndex}">`,
    `    <span class="title">阶段吞吐 ${throughput}k lines/s 🚀</span>`,
    `    <label><input type="checkbox"${firstChecked}> Shadow DOM 样式隔离已验证</label>`,
    `    <label><input type="checkbox"${secondChecked}> 外部写入冲突快照就绪</label>`,
    '  </div>',
    '</div>',
    '',
  ];
}

/**
 * Builds one realistic ~200-line chapter cycle as atomic chunks so truncation to
 * an exact target line count never splits an open code fence or HTML block.
 * Each cycle includes one `<style>` + container AI HTML card block near the midpoint.
 */
function buildSectionChunks(sectionIndex: number): string[][] {
  const n = sectionIndex;
  const primaryCode = PRIMARY_CODE_SNIPPETS[(n - 1) % PRIMARY_CODE_SNIPPETS.length];
  const secondaryCode =
    SECONDARY_CODE_SNIPPETS[(n - 1) % SECONDARY_CODE_SNIPPETS.length];
  const secondaryCallout =
    SECONDARY_CALLOUTS[(n - 1) % SECONDARY_CALLOUTS.length];

  return [
    // Chunk 1: H1 + bilingual prose with bold, links, inline code (~18 lines)
    [
      `# 第 ${n} 章：长文档渲染与字节级编辑基线 (Chapter ${n})`,
      '',
      `在 **BeRead** 的阅读模式中，打开一篇大型文档会依次经过 \`segmentMarkdownDocument\` 分段、\`renderMarkdownProse\` 渲染以及 HTML 块绑定解析。`,
      `This section models realistic bilingual note density with **strong emphasis**, inline \`Uint8Array\` references, and [external specification links](https://example.com/beread/spec-${n}).`,
      `如果需要交叉查阅前序设计决策，可以直接跳转到 [第 ${Math.max(1, n - 1)} 节复盘笔记](./notes/chapter-${Math.max(1, n - 1)}.md#summary) 并核对字节边界 🚀。`,
      '',
      `## ${n}.1 管线分工与数据结构 (Pipeline Responsibilities)`,
      '',
      `为了守住数万行文档秒开的性能底线，**前端 JavaScript 层** 必须尽量减少重复字符串拷贝，同时保证 \`DOMPurify\` 清洗与 \`highlight.js\` 高亮只作用于必要片段。`,
      `When external CLI agents write to the same \`.md\` file, deterministic UTF-8 offsets let us verify \`expectedOldUtf8\` before committing any surgical patch.`,
      `与纯文本编辑器不同，阅读视图需要同时呈现高可读性的排版层次与可局部编辑的嵌入式 HTML 卡片。`,
      '',
      `在构建第 ${n} 组工作负载时，我们保留了真实技术文档常见的混合元素比例：主体以中英文叙述段落为主，穿插列表、表格、引用与多语言代码。`,
      `Every paragraph in this benchmark fixture uses deterministic wording so flamegraphs and timing diffs remain directly comparable across commits.`,
      '',
      `从工程演进角度看，文档打开阶段的延迟往往由三个隐藏来源叠加而成：**首屏全量分段**、**高密度代码块语法高亮**，以及**清洗阶段的 DOM 往返开销**。`,
      `When a workspace grows to hundreds of interconnected research logs, keeping single-document open latency predictable prevents perceived sluggishness during quick keyboard switching.`,
      `与按页分页的传统笔记软件不同，长文阅读要求用户能够连续滚屏定位上下文，同时保持 \`data-beread-md-link\` 内部跳转与目录锚点一致。`,
      '',
      `在第 ${n} 轮场景模拟中，这段叙述进一步补充了常规产品需求说明常见的中英夹杂句式、行内代码 \`DocumentSegment\` 与加粗关键词 **零损耗字节回写**。`,
      `Because plain Markdown files remain canonical on disk, every derived structure built during render must stay lightweight and completely disposable.`,
      `如果在评审中发现某项交互需要额外遍历全文，应当优先评估是否能复用既有的行偏移表或惰性推迟到交互触发时再计算。`,
      '',
      `此外，长段落中的链接识别（例如 [架构原则](https://example.com/beread/principles-${n}) 与 [设计草稿](./notes/design-${n}.md)）也会驱动 \`markdown-it\` 的行内解析器与自定义 \`link_open\` 规则。`,
      `Keeping link density realistic ensures our benchmark reflects actual knowledge-base documents rather than synthetic single-character stress files.`,
      '',
    ],

    // Chunk 2: Multi-level nested list + GFM task list (~24 lines)
    [
      `### ${n}.1.1 嵌套约束与任务核对清单`,
      '',
      `- 核心性能边界（Section ${n}）`,
      `  - **分段扫描**：单次遍历构建行元数据与 \`createUtf16ToByteMapper\` 查表`,
      `    - 跳过开头 YAML frontmatter，避免把 \`---\` 误判为分隔线外的 HTML 上下文`,
      `    - 忽略普通围栏代码块内的 HTML 标签，只提取顶层块与 \`html render\` 围栏`,
      `  - **渲染与隔离**`,
      `    1. Prose 段落经由单例 \`markdown-it\` 实例渲染并统一清洗`,
      `    2. AI HTML 卡片在 Shadow DOM 内挂载局部 \`<style>\` 与可编辑节点`,
      `    3. 相对资源路径仅在渲染输出中改写，不污染磁盘源码`,
      '',
      `- [x] 完成第 ${n} 节 UTF-8 字节偏移基准样本构建`,
      `- [X] 确认 \`renderMarkdownProse\` 保留 GFM 任务复选框与 callout 结构`,
      `- [ ] 评估 50k 行文档在改动前后的 \`open document total\` 回归幅度`,
      `- [ ] 核对 [性能追踪记录](./perf/log-${n}.md#baseline) 中的历史基线数据`,
      '',
      `上述嵌套列表与任务项共同覆盖了 \`beread_task_lists\` 自定义规则以及多层缩进 DOM 结构的构建成本。`,
      `Task checkboxes remain read-only in prose mode while HTML block checkboxes bind directly to byte-exact surgical writes.`,
      '',
    ],

    // Chunk 3: Plain blockquote + [!NOTE] callout + rotating callout (~18 lines)
    [
      `> 性能不是后期补丁，而是架构不变量：如果上层交互让 50,000 行笔记的打开耗时翻倍，就必须在合并前被基准测试第一时间拦下。`,
      `> — BeRead Engineering Note #${n}`,
      '',
      '> [!NOTE]',
      `> 第 ${n} 节基线说明：本段用于覆盖 \`beread_callouts\` 规则解析、标题 token 注入以及多行 callout 内容渲染。`,
      '> Keep benchmark comparisons apples-to-apples by running on the same machine and power profile.',
      '',
      `> [!${secondaryCallout.kind}]`,
      `> ${secondaryCallout.body}`,
      '',
      `在实际笔记里，引用块与 Callout 通常紧随关键结论出现，用于提醒读者关注**边界条件**或 [回滚策略](https://example.com/beread/rollback-${n})。`,
      `They represent a modest share of total lines while still exercising custom \`markdown-it\` core ruler passes.`,
      '',
    ],

    // Chunk 4: GFM table (~14 lines)
    [
      `### ${n}.2 阶段耗时与复杂度对照表`,
      '',
      '| 阶段 | 模块入口 | 目标复杂度 | 主要输入 | 说明 |',
      '| :--- | :--- | :---: | :--- | :--- |',
      `| 文档分段 | \`detector.ts\` | O(n) | 原始全文 | 切分 Markdown 与 HTML 块 |`,
      `| 行字节表 | \`ReadingSurface.tsx\` | O(n) | UTF-8 字节流 | 构建 \`LineByteSpan[]\` 映射 |`,
      `| Prose 渲染 | \`markdownRenderer.ts\` | O(n) | Markdown 分段 | \`markdown-it\` + \`hljs\` + \`DOMPurify\` |`,
      `| HTML 解析 | \`astParser.ts\` | O(k) | HTML 块切片 | \`parse5\` 位置追踪与安全清洗 |`,
      `| 字节回写 | \`writeback.ts\` | O(1) 局部 | 目标起止字节 | 仅替换编辑区间并校验旧值 |`,
      `| 第 ${n} 轮对比 | \`render.bench.ts\` | 基准回归 | 1k / 10k / 50k | 仅统计 JS 侧开销 |`,
      '',
      `表格包含中文宽字符、行内代码与对齐声明，能够稳定触发 GFM 表格解析器与多列单元渲染。`,
      '',
    ],

    // Chunk 5: AI HTML card block with <style> (~21 lines, ~1 per 200 lines)
    buildHtmlCardBlock(n),

    // Chunk 6: Primary fenced code block + bilingual explanation (~28 lines)
    [
      `## ${n}.3 实现样本与语法高亮 (${primaryCode.lang})`,
      '',
      `下面这段 \`${primaryCode.lang}\` 代码模拟技术笔记中常见的实现片段，用于衡量 **highlight.js** 在长文档中的累计词法分析开销。`,
      `Syntax highlighting is often one of the largest contributors to Markdown rendering time when notes contain dense code listings.`,
      '',
      `\`\`\`${primaryCode.lang}`,
      ...primaryCode.lines,
      '```',
      '',
      `代码块的语言标识会经过 \`hljs.getLanguage\` 校验，命中后执行同步高亮并包裹在 \`<pre class="hljs">\` 容器中。`,
      `When profiling regressions in \`renderMarkdownProse\`, comparing the mixed 50k fixture against the plain-paragraph 50k control isolates highlighter and rich-block overhead immediately.`,
      '',
      `在长文档中穿插多种编程语言的代码块还能检验 **highlight.js** 在不同文法之间频繁切换时的稳定表现，避免只针对单一语言优化而掩盖通用瓶颈。`,
      `Notice how code fences stay intact inside the surrounding Markdown segment, whereas \`html render\` fences and top-level container tags split out into isolated Shadow DOM slices.`,
      `这也意味着任何对 \`detector.ts\` 围栏状态机的改动，都必须确保普通代码块中的 HTML 样例不会被误提取为独立卡片块。`,
      '',
      `在实际调优过程中，建议把 **分段耗时**、**Prose 渲染耗时** 与 **HTML AST 解析耗时** 并排记录，从而一眼分辨瓶颈究竟落在哪一层。`,
      `Keeping each stage observable turns vague performance worries into concrete millisecond budgets that every contributor can verify before merging.`,
      '',
    ],

    // Chunk 7: Secondary fenced code block + prose (~22 lines)
    [
      `#### ${n}.3.1 配置与样式参考 (${secondaryCode.lang})`,
      '',
      `除主逻辑代码外，工程笔记还会嵌入简短的 \`${secondaryCode.lang}\` 片段，用来记录布局变量、命令行脚本或结构化配置。`,
      '',
      `\`\`\`${secondaryCode.lang}`,
      ...secondaryCode.lines,
      '```',
      '',
      `结合 [配置指南](./docs/config-${n}.md) 可以追踪不同主题预设下的阅读列宽与暗色模式变量切换。`,
      `Small configuration fences add realistic variance in grammar switching inside \`highlight.js\`.`,
      '',
    ],

    // Chunk 8: Closing bilingual prose & secondary nested notes (~48 lines)
    [
      `## ${n}.4 阅读体验、缓存边界与外部同步`,
      '',
      `在真实工作流中，用户经常在 **阅读模式** 与 **源码模式** 之间快速切换，同时侧边栏里的 AI 代理可能正在修改磁盘上的同一篇文档。`,
      `Maintaining crisp responsiveness requires avoiding quadratic string slicing, redundant \`TextEncoder.encode\` passes, and unnecessary re-sanitization of untouched segments.`,
      `因此我们在基准测试中将**分段**、**逐行字节表构建**、**全部 Prose 渲染**与**全部 HTML 块解析**分别拆开计量，再用 \`open document total\` 汇总端到端 JS 成本。`,
      '',
      `如果某次功能改动让 \`segmentMarkdownDocument\` 变慢，可以立刻定位到行扫描或平衡标签匹配逻辑；如果 \`renderMarkdownProse\` 耗时攀升，则重点检查新增的 \`markdown-it\` 规则与 \`DOMPurify\` 选项。`,
      `Similarly, keeping \`parseHtmlBlockBindings\` measured across all embedded cards catches regressions in \`parse5\` traversal or attribute injection.`,
      `对于不依赖浏览器布局引擎的纯逻辑优化，这套基于 Vitest 的微基准可以提供秒级反馈闭环。`,
      '',
      `### ${n}.4.1 常见回归信号排查`,
      '',
      `- 关注 **线性扩展性**：10k 行耗时应大致为 1k 行的 10 倍，50k 行应大致为 10k 行的 5 倍`,
      `  - 若出现超线性增长，优先排查正则回溯与循环内 \`source.slice(pos)\` 产生的隐式拷贝`,
      `  - 检查 \`TextEncoder\` 是否在热循环中反复实例化，以及数组是否发生频繁扩容`,
      `- 区分 **JS 开销** 与 **WebKit 排版绘制开销**`,
      `  - Vitest 在 \`jsdom\` 下运行，能够稳定反映算法复杂度变化`,
      `  - 真实端到端首屏帧率仍需在 Tauri macOS \`WKWebView\` 中辅以 Trace 验收`,
      '',
      `本节最后补充一段较长的中英文混合叙述，以确保整份文档的文本主体比例贴近真实长文笔记而非纯粹的语法压力测试。`,
      `Long-form engineering docs typically alternate between dense narrative paragraphs, occasional structured tables, concise code excerpts, and visual summary cards.`,
      `在保留所有格式化细节的前提下，\`ReadingSurface\` 只需在内容哈希变更时重新分段，就能把切换标签页或滚动浏览的额外开销降到最低。`,
      `Readers expect a 50,000-line specification or research log to open almost instantaneously, with zero UI stutter and zero risk of silent overwrites.`,
      '',
      `> 复盘提醒（Section ${n}）：每当为阅读模式引入块级交互或额外 DOM 注解时，先跑一次 \`pnpm exec vitest bench --run src/perf\` 记录基线变化。`,
      '',
      `至此第 ${n} 章的混合内容周期结束，下一章将继续按确定性模版递增索引并轮换代码块语言与卡片指标。`,
      `End of deterministic cycle ${n}; continuing directly into the next section with predictable structure and exact line accounting.`,
      '',
      `补充说明：当文档规模达到 10,000 行甚至 50,000 行时，任何看似微小的单行正则回溯或额外数组分配都会被放大数万倍。`,
      `Regularly running the 1k, 10k, and 50k tiers together reveals whether a change shifts only constant setup cost or degrades asymptotic per-line throughput.`,
      `在对比改动前后的基准结果时，若 50k 混合文档与 50k 纯段落对照文档同时变慢，通常说明瓶颈来自共享主路径（如分词、编码或清洗）；若仅混合文档变慢，则优先排查代码高亮、表格或 HTML 卡片解析。`,
      '',
      `另一方面，如果只有 \`parseHtmlBlockBindings\` 显著增加而 Markdown 分段与 Prose 渲染保持不变，问题几乎可以锁定在 \`parse5\` 遍历或属性注入逻辑。`,
      `This separation between mixed workloads and the plain-paragraph control provides a clear diagnostic lens without requiring manual profiling setup on every PR.`,
      `持续守住这条性能基线，才能保证在不断演进的阅读与编辑体验背后，软件依然维持极轻快的原生手感。`,
      '',
      `为了便于跨提交追溯，建议在重大渲染架构调整前后将基准输出摘要附在变更说明中，记录硬件环境与关键阶段的中位耗时变化。`,
      `Consistent measurement habits keep performance regressions visible early, when fixes are still small, local, and inexpensive.`,
      '',
      `在阅读器与源码编辑器并存的设计下，保持数据流单向且可预测同样关键：文件变更进入状态层后，仅触发必要的派生计算。`,
      `With deterministic ~200-line cycles across every scale tier, HTML block density remains constant at roughly five cards per thousand lines.`,
      '',
      `下一节将承接相同的结构节奏继续展开，确保整篇文档在任意截取长度下都具备均匀的语法分布与稳定的统计特征。`,
      `Continuing seamlessly to section ${n + 1} with uniform prose weight and balanced block distribution.`,
      '',
    ],
  ];
}

function padToExactLines(lines: string[], targetLines: number): string[] {
  if (lines.length > targetLines) {
    const sliced = lines.slice(0, targetLines);
    if (sliced.length > 0 && sliced[sliced.length - 1].length === 0) {
      sliced[sliced.length - 1] = PLAIN_SENTENCES[0];
    }
    return sliced;
  }

  let padIdx = 0;
  while (lines.length < targetLines) {
    const remaining = targetLines - lines.length;
    const isSeparatorSlot = padIdx > 0 && padIdx % 4 === 3 && remaining > 1;
    if (isSeparatorSlot) {
      lines.push('');
    } else {
      const sentence = PLAIN_SENTENCES[padIdx % PLAIN_SENTENCES.length];
      lines.push(`${sentence} (pad-${padIdx + 1})`);
    }
    padIdx++;
  }

  if (lines.length > 0 && lines[lines.length - 1].length === 0) {
    lines[lines.length - 1] = `${PLAIN_SENTENCES[0]} (end)`;
  }

  return lines;
}

/**
 * Deterministically generates a realistic mixed Markdown document with exact
 * `targetLines` lines, leading YAML frontmatter, bilingual prose, nested lists,
 * task lists, callouts, GFM tables, multi-language fenced code blocks, and one
 * `<style>`-backed AI HTML card block roughly every 200 lines.
 */
export function generateMixedDocument(targetLines: number): string {
  if (targetLines <= 0) {
    return '';
  }

  const lines: string[] = [];

  if (targetLines >= 10) {
    lines.push(...buildFrontmatter(targetLines));
  }

  let sectionIndex = 1;
  let stopped = false;

  while (!stopped && lines.length < targetLines) {
    const chunks = buildSectionChunks(sectionIndex);
    for (const chunk of chunks) {
      if (lines.length + chunk.length > targetLines) {
        stopped = true;
        break;
      }
      lines.push(...chunk);
    }
    sectionIndex++;
  }

  return padToExactLines(lines, targetLines).join('\n');
}

/**
 * Deterministically generates a plain-paragraph-only Markdown control document
 * with exact `targetLines` lines (no frontmatter, headings, lists, tables,
 * code blocks, callouts, or HTML blocks).
 */
export function generatePlainParagraphDocument(targetLines: number): string {
  if (targetLines <= 0) {
    return '';
  }

  const lines: string[] = [];
  let paragraphIndex = 0;

  while (lines.length < targetLines) {
    const remaining = targetLines - lines.length;
    const isBlankSlot = lines.length > 0 && lines.length % 5 === 4 && remaining > 1;
    if (isBlankSlot) {
      lines.push('');
    } else {
      const sentence = PLAIN_SENTENCES[paragraphIndex % PLAIN_SENTENCES.length];
      lines.push(`${sentence} [P${paragraphIndex + 1}]`);
      paragraphIndex++;
    }
  }

  return lines.join('\n');
}

/** 1,000-line realistic mixed Markdown + AI HTML card benchmark fixture. */
export const FIXTURE_MIXED_1K: string = generateMixedDocument(1_000);

/** 10,000-line realistic mixed Markdown + AI HTML card benchmark fixture. */
export const FIXTURE_MIXED_10K: string = generateMixedDocument(10_000);

/** 50,000-line realistic mixed Markdown + AI HTML card benchmark fixture. */
export const FIXTURE_MIXED_50K: string = generateMixedDocument(50_000);

/** 50,000-line plain-paragraph-only control fixture (no code blocks, tables, or HTML blocks). */
export const FIXTURE_PLAIN_50K: string = generatePlainParagraphDocument(50_000);
