import { describe, expect, it, vi } from 'vitest';
import {
  findRawUtf16Matches,
  findTextMatches,
} from '../components/InPageFindBar';
import type { TreeNode } from '../types';
import {
  applyRichClipboardProseStyles,
  buildRichClipboardPayload,
  buildRichClipboardPayloadAsync,
  buildStandaloneHtmlDocument,
} from './documentExport';
import {
  createHeadingSlugger,
  findWikilinksInLine,
  resolveWikilinkTarget,
} from './markdownLink';
import { extractDocumentOutline } from './outlineParser';

describe('extractDocumentOutline', () => {
  it('skips YAML frontmatter, fenced code blocks, and HTML blocks', () => {
    const markdown = [
      '---',
      'title: Demo',
      '# Frontmatter comment',
      '---',
      '',
      '# Real Title',
      '',
      '```markdown',
      '# Heading Inside Backtick Fence',
      '```',
      '',
      '~~~md',
      '## Heading Inside Tilde Fence',
      '~~~',
      '',
      '<div class="card">',
      '## Heading Inside HTML Block',
      '</div>',
      '',
      '<!--',
      '### Heading Inside Comment',
      '-->',
      '',
      '## Visible Section',
    ].join('\n');

    const outline = extractDocumentOutline(markdown);

    expect(outline.map((item) => ({ level: item.level, text: item.text }))).toEqual([
      { level: 1, text: 'Real Title' },
      { level: 2, text: 'Visible Section' },
    ]);
    expect(outline[0]?.line).toBe(6);
    expect(outline[1]?.line).toBe(24);
    expect(outline[0]?.fromOffset).toBe(markdown.indexOf('# Real Title'));
    expect(outline[1]?.fromOffset).toBe(markdown.indexOf('## Visible Section'));
  });

  it('strips inline Markdown and [[Note|Alias]] wikilinks and matches createHeadingSlugger suffixes', () => {
    const markdown = [
      '# **Bold** and *Italic* with `code`',
      '## Link to [[Project Plan|Roadmap]] and [[Overview]]',
      '### [Docs](https://example.com) ~~Old~~',
      '## Summary',
      '## Summary',
      '### Summary',
    ].join('\n');

    const outline = extractDocumentOutline(markdown);
    const slugger = createHeadingSlugger();
    const expectedIds = outline.map((item) => slugger(item.text));

    expect(outline.map((item) => item.text)).toEqual([
      'Bold and Italic with code',
      'Link to Roadmap and Overview',
      'Docs Old',
      'Summary',
      'Summary',
      'Summary',
    ]);
    expect(outline.map((item) => item.id)).toEqual(expectedIds);
    expect(outline.slice(3).map((item) => item.id)).toEqual([
      'summary',
      'summary-1',
      'summary-2',
    ]);
  });
});

describe('findTextMatches', () => {
  it('supports case-insensitive and case-sensitive search', () => {
    const text = 'Alpha alpha ALPHA';

    expect(findTextMatches(text, 'alpha', false)).toEqual([
      { from: 0, to: 5, line: 1 },
      { from: 6, to: 11, line: 1 },
      { from: 12, to: 17, line: 1 },
    ]);

    expect(findTextMatches(text, 'alpha', true)).toEqual([
      { from: 6, to: 11, line: 1 },
    ]);
  });

  it('tracks multi-line 1-based line numbers and normalizes CRLF line endings', () => {
    const lfText = 'line one\nmatch here\nthird line\nanother match end';
    expect(findTextMatches(lfText, 'match')).toEqual([
      { from: 9, to: 14, line: 2 },
      { from: 39, to: 44, line: 4 },
    ]);

    const crlfText = 'first\r\nsecond foo\r\nthird foo';
    expect(findTextMatches(crlfText, 'foo')).toEqual([
      { from: 13, to: 16, line: 2 },
      { from: 23, to: 26, line: 3 },
    ]);

    expect(findTextMatches(crlfText, '')).toEqual([]);
    expect(findTextMatches('', 'foo')).toEqual([]);

    // Case-folding length change (`İ` -> `i\u0307`) maps back to exact original UTF-16 offsets
    expect(findTextMatches('İxy', 'x', false)).toEqual([
      { from: 1, to: 2, line: 1 },
    ]);
    expect('İxy'.slice(1, 2)).toBe('x');

    // Unbounded maxMatches (`Infinity`) scans beyond the default 5,000 UI badge cap
    const many = 'a '.repeat(5100);
    expect(findTextMatches(many, 'a', false)).toHaveLength(5000);
    expect(
      findTextMatches(many, 'a', false, Number.POSITIVE_INFINITY)
    ).toHaveLength(5100);
  });

  it('findRawUtf16Matches handles CJK, mixed Latin/emoji fast path, and length-changing Unicode case folds', () => {
    const cjk = '中文检索测试：性能优化与中文排版 🚀 ABC abc';
    const cjkMatches = findRawUtf16Matches(cjk, '中文', false);
    expect(cjkMatches).toEqual([
      { from: 0, to: 2 },
      { from: 12, to: 14 },
    ]);
    for (const m of cjkMatches) {
      expect(cjk.slice(m.from, m.to)).toBe('中文');
    }

    const latinAfterEmoji = findRawUtf16Matches(cjk, 'abc', false);
    expect(latinAfterEmoji.map((m) => cjk.slice(m.from, m.to))).toEqual([
      'ABC',
      'abc',
    ]);
    expect(findRawUtf16Matches(cjk, '🚀', false).map((m) => cjk.slice(m.from, m.to))).toEqual([
      '🚀',
    ]);

    // Length-changing Unicode case fold: Turkish dotted capital `İ` (U+0130 -> `i\u0307`)
    const turkish = 'İxy İstanbul İX';
    const xMatches = findRawUtf16Matches(turkish, 'x', false);
    expect(xMatches).toEqual([
      { from: 1, to: 2 },
      { from: 14, to: 15 },
    ]);
    expect(xMatches.map((m) => turkish.slice(m.from, m.to))).toEqual(['x', 'X']);

    const dottedMatches = findRawUtf16Matches(turkish, 'İ', false);
    expect(dottedMatches).toEqual([
      { from: 0, to: 1 },
      { from: 4, to: 5 },
      { from: 13, to: 14 },
    ]);
    expect(dottedMatches.map((m) => turkish.slice(m.from, m.to))).toEqual([
      'İ',
      'İ',
      'İ',
    ]);

    const wordMatches = findRawUtf16Matches(turkish, 'istanbul', false);
    expect(wordMatches).toEqual([]);
    const dottedWordMatches = findRawUtf16Matches(turkish, 'İSTANBUL', false);
    expect(dottedWordMatches).toEqual([{ from: 4, to: 12 }]);
    expect(turkish.slice(4, 12)).toBe('İstanbul');
  });
});

describe('findWikilinksInLine and resolveWikilinkTarget', () => {
  it('parses wikilinks while skipping inline code spans and escaped brackets', () => {
    const line =
      'See `[[InCode]]` and ``[[InDoubleCode]]`` plus \\[[Escaped]] and \\![[EscEmbed]] then [[notes/Spec#API|API Spec]] and ![[diagram.png]]';

    const matches = findWikilinksInLine(line);

    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({
      raw: '[[notes/Spec#API|API Spec]]',
      target: 'notes/Spec',
      heading: 'API',
      alias: 'API Spec',
      displayText: 'API Spec',
      isEmbed: false,
    });
    expect(line.slice(matches[0].from, matches[0].to)).toBe(
      '[[notes/Spec#API|API Spec]]'
    );
    expect(matches[1]).toMatchObject({
      raw: '![[diagram.png]]',
      target: 'diagram.png',
      heading: '',
      alias: '',
      displayText: 'diagram.png',
      isEmbed: true,
    });
    expect(line.slice(matches[1].from, matches[1].to)).toBe('![[diagram.png]]');
  });

  it('resolves exact paths, prefers sibling directory on basename collision, slugs headings, and suggests missing note paths', () => {
    const vaultPath = '/vault';
    const tree: TreeNode[] = [
      {
        name: 'shared.md',
        path: '/vault/shared.md',
        isDir: false,
        isMarkdown: true,
      },
      {
        name: 'notes',
        path: '/vault/notes',
        isDir: true,
        children: [
          {
            name: 'index.md',
            path: '/vault/notes/index.md',
            isDir: false,
            isMarkdown: true,
          },
          {
            name: 'shared.md',
            path: '/vault/notes/shared.md',
            isDir: false,
            isMarkdown: true,
          },
          {
            name: 'guide.md',
            path: '/vault/notes/guide.md',
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
      {
        name: 'archive',
        path: '/vault/archive',
        isDir: true,
        children: [
          {
            name: 'shared.md',
            path: '/vault/archive/shared.md',
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    // Exact vault-relative path + heading slug
    expect(
      resolveWikilinkTarget(
        'notes/guide',
        'Getting Started 指南',
        tree,
        '/vault/shared.md',
        vaultPath
      )
    ).toEqual({
      path: '/vault/notes/guide.md',
      headingSlug: 'getting-started-指南',
      exists: true,
      suggestedCreateRelPath: '',
    });

    // Basename disambiguation prefers sibling directory
    expect(
      resolveWikilinkTarget(
        'shared',
        '',
        tree,
        '/vault/notes/index.md',
        vaultPath
      )
    ).toEqual({
      path: '/vault/notes/shared.md',
      headingSlug: '',
      exists: true,
      suggestedCreateRelPath: '',
    });

    // Without a sibling match, prefers shorter relative path (root)
    expect(
      resolveWikilinkTarget(
        'shared',
        '',
        tree,
        '/vault/other/doc.md',
        vaultPath
      )
    ).toEqual({
      path: '/vault/shared.md',
      headingSlug: '',
      exists: true,
      suggestedCreateRelPath: '',
    });

    // Missing note suggests creation relative to active note directory
    expect(
      resolveWikilinkTarget(
        'New Idea',
        'Next Steps',
        tree,
        '/vault/notes/index.md',
        vaultPath
      )
    ).toEqual({
      path: null,
      headingSlug: 'next-steps',
      exists: false,
      suggestedCreateRelPath: 'notes/New Idea.md',
    });

    // Missing note with explicit path preserves folder structure
    expect(
      resolveWikilinkTarget(
        'projects/Roadmap',
        '',
        tree,
        '/vault/notes/index.md',
        vaultPath
      )
    ).toEqual({
      path: null,
      headingSlug: '',
      exists: false,
      suggestedCreateRelPath: 'projects/Roadmap.md',
    });

    // Vault-relative path `a/note` from `a/current.md` resolves `/vault/a/note.md` even if `/vault/a/a/note.md` exists
    const nestedCollisionTree: TreeNode[] = [
      {
        name: 'a',
        path: '/vault/a',
        isDir: true,
        children: [
          { name: 'current.md', path: '/vault/a/current.md', isDir: false, isMarkdown: true },
          { name: 'note.md', path: '/vault/a/note.md', isDir: false, isMarkdown: true },
          {
            name: 'a',
            path: '/vault/a/a',
            isDir: true,
            children: [
              { name: 'note.md', path: '/vault/a/a/note.md', isDir: false, isMarkdown: true },
            ],
          },
        ],
      },
    ];
    expect(
      resolveWikilinkTarget('a/note', '', nestedCollisionTree, '/vault/a/current.md', vaultPath).path
    ).toBe('/vault/a/note.md');
    expect(
      resolveWikilinkTarget('./a/note', '', nestedCollisionTree, '/vault/a/current.md', vaultPath).path
    ).toBe('/vault/a/a/note.md');
  });
});

describe('documentExport', () => {
  it('buildStandaloneHtmlDocument inlines base64 images, renders prose and sanitized HTML blocks, and embeds theme CSS', async () => {
    const readBinaryBase64 = vi.fn(async (absPath: string) =>
      absPath === '/vault/notes/assets/diagram.png' ? 'iVBORw0KGgo=' : null
    );

    const markdown = [
      '---',
      'title: Frontmatter Title',
      'author: BeRead',
      '---',
      '',
      '# Export Heading',
      '',
      'Paragraph with ![Diagram](./assets/diagram.png)',
      '',
      '<div class="custom-card">',
      '  <p>Safe Embedded Block</p>',
      '  <script>window.pwned = true;</script>',
      '</div>',
    ].join('\n');

    const html = await buildStandaloneHtmlDocument({
      title: 'Exported Note',
      markdown,
      filePath: '/vault/notes/doc.md',
      vaultPath: '/vault',
      colorMode: 'dark',
      readBinaryBase64,
    });

    expect(readBinaryBase64).toHaveBeenCalledWith(
      '/vault/notes/assets/diagram.png'
    );
    expect(html).toContain('<!doctype html>');
    expect(html).not.toContain('data-theme=');
    expect(html).toContain('data-color-mode="dark"');
    expect(html).toContain('<title>Exported Note</title>');
    expect(html).toContain('--beread-bg-canvas: #1e1e20');
    expect(html).toContain('data:image/png;base64,iVBORw0KGgo=');
    expect(html).toContain('Export Heading');
    expect(html).toContain('<div class="beread-export-html-block">');
    expect(html).toContain('<template shadowrootmode="open">');
    expect(html).toContain('Safe Embedded Block');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('window.pwned');
  });

  it('buildRichClipboardPayload emits inline-styled table, pre, and blockquote HTML plus plainText', () => {
    const markdown = [
      '# Rich Copy Demo',
      '',
      '| Feature | Status |',
      '| --- | --- |',
      '| Export | Ready |',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '> Quoted insight with `inlineCode`',
    ].join('\n');

    const { html, plainText } = buildRichClipboardPayload(markdown);

    expect(plainText).toBe(markdown);
    expect(html).toMatch(/<table\s+style="[^"]*border-collapse:\s*collapse/);
    expect(html).toMatch(/<th\s+style="[^"]*background:\s*#f6f8fa/);
    expect(html).toMatch(/<td\s+style="[^"]*border:\s*1px solid #d0d7de/);
    expect(html).toMatch(/<pre[^>]*style="[^"]*background:\s*#f6f8fa/);
    expect(html).toMatch(/<blockquote\s+style="[^"]*padding:\s*4px 4px 4px 28px/);
    expect(html).toMatch(/<blockquote\s+style="[^"]*color:\s*#4a4d52/);
    expect(html).not.toMatch(/<blockquote\s+style="[^"]*border-left:/);
    expect(html).toMatch(/<code\s+style="[^"]*font-family:\s*monospace/);
    expect(html).not.toContain('beread-table-wrap');
    expect(html).not.toContain('beread-code-block');
  });

  it('buildRichClipboardPayloadAsync embeds local vault images as data URIs instead of Tauri asset URLs', async () => {
    const readBinaryBase64 = vi.fn(async (absPath: string) =>
      absPath === '/vault/notes/chart.png' ? 'QUJDRA==' : null
    );
    const payload = await buildRichClipboardPayloadAsync(
      'See ![Chart](./chart.png) and ![[chart.png]]',
      {
        filePath: '/vault/notes/doc.md',
        vaultPath: '/vault',
        readBinaryBase64,
      }
    );
    expect(readBinaryBase64).toHaveBeenCalledWith('/vault/notes/chart.png');
    expect(payload.html).toContain('src="data:image/png;base64,QUJDRA=="');
    expect(payload.html).not.toContain('asset://');
  });

  it('buildStandaloneHtmlDocument renders KaTeX with KaTeX CSS, shares link refs across segments, and includes squircle task & shadowBridge table tokens', async () => {
    const markdown = [
      '[ref]: https://beread.example "BeRead Home"',
      '',
      '- [x] Done task',
      '  - Nested child stays unstruck',
      '',
      '<div class="card"><p>Divider HTML</p></div>',
      '',
      'Cross-segment [link][ref] and inline math $E = mc^2$.',
    ].join('\n');

    const html = await buildStandaloneHtmlDocument({
      title: 'Rich Export',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      colorMode: 'light',
    });

    // Document-wide link reference resolved after HTML block segment
    expect(html).toContain('href="https://beread.example"');
    // Custom squircle task checkbox & scoped .beread-task-label.is-checked CSS
    expect(html).toContain('.beread-prose .beread-task-label.is-checked');
    expect(html).toContain('border-radius: 4.5px');
    expect(html).not.toContain('.beread-prose li.task-list-item.is-checked {');
    // Shadow bridge card/table tokens present, without forced cell min-width
    expect(html).toContain('--beread-bg-card');
    expect(html).toContain('--beread-rim-subtle');
    expect(html).toContain(':where(.beread-html-root:has(table)) { max-width: 100%; overflow-x: auto; }');
    expect(html).not.toMatch(/:where\(\.beread-html-root\)\s*:where\(th,\s*td\)\s*\{[^}]*min-width:/);
    expect(html).not.toContain(':where(.beread-html-root) :where(th:first-child, td:first-child)');
    // KaTeX rendered HTML + KaTeX stylesheet
    expect(html).toContain('beread-math-rendered');
    expect(html).toContain('katex');
  });

  it('buildRichClipboardPayloadAsync segments HTML blocks and html render fences preserving inline styles', async () => {
    const readBinaryBase64 = vi.fn(async (absPath: string) =>
      absPath === '/vault/notes/hero.png' ? 'QUJDRA==' : null
    );
    const markdown = [
      '# Title',
      '',
      '<div style="color: rgb(200, 0, 0); padding: 12px;"><img src="./hero.png" alt="Hero"></div>',
      '',
      '```html render',
      '<section style="background: #f5f5f5;"><p style="font-weight: 700;">Card</p></section>',
      '```',
    ].join('\n');

    const payload = await buildRichClipboardPayloadAsync(markdown, {
      filePath: '/vault/notes/doc.md',
      vaultPath: '/vault',
      readBinaryBase64,
    });

    expect(payload.html).toContain('style="color: rgb(200, 0, 0); padding: 12px;"');
    expect(payload.html).toContain('src="data:image/png;base64,QUJDRA=="');
    expect(payload.html).toContain('style="background: #f5f5f5;"');
    expect(payload.html).toContain('style="font-weight: 700;"');
    expect(payload.html).not.toContain('html render');
  });

  it('buildStandaloneHtmlDocument embeds R1 vertical rhythm, C1 rounded-bar callouts across all 11 tones, and T1 pure CSS table guardrails + print styles', async () => {
    const markdown = [
      '# Section Title',
      '',
      'Intro paragraph before a list:',
      '',
      '- First item',
      '  - Nested item',
      '- Second item',
      '',
      '> [!WARNING] Watch out',
      '> C1 rounded-bar callout body.',
      '',
      '| 名称 | 状态 | 说明 |',
      '| --- | --- | --- |',
      '| 表格 | 就绪 | 支持 `very_long_identifier_name` 断行 |',
    ].join('\n');

    const lightHtml = await buildStandaloneHtmlDocument({
      title: 'R1 C1 T1 Light',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      colorMode: 'light',
    });

    const darkHtml = await buildStandaloneHtmlDocument({
      title: 'R1 C1 T1 Dark',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      colorMode: 'dark',
    });

    // R1 vertical rhythm
    expect(lightHtml).toContain('line-height: 1.65;');
    expect(lightHtml).toContain('.beread-prose p { margin: 0 0 18px; }');
    expect(lightHtml).toContain(
      '.beread-prose p:has(+ ul), .beread-prose p:has(+ ol) { margin-bottom: 8px; }'
    );
    expect(lightHtml).toContain('.beread-prose li { position: relative; margin-bottom: 8px; }');
    expect(lightHtml).toContain('.beread-prose li > p { margin: 0 0 8px; }');
    expect(lightHtml).toContain('.beread-prose li > ul, .beread-prose li > ol { margin-top: 6px; margin-bottom: 0; }');
    expect(lightHtml).toContain('margin: 42px 0 16px;');
    expect(lightHtml).toContain('margin: 36px 0 14px;');
    expect(lightHtml).toContain('margin: 28px 0 12px;');
    expect(lightHtml).toContain('margin: 22px 0 10px;');
    expect(lightHtml).toContain('margin: 18px 0 8px;');
    expect(lightHtml).toContain('margin: 16px 0 8px;');
    expect(lightHtml).toContain('top: 0.825em;');
    expect(lightHtml).toContain('margin: 20px 0;');

    // C1 rounded-bar callouts (neutral card, 1px subtle rim, 12px radius, 4px rounded floating bar)
    for (const [doc, expectedCardBg, expectedRim] of [
      [lightHtml, 'rgba(15, 23, 42, 0.03)', 'rgba(68, 82, 97, 0.08)'],
      [darkHtml, 'rgba(255, 255, 255, 0.038)', 'rgba(172, 191, 209, 0.07)'],
    ] as const) {
      expect(doc).toContain(`background-color: ${expectedCardBg};`);
      expect(doc).toContain(`box-shadow: inset 0 0 0 1px ${expectedRim};`);
      expect(doc).toContain('padding: 13px 18px 13px 27px;');
      expect(doc).toContain('border-radius: 12px;');
      expect(doc).toContain('.beread-prose blockquote[data-callout]::before');
      expect(doc).toContain('left: 11px;');
      expect(doc).toContain('top: 11px;');
      expect(doc).toContain('bottom: 11px;');
      expect(doc).toContain('width: 4px;');
      expect(doc).toContain('border-radius: 999px;');
      expect(doc).not.toMatch(/beread-callout-tone-[a-z]+\s*\{[^}]*background-color:/);

      for (const tone of [
        'note',
        'info',
        'abstract',
        'tip',
        'success',
        'question',
        'warning',
        'important',
        'danger',
        'example',
        'quote',
      ]) {
        expect(doc).toContain(`.beread-callout-tone-${tone}`);
      }
    }

    // Smart wide table CSS-only guardrails & clean print reset (zero T3 breakout/sticky rules, no 5.5em/6.5em squeeze)
    expect(lightHtml).not.toContain('.beread-table-wrap.is-compact');
    expect(lightHtml).not.toContain('.beread-table-wrap.is-fit');
    expect(lightHtml).not.toContain('.beread-table-wrap.is-breakout');
    expect(lightHtml).not.toContain('.beread-table-wrap.is-scrollable');
    expect(lightHtml).not.toContain('.beread-table-wrap.has-sticky-first');
    expect(lightHtml).not.toContain('--beread-table-breakout-w');
    expect(lightHtml).not.toContain('min-width: 5.5em;');
    expect(lightHtml).not.toContain('min-width: 6.5em;');
    expect(lightHtml).toContain('.beread-prose .beread-table-frame');
    expect(lightHtml).toContain(".beread-prose table[data-smart-cols='true']");
    expect(lightHtml).toContain('width: 100%;');
    expect(lightHtml).toContain('max-width: 100%;');
    expect(lightHtml).toContain('overflow-x: auto;');
    expect(lightHtml).toContain('table-layout: auto;');
    expect(lightHtml).toContain('table-layout: fixed;');
    expect(lightHtml).toContain('width: max-content;');
    expect(lightHtml).toContain('min-width: 3.2em;');
    expect(lightHtml).toContain('word-break: normal;');
    expect(lightHtml).toContain('word-break: keep-all;');
    expect(lightHtml).toContain('overflow-wrap: break-word;');
    expect(lightHtml).toContain('overflow-wrap: anywhere;');
    expect(lightHtml).toContain('.beread-prose th code,\n.beread-prose td code,\n.beread-prose th a,\n.beread-prose td a');

    const printBlock = lightHtml.slice(lightHtml.indexOf('@media print'));
    expect(printBlock).toContain('width: 100% !important;');
    expect(printBlock).toContain('max-width: 100% !important;');
    expect(printBlock).toContain('overflow: visible !important;');
    expect(printBlock).toContain('table-layout: auto !important;');
    expect(printBlock).toContain('min-width: 0 !important;');
    expect(printBlock).not.toContain('is-breakout');
    expect(printBlock).not.toContain('has-sticky-first');
  });

  it('buildRichClipboardPayload and applyRichClipboardProseStyles strip <colgroup> when unwrapping .beread-table-wrap', () => {
    const markdown = [
      '| 模块 | 负责人 | 状态 | 详细说明 |',
      '| :--- | :---: | ---: | :--- |',
      '| 表格引擎 | Bo | 就绪 | 自动计算列宽并适配宽屏 |',
      '| 导出器 | Finn | 就绪 | 复制到飞书/Notion 时移除固定列宽 |',
    ].join('\n');

    const { html } = buildRichClipboardPayload(markdown);
    expect(html).not.toContain('beread-table-wrap');
    expect(html).not.toContain('<colgroup');
    expect(html).not.toContain('<col ');
    expect(html).toMatch(/<table\s+style="[^"]*width:\s*100%/);

    // Directly exercise <colgroup> stripping on a table-frame + xbar fixture and E6 comment removal
    const wrappedHtml =
      '<div class="beread-table-frame"><div class="beread-table-wrap"><table data-smart-cols="true"><colgroup><col style="width: 140px"><col style="width: 320px"></colgroup><thead><tr><th>列一</th><th>列二</th></tr></thead><tbody><tr><td>值一</td><td>值二</td></tr></tbody></table></div><div class="beread-table-xbar"><div class="beread-table-xbar-track"><div class="beread-table-xbar-thumb"></div></div></div></div><span class="beread-obs-comment">internal note</span>';
    const styled = applyRichClipboardProseStyles(wrappedHtml);
    expect(styled).not.toContain('beread-table-frame');
    expect(styled).not.toContain('beread-table-wrap');
    expect(styled).not.toContain('beread-table-xbar');
    expect(styled).not.toContain('beread-obs-comment');
    expect(styled).not.toContain('internal note');
    expect(styled).not.toContain('<colgroup');
    expect(styled).not.toContain('<col');
    expect(styled).toMatch(/<table[^>]*style="[^"]*border-collapse:\s*collapse/);
    expect(styled).toContain('列一');
    expect(styled).toContain('值二');
  });

  it('buildStandaloneHtmlDocument embeds Q3 pull-quote, D2 three-dot divider, M3 glacier blue highlight, Shadow DOM baseline, and E2-E7 styles (without E1)', async () => {
    const markdown = [
      '> Plain editorial pull quote.',
      '',
      '---',
      '',
      'Text with ==glacier highlight==.',
      '',
      '<div class="card"><blockquote>Shadow quote</blockquote><hr><mark>Shadow mark</mark></div>',
    ].join('\n');

    const lightHtml = await buildStandaloneHtmlDocument({
      title: 'V2 Styles Light',
      markdown,
      filePath: '/vault/v2.md',
      vaultPath: '/vault',
      colorMode: 'light',
    });

    const darkHtml = await buildStandaloneHtmlDocument({
      title: 'V2 Styles Dark',
      markdown,
      filePath: '/vault/v2.md',
      vaultPath: '/vault',
      colorMode: 'dark',
    });

    // Bar-free editorial opening quote mark (callout-safe SVG mask ::before, smaller nested quote mark, zero ::after bars)
    for (const [doc, expectedInk, expectedGlyph] of [
      [lightHtml, '#4a4d52', 'rgba(52, 68, 96, 0.28)'],
      [darkHtml, '#b4b7be', 'rgba(196, 210, 235, 0.30)'],
    ] as const) {
      expect(doc).toContain('.beread-prose blockquote:not(.beread-callout):not([data-callout])');
      expect(doc).toContain('.beread-prose blockquote:not(.beread-callout):not([data-callout])::before');
      expect(doc).toContain("viewBox='0 0 24 18'");
      expect(doc).toContain('mask-image: url("data:image/svg+xml,');
      expect(doc).toContain('-webkit-mask-image: url("data:image/svg+xml,');
      expect(doc).toContain('--beread-doc-quote-indent: 34px;');
      expect(doc).toContain('.beread-prose blockquote blockquote:not(.beread-callout):not([data-callout])::before');
      expect(doc).toContain('width: 14px;');
      expect(doc).toContain('height: 11px;');
      expect(doc).toContain('opacity: 0.62;');
      expect(doc).toContain(`color: ${expectedInk};`);
      expect(doc).toContain(`background-color: ${expectedGlyph};`);
      expect(doc).not.toContain('.beread-prose blockquote:not(.beread-callout):not([data-callout])::after');
      expect(doc).not.toContain(':where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]))::after');
      expect(doc).not.toContain('border-left: 4px solid');
    }

    // D2 Centered Three Micro-Dots Divider (3.5px dots spaced 14px apart)
    for (const [doc, expectedDot] of [
      [lightHtml, 'rgba(31, 34, 37, 0.28)'],
      [darkHtml, 'rgba(228, 229, 231, 0.30)'],
    ] as const) {
      expect(doc).toContain('.beread-prose hr::before');
      expect(doc).toContain('width: 3.5px;');
      expect(doc).toContain('height: 3.5px;');
      expect(doc).toContain(`box-shadow: -14px 0 0 ${expectedDot}, 14px 0 0 ${expectedDot};`);
      expect(doc).not.toContain('border-top: 1.5px dotted');
    }

    // M3 Glacier Mist Blue Highlight (no banana yellow)
    expect(lightHtml).toContain('background-color: rgba(58, 133, 247, 0.12);');
    expect(lightHtml).toContain('box-shadow: inset 0 -1.5px 0 rgba(58, 133, 247, 0.34);');
    expect(darkHtml).toContain('background-color: rgba(82, 150, 255, 0.18);');
    expect(darkHtml).toContain('box-shadow: inset 0 -1.5px 0 rgba(82, 150, 255, 0.42);');
    for (const doc of [lightHtml, darkHtml]) {
      expect(doc).toContain('border-radius: 4px;');
      expect(doc).toContain('box-decoration-break: clone;');
      expect(doc).not.toContain('rgba(254, 240, 138');
      expect(doc).not.toContain('rgba(234, 179, 8');
    }

    // Shadow DOM zero-specificity Q3/D2/M3/smart-cols baselines
    expect(lightHtml).toContain(':where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]))::before');
    expect(lightHtml).toContain(':where(.beread-html-root) :where(hr)::before');
    expect(lightHtml).toContain(':where(.beread-html-root) :where(mark)');
    expect(lightHtml).toContain(":where(.beread-html-root) :where(table[data-smart-cols='true'])");

    // E2-E7 exclusive element export styles (and no E1 multi-state tasks)
    for (const selector of [
      '.beread-prose .beread-tag',
      '.beread-prose .beread-tag-hash',
      '.beread-prose .beread-tag-seg',
      '.beread-prose .beread-tag-sep',
      ".beread-prose .beread-tag[data-tag-priority='p0']",
      ".beread-prose .beread-tag[data-tag-priority='p1']",
      ".beread-prose .beread-tag[data-tag-priority='p2']",
      ".beread-prose .beread-tag[data-tag-priority='p3']",
      '.beread-prose .beread-wikilink.is-unresolved',
      '.beread-prose .beread-embed-card',
      '.beread-prose .beread-embed-header',
      '.beread-prose .beread-embed-icon',
      '.beread-prose .beread-embed-title',
      '.beread-prose .beread-embed-section',
      '.beread-prose .beread-embed-open-btn',
      '.beread-prose .beread-embed-body',
      '.beread-prose .beread-embed-missing',
      '.beread-markdown-body dl:not(.beread-export-frontmatter)',
      '.beread-prose abbr[title]',
      '.beread-prose .beread-abbr[data-tooltip]',
      '.beread-prose .beread-diff-block',
      '.beread-prose .beread-code-block.is-diff',
      '.beread-prose .beread-diff-header',
      '.beread-prose .beread-diff-file',
      '.beread-prose .beread-diff-stats',
      '.beread-prose .beread-diff-stat-add',
      '.beread-prose .beread-diff-stat-del',
      '.beread-prose .beread-diff-line.is-add',
      '.beread-prose .beread-diff-line.is-del',
      '.beread-prose .beread-diff-line.is-hunk',
      '.beread-prose .beread-diff-line.is-meta',
      '.beread-prose .beread-diff-line.is-ctx',
      '.beread-obs-comment',
      'display: none !important;',
      '.beread-prose .beread-dataview-card',
      '.beread-prose .beread-dv-header',
      '.beread-prose .beread-dv-badge',
      '.beread-prose .beread-dv-meta',
      '.beread-prose .beread-dv-query',
      '.beread-prose .beread-dv-clause',
      '.beread-prose .beread-dv-kw',
      '.beread-prose .beread-dv-expr',
      '.beread-prose .beread-inline-field',
      '.beread-prose .beread-inline-field-key',
      '.beread-prose .beread-inline-field-val',
    ]) {
      expect(lightHtml).toContain(selector);
      expect(darkHtml).toContain(selector);
    }
    expect(lightHtml).not.toContain('data-task-state');
    expect(darkHtml).not.toContain('data-task-state');
  });

  it('hydrates E3 note embeds and strips dead open-note buttons in standalone HTML export and rich clipboard output', async () => {
    const tree: TreeNode[] = [
      { name: 'host.md', path: '/vault/host.md', isDir: false, children: [] },
      {
        name: 'sub',
        path: '/vault/sub',
        isDir: true,
        children: [
          { name: 'Ref.md', path: '/vault/sub/Ref.md', isDir: false, children: [] },
          { name: 'pic.png', path: '/vault/sub/pic.png', isDir: false, children: [] },
        ],
      },
    ];

    const readNoteContent = vi.fn(async (absPath: string) =>
      absPath === '/vault/sub/Ref.md'
        ? '---\ntitle: Secret\n---\n# Summary\n\nEmbedded export body.\n\n![[./pic.png]]'
        : null
    );
    const readBinaryBase64 = vi.fn(async (absPath: string) =>
      absPath === '/vault/sub/pic.png' ? 'QUJDRA==' : null
    );

    const exported = await buildStandaloneHtmlDocument({
      title: 'Export With Embed',
      markdown: 'Intro\n\n![[sub/Ref#Summary]]',
      filePath: '/vault/host.md',
      vaultPath: '/vault',
      tree,
      colorMode: 'light',
      readNoteContent,
      readBinaryBase64,
    });

    expect(exported).toContain('Embedded export body.');
    expect(exported).not.toContain('class="beread-embed-open-btn"');
    expect(exported).not.toContain('打开笔记');
    expect(exported).toContain('data:image/png;base64,QUJDRA==');

    const richClip = await buildRichClipboardPayloadAsync(
      'Intro\n\n![[sub/Ref#Summary]]',
      {
        filePath: '/vault/host.md',
        vaultPath: '/vault',
        tree,
        readNoteContent,
        readBinaryBase64,
      }
    );
    expect(richClip.html).toContain('Embedded export body.');
    expect(richClip.html).not.toContain('beread-embed-open-btn');
    expect(richClip.html).not.toContain('打开笔记');
    expect(richClip.html).toContain('data:image/png;base64,QUJDRA==');
  });
});
