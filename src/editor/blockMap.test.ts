import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import {
  isFrontmatterSegment,
  segmentMarkdownDocument,
} from '../html_blocks/detector';
import {
  replaceUtf8ByteRange,
  sliceUtf8Bytes,
} from '../html_blocks/offsetMapper';
import { applySurgicalPatchInMemory } from '../html_blocks/writeback';
import { renderMarkdownProse } from './markdownRenderer';
import {
  computeLineByteSpans,
  findLineNumberForByte,
  resolveBlockByteRange,
  resolveFrontmatterByteRange,
} from './blockMap';

const encoder = new TextEncoder();

const TOP_LEVEL_BLOCK_TOKENS = new Set([
  'paragraph_open',
  'heading_open',
  'bullet_list_open',
  'ordered_list_open',
  'blockquote_open',
  'table_open',
  'fence',
  'code_block',
  'hr',
]);

function createReferenceParser(): MarkdownIt {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: true,
    breaks: true,
  });
  md.linkify.set({ fuzzyLink: false });
  md.disable('lheading');
  return md;
}

describe('blockMap & reading-mode block localization', () => {
  const interleavedCrlfLines = [
    '\uFEFF---',
    'title: "BeRead 块级编辑 🚀"',
    'tags: [markdown, 性能, 编辑器]',
    'beread_width: wide',
    '---',
    '',
    '# 主标题 ✨ 中文与 Emoji',
    '',
    '第一段包含 **粗体**、`行内代码` 与多字节表情 😀🎉，',
    '以及同一段落的第二行续写。',
    '',
    '- 外层列表项 A',
    '  - 嵌套无序子项 1',
    '  - 嵌套无序子项 2 🚀',
    '    1. 三层有序子项',
    '    2. 第二条有序子项',
    '- 外层列表项 B',
    '',
    '1. 顶层有序一',
    '2. 顶层有序二',
    '',
    '> 普通引用第一行',
    '> 普通引用第二行（含中文）',
    '',
    '> [!NOTE]',
    '> Callout 提示框内容，支持 **Markdown**。',
    '',
    '| 指标 | 数值 | 状态 |',
    '| :--- | ---: | :---: |',
    '| 首屏渲染 | 12ms | ✅ |',
    '| 字节回写 | 100% | 🚀 |',
    '',
    '```ts',
    'const label = "中文代码块 🚀";',
    'export function add(a: number, b: number): number {',
    '  return a + b;',
    '}',
    '```',
    '',
    '<div class="kpi-card">',
    '  <span class="label">嵌入式 HTML 卡片</span>',
    '  <strong class="value">99.9%</strong>',
    '</div>',
    '',
    '---',
    '',
    '    // 缩进代码块 (4 spaces)',
    '    const indented = true;',
    '',
    '```html render',
    '<section class="summary"><p>围栏 HTML 渲染块 ✨</p></section>',
    '```',
    '',
    '末尾段落无尾随换行符 🎯',
  ];

  const interleavedCrlfDoc = interleavedCrlfLines.join('\r\n');

  it('splits YAML frontmatter into its own segment and aligns every top-level block data-bk-* with token.map and exact source bytes', () => {
    const segments = segmentMarkdownDocument(interleavedCrlfDoc);
    const index = computeLineByteSpans(interleavedCrlfDoc);

    expect(index.hasBom).toBe(true);
    expect(index.lineEnding).toBe('\r\n');
    expect(index.lines).toHaveLength(interleavedCrlfLines.length);

    // Frontmatter is segment 0
    expect(isFrontmatterSegment(segments[0])).toBe(true);
    if (!isFrontmatterSegment(segments[0])) return;

    expect(segments[0].startLine).toBe(1);
    expect(segments[0].endLine).toBe(5);

    const fmRange = resolveFrontmatterByteRange(
      interleavedCrlfDoc,
      segments[0].startLine,
      segments[0].endLine,
      index
    );
    expect(fmRange).not.toBeNull();
    if (!fmRange) return;

    // Skips 3-byte UTF-8 BOM while preserving exact CRLF frontmatter content
    expect(fmRange.startByte).toBe(3);
    expect(fmRange.rawText).toBe(
      [
        '---',
        'title: "BeRead 块级编辑 🚀"',
        'tags: [markdown, 性能, 编辑器]',
        'beread_width: wide',
        '---',
      ].join('\r\n')
    );
    expect(
      sliceUtf8Bytes(interleavedCrlfDoc, fmRange.startByte, fmRange.endByte)
    ).toBe(fmRange.rawText);

    // Verify both interleaved HTML blocks are present
    const htmlSegments = segments.filter((s) => s.kind === 'html');
    expect(htmlSegments).toHaveLength(2);

    const refMd = createReferenceParser();
    const checkedBlocks: Array<{ tag: string; rawText: string }> = [];

    for (const seg of segments) {
      if (seg.kind !== 'markdown' || isFrontmatterSegment(seg)) continue;

      const refTokens = refMd
        .parse(seg.content, {})
        .filter(
          (t) =>
            t.level === 0 &&
            t.map !== null &&
            TOP_LEVEL_BLOCK_TOKENS.has(t.type)
        );

      const html = renderMarkdownProse(seg.content, { stripFrontmatter: false });
      const container = document.createElement('div');
      container.innerHTML = html;

      const blockEls = Array.from(container.children).filter((el) =>
        el.hasAttribute('data-bk-start')
      );

      expect(blockEls).toHaveLength(refTokens.length);

      const segLines = seg.content.split('\r\n');

      blockEls.forEach((el, idx) => {
        const bkStart = Number(el.getAttribute('data-bk-start'));
        const bkEnd = Number(el.getAttribute('data-bk-end'));
        const tokenMap = refTokens[idx].map!;

        expect([bkStart, bkEnd]).toEqual(tokenMap);

        // 1) Raw (untrimmed) byte range matches token.map source lines verbatim
        const rawRange = resolveBlockByteRange(
          interleavedCrlfDoc,
          seg.startLine,
          bkStart,
          bkEnd,
          { index, trimTrailingBlankLines: false }
        );
        expect(rawRange).not.toBeNull();
        if (!rawRange) return;

        const expectedRawSlice = segLines
          .slice(tokenMap[0], tokenMap[1])
          .join('\r\n');
        expect(rawRange.rawText).toBe(expectedRawSlice);
        expect(
          sliceUtf8Bytes(
            interleavedCrlfDoc,
            rawRange.startByte,
            rawRange.endByte
          )
        ).toBe(expectedRawSlice);

        // 2) Default (trimmed) byte range preserves inter-block blank lines
        const editRange = resolveBlockByteRange(
          interleavedCrlfDoc,
          seg.startLine,
          bkStart,
          bkEnd,
          { index }
        );
        expect(editRange).not.toBeNull();
        if (!editRange) return;

        let trimmedEnd = tokenMap[1];
        while (
          trimmedEnd > tokenMap[0] + 1 &&
          segLines[trimmedEnd - 1].trim() === ''
        ) {
          trimmedEnd--;
        }
        const expectedTrimmedSlice = segLines
          .slice(tokenMap[0], trimmedEnd)
          .join('\r\n');
        expect(editRange.rawText).toBe(expectedTrimmedSlice);
        expect(
          sliceUtf8Bytes(
            interleavedCrlfDoc,
            editRange.startByte,
            editRange.endByte
          )
        ).toBe(expectedTrimmedSlice);

        checkedBlocks.push({
          tag: el.tagName.toLowerCase(),
          rawText: editRange.rawText,
        });
      });
    }

    // Confirm all expected top-level block types were verified
    // (tables are wrapped in div.beread-table-wrap; fenced code in div.beread-code-block)
    const tags = checkedBlocks.map((b) => b.tag);
    expect(tags).toEqual([
      'h1',
      'p',
      'ul',
      'ol',
      'blockquote',
      'blockquote', // callout
      'div', // table wrapper (.beread-table-wrap)
      'div', // fenced code wrapper (.beread-code-block)
      'hr',
      'pre', // indented code_block
      'p', // trailing paragraph without final newline
    ]);
  });

  it('round-trips surgical edits across frontmatter, middle blocks, and EOF without altering a single byte outside [startByte, endByte)', () => {
    const segments = segmentMarkdownDocument(interleavedCrlfDoc);
    const index = computeLineByteSpans(interleavedCrlfDoc);
    const origBytes = encoder.encode(interleavedCrlfDoc);

    const targets: Array<{
      label: string;
      startByte: number;
      endByte: number;
      oldText: string;
      newText: string;
    }> = [];

    // 1. Frontmatter replacement
    const fmSeg = segments[0];
    if (isFrontmatterSegment(fmSeg)) {
      const fmRange = resolveFrontmatterByteRange(
        interleavedCrlfDoc,
        fmSeg.startLine,
        fmSeg.endLine,
        index
      )!;
      targets.push({
        label: 'frontmatter',
        startByte: fmRange.startByte,
        endByte: fmRange.endByte,
        oldText: fmRange.rawText,
        newText: fmRange.rawText.replace('wide', 'full'),
      });
    }

    // 2. Every markdown block in the document
    for (const seg of segments) {
      if (seg.kind !== 'markdown' || isFrontmatterSegment(seg)) continue;
      const html = renderMarkdownProse(seg.content, { stripFrontmatter: false });
      const container = document.createElement('div');
      container.innerHTML = html;

      for (const el of Array.from(container.children)) {
        const bkStartAttr = el.getAttribute('data-bk-start');
        const bkEndAttr = el.getAttribute('data-bk-end');
        if (bkStartAttr === null || bkEndAttr === null) continue;
        const range = resolveBlockByteRange(
          interleavedCrlfDoc,
          seg.startLine,
          Number(bkStartAttr),
          Number(bkEndAttr),
          { index }
        )!;
        targets.push({
          label: `${el.tagName.toLowerCase()}@${range.startLine}-${range.endLine}`,
          startByte: range.startByte,
          endByte: range.endByte,
          oldText: range.rawText,
          newText: `${range.rawText}（已更新🔥）`,
        });
      }
    }

    expect(targets.length).toBeGreaterThanOrEqual(12);

    for (const t of targets) {
      const { nextSource } = applySurgicalPatchInMemory(interleavedCrlfDoc, {
        filePath: 'interleaved.md',
        startByte: t.startByte,
        endByte: t.endByte,
        expectedOldUtf8: t.oldText,
        newUtf8: t.newText,
      });

      const nextBytes = encoder.encode(nextSource);
      const insertedBytes = encoder.encode(t.newText);

      // Prefix bytes (including BOM, prior blocks, CRLF) must be byte-for-byte identical
      expect(Array.from(nextBytes.subarray(0, t.startByte))).toEqual(
        Array.from(origBytes.subarray(0, t.startByte))
      );

      // Replaced span matches newText bytes identically
      expect(
        Array.from(
          nextBytes.subarray(t.startByte, t.startByte + insertedBytes.length)
        )
      ).toEqual(Array.from(insertedBytes));

      // Suffix bytes (including trailing CRLF, blank lines, HTML blocks) must be byte-for-byte identical
      expect(
        Array.from(nextBytes.subarray(t.startByte + insertedBytes.length))
      ).toEqual(Array.from(origBytes.subarray(t.endByte)));
    }
  });

  it('handles BOM without frontmatter, LF with trailing newline, and findLineNumberForByte accurately', () => {
    const bomOnlyDoc = '\uFEFF# 首行标题\n\n第二段正文\n';
    const index = computeLineByteSpans(bomOnlyDoc);
    expect(index.hasBom).toBe(true);
    expect(index.lineEnding).toBe('\n');

    const segments = segmentMarkdownDocument(bomOnlyDoc);
    expect(segments).toHaveLength(1);
    expect(isFrontmatterSegment(segments[0])).toBe(false);

    const html = renderMarkdownProse(
      segments[0].kind === 'markdown' ? segments[0].content : '',
      { stripFrontmatter: false }
    );
    const div = document.createElement('div');
    div.innerHTML = html;
    const h1 = div.querySelector('h1');
    const p = div.querySelector('p');
    expect(h1).not.toBeNull();
    expect(p).not.toBeNull();

    const h1Range = resolveBlockByteRange(
      bomOnlyDoc,
      1,
      Number(h1!.getAttribute('data-bk-start')),
      Number(h1!.getAttribute('data-bk-end')),
      { index }
    )!;
    expect(h1Range.startByte).toBe(3);
    expect(h1Range.rawText).toBe('# 首行标题');

    // Replacing heading keeps BOM and trailing newline intact
    const replaced = replaceUtf8ByteRange(
      bomOnlyDoc,
      h1Range.startByte,
      h1Range.endByte,
      '# 新标题'
    );
    expect(replaced).toBe('\uFEFF# 新标题\n\n第二段正文\n');

    const pRange = resolveBlockByteRange(
      bomOnlyDoc,
      1,
      Number(p!.getAttribute('data-bk-start')),
      Number(p!.getAttribute('data-bk-end')),
      { index }
    )!;
    expect(pRange.rawText).toBe('第二段正文');
    expect(findLineNumberForByte(index.lines, pRange.startByte)).toBe(3);
  });

  it('treats CR-only line endings identically to markdown-it normalization with exact UTF-8 byte spans', () => {
    const crLines = [
      '\uFEFF# 旧 Mac 标题 🚀',
      '',
      '第一段含中文与 **粗体**',
      '同一段第二行续写',
      '',
      '- 列表项 A',
      '- 列表项 B 🎯',
      '',
      '末尾无尾随回车',
    ];
    const crDoc = crLines.join('\r');
    const index = computeLineByteSpans(crDoc);

    expect(index.hasBom).toBe(true);
    expect(index.lines).toHaveLength(crLines.length);

    // Every line's [startByte, contentEndByte) slices to the exact source line,
    // and [contentEndByte, endByte) is the exact CR terminator (or empty at EOF).
    for (let i = 0; i < crLines.length; i++) {
      const span = index.lines[i];
      expect(sliceUtf8Bytes(crDoc, span.startByte, span.contentEndByte)).toBe(
        crLines[i]
      );
      const term = sliceUtf8Bytes(crDoc, span.contentEndByte, span.endByte);
      expect(term).toBe(i < crLines.length - 1 ? '\r' : '');
      if (i > 0) {
        expect(span.startByte).toBe(index.lines[i - 1].endByte);
      }
    }
    expect(index.lines[index.lines.length - 1].endByte).toBe(index.bytes.length);

    // Aligns every top-level block from markdown-it / renderMarkdownProse with exact CR byte spans
    const refMd = createReferenceParser();
    const refTokens = refMd
      .parse(crDoc.replace(/^\uFEFF/, ''), {})
      .filter(
        (t) =>
          t.level === 0 &&
          t.map !== null &&
          TOP_LEVEL_BLOCK_TOKENS.has(t.type)
      );

    const html = renderMarkdownProse(crDoc, { stripFrontmatter: false });
    const container = document.createElement('div');
    container.innerHTML = html;
    const blockEls = Array.from(container.children).filter((el) =>
      el.hasAttribute('data-bk-start')
    );

    expect(blockEls).toHaveLength(refTokens.length);
    expect(blockEls.map((el) => el.tagName.toLowerCase())).toEqual([
      'h1',
      'p',
      'ul',
      'p',
    ]);

    // Heading skips leading 3-byte BOM and preserves trailing \r
    const h1Range = resolveBlockByteRange(
      crDoc,
      1,
      Number(blockEls[0].getAttribute('data-bk-start')),
      Number(blockEls[0].getAttribute('data-bk-end')),
      { index }
    )!;
    expect(h1Range.startByte).toBe(3);
    expect(h1Range.rawText).toBe('# 旧 Mac 标题 🚀');
    expect(sliceUtf8Bytes(crDoc, h1Range.startByte, h1Range.endByte)).toBe(
      '# 旧 Mac 标题 🚀'
    );

    // Multi-line paragraph preserves internal \r verbatim
    const p1Range = resolveBlockByteRange(
      crDoc,
      1,
      Number(blockEls[1].getAttribute('data-bk-start')),
      Number(blockEls[1].getAttribute('data-bk-end')),
      { index }
    )!;
    expect(p1Range.rawText).toBe('第一段含中文与 **粗体**\r同一段第二行续写');
    expect(findLineNumberForByte(index.lines, p1Range.startByte)).toBe(3);

    // Surgical edit on list preserves every CR byte outside [startByte, endByte)
    const listRange = resolveBlockByteRange(
      crDoc,
      1,
      Number(blockEls[2].getAttribute('data-bk-start')),
      Number(blockEls[2].getAttribute('data-bk-end')),
      { index }
    )!;
    expect(listRange.rawText).toBe('- 列表项 A\r- 列表项 B 🎯');

    const { nextSource } = applySurgicalPatchInMemory(crDoc, {
      filePath: 'cr-only.md',
      startByte: listRange.startByte,
      endByte: listRange.endByte,
      expectedOldUtf8: listRange.rawText,
      newUtf8: '- 列表项 A（已改）\r- 列表项 B 🎯',
    });
    expect(nextSource).toBe(
      crDoc.replace('- 列表项 A\r- 列表项 B 🎯', '- 列表项 A（已改）\r- 列表项 B 🎯')
    );

    // Frontmatter range works on CR-only docs too
    const crFrontmatterDoc = '---\rtitle: CR\r---\r\rBody\r';
    const crFmIdx = computeLineByteSpans(crFrontmatterDoc);
    expect(crFmIdx.lines).toHaveLength(5);
    const crFmRange = resolveFrontmatterByteRange(crFrontmatterDoc, 1, 3, crFmIdx)!;
    expect(crFmRange.rawText).toBe('---\rtitle: CR\r---');
  });

  it('keeps exact byte spans for mixed CRLF, CR, LF, consecutive CR+CRLF, and trailing CR', () => {
    const mixed = 'a\r\nb\rc\nd\r\r\ne\n\rf\r';
    const index = computeLineByteSpans(mixed);

    // Matches markdown-it normalization `/\r\n?|\n/g` -> '\n'
    const normalizedLineCount = mixed.replace(/\r\n?|\n/g, '\n').split('\n').length - 1;
    expect(index.lines).toHaveLength(normalizedLineCount);

    const decodedContents = index.lines.map((span) =>
      sliceUtf8Bytes(mixed, span.startByte, span.contentEndByte)
    );
    expect(decodedContents).toEqual(['a', 'b', 'c', 'd', '', 'e', '', 'f']);

    const decodedTerms = index.lines.map((span) =>
      sliceUtf8Bytes(mixed, span.contentEndByte, span.endByte)
    );
    expect(decodedTerms).toEqual(['\r\n', '\r', '\n', '\r', '\r\n', '\n', '\r', '\r']);

    // Contiguous byte coverage from 0 to EOF
    expect(index.lines[0].startByte).toBe(0);
    for (let i = 1; i < index.lines.length; i++) {
      expect(index.lines[i].startByte).toBe(index.lines[i - 1].endByte);
    }
    expect(index.lines[index.lines.length - 1].endByte).toBe(index.bytes.length);
  });

  it('keeps block boundaries consistent with disabled Setext headings across paragraphs, <hr>, ATX headings, and frontmatter', () => {
    const doc = [
      '---',
      'title: "No Setext"',
      '---',
      '',
      '# ATX Heading',
      '',
      '手机端：',
      '-',
      '',
      'Title',
      '===',
      '',
      '段落',
      '---',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    const index = computeLineByteSpans(doc);

    expect(segments).toHaveLength(2);
    expect(isFrontmatterSegment(segments[0])).toBe(true);
    const bodySeg = segments[1];
    expect(bodySeg.kind).toBe('markdown');
    if (bodySeg.kind !== 'markdown') return;

    const html = renderMarkdownProse(bodySeg.content, { stripFrontmatter: false });
    const container = document.createElement('div');
    container.innerHTML = html;

    const blocks = Array.from(container.children).filter((el) =>
      el.hasAttribute('data-bk-start')
    );

    const resolved = blocks.map((el) => {
      const range = resolveBlockByteRange(
        doc,
        bodySeg.startLine,
        Number(el.getAttribute('data-bk-start')),
        Number(el.getAttribute('data-bk-end')),
        { index }
      );
      return {
        tag: el.tagName.toLowerCase(),
        rawText: range?.rawText ?? null,
      };
    });

    expect(resolved).toEqual([
      { tag: 'h1', rawText: '# ATX Heading' },
      { tag: 'p', rawText: '手机端：\n-' },
      { tag: 'p', rawText: 'Title\n===' },
      { tag: 'p', rawText: '段落' },
      { tag: 'hr', rawText: '---' },
    ]);
  });
});
