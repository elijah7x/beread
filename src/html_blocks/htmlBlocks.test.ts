import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DOMPurify from 'dompurify';
import {
  extractFrontmatterMeta,
  renderMarkdownProse,
} from '../editor/markdownRenderer';
import shadowBridgeCss from '../styles/shadowBridge.css?raw';
import {
  parseHtmlBlockBindings,
  sanitizeHtmlBlockForDisplay,
} from './astParser';
import {
  HtmlBlockElement,
  placeCaretAtPoint,
  SHADOW_EDIT_CSS,
  SHADOW_OBSIDIAN_BRIDGE_CSS,
  toggleCheckboxOpenTag,
  upgradeSmallCircularDashedBorders,
} from './HtmlBlockElement';
import { segmentMarkdownDocument } from './detector';
import {
  createUtf16ToByteMapper,
  replaceUtf8ByteRange,
  sliceUtf8Bytes,
  utf8ByteLength,
} from './offsetMapper';
import {
  applySurgicalPatchInMemory,
  escapeMinimalHtmlText,
  normalizeLineEndingsForHtmlText,
  shiftBindingsAfterPatch,
} from './writeback';
import type { HtmlBlockSlice, SurgicalPatchRequest } from '../types';

describe('offsetMapper', () => {
  it('computes exact UTF-8 byte offsets across ASCII, 3-byte CJK, and 4-byte Emoji surrogate pairs', () => {
    const sample = 'A中😀B';
    expect(utf8ByteLength(sample)).toBe(1 + 3 + 4 + 1);

    const map = createUtf16ToByteMapper(sample, 100);
    expect(map(0)).toBe(100);
    expect(map(1)).toBe(101); // after 'A'
    expect(map(2)).toBe(104); // after '中' (3 bytes)
    expect(map(4)).toBe(108); // after '😀' (2 UTF-16 code units, 4 UTF-8 bytes)
    expect(map(5)).toBe(109); // after 'B'
  });

  it('slices and replaces UTF-8 byte ranges accurately', () => {
    const text = 'prefix-月度活跃🚀-suffix';
    const start = utf8ByteLength('prefix-');
    const end = utf8ByteLength('prefix-月度活跃🚀');
    expect(sliceUtf8Bytes(text, start, end)).toBe('月度活跃🚀');

    const updated = replaceUtf8ByteRange(text, start, end, '季度留存✨');
    expect(updated).toBe('prefix-季度留存✨-suffix');
  });
});

describe('detector (segmentMarkdownDocument)', () => {
  it('ignores YAML frontmatter and normal fenced code blocks, detects balanced HTML across blank lines, pairs <style> with container, and handles html render fences', () => {
    const doc = [
      '---',
      'title: BeRead 测试 🚀',
      '---',
      '',
      '# Q3 性能指标',
      '',
      '<style>',
      '  .kpi-grid > .kpi-card { border: 1px solid var(--beread-border-default); }',
      '</style>',
      '',
      '<div class="kpi-grid" data-expr="a > b">',
      '  <!-- P99 延迟卡片 -->',
      '',
      '  <div class="kpi-card" data-metric="latency">',
      '    <span class="title">P99 首屏延迟</span>',
      '    <strong class="value">48ms</strong>',
      '  </div>',
      '</div>',
      '',
      '正文段落包含行内 <span>标签</span> 不应切分。',
      '',
      '```html',
      '<div class="ignored-code-block">Do not detect</div>',
      '```',
      '',
      '```html render',
      '<section class="summary">',
      '  <p>显式渲染块</p>',
      '</section>',
      '```',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    expect(segments).toHaveLength(5);

    expect(segments[0]).toMatchObject({
      kind: 'markdown',
      isFrontmatter: true,
      startLine: 1,
      endLine: 3,
    });

    expect(segments[1]).toMatchObject({
      kind: 'markdown',
      startLine: 4,
      endLine: 6,
    });

    const pairedHtml = segments[2];
    expect(pairedHtml.kind).toBe('html');
    if (pairedHtml.kind === 'html') {
      expect(pairedHtml.slice.isFencedRender).toBeUndefined();
      expect(pairedHtml.slice.startLine).toBe(7);
      expect(pairedHtml.slice.endLine).toBe(18);
      expect(pairedHtml.slice.rawHtml.startsWith('<style>')).toBe(true);
      expect(pairedHtml.slice.rawHtml.endsWith('</div>')).toBe(true);
      expect(
        sliceUtf8Bytes(
          doc,
          pairedHtml.slice.fileStartByte,
          pairedHtml.slice.fileEndByte
        )
      ).toBe(pairedHtml.slice.rawHtml);
    }

    const middleMd = segments[3];
    expect(middleMd.kind).toBe('markdown');
    if (middleMd.kind === 'markdown') {
      expect(middleMd.content).toContain('<div class="ignored-code-block">');
      expect(middleMd.content).toContain('正文段落包含行内 <span>标签</span>');
    }

    const fencedRender = segments[4];
    expect(fencedRender.kind).toBe('html');
    if (fencedRender.kind === 'html') {
      expect(fencedRender.slice.isFencedRender).toBe(true);
      expect(fencedRender.slice.rawHtml).toBe(
        '<section class="summary">\n  <p>显式渲染块</p>\n</section>'
      );
      expect(
        sliceUtf8Bytes(
          doc,
          fencedRender.slice.fileStartByte,
          fencedRender.slice.fileEndByte
        )
      ).toBe(fencedRender.slice.rawHtml);
    }
  });

  it('omits trailing empty markdown when document ends cleanly at html render fence', () => {
    const doc = [
      '# Intro',
      '',
      '```html render',
      '<div>Hello</div>',
      '```',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    expect(segments).toHaveLength(2);
    expect(segments[0].kind).toBe('markdown');
    expect(segments[1].kind).toBe('html');
  });
});

describe('astParser (parseHtmlBlockBindings)', () => {
  it('trims structural indentation whitespace around editable text nodes and sanitizes dangerous markup', () => {
    const rawHtml = [
      '<style>.card { color: red; }</style>',
      '<div class="metric-card" onclick="alert(1)">',
      '  <!-- 指标说明 -->',
      '  <span class="label">',
      '    月度活跃用户 &amp; 留存 🚀',
      '  </span>',
      '  <strong class="value">48ms</strong>',
      '  <script>evil()</script>',
      '  <iframe src="https://evil.test"></iframe>',
      '  <a href="javascript:alert(1)">安全链接文本</a>',
      '  <svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>',
      '</div>',
    ].join('\n');

    const prefix = '# Header\n\n';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-0',
      fileStartByte: utf8ByteLength(prefix),
      fileEndByte: utf8ByteLength(prefix + rawHtml),
      startLine: 3,
      endLine: 14,
      rawHtml,
    };

    const fullDoc = prefix + rawHtml;
    const { bindings, annotatedHtml } = parseHtmlBlockBindings(slice);

    expect(bindings).toHaveLength(3);

    expect(bindings[0]).toMatchObject({
      blockId: 'blk-0',
      rawText: '月度活跃用户 &amp; 留存 🚀',
      decodedText: '月度活跃用户 & 留存 🚀',
      tagName: 'span',
      isSingleLine: true,
    });
    expect(
      sliceUtf8Bytes(fullDoc, bindings[0].fileStartByte, bindings[0].fileEndByte)
    ).toBe('月度活跃用户 &amp; 留存 🚀');

    expect(bindings[1]).toMatchObject({
      rawText: '48ms',
      decodedText: '48ms',
      tagName: 'strong',
      isSingleLine: true,
    });

    expect(bindings[2]).toMatchObject({
      rawText: '安全链接文本',
      decodedText: '安全链接文本',
      tagName: 'a',
      isSingleLine: true,
    });

    expect(annotatedHtml).toContain('<style>.card { color: red; }</style>');
    expect(annotatedHtml).toContain('<svg');
    expect(annotatedHtml).toContain(`data-beread-text-id="${bindings[0].nodeId}"`);
    expect(annotatedHtml).toContain('data-beread-single-line="true"');
    expect(annotatedHtml).not.toContain('<script');
    expect(annotatedHtml).not.toContain('<iframe');
    expect(annotatedHtml).not.toContain('onclick');
    expect(annotatedHtml).not.toContain('javascript:');
  });
});

describe('writeback (surgical patch & STALE_OFFSET)', () => {
  it('preserves untouched Markdown lines, comments, attributes, and indentation byte-for-byte when editing a CJK KPI value', () => {
    const doc = [
      '---',
      'owner: 产品团队',
      '---',
      '',
      '## Q3 性能指标 🚀',
      '',
      '<div class="kpi-grid" style="display:grid;grid-template-columns:repeat(2,1fr);gap:12px">',
      '  <!-- P99 延迟卡片 -->',
      '  <div class="kpi-card" data-metric="latency">',
      '    <span class="title">',
      '      P99 首屏延迟',
      '    </span>',
      '    <strong class="value">48ms</strong>',
      '  </div>',
      '</div>',
      '',
      '结尾段落保持原样。',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    const htmlSegment = segments.find((s) => s.kind === 'html');
    expect(htmlSegment?.kind).toBe('html');
    if (!htmlSegment || htmlSegment.kind !== 'html') return;

    const { bindings } = parseHtmlBlockBindings(htmlSegment.slice);
    const titleBinding = bindings.find((b) => b.decodedText === 'P99 首屏延迟');
    const valueBinding = bindings.find((b) => b.decodedText === '48ms');
    expect(titleBinding).toBeDefined();
    expect(valueBinding).toBeDefined();
    if (!titleBinding || !valueBinding) return;

    const replacementDecoded = '32ms（已优化 & 达标）';
    const replacementRaw = escapeMinimalHtmlText(replacementDecoded);
    expect(replacementRaw).toBe('32ms（已优化 &amp; 达标）');

    const { nextSource, deltaBytes } = applySurgicalPatchInMemory(doc, {
      filePath: 'report.md',
      startByte: valueBinding.fileStartByte,
      endByte: valueBinding.fileEndByte,
      expectedOldUtf8: valueBinding.rawText,
      newUtf8: replacementRaw,
    });

    expect(deltaBytes).toBe(utf8ByteLength(replacementRaw) - utf8ByteLength('48ms'));

    const expectedDoc = doc.replace(
      '<strong class="value">48ms</strong>',
      '<strong class="value">32ms（已优化 &amp; 达标）</strong>'
    );
    expect(nextSource).toBe(expectedDoc);

    // Edit title too after shifting (title is before value, so unshifted; test shifting on reverse order)
    const shiftedAfterTitle = shiftBindingsAfterPatch(
      bindings,
      titleBinding.fileStartByte,
      10
    );
    const shiftedValue = shiftedAfterTitle.find((b) => b.nodeId === valueBinding.nodeId);
    expect(shiftedValue?.fileStartByte).toBe(valueBinding.fileStartByte + 10);
    expect(shiftedValue?.fileEndByte).toBe(valueBinding.fileEndByte + 10);
  });

  it('throws STALE_OFFSET when expectedOldUtf8 does not match the current byte range', () => {
    const doc = '<div class="card"><strong>48ms</strong></div>';
    const startByte = doc.indexOf('48ms');
    const endByte = startByte + 4;

    expect(() =>
      applySurgicalPatchInMemory(doc, {
        filePath: 'card.md',
        startByte,
        endByte,
        expectedOldUtf8: '99ms',
        newUtf8: '32ms',
      })
    ).toThrowError('STALE_OFFSET');

    expect(() =>
      applySurgicalPatchInMemory(doc, {
        filePath: 'card.md',
        startByte: 500,
        endByte: 504,
        expectedOldUtf8: '48ms',
        newUtf8: '32ms',
      })
    ).toThrowError('STALE_OFFSET');
  });
});

describe('HTML block checkboxes & asset resolution', () => {
  afterEach(() => {
    cleanup();
  });

  it('extracts checkbox bindings, rewrites relative img src only in annotatedHtml, and persists checkbox toggles byte-for-byte', () => {
    const doc = [
      '---',
      'title: Checklist 卡片',
      '---',
      '',
      '上方保留段落。',
      '',
      '<div class="checklist-card">',
      '  <!-- 保留注释与缩进 -->',
      '  <img src="assets/banner.png" alt="banner">',
      '  <label><input type="checkbox"> 待完成事项 🚀</label>',
      '  <label><input type="checkbox" checked /> 已完成事项</label>',
      '</div>',
      '',
      '下方保留段落。',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    const htmlSegment = segments.find((s) => s.kind === 'html');
    expect(htmlSegment?.kind).toBe('html');
    if (!htmlSegment || htmlSegment.kind !== 'html') return;

    const { bindings, checkboxBindings, annotatedHtml } =
      parseHtmlBlockBindings(htmlSegment.slice, {
        resolveAssetUrl: (rawSrc) => `asset://localhost/vault/${rawSrc}`,
      });

    expect(checkboxBindings).toHaveLength(2);
    expect(checkboxBindings[0]).toMatchObject({
      rawOpenTag: '<input type="checkbox">',
      checked: false,
    });
    expect(checkboxBindings[1]).toMatchObject({
      rawOpenTag: '<input type="checkbox" checked />',
      checked: true,
    });
    expect(
      sliceUtf8Bytes(
        doc,
        checkboxBindings[0].tagStartByte,
        checkboxBindings[0].tagEndByte
      )
    ).toBe('<input type="checkbox">');
    expect(
      sliceUtf8Bytes(
        doc,
        checkboxBindings[1].tagStartByte,
        checkboxBindings[1].tagEndByte
      )
    ).toBe('<input type="checkbox" checked />');

    // Relative img src is rewritten in annotatedHtml without shifting raw file byte offsets
    expect(annotatedHtml).toContain('src="asset://localhost/vault/assets/banner.png"');
    expect(annotatedHtml).toContain(
      `data-beread-checkbox-id="${checkboxBindings[0].checkboxId}"`
    );
    const firstLabelBinding = bindings.find((b) =>
      b.decodedText.includes('待完成事项')
    );
    expect(firstLabelBinding).toBeDefined();
    if (!firstLabelBinding) return;
    expect(
      sliceUtf8Bytes(
        doc,
        firstLabelBinding.fileStartByte,
        firstLabelBinding.fileEndByte
      )
    ).toBe(firstLabelBinding.rawText);

    const committed: Array<{ patch: SurgicalPatchRequest; label: string }> = [];
    const { container } = render(
      React.createElement(HtmlBlockElement, {
        slice: htmlSegment.slice,
        filePath: 'checklist.md',
        bridgeCss: '',
        resolveAssetUrl: (rawSrc) => `asset://localhost/vault/${rawSrc}`,
        onCommitTextEdit: (patch, label) => {
          committed.push({ patch, label });
        },
        onAskAiForBlock: () => {},
      })
    );

    const shadowHost = container.querySelector('.beread-html-shadow-host');
    const shadow = shadowHost?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const inputs = shadow.querySelectorAll<HTMLInputElement>(
      'input[data-beread-checkbox-id]'
    );
    expect(inputs).toHaveLength(2);
    expect(inputs[0].checked).toBe(false);
    expect(inputs[1].checked).toBe(true);

    // Toggle first checkbox ON
    inputs[0].checked = true;
    inputs[0].dispatchEvent(new Event('change', { bubbles: true }));

    expect(committed).toHaveLength(1);
    expect(committed[0].label).toBe('Check item');
    const afterCheck = applySurgicalPatchInMemory(doc, committed[0].patch).nextSource;
    expect(afterCheck).toBe(
      doc.replace('<input type="checkbox">', '<input type="checkbox" checked>')
    );

    // Toggle second checkbox OFF (verifies shifted byte offsets on same mounted block)
    inputs[1].checked = false;
    inputs[1].dispatchEvent(new Event('change', { bubbles: true }));

    expect(committed).toHaveLength(2);
    expect(committed[1].label).toBe('Uncheck item');
    const afterUncheck = applySurgicalPatchInMemory(
      afterCheck,
      committed[1].patch
    ).nextSource;
    expect(afterUncheck).toBe(
      afterCheck.replace('<input type="checkbox" checked />', '<input type="checkbox" />')
    );
  });
});

describe('markdownRenderer (frontmatter, highlight, task lists, callouts, assets)', () => {
  it('extractFrontmatterMeta parses beread_width and title cleanly', () => {
    const doc = [
      '---',
      'title: "BeRead Architecture 🚀"',
      'beread_width: wide',
      'author: team',
      '---',
      '',
      '# Body',
    ].join('\n');

    expect(extractFrontmatterMeta(doc)).toEqual({
      title: 'BeRead Architecture 🚀',
      width: 'wide',
    });

    expect(
      extractFrontmatterMeta('---\nberead_width: invalid\n---\n\nText')
    ).toEqual({});
    expect(extractFrontmatterMeta('# No frontmatter')).toEqual({});
  });

  it('highlights code blocks, renders GFM task checkboxes and callouts, and resolves relative assets and .md links', () => {
    const md = [
      '---',
      'title: Demo',
      'beread_width: full',
      '---',
      '',
      '```ts',
      'const count: number = 42;',
      '```',
      '',
      '```unknownlang',
      '<script>alert(1)</script>',
      '```',
      '',
      '- [ ] Pending task',
      '- [x] Completed task',
      '- [X] Uppercase checked',
      '',
      '> [!NOTE]',
      '> Helpful context here.',
      '',
      '> [!WARNING] Watch out',
      '',
      '![Diagram](assets/diagram.png)',
      '![Remote](https://example.com/pic.png)',
      '',
      '[Next Doc](./notes/next.md#sec)',
      '[External](https://example.com)',
      'BeRead.md',
    ].join('\n');

    const seenAssets: string[] = [];
    const html = renderMarkdownProse(md, {
      resolveAssetUrl: (rawSrc) => {
        seenAssets.push(rawSrc);
        return `asset://localhost/vault/${rawSrc}`;
      },
    });

    // Code highlighting & escaped fallback
    expect(html).toContain('class="hljs"');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');

    // GFM task checkboxes
    const container = document.createElement('div');
    container.innerHTML = html;
    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      'li input[type="checkbox"]'
    );
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes[0].checked).toBe(false);
    expect(checkboxes[1].checked).toBe(true);
    expect(checkboxes[2].checked).toBe(true);

    // Callouts
    expect(container.querySelector('.beread-callout-note')).not.toBeNull();
    expect(container.querySelector('.beread-callout-warning')).not.toBeNull();

    // Asset resolution (relative only)
    expect(seenAssets).toEqual(['assets/diagram.png']);
    const imgs = container.querySelectorAll('img');
    expect(imgs[0].getAttribute('src')).toBe(
      'asset://localhost/vault/assets/diagram.png'
    );
    expect(imgs[1].getAttribute('src')).toBe('https://example.com/pic.png');

    // Internal .md link vs external link vs fuzzyLink: false
    const links = container.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute('data-beread-md-link')).toBe('./notes/next.md#sec');
    expect(links[0].getAttribute('target')).toBeNull();
    expect(links[1].getAttribute('target')).toBe('_blank');
    expect(links[1].getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain('BeRead.md');
  });
});

describe('HTML block editing edge cases & interaction fixes', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('scopes edit hover outlines strictly under :host([data-editable="true"]) and sets data-editable on shadow host', () => {
    const rawBridgeCss = fs.readFileSync(
      path.resolve(__dirname, '../styles/shadowBridge.css'),
      'utf8'
    );
    expect(SHADOW_EDIT_CSS).toContain(
      ":host([data-editable='true']) [data-beread-text-id]:hover"
    );
    expect(SHADOW_EDIT_CSS).not.toMatch(/^\s*(?::where\()?\[data-beread-text-id\]:hover/m);
    expect(rawBridgeCss).not.toContain('[data-beread-text-id]');

    const slice: HtmlBlockSlice = {
      blockId: 'blk-ro',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength('<div><p>Read only</p></div>'),
      startLine: 1,
      endLine: 1,
      rawHtml: '<div><p>Read only</p></div>',
    };

    const { container, rerender } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'doc.md',
        bridgeCss: shadowBridgeCss,
        editable: false,
        onCommitTextEdit: () => {},
        onAskAiForBlock: () => {},
      })
    );

    const host = container.querySelector('.beread-html-shadow-host');
    expect(host?.getAttribute('data-editable')).toBe('false');

    rerender(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'doc.md',
        bridgeCss: shadowBridgeCss,
        editable: true,
        onCommitTextEdit: () => {},
        onAskAiForBlock: () => {},
      })
    );
    expect(host?.getAttribute('data-editable')).toBe('true');
  });

  it('supports expanded EDITABLE_TAGS and keeps empty td/th cells editable without breaking byte offsets', () => {
    const rawHtml = [
      '<div>',
      '  <pre>line1\nline2</pre>',
      '  <p><mark>hl</mark> <del>old</del> <s>strike</s> <ins>new</ins> <u>under</u> <sub>2</sub> <sup>3</sup> <kbd>⌘K</kbd> <abbr>HTML</abbr> <cite>Book</cite> <q>quote</q> <time>2026</time></p>',
      '  <fieldset><legend>Section</legend></fieldset>',
      '  <address>123 Main St</address>',
      '  <table><tr><th></th><td>   </td><td>existing</td></tr></table>',
      '</div>',
    ].join('\n');

    const slice: HtmlBlockSlice = {
      blockId: 'blk-tags',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 7,
      rawHtml,
    };

    const { bindings } = parseHtmlBlockBindings(slice);
    const byTag = new Map(bindings.map((b) => [b.tagName, b]));

    for (const tag of [
      'pre',
      'mark',
      'del',
      's',
      'ins',
      'u',
      'sub',
      'sup',
      'kbd',
      'abbr',
      'cite',
      'q',
      'time',
      'legend',
      'address',
    ]) {
      const binding = byTag.get(tag);
      expect(binding, `expected binding for <${tag}>`).toBeDefined();
      if (binding) {
        expect(
          sliceUtf8Bytes(rawHtml, binding.fileStartByte, binding.fileEndByte)
        ).toBe(binding.rawText);
      }
    }

    expect(byTag.get('pre')?.isSingleLine).toBe(false);
    expect(byTag.get('address')?.isSingleLine).toBe(false);
    expect(byTag.get('mark')?.isSingleLine).toBe(true);
    expect(byTag.get('kbd')?.isSingleLine).toBe(true);

    const emptyTh = bindings.find((b) => b.tagName === 'th');
    const tdBindings = bindings.filter((b) => b.tagName === 'td');
    expect(emptyTh).toBeDefined();
    expect(tdBindings).toHaveLength(2);
    expect(emptyTh?.fileStartByte).toBe(emptyTh?.fileEndByte);
    expect(emptyTh?.rawText).toBe('');
    expect(tdBindings[0].fileStartByte).toBe(tdBindings[0].fileEndByte);
    expect(tdBindings[1].decodedText).toBe('existing');
    expect(
      sliceUtf8Bytes(rawHtml, tdBindings[1].fileStartByte, tdBindings[1].fileEndByte)
    ).toBe('existing');

    if (emptyTh) {
      const patched = applySurgicalPatchInMemory(rawHtml, {
        filePath: 'table.md',
        startByte: emptyTh.fileStartByte,
        endByte: emptyTh.fileEndByte,
        expectedOldUtf8: '',
        newUtf8: 'Header',
      }).nextSource;
      expect(patched).toContain('<th>Header</th><td>   </td><td>existing</td>');
    }
  });

  it('prevents accidental <details> or <label> toggle when clicking editable text in edit mode, while keeping native clicks outside text working', () => {
    const rawHtml =
      '<div><details><summary>Toggle title</summary><p>Body</p></details><label><input type="checkbox"> Task text</label></div>';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-interact',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 1,
      rawHtml,
    };

    const { container } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'interact.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: () => {},
        onAskAiForBlock: () => {},
      })
    );

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const summary = shadow.querySelector('summary') as HTMLElement;
    const summarySpan = summary.querySelector('[data-beread-text-id]') as HTMLElement;
    const summaryTextClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    summarySpan.dispatchEvent(summaryTextClick);
    expect(summaryTextClick.defaultPrevented).toBe(true);
    expect(summarySpan.getAttribute('contenteditable')).toBe('plaintext-only');

    const summaryArrowClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    summary.dispatchEvent(summaryArrowClick);
    expect(summaryArrowClick.defaultPrevented).toBe(false);

    const label = shadow.querySelector('label') as HTMLLabelElement;
    const labelSpan = label.querySelector('[data-beread-text-id]') as HTMLElement;
    const checkbox = label.querySelector('input[type="checkbox"]') as HTMLInputElement;

    const labelTextClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    labelSpan.dispatchEvent(labelTextClick);
    expect(labelTextClick.defaultPrevented).toBe(true);
    expect(labelSpan.getAttribute('contenteditable')).toBe('plaintext-only');

    const checkboxClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    checkbox.dispatchEvent(checkboxClick);
    expect(checkboxClick.defaultPrevented).toBe(false);
  });

  it('intercepts <a> clicks via onOpenLink in read mode and on Cmd/Ctrl-click in edit mode', () => {
    const rawHtml = '<div><a href="https://beread.dev/docs">Read Docs</a></div>';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-link',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 1,
      rawHtml,
    };

    const opened: string[] = [];
    const { container, rerender } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'links.md',
        bridgeCss: '',
        editable: false,
        onOpenLink: (href) => opened.push(href),
        onCommitTextEdit: () => {},
        onAskAiForBlock: () => {},
      })
    );

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const spanRead = shadow.querySelector('a') as HTMLElement;
    const readClick = new MouseEvent('click', { bubbles: true, cancelable: true });
    spanRead.dispatchEvent(readClick);
    expect(readClick.defaultPrevented).toBe(true);
    expect(opened).toEqual(['https://beread.dev/docs']);

    rerender(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'links.md',
        bridgeCss: '',
        editable: true,
        onOpenLink: (href) => opened.push(href),
        onCommitTextEdit: () => {},
        onAskAiForBlock: () => {},
      })
    );

    const spanEdit = shadow.querySelector('[data-beread-text-id]') as HTMLElement;
    // Plain click in edit mode edits text instead of opening link
    const plainEditClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    spanEdit.dispatchEvent(plainEditClick);
    expect(plainEditClick.defaultPrevented).toBe(true);
    expect(opened).toEqual(['https://beread.dev/docs']);
    expect(spanEdit.getAttribute('contenteditable')).toBe('plaintext-only');

    // Cmd-click in edit mode opens link
    const metaClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    spanEdit.dispatchEvent(metaClick);
    expect(metaClick.defaultPrevented).toBe(true);
    expect(opened).toEqual([
      'https://beread.dev/docs',
      'https://beread.dev/docs',
    ]);

    // Ctrl-click in edit mode also opens link
    const ctrlClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
    });
    spanEdit.dispatchEvent(ctrlClick);
    expect(ctrlClick.defaultPrevented).toBe(true);
    expect(opened).toHaveLength(3);
  });

  it('handles zero-whitespace attributes in toggleCheckboxOpenTag without duplicating checked', () => {
    expect(toggleCheckboxOpenTag("<input type='checkbox'checked>", false)).toBe(
      "<input type='checkbox'>"
    );
    expect(toggleCheckboxOpenTag("<input type='checkbox'checked>", true)).toBe(
      "<input type='checkbox'checked>"
    );
    expect(
      toggleCheckboxOpenTag('<input type="checkbox"checked="checked"disabled>', false)
    ).toBe('<input type="checkbox"disabled>');
    expect(
      toggleCheckboxOpenTag('<input type="checkbox"checked/>', false)
    ).toBe('<input type="checkbox"/>');
  });

  it('rolls back checkbox state and bindings when onCommitTextEdit rejects', async () => {
    const rawHtml =
      '<div><label><input type="checkbox"> Item A</label></div>';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-cb-fail',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 1,
      rawHtml,
    };

    let shouldFail = true;
    const committed: SurgicalPatchRequest[] = [];
    const { container } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'cb.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: (patch) => {
          if (shouldFail) {
            return Promise.reject(new Error('disk write failed'));
          }
          committed.push(patch);
          return Promise.resolve();
        },
        onAskAiForBlock: () => {},
      })
    );

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const input = shadow.querySelector(
      'input[data-beread-checkbox-id]'
    ) as HTMLInputElement;
    expect(input.checked).toBe(false);

    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(input.checked).toBe(false);

    // Subsequent valid toggle should still have original unshifted byte offsets
    shouldFail = false;
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();

    expect(committed).toHaveLength(1);
    const updated = applySurgicalPatchInMemory(rawHtml, committed[0]).nextSource;
    expect(updated).toBe(
      '<div><label><input type="checkbox" checked> Item A</label></div>'
    );
  });

  it('preserves CRLF line endings when editing multi-line HTML text nodes', () => {
    expect(normalizeLineEndingsForHtmlText('a\nb\nc', true)).toBe('a\r\nb\r\nc');
    expect(normalizeLineEndingsForHtmlText('a\nb', false)).toBe('a\nb');

    const rawHtml = '<div>\r\n  <p>line1\r\nline2</p>\r\n</div>';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-crlf',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 4,
      rawHtml,
    };

    const patches: SurgicalPatchRequest[] = [];
    const { container } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'crlf.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: (patch) => {
          patches.push(patch);
        },
        onAskAiForBlock: () => {},
      })
    );

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const span = shadow.querySelector('[data-beread-text-id]') as HTMLElement;
    span.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    span.textContent = 'line1\nline2-updated\nline3';
    span.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));

    expect(patches).toHaveLength(1);
    expect(patches[0].newUtf8).toBe('line1\r\nline2-updated\r\nline3');
    const updated = applySurgicalPatchInMemory(rawHtml, patches[0]).nextSource;
    expect(updated).toBe(
      '<div>\r\n  <p>line1\r\nline2-updated\r\nline3</p>\r\n</div>'
    );
  });

  it('places caret using shadowRoot.caretPositionFromPoint and falls back to range client-rect hit testing', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const span = document.createElement('span');
    span.textContent = 'abcd';
    shadow.appendChild(span);
    const textNode = span.firstChild as Text;

    const selection = window.getSelection();
    expect(selection).toBeTruthy();
    if (!selection) return;
    const addRangeSpy = vi.spyOn(selection, 'addRange');

    // 1. Prefer shadowRoot.caretPositionFromPoint when available
    (
      shadow as ShadowRoot & {
        caretPositionFromPoint?: (
          x: number,
          y: number
        ) => { offsetNode: Node; offset: number } | null;
      }
    ).caretPositionFromPoint = () => ({ offsetNode: textNode, offset: 2 });

    placeCaretAtPoint(shadow, span, 20, 10);
    expect(addRangeSpy).toHaveBeenCalledTimes(1);
    const range1 = addRangeSpy.mock.calls[0][0];
    expect(range1.startContainer).toBe(textNode);
    expect(range1.startOffset).toBe(2);

    // 2. Fallback to range client-rect hit testing when caretPositionFromPoint is unavailable
    addRangeSpy.mockClear();
    delete (
      shadow as ShadowRoot & {
        caretPositionFromPoint?: unknown;
      }
    ).caretPositionFromPoint;

    const origRangeGetRect = (
      Range.prototype as Range & { getBoundingClientRect?: () => DOMRect }
    ).getBoundingClientRect;
    (
      Range.prototype as Range & { getBoundingClientRect?: () => DOMRect }
    ).getBoundingClientRect = function (this: Range) {
      const idx = this.startOffset;
      const left = idx * 10;
      return {
        x: left,
        y: 0,
        left,
        top: 0,
        right: left + 10,
        bottom: 20,
        width: 10,
        height: 20,
        toJSON: () => ({}),
      } as DOMRect;
    };

    try {
      // Click at x=28 (right half of char index 2 -> offset 3)
      placeCaretAtPoint(shadow, span, 28, 10);
      expect(addRangeSpy).toHaveBeenCalledTimes(1);
      const range2 = addRangeSpy.mock.calls[0][0];
      expect(range2.startContainer).toBe(textNode);
      expect(range2.startOffset).toBe(3);
    } finally {
      if (origRangeGetRect) {
        Range.prototype.getBoundingClientRect = origRangeGetRect;
      } else {
        delete (
          Range.prototype as unknown as { getBoundingClientRect?: () => DOMRect }
        ).getBoundingClientRect;
      }
    }

    host.remove();
  });

  it('detector preserves trailing content and adjacent blocks on closing-tag lines and handles non-void <div/> and unquoted trailing-slash attrs', () => {
    // 1. Trailing text after closing tag
    const docTrailing = '<div>a</div> trailing\nnext line';
    const segTrailing = segmentMarkdownDocument(docTrailing);
    expect(segTrailing).toHaveLength(2);
    expect(segTrailing[0].kind).toBe('html');
    if (segTrailing[0].kind === 'html') {
      expect(segTrailing[0].slice.rawHtml).toBe('<div>a</div>');
    }
    expect(segTrailing[1].kind).toBe('markdown');
    if (segTrailing[1].kind === 'markdown') {
      expect(segTrailing[1].content).toBe('trailing\nnext line');
    }

    // 2. Adjacent HTML blocks on the same line
    const docAdjacent = '<div>a</div><div>b</div>';
    const segAdjacent = segmentMarkdownDocument(docAdjacent);
    expect(segAdjacent).toHaveLength(2);
    expect(segAdjacent[0].kind).toBe('html');
    expect(segAdjacent[1].kind).toBe('html');
    if (segAdjacent[0].kind === 'html' && segAdjacent[1].kind === 'html') {
      expect(segAdjacent[0].slice.rawHtml).toBe('<div>a</div>');
      expect(segAdjacent[1].slice.rawHtml).toBe('<div>b</div>');
      expect(
        sliceUtf8Bytes(
          docAdjacent,
          segAdjacent[1].slice.fileStartByte,
          segAdjacent[1].slice.fileEndByte
        )
      ).toBe('<div>b</div>');
    }

    // 3. Non-void <div/> must not be misclassified as self-closing
    const docNonVoidClosed = '<div/>hello</div>';
    const segNonVoidClosed = segmentMarkdownDocument(docNonVoidClosed);
    expect(segNonVoidClosed).toHaveLength(1);
    expect(segNonVoidClosed[0].kind).toBe('html');
    if (segNonVoidClosed[0].kind === 'html') {
      expect(segNonVoidClosed[0].slice.rawHtml).toBe('<div/>hello</div>');
    }

    // Unclosed <div/> stays in the surrounding markdown segment
    for (const docUnclosed of [
      '<div/>\nplain markdown',
      '<div/>\nstill html\n\nplain markdown',
    ]) {
      const segUnclosed = segmentMarkdownDocument(docUnclosed);
      expect(segUnclosed).toHaveLength(1);
      expect(segUnclosed[0].kind).toBe('markdown');
      if (segUnclosed[0].kind === 'markdown') {
        expect(segUnclosed[0].content).toBe(docUnclosed);
      }
    }

    // 4. Unquoted attribute ending in '/' must not be misclassified as self-closing
    const docUnquotedSlash = '<div><a href=https://a.com/>link</a></div>';
    const segUnquotedSlash = segmentMarkdownDocument(docUnquotedSlash);
    expect(segUnquotedSlash).toHaveLength(1);
    expect(segUnquotedSlash[0].kind).toBe('html');
    if (segUnquotedSlash[0].kind === 'html') {
      expect(segUnquotedSlash[0].slice.rawHtml).toBe(docUnquotedSlash);
    }
  });

  it('relies on CSS :hover for toolbar visibility without toggling is-visible on pointer hover, while keeping is-visible when raw HTML editor is open', () => {
    const rawHtml = '<div class="card"><p>Hover check</p></div>';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-hover-css',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 1,
      rawHtml,
    };

    const { container } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'hover.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: () => {},
        onAskAiForBlock: () => {},
      })
    );

    const blockEl = container.querySelector('.beread-html-block') as HTMLElement;
    const toolbarEl = container.querySelector('.beread-html-toolbar') as HTMLElement;
    expect(blockEl).not.toBeNull();
    expect(toolbarEl).not.toBeNull();
    expect(toolbarEl.classList.contains('is-visible')).toBe(false);

    // Mouse enter/leave should not mutate React state or add is-visible
    fireEvent.mouseEnter(blockEl);
    fireEvent.mouseOver(blockEl);
    expect(toolbarEl.classList.contains('is-visible')).toBe(false);
    fireEvent.mouseLeave(blockEl);
    expect(toolbarEl.classList.contains('is-visible')).toBe(false);

    // Opening the raw HTML editor still forces is-visible on the toolbar
    const editBtn = Array.from(
      toolbarEl.querySelectorAll<HTMLButtonElement>('button')
    ).find((btn) => btn.textContent?.includes('编辑 HTML'));
    expect(editBtn).toBeDefined();
    fireEvent.click(editBtn!);
    expect(toolbarEl.classList.contains('is-visible')).toBe(true);
  });

  it('preserves span B draft, focus, and edit state when span A commit refreshes annotatedHtml', () => {
    const rawHtml = '<div><p>Alpha</p><p>Beta</p></div>';
    const sliceA: HtmlBlockSlice = {
      blockId: 'blk-switch',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 1,
      rawHtml,
    };

    const patches: SurgicalPatchRequest[] = [];
    const { container, rerender } = render(
      React.createElement(HtmlBlockElement, {
        slice: sliceA,
        filePath: 'switch.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: (patch) => {
          patches.push(patch);
        },
        onAskAiForBlock: () => {},
      })
    );

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const spans = Array.from(
      shadow.querySelectorAll<HTMLElement>('[data-beread-text-id]')
    );
    expect(spans).toHaveLength(2);
    const spanA = spans[0];
    const spanB = spans[1];
    const spanBId = spanB.dataset.bereadTextId!;

    // Edit span A
    spanA.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    spanA.textContent = 'AlphaUpdated';

    // Switch directly to span B (commits span A and activates span B)
    spanB.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(patches).toHaveLength(1);
    expect(spanB.getAttribute('contenteditable')).toBe('plaintext-only');

    // Type into span B before span A's persisted rawHtml updates props
    spanB.textContent = 'BetaDraft';

    const updatedRawHtml = applySurgicalPatchInMemory(rawHtml, patches[0]).nextSource;
    expect(updatedRawHtml).toBe('<div><p>AlphaUpdated</p><p>Beta</p></div>');

    rerender(
      React.createElement(HtmlBlockElement, {
        slice: {
          ...sliceA,
          rawHtml: updatedRawHtml,
          fileEndByte: utf8ByteLength(updatedRawHtml),
        },
        filePath: 'switch.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: (patch) => {
          patches.push(patch);
        },
        onAskAiForBlock: () => {},
      })
    );

    const nextSpanB = shadow.querySelector(
      `[data-beread-text-id="${spanBId}"]`
    ) as HTMLElement | null;
    expect(nextSpanB).not.toBeNull();
    expect(nextSpanB?.getAttribute('contenteditable')).toBe('plaintext-only');
    expect(nextSpanB?.textContent).toBe('BetaDraft');
  });

  it('keeps raw HTML editor open when save returns false or rejects, and flushes active span on editable -> false', async () => {
    const rawHtml = '<div><p>Initial</p></div>';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-raw-flush',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 1,
      rawHtml,
    };

    const patches: SurgicalPatchRequest[] = [];
    let shouldFail = true;
    const { container, rerender } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'raw.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: (patch) => {
          if (shouldFail) {
            return Promise.reject(new Error('save failed'));
          }
          patches.push(patch);
          return Promise.resolve();
        },
        onAskAiForBlock: () => {},
      })
    );

    // Open raw editor and fail save -> raw editor stays open with draft preserved
    const editBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('编辑 HTML')
    );
    fireEvent.click(editBtn!);
    const textarea = container.querySelector(
      '.beread-html-raw-textarea'
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: '<div><p>Draft Raw</p></div>' },
    });
    const saveBtn = container.querySelector(
      '.beread-html-raw-btn.is-save'
    ) as HTMLButtonElement;
    fireEvent.click(saveBtn);
    await Promise.resolve();
    await Promise.resolve();

    expect(container.querySelector('.beread-html-raw-editor')).not.toBeNull();
    expect(
      (container.querySelector('.beread-html-raw-textarea') as HTMLTextAreaElement)
        .value
    ).toBe('<div><p>Draft Raw</p></div>');

    // Close raw editor, edit span inline, then flip editable -> false -> flushes active span
    fireEvent.click(
      container.querySelector('.beread-html-raw-btn.is-cancel') as HTMLButtonElement
    );
    shouldFail = false;

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot!;
    const span = shadow.querySelector('[data-beread-text-id]') as HTMLElement;
    span.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    span.textContent = 'FlushedOnReadMode';

    rerender(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'raw.md',
        bridgeCss: '',
        editable: false,
        onCommitTextEdit: (patch) => {
          patches.push(patch);
          return Promise.resolve();
        },
        onAskAiForBlock: () => {},
      })
    );

    expect(patches).toHaveLength(1);
    expect(patches[0].newUtf8).toBe('FlushedOnReadMode');
  });

  it('detector merges <style> with all contiguous HTML block siblings, treats textarea/title as raw-text, and astParser allows / vault-root asset URLs', () => {
    const multiSiblingDoc = [
      '<style>.card { color: red; }</style>',
      '<div class="card">One</div>',
      '<section class="card">Two</section>',
      '',
      'Regular markdown paragraph',
    ].join('\n');

    const segs = segmentMarkdownDocument(multiSiblingDoc);
    expect(segs).toHaveLength(2);
    expect(segs[0].kind).toBe('html');
    if (segs[0].kind === 'html') {
      expect(segs[0].slice.rawHtml).toContain('<div class="card">One</div>');
      expect(segs[0].slice.rawHtml).toContain('<section class="card">Two</section>');
    }
    expect(segs[1].kind).toBe('markdown');

    const rawTextDoc =
      '<div><textarea><span>not a real tag</textarea><title><div>raw title</title></div>';
    const rawSegs = segmentMarkdownDocument(rawTextDoc);
    expect(rawSegs).toHaveLength(1);
    expect(rawSegs[0].kind).toBe('html');
    if (rawSegs[0].kind === 'html') {
      expect(rawSegs[0].slice.rawHtml).toBe(rawTextDoc);
    }

    const rootImgHtml =
      '<div><img src="/assets/logo.png"><img src="//cdn.example.com/x.png"></div>';
    const parsed = parseHtmlBlockBindings(
      {
        blockId: 'blk-root-img',
        fileStartByte: 0,
        fileEndByte: utf8ByteLength(rootImgHtml),
        startLine: 1,
        endLine: 1,
        rawHtml: rootImgHtml,
      },
      {
        resolveAssetUrl: (src) => `asset://vault${src}`,
      }
    );
    expect(parsed.annotatedHtml).toContain('src="asset://vault/assets/logo.png"');
    expect(parsed.annotatedHtml).toContain('src="//cdn.example.com/x.png"');
  });

  it('uses visual line rects for ArrowUp/ArrowDown exit in soft-wrapped spans and prevents default on post-IME Enter', () => {
    const rawHtml =
      '<div><p>Soft wrapped first line middle line bottom line</p></div>';
    const slice: HtmlBlockSlice = {
      blockId: 'blk-visual-nav',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 1,
      rawHtml,
    };

    const exits: string[] = [];
    const { container } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'visual.md',
        bridgeCss: '',
        editable: true,
        onCommitTextEdit: () => {},
        onAskAiForBlock: () => {},
        onExitBlock: (dir) => exits.push(dir),
      })
    );

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const span = shadow.querySelector('[data-beread-text-id]') as HTMLElement;
    span.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

    // Post-compositionend Enter within 100ms prevents default newline insertion
    span.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    span.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    const imeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    span.dispatchEvent(imeEnter);
    expect(imeEnter.defaultPrevented).toBe(true);
    expect(exits).toHaveLength(0);

    // Mock 3 soft-wrapped visual lines (y: 100..120, 120..140, 140..160) with WebKit getComposedRanges inside ShadowRoot
    const textNode = span.firstChild as Text;
    const sel = window.getSelection()!;
    const origGetComposedRanges = sel.getComposedRanges;
    const caretRange = document.createRange();
    caretRange.setStart(textNode, 18);
    caretRange.collapse(true);
    sel.getComposedRanges = () => [
      {
        startContainer: caretRange.startContainer,
        startOffset: caretRange.startOffset,
        endContainer: caretRange.endContainer,
        endOffset: caretRange.endOffset,
        collapsed: caretRange.collapsed,
      } as StaticRange,
    ];

    const mkRect = (top: number, bottom: number): DOMRect =>
      ({
        x: 0,
        y: top,
        top,
        bottom,
        left: 0,
        right: 200,
        width: 200,
        height: bottom - top,
        toJSON: () => ({}),
      }) as DOMRect;

    let currentCaretLine: 'first' | 'middle' | 'last' = 'middle';
    const origGetClientRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function (this: Range) {
      if (!this.collapsed && this.startContainer === span) {
        const list = [mkRect(100, 120), mkRect(120, 140), mkRect(140, 160)];
        return Object.assign(list, {
          item: (i: number) => list[i] ?? null,
        }) as unknown as DOMRectList;
      }
      const rect =
        currentCaretLine === 'first'
          ? mkRect(100, 120)
          : currentCaretLine === 'middle'
            ? mkRect(120, 140)
            : mkRect(140, 160);
      const list = [rect];
      return Object.assign(list, {
        item: (i: number) => list[i] ?? null,
      }) as unknown as DOMRectList;
    };

    try {
      // Middle visual line: neither ArrowUp nor ArrowDown exits the block
      span.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
      );
      span.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      );
      expect(exits).toEqual([]);

      // First visual line: ArrowUp exits 'before', ArrowDown stays inside
      currentCaretLine = 'first';
      span.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      );
      expect(exits).toEqual([]);
      span.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
      );
      expect(exits).toEqual(['before']);

      // Re-focus and test last visual line: ArrowDown exits 'after'
      span.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      currentCaretLine = 'last';
      span.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      );
      expect(exits).toEqual(['before', 'after']);
    } finally {
      Range.prototype.getClientRects = origGetClientRects;
      sel.getComposedRanges = origGetComposedRanges;
    }
  });

  it('upgrades small circular dashed timeline markers to idempotent 5-dash SVG rings while keeping large/non-circular boxes untouched and surgical text edits byte-preserving', () => {
    const rawHtml = [
      '<div class="timeline" style="position:relative; padding-left:16px; border-left:1px solid var(--background-modifier-border, #e0e0e0);">',
      '  <span class="tl-start" style="position:absolute; left:-4.5px; top:0; width:8px; height:8px; border-radius:50%; border:1.5px dashed #8e8e8e; background:var(--background-primary,#fff);"></span>',
      '  <p class="tl-label">Milestone Alpha</p>',
      '  <span class="tl-end" style="width:8px; height:8px; border-radius:50%; border:1.5px dashed var(--text-muted, #8e8e8e); background:var(--background-primary,#fff);"></span>',
      '  <div class="large-circle" style="width:48px; height:48px; border-radius:50%; border:1.5px dashed #8e8e8e;"></div>',
      '  <div class="dashed-square" style="width:8px; height:8px; border-radius:2px; border:1.5px dashed #8e8e8e;"></div>',
      '  <div class="dashed-rect" style="width:60px; height:16px; border-radius:999px; border:1.5px dashed #8e8e8e;"></div>',
      '</div>',
    ].join('\n');

    const slice: HtmlBlockSlice = {
      blockId: 'blk-dashed-rings',
      fileStartByte: 0,
      fileEndByte: utf8ByteLength(rawHtml),
      startLine: 1,
      endLine: 8,
      rawHtml,
    };

    const patches: SurgicalPatchRequest[] = [];
    const { container } = render(
      React.createElement(HtmlBlockElement, {
        slice,
        filePath: 'timeline.md',
        bridgeCss: shadowBridgeCss,
        editable: true,
        onCommitTextEdit: (patch) => {
          patches.push(patch);
        },
        onAskAiForBlock: () => {},
      })
    );

    const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
    expect(shadow).toBeTruthy();
    if (!shadow) return;

    const rootEl = shadow.querySelector('.beread-html-root') as HTMLElement | null;
    expect(rootEl).not.toBeNull();
    if (!rootEl) return;

    const startMarker = shadow.querySelector('.tl-start') as HTMLElement | null;
    const endMarker = shadow.querySelector('.tl-end') as HTMLElement | null;
    expect(startMarker).not.toBeNull();
    expect(endMarker).not.toBeNull();
    if (!startMarker || !endMarker) return;

    // 8px border-box circle with 1.5px dashed border -> 5 uniform dashes
    expect(startMarker.dataset.bereadDashedRing).toBe('1');
    expect(startMarker.style.borderColor).toBe('transparent');
    expect(startMarker.style.position).toBe('absolute');

    const startSvgs = startMarker.querySelectorAll('[data-beread-dashed-ring-svg="1"]');
    expect(startSvgs).toHaveLength(1);
    const startSvg = startSvgs[0];
    expect(startSvg.getAttribute('aria-hidden')).toBe('true');
    expect(startSvg.getAttribute('viewBox')).toBe('0 0 8 8');
    expect(startSvg.hasAttribute('data-beread-node-id')).toBe(false);
    expect(startSvg.hasAttribute('data-beread-text-id')).toBe(false);

    const startCircle = startSvg.querySelector('circle');
    expect(startCircle).not.toBeNull();
    expect(startCircle?.getAttribute('cx')).toBe('4');
    expect(startCircle?.getAttribute('cy')).toBe('4');
    expect(startCircle?.getAttribute('r')).toBe('3.25');
    expect(startCircle?.getAttribute('fill')).toBe('none');
    expect(startCircle?.getAttribute('stroke')).toBe('#8e8e8e');
    expect(startCircle?.getAttribute('stroke-width')).toBe('1.5');
    const dashArray = startCircle?.getAttribute('stroke-dasharray') ?? '';
    expect(dashArray).toBe('2.042 2.042');
    const segLen = parseFloat(dashArray.split(' ')[0]);
    const circumference = Math.PI * (8 - 1.5);
    expect(Math.round(circumference / (2 * segLen))).toBe(5);

    // Static-positioned marker gets position:relative and preserves var(...) border color
    expect(endMarker.dataset.bereadDashedRing).toBe('1');
    expect(endMarker.style.position).toBe('relative');
    expect(endMarker.style.borderColor).toBe('transparent');
    const endCircle = endMarker.querySelector('[data-beread-dashed-ring-svg="1"] circle');
    expect(endCircle?.getAttribute('stroke')).toBe('var(--text-muted, #8e8e8e)');

    // Idempotency: running upgrade again does not duplicate SVGs or overwrite stroke
    upgradeSmallCircularDashedBorders(rootEl);
    expect(startMarker.querySelectorAll('[data-beread-dashed-ring-svg="1"]')).toHaveLength(1);
    expect(endMarker.querySelectorAll('[data-beread-dashed-ring-svg="1"]')).toHaveLength(1);
    expect(
      startMarker.querySelector('[data-beread-dashed-ring-svg="1"] circle')?.getAttribute('stroke')
    ).toBe('#8e8e8e');

    // Large circular dashed box and non-circular dashed borders remain untouched
    for (const selector of ['.large-circle', '.dashed-square', '.dashed-rect']) {
      const el = shadow.querySelector(selector) as HTMLElement | null;
      expect(el, `expected ${selector}`).not.toBeNull();
      expect(el?.dataset.bereadDashedRing).toBeUndefined();
      expect(el?.querySelector('[data-beread-dashed-ring-svg="1"]')).toBeNull();
      expect(el?.style.borderColor).not.toBe('transparent');
    }

    // Raw HTML and surgical text patching remain byte-preserving
    expect(slice.rawHtml).toBe(rawHtml);
    const labelSpan = shadow.querySelector('.tl-label [data-beread-text-id]') as HTMLElement | null;
    expect(labelSpan).not.toBeNull();
    if (!labelSpan) return;

    labelSpan.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    labelSpan.textContent = 'Milestone Beta';
    labelSpan.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));

    expect(patches).toHaveLength(1);
    const patched = applySurgicalPatchInMemory(rawHtml, patches[0]).nextSource;
    expect(patched).toBe(rawHtml.replace('Milestone Alpha', 'Milestone Beta'));
  });

  it('defines Obsidian CSS variable bridge including --background-primary for both light and dark modes in Shadow DOM and syncs host color mode', async () => {
    const prevColorMode = document.documentElement.getAttribute('data-color-mode');
    document.documentElement.setAttribute('data-color-mode', 'light');

    try {
      const rawHtml =
        '<div style="background:var(--background-primary, #fff); color:var(--text-normal);">Themed block</div>';
      const slice: HtmlBlockSlice = {
        blockId: 'blk-obsidian-vars',
        fileStartByte: 0,
        fileEndByte: utf8ByteLength(rawHtml),
        startLine: 1,
        endLine: 1,
        rawHtml,
      };

      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice,
          filePath: 'themed.md',
          bridgeCss: shadowBridgeCss,
          editable: false,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const host = container.querySelector('.beread-html-shadow-host') as HTMLElement | null;
      const shadow = host?.shadowRoot;
      expect(host).not.toBeNull();
      expect(shadow).toBeTruthy();
      if (!host || !shadow) return;

      // Read injected Shadow DOM CSS from <style> fallback or adoptedStyleSheets
      const styleEl = shadow.querySelector('style[data-beread-host-tokens]');
      const injectedCss =
        styleEl?.textContent ??
        Array.from(shadow.adoptedStyleSheets ?? [])
          .map((sheet) =>
            Array.from(sheet.cssRules)
              .map((rule) => rule.cssText)
              .join('\n')
          )
          .join('\n');

      for (const cssSource of [SHADOW_OBSIDIAN_BRIDGE_CSS, injectedCss]) {
        expect(cssSource).toContain('--background-primary: var(--beread-bg-card, transparent)');
        expect(cssSource).toContain('--background-secondary:');
        expect(cssSource).toContain('--background-modifier-border:');
        expect(cssSource).toContain('--text-normal:');
        expect(cssSource).toContain('--text-muted:');
        expect(cssSource).toContain('--text-faint:');
        expect(cssSource).toContain('--text-accent:');
        expect(cssSource).toContain('--interactive-accent:');
        expect(cssSource).toContain('--font-monospace:');
        expect(cssSource).toMatch(/:host\(\[data-color-mode=['"]dark['"]\]\)/);
        expect(cssSource).toContain('--background-secondary: var(--beread-bg-elevated, #27292e)');
      }

      // Host tracks document.documentElement data-color-mode dynamically
      expect(host.getAttribute('data-color-mode')).toBe('light');
      document.documentElement.setAttribute('data-color-mode', 'dark');
      await Promise.resolve();
      expect(host.getAttribute('data-color-mode')).toBe('dark');
      document.documentElement.setAttribute('data-color-mode', 'light');
      await Promise.resolve();
      expect(host.getAttribute('data-color-mode')).toBe('light');
    } finally {
      if (prevColorMode === null) {
        document.documentElement.removeAttribute('data-color-mode');
      } else {
        document.documentElement.setAttribute('data-color-mode', prevColorMode);
      }
    }
  });
});

describe('HTML block sanitizer hardening and CSS filtering', () => {
  const makeSlice = (rawHtml: string): HtmlBlockSlice => ({
    blockId: 'blk-sec',
    fileStartByte: 0,
    fileEndByte: utf8ByteLength(rawHtml),
    startLine: 1,
    endLine: rawHtml.split('\n').length,
    rawHtml,
  });

  it('keeps form controls for mockups but strips every submission path', () => {
    const rawHtml = [
      '<div>',
      '  <form action="https://evil.test/steal" method="post">',
      '    <input type="text" name="user" value="alice">',
      '    <input type="password" name="pw">',
      '    <input type="hidden" name="csrf" value="1">',
      '    <input type="submit" value="Go">',
      '    <input type="radio" name="r">',
      '    <input name="bare">',
      '    <select name="s"><option value="1">Opt</option></select>',
      '    <textarea name="t">secret</textarea>',
      '    <button>Default Submit</button>',
      '    <button type="submit">Explicit Submit</button>',
      '    <button type="reset">Reset</button>',
      '    <button type="button" formaction="https://evil.test">Hijack</button>',
      '    <button type="button">Safe Action</button>',
      '    <label><input type="checkbox" checked> Keep Task</label>',
      '  </form>',
      '</div>',
    ].join('\n');

    const { annotatedHtml } = parseHtmlBlockBindings(makeSlice(rawHtml));
    const host = document.createElement('div');
    host.innerHTML = annotatedHtml;

    expect(host.querySelector('form')).not.toBeNull();
    expect(annotatedHtml).not.toContain('evil.test');
    expect(annotatedHtml).not.toContain('action=');
    expect(annotatedHtml).not.toContain('formaction');
    expect(host.querySelectorAll('button')).toHaveLength(5);
    expect(host.querySelectorAll('input')).toHaveLength(7);
    expect(host.querySelector('select option')).not.toBeNull();
    expect(host.querySelector('textarea')?.textContent).toBe('secret');
    expect(host.querySelector('input[type="checkbox"]')?.hasAttribute('checked')).toBe(true);
  });

  it('drops every SVG <use> so sprites cannot pull external references', () => {
    const rawHtml = [
      '<svg viewBox="0 0 24 24">',
      '  <defs><circle id="dot" cx="4" cy="4" r="2"/></defs>',
      '  <use id="u-ok-1" href="#dot"/>',
      '  <use id="u-ok-2" xlink:href="#dot"/>',
      '  <use id="u-ext-1" href="https://evil.test/sprite.svg#dot"/>',
      '  <use id="u-ext-2" xlink:href="https://evil.test/sprite.svg#dot"/>',
      '  <use id="u-rel" href="sprite.svg#dot"/>',
      '  <use id="u-data" href="data:image/svg+xml;base64,PHN2Zz4=#dot"/>',
      '  <use id="u-empty-hash" href="#"/>',
      '  <use id="u-no-href"/>',
      '  <use id="u-mixed" href="#dot" xlink:href="https://evil.test/x.svg#dot"/>',
      '</svg>',
    ].join('\n');

    const { annotatedHtml } = parseHtmlBlockBindings(makeSlice(rawHtml));
    const host = document.createElement('div');
    host.innerHTML = annotatedHtml;

    const uses = Array.from(host.querySelectorAll('use'));
    const keptIds = uses.map((u) => u.getAttribute('id'));
    expect(keptIds).toEqual([]);
  });

  it('drops tauri:, asset:, ipc:, javascript:, vbscript:, file: URLs and keeps http(s), mailto, relative, #fragment, and raster data: images only', () => {
    const pngData = 'data:image/png;base64,iVBORw0KGgo=';
    const rawHtml = [
      '<div>',
      '  <a id="a-tauri" href="tauri://localhost/index.html">tauri</a>',
      '  <a id="a-asset" href="asset://localhost/etc/passwd">asset</a>',
      '  <a id="a-ipc" href="ipc://localhost/cmd">ipc</a>',
      '  <a id="a-js" href="  JaVaScRiPt:alert(1)">js</a>',
      '  <a id="a-vbs" href="vbscript:msgbox(1)">vbs</a>',
      '  <a id="a-file" href="file:///etc/passwd">file</a>',
      '  <a id="a-data-html" href="data:text/html,<script>alert(1)</script>">data-html</a>',
      `  <a id="a-data-png" href="${pngData}">data-png-link</a>`,
      '  <img id="img-asset-raw" src="asset://localhost/etc/passwd">',
      '  <img id="img-tauri-raw" src="tauri://localhost/pic.png">',
      '  <img id="img-file-raw" src="file:///etc/passwd">',
      '  <img id="img-svg-data" src="data:image/svg+xml;base64,PHN2Zz4=">',
      '  <img id="img-bad-srcset" srcset="https://ok.test/a.png 1x, file:///etc/passwd 2x">',
      '  <a id="a-https" href="https://beread.dev">https</a>',
      '  <a id="a-http" href="http://example.com">http</a>',
      '  <a id="a-mailto" href="mailto:team@beread.dev">mail</a>',
      '  <a id="a-rel" href="./docs/guide.md#intro">rel</a>',
      '  <a id="a-frag" href="#section-2">frag</a>',
      `  <img id="img-data-png" src="${pngData}">`,
      '  <img id="img-rel" src="assets/local.png">',
      `  <img id="img-ok-srcset" srcset="${pngData} 1x, https://ok.test/b.png 2x">`,
      '</div>',
    ].join('\n');

    const { annotatedHtml } = parseHtmlBlockBindings(makeSlice(rawHtml), {
      resolveAssetUrl: (rawSrc) => `asset://localhost/vault/${rawSrc}`,
    });
    const host = document.createElement('div');
    host.innerHTML = annotatedHtml;

    for (const id of [
      'a-tauri',
      'a-asset',
      'a-ipc',
      'a-js',
      'a-vbs',
      'a-file',
      'a-data-html',
      'a-data-png',
    ]) {
      expect(host.querySelector(`#${id}`)?.getAttribute('href')).toBeNull();
    }
    // SVG in an image context is static (no scripts, no fetches), so it stays.
    expect(host.querySelector('#img-svg-data')?.getAttribute('src')).toBe(
      'data:image/svg+xml;base64,PHN2Zz4='
    );
    for (const id of ['img-asset-raw', 'img-tauri-raw', 'img-file-raw']) {
      expect(host.querySelector(`#${id}`)?.getAttribute('src')).toBeNull();
    }
    expect(host.querySelector('#img-bad-srcset')?.getAttribute('srcset')).toBeNull();

    expect(host.querySelector('#a-https')?.getAttribute('href')).toBe('https://beread.dev');
    expect(host.querySelector('#a-http')?.getAttribute('href')).toBe('http://example.com');
    expect(host.querySelector('#a-mailto')?.getAttribute('href')).toBe('mailto:team@beread.dev');
    expect(host.querySelector('#a-rel')?.getAttribute('href')).toBe('./docs/guide.md#intro');
    expect(host.querySelector('#a-frag')?.getAttribute('href')).toBe('#section-2');
    expect(host.querySelector('#img-data-png')?.getAttribute('src')).toBe(pngData);
    expect(host.querySelector('#img-rel')?.getAttribute('src')).toBe(
      'asset://localhost/vault/assets/local.png'
    );
    expect(host.querySelector('#img-ok-srcset')?.getAttribute('srcset')).toBeNull();

    // Hostile resolveAssetUrl output is also blocked
    const unsafeResolved = parseHtmlBlockBindings(
      makeSlice('<div><img id="x" src="assets/a.png"></div>'),
      { resolveAssetUrl: () => 'javascript:alert(1)' }
    );
    expect(unsafeResolved.annotatedHtml).not.toContain('javascript:');
  });

  it('strips @import from <style> and style attributes while preserving image url() consistent with markdown image policy', () => {
    const pngData = 'data:image/png;base64,iVBORw0KGgo=';
    const rawHtml = [
      '<style>',
      '  @import url("https://evil.test/a.css");',
      '  @IMPORT "https://evil.test/b.css" screen;',
      '  @/*comment*/import url(https://evil.test/c.css);',
      '  @\\69 mport "https://evil.test/d.css";',
      '  @im@import "https://evil.test/e.css";port "https://evil.test/f.css";',
      '  .ok { color: red; background: url(https://cdn.example.com/bg.png); }',
      `  .png { background-image: url("${pngData}"); }`,
      '  .rel { background-image: url("assets/tile.png"); }',
      '  .svg-ref { clip-path: url(#clip-1); }',
      '  .bad1 { background: url(javascript:alert(1)); }',
      '  .bad2 { background: url(file:///etc/passwd); }',
      '  .bad3 { background: url(tauri://localhost/x.png); }',
      '  .bad4 { background: url(asset://localhost/x.png); }',
      '  .bad5 { background: url(ipc://localhost/x); }',
      '  .icon { background: url("data:image/svg+xml;base64,PHN2Zz4="); }',
      '  .bad7 { background: u\\72 l(f\\69 le:///etc/hosts); }',
      '</style>',
      `<div id="s1" style="@import url(https://evil.test/inline.css); color: green; background: url(${pngData});">Hi</div>`,
      '<div id="s2" style="background: url(file:///etc/passwd); color: blue;">Bye</div>',
    ].join('\n');

    const { annotatedHtml } = parseHtmlBlockBindings(makeSlice(rawHtml));
    const host = document.createElement('div');
    host.innerHTML = annotatedHtml;

    const styleText = host.querySelector('style')?.textContent ?? '';
    expect(styleText.toLowerCase()).not.toContain('@import');
    expect(styleText).not.toContain('evil.test');
    expect(styleText).not.toContain('javascript:');
    expect(styleText).not.toContain('file:');
    expect(styleText).not.toContain('tauri:');
    expect(styleText).not.toContain('asset:');
    expect(styleText).not.toContain('ipc:');
    // Static SVG images are safe in CSS too, so inline icons keep rendering.
    expect(styleText).toContain('url("data:image/svg+xml;base64,PHN2Zz4=")');
    expect(styleText).not.toContain('/etc/hosts');

    expect(styleText).toContain('url(https://cdn.example.com/bg.png)');
    expect(styleText).toContain(`url("${pngData}")`);
    expect(styleText).toContain('url("assets/tile.png")');
    expect(styleText).toContain('url(#clip-1)');

    const s1Style = host.querySelector('#s1')?.getAttribute('style') ?? '';
    expect(s1Style.toLowerCase()).not.toContain('@import');
    expect(s1Style).not.toContain('evil.test');
    expect(s1Style).toContain('color: green');
    expect(s1Style).toContain(`url(${pngData})`);

    const s2Style = host.querySelector('#s2')?.getAttribute('style') ?? '';
    expect(s2Style).not.toContain('file:');
    expect(s2Style).toContain('color: blue');
  });
});

describe('detector boundary fixes & well-formed characterization', () => {
  it('keeps an unclosed HTML tag in the markdown segment without hiding later well-formed blocks', () => {
    const doc = [
      '<div class="unclosed">',
      '  <p>Forgot to close',
      '  still in block',
      '',
      '# Heading After Blank Line',
      '',
      'Normal paragraph.',
      '',
      '<div class="valid">',
      '  <p>Well-formed card</p>',
      '</div>',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    expect(segments.map((seg) => seg.kind)).toEqual(['markdown', 'html']);
    if (segments[0].kind === 'markdown') {
      expect(segments[0].content).toContain('# Heading After Blank Line');
    }
    if (segments[1].kind === 'html') {
      expect(segments[1].slice.startLine).toBe(9);
      expect(segments[1].slice.endLine).toBe(11);
      expect(segments[1].slice.rawHtml).toBe(
        '<div class="valid">\n  <p>Well-formed card</p>\n</div>'
      );
    }
  });

  it('detects balanced HTML blocks even when they contain a blank line followed by literal triple backticks', () => {
    const doc = [
      '<div class="card-with-backticks">',
      '  <p>Literal fence marker inside HTML:</p>',
      '',
      '```',
      '  <span>Still inside isolated HTML block</span>',
      '</div>',
      '',
      '```html',
      '<div class="later-markdown-fence">Ignored</div>',
      '```',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    expect(segments.map((seg) => seg.kind)).toEqual(['html', 'markdown']);
    if (segments[0].kind === 'html') {
      expect(segments[0].slice.startLine).toBe(1);
      expect(segments[0].slice.endLine).toBe(6);
      expect(segments[0].slice.rawHtml).toContain('<span>Still inside isolated HTML block</span>');
      expect(segments[0].slice.rawHtml.endsWith('</div>')).toBe(true);
    }
    if (segments[1].kind === 'markdown') {
      expect(segments[1].content).toContain('later-markdown-fence');
    }
  });

  it('lifts HTML indented under a list item into its own block so it keeps Shadow DOM rendering', () => {
    const doc = [
      '- Bullet item 1',
      '',
      '  <div class="in-bullet" style="color: red">Card</div>',
      '- Bullet item 2',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    expect(segments.map((s) => s.kind)).toEqual(['markdown', 'html', 'markdown']);
    if (segments[1].kind === 'html') {
      expect(segments[1].slice.startLine).toBe(3);
      expect(segments[1].slice.rawHtml).toBe(
        '<div class="in-bullet" style="color: red">Card</div>'
      );
    }
  });

  it('treats lines indented 4+ spaces or tabs as indented code, not HTML blocks (including after <style>)', () => {
    const doc = [
      'Paragraph before indented code.',
      '',
      '    <div class="indented-4">Four spaces code</div>',
      '\t<section class="indented-tab">Tab code</section>',
      '',
      '<style>.card { color: red; }</style>',
      '',
      '    <div class="code-after-style">Still indented code</div>',
    ].join('\n');

    const segments = segmentMarkdownDocument(doc);
    expect(segments).toHaveLength(3);
    expect(segments[0].kind).toBe('markdown');
    if (segments[0].kind === 'markdown') {
      expect(segments[0].content).toContain('indented-4');
      expect(segments[0].content).toContain('indented-tab');
    }
    expect(segments[1].kind).toBe('html');
    if (segments[1].kind === 'html') {
      expect(segments[1].slice.startLine).toBe(6);
      expect(segments[1].slice.endLine).toBe(6);
      expect(segments[1].slice.rawHtml).toBe('<style>.card { color: red; }</style>');
    }
    expect(segments[2].kind).toBe('markdown');
    if (segments[2].kind === 'markdown') {
      expect(segments[2].content).toContain('code-after-style');
    }
  });

  it('finds the same HTML blocks and byte offsets whichever newline style a file uses', () => {
    const lf = '# 标题\n\n<div class="card">\n<p>Hi 😀</p>\n</div>\n\n- a\n- b\n\n<section><b>x</b></section>\n';
    for (const eol of ['\n', '\r\n', '\r']) {
      const source = lf.replace(/\n/g, eol);
      const bytes = new TextEncoder().encode(source);
      const slices = segmentMarkdownDocument(source).flatMap((seg) =>
        seg.kind === 'html' ? [seg.slice] : []
      );
      expect(slices.map((slice) => [slice.startLine, slice.endLine])).toEqual([
        [3, 5],
        [10, 10],
      ]);
      for (const slice of slices) {
        const onDisk = bytes.slice(slice.fileStartByte, slice.fileEndByte);
        expect(new TextDecoder().decode(onDisk)).toBe(slice.rawHtml);
      }
    }
  });

  it('characterization: preserves exact boundaries and UTF-8 byte offsets for well-formed HTML blocks across CRLF, multi-byte text, internal blank lines, and sibling pairing', () => {
    const doc = [
      '\uFEFF---',
      'title: 边界基准 🚀',
      '---',
      '',
      '前导段落：中文与😀。',
      '',
      '   <div class="indented-3">',
      '  <p>Top-level with 3 leading spaces</p>',
      '',
      '  <div>Nested across blank line</div>',
      '</div>',
      '',
      '<style>.x { padding: 4px; }</style>',
      '<article class="x"><p>Paired article</p></article>',
      '',
      '<svg width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>',
      '',
      '```html render',
      '<figure><figcaption>围栏块 ✨</figcaption></figure>',
      '```',
    ].join('\r\n');

    const segments = segmentMarkdownDocument(doc);
    expect(segments).toHaveLength(5);

    expect(segments[0]).toMatchObject({
      kind: 'markdown',
      isFrontmatter: true,
      startLine: 1,
      endLine: 3,
    });
    expect(segments[1]).toMatchObject({
      kind: 'markdown',
      startLine: 4,
      endLine: 6,
    });

    const html1 = segments[2];
    expect(html1.kind).toBe('html');
    if (html1.kind === 'html') {
      expect(html1.slice.startLine).toBe(7);
      expect(html1.slice.endLine).toBe(11);
      expect(html1.slice.rawHtml).toBe(
        [
          '<div class="indented-3">',
          '  <p>Top-level with 3 leading spaces</p>',
          '',
          '  <div>Nested across blank line</div>',
          '</div>',
        ].join('\r\n')
      );
      expect(
        sliceUtf8Bytes(doc, html1.slice.fileStartByte, html1.slice.fileEndByte)
      ).toBe(html1.slice.rawHtml);
    }

    const html2 = segments[3];
    expect(html2.kind).toBe('html');
    if (html2.kind === 'html') {
      expect(html2.slice.startLine).toBe(13);
      expect(html2.slice.endLine).toBe(16);
      expect(html2.slice.rawHtml).toBe(
        [
          '<style>.x { padding: 4px; }</style>',
          '<article class="x"><p>Paired article</p></article>',
          '',
          '<svg width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>',
        ].join('\r\n')
      );
      expect(
        sliceUtf8Bytes(doc, html2.slice.fileStartByte, html2.slice.fileEndByte)
      ).toBe(html2.slice.rawHtml);
    }

    const html4 = segments[4];
    expect(html4.kind).toBe('html');
    if (html4.kind === 'html') {
      expect(html4.slice.isFencedRender).toBe(true);
      expect(html4.slice.startLine).toBe(19);
      expect(html4.slice.endLine).toBe(19);
      expect(html4.slice.rawHtml).toBe(
        '<figure><figcaption>围栏块 ✨</figcaption></figure>'
      );
      expect(
        sliceUtf8Bytes(doc, html4.slice.fileStartByte, html4.slice.fileEndByte)
      ).toBe(html4.slice.rawHtml);
    }
  });
});

describe('writeback single-encode byte-exact invariant', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('encodes source once and replacement once with byte-identical output across BOM, CRLF, CJK, and emoji', () => {
    const doc = '\uFEFF标题 🚀\r\n<div class="kpi"><strong>48ms</strong></div>\r\n尾行✨';
    const startByte = utf8ByteLength('\uFEFF标题 🚀\r\n<div class="kpi"><strong>');
    const endByte = startByte + utf8ByteLength('48ms');
    const replacement = '32ms（达标🎯）';
    const expectedNext = replaceUtf8ByteRange(doc, startByte, endByte, replacement);
    const expectedDelta = utf8ByteLength(replacement) - (endByte - startByte);

    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    const result = applySurgicalPatchInMemory(doc, {
      filePath: 'kpi.md',
      startByte,
      endByte,
      expectedOldUtf8: '48ms',
      newUtf8: replacement,
    });

    expect(encodeSpy).toHaveBeenCalledTimes(2);
    expect(encodeSpy.mock.calls[0]?.[0]).toBe(doc);
    expect(encodeSpy.mock.calls[1]?.[0]).toBe(replacement);
    expect(result.nextSource).toBe(expectedNext);
    expect(result.deltaBytes).toBe(expectedDelta);

    encodeSpy.mockClear();
    expect(() =>
      applySurgicalPatchInMemory(doc, {
        filePath: 'kpi.md',
        startByte,
        endByte,
        expectedOldUtf8: 'wrong',
        newUtf8: replacement,
      })
    ).toThrowError('STALE_OFFSET');
    expect(encodeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('detector and astParser warm caches', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns fresh shallow-cloned segments from segmentMarkdownDocument cache so caller mutations never leak', () => {
    const doc = '# Title\n\n<div class="cached-card"><p>Hello cache</p></div>\n\nTail';
    const first = segmentMarkdownDocument(doc);
    expect(first).toHaveLength(3);

    // Mutate returned array, segment object, and nested HtmlBlockSlice
    const firstHtml = first[1];
    if (firstHtml.kind === 'html') {
      firstHtml.id = 'mutated-id';
      firstHtml.slice.blockId = 'mutated-blk';
      firstHtml.slice.rawHtml = '<p>corrupted</p>';
    }
    first.pop();

    const second = segmentMarkdownDocument(doc);
    expect(second).toHaveLength(3);
    expect(second[1].kind).toBe('html');
    if (second[1].kind === 'html') {
      expect(second[1].id).toBe('blk-0');
      expect(second[1].slice.blockId).toBe('blk-0');
      expect(second[1].slice.rawHtml).toBe(
        '<div class="cached-card"><p>Hello cache</p></div>'
      );
    }
  });

  it('caches sanitizeHtmlBlockForDisplay when no <img> callback is needed while preserving custom resolveAssetUrl for <img>', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');
    const cardHtml = '<div class="kpi-cache-test"><strong>99.9%</strong></div>';

    const first = sanitizeHtmlBlockForDisplay(cardHtml);
    const second = sanitizeHtmlBlockForDisplay(cardHtml, () => 'asset://unused');
    expect(second).toBe(first);
    expect(sanitizeSpy).toHaveBeenCalledTimes(1);

    const imgHtml = '<div class="img-cache-test"><img src="assets/chart.png" alt="c"></div>';
    const resolverA = vi.fn((src: string) => `asset://vault-a/${src}`);
    const resolverB = vi.fn((src: string) => `asset://vault-b/${src}`);

    const outA = sanitizeHtmlBlockForDisplay(imgHtml, resolverA);
    const outB = sanitizeHtmlBlockForDisplay(imgHtml, resolverB);
    expect(resolverA).toHaveBeenCalledWith('assets/chart.png');
    expect(resolverB).toHaveBeenCalledWith('assets/chart.png');
    expect(outA).toContain('asset://vault-a/assets/chart.png');
    expect(outB).toContain('asset://vault-b/assets/chart.png');
  });

  it('caches parseHtmlBlockBindings template and accurately rebases blockId, IDs, attributes, and UTF-8 byte offsets', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');
    const rawHtml =
      '<div class="rebased-card"><h3>标题 🚀</h3><label><input type="checkbox" checked> Done</label></div>';

    const slice1: HtmlBlockSlice = {
      blockId: 'blk-1',
      fileStartByte: 100,
      fileEndByte: 100 + utf8ByteLength(rawHtml),
      startLine: 5,
      endLine: 5,
      rawHtml,
    };
    const slice2: HtmlBlockSlice = {
      blockId: 'blk-9',
      fileStartByte: 420,
      fileEndByte: 420 + utf8ByteLength(rawHtml),
      startLine: 18,
      endLine: 18,
      rawHtml,
    };

    const res1 = parseHtmlBlockBindings(slice1);
    const res2 = parseHtmlBlockBindings(slice2);

    // Second call hits the cached template without re-sanitizing
    expect(sanitizeSpy).toHaveBeenCalledTimes(1);

    expect(res1.bindings.length).toBeGreaterThanOrEqual(2);
    expect(res2.bindings).toHaveLength(res1.bindings.length);
    for (let i = 0; i < res1.bindings.length; i++) {
      expect(res1.bindings[i].blockId).toBe('blk-1');
      expect(res2.bindings[i].blockId).toBe('blk-9');
      expect(res2.bindings[i].nodeId).toBe(
        res1.bindings[i].nodeId.replace(/^blk-1:/, 'blk-9:')
      );
      expect(res2.bindings[i].fileStartByte - res1.bindings[i].fileStartByte).toBe(320);
      expect(res2.bindings[i].fileEndByte - res1.bindings[i].fileEndByte).toBe(320);
    }

    expect(res1.checkboxBindings).toHaveLength(1);
    expect(res2.checkboxBindings).toHaveLength(1);
    expect(res1.checkboxBindings[0].checkboxId).toBe('blk-1:cb-0');
    expect(res2.checkboxBindings[0].checkboxId).toBe('blk-9:cb-0');
    expect(res2.checkboxBindings[0].blockId).toBe('blk-9');
    expect(res2.checkboxBindings[0].tagStartByte - res1.checkboxBindings[0].tagStartByte).toBe(320);
    expect(res2.checkboxBindings[0].tagEndByte - res1.checkboxBindings[0].tagEndByte).toBe(320);

    expect(res1.annotatedHtml).toContain('data-beread-text-id="blk-1:t-0"');
    expect(res1.annotatedHtml).toContain('data-beread-checkbox-id="blk-1:cb-0"');
    expect(res2.annotatedHtml).toContain('data-beread-text-id="blk-9:t-0"');
    expect(res2.annotatedHtml).toContain('data-beread-checkbox-id="blk-9:cb-0"');
    expect(res2.annotatedHtml).not.toContain('blk-1:');
    expect(res2.annotatedHtml).not.toContain('__beread_tpl_blk__');
  });
});
