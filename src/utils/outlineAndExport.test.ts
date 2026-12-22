import { describe, expect, it, vi } from 'vitest';
import shadowBridgeCss from '../styles/shadowBridge.css?raw';
import themesCss from '../styles/themes.css?raw';
import tokensCss from '../styles/tokens.css?raw';
import {
  findRawUtf16Matches,
  findTextMatches,
} from '../components/InPageFindBar';
import type { TreeNode } from '../types';
import {
  EXPORT_MAX_SINGLE_ASSET_BYTES,
  EXPORT_MAX_TOTAL_ASSET_BYTES,
  applyRichClipboardProseStyles,
  buildRichClipboardPayloadAsync,
  buildStandaloneHtmlDocument,
  parseFrontmatterSummary,
} from './documentExport';
import {
  createHeadingSlugger,
  findWikilinksInLine,
  resolveWikilinkTarget,
} from './markdownLink';
import {
  extractDocumentOutline,
  stripInlineMarkdownForOutline,
} from './outlineParser';

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async (_id: string, text: string) => ({
      svg: `<svg viewBox="0 0 120 40"><g class="mock-mermaid"><text>${text.trim()}</text></g></svg>`,
    })),
  },
}));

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

  it('ignores indented code, raw/unclosed HTML blocks, and setext underlines while supporting closing #s, CRLF, and complex inline markup', () => {
    const markdown = [
      '\uFEFF---',
      'title: Frontmatter',
      '# Ignored inside frontmatter',
      '...',
      '',
      '    # Ignored 4-space indented heading',
      '\t## Ignored tab indented heading',
      ' \t### Ignored space+tab indented heading',
      '',
      '    Not a setext heading',
      '===',
      '',
      'Setext Level One',
      '================',
      '',
      'Multi-line',
      'Setext **Two** ##',
      '---',
      '',
      '## Closing Hashes ##   ',
      '## Keep C# And \\## Escaped',
      '## Double Closing ## ##',
      '## ###',
      '',
      '<div class="card">',
      '',
      '## Ignored Across Blank Inside Balanced Div',
      '',
      '</div>',
      '',
      '<div class="unclosed">',
      '## Ignored Inside Unclosed Div',
      '',
      '<textarea>',
      '## Ignored Inside Textarea',
      '</textarea>',
      '',
      '<p>',
      '## Ignored Inside Unclosed P',
      '',
      '[ref]: https://example.com',
      '---',
      '',
      '- list item',
      '---',
      '',
      '### Nested **bold *italic*** and 2 * 3 * 4 with ``a`b`` and [Wiki](https://en.wikipedia.org/wiki/Markdown_(markup)) and <https://beread.dev> %%hidden%%',
    ].join('\r\n');

    const outline = extractDocumentOutline(markdown);
    const lfNormalized = markdown.replace(/\r\n/g, '\n');

    expect(outline.map((item) => ({ level: item.level, text: item.text }))).toEqual([
      { level: 2, text: 'Closing Hashes' },
      { level: 2, text: 'Keep C# And ## Escaped' },
      { level: 2, text: 'Double Closing ##' },
      {
        level: 3,
        text: 'Nested bold italic and 2 * 3 * 4 with a`b and Wiki and https://beread.dev',
      },
    ]);

    expect(outline[0]?.line).toBe(20);
    expect(outline[0]?.fromOffset).toBe(lfNormalized.indexOf('## Closing Hashes'));
    expect(outline[3]?.fromOffset).toBe(
      lfNormalized.indexOf('### Nested **bold *italic***')
    );

    // Inline code preserves literal backslashes; escaped markers stay literal outside code
    expect(stripInlineMarkdownForOutline('`a\\*b` and \\*literal\\* and foo_bar_baz')).toBe(
      'a\\*b and *literal* and foo_bar_baz'
    );
  });

  it('ignores Setext underline headings while preserving ATX headings and frontmatter skipping', () => {
    expect(extractDocumentOutline('手机端：\n-')).toEqual([]);
    expect(extractDocumentOutline('Title\n===')).toEqual([]);
    expect(extractDocumentOutline('段落\n---')).toEqual([]);

    const markdown = [
      '---',
      'title: Frontmatter Demo',
      '---',
      '',
      '# ATX Title',
      '',
      '手机端：',
      '-',
      '',
      'Title',
      '===',
      '',
      '段落',
      '---',
      '',
      '## ATX Section',
    ].join('\n');

    const outline = extractDocumentOutline(markdown);
    expect(
      outline.map((item) => ({
        level: item.level,
        text: item.text,
        id: item.id,
        line: item.line,
        fromOffset: item.fromOffset,
      }))
    ).toEqual([
      {
        level: 1,
        text: 'ATX Title',
        id: 'atx-title',
        line: 5,
        fromOffset: markdown.indexOf('# ATX Title'),
      },
      {
        level: 2,
        text: 'ATX Section',
        id: 'atx-section',
        line: 16,
        fromOffset: markdown.indexOf('## ATX Section'),
      },
    ]);
  });

  it('handles unclosed frontmatter delimiter and unclosed code fences safely', () => {
    const markdown = [
      '---',
      '# Heading After Unclosed Frontmatter',
      '````md',
      '```',
      '## Still Inside 4-Tick Fence',
      '### EOF Inside Unclosed Fence',
    ].join('\n');

    const outline = extractDocumentOutline(markdown);
    expect(outline.map((item) => ({ level: item.level, text: item.text, line: item.line }))).toEqual([
      { level: 1, text: 'Heading After Unclosed Frontmatter', line: 2 },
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
  const escapeRegExp = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const proseScopedSelectorRe = (subSelector: string): RegExp =>
    new RegExp(
      `(?:\\.beread-prose|:is\\([^)]*\\.beread-prose[^)]*\\))\\s+${escapeRegExp(subSelector)}`
    );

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

  it('buildRichClipboardPayloadAsync emits inline-styled table, pre, and blockquote HTML plus plainText', async () => {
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

    const { html, plainText } = await buildRichClipboardPayloadAsync(markdown);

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
    expect(html).toMatch(proseScopedSelectorRe('.beread-task-label.is-checked'));
    expect(html).toContain('border-radius: 4.5px');
    expect(html).not.toContain('.beread-prose li.task-list-item.is-checked {');
    // Shadow bridge card/table tokens present, without forced cell min-width
    expect(html).toContain('--beread-bg-card');
    expect(html).toContain('--beread-rim-subtle');
    expect(html).toMatch(
      /:where\(\.beread-html-root:has\(table\)\)\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/
    );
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

    // R1 vertical rhythm (two-tier inter-block 18px vs intra-block 8px contract)
    expect(lightHtml).toContain('--beread-reading-line-height: 1.65;');
    expect(lightHtml).toContain('--beread-doc-p-gap: 18px;');
    expect(lightHtml).toContain('--beread-doc-lead-in-gap: 8px;');
    expect(lightHtml).toContain('--beread-doc-subblock-gap: 8px;');
    expect(lightHtml).toContain('--beread-doc-li-gap: var(--beread-doc-subblock-gap, 8px);');
    expect(darkHtml).toContain('--beread-doc-subblock-gap: 8px;');
    expect(darkHtml).toContain('--beread-doc-li-gap: var(--beread-doc-subblock-gap, 8px);');
    expect(lightHtml).toMatch(
      /\.beread-prose p\s*\{[^}]*margin-bottom:\s*var\(--beread-doc-p-gap,\s*18px\);/
    );
    expect(lightHtml).toMatch(
      /\.beread-prose p:has\(\+ ul\),\s*\.beread-prose p:has\(\+ ol\)\s*\{[^}]*margin-bottom:\s*var\(--beread-doc-lead-in-gap,\s*8px\);/
    );
    expect(lightHtml).toMatch(
      /\.beread-prose li\s*\{[^}]*position:\s*relative;[^}]*margin-bottom:\s*var\(--beread-doc-subblock-gap,\s*8px\);/
    );
    expect(lightHtml).toMatch(
      /\.beread-prose li > p\s*\{[^}]*margin-top:\s*0;[^}]*margin-bottom:\s*var\(--beread-doc-subblock-gap,\s*8px\);/
    );
    expect(lightHtml).toMatch(/\.beread-prose li > p:last-child\s*\{[^}]*margin-bottom:\s*0;/);
    expect(lightHtml).toMatch(
      /\.beread-prose blockquote > :is\(p, ul, ol\)\s*\{[^}]*margin-top:\s*0;[^}]*margin-bottom:\s*var\(--beread-doc-subblock-gap,\s*8px\);/
    );
    expect(lightHtml).toMatch(
      /\.beread-prose blockquote > :last-child,\s*\.beread-prose blockquote > p:last-child\s*\{[^}]*margin-bottom:\s*0;/
    );
    expect(lightHtml).not.toMatch(
      /\.beread-prose blockquote > p\s*\{[^}]*margin-bottom:\s*var\(--beread-doc-p-gap/
    );
    expect(lightHtml).toMatch(
      /\.beread-prose li > ul,\s*\.beread-prose li > ol\s*\{[^}]*margin-top:\s*6px;[^}]*margin-bottom:\s*0;/
    );
    expect(lightHtml).toContain('--beread-doc-h1-mt: 42px;');
    expect(lightHtml).toContain('--beread-doc-h1-mb: 16px;');
    expect(lightHtml).toContain('--beread-doc-h2-mt: 36px;');
    expect(lightHtml).toContain('--beread-doc-h2-mb: 14px;');
    expect(lightHtml).toContain('--beread-doc-h3-mt: 28px;');
    expect(lightHtml).toContain('--beread-doc-h3-mb: 12px;');
    expect(lightHtml).toContain('--beread-doc-h4-mt: 22px;');
    expect(lightHtml).toContain('--beread-doc-h4-mb: 10px;');
    expect(lightHtml).toContain('--beread-doc-h5-mt: 18px;');
    expect(lightHtml).toContain('--beread-doc-h5-mb: 8px;');
    expect(lightHtml).toContain('--beread-doc-h6-mt: 16px;');
    expect(lightHtml).toContain('--beread-doc-h6-mb: 8px;');
    expect(lightHtml).toContain(
      'top: calc(var(--beread-reading-line-height, 1.65) * 0.5em);'
    );
    expect(lightHtml).toContain('margin: 20px 0;');

    // C1 rounded-bar callouts (neutral card, 1px subtle rim, 12px radius, 4px rounded floating bar)
    for (const [doc, expectedCardBg, expectedRim] of [
      [lightHtml, 'rgba(15, 23, 42, 0.03)', 'rgba(68, 82, 97, 0.08)'],
      [darkHtml, 'rgba(255, 255, 255, 0.038)', 'rgba(172, 191, 209, 0.07)'],
    ] as const) {
      expect(doc).toContain(`--beread-bg-card: ${expectedCardBg};`);
      expect(doc).toContain(`--beread-rim-subtle: ${expectedRim};`);
      expect(doc).toContain('background-color: var(--beread-bg-card);');
      expect(doc).toContain('box-shadow: inset 0 0 0 1px var(--beread-rim-subtle);');
      expect(doc).toContain('padding: 13px 18px 13px 27px;');
      expect(doc).toContain('border-radius: var(--beread-radius-md, 12px);');
      expect(doc).toMatch(proseScopedSelectorRe('blockquote[data-callout]::before'));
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
    expect(lightHtml).toMatch(proseScopedSelectorRe('.beread-table-frame'));
    expect(lightHtml).toMatch(proseScopedSelectorRe("table[data-smart-cols='true']"));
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
    expect(lightHtml).toMatch(
      /(?:\.beread-prose|:is\([^)]*\.beread-prose[^)]*\))\s+th code,\s*(?:\.beread-prose|:is\([^)]*\.beread-prose[^)]*\))\s+td code,\s*(?:\.beread-prose|:is\([^)]*\.beread-prose[^)]*\))\s+th a,\s*(?:\.beread-prose|:is\([^)]*\.beread-prose[^)]*\))\s+td a/
    );

    const printBlock = lightHtml.slice(lightHtml.indexOf('@media print'));
    expect(printBlock).toContain('width: 100% !important;');
    expect(printBlock).toContain('max-width: 100% !important;');
    expect(printBlock).toContain('overflow: visible !important;');
    expect(printBlock).toContain('table-layout: auto !important;');
    expect(printBlock).toContain('min-width: 0 !important;');
    expect(printBlock).not.toContain('is-breakout');
    expect(printBlock).not.toContain('has-sticky-first');
  });

  it('buildRichClipboardPayloadAsync and applyRichClipboardProseStyles strip <colgroup> when unwrapping .beread-table-wrap', async () => {
    const markdown = [
      '| 模块 | 负责人 | 状态 | 详细说明 |',
      '| :--- | :---: | ---: | :--- |',
      '| 表格引擎 | Bo | 就绪 | 自动计算列宽并适配宽屏 |',
      '| 导出器 | Finn | 就绪 | 复制到飞书/Notion 时移除固定列宽 |',
    ].join('\n');

    const { html } = await buildRichClipboardPayloadAsync(markdown);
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
      [darkHtml, '#c2c6cf', 'rgba(206, 218, 240, 0.38)'],
    ] as const) {
      expect(doc).toMatch(
        proseScopedSelectorRe('blockquote:not(.beread-callout):not([data-callout])')
      );
      expect(doc).toMatch(
        proseScopedSelectorRe('blockquote:not(.beread-callout):not([data-callout])::before')
      );
      expect(doc).toContain("viewBox='0 0 24 18'");
      expect(doc).toContain('mask-image: url("data:image/svg+xml,');
      expect(doc).toContain('-webkit-mask-image: url("data:image/svg+xml,');
      expect(doc).toContain('--beread-doc-quote-indent: 34px;');
      expect(doc).toMatch(
        proseScopedSelectorRe(
          'blockquote blockquote:not(.beread-callout):not([data-callout])::before'
        )
      );
      expect(doc).toContain('width: 14px;');
      expect(doc).toContain('height: 11px;');
      expect(doc).toContain('opacity: 0.62;');
      expect(doc).toContain(`--beread-text-quote: ${expectedInk};`);
      expect(doc).toContain(`--beread-quote-glyph: ${expectedGlyph};`);
      expect(doc).toContain('color: var(--beread-doc-quote-color, var(--beread-text-quote));');
      expect(doc).toContain('background-color: var(--beread-quote-glyph');
      expect(doc).not.toContain('.beread-prose blockquote:not(.beread-callout):not([data-callout])::after');
      expect(doc).not.toContain(':where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]))::after');
      expect(doc).not.toContain('border-left: 4px solid');
    }

    // D2 Centered Three Micro-Dots Divider (3.5px dots spaced 14px apart)
    for (const [doc, expectedDot] of [
      [lightHtml, 'rgba(31, 34, 37, 0.28)'],
      [darkHtml, 'rgba(228, 229, 231, 0.30)'],
    ] as const) {
      expect(doc).toMatch(proseScopedSelectorRe('hr::before'));
      expect(doc).toContain('width: 3.5px;');
      expect(doc).toContain('height: 3.5px;');
      expect(doc).toContain(`--beread-hr-dot-color: ${expectedDot};`);
      expect(doc).toContain('-14px 0 0 var(--beread-doc-hr-color, var(--beread-hr-dot-color))');
      expect(doc).toContain('14px 0 0 var(--beread-doc-hr-color, var(--beread-hr-dot-color))');
      expect(doc).not.toContain('border-top: 1.5px dotted');
    }

    // M3 Glacier Mist Blue Highlight (no banana yellow)
    expect(lightHtml).toContain('--beread-mark-bg: rgba(58, 133, 247, 0.12);');
    expect(lightHtml).toContain('--beread-mark-rim: rgba(58, 133, 247, 0.34);');
    expect(darkHtml).toContain('--beread-mark-bg: rgba(82, 150, 255, 0.18);');
    expect(darkHtml).toContain('--beread-mark-rim: rgba(82, 150, 255, 0.42);');
    for (const doc of [lightHtml, darkHtml]) {
      expect(doc).toContain('background-color: var(--beread-mark-bg');
      expect(doc).toContain('box-shadow: inset 0 -1.5px 0 var(--beread-mark-rim');
      expect(doc).toContain('border-radius: 4px;');
      expect(doc).toContain('box-decoration-break: clone;');
      expect(doc).not.toContain('rgba(254, 240, 138');
      expect(doc).not.toContain('rgba(234, 179, 8');
    }

    // Shadow DOM zero-specificity Q3/D2/M3/table baselines (smart column layout
    // only runs on Markdown tables, never inside an HTML block's shadow root)
    expect(lightHtml).toContain(':where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]))::before');
    expect(lightHtml).toMatch(
      /:where\(\.beread-html-root\)\s*:where\(blockquote:not\(\.beread-callout\):not\(\[data-callout\]\) > :is\(p, ul, ol\)\)\s*\{[^}]*margin-top:\s*0;[^}]*margin-bottom:\s*var\(--beread-doc-subblock-gap,\s*8px\);/
    );
    expect(lightHtml).toContain(':where(.beread-html-root) :where(hr)::before');
    expect(lightHtml).toContain(':where(.beread-html-root) :where(mark)');
    expect(lightHtml).toContain(':where(.beread-html-root) :where(table) {');

    // E2-E7 exclusive element export styles (and no E1 multi-state tasks)
    for (const subSelector of [
      '.beread-tag',
      '.beread-tag-hash',
      '.beread-tag-parent',
      '.beread-tag-leaf',
      '.beread-tag-sep',
      ".beread-tag[data-tag-priority]:not([data-tag-priority=''])",
      ".beread-tag[data-tag-priority='p0']",
      ".beread-tag[data-tag-priority='p1']",
      ".beread-tag[data-tag-priority='p2']",
      ".beread-tag[data-tag-priority='p3']",
      '.beread-wikilink.is-unresolved',
      '.beread-embed-card',
      '.beread-embed-header',
      '.beread-embed-icon',
      '.beread-embed-title',
      '.beread-embed-heading',
      '.beread-embed-open-btn',
      '.beread-embed-body',
      '.beread-embed-missing',
      'dl:not(.beread-export-frontmatter)',
      'abbr[title]',
      '.beread-abbr[data-tooltip]',
      '.beread-code-block.is-diff',
      '.beread-diff-header',
      '.beread-diff-file',
      '.beread-diff-stats',
      '.beread-diff-stat.is-add',
      '.beread-diff-stat.is-del',
      '.beread-diff-line.is-add',
      '.beread-diff-line.is-del',
      '.beread-diff-line.is-hunk',
      '.beread-diff-line.is-meta',
      '.beread-diff-line.is-ctx',
      '.beread-dataview-card',
      '.beread-dv-header',
      '.beread-dv-badge',
      '.beread-dv-title',
      '.beread-dv-query',
      '.beread-dv-clause',
      '.beread-dv-kw',
      '.beread-dv-expr',
      '.beread-inline-field',
      '.beread-inline-field-key',
      '.beread-inline-field-val',
    ]) {
      const pattern = proseScopedSelectorRe(subSelector);
      expect(lightHtml).toMatch(pattern);
      expect(darkHtml).toMatch(pattern);
    }
    expect(lightHtml).toContain('.beread-obs-comment');
    expect(darkHtml).toContain('.beread-obs-comment');
    expect(lightHtml).toContain('display: none !important;');
    expect(darkHtml).toContain('display: none !important;');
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

  it('styles real .beread-tag-parent/.beread-tag-leaf classes and scopes priority tag rules to non-empty data-tag-priority', async () => {
    const html = await buildStandaloneHtmlDocument({
      title: 'Tag Styles',
      markdown: 'Tags: #project/frontend/ui and #p0',
      filePath: '/vault/tags.md',
      vaultPath: '/vault',
      colorMode: 'light',
    });

    expect(html).toContain('<span class="beread-tag-parent">project</span>');
    expect(html).toContain('<span class="beread-tag-parent">frontend</span>');
    expect(html).toContain('<span class="beread-tag-leaf">ui</span>');
    expect(html).toContain('data-tag-priority="p0"');
    expect(html).toMatch(proseScopedSelectorRe('.beread-tag-parent'));
    expect(html).toMatch(proseScopedSelectorRe('.beread-tag-leaf'));
    expect(html).toMatch(
      proseScopedSelectorRe(
        ".beread-tag[data-tag-priority]:not([data-tag-priority='']) .beread-tag-parent"
      )
    );
    expect(html).toMatch(
      proseScopedSelectorRe(
        ".beread-tag[data-tag-priority]:not([data-tag-priority='']) .beread-tag-leaf"
      )
    );
    expect(html).not.toMatch(/\.beread-tag\[data-tag-priority\]\s*\{/);
  });

  it('collects footnotes and link references document-wide across HTML-block segments without duplicating footnote sections', async () => {
    const markdown = [
      'Before divider [late link][late] and first note[^a].',
      '',
      '[early]: https://early.example "Early"',
      '',
      '<div class="card"><p>Divider HTML block</p></div>',
      '',
      'After divider [early link][early], second note[^b], and repeated[^a].',
      '',
      '[late]: https://late.example "Late"',
      '[^a]: First footnote referencing [late][late].',
      '[^b]: Second footnote with **emphasis**.',
    ].join('\n');

    const exported = await buildStandaloneHtmlDocument({
      title: 'Cross Segment Defs',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      colorMode: 'light',
    });

    expect(exported).toContain('href="https://late.example"');
    expect(exported).toContain('href="https://early.example"');
    expect(exported.match(/<section class="beread-footnotes">/g)).toHaveLength(1);
    expect(exported).toContain('id="fnref-a">1</a>');
    expect(exported).toContain('id="fnref-b">2</a>');
    expect(exported).toContain('id="fnref-a-2">1</a>');
    expect(exported).toContain('<li id="fn-a">');
    expect(exported).toContain('<li id="fn-b">');
    expect(exported).toContain('href="#fnref-a"');
    expect(exported).toContain('href="#fnref-a-2"');
    expect(exported).toContain('href="#fnref-b"');

    const clip = await buildRichClipboardPayloadAsync(markdown);
    expect(clip.html).toContain('href="https://late.example"');
    expect(clip.html).toContain('href="https://early.example"');
    expect(clip.html.match(/<section class="beread-footnotes">/g)).toHaveLength(1);
    expect(clip.html).toContain('id="fnref-a">1</a>');
    expect(clip.html).toContain('id="fnref-b">2</a>');
    expect(clip.html).toContain('id="fnref-a-2">1</a>');
  });

  it('enforces 20 MB per-asset and 100 MB total inlining caps without reading over-cap files into memory', async () => {
    expect(EXPORT_MAX_SINGLE_ASSET_BYTES).toBe(20 * 1024 * 1024);
    expect(EXPORT_MAX_TOTAL_ASSET_BYTES).toBe(100 * 1024 * 1024);

    const mb = 1024 * 1024;
    const tree: TreeNode[] = [
      { name: 'huge.png', path: '/vault/huge.png', isDir: false, size: 21 * mb },
      { name: 'a1.png', path: '/vault/a1.png', isDir: false, size: 18 * mb },
      { name: 'a2.png', path: '/vault/a2.png', isDir: false, size: 18 * mb },
      { name: 'a3.png', path: '/vault/a3.png', isDir: false, size: 18 * mb },
      { name: 'a4.png', path: '/vault/a4.png', isDir: false, size: 18 * mb },
      { name: 'a5.png', path: '/vault/a5.png', isDir: false, size: 18 * mb },
      { name: 'a6.png', path: '/vault/a6.png', isDir: false, size: 18 * mb },
    ];
    const readBinaryBase64 = vi.fn(async (_absPath: string) => 'QUJDRA==');

    const markdown = [
      '![Huge](./huge.png)',
      '![A1](./a1.png)',
      '![A2](./a2.png)',
      '![A3](./a3.png)',
      '![A4](./a4.png)',
      '![A5](./a5.png)',
      '![A6](./a6.png)',
    ].join('\n\n');

    const html = await buildStandaloneHtmlDocument({
      title: 'Capped Assets',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      tree,
      colorMode: 'light',
      readBinaryBase64,
    });

    // huge.png (21 MB > 20 MB) and a6.png (90 + 18 = 108 MB > 100 MB) must NEVER be read
    expect(readBinaryBase64).not.toHaveBeenCalledWith('/vault/huge.png');
    expect(readBinaryBase64).not.toHaveBeenCalledWith('/vault/a6.png');
    expect(readBinaryBase64).toHaveBeenCalledTimes(5);
    expect(html).toContain('src="./huge.png"');
    expect(html).toContain('src="./a6.png"');
    expect(html.match(/data:image\/png;base64,QUJDRA==/g)).toHaveLength(5);

    // Also verify getAssetByteSize pre-check without tree in buildRichClipboardPayloadAsync
    const clipRead = vi.fn(async () => 'QUJDRA==');
    const getAssetByteSize = vi.fn(async (absPath: string) =>
      absPath.endsWith('too-big.png') ? 25 * mb : 1024
    );
    const clip = await buildRichClipboardPayloadAsync(
      '![Small](./small.png) ![Big](./too-big.png)',
      {
        filePath: '/vault/doc.md',
        vaultPath: '/vault',
        readBinaryBase64: clipRead,
        getAssetByteSize,
      }
    );
    expect(clipRead).toHaveBeenCalledWith('/vault/small.png');
    expect(clipRead).not.toHaveBeenCalledWith('/vault/too-big.png');
    expect(clip.html).toContain('src="data:image/png;base64,QUJDRA=="');
    expect(clip.html).toContain('src="./too-big.png"');
  });

  it('embeds woff2 KaTeX fonts as data URLs when math is present and skips KaTeX CSS when absent', async () => {
    const styleEl = document.createElement('style');
    styleEl.textContent = `
      @font-face {
        font-family: KaTeX_Main;
        font-style: normal;
        font-weight: 400;
        src: url(/assets/KaTeX_Main-Regular-woff2test.woff2) format("woff2"),
             url(/assets/KaTeX_Main-Regular-woff2test.woff) format("woff"),
             url(/assets/KaTeX_Main-Regular-woff2test.ttf) format("truetype");
      }
    `;
    document.head.appendChild(styleEl);

    const originalFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    const sampleWoff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x01, 0x02]);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      fetchedUrls.push(url);
      return {
        ok: true,
        arrayBuffer: async () => sampleWoff2.buffer.slice(0),
      } as Response;
    }) as typeof fetch;

    try {
      const mathHtml = await buildStandaloneHtmlDocument({
        title: 'Offline Math',
        markdown: 'Formula: $E = mc^2$',
        filePath: '/vault/math.md',
        vaultPath: '/vault',
        colorMode: 'light',
      });

      expect(fetchedUrls.length).toBeGreaterThan(0);
      expect(fetchedUrls.every((u) => u.endsWith('.woff2'))).toBe(true);
      expect(mathHtml).toContain('data:font/woff2;base64,d09GMgEC');

      const katexStyleMatch = mathHtml.match(
        /<style data-beread-katex>([\s\S]*?)<\/style>/
      );
      expect(katexStyleMatch).not.toBeNull();
      const katexStyle = katexStyleMatch?.[1] ?? '';
      expect(katexStyle).not.toContain('format("woff")');
      expect(katexStyle).not.toContain('format("truetype")');
      expect(katexStyle).not.toContain('.ttf');

      fetchedUrls.length = 0;
      const plainHtml = await buildStandaloneHtmlDocument({
        title: 'No Math',
        markdown: 'Just plain prose.',
        filePath: '/vault/plain.md',
        vaultPath: '/vault',
        colorMode: 'light',
      });
      expect(fetchedUrls).toHaveLength(0);
      expect(plainHtml).not.toContain('data-beread-katex');
    } finally {
      globalThis.fetch = originalFetch;
      styleEl.remove();
    }
  });

  it('hydrates KaTeX, Mermaid, and preloaded highlight.js languages in buildRichClipboardPayloadAsync', async () => {
    const markdown = [
      'Math $a^2 + b^2 = c^2$',
      '',
      '```mermaid',
      'graph TD',
      'A --> B',
      '```',
      '',
      '```python',
      'def hello(name):',
      '    return name',
      '```',
    ].join('\n');

    const payload = await buildRichClipboardPayloadAsync(markdown);

    expect(payload.html).toContain('beread-math-rendered');
    expect(payload.html).toContain('katex');
    expect(payload.html).not.toContain('beread-math-pending');
    expect(payload.html).toContain('beread-mermaid-rendered');
    expect(payload.html).toContain('<svg');
    expect(payload.html).toContain('mock-mermaid');
    expect(payload.html).not.toContain('beread-mermaid-pending');
    expect(payload.html).toContain('hljs-keyword');
  });

  it('parseFrontmatterSummary parses YAML lazily with the same summary shape', async () => {
    const valid = await parseFrontmatterSummary(
      '---\ntitle: Spec\ntags:\n  - a\n  - b\ndraft: false\n---\n'
    );
    expect(valid).toEqual({
      entries: [
        { key: 'title', value: 'Spec' },
        { key: 'tags', value: 'a, b' },
        { key: 'draft', value: 'false' },
      ],
      count: 3,
      previewText: 'title · tags · 3 项属性',
    });

    expect(await parseFrontmatterSummary('---\n---\n')).toEqual({
      entries: [],
      count: 0,
      previewText: '空属性',
    });
    expect(await parseFrontmatterSummary('not frontmatter')).toEqual({
      entries: [],
      count: 0,
      previewText: 'YAML 属性',
    });
    expect(await parseFrontmatterSummary('---\n- item1\n- item2\n---\n')).toEqual({
      entries: [],
      count: 0,
      previewText: 'YAML 属性',
    });
  });

  it('buildStandaloneHtmlDocument embeds the app light and dark token definitions and HTML-block base styles', async () => {
    const markdown = [
      '# Single-Source Export CSS',
      '',
      '<div class="panel"><p>Isolated block</p></div>',
    ].join('\n');

    const lightHtml = await buildStandaloneHtmlDocument({
      title: 'Single Source Light',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      colorMode: 'light',
    });

    const darkHtml = await buildStandaloneHtmlDocument({
      title: 'Single Source Dark',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      colorMode: 'dark',
    });

    for (const html of [lightHtml, darkHtml]) {
      // Single-sourced app stylesheets embedded directly
      expect(html).toContain(tokensCss.trim());
      expect(html).toContain(themesCss.trim());
      expect(html).toContain(shadowBridgeCss.trim());

      // Light and dark token definitions from tokens.css & themes.css
      expect(html).toMatch(/:root\s*\{[\s\S]*--beread-text-primary:\s*#1f2225;/);
      expect(html).toMatch(/:root\s*\{[\s\S]*--beread-accent-primary:\s*#3a85f7;/);
      expect(html).toMatch(
        /\[data-color-mode=['"]dark['"]\]\s*\{[\s\S]*--beread-text-primary:\s*#e4e5e7;/
      );
      expect(html).toMatch(
        /\[data-color-mode=['"]dark['"]\]\s*\{[\s\S]*--beread-accent-primary:\s*#5296ff;/
      );
      expect(html).toContain('--beread-doc-text: var(--beread-text-primary);');
      expect(html).toContain('--beread-doc-link: #105592;');
      expect(html).toContain('--beread-doc-link: #79b8ff;');

      // HTML-block declarative Shadow DOM base styles from shadowBridge.css + print override
      const shadowMatch = html.match(
        /<template shadowrootmode="open"><style>([\s\S]*?)<\/style>/
      );
      expect(shadowMatch).not.toBeNull();
      const shadowCss = shadowMatch?.[1] ?? '';
      expect(shadowCss).toContain(':host {');
      expect(shadowCss).toContain(':where(.beread-html-root)');
      expect(shadowCss).toContain(
        '@media print { :where(.beread-html-root:has(table)) { overflow: visible; } }'
      );
    }
  });

  it('does not turn Setext underlines into headings in standalone HTML or rich clipboard exports while preserving ATX headings, <hr>, and frontmatter', async () => {
    const markdown = [
      '---',
      'title: Export Frontmatter',
      '---',
      '',
      '# ATX Title',
      '',
      '手机端：',
      '-',
      '',
      'Title',
      '===',
      '',
      '段落',
      '---',
      '',
      '## ATX Subtitle',
    ].join('\n');

    const standalone = await buildStandaloneHtmlDocument({
      title: 'No Setext Export',
      markdown,
      filePath: '/vault/doc.md',
      vaultPath: '/vault',
      colorMode: 'light',
    });

    const articleMatch = standalone.match(
      /<article class="beread-prose">([\s\S]*?)<\/article>/
    );
    expect(articleMatch).not.toBeNull();
    const exportRoot = document.createElement('div');
    exportRoot.innerHTML = articleMatch![1];

    expect(exportRoot.querySelector('dl.beread-export-frontmatter')).not.toBeNull();
    expect(
      Array.from(exportRoot.querySelectorAll('h1, h2, h3, h4, h5, h6')).map((el) => ({
        tag: el.tagName,
        text: el.textContent,
      }))
    ).toEqual([
      { tag: 'H1', text: 'ATX Title' },
      { tag: 'H2', text: 'ATX Subtitle' },
    ]);

    const exportParagraphs = Array.from(exportRoot.querySelectorAll('p'));
    expect(exportParagraphs).toHaveLength(3);
    expect(exportParagraphs[0].textContent).toContain('手机端：');
    expect(exportParagraphs[0].textContent).toContain('-');
    expect(exportParagraphs[1].textContent).toContain('Title');
    expect(exportParagraphs[1].textContent).toContain('===');
    expect(exportParagraphs[2].textContent).toBe('段落');
    expect(exportParagraphs[2].nextElementSibling?.tagName).toBe('HR');
    expect(exportRoot.querySelectorAll('hr')).toHaveLength(1);

    const richClip = await buildRichClipboardPayloadAsync(markdown);
    const clipRoot = document.createElement('div');
    clipRoot.innerHTML = richClip.html;
    expect(
      Array.from(clipRoot.querySelectorAll('h1, h2, h3, h4, h5, h6')).map((el) => ({
        tag: el.tagName,
        text: el.textContent,
      }))
    ).toEqual([
      { tag: 'H1', text: 'ATX Title' },
      { tag: 'H2', text: 'ATX Subtitle' },
    ]);
    const clipParagraphs = Array.from(clipRoot.querySelectorAll('p'));
    expect(clipParagraphs).toHaveLength(3);
    expect(clipParagraphs[2].textContent).toBe('段落');
    expect(clipParagraphs[2].nextElementSibling?.tagName).toBe('HR');
  });
});
