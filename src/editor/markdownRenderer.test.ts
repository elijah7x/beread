import { afterEach, describe, expect, it, vi } from 'vitest';
import DOMPurify from 'dompurify';
import type { TreeNode } from '../types';
import {
  collectVaultMarkdownCandidates,
  createHeadingSlugger,
  decodeFileUrlToPosixPath,
  findWikilinksInLine,
  isRelativeMarkdownLink,
  parseWikilinkInner,
  resolveDecodedMarkdownPath,
  resolveRelativeMarkdownLink,
  resolveWikilinkTarget,
  slugifyHeading,
  stripInlineMarkdownForSlug,
} from '../utils/markdownLink';
import {
  collectMarkdownFootnoteRefs,
  createMarkdownProseChunkRenderer,
  extractMarkdownFootnotes,
  extractMarkdownReferences,
  hasRawHtmlOrUnsafeUrl,
  highlightCodeBlockElement,
  highlightCodeBlockElementAsync,
  isSafeMarkdownUrl,
  normalizeAiFileLinkDestinations,
  numberFootnoteRefs,
  renderMarkdownFootnoteSection,
  renderMarkdownProse,
  sanitizeMarkdownHtml,
  stripLeadingFrontmatter,
  type RenderMarkdownProseChunksOptions,
  type RenderMarkdownProseOptions,
} from './markdownRenderer';
import hljs, {
  ensureHljsLanguage,
  highlightCodeHtmlCached,
  normalizeHljsLanguage,
  preloadHighlightLanguages,
} from './hljs';
import { classifyMediaKind, parseMediaEmbedMeta } from './richMedia';

function renderMarkdownProseChunks(
  markdown: string,
  options?: RenderMarkdownProseOptions,
  chunkOptions?: RenderMarkdownProseChunksOptions
): string[] {
  const renderer = createMarkdownProseChunkRenderer(
    markdown,
    options,
    chunkOptions
  );
  const chunks: string[] = [];
  for (let i = 0; i < renderer.chunkCount; i++) {
    const { html } = renderer.renderChunk(i);
    if (html.length > 0) {
      chunks.push(html);
    }
  }
  return chunks;
}

function normalizeHtml(html: string): string {
  return html.replace(/\s+/g, '');
}

function parseTopLevelBlocks(html: string): HTMLElement[] {
  const container = document.createElement('div');
  container.innerHTML = html;
  return Array.from(container.children).filter(
    (el): el is HTMLElement => el instanceof HTMLElement
  );
}

describe('renderMarkdownProseChunks', () => {
  const richDocumentWithFrontmatter = [
    '---',
    'title: "Progressive Rendering Spec"',
    'beread_width: wide',
    'tags: [perf, markdown]',
    '---',
    '',
    '# Progressive Rendering Overview',
    '',
    'See the [BeRead guide][guide-ref] and the [architecture note][arch-note] for background.',
    '',
    '![Architecture Diagram][arch-img]',
    '',
    '1. First ordered item',
    '2. Second ordered item',
    '3. Third ordered item',
    '',
    '> [!NOTE]',
    '> Callout note with **strong text** and a [reference link][guide-ref].',
    '',
    '> [!WARNING]',
    '> Warning callout spanning',
    '> two wrapped lines.',
    '',
    '| Stage | Budget | Status |',
    '| :--- | ---: | :---: |',
    '| Parse | 20ms | OK |',
    '| Paint | 120ms | OK |',
    '',
    '```ts',
    'export function greet(name: string): string {',
    '  return `Hello, ${name} <world>`;',
    '}',
    '```',
    '',
    '---',
    '',
    '4. Fourth ordered item in a new list',
    '5. Fifth ordered item continuing numbering',
    '',
    '    const indented = 42;',
    '',
    '- [x] Completed task item',
    '- [ ] Pending task item',
    '',
    'Closing paragraph referencing [external docs][ext-ref].',
    '',
    '[guide-ref]: ./docs/guide.md',
    '[arch-note]: https://example.com/beread/arch "Architecture"',
    '[arch-img]: assets/architecture.png "Diagram"',
    '[ext-ref]: https://example.com/beread/docs',
  ].join('\n');

  it('produces HTML equivalent to renderMarkdownProse across various chunk sizes', () => {
    const resolveAssetUrl = (rawSrc: string) => `asset://localhost/local/${rawSrc}`;
    const fullHtml = renderMarkdownProse(richDocumentWithFrontmatter, {
      resolveAssetUrl,
    });
    const fullBlocks = parseTopLevelBlocks(fullHtml);

    for (const maxBlocksPerChunk of [1, 2, 3, 5, 100]) {
      const chunks = renderMarkdownProseChunks(
        richDocumentWithFrontmatter,
        { resolveAssetUrl },
        { maxBlocksPerChunk }
      );

      if (maxBlocksPerChunk < fullBlocks.length) {
        expect(chunks.length).toBeGreaterThan(1);
      } else {
        expect(chunks).toHaveLength(1);
      }

      const joined = chunks.join('');
      expect(normalizeHtml(joined)).toBe(normalizeHtml(fullHtml));

      const chunkBlocks = chunks.flatMap((chunk) => parseTopLevelBlocks(chunk));
      expect(chunkBlocks).toHaveLength(fullBlocks.length);

      chunkBlocks.forEach((block, idx) => {
        const expected = fullBlocks[idx];
        expect(block.tagName).toBe(expected.tagName);
        expect(block.getAttribute('data-bk-start')).toBe(
          expected.getAttribute('data-bk-start')
        );
        expect(block.getAttribute('data-bk-end')).toBe(
          expected.getAttribute('data-bk-end')
        );
      });
    }
  });

  it('resolves reference-style links and images when definitions appear in later chunks', () => {
    const md = [
      'Paragraph 1 links to [Home][home] and [Local Guide][local].',
      '',
      'Paragraph 2 embeds ![Diagram][diagram].',
      '',
      'Paragraph 3 filler.',
      '',
      'Paragraph 4 filler.',
      '',
      '[home]: https://example.com/home "Home Page"',
      '[local]: ./notes/guide.md',
      '[diagram]: images/flow.svg "Flow"',
    ].join('\n');

    const resolveAssetUrl = (src: string) => `asset://localhost/vault/${src}`;
    const chunks = renderMarkdownProseChunks(
      md,
      { resolveAssetUrl },
      { maxBlocksPerChunk: 1 }
    );

    expect(chunks).toHaveLength(4);

    const chunk0 = document.createElement('div');
    chunk0.innerHTML = chunks[0];
    const links = chunk0.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute('href')).toBe('https://example.com/home');
    expect(links[0].getAttribute('title')).toBe('Home Page');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(links[1].getAttribute('data-beread-md-link')).toBe('./notes/guide.md');

    const chunk1 = document.createElement('div');
    chunk1.innerHTML = chunks[1];
    const img = chunk1.querySelector('img');
    expect(img?.getAttribute('src')).toBe('asset://localhost/vault/images/flow.svg');
    expect(img?.getAttribute('alt')).toBe('Diagram');

    const fullHtml = renderMarkdownProse(md, { resolveAssetUrl });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(fullHtml));
  });

  it('preserves ordered list structure and start numbering across chunks', () => {
    const md = [
      '1. Alpha',
      '2. Beta',
      '3. Gamma',
      '',
      'Intervening paragraph.',
      '',
      '4. Delta',
      '5. Epsilon',
    ].join('\n');

    const chunks = renderMarkdownProseChunks(md, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(chunks).toHaveLength(3);

    // First ordered list stays intact as a single top-level block
    const firstChunk = document.createElement('div');
    firstChunk.innerHTML = chunks[0];
    const firstOl = firstChunk.querySelector('ol');
    expect(firstOl).not.toBeNull();
    expect(firstOl?.querySelectorAll('li')).toHaveLength(3);

    // Second ordered list in chunk 2 keeps its `start="4"` numbering
    const thirdChunk = document.createElement('div');
    thirdChunk.innerHTML = chunks[2];
    const secondOl = thirdChunk.querySelector('ol');
    expect(secondOl).not.toBeNull();
    expect(secondOl?.getAttribute('start')).toBe('4');
    expect(secondOl?.querySelectorAll('li')).toHaveLength(2);

    expect(normalizeHtml(chunks.join(''))).toBe(
      normalizeHtml(renderMarkdownProse(md))
    );
  });

  it('keeps callouts, tables, and code blocks intact at single-block chunk granularity', () => {
    const md = [
      '> [!TIP]',
      '> Useful tip content.',
      '',
      '> [!IMPORTANT]',
      '> Critical invariant note.',
      '',
      '| Key | Value |',
      '| --- | --- |',
      '| A | 1 |',
      '| B | 2 |',
      '',
      '```rust',
      'fn main() {',
      '    println!("hello");',
      '}',
      '```',
    ].join('\n');

    const chunks = renderMarkdownProseChunks(md, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(chunks).toHaveLength(4);

    // Callouts must not split between blockquote_open and injected title token
    const tipRoot = document.createElement('div');
    tipRoot.innerHTML = chunks[0];
    const tipQuote = tipRoot.querySelector('blockquote[data-callout="tip"]');
    expect(tipQuote).not.toBeNull();
    expect(tipQuote?.querySelector('.beread-callout-title')?.textContent).toBe(
      'Tip'
    );

    const importantRoot = document.createElement('div');
    importantRoot.innerHTML = chunks[1];
    const importantQuote = importantRoot.querySelector(
      'blockquote[data-callout="important"]'
    );
    expect(importantQuote).not.toBeNull();
    expect(
      importantQuote?.querySelector('.beread-callout-title')?.textContent
    ).toBe('Important');

    const tableRoot = document.createElement('div');
    tableRoot.innerHTML = chunks[2];
    const tableWrap = tableRoot.querySelector('.beread-table-wrap');
    expect(tableWrap?.hasAttribute('data-bk-start')).toBe(true);
    expect(tableWrap?.hasAttribute('data-bk-end')).toBe(true);
    expect(tableWrap?.querySelector('table')).not.toBeNull();
    expect(tableRoot.querySelector('table')?.hasAttribute('data-bk-start')).toBe(
      false
    );

    const codeRoot = document.createElement('div');
    codeRoot.innerHTML = chunks[3];
    const codeBlock = codeRoot.querySelector('.beread-code-block');
    expect(codeBlock?.hasAttribute('data-bk-start')).toBe(true);
    expect(codeBlock?.hasAttribute('data-bk-end')).toBe(true);
    expect(codeBlock?.getAttribute('data-code-lang')).toBe('rust');
    expect(codeBlock?.querySelector('.beread-code-lang')?.textContent).toBe(
      'rust'
    );
    expect(
      codeBlock
        ?.querySelector('.beread-code-copy-btn')
        ?.getAttribute('data-beread-copy-code')
    ).toBe('true');
    const pre = codeBlock?.querySelector('pre');
    expect(pre?.querySelector('code')?.className).toContain('language-rust');

    expect(normalizeHtml(chunks.join(''))).toBe(
      normalizeHtml(renderMarkdownProse(md))
    );
  });

  it('applies exact frontmatter line offsets with BOM and CRLF', () => {
    const md = [
      '\uFEFF---',
      'title: "Offset Check"',
      'author: "BeRead"',
      '---',
      '',
      '# Heading on line 5 (0-based)',
      '',
      'Paragraph on line 7 (0-based)',
    ].join('\r\n');

    const chunks = renderMarkdownProseChunks(
      md,
      { stripFrontmatter: true },
      { maxBlocksPerChunk: 1 }
    );
    expect(chunks).toHaveLength(2);

    const h1 = parseTopLevelBlocks(chunks[0])[0];
    const p = parseTopLevelBlocks(chunks[1])[0];
    expect(h1.tagName).toBe('H1');
    expect(h1.getAttribute('data-bk-start')).toBe('5');
    expect(h1.getAttribute('data-bk-end')).toBe('6');
    expect(p.tagName).toBe('P');
    expect(p.getAttribute('data-bk-start')).toBe('7');
    expect(p.getAttribute('data-bk-end')).toBe('8');

    expect(normalizeHtml(chunks.join(''))).toBe(
      normalizeHtml(renderMarkdownProse(md, { stripFrontmatter: true }))
    );
  });

  it('returns empty array for blank or frontmatter-only input', () => {
    expect(renderMarkdownProseChunks('')).toEqual([]);
    expect(renderMarkdownProseChunks('   \n\n  ')).toEqual([]);
    expect(renderMarkdownProseChunks('---\ntitle: Empty\n---\n')).toEqual([]);
  });

  it('supports deferred highlight.js rendering and safe on-demand highlighting', () => {
    const md = [
      'Intro paragraph.',
      '',
      '```ts',
      'const x: number = 1;',
      'const html = "<script>alert(1)</script>";',
      '```',
    ].join('\n');

    const deferredChunks = renderMarkdownProseChunks(
      md,
      { deferCodeHighlight: true },
      { maxBlocksPerChunk: 1 }
    );
    expect(deferredChunks).toHaveLength(2);

    const wrapper = document.createElement('div');
    wrapper.innerHTML = deferredChunks[1];
    const pre = wrapper.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre?.getAttribute('data-hljs-lang')).toBe('ts');
    expect(pre?.querySelector('.hljs-keyword')).toBeNull();
    expect(pre?.querySelector('script')).toBeNull();

    // Now highlight on demand and confirm parity with synchronous highlighting
    expect(highlightCodeBlockElement(pre!)).toBe(true);
    expect(pre?.hasAttribute('data-hljs-lang')).toBe(false);
    expect(pre?.querySelector('.hljs-keyword')).not.toBeNull();
    expect(pre?.querySelector('script')).toBeNull();

    const syncHtml = renderMarkdownProse(md);
    const syncWrapper = document.createElement('div');
    syncWrapper.innerHTML = syncHtml;
    const syncCode = syncWrapper.querySelector('pre code');
    const deferredCode = pre?.querySelector('code');
    expect(normalizeHtml(deferredCode?.innerHTML ?? '')).toBe(
      normalizeHtml(syncCode?.innerHTML ?? '')
    );
  });

  it('marks lazy highlight.js languages with data-hljs-lang and highlights them via highlightCodeBlockElementAsync', async () => {
    const md = [
      '```python',
      'def greet(name: str) -> str:',
      '    return f"Hello <script>{name}</script>"',
      '```',
      '',
      '```toml',
      '[package]',
      'name = "beread"',
      '```',
    ].join('\n');

    const deferredChunks = renderMarkdownProseChunks(
      md,
      { deferCodeHighlight: true },
      { maxBlocksPerChunk: 1 }
    );
    expect(deferredChunks).toHaveLength(2);

    const pyWrapper = document.createElement('div');
    pyWrapper.innerHTML = deferredChunks[0];
    const pyPre = pyWrapper.querySelector('pre');
    expect(pyPre).not.toBeNull();
    expect(pyPre?.getAttribute('data-hljs-lang')).toBe('python');
    expect(pyPre?.querySelector('.hljs-keyword')).toBeNull();
    expect(pyPre?.querySelector('script')).toBeNull();

    expect(await highlightCodeBlockElementAsync(pyPre!)).toBe(true);
    expect(pyPre?.hasAttribute('data-hljs-lang')).toBe(false);
    expect(pyPre?.querySelector('.hljs-keyword')).not.toBeNull();
    expect(pyPre?.querySelector('script')).toBeNull();
    // Subsequent calls are no-ops once highlighted
    expect(await highlightCodeBlockElementAsync(pyPre!)).toBe(false);

    const tomlWrapper = document.createElement('div');
    tomlWrapper.innerHTML = deferredChunks[1];
    const tomlPre = tomlWrapper.querySelector('pre');
    expect(tomlPre).not.toBeNull();
    expect(tomlPre?.getAttribute('data-hljs-lang')).toBe('toml');
    expect(await highlightCodeBlockElementAsync(tomlPre!)).toBe(true);
    expect(tomlPre?.hasAttribute('data-hljs-lang')).toBe(false);
    expect(tomlPre?.querySelector('.hljs-section, .hljs-attr, .hljs-string')).not.toBeNull();
  });

  it('matches chunk renderer incremental output with renderMarkdownProseChunks', () => {
    const renderer = createMarkdownProseChunkRenderer(
      richDocumentWithFrontmatter,
      { stripFrontmatter: true },
      { maxBlocksPerChunk: 2 }
    );
    expect(renderer.chunkCount).toBeGreaterThan(1);
    expect(renderer.totalBlocks).toBeGreaterThan(renderer.chunkCount);

    const collected: string[] = [];
    let summedBlocks = 0;
    for (let i = 0; i < renderer.chunkCount; i++) {
      const desc = renderer.renderChunk(i);
      expect(desc.blockCount).toBe(renderer.getChunkBlockCount(i));
      summedBlocks += desc.blockCount;
      if (desc.html) {
        collected.push(desc.html);
      }
    }
    expect(summedBlocks).toBe(renderer.totalBlocks);
    expect(collected).toEqual(
      renderMarkdownProseChunks(
        richDocumentWithFrontmatter,
        { stripFrontmatter: true },
        { maxBlocksPerChunk: 2 }
      )
    );
  });
});

describe('foldable nested list markup', () => {
  it('marks nested unordered and ordered list parents with beread-li-foldable and accurate data-child-count', () => {
    const md = [
      '- Parent unordered',
      '  - Child U1',
      '  - Child U2',
      '  - Child U3',
      '- Leaf unordered',
      '',
      '1. Parent ordered',
      '   1. Child O1',
      '   2. Child O2',
      '2. Leaf ordered',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    const topUlItems = Array.from(root.querySelectorAll(':scope > ul > li'));
    expect(topUlItems).toHaveLength(2);
    expect(topUlItems[0].classList.contains('beread-li-foldable')).toBe(true);
    expect(topUlItems[0].getAttribute('data-child-count')).toBe('3');
    expect(topUlItems[1].classList.contains('beread-li-foldable')).toBe(false);
    expect(topUlItems[1].hasAttribute('data-child-count')).toBe(false);

    const topOlItems = Array.from(root.querySelectorAll(':scope > ol > li'));
    expect(topOlItems).toHaveLength(2);
    expect(topOlItems[0].classList.contains('beread-li-foldable')).toBe(true);
    expect(topOlItems[0].getAttribute('data-child-count')).toBe('2');
    expect(topOlItems[1].classList.contains('beread-li-foldable')).toBe(false);
    expect(topOlItems[1].hasAttribute('data-child-count')).toBe(false);
  });

  it('does not mark leaf list items without nested sub-lists', () => {
    const md = [
      '- Simple item A',
      '- Simple item B',
      '- [x] Task leaf item',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    const items = Array.from(root.querySelectorAll('li'));
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(item.classList.contains('beread-li-foldable')).toBe(false);
      expect(item.hasAttribute('data-child-count')).toBe(false);
    }
  });

  it('annotates 3-level nested lists with per-level direct child counts and survives sanitization', () => {
    const md = [
      '- Level 1 parent',
      '  - Level 2 parent',
      '    - Level 3 A',
      '    - Level 3 B',
      '    - Level 3 C',
      '  - Level 2 leaf',
      '  1. Mixed direct ordered child',
      '- Level 1 leaf',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    const level1Items = Array.from(root.querySelectorAll(':scope > ul > li'));
    expect(level1Items).toHaveLength(2);

    // Level 1 parent has 2 direct ul children + 1 direct ol child = 3 direct children
    const level1Parent = level1Items[0];
    expect(level1Parent.classList.contains('beread-li-foldable')).toBe(true);
    expect(level1Parent.getAttribute('data-child-count')).toBe('3');
    expect(level1Items[1].classList.contains('beread-li-foldable')).toBe(false);

    // Level 2 parent has 3 direct level-3 children
    const level2UlItems = Array.from(
      level1Parent.querySelectorAll(':scope > ul > li')
    );
    expect(level2UlItems).toHaveLength(2);
    const level2Parent = level2UlItems[0];
    expect(level2Parent.classList.contains('beread-li-foldable')).toBe(true);
    expect(level2Parent.getAttribute('data-child-count')).toBe('3');
    expect(level2UlItems[1].classList.contains('beread-li-foldable')).toBe(
      false
    );

    // Level 3 items are leaves
    const level3Items = Array.from(
      level2Parent.querySelectorAll(':scope > ul > li')
    );
    expect(level3Items).toHaveLength(3);
    for (const leaf of level3Items) {
      expect(leaf.classList.contains('beread-li-foldable')).toBe(false);
      expect(leaf.hasAttribute('data-child-count')).toBe(false);
    }

    // Also verify chunked rendering preserves the exact foldable attributes
    const chunks = renderMarkdownProseChunks(md, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });
});

describe('rich read-only markdown rendering upgrades', () => {
  it('stamps unique CJK-safe heading id anchors with -1/-2 deduplication', () => {
    expect(slugifyHeading('Hello, World! 2026')).toBe('hello-world-2026');
    expect(slugifyHeading('第一章：架构设计 & 性能')).toBe('第一章架构设计-性能');

    const md = [
      '# 架构设计',
      '',
      '## 架构设计',
      '',
      '### 架构设计',
      '',
      '## API Overview',
      '',
      '### API Overview',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    const headings = Array.from(root.querySelectorAll('h1, h2, h3'));
    expect(headings.map((h) => h.id)).toEqual([
      '架构设计',
      '架构设计-1',
      '架构设计-2',
      'api-overview',
      'api-overview-1',
    ]);

    const chunks = renderMarkdownProseChunks(md, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('renders all 19 callout types, custom titles, and foldable headers', () => {
    const types = [
      'NOTE',
      'TIP',
      'WARNING',
      'IMPORTANT',
      'CAUTION',
      'INFO',
      'TODO',
      'ABSTRACT',
      'SUMMARY',
      'SUCCESS',
      'CHECK',
      'QUESTION',
      'HELP',
      'FAILURE',
      'DANGER',
      'ERROR',
      'BUG',
      'EXAMPLE',
      'QUOTE',
    ];

    const md = types
      .map((type, idx) => `> [!${idx % 2 === 0 ? type : type.toLowerCase()}]\n> Body ${idx}`)
      .join('\n\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);
    const callouts = Array.from(root.querySelectorAll('blockquote[data-callout]'));
    expect(callouts).toHaveLength(19);
    expect(callouts.map((el) => el.getAttribute('data-callout'))).toEqual(
      types.map((t) => t.toLowerCase())
    );

    // Custom title + foldable collapsed (-) and expanded (+)
    const foldableMd = [
      '> [!NOTE] Custom Note Title',
      '> Body line stays in paragraph.',
      '',
      '> [!WARNING]- Collapsed Details',
      '> Hidden until expanded.',
      '',
      '> [!TIP]+ Expanded By Default',
      '> Visible right away.',
    ].join('\n');

    const foldRoot = document.createElement('div');
    foldRoot.innerHTML = renderMarkdownProse(foldableMd);
    const blocks = Array.from(
      foldRoot.querySelectorAll('blockquote[data-callout]')
    );
    expect(blocks).toHaveLength(3);

    expect(blocks[0].querySelector('.beread-callout-title')?.textContent).toBe(
      'Custom Note Title'
    );
    expect(blocks[0].querySelector('p')?.textContent).toBe(
      'Body line stays in paragraph.'
    );
    expect(blocks[0].hasAttribute('data-callout-foldable')).toBe(false);

    expect(blocks[1].getAttribute('data-callout-foldable')).toBe('true');
    expect(blocks[1].getAttribute('data-callout-collapsed')).toBe('true');
    const collapsedTitle = blocks[1].querySelector('.beread-callout-title');
    expect(collapsedTitle?.textContent).toBe('Collapsed Details');
    expect(collapsedTitle?.getAttribute('role')).toBe('button');

    expect(blocks[2].getAttribute('data-callout-foldable')).toBe('true');
    expect(blocks[2].getAttribute('data-callout-collapsed')).toBe('false');
    expect(blocks[2].querySelector('.beread-callout-title')?.textContent).toBe(
      'Expanded By Default'
    );
  });

  it('renders mermaid and math/latex fences as pending diagram/math blocks with line spans', () => {
    const md = [
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
      '',
      '```math',
      '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
      '```',
      '',
      '```latex',
      'E = mc^2',
      '```',
    ].join('\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const mermaid = root.querySelector('.beread-mermaid-block');
    expect(mermaid).not.toBeNull();
    expect(mermaid?.classList.contains('beread-mermaid-pending')).toBe(true);
    expect(mermaid?.getAttribute('data-bk-start')).toBe('0');
    expect(mermaid?.getAttribute('data-bk-end')).toBe('4');
    const decodedMermaid = decodeURIComponent(
      mermaid?.getAttribute('data-mermaid-src') ?? ''
    );
    expect(decodedMermaid).toContain('graph TD');
    expect(decodedMermaid).toContain('A --> B');
    expect(mermaid?.querySelector('pre.beread-mermaid-fallback code')?.textContent).toContain(
      'A --> B'
    );

    const mathBlocks = Array.from(root.querySelectorAll('.beread-math-block'));
    expect(mathBlocks).toHaveLength(2);
    expect(mathBlocks[0].classList.contains('beread-math-pending')).toBe(true);
    expect(mathBlocks[0].getAttribute('data-math-src')).toBe(
      '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}'
    );
    expect(mathBlocks[0].getAttribute('data-bk-start')).toBe('5');
    expect(mathBlocks[1].getAttribute('data-math-src')).toBe('E = mc^2');
  });

  it('allows safe inline HTML, rewrites relative html img src, strips comments, and blocks XSS', () => {
    const md = [
      'Press <kbd>⌘</kbd>+<kbd>K</kbd> for <mark>quick</mark> <u>underlined</u> <sup>2</sup> <sub>0</sub> <abbr title="HyperText">HTML</abbr>.',
      '',
      '<!-- standalone hidden comment -->',
      '',
      '<details open><summary>More info</summary>Inline <!-- hidden --> <img src="assets/demo.png" alt="Demo" width="120"></details>',
      '',
      '<script>window.__xss = 1;</script><iframe src="https://evil.example"></iframe><style>body{display:none}</style><form action="/steal"><input type="text"></form><img src="x" onerror="alert(1)"><a href="javascript:alert(1)" onclick="alert(2)">bad link</a>',
    ].join('\n');

    const html = renderMarkdownProse(md, {
      resolveAssetUrl: (src) => `asset://localhost/vault/${src}`,
    });
    const root = document.createElement('div');
    root.innerHTML = html;

    // Safe inline HTML preserved
    expect(root.querySelectorAll('kbd')).toHaveLength(2);
    expect(root.querySelector('mark')?.textContent).toBe('quick');
    expect(root.querySelector('u')?.textContent).toBe('underlined');
    expect(root.querySelector('sup')?.textContent).toBe('2');
    expect(root.querySelector('sub')?.textContent).toBe('0');
    expect(root.querySelector('abbr')?.getAttribute('title')).toBe('HyperText');
    expect(root.querySelector('details')?.hasAttribute('open')).toBe(true);
    expect(root.querySelector('summary')?.textContent).toBe('More info');

    // Relative <img src> rewritten via resolveAssetUrl
    const demoImg = root.querySelector('img[alt="Demo"]');
    expect(demoImg?.getAttribute('src')).toBe('asset://localhost/vault/assets/demo.png');
    expect(demoImg?.getAttribute('width')).toBe('120');

    // HTML comments never leak into output
    expect(html).not.toContain('standalone hidden comment');
    expect(html).not.toContain('<!--');

    // Dangerous tags, handlers, and javascript: URIs strictly stripped
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('iframe')).toBeNull();
    expect(root.querySelector('object')).toBeNull();
    expect(root.querySelector('embed')).toBeNull();
    expect(root.querySelector('style')).toBeNull();
    expect(root.querySelector('form')).toBeNull();
    expect(html).not.toContain('window.__xss');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('javascript:');

    const badLink = Array.from(root.querySelectorAll('a')).find(
      (a) => a.textContent === 'bad link'
    );
    expect(badLink?.hasAttribute('href')).toBe(false);

    // Direct sanitizeMarkdownHtml check
    const sanitized = sanitizeMarkdownHtml(
      '<div onclick="alert(1)" style="color:red"><script>evil()</script><kbd>Esc</kbd></div>'
    );
    expect(sanitized).toContain('<kbd>Esc</kbd>');
    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('style=');
    expect(sanitized).not.toContain('<script');
  });

  it('renders footnotes with multi-line definitions and back-links without swallowing as link refs', () => {
    const md = [
      'First claim[^1] and second claim[^detail] and repeat[^1].',
      '',
      '[^1]: Primary source with **emphasis**.',
      '[^detail]: Multi-line explanation',
      '    continued on the next line.',
      '',
      '    Second paragraph inside footnote.',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    const refs = Array.from(root.querySelectorAll('sup.beread-footnote-ref a'));
    expect(refs).toHaveLength(3);
    expect(refs[0].getAttribute('href')).toBe('#fn-1');
    expect(refs[0].getAttribute('id')).toBe('fnref-1');
    expect(refs[1].getAttribute('href')).toBe('#fn-detail');
    expect(refs[1].getAttribute('id')).toBe('fnref-detail');
    expect(refs[2].getAttribute('href')).toBe('#fn-1');
    expect(refs[2].getAttribute('id')).toBe('fnref-1-2');

    const section = root.querySelector('section.beread-footnotes');
    expect(section).not.toBeNull();
    const items = Array.from(section?.querySelectorAll('ol > li') ?? []);
    expect(items).toHaveLength(2);
    expect(items[0].id).toBe('fn-1');
    expect(items[0].querySelector('strong')?.textContent).toBe('emphasis');
    expect(items[0].querySelectorAll('a.beread-footnote-backref')).toHaveLength(2);
    expect(items[1].id).toBe('fn-detail');
    expect(items[1].querySelectorAll('p')).toHaveLength(2);
    expect(
      items[1].querySelector('a.beread-footnote-backref')?.getAttribute('href')
    ).toBe('#fnref-detail');

    const chunks = renderMarkdownProseChunks(md, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('renders ==highlight== inline marks without breaking === or spacing', () => {
    const md = 'This is ==highlighted **bold**== and a == b and === stays plain.';
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const marks = Array.from(root.querySelectorAll('mark.beread-mark'));
    expect(marks).toHaveLength(1);
    expect(marks[0].textContent).toBe('highlighted bold');
    expect(marks[0].querySelector('strong')?.textContent).toBe('bold');
    expect(root.textContent).toContain('a == b');
  });

  it('renders inline $...$ and block $$...$$ math while ignoring currency values', () => {
    const md = [
      'Price is $5 and $10 (or $5+$10), while energy is $E = mc^2$ and $x$.',
      '',
      '$$',
      '\\int_0^1 x^2 dx = \\frac{1}{3}',
      '$$',
      '',
      '$$ a^2 + b^2 = c^2 $$',
    ].join('\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const inlineMaths = Array.from(
      root.querySelectorAll('.beread-math-inline.beread-math-pending')
    );
    expect(inlineMaths).toHaveLength(2);
    expect(inlineMaths[0].getAttribute('data-math-src')).toBe('E = mc^2');
    expect(inlineMaths[0].getAttribute('data-math-display')).toBe('false');
    expect(inlineMaths[1].getAttribute('data-math-src')).toBe('x');
    expect(root.querySelector('p')?.textContent).toContain('$5 and $10');

    const blockMaths = Array.from(
      root.querySelectorAll('.beread-math-block.beread-math-pending')
    );
    expect(blockMaths).toHaveLength(2);
    expect(blockMaths[0].getAttribute('data-math-src')).toBe(
      '\\int_0^1 x^2 dx = \\frac{1}{3}'
    );
    expect(blockMaths[0].getAttribute('data-math-display')).toBe('true');
    expect(blockMaths[0].hasAttribute('data-bk-start')).toBe(true);
    expect(blockMaths[1].getAttribute('data-math-src')).toBe('a^2 + b^2 = c^2');
  });

  it('adds is-checked class on checked task list items while keeping checkboxes disabled', () => {
    const md = ['- [x] Done task', '- [ ] Open task'].join('\n');
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const items = Array.from(root.querySelectorAll('li.task-list-item'));
    expect(items).toHaveLength(2);
    expect(items[0].classList.contains('is-checked')).toBe(true);
    expect(items[1].classList.contains('is-checked')).toBe(false);

    const inputs = Array.from(
      root.querySelectorAll('input.beread-task-checkbox')
    ) as HTMLInputElement[];
    expect(inputs).toHaveLength(2);
    expect(inputs[0].checked).toBe(true);
    expect(inputs[0].disabled).toBe(true);
    expect(inputs[1].checked).toBe(false);
    expect(inputs[1].disabled).toBe(true);
  });

  it('inserts empty non-text .beread-li-bullet spans on unordered list items only', () => {
    const md = [
      '- Top bullet parent',
      '  - Nested bullet child',
      '    - Deep bullet leaf',
      '  1. Ordered child inside bullet',
      '     - Bullet inside ordered child',
      '- [x] Checked task parent',
      '  - Bullet child under task',
      '- [ ] Pending task leaf',
      '',
      '1. Top ordered item',
      '2. Second ordered item',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    // Regular <ul> items (non-task) get an empty leading .beread-li-bullet span
    const ulItems = Array.from(root.querySelectorAll('ul > li'));
    expect(ulItems.length).toBeGreaterThan(0);
    for (const li of ulItems) {
      const directBullets = Array.from(
        li.querySelectorAll(':scope > span.beread-li-bullet')
      );
      if (li.classList.contains('task-list-item')) {
        expect(directBullets).toHaveLength(0);
        expect(li.classList.contains('beread-li-custom-bullet')).toBe(false);
      } else {
        expect(directBullets).toHaveLength(1);
        expect(li.classList.contains('beread-li-custom-bullet')).toBe(true);
        expect(li.firstElementChild).toBe(directBullets[0]);
        expect(directBullets[0].getAttribute('aria-hidden')).toBe('true');
        expect(directBullets[0].innerHTML).toBe('');
        expect(directBullets[0].textContent).toBe('');
      }
    }

    // Raw HTML <ul><li> items keep native list markers (no custom bullet class/span)
    const rawHtmlRoot = document.createElement('div');
    rawHtmlRoot.innerHTML = renderMarkdownProse('<ul><li>Raw HTML item</li></ul>');
    const rawLi = rawHtmlRoot.querySelector('ul > li');
    expect(rawLi).not.toBeNull();
    expect(rawLi!.classList.contains('beread-li-custom-bullet')).toBe(false);
    expect(rawLi!.querySelector(':scope > span.beread-li-bullet')).toBeNull();

    // Footnote containing an unordered list does not receive duplicate .beread-li-bullet spans
    const fnRoot = document.createElement('div');
    fnRoot.innerHTML = renderMarkdownProse('See note[^1].\n\n[^1]:\n    - Footnote bullet');
    const fnLi = fnRoot.querySelector('.beread-footnotes ul > li');
    expect(fnLi).not.toBeNull();
    expect(fnLi!.querySelectorAll(':scope > span.beread-li-bullet')).toHaveLength(1);

    // Ordered list items never get .beread-li-bullet
    const olItems = Array.from(root.querySelectorAll('ol > li'));
    expect(olItems).toHaveLength(3);
    for (const li of olItems) {
      expect(li.querySelectorAll(':scope > span.beread-li-bullet')).toHaveLength(0);
    }

    // Foldable annotations remain intact on both regular and task parents
    const topUlItems = Array.from(root.querySelectorAll(':scope > ul > li'));
    expect(topUlItems[0].classList.contains('beread-li-foldable')).toBe(true);
    expect(topUlItems[0].getAttribute('data-child-count')).toBe('2');
    expect(topUlItems[1].classList.contains('task-list-item')).toBe(true);
    expect(topUlItems[1].classList.contains('beread-li-foldable')).toBe(true);
    expect(topUlItems[1].getAttribute('data-child-count')).toBe('1');
    expect(topUlItems[2].classList.contains('beread-li-foldable')).toBe(false);

    // Chunked rendering stays byte-equivalent
    const chunks = renderMarkdownProseChunks(md, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });
});

describe('wikilink rendering and resolution', () => {
  it('renders [[Note]], [[folder/Note|Alias]], [[Note#Section|Custom]], and [[#Local Heading]], promotes standalone note embeds to E3 cards, and keeps image embeds as <img>', () => {
    const md = [
      'Links: [[Note]], [[folder/Note|Alias]], [[Note#Section|Custom]], [[#Local Heading]], inline ![[Embedded Note]], and media ![[diagram.png]].',
      '',
      '![[Standalone Note#Overview|Overview Card]]',
      '',
      'Escaped \\[[Literal]] and \\![[NotEmbed]] and `[[InCode]]` remain literal.',
    ].join('\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const links = Array.from(root.querySelectorAll('a.beread-wikilink'));
    expect(links).toHaveLength(4);

    expect(links[0].getAttribute('href')).toBe('#wikilink');
    expect(links[0].getAttribute('data-wikilink-target')).toBe('Note');
    expect(links[0].getAttribute('data-wikilink-heading')).toBe('');
    expect(links[0].textContent).toBe('Note');

    expect(links[1].getAttribute('data-wikilink-target')).toBe('folder/Note');
    expect(links[1].getAttribute('data-wikilink-heading')).toBe('');
    expect(links[1].textContent).toBe('Alias');

    expect(links[2].getAttribute('data-wikilink-target')).toBe('Note');
    expect(links[2].getAttribute('data-wikilink-heading')).toBe('Section');
    expect(links[2].textContent).toBe('Custom');

    expect(links[3].getAttribute('data-wikilink-target')).toBe('');
    expect(links[3].getAttribute('data-wikilink-heading')).toBe('Local Heading');
    expect(links[3].textContent).toBe('#Local Heading');

    // Note embeds render as V2 E3 .beread-embed-card (never legacy a.beread-wikilink.is-note-embed)
    expect(root.querySelectorAll('a.beread-wikilink.is-note-embed')).toHaveLength(0);

    const cards = Array.from(root.querySelectorAll('.beread-embed-card'));
    expect(cards).toHaveLength(2);

    // Inline note embed card
    const inlineCard = cards[0];
    expect(inlineCard.getAttribute('data-embed-target')).toBe('Embedded Note');
    expect(inlineCard.getAttribute('data-embed-heading')).toBe('');
    expect(inlineCard.getAttribute('data-embed-alias')).toBe('');
    expect(inlineCard.querySelector('.beread-embed-header')).not.toBeNull();
    expect(inlineCard.querySelector('.beread-embed-title')?.textContent).toBe(
      'Embedded Note'
    );
    const inlineOpenBtn = inlineCard.querySelector('.beread-embed-open-btn');
    expect(inlineOpenBtn?.getAttribute('data-wikilink-target')).toBe('Embedded Note');
    expect(inlineOpenBtn?.getAttribute('data-wikilink-heading')).toBe('');
    expect(inlineCard.querySelector('.beread-embed-body')).not.toBeNull();

    // Standalone note embed card promoted to top-level block with line spans
    const standaloneCard = cards[1];
    expect(standaloneCard.parentElement).toBe(root);
    expect(standaloneCard.getAttribute('data-embed-target')).toBe('Standalone Note');
    expect(standaloneCard.getAttribute('data-embed-heading')).toBe('Overview');
    expect(standaloneCard.getAttribute('data-embed-alias')).toBe('Overview Card');
    expect(standaloneCard.getAttribute('data-bk-start')).toBe('2');
    expect(standaloneCard.getAttribute('data-bk-end')).toBe('3');
    expect(standaloneCard.querySelector('.beread-embed-header')).not.toBeNull();
    expect(standaloneCard.querySelector('.beread-embed-title')?.textContent).toBe(
      'Overview Card'
    );
    expect(standaloneCard.querySelector('.beread-embed-heading')?.textContent).toBe(
      '#Overview'
    );
    const standaloneOpenBtn = standaloneCard.querySelector('.beread-embed-open-btn');
    expect(standaloneOpenBtn?.getAttribute('data-wikilink-target')).toBe(
      'Standalone Note'
    );
    expect(standaloneOpenBtn?.getAttribute('data-wikilink-heading')).toBe('Overview');
    expect(standaloneCard.querySelector('.beread-embed-body')).not.toBeNull();

    // Media image embeds continue to render as <img> (not .beread-embed-card)
    const mediaImg = root.querySelector('img.beread-wikilink-image');
    expect(mediaImg).not.toBeNull();
    expect(mediaImg?.getAttribute('src')).toBe('diagram.png');
    expect(mediaImg?.getAttribute('alt')).toBe('diagram.png');

    // Escaped syntax and inline code remain literal
    const escapedP = Array.from(root.querySelectorAll('p')).find((p) =>
      p.textContent?.includes('Escaped')
    );
    expect(escapedP).toBeDefined();
    expect(escapedP?.querySelectorAll('a.beread-wikilink')).toHaveLength(0);
    expect(escapedP?.querySelectorAll('.beread-embed-card')).toHaveLength(0);
    expect(escapedP?.textContent).toContain('[[Literal]]');
    expect(escapedP?.textContent).toContain('![[NotEmbed]]');
    expect(escapedP?.querySelector('code')?.textContent).toBe('[[InCode]]');

    // Standalone ![[Embedded Note]] block promotion avoids <p><div> nesting and preserves chunk parity
    const promotedMd = 'Before\n\n![[Embedded Note]]\n\nAfter';
    const promotedHtml = renderMarkdownProse(promotedMd);
    const topBlocks = parseTopLevelBlocks(promotedHtml);
    expect(topBlocks.map((el) => el.tagName)).toEqual(['P', 'DIV', 'P']);
    expect(topBlocks[1].className).toBe('beread-embed-card');
    expect(topBlocks[1].getAttribute('data-embed-target')).toBe('Embedded Note');
    expect(topBlocks[1].getAttribute('data-bk-start')).toBe('2');
    expect(topBlocks[1].getAttribute('data-bk-end')).toBe('3');
    const promotedChunks = renderMarkdownProseChunks(promotedMd, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(promotedChunks).toHaveLength(3);
    expect(normalizeHtml(promotedChunks.join(''))).toBe(normalizeHtml(promotedHtml));
  });

  it('renders [[Note\\|Alias]] inside Markdown tables without breaking table cells', () => {
    const md = [
      '| Reference | Notes |',
      '| --- | --- |',
      '| [[Note\\|Alias]] | Works inside cell |',
    ].join('\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const cells = Array.from(root.querySelectorAll('tbody td'));
    expect(cells).toHaveLength(2);
    const link = cells[0].querySelector('a.beread-wikilink');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('data-wikilink-target')).toBe('Note');
    expect(link?.getAttribute('data-wikilink-heading')).toBe('');
    expect(link?.textContent).toBe('Alias');
    expect(cells[1].textContent).toBe('Works inside cell');
  });

  it('renders ![[pic.png|320]] as an asset-resolved image with numeric width attribute', () => {
    const md = 'Diagram: ![[pic.png|320]] and ![[assets/hero.webp|Hero Banner]]';
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md, {
      resolveAssetUrl: (src) => `asset://localhost/vault/${src}`,
    });

    const imgs = Array.from(root.querySelectorAll('img'));
    expect(imgs).toHaveLength(2);

    expect(imgs[0].getAttribute('src')).toBe('asset://localhost/vault/pic.png');
    expect(imgs[0].getAttribute('width')).toBe('320');
    expect(imgs[0].getAttribute('alt')).toBe('pic.png');
    expect(imgs[0].getAttribute('loading')).toBe('lazy');
    expect(imgs[0].getAttribute('decoding')).toBe('async');

    expect(imgs[1].getAttribute('src')).toBe('asset://localhost/vault/assets/hero.webp');
    expect(imgs[1].hasAttribute('width')).toBe(false);
    expect(imgs[1].getAttribute('alt')).toBe('Hero Banner');
    expect(imgs[1].getAttribute('loading')).toBe('lazy');
    expect(imgs[1].getAttribute('decoding')).toBe('async');

    // Standard Markdown images also preserve loading="lazy" and decoding="async"
    const mdImgRoot = document.createElement('div');
    mdImgRoot.innerHTML = renderMarkdownProse('![Chart](assets/chart.png)', {
      resolveAssetUrl: (src) => `asset://localhost/vault/${src}`,
    });
    const mdImg = mdImgRoot.querySelector('img');
    expect(mdImg?.getAttribute('loading')).toBe('lazy');
    expect(mdImg?.getAttribute('decoding')).toBe('async');
  });

  it('parses, scans, resolves, and collects vault wikilink targets accurately', () => {
    expect(parseWikilinkInner('')).toBeNull();
    expect(parseWikilinkInner('a\nb')).toBeNull();
    expect(parseWikilinkInner('a[[b')).toBeNull();
    expect(parseWikilinkInner('Note\\|Alias')).toEqual({
      raw: '[[Note\\|Alias]]',
      target: 'Note',
      heading: '',
      alias: 'Alias',
      displayText: 'Alias',
      isEmbed: false,
    });

    const line =
      'See `[[ignored]]` \\[[esc]] \\![[esc2]] [[Note#Sec]] and ![[img.png|200]]';
    const found = findWikilinksInLine(line);
    expect(found).toHaveLength(2);
    expect(line.slice(found[0].from, found[0].to)).toBe('[[Note#Sec]]');
    expect(found[0].displayText).toBe('Note#Sec');
    expect(line.slice(found[1].from, found[1].to)).toBe('![[img.png|200]]');
    expect(found[1].isEmbed).toBe(true);

    const vaultPath = '/vault';
    const tree: TreeNode[] = [
      { name: 'Root.md', path: '/vault/Root.md', isDir: false, isMarkdown: true },
      {
        name: 'docs',
        path: '/vault/docs',
        isDir: true,
        children: [
          {
            name: 'Guide.md',
            path: '/vault/docs/Guide.md',
            isDir: false,
            isMarkdown: true,
          },
          {
            name: 'Note.md',
            path: '/vault/docs/Note.md',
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
            name: 'Note.md',
            path: '/vault/archive/Note.md',
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
      {
        name: 'pic.png',
        path: '/vault/pic.png',
        isDir: false,
        isMarkdown: false,
      },
    ];

    // Local heading resolves to active file
    expect(
      resolveWikilinkTarget('', 'Overview', tree, '/vault/docs/Guide.md', vaultPath)
    ).toEqual({
      path: '/vault/docs/Guide.md',
      headingSlug: 'overview',
      exists: true,
      suggestedCreateRelPath: '',
    });

    // Basename tie-breaking prefers same directory as active file
    expect(
      resolveWikilinkTarget('Note', '', tree, '/vault/docs/Guide.md', vaultPath)
    ).toEqual({
      path: '/vault/docs/Note.md',
      headingSlug: '',
      exists: true,
      suggestedCreateRelPath: '',
    });

    // Explicit non-markdown extension matches asset
    expect(
      resolveWikilinkTarget('pic.png', '', tree, '/vault/docs/Guide.md', vaultPath)
    ).toEqual({
      path: '/vault/pic.png',
      headingSlug: '',
      exists: true,
      suggestedCreateRelPath: '',
    });

    // Unresolved note suggests relative path in active file's folder
    expect(
      resolveWikilinkTarget(
        'Missing Idea',
        'Top',
        tree,
        '/vault/docs/Guide.md',
        vaultPath
      )
    ).toEqual({
      path: null,
      headingSlug: 'top',
      exists: false,
      suggestedCreateRelPath: 'docs/Missing Idea.md',
    });

    const candidates = collectVaultMarkdownCandidates(tree, vaultPath);
    expect(candidates.map((c) => c.relPath)).toEqual([
      'Root.md',
      'docs/Guide.md',
      'archive/Note.md',
      'docs/Note.md',
    ]);
    // Duplicate basenames disambiguated in candidate.name
    expect(candidates.find((c) => c.relPath === 'Root.md')?.name).toBe('Root');
    expect(candidates.find((c) => c.relPath === 'docs/Note.md')?.name).toBe(
      'docs/Note'
    );
  });
});

describe('DOMPurify fast path & XSS security invariants', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('strictly validates safe URL allowlist and rejects unsafe schemes, control chars, and SVG/HTML data URIs', () => {
    // Allowed URLs
    expect(isSafeMarkdownUrl('#section-1')).toBe(true);
    expect(isSafeMarkdownUrl('/docs/readme.md')).toBe(true);
    expect(isSafeMarkdownUrl('./notes/guide.md#sec:1')).toBe(true);
    expect(isSafeMarkdownUrl('../assets/pic.png')).toBe(true);
    expect(isSafeMarkdownUrl('assets/dir/file:2.png')).toBe(true);
    expect(isSafeMarkdownUrl('README.md')).toBe(true);
    expect(isSafeMarkdownUrl('http://example.com/a')).toBe(true);
    expect(isSafeMarkdownUrl('https://example.com/a?x=1#y')).toBe(true);
    expect(isSafeMarkdownUrl('mailto:user@example.com')).toBe(true);
    expect(isSafeMarkdownUrl('tel:+1-555-0100')).toBe(true);
    expect(isSafeMarkdownUrl('asset://localhost/vault/pic.png')).toBe(false);
    expect(isSafeMarkdownUrl('asset://localhost/vault/pic.png', true)).toBe(true);
    expect(isSafeMarkdownUrl('file:///Users/demo/Vault/note.md')).toBe(true);
    expect(isSafeMarkdownUrl('file://localhost/Users/demo/Vault/note.md')).toBe(true);

    // Data image URIs allowed only when allowDataImage is true and strictly raster base64
    expect(isSafeMarkdownUrl('data:image/png;base64,iVBORw0KGgo=', true)).toBe(true);
    expect(isSafeMarkdownUrl('data:image/jpeg;base64,/9j/4AAQ=', true)).toBe(true);
    expect(isSafeMarkdownUrl('data:image/jpg;base64,/9j/4AAQ=', true)).toBe(true);
    expect(isSafeMarkdownUrl('data:image/gif;base64,R0lGODlh', true)).toBe(true);
    expect(isSafeMarkdownUrl('data:image/webp;base64,UklGRg==', true)).toBe(true);
    expect(isSafeMarkdownUrl('data:image/avif;base64,AAAA', true)).toBe(true);
    expect(isSafeMarkdownUrl('data:image/png;base64,iVBORw0KGgo=', false)).toBe(false);

    // Strictly rejected URLs
    expect(isSafeMarkdownUrl('')).toBe(false);
    expect(isSafeMarkdownUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMarkdownUrl('JAVASCRIPT:alert(1)')).toBe(false);
    expect(isSafeMarkdownUrl('java\tscript:alert(1)')).toBe(false);
    expect(isSafeMarkdownUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeMarkdownUrl('data:text/html,<script>alert(1)</script>', true)).toBe(false);
    expect(
      isSafeMarkdownUrl(
        'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
        true
      )
    ).toBe(false);
    expect(isSafeMarkdownUrl('file://remote.example/share/bad.md')).toBe(false);
    expect(isSafeMarkdownUrl('//evil.example/script.js')).toBe(false);
    expect(isSafeMarkdownUrl('/\\evil.example/script.js')).toBe(false);
    expect(isSafeMarkdownUrl('foo:bar/baz.md')).toBe(false);
    expect(isSafeMarkdownUrl(' https://example.com')).toBe(false);
    expect(isSafeMarkdownUrl('https://example.com\nfoo')).toBe(false);
  });

  it('skips redundant DOMPurify.sanitize for pure Markdown with safe URLs while preserving identical safe output', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');
    const safeMd = [
      '# Pure Markdown Title',
      '',
      'Paragraph with **bold**, *italic*, `<code>` and [external](https://example.com), [mail](mailto:hi@example.com), [tel](tel:+123), [anchor](#pure-markdown-title), [rel](./other.md).',
      '',
      '![Safe Local](assets/demo.png)',
      '![Safe Data](data:image/png;base64,iVBORw0KGgo=)',
      '![[assets/embed.webp|240]]',
      '',
      '```html',
      '<script>alert("escaped in code fence")</script>',
      '```',
    ].join('\n');

    const html = renderMarkdownProse(safeMd, {
      resolveAssetUrl: (rawSrc) => `asset://localhost/vault/${rawSrc}`,
    });

    expect(sanitizeSpy).not.toHaveBeenCalled();

    const root = document.createElement('div');
    root.innerHTML = html;
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('pre code')?.textContent).toContain(
      '<script>alert("escaped in code fence")</script>'
    );
    const imgs = Array.from(root.querySelectorAll('img'));
    expect(imgs).toHaveLength(3);
    expect(imgs[0].getAttribute('src')).toBe('asset://localhost/vault/assets/demo.png');
    expect(imgs[1].getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(imgs[2].getAttribute('src')).toBe('asset://localhost/vault/assets/embed.webp');
  });

  it('always runs full DOMPurify.sanitize and blocks XSS for <script>, <img onerror>, javascript:, vbscript:, data:text/html, and SVG data URIs', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');

    // 1. Raw <script> block & inline
    const scriptHtml = renderMarkdownProse(
      'Before\n\n<script>alert(1)</script>\n\nInline <script>alert(2)</script> after'
    );
    expect(sanitizeSpy).toHaveBeenCalled();
    const scriptRoot = document.createElement('div');
    scriptRoot.innerHTML = scriptHtml;
    expect(scriptRoot.querySelector('script')).toBeNull();
    expect(scriptHtml).not.toContain('<script');
    expect(scriptHtml).not.toContain('alert(1)');
    expect(scriptHtml).not.toContain('alert(2)');
    expect(scriptHtml).toBe(sanitizeMarkdownHtml(scriptHtml));

    // 2. <img src=x onerror=alert(1)>
    sanitizeSpy.mockClear();
    const imgXssHtml = renderMarkdownProse('Look: <img src=x onerror=alert(1)>');
    expect(sanitizeSpy).toHaveBeenCalled();
    const imgXssRoot = document.createElement('div');
    imgXssRoot.innerHTML = imgXssHtml;
    const xssImg = imgXssRoot.querySelector('img');
    expect(xssImg).not.toBeNull();
    expect(xssImg?.hasAttribute('onerror')).toBe(false);
    expect(imgXssHtml).not.toContain('onerror');
    expect(imgXssHtml).toBe(sanitizeMarkdownHtml(imgXssHtml));

    // 3. [click](javascript:alert(1))
    sanitizeSpy.mockClear();
    const jsLinkHtml = renderMarkdownProse('[click](javascript:alert(1))');
    const jsLinkRoot = document.createElement('div');
    jsLinkRoot.innerHTML = jsLinkHtml;
    for (const a of Array.from(jsLinkRoot.querySelectorAll('a'))) {
      expect((a.getAttribute('href') ?? '').toLowerCase()).not.toContain('javascript:');
    }
    expect(jsLinkRoot.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(jsLinkHtml.trim()).toBe(sanitizeMarkdownHtml(jsLinkHtml).trim());

    // 4. [click](vbscript:msgbox(1))
    sanitizeSpy.mockClear();
    const vbsLinkHtml = renderMarkdownProse('[click](vbscript:msgbox(1))');
    const vbsLinkRoot = document.createElement('div');
    vbsLinkRoot.innerHTML = vbsLinkHtml;
    for (const a of Array.from(vbsLinkRoot.querySelectorAll('a'))) {
      expect((a.getAttribute('href') ?? '').toLowerCase()).not.toContain('vbscript:');
    }
    expect(vbsLinkHtml.trim()).toBe(sanitizeMarkdownHtml(vbsLinkHtml).trim());

    // 5. [click](data:text/html,<script>alert(1)</script>)
    sanitizeSpy.mockClear();
    const dataHtmlLink = renderMarkdownProse(
      '[click](data:text/html,<script>alert(1)</script>)'
    );
    expect(sanitizeSpy).toHaveBeenCalled();
    const dataHtmlRoot = document.createElement('div');
    dataHtmlRoot.innerHTML = dataHtmlLink;
    expect(dataHtmlRoot.querySelector('script')).toBeNull();
    expect(dataHtmlRoot.querySelector('a[href^="data:"]')).toBeNull();
    expect(dataHtmlLink).not.toContain('<script');
    expect(dataHtmlLink).not.toContain('alert(1)');
    expect(dataHtmlLink.trim()).toBe(sanitizeMarkdownHtml(dataHtmlLink).trim());

    // 6. SVG data URI image must not bypass sanitization
    sanitizeSpy.mockClear();
    const svgDataHtml = renderMarkdownProse(
      '![bad](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+)'
    );
    const svgRoot = document.createElement('div');
    svgRoot.innerHTML = svgDataHtml;
    expect(svgRoot.querySelector('img[src*="svg"]')).toBeNull();
    expect(svgDataHtml.trim()).toBe(sanitizeMarkdownHtml(svgDataHtml).trim());
  });

  it('preserves safe inline HTML (<kbd>, <details>) via full DOMPurify pass and enforces allowlist on resolved asset URLs', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');

    // Inline HTML tags <kbd> and <details> always go through DOMPurify and render identically
    const inlineHtmlMd =
      'Shortcut <kbd>⌘</kbd>+<kbd>P</kbd>\n\n<details open><summary>Notes</summary>Hidden text</details>';
    const inlineHtml = renderMarkdownProse(inlineHtmlMd);
    expect(sanitizeSpy).toHaveBeenCalled();
    const root = document.createElement('div');
    root.innerHTML = inlineHtml;
    expect(root.querySelectorAll('kbd')).toHaveLength(2);
    expect(root.querySelector('details')?.hasAttribute('open')).toBe(true);
    expect(root.querySelector('summary')?.textContent).toBe('Notes');
    expect(inlineHtml).toBe(sanitizeMarkdownHtml(inlineHtml));

    // Unsafe resolved asset URL on markdown image triggers DOMPurify and is stripped
    sanitizeSpy.mockClear();
    const unsafeImgHtml = renderMarkdownProse('![Pic](assets/pic.png)', {
      resolveAssetUrl: () => 'javascript:alert(1)',
    });
    expect(sanitizeSpy).toHaveBeenCalled();
    const unsafeImgRoot = document.createElement('div');
    unsafeImgRoot.innerHTML = unsafeImgHtml;
    expect(unsafeImgRoot.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(unsafeImgHtml).not.toContain('javascript:');

    // Unsafe resolved asset URL on wikilink image embed triggers DOMPurify and is stripped
    sanitizeSpy.mockClear();
    const unsafeEmbedHtml = renderMarkdownProse('![[assets/pic.png]]', {
      resolveAssetUrl: () => 'javascript:alert(1)',
    });
    expect(sanitizeSpy).toHaveBeenCalled();
    const unsafeEmbedRoot = document.createElement('div');
    unsafeEmbedRoot.innerHTML = unsafeEmbedHtml;
    expect(unsafeEmbedRoot.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(unsafeEmbedHtml).not.toContain('javascript:');

    // Chunked rendering only runs DOMPurify on chunks containing raw HTML
    sanitizeSpy.mockClear();
    const mixedChunks = renderMarkdownProseChunks(
      'Safe chunk paragraph.\n\nPress <kbd>Esc</kbd>.\n\nAnother safe paragraph.',
      undefined,
      { maxBlocksPerChunk: 1 }
    );
    expect(mixedChunks).toHaveLength(3);
    expect(sanitizeSpy).toHaveBeenCalledTimes(1);
    expect(mixedChunks[1]).toContain('<kbd>Esc</kbd>');

    // Direct token-stream inspection check
    expect(hasRawHtmlOrUnsafeUrl([])).toBe(false);
  });

  it('normalizes NFC slugs, strips inline markdown for slugs, and shares headingSlugger across slices', () => {
    expect(stripInlineMarkdownForSlug('**Bold** `code` [Link](https://a.com) ![Alt](a.png) [[Path/Note|Alias]] [[Target]] <em>HTML</em>')).toBe(
      'Bold code Link Alt Alias Target HTML'
    );
    expect(slugifyHeading('cafe\u0301')).toBe(slugifyHeading('caf\u00e9'));
    expect(slugifyHeading('cafe\u0301')).toBe('caf\u00e9');

    const sharedSlugger = createHeadingSlugger();
    const slice1 = renderMarkdownProse('## 总结\n\n第一段', {
      headingSlugger: sharedSlugger,
    });
    const slice2 = renderMarkdownProse('## 总结\n\n第二段', {
      headingSlugger: sharedSlugger,
    });

    const root1 = document.createElement('div');
    root1.innerHTML = slice1;
    const root2 = document.createElement('div');
    root2.innerHTML = slice2;
    expect(root1.querySelector('h2')?.id).toBe('总结');
    expect(root2.querySelector('h2')?.id).toBe('总结-1');
  });

  it('wraps task item inline tokens in .beread-task-label without leaking checked state to nested child lists', () => {
    const md = [
      '- [x] Completed **parent**',
      '  - Nested child item',
      '- [ ] Open item',
    ].join('\n');
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const taskItems = Array.from(root.querySelectorAll('li.task-list-item'));
    expect(taskItems).toHaveLength(2);

    const checkedCheckbox = taskItems[0].querySelector(
      'input.beread-task-checkbox'
    ) as HTMLInputElement | null;
    expect(checkedCheckbox?.checked).toBe(true);
    expect(checkedCheckbox?.disabled).toBe(true);

    const checkedLabel = taskItems[0].querySelector(
      ':scope > span.beread-task-label, :scope > p > span.beread-task-label'
    );
    expect(checkedLabel?.classList.contains('is-checked')).toBe(true);
    expect(checkedLabel?.textContent).toBe('Completed parent');

    const nestedLi = taskItems[0].querySelector('ul > li');
    expect(nestedLi?.textContent?.trim()).toBe('Nested child item');
    expect(nestedLi?.closest('.beread-task-label')).toBeNull();

    const openLabel = taskItems[1].querySelector(
      ':scope > span.beread-task-label, :scope > p > span.beread-task-label'
    );
    expect(openLabel?.classList.contains('is-checked')).toBe(false);
    expect(openLabel?.textContent).toBe('Open item');
  });

  it('adds beread-align-* classes on th/td so table alignment survives DOMPurify style stripping', () => {
    const md = [
      '| Left | Center | Right |',
      '| :--- | :---: | ---: |',
      '| <kbd>A</kbd> | B | C |',
    ].join('\n');
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const headers = Array.from(root.querySelectorAll('thead th'));
    expect(headers[0]?.classList.contains('beread-align-left')).toBe(true);
    expect(headers[1]?.classList.contains('beread-align-center')).toBe(true);
    expect(headers[2]?.classList.contains('beread-align-right')).toBe(true);

    const cells = Array.from(root.querySelectorAll('tbody td'));
    expect(cells[0]?.classList.contains('beread-align-left')).toBe(true);
    expect(cells[1]?.classList.contains('beread-align-center')).toBe(true);
    expect(cells[2]?.classList.contains('beread-align-right')).toBe(true);
  });

  it('renders callout 14px SVG icon with .beread-callout-title-main and distinguishes default vs custom title casing', () => {
    const md = [
      '> [!NOTE]',
      '> Default title body with <kbd>Esc</kbd>',
      '',
      '> [!TIP] macOS API',
      '> Custom title body',
    ].join('\n');
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const titles = Array.from(root.querySelectorAll('.beread-callout-title'));
    expect(titles).toHaveLength(2);

    const defaultMain = titles[0].querySelector('.beread-callout-title-main');
    const defaultSvg = defaultMain?.querySelector('svg.beread-callout-icon');
    const defaultLabel = defaultMain?.querySelector('.beread-callout-label');
    expect(defaultSvg?.getAttribute('width')).toBe('14');
    expect(defaultSvg?.getAttribute('height')).toBe('14');
    expect(defaultLabel?.classList.contains('is-default-title')).toBe(true);
    expect(defaultLabel?.textContent).toBe('Note');

    const customMain = titles[1].querySelector('.beread-callout-title-main');
    const customLabel = customMain?.querySelector('.beread-callout-label');
    expect(customMain?.querySelector('svg.beread-callout-icon')).not.toBeNull();
    expect(customLabel?.classList.contains('is-default-title')).toBe(false);
    expect(customLabel?.textContent).toBe('macOS API');
  });

  it('supports resolveWikilinkAsset across folders, vault-root / paths, and .mdx relative links', () => {
    expect(isRelativeMarkdownLink('guide.mdx')).toBe(true);
    expect(isRelativeMarkdownLink('/docs/guide.mdx#intro')).toBe(true);
    expect(isRelativeMarkdownLink('//evil.example/guide.md')).toBe(false);

    const md = [
      '![[diagram.png]]',
      '![Root Img](/assets/banner.png)',
      '[MDX Doc](/docs/page.mdx#api)',
    ].join('\n\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md, {
      resolveAssetUrl: (src) => `asset://localhost/vault${src.startsWith('/') ? '' : '/'}${src}`,
      resolveWikilinkAsset: (target) =>
        target === 'diagram.png' ? 'asset://localhost/vault/assets/diagram.png' : target,
    });

    const imgs = Array.from(root.querySelectorAll('img'));
    expect(imgs[0]?.getAttribute('src')).toBe('asset://localhost/vault/assets/diagram.png');
    expect(imgs[1]?.getAttribute('src')).toBe('asset://localhost/vault/assets/banner.png');

    const link = root.querySelector('a[data-beread-md-link]');
    expect(link?.getAttribute('data-beread-md-link')).toBe('/docs/page.mdx#api');
  });

  it('renders Markdown tables inside clean .beread-table-wrap without <colgroup>, breakout classes, or inline style, preserving fast-path, alignment classes, and chunk parity', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');
    const md = [
      '| Key | Value |',
      '| --- | --- |',
      '| Theme | Light |',
      '| Font | 16px |',
      '',
      '| 阶段 | 核心目标与交付内容 | 关键风险与阻塞项 |',
      '| --- | --- | --- |',
      '| 硬件与 PRD 收口 | 完成机身结构冻结、传感器选型与核心交互 PRD 评审，输出可打样 BOM 清单。 | 供应链交期波动可能导致 EVT 样品延期 1-2 周，需要提前锁定备选方案。 |',
      '| 软件联调 | 打通端侧状态机、语音唤醒链路与桌面端实时同步协议，覆盖核心异常恢复路径。 | 音频前端降噪模型在低功耗档位下识别率仍需实测验证。 |',
      '',
      '| 模块 | 负责人与团队 | 当前进展说明 | 关键依赖项 | 目标里程碑 | 性能预算指标 | 上线验收状态 | 补充备注说明 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 音频引擎 | 端侧语音与信号处理小组 | 完成降噪管线移植与低功耗回声消除验证 | 依赖固件 DSP 驱动版本升级到 2.4 | 2026-12-20 前冻结主干分支 | 端到端唤醒延迟控制在 180ms 以内 | 等待真机连续 72 小时稳定性复测 | 需要同步更新硬件校准参数 |',
    ].join('\n');

    const html = renderMarkdownProse(md);
    // Pure unaligned Markdown tables must NOT emit style attributes or force DOMPurify slow path
    expect(sanitizeSpy).not.toHaveBeenCalled();
    expect(html).not.toContain('style="');

    const root = document.createElement('div');
    root.innerHTML = html;
    const wraps = Array.from(root.querySelectorAll('.beread-table-wrap'));
    expect(wraps).toHaveLength(3);

    for (const wrap of wraps) {
      expect(wrap.className).toBe('beread-table-wrap');
      expect(wrap.hasAttribute('data-bk-start')).toBe(true);
      expect(wrap.hasAttribute('data-bk-end')).toBe(true);
      expect(wrap.hasAttribute('data-table-mode')).toBe(false);
      expect(wrap.hasAttribute('data-table-cols')).toBe(false);
      expect(wrap.hasAttribute('style')).toBe(false);

      const table = wrap.querySelector(':scope > table');
      expect(table).not.toBeNull();
      expect(table?.hasAttribute('style')).toBe(false);
      expect(table?.querySelector('colgroup')).toBeNull();
      expect(table?.querySelector('col')).toBeNull();
    }

    // Chunked rendering must match full rendering identically
    const chunks = renderMarkdownProseChunks(md, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(chunks).toHaveLength(3);
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));

    // Aligned Markdown table preserves beread-align-* classes and chunk parity without <colgroup>
    const alignedMd = [
      '| Stage | Budget | Status |',
      '| :--- | ---: | :---: |',
      '| Parse | 20ms | OK |',
    ].join('\n');
    const alignedHtml = renderMarkdownProse(alignedMd);
    const alignedRoot = document.createElement('div');
    alignedRoot.innerHTML = alignedHtml;
    const alignedWrap = alignedRoot.querySelector('.beread-table-wrap');
    expect(alignedWrap?.className).toBe('beread-table-wrap');
    expect(alignedWrap?.querySelector('colgroup')).toBeNull();
    const ths = Array.from(alignedRoot.querySelectorAll('thead th'));
    const tds = Array.from(alignedRoot.querySelectorAll('tbody td'));
    expect(ths.map((el) => el.className)).toEqual([
      'beread-align-left',
      'beread-align-right',
      'beread-align-center',
    ]);
    expect(tds.map((el) => el.className)).toEqual([
      'beread-align-left',
      'beread-align-right',
      'beread-align-center',
    ]);
    const alignedChunks = renderMarkdownProseChunks(alignedMd, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(normalizeHtml(alignedChunks.join(''))).toBe(normalizeHtml(alignedHtml));
  });

  it('keeps raw HTML <colgroup>/<col> compatibility in DOMPurify while stripping style and unused T3 table attributes', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');
    const md = [
      '| Shortcut | Description |',
      '| :--- | ---: |',
      '| <kbd>⌘K</kbd> | Open command palette quickly |',
    ].join('\n');

    const html = renderMarkdownProse(md);
    expect(sanitizeSpy).toHaveBeenCalled();
    expect(html).not.toContain('style=');

    const root = document.createElement('div');
    root.innerHTML = html;
    const wrap = root.querySelector('.beread-table-wrap');
    expect(wrap?.className).toBe('beread-table-wrap');
    expect(wrap?.hasAttribute('data-table-mode')).toBe(false);
    expect(wrap?.hasAttribute('data-table-cols')).toBe(false);
    expect(root.querySelector('table > colgroup')).toBeNull();
    expect(root.querySelector('kbd')?.textContent).toBe('⌘K');
    expect(root.querySelector('thead th:first-child')?.classList.contains('beread-align-left')).toBe(true);
    expect(root.querySelector('thead th:last-child')?.classList.contains('beread-align-right')).toBe(true);

    // Direct DOMPurify check: retains raw HTML <colgroup>/<col width> while stripping style and T3 data-table-*/data-col-* attrs
    const sanitized = sanitizeMarkdownHtml(
      '<div class="beread-table-wrap" data-table-mode="fit" data-table-cols="1" style="background:red"><table style="width:999px"><colgroup><col width="40%" style="width:10px" data-col-natural-px="144" data-col-min-px="108" data-col-non-empty="1"></colgroup><tbody><tr><td>Cell</td></tr></tbody></table></div>'
    );
    expect(sanitized).not.toContain('style=');
    const sanRoot = document.createElement('div');
    sanRoot.innerHTML = sanitized;
    const sanWrap = sanRoot.querySelector('.beread-table-wrap');
    expect(sanWrap?.hasAttribute('data-table-mode')).toBe(false);
    expect(sanWrap?.hasAttribute('data-table-cols')).toBe(false);
    const sanCol = sanRoot.querySelector('table > colgroup > col');
    expect(sanCol).not.toBeNull();
    expect(sanCol?.getAttribute('width')).toBe('40%');
    expect(sanCol?.hasAttribute('data-col-natural-px')).toBe(false);
    expect(sanCol?.hasAttribute('data-col-min-px')).toBe(false);
    expect(sanCol?.hasAttribute('data-col-non-empty')).toBe(false);
  });
});

describe('V2 Markdown renderer capabilities', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wraps Markdown tables in .beread-table-frame > .beread-table-wrap > table with sibling .beread-table-xbar track and thumb', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');
    const md = [
      '| Column | Metric | Notes |',
      '| --- | ---: | --- |',
      '| Parser | 12ms | Fast path |',
      '| Render | 18ms | Chunked |',
    ].join('\n');

    const html = renderMarkdownProse(md);
    expect(sanitizeSpy).not.toHaveBeenCalled();

    const root = document.createElement('div');
    root.innerHTML = html;

    const frame = root.querySelector(':scope > .beread-table-frame');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('data-overflow')).toBe('false');
    expect(frame?.getAttribute('data-can-scroll-left')).toBe('false');
    expect(frame?.getAttribute('data-can-scroll-right')).toBe('false');
    expect(frame?.getAttribute('data-bk-start')).toBe('0');
    expect(frame?.getAttribute('data-bk-end')).toBe('4');

    const wrap = frame?.querySelector(':scope > .beread-table-wrap');
    expect(wrap).not.toBeNull();
    expect(wrap?.getAttribute('data-bk-start')).toBe('0');
    expect(wrap?.getAttribute('data-bk-end')).toBe('4');
    expect(wrap?.querySelector(':scope > table')).not.toBeNull();
    expect(wrap?.querySelector(':scope > table')?.hasAttribute('data-bk-start')).toBe(
      false
    );

    const xbar = frame?.querySelector(':scope > .beread-table-xbar');
    expect(xbar).not.toBeNull();
    expect(xbar?.getAttribute('aria-hidden')).toBe('true');
    const track = xbar?.querySelector(':scope > .beread-table-xbar-track');
    expect(track).not.toBeNull();
    expect(track?.querySelector(':scope > .beread-table-xbar-thumb')).not.toBeNull();

    // DOMPurify slow path preserves frame data-* attributes and xbar structure
    const htmlTableMd = [
      '| Key | Action |',
      '| --- | --- |',
      '| <kbd>Tab</kbd> | Next cell |',
    ].join('\n');
    const sanitizedHtml = renderMarkdownProse(htmlTableMd);
    expect(sanitizeSpy).toHaveBeenCalled();
    const sanRoot = document.createElement('div');
    sanRoot.innerHTML = sanitizedHtml;
    const sanFrame = sanRoot.querySelector('.beread-table-frame');
    expect(sanFrame?.getAttribute('data-overflow')).toBe('false');
    expect(sanFrame?.getAttribute('data-can-scroll-left')).toBe('false');
    expect(sanFrame?.getAttribute('data-can-scroll-right')).toBe('false');
    expect(
      sanFrame?.querySelector('.beread-table-xbar > .beread-table-xbar-track > .beread-table-xbar-thumb')
    ).not.toBeNull();

    // Chunked rendering stays equivalent
    const chunks = renderMarkdownProseChunks(md, undefined, { maxBlocksPerChunk: 1 });
    expect(chunks).toHaveLength(1);
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('renders E2 hierarchical and priority tags while leaving numeric refs, headings, URL hashes, and code untouched', () => {
    const md = [
      '# Heading with #heading-tag and #p0',
      '',
      'Track #roadmap/v2/ui and #产品/体验 alongside priorities #p0 #P1 #p2 #p3.',
      '',
      'Ignore numeric #123, joined word#suffix, bare https://example.com/docs#section, [link](https://example.com/page#anchor), and `#not-a-tag`.',
      '',
      '```md',
      '#not-in-fence #p0',
      '```',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    // Heading must never contain .beread-tag spans
    const h1 = root.querySelector('h1');
    expect(h1?.querySelectorAll('.beread-tag')).toHaveLength(0);
    expect(h1?.textContent).toContain('#heading-tag');

    const tags = Array.from(root.querySelectorAll('.beread-tag'));
    expect(tags).toHaveLength(6);

    // Hierarchical Latin tag: #roadmap/v2/ui
    const nested = tags[0];
    expect(nested.getAttribute('data-tag')).toBe('roadmap/v2/ui');
    expect(nested.getAttribute('data-tag-priority')).toBe('');
    expect(nested.querySelector('.beread-tag-hash')?.textContent).toBe('#');
    expect(
      Array.from(nested.querySelectorAll('.beread-tag-parent')).map((el) => el.textContent)
    ).toEqual(['roadmap', 'v2']);
    expect(
      Array.from(nested.querySelectorAll('.beread-tag-sep')).map((el) => el.textContent)
    ).toEqual(['/', '/']);
    expect(nested.querySelector('.beread-tag-leaf')?.textContent).toBe('ui');

    // Hierarchical CJK tag: #产品/体验
    const cjkTag = tags[1];
    expect(cjkTag.getAttribute('data-tag')).toBe('产品/体验');
    expect(cjkTag.querySelector('.beread-tag-parent')?.textContent).toBe('产品');
    expect(cjkTag.querySelector('.beread-tag-leaf')?.textContent).toBe('体验');

    // Priority tags: #p0 .. #p3 (normalized lowercase in data-tag-priority)
    const priorityTags = tags.slice(2);
    expect(priorityTags.map((el) => el.getAttribute('data-tag-priority'))).toEqual([
      'p0',
      'p1',
      'p2',
      'p3',
    ]);
    expect(priorityTags.map((el) => el.querySelector('.beread-tag-leaf')?.textContent)).toEqual([
      'p0',
      'P1',
      'p2',
      'p3',
    ]);
    for (const pTag of priorityTags) {
      expect(pTag.querySelectorAll('.beread-tag-parent')).toHaveLength(0);
      expect(pTag.querySelectorAll('.beread-tag-sep')).toHaveLength(0);
    }

    // Negative assertions: numeric refs, word-joined #, URLs, and code stay untouched
    const ignoreP = root.querySelectorAll('p')[1];
    expect(ignoreP?.querySelectorAll('.beread-tag')).toHaveLength(0);
    expect(ignoreP?.textContent).toContain('#123');
    expect(ignoreP?.textContent).toContain('word#suffix');
    expect(ignoreP?.querySelector('code')?.textContent).toBe('#not-a-tag');
    const urlLinks = Array.from(ignoreP?.querySelectorAll('a') ?? []);
    expect(urlLinks).toHaveLength(2);
    expect(urlLinks[0].getAttribute('href')).toBe('https://example.com/docs#section');
    expect(urlLinks[1].getAttribute('href')).toBe('https://example.com/page#anchor');
    expect(root.querySelector('pre code')?.textContent).toContain('#not-in-fence #p0');

    // Survives DOMPurify when paired with safe inline HTML
    const mixedRoot = document.createElement('div');
    mixedRoot.innerHTML = renderMarkdownProse('Press <kbd>T</kbd> for #roadmap/v2 and #p0.');
    const mixedTags = Array.from(mixedRoot.querySelectorAll('.beread-tag'));
    expect(mixedTags).toHaveLength(2);
    expect(mixedTags[0].getAttribute('data-tag')).toBe('roadmap/v2');
    expect(mixedTags[1].getAttribute('data-tag-priority')).toBe('p0');
  });

  it('applies E3 isNoteResolved to mark missing wikilinks (.is-unresolved) and missing embed cards (.is-missing) while keeping resolved targets clean', () => {
    const md = [
      'Refs: [[ExistingDoc]], [[MissingDoc]], and [[#Local Section]].',
      '',
      '![[ExistingDoc]]',
      '',
      '![[MissingDoc]]',
      '',
      'Inline embed: ![[MissingDoc#Details|Missing Card]].',
    ].join('\n');

    const resolvedSet = new Set(['ExistingDoc']);
    const isNoteResolved = (target: string) => resolvedSet.has(target);

    const html = renderMarkdownProse(md, { isNoteResolved });
    const root = document.createElement('div');
    root.innerHTML = html;

    const links = Array.from(root.querySelectorAll('a.beread-wikilink'));
    expect(links).toHaveLength(3);
    expect(links[0].getAttribute('data-wikilink-target')).toBe('ExistingDoc');
    expect(links[0].classList.contains('is-unresolved')).toBe(false);
    expect(links[1].getAttribute('data-wikilink-target')).toBe('MissingDoc');
    expect(links[1].classList.contains('is-unresolved')).toBe(true);
    expect(links[2].getAttribute('data-wikilink-target')).toBe('');
    expect(links[2].classList.contains('is-unresolved')).toBe(false);

    const cards = Array.from(root.querySelectorAll('.beread-embed-card'));
    expect(cards).toHaveLength(3);
    expect(cards[0].getAttribute('data-embed-target')).toBe('ExistingDoc');
    expect(cards[0].classList.contains('is-missing')).toBe(false);

    expect(cards[1].getAttribute('data-embed-target')).toBe('MissingDoc');
    expect(cards[1].classList.contains('is-missing')).toBe(true);
    expect(cards[1].querySelector('.beread-embed-title')?.textContent).toBe('MissingDoc');
    expect(cards[1].querySelector('.beread-embed-open-btn')).not.toBeNull();
    expect(cards[1].querySelector('.beread-embed-body')).not.toBeNull();

    expect(cards[2].getAttribute('data-embed-target')).toBe('MissingDoc');
    expect(cards[2].classList.contains('is-missing')).toBe(true);
    expect(cards[2].querySelector('.beread-embed-title')?.textContent).toBe('Missing Card');
    expect(cards[2].querySelector('.beread-embed-heading')?.textContent).toBe('#Details');

    // Without isNoteResolved option, links and cards remain unmarked
    const defaultRoot = document.createElement('div');
    defaultRoot.innerHTML = renderMarkdownProse(md);
    expect(defaultRoot.querySelectorAll('.is-unresolved')).toHaveLength(0);
    expect(defaultRoot.querySelectorAll('.is-missing')).toHaveLength(0);

    // Chunked rendering preserves resolution classes identically
    const chunks = renderMarkdownProseChunks(md, { isNoteResolved }, { maxBlocksPerChunk: 1 });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('renders E4 dictionary lists (<dl><dt><dd>) and enhances <abbr title> with .beread-abbr and data-tooltip', () => {
    const md = [
      'Latency',
      ': Time from request to first byte.',
      '  Measured in milliseconds.',
      ': Perceived **responsiveness** budget.',
      '',
      'Throughput',
      ': Sustained operations per second with `batch=16`.',
      '',
      'Standards: <abbr title="Cascading Style Sheets">CSS</abbr>, <abbr class="glossary" title=\'Web Content Accessibility Guidelines\'>WCAG</abbr>, and <abbr>Plain</abbr>.',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    const dl = root.querySelector('dl');
    expect(dl).not.toBeNull();
    expect(dl?.getAttribute('data-bk-start')).toBe('0');
    expect(dl?.getAttribute('data-bk-end')).toBe('7');

    const dts = Array.from(dl?.querySelectorAll('dt') ?? []);
    expect(dts.map((el) => el.textContent)).toEqual(['Latency', 'Throughput']);

    const dds = Array.from(dl?.querySelectorAll('dd') ?? []);
    expect(dds).toHaveLength(3);
    expect(dds[0].textContent).toContain('Time from request to first byte.');
    expect(dds[0].textContent).toContain('Measured in milliseconds.');
    expect(dds[1].querySelector('strong')?.textContent).toBe('responsiveness');
    expect(dds[2].querySelector('code')?.textContent).toBe('batch=16');

    const abbrs = Array.from(root.querySelectorAll('abbr'));
    expect(abbrs).toHaveLength(3);

    expect(abbrs[0].classList.contains('beread-abbr')).toBe(true);
    expect(abbrs[0].getAttribute('data-tooltip')).toBe('Cascading Style Sheets');
    expect(abbrs[0].getAttribute('aria-label')).toBe('Cascading Style Sheets');
    expect(abbrs[0].getAttribute('tabindex')).toBe('0');
    expect(abbrs[0].textContent).toBe('CSS');

    expect(abbrs[1].classList.contains('glossary')).toBe(true);
    expect(abbrs[1].classList.contains('beread-abbr')).toBe(true);
    expect(abbrs[1].getAttribute('data-tooltip')).toBe('Web Content Accessibility Guidelines');

    // <abbr> without title stays unenhanced
    expect(abbrs[2].classList.contains('beread-abbr')).toBe(false);
    expect(abbrs[2].hasAttribute('data-tooltip')).toBe(false);

    const chunks = renderMarkdownProseChunks(md, undefined, { maxBlocksPerChunk: 1 });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('renders E5 fenced diff and patch blocks with filename, +/- stats, and classified .beread-diff-line spans', () => {
    const sanitizeSpy = vi.spyOn(DOMPurify, 'sanitize');
    const md = [
      '```diff',
      'diff --git a/src/example.ts b/src/example.ts',
      'index 1111111..2222222 100644',
      '--- a/src/example.ts',
      '+++ b/src/example.ts',
      '@@ -1,3 +1,4 @@',
      ' const version = 1;',
      '-const mode = "legacy";',
      '+const mode = "v2";',
      '+const enabled = true;',
      '```',
      '',
      '```patch',
      '--- a/notes/old.md',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-<script>alert(1)</script>',
      '```',
    ].join('\n');

    const html = renderMarkdownProse(md);
    expect(sanitizeSpy).not.toHaveBeenCalled();

    const root = document.createElement('div');
    root.innerHTML = html;

    const diffBlocks = Array.from(root.querySelectorAll('.beread-code-block.is-diff'));
    expect(diffBlocks).toHaveLength(2);

    // First block: fenced diff
    const first = diffBlocks[0];
    expect(first.getAttribute('data-code-lang')).toBe('diff');
    expect(first.getAttribute('data-bk-start')).toBe('0');
    expect(first.querySelector('.beread-diff-file')?.textContent).toBe('src/example.ts');
    expect(first.querySelector('.beread-diff-stat.is-add')?.textContent).toBe('+2');
    expect(first.querySelector('.beread-diff-stat.is-del')?.textContent).toBe('-1');

    const firstLines = Array.from(first.querySelectorAll('.beread-diff-line'));
    expect(firstLines).toHaveLength(9);
    expect(firstLines[0].classList.contains('is-meta')).toBe(true);
    expect(firstLines[1].classList.contains('is-meta')).toBe(true);
    expect(firstLines[2].classList.contains('is-meta')).toBe(true);
    expect(firstLines[3].classList.contains('is-meta')).toBe(true);
    expect(firstLines[4].classList.contains('is-hunk')).toBe(true);
    expect(firstLines[5].classList.contains('is-ctx')).toBe(true);
    expect(firstLines[6].classList.contains('is-del')).toBe(true);
    expect(firstLines[7].classList.contains('is-add')).toBe(true);
    expect(firstLines[8].classList.contains('is-add')).toBe(true);

    // Second block: fenced patch with /dev/null fallback and HTML escaping
    const second = diffBlocks[1];
    expect(second.getAttribute('data-code-lang')).toBe('patch');
    expect(second.querySelector('.beread-diff-file')?.textContent).toBe('notes/old.md');
    expect(second.querySelector('.beread-diff-stat.is-add')?.textContent).toBe('+0');
    expect(second.querySelector('.beread-diff-stat.is-del')?.textContent).toBe('-1');
    expect(second.querySelector('script')).toBeNull();
    expect(second.querySelector('.beread-diff-line.is-del')?.textContent).toBe(
      '-<script>alert(1)</script>'
    );

    const chunks = renderMarkdownProseChunks(md, undefined, { maxBlocksPerChunk: 1 });
    expect(chunks).toHaveLength(2);
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('strips E6 inline and multiline Obsidian %%comments%% cleanly without empty paragraphs while keeping code literal', () => {
    const md = [
      'Visible %%secret inline%% text.',
      '',
      '%%standalone hidden line%%',
      '',
      '%%first hidden%% %%second hidden%%',
      '',
      '%%',
      'multiline hidden block 1',
      'multiline hidden block 2',
      '%%',
      '',
      'After multiline comment.',
      '',
      'Code keeps `%%in-code%%` literal.',
      '',
      '```md',
      '%%in-fenced-code%%',
      '```',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    // Hidden comment payloads vanish completely
    expect(html).not.toContain('secret inline');
    expect(html).not.toContain('standalone hidden line');
    expect(html).not.toContain('first hidden');
    expect(html).not.toContain('second hidden');
    expect(html).not.toContain('multiline hidden block');

    // No empty <p></p> tags left behind
    const paragraphs = Array.from(root.querySelectorAll('p'));
    expect(paragraphs).toHaveLength(3);
    for (const p of paragraphs) {
      expect(p.textContent?.trim().length).toBeGreaterThan(0);
    }

    expect(paragraphs[0].textContent).toContain('Visible');
    expect(paragraphs[0].textContent).toContain('text.');
    expect(paragraphs[1].textContent).toBe('After multiline comment.');
    expect(paragraphs[1].getAttribute('data-bk-start')).toBe('11');
    expect(paragraphs[2].querySelector('code')?.textContent).toBe('%%in-code%%');

    // Fenced code block retains literal %% syntax
    expect(root.querySelector('pre code')?.textContent).toContain('%%in-fenced-code%%');

    const chunks = renderMarkdownProseChunks(md, undefined, { maxBlocksPerChunk: 1 });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('renders E7 Dataview static semantic cards and bracketed, parenthesized, and line-leading inline fields', () => {
    const md = [
      '```dataview',
      'TABLE status, owner',
      'FROM #roadmap',
      'WHERE status != "archived"',
      'GROUP BY owner',
      'SORT file.mtime DESC',
      'LIMIT 10',
      '```',
      '',
      '```dataviewjs',
      'dv.list(dv.pages("#active").map(p => p.file.link));',
      '```',
      '',
      'Meta: [status:: ready], (owner:: core), and literal `[code:: ignored]`.',
      '',
      'stage:: review',
      '',
      '## stage:: heading',
      '',
      'Reference https://example.com/spec for details.',
    ].join('\n');

    const html = renderMarkdownProse(md);
    const root = document.createElement('div');
    root.innerHTML = html;

    const cards = Array.from(root.querySelectorAll('.beread-dataview-card'));
    expect(cards).toHaveLength(2);

    // DQL card
    const dqlCard = cards[0];
    expect(dqlCard.getAttribute('data-dv-kind')).toBe('dataview');
    expect(dqlCard.getAttribute('data-bk-start')).toBe('0');
    expect(dqlCard.querySelector('.beread-dv-badge')?.textContent).toBe('TABLE');
    const clauses = Array.from(dqlCard.querySelectorAll('.beread-dv-clause'));
    expect(clauses).toHaveLength(6);
    expect(clauses.map((c) => c.querySelector('.beread-dv-kw')?.textContent)).toEqual([
      'TABLE',
      'FROM',
      'WHERE',
      'GROUP BY',
      'SORT',
      'LIMIT',
    ]);
    expect(clauses[0].querySelector('.beread-dv-expr')?.textContent).toBe('status, owner');
    expect(clauses[2].querySelector('.beread-dv-expr')?.textContent).toBe(
      'status != "archived"'
    );

    // DataviewJS card
    const jsCard = cards[1];
    expect(jsCard.getAttribute('data-dv-kind')).toBe('dataviewjs');
    expect(jsCard.querySelector('.beread-dv-badge')?.textContent).toBe('JS');
    expect(jsCard.querySelectorAll('.beread-dv-clause')).toHaveLength(0);
    expect(jsCard.querySelector('.beread-dv-js-code code')?.textContent).toContain(
      'dv.list(dv.pages("#active")'
    );

    // Inline fields: [status:: ready], (owner:: core), and line-leading stage:: review
    const fields = Array.from(root.querySelectorAll('.beread-inline-field'));
    expect(fields).toHaveLength(3);
    expect(
      fields.map((f) => [
        f.getAttribute('data-field-key'),
        f.querySelector('.beread-inline-field-key')?.textContent,
        f.querySelector('.beread-inline-field-val')?.textContent,
      ])
    ).toEqual([
      ['status', 'status', 'ready'],
      ['owner', 'owner', 'core'],
      ['stage', 'stage', 'review'],
    ]);

    // Code spans, headings, and URLs must not become inline fields
    expect(root.querySelector('h2')?.querySelectorAll('.beread-inline-field')).toHaveLength(0);
    expect(root.querySelector('p code')?.textContent).toBe('[code:: ignored]');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com/spec');

    const chunks = renderMarkdownProseChunks(md, undefined, { maxBlocksPerChunk: 1 });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(html));
  });

  it('maps official Obsidian callout aliases (summary, tldr, hint, check, done, attention, fail, missing, cite) cleanly to callout cards', () => {
    const aliases: Array<{ alias: string; tone: string; label: string }> = [
      { alias: 'summary', tone: 'abstract', label: 'Summary' },
      { alias: 'tldr', tone: 'abstract', label: 'TL;DR' },
      { alias: 'hint', tone: 'tip', label: 'Hint' },
      { alias: 'check', tone: 'success', label: 'Check' },
      { alias: 'done', tone: 'success', label: 'Done' },
      { alias: 'attention', tone: 'warning', label: 'Attention' },
      { alias: 'fail', tone: 'danger', label: 'Fail' },
      { alias: 'missing', tone: 'danger', label: 'Missing' },
      { alias: 'cite', tone: 'quote', label: 'Cite' },
    ];

    const md = aliases
      .map(
        ({ alias }, idx) =>
          `> [!${idx % 2 === 0 ? alias.toUpperCase() : alias}]\n> Alias body ${alias}`
      )
      .join('\n\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const callouts = Array.from(root.querySelectorAll('blockquote.beread-callout[data-callout]'));
    expect(callouts).toHaveLength(aliases.length);

    aliases.forEach(({ alias, tone, label }, idx) => {
      const card = callouts[idx];
      expect(card.getAttribute('data-callout')).toBe(alias);
      expect(card.classList.contains(`beread-callout-${alias}`)).toBe(true);
      expect(card.classList.contains(`beread-callout-tone-${tone}`)).toBe(true);
      expect(card.querySelector('.beread-callout-title svg.beread-callout-icon')).not.toBeNull();
      expect(card.querySelector('.beread-callout-label')?.textContent).toBe(label);
      expect(card.querySelector('p')?.textContent).toBe(`Alias body ${alias}`);
    });

    // Foldable alias with custom title
    const foldRoot = document.createElement('div');
    foldRoot.innerHTML = renderMarkdownProse('> [!tldr]- Quick Recap\n> Concise summary.');
    const foldCard = foldRoot.querySelector('blockquote[data-callout="tldr"]');
    expect(foldCard?.classList.contains('beread-callout-tone-abstract')).toBe(true);
    expect(foldCard?.getAttribute('data-callout-foldable')).toBe('true');
    expect(foldCard?.getAttribute('data-callout-collapsed')).toBe('true');
    expect(foldCard?.querySelector('.beread-callout-label')?.textContent).toBe('Quick Recap');
  });

  it('renders file:/// and local markdown links as safe rich chips only when enableAiFileLinks is true', () => {
    const md = [
      'Updated [Guide.md](file:///Users/demo/Vault/1.%20Now/Guide.md#L6-L9),',
      '[Spec.md:6-9](file:///Users/demo/Vault/Spec.md#L6-L9),',
      '[Intro](./docs/intro.md#L12),',
      '[Overview](notes/overview.mdx#architecture),',
      'and [Remote](file://remote.example/share/bad.md) plus [Bad](javascript:alert(1)).',
    ].join(' ');

    // Default prose mode renders safe file:/// as normal anchor links (never AI chips) while blocking remote file:// and javascript:
    const defaultRoot = document.createElement('div');
    defaultRoot.innerHTML = renderMarkdownProse(md);
    expect(defaultRoot.querySelectorAll('a.beread-ai-file-chip')).toHaveLength(0);
    expect(
      defaultRoot.querySelector(
        'a[href="file:///Users/demo/Vault/1.%20Now/Guide.md#L6-L9"]'
      )
    ).not.toBeNull();
    expect(defaultRoot.innerHTML).not.toContain('href="file://remote.example');
    expect(defaultRoot.innerHTML).not.toContain('href="javascript:');

    // AI prose mode emits safe rich chips with href="#beread-file" and never exposes file: in href
    const aiHtml = renderMarkdownProse(md, { enableAiFileLinks: true });
    expect(aiHtml).not.toContain('href="file:');
    expect(aiHtml).not.toContain('href="javascript:');

    const aiRoot = document.createElement('div');
    aiRoot.innerHTML = aiHtml;
    const chips = Array.from(aiRoot.querySelectorAll('a.beread-ai-file-chip'));
    expect(chips).toHaveLength(4);

    // 1. Encoded file:/// link with #L6-L9
    expect(chips[0].getAttribute('href')).toBe('#beread-file');
    expect(chips[0].getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/Vault/1. Now/Guide.md'
    );
    expect(chips[0].getAttribute('data-beread-file-hash')).toBe('L6-L9');
    expect(chips[0].querySelector('.beread-ai-file-chip-icon svg')).not.toBeNull();
    expect(chips[0].querySelector('.beread-ai-file-chip-name')?.textContent).toBe(
      'Guide.md'
    );
    expect(chips[0].querySelector('.beread-ai-file-chip-loc')?.textContent).toBe(
      'L6-9'
    );

    // 2. Avoids duplicate ':6-9' in label when already in link text
    expect(chips[1].querySelector('.beread-ai-file-chip-name')?.textContent).toBe(
      'Spec.md'
    );
    expect(chips[1].querySelector('.beread-ai-file-chip-loc')?.textContent).toBe(
      'L6-9'
    );

    // 3. Local relative .md link with single-line badge
    expect(chips[2].getAttribute('data-beread-file-link')).toBe('./docs/intro.md');
    expect(chips[2].getAttribute('data-beread-file-hash')).toBe('L12');
    expect(chips[2].querySelector('.beread-ai-file-chip-name')?.textContent).toBe(
      'Intro'
    );
    expect(chips[2].querySelector('.beread-ai-file-chip-loc')?.textContent).toBe(
      'L12'
    );

    // 4. Local relative .mdx link with heading fragment (no line badge)
    expect(chips[3].getAttribute('data-beread-file-link')).toBe('notes/overview.mdx');
    expect(chips[3].getAttribute('data-beread-file-hash')).toBe('architecture');
    expect(chips[3].querySelector('.beread-ai-file-chip-loc')).toBeNull();

    // 5. DOMPurify preserves rich chips and local file:/// while stripping remote file:// and javascript: hrefs
    const mixedHtml = renderMarkdownProse(
      'Chip [Guide.md](file:///Users/demo/Vault/Guide.md#L3), root [RootNote](/notes/a.md#L8), literal [Percent](file:///Users/demo/Vault/report%2520v1.md), and raw <a href="file://remote.example/etc/passwd">leak</a>',
      { enableAiFileLinks: true }
    );
    const mixedRoot = document.createElement('div');
    mixedRoot.innerHTML = mixedHtml;
    const mixedChips = Array.from(
      mixedRoot.querySelectorAll('a.beread-ai-file-chip')
    );
    expect(mixedChips).toHaveLength(3);
    expect(mixedChips[0]?.getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/Vault/Guide.md'
    );
    expect(mixedChips[0]?.getAttribute('data-beread-file-kind')).toBe('file-url');
    expect(mixedChips[0]?.getAttribute('data-beread-file-hash')).toBe('L3');
    expect(mixedChips[1]?.getAttribute('data-beread-file-link')).toBe('/notes/a.md');
    expect(mixedChips[1]?.getAttribute('data-beread-file-kind')).toBe('md-link');
    expect(mixedChips[2]?.getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/Vault/report%20v1.md'
    );
    const rawAnchor = Array.from(mixedRoot.querySelectorAll('a')).find(
      (a) => a.textContent === 'leak'
    );
    expect(rawAnchor?.getAttribute('href')).toBeNull();
  });

  it('normalizes unencoded spaces in AI file:/// and local markdown links while preserving code, titles, parentheses, and non-AI prose', () => {
    // (a) file:/// link with unencoded folder space, percent-encoded filename, and #L53 anchor
    const hubMd =
      'See [Project Hub.md](file:///Users/demo/Notes/2. Context/Project%20Hub.md#L53) and [Localhost](file://localhost/Users/demo/2. Context/Project%20Hub.md#L53)';
    expect(normalizeAiFileLinkDestinations(hubMd)).toBe(
      'See [Project Hub.md](file:///Users/demo/Notes/2.%20Context/Project%20Hub.md#L53) and [Localhost](file://localhost/Users/demo/2.%20Context/Project%20Hub.md#L53)'
    );
    const hubRoot = document.createElement('div');
    hubRoot.innerHTML = renderMarkdownProse(hubMd, { enableAiFileLinks: true });
    const hubChips = Array.from(hubRoot.querySelectorAll('a.beread-ai-file-chip'));
    expect(hubChips).toHaveLength(2);
    expect(hubChips[0].getAttribute('href')).toBe('#beread-file');
    expect(hubChips[0].getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/Notes/2. Context/Project Hub.md'
    );
    expect(hubChips[0].getAttribute('data-beread-file-hash')).toBe('L53');
    expect(hubChips[0].getAttribute('data-beread-file-kind')).toBe('file-url');
    expect(hubChips[0].querySelector('.beread-ai-file-chip-name')?.textContent).toBe(
      'Project Hub.md'
    );
    expect(hubChips[0].querySelector('.beread-ai-file-chip-loc')?.textContent).toBe('L53');
    expect(hubChips[1].getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/2. Context/Project Hub.md'
    );
    expect(hubChips[1].getAttribute('data-beread-file-hash')).toBe('L53');

    // (b) Multiple space-containing file:/// links on the same line separated by CJK punctuation
    const cjkLine =
      '[软件架构定义.md](file:///Users/demo/Notes/1. Now/软件架构定义.md)、[Weekly Plan.md](file:///Users/demo/Notes/1. Now/Weekly%20Plan.md)';
    expect(normalizeAiFileLinkDestinations(cjkLine)).toBe(
      '[软件架构定义.md](file:///Users/demo/Notes/1.%20Now/软件架构定义.md)、[Weekly Plan.md](file:///Users/demo/Notes/1.%20Now/Weekly%20Plan.md)'
    );
    const cjkRoot = document.createElement('div');
    cjkRoot.innerHTML = renderMarkdownProse(cjkLine, { enableAiFileLinks: true });
    const cjkChips = Array.from(cjkRoot.querySelectorAll('a.beread-ai-file-chip'));
    expect(cjkChips).toHaveLength(2);
    expect(cjkChips[0].getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/Notes/1. Now/软件架构定义.md'
    );
    expect(cjkChips[0].getAttribute('data-beread-file-kind')).toBe('file-url');
    expect(cjkChips[0].querySelector('.beread-ai-file-chip-name')?.textContent).toBe(
      '软件架构定义.md'
    );
    expect(cjkChips[1].getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/Notes/1. Now/Weekly Plan.md'
    );
    expect(cjkChips[1].getAttribute('data-beread-file-kind')).toBe('file-url');
    expect(cjkChips[1].querySelector('.beread-ai-file-chip-name')?.textContent).toBe(
      'Weekly Plan.md'
    );
    expect(cjkRoot.textContent).toContain('、');

    // (c) Filenames with balanced parentheses and spaces
    const parensMd =
      '[Spec (Final v2).md](file:///Users/demo/1. Now/Spec (Final v2).md#L12) and [Notes (2026)](1. Now/Notes (2026).md)';
    expect(normalizeAiFileLinkDestinations(parensMd)).toBe(
      '[Spec (Final v2).md](file:///Users/demo/1.%20Now/Spec%20(Final%20v2).md#L12) and [Notes (2026)](1.%20Now/Notes%20(2026).md)'
    );
    const parensRoot = document.createElement('div');
    parensRoot.innerHTML = renderMarkdownProse(parensMd, { enableAiFileLinks: true });
    const parensChips = Array.from(parensRoot.querySelectorAll('a.beread-ai-file-chip'));
    expect(parensChips).toHaveLength(2);
    expect(parensChips[0].getAttribute('data-beread-file-link')).toBe(
      '/Users/demo/1. Now/Spec (Final v2).md'
    );
    expect(parensChips[0].getAttribute('data-beread-file-hash')).toBe('L12');
    expect(parensChips[0].querySelector('.beread-ai-file-chip-loc')?.textContent).toBe('L12');
    expect(parensChips[1].getAttribute('data-beread-file-link')).toBe('1. Now/Notes (2026).md');
    expect(parensChips[1].getAttribute('data-beread-file-kind')).toBe('md-link');

    // (d) Relative .md / .markdown / .mdx links with spaces and optional titles
    const relMd = [
      '[Weekly Plan](1. Now/Weekly Plan.md "Weekly Plan")',
      "[Archive Note](../2. Archive/Meeting Notes.markdown 'Q4 Sync')",
      '[MDX Guide](  ./3. Docs/API Guide.MDX?tab=1#L8  )',
    ].join('\n\n');
    expect(normalizeAiFileLinkDestinations(relMd)).toBe(
      [
        '[Weekly Plan](1.%20Now/Weekly%20Plan.md "Weekly Plan")',
        "[Archive Note](../2.%20Archive/Meeting%20Notes.markdown 'Q4 Sync')",
        '[MDX Guide](./3.%20Docs/API%20Guide.MDX?tab=1#L8)',
      ].join('\n\n')
    );
    const relRoot = document.createElement('div');
    relRoot.innerHTML = renderMarkdownProse(relMd, { enableAiFileLinks: true });
    const relChips = Array.from(relRoot.querySelectorAll('a.beread-ai-file-chip'));
    expect(relChips).toHaveLength(3);
    expect(relChips[0].getAttribute('data-beread-file-link')).toBe('1. Now/Weekly Plan.md');
    expect(relChips[0].getAttribute('data-beread-file-kind')).toBe('md-link');
    expect(relChips[0].querySelector('.beread-ai-file-chip-name')?.textContent).toBe('Weekly Plan');
    expect(relChips[1].getAttribute('data-beread-file-link')).toBe(
      '../2. Archive/Meeting Notes.markdown'
    );
    expect(relChips[1].getAttribute('data-beread-file-kind')).toBe('md-link');
    expect(relChips[2].getAttribute('data-beread-file-link')).toBe('./3. Docs/API Guide.MDX');
    expect(relChips[2].getAttribute('data-beread-file-hash')).toBe('L8');
    expect(relChips[2].querySelector('.beread-ai-file-chip-loc')?.textContent).toBe('L8');

    // (e) Inline code spans and fenced code blocks left untouched
    const codeMd = [
      'Inline `[Weekly Plan.md](1. Now/Weekly Plan.md)` and double `` `[Project Hub.md](file:///Users/demo/2. Context/Project%20Hub.md#L53)` `` stay literal.',
      '',
      '```markdown',
      '[Inside Backtick Fence](file:///Users/demo/1. Now/Weekly Plan.md)',
      '```',
      '',
      '   ~~~md',
      '[Inside Tilde Fence](1. Now/Weekly Plan.md)',
      '   ~~~',
      '',
      'Outside [Real Link](1. Now/Weekly Plan.md).',
    ].join('\n');
    expect(normalizeAiFileLinkDestinations(codeMd)).toBe(
      [
        'Inline `[Weekly Plan.md](1. Now/Weekly Plan.md)` and double `` `[Project Hub.md](file:///Users/demo/2. Context/Project%20Hub.md#L53)` `` stay literal.',
        '',
        '```markdown',
        '[Inside Backtick Fence](file:///Users/demo/1. Now/Weekly Plan.md)',
        '```',
        '',
        '   ~~~md',
        '[Inside Tilde Fence](1. Now/Weekly Plan.md)',
        '   ~~~',
        '',
        'Outside [Real Link](1.%20Now/Weekly%20Plan.md).',
      ].join('\n')
    );
    const codeRoot = document.createElement('div');
    codeRoot.innerHTML = renderMarkdownProse(codeMd, { enableAiFileLinks: true });
    const codeChips = Array.from(codeRoot.querySelectorAll('a.beread-ai-file-chip'));
    expect(codeChips).toHaveLength(1);
    expect(codeChips[0].getAttribute('data-beread-file-link')).toBe('1. Now/Weekly Plan.md');
    expect(codeRoot.querySelector('p code')?.textContent).toBe(
      '[Weekly Plan.md](1. Now/Weekly Plan.md)'
    );
    const fencedCodes = Array.from(codeRoot.querySelectorAll('pre code')).map(
      (el) => el.textContent ?? ''
    );
    expect(fencedCodes[0]).toContain(
      '[Inside Backtick Fence](file:///Users/demo/1. Now/Weekly Plan.md)'
    );
    expect(fencedCodes[1]).toContain('[Inside Tilde Fence](1. Now/Weekly Plan.md)');

    // (e2) Indented code blocks (4 spaces or leading tab, including inside list items) stay untouched,
    // while nested list items and paragraph continuations still normalize
    const indentedCodeMd = [
      '    [note](my note.md)',
      '\t[tabbed](file:///Users/demo/1. Now/tab note.md)',
      '',
      'Intro paragraph:',
      '    [para cont](1. Now/Weekly Plan.md)',
      '',
      '    [after blank](my note.md)',
      '',
      '- Parent item',
      '',
      '      [code inside parent list](my note.md)',
      '',
      '- Outer item',
      '    - [nested list](1. Now/Weekly Plan.md)',
      '',
      '          [code inside nested list](my note.md)',
    ].join('\n');
    expect(normalizeAiFileLinkDestinations(indentedCodeMd)).toBe(
      [
        '    [note](my note.md)',
        '\t[tabbed](file:///Users/demo/1. Now/tab note.md)',
        '',
        'Intro paragraph:',
        '    [para cont](1.%20Now/Weekly%20Plan.md)',
        '',
        '    [after blank](my note.md)',
        '',
        '- Parent item',
        '',
        '      [code inside parent list](my note.md)',
        '',
        '- Outer item',
        '    - [nested list](1.%20Now/Weekly%20Plan.md)',
        '',
        '          [code inside nested list](my note.md)',
      ].join('\n')
    );
    const indentedRoot = document.createElement('div');
    indentedRoot.innerHTML = renderMarkdownProse(indentedCodeMd, { enableAiFileLinks: true });
    const indentedPreTexts = Array.from(indentedRoot.querySelectorAll('pre code')).map(
      (el) => el.textContent ?? ''
    );
    expect(indentedPreTexts.join('\n')).toContain('[note](my note.md)');
    expect(indentedPreTexts.join('\n')).toContain('[after blank](my note.md)');
    expect(indentedPreTexts.join('\n')).toContain('[code inside parent list](my note.md)');
    expect(indentedPreTexts.join('\n')).toContain('[code inside nested list](my note.md)');
    expect(indentedPreTexts.join('\n')).not.toContain('my%20note.md');
    expect(indentedRoot.querySelectorAll('a.beread-ai-file-chip')).toHaveLength(2);

    // (f) Regular prose links, external schemes, angle-bracket links, and images left untouched
    const untouchedMd = [
      '[note](see 1. Now folder)',
      '[web](https://example.com/1. Now/doc.md)',
      '[remote](file://remote.example/1. Now/doc.md)',
      '[angled](<file:///Users/demo/1. Now/Weekly Plan.md>)',
      '![img](file:///Users/demo/1. Now/pic.png)',
      '[Already Clean](1.%20Now/Weekly%20Plan.md)',
    ].join('\n');
    expect(normalizeAiFileLinkDestinations(untouchedMd)).toBe(untouchedMd);

    // (g) renderMarkdownProse without enableAiFileLinks leaves raw space-containing links untouched
    const rawMd =
      '[Project Hub.md](file:///Users/demo/Notes/2. Context/Project%20Hub.md#L53) and [Weekly Plan](1. Now/Weekly Plan.md)';
    const plainRoot = document.createElement('div');
    plainRoot.innerHTML = renderMarkdownProse(rawMd);
    expect(plainRoot.querySelectorAll('a')).toHaveLength(0);
    expect(plainRoot.querySelectorAll('a.beread-ai-file-chip')).toHaveLength(0);
    expect(plainRoot.textContent).toContain(
      '[Project Hub.md](file:///Users/demo/Notes/2. Context/Project%20Hub.md#L53)'
    );
    expect(plainRoot.textContent).toContain('[Weekly Plan](1. Now/Weekly Plan.md)');
  });

  it('counts a <br> followed by a newline as one line break', () => {
    const brCount = (md: string) => {
      const root = document.createElement('div');
      root.innerHTML = renderMarkdownProse(md);
      return root.querySelectorAll('br').length;
    };
    expect(brCount('第一句<br>\n第二句')).toBe(1);
    expect(brCount('第一句<br/>  \n第二句')).toBe(1);
    expect(brCount('第一句<BR /> \n第二句')).toBe(1);
    expect(brCount('第一句\n第二句')).toBe(1);
    expect(brCount('第一句<br>第二句')).toBe(1);
    expect(brCount('**第一句<br>**\n第二句')).toBe(1);
    expect(brCount('***~~第一句<br>~~***\n第二句')).toBe(1);
    expect(brCount('==第一句<br>==\n第二句')).toBe(1);
    expect(brCount('第一句<br>\\\n第二句')).toBe(1);
    expect(brCount('第一句<br>**粗**\n第二句')).toBe(2);
    // An explicit extra <br> still adds an empty row.
    expect(brCount('第一句<br><br>\n第二句')).toBe(2);
    expect(brCount('第一句<kbd>K</kbd>\n第二句')).toBe(1);
  });

  it('renders single-Enter line breaks as <br> inside paragraphs without breaking fences, display math, tables, or HTML blocks', () => {
    const md = [
      '硬件定位： OS的身体',
      '硬件要求：',
      '软件定位：',
      '',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
      '',
      '$$',
      'a + b',
      '= c',
      '$$',
      '',
      '| ColA | ColB |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '<details open><summary>Info</summary>Line 1</details>',
    ].join('\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const firstP = root.querySelector('p');
    expect(firstP).not.toBeNull();
    expect(firstP?.querySelectorAll('br')).toHaveLength(2);
    expect(firstP?.textContent).toContain('硬件定位： OS的身体');
    expect(firstP?.textContent).toContain('硬件要求：');
    expect(firstP?.textContent).toContain('软件定位：');

    // Fenced code block preserves raw newlines without <br>
    const code = root.querySelector('pre code');
    expect(code?.querySelector('br')).toBeNull();
    expect(code?.textContent).toContain('const a = 1;\nconst b = 2;');

    // Display math stays a single .beread-math-block without <br>
    const mathBlock = root.querySelector('.beread-math-block');
    expect(mathBlock?.querySelector('br')).toBeNull();
    expect(mathBlock?.getAttribute('data-math-src')).toBe('a + b\n= c');

    // Table stays clean without <br>
    const table = root.querySelector('.beread-table-wrap table');
    expect(table?.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(table?.querySelector('br')).toBeNull();

    // Safe inline/block HTML stays intact
    expect(root.querySelector('details summary')?.textContent).toBe('Info');
  });

  it('classifies and renders video, audio, and PDF cards for both Markdown and wikilink embeds while blocking raw <iframe> XSS', () => {
    expect(classifyMediaKind('assets/demo.mp4?v=1#t=5')).toBe('video');
    expect(classifyMediaKind('clip.MOV')).toBe('video');
    expect(classifyMediaKind('audio/track.m4a')).toBe('audio');
    expect(classifyMediaKind('docs/paper.pdf#page=4')).toBe('pdf');
    expect(classifyMediaKind('img/photo.webp')).toBe('image');
    expect(classifyMediaKind('notes/readme.md')).toBeNull();

    expect(parseMediaEmbedMeta('paper.pdf#page=3', 'Spec|640x480')).toEqual({
      caption: 'Spec',
      width: 640,
      height: 480,
      page: 3,
      filename: 'paper.pdf',
    });
    expect(parseMediaEmbedMeta('paper.pdf', '480', 'page=7')).toEqual({
      caption: '',
      width: 480,
      page: 7,
      filename: 'paper.pdf',
    });

    const md = [
      '![Demo Clip|640x360](assets/demo.mp4)',
      '',
      '![[podcast.mp3|Episode 1]]',
      '',
      '![[paper.pdf#page=5|Research Paper|720]]',
      '',
      '![Manual](docs/manual.pdf#page=2)',
      '',
      '<iframe src="https://evil.example"></iframe>',
    ].join('\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md, {
      resolveAssetUrl: (src) => `asset://localhost/vault/${src}`,
      resolveWikilinkAsset: (target) => `asset://localhost/vault/assets/${target}`,
    });

    const cards = Array.from(root.querySelectorAll('figure.beread-media-card'));
    expect(cards).toHaveLength(4);

    // 1. Video card promoted out of <p>
    expect(cards[0].parentElement).toBe(root);
    expect(cards[0].classList.contains('is-video')).toBe(true);
    expect(cards[0].hasAttribute('data-bk-start')).toBe(true);
    const video = cards[0].querySelector('video.beread-media-video');
    expect(video?.getAttribute('src')).toBe('asset://localhost/vault/assets/demo.mp4');
    expect(video?.hasAttribute('controls')).toBe(true);
    expect(video?.getAttribute('preload')).toBe('metadata');
    expect(video?.hasAttribute('playsinline')).toBe(true);
    expect(video?.getAttribute('width')).toBe('640');
    expect(video?.getAttribute('height')).toBe('360');
    expect(cards[0].querySelector('figcaption.beread-media-caption')?.textContent).toBe(
      'Demo Clip'
    );

    // 2. Audio card via wikilink asset resolver
    expect(cards[1].classList.contains('is-audio')).toBe(true);
    expect(cards[1].querySelector('.beread-media-title')?.textContent).toBe('Episode 1');
    const audio = cards[1].querySelector('audio.beread-media-audio');
    expect(audio?.getAttribute('src')).toBe('asset://localhost/vault/assets/podcast.mp3');
    expect(audio?.hasAttribute('controls')).toBe(true);
    expect(audio?.getAttribute('preload')).toBe('metadata');

    // 3. Wikilink PDF card with #page=5 badge and 520px default height
    expect(cards[2].classList.contains('is-pdf')).toBe(true);
    expect(cards[2].querySelector('.beread-media-badge')?.textContent).toBe('PDF');
    expect(cards[2].querySelector('.beread-media-page-badge')?.textContent).toBe('P.5');
    expect(cards[2].querySelector('.beread-media-title')?.textContent).toBe('Research Paper');
    const pdfIframe1 = cards[2].querySelector('iframe.beread-media-pdf-frame');
    expect(pdfIframe1?.getAttribute('src')).toBe(
      'asset://localhost/vault/assets/paper.pdf#page=5'
    );
    expect(pdfIframe1?.getAttribute('height')).toBe('520');

    // 4. Markdown PDF card with #page=2
    const pdfIframe2 = cards[3].querySelector('iframe.beread-media-pdf-frame');
    expect(pdfIframe2?.getAttribute('src')).toBe(
      'asset://localhost/vault/docs/manual.pdf#page=2'
    );
    expect(cards[3].querySelector('.beread-media-page-badge')?.textContent).toBe('P.2');

    // 5. Raw HTML <iframe> XSS is still stripped while trusted PDF iframes survive
    const allIframes = Array.from(root.querySelectorAll('iframe'));
    expect(allIframes).toHaveLength(2);
    expect(root.innerHTML).not.toContain('evil.example');
  });

  it('handles mid-line $$math$$, adjacent callout splitting, binary media wikilinks, and cross-chunk footnotes', () => {
    const md = [
      'Inline double-dollar $$a + b = c$$ without stray dollars.',
      '',
      '> [!NOTE] First',
      '> Body one',
      '> [!WARNING] Second',
      '> Body two',
      '',
      'Media links [[clip.mp4]], [[track.mp3]], [[paper.pdf]], and note [[RealNote]].',
    ].join('\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    // Mid-line $$a + b = c$$ renders as inline math without stray `$`
    const mathEl = root.querySelector('.beread-math-inline');
    expect(mathEl?.getAttribute('data-math-src')).toBe('a + b = c');
    expect(root.querySelector('p')?.textContent).not.toContain('$');

    // Adjacent callouts split cleanly into two separate callout cards
    const callouts = Array.from(root.querySelectorAll('blockquote.beread-callout'));
    expect(callouts).toHaveLength(2);
    expect(callouts[0].getAttribute('data-callout')).toBe('note');
    expect(callouts[0].querySelector('.beread-callout-label')?.textContent).toBe('First');
    expect(callouts[1].getAttribute('data-callout')).toBe('warning');
    expect(callouts[1].querySelector('.beread-callout-label')?.textContent).toBe('Second');

    // Non-embed binary media wikilinks never emit data-wikilink-target
    const noteLinks = Array.from(root.querySelectorAll('a.beread-wikilink'));
    expect(noteLinks).toHaveLength(1);
    expect(noteLinks[0].getAttribute('data-wikilink-target')).toBe('RealNote');
    const mediaLinks = Array.from(root.querySelectorAll('span.beread-media-link'));
    expect(mediaLinks).toHaveLength(3);
    expect(mediaLinks.map((el) => el.getAttribute('data-media-kind'))).toEqual([
      'video',
      'audio',
      'pdf',
    ]);

    // Cross-chunk footnotes via extractMarkdownFootnotes + initialFootnotes
    const fullDoc = [
      'Chunk 1 references footnote[^shared].',
      '',
      '[^shared]: Defined in a later chunk with **bold**.',
    ].join('\n');
    const footnotes = extractMarkdownFootnotes(fullDoc);
    expect(footnotes).toBeDefined();
    const chunk1Html = renderMarkdownProse('Chunk 1 references footnote[^shared].', {
      initialFootnotes: footnotes,
    });
    const fnRoot = document.createElement('div');
    fnRoot.innerHTML = chunk1Html;
    expect(fnRoot.querySelector('sup.beread-footnote-ref a')?.getAttribute('href')).toBe(
      '#fn-shared'
    );
    expect(fnRoot.querySelector('section.beread-footnotes li#fn-shared strong')?.textContent).toBe(
      'bold'
    );
  });

  it('resolves cross-vault ../ relative .md paths and file:/// URLs without clamping at vaultRoot', () => {
    expect(
      resolveDecodedMarkdownPath(
        '../../OtherVault/note.md',
        '/Users/reader/VaultA/docs/guide.md',
        '/Users/reader/VaultA'
      )
    ).toBe('/Users/reader/OtherVault/note.md');

    expect(
      resolveRelativeMarkdownLink(
        '../../OtherVault/My%20Note.md#Intro',
        '/Users/reader/VaultA/docs/guide.md',
        '/Users/reader/VaultA'
      )
    ).toBe('/Users/reader/OtherVault/My Note.md');

    expect(
      decodeFileUrlToPosixPath('file:///Users/reader/Other%20Vault/note.md#Section')
    ).toBe('/Users/reader/Other Vault/note.md');
    expect(
      decodeFileUrlToPosixPath('file://localhost/Users/reader/note.md')
    ).toBe('/Users/reader/note.md');
    expect(
      decodeFileUrlToPosixPath('file://remote.example/share/note.md')
    ).toBeNull();

    // Already-decoded file:/// path preserves literal `%20` without double decoding
    expect(
      resolveDecodedMarkdownPath(
        'file:///Users/reader/VaultA/report%20v1.md',
        '/Users/reader/VaultA/index.md',
        '/Users/reader/VaultA'
      )
    ).toBe('/Users/reader/VaultA/report%20v1.md');

    // Renders safe file:/// and external https:// links while rejecting unsafe schemes in HTML
    const html = renderMarkdownProse(
      [
        '[External](https://example.com/guide)',
        '[LocalNote](file:///Users/reader/OtherVault/note.md)',
        '<a href="file:///Users/reader/raw.md">RawLocal</a>',
        '<a href="javascript:alert(1)">BadJS</a>',
        '<a href="vbscript:msgbox(1)">BadVBS</a>',
        '<a href="data:text/html,<script>alert(1)</script>">BadData</a>',
      ].join('\n\n')
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect(
      root.querySelector('a[href="https://example.com/guide"]')?.textContent
    ).toBe('External');
    expect(
      root.querySelector('a[href="file:///Users/reader/OtherVault/note.md"]')?.textContent
    ).toBe('LocalNote');
    expect(
      root.querySelector('a[href="file:///Users/reader/raw.md"]')?.textContent
    ).toBe('RawLocal');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('vbscript:');
    expect(html).not.toContain('data:text/html');
  });

  it('splits consecutive > lines in plain blockquotes into distinct <p> elements with accurate line mapping', () => {
    const md = ['> 第一段。', '> 第二段。', '', '后续正文。'].join('\n');
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const blockquote = root.querySelector('blockquote');
    expect(blockquote).not.toBeNull();
    expect(blockquote?.getAttribute('data-bk-start')).toBe('0');
    expect(blockquote?.getAttribute('data-bk-end')).toBe('2');

    const paragraphs = Array.from(
      blockquote?.querySelectorAll(':scope > p') ?? []
    );
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs.map((el) => el.textContent)).toEqual([
      '第一段。',
      '第二段。',
    ]);
    expect(blockquote?.querySelector('br')).toBeNull();

    const trailingP = root.querySelector(':scope > p');
    expect(trailingP?.getAttribute('data-bk-start')).toBe('3');
    expect(trailingP?.getAttribute('data-bk-end')).toBe('4');

    // Inline formatting spanning a softbreak stays intact; only top-level breaks split <p>
    const multiLineInlineRoot = document.createElement('div');
    multiLineInlineRoot.innerHTML = renderMarkdownProse(
      ['> **跨行', '> 加粗**', '> 第二段。'].join('\n')
    );
    const inlineQuote = multiLineInlineRoot.querySelector('blockquote');
    const inlinePs = Array.from(
      inlineQuote?.querySelectorAll(':scope > p') ?? []
    );
    expect(inlinePs).toHaveLength(2);
    expect(
      inlinePs[0].querySelector('strong')?.textContent?.replace(/\s+/g, '')
    ).toBe('跨行加粗');
    expect(inlinePs[0].querySelector('strong br')).not.toBeNull();
    expect(inlinePs[1].textContent).toBe('第二段。');
  });

  it('renders explicit empty > separator lines as two distinct <p> elements without phantom empty <p> tags', () => {
    const md = ['> 第一段。', '>', '> 第二段。'].join('\n');
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const blockquote = root.querySelector('blockquote');
    expect(blockquote).not.toBeNull();
    expect(blockquote?.getAttribute('data-bk-start')).toBe('0');
    expect(blockquote?.getAttribute('data-bk-end')).toBe('3');

    const paragraphs = Array.from(
      blockquote?.querySelectorAll(':scope > p') ?? []
    );
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs.map((el) => el.textContent)).toEqual([
      '第一段。',
      '第二段。',
    ]);
    expect(
      paragraphs.every((el) => (el.textContent ?? '').trim().length > 0)
    ).toBe(true);
    expect(blockquote?.querySelector('br')).toBeNull();
  });

  it('keeps callout header intact while splitting consecutive > body lines into distinct <p> paragraphs', () => {
    const md = ['> [!NOTE] Title', '> 第一段。', '> 第二段。'].join('\n');
    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);

    const callout = root.querySelector(
      'blockquote.beread-callout[data-callout="note"]'
    );
    expect(callout).not.toBeNull();
    expect(callout?.getAttribute('data-bk-start')).toBe('0');
    expect(callout?.getAttribute('data-bk-end')).toBe('3');

    const title = callout?.querySelector(':scope > .beread-callout-title');
    expect(title).not.toBeNull();
    expect(title?.querySelector('.beread-callout-label')?.textContent).toBe(
      'Title'
    );

    const bodyParagraphs = Array.from(
      callout?.querySelectorAll(':scope > p') ?? []
    );
    expect(bodyParagraphs).toHaveLength(2);
    expect(bodyParagraphs.map((el) => el.textContent)).toEqual([
      '第一段。',
      '第二段。',
    ]);
    expect(callout?.querySelector('br')).toBeNull();

    // Explicit hard line breaks (two trailing spaces or trailing backslash) stay inside the same <p> as <br>
    const poemRoot = document.createElement('div');
    poemRoot.innerHTML = renderMarkdownProse(
      ['> 床前明月光  ', '> 疑是地上霜\\', '> 举头望明月', '> 第二节独立段落。'].join(
        '\n'
      )
    );
    const poemPs = Array.from(
      poemRoot.querySelectorAll('blockquote > p')
    );
    expect(poemPs).toHaveLength(2);
    expect(poemPs[0].querySelectorAll('br')).toHaveLength(2);
    expect(poemPs[1].textContent).toBe('第二节独立段落。');
  });
});

describe('renderer security, replacement safety, and lazy highlight preloading', () => {
  it('does not interpret $&, $1, or $$ replacement patterns when restoring PDF slots or enhancing abbr classes', () => {
    // One `$` per block keeps inline math out of the way.
    const md = [
      '<span>force sanitize</span>',
      '',
      '![Report A](docs/cost-$&.pdf)',
      '',
      '![Report B](docs/cost-$1.pdf)',
      '',
      '<abbr class="tag$&keep$1$$" title="Price $& $1">USD</abbr>',
    ].join('\n');

    const html = renderMarkdownProse(md, {
      resolveAssetUrl: (src) => `asset://localhost/vault/${src}`,
    });
    expect(html).not.toContain('data-media-slot');

    const root = document.createElement('div');
    root.innerHTML = html;

    const srcs = Array.from(root.querySelectorAll('iframe.beread-media-pdf-frame')).map((el) =>
      el.getAttribute('src')
    );
    expect(srcs).toEqual(['asset://localhost/vault/docs/cost-$&.pdf', 'asset://localhost/vault/docs/cost-$1.pdf']);

    const abbr = root.querySelector('abbr');
    expect(abbr).not.toBeNull();
    expect(abbr?.getAttribute('class')).toBe('tag$&keep$1$$ beread-abbr');
    expect(abbr?.getAttribute('data-tooltip')).toBe('Price $& $1');
  });

  it('preserves data-hljs-lang in highlightCodeBlockElement when the language is not yet loaded so later highlighting succeeds', async () => {
    expect(hljs.getLanguage('lua')).toBeUndefined();

    const md = ['```lua', 'local count = 42', 'return count', '```'].join('\n');
    const html = renderMarkdownProse(md, { deferCodeHighlight: true });

    const root = document.createElement('div');
    root.innerHTML = html;
    const pre = root.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre?.getAttribute('data-hljs-lang')).toBe('lua');

    // Language is not loaded yet: must return false AND keep data-hljs-lang
    expect(highlightCodeBlockElement(pre!)).toBe(false);
    expect(pre?.getAttribute('data-hljs-lang')).toBe('lua');
    expect(pre?.querySelector('.hljs-keyword')).toBeNull();

    // Once the language loads, highlightCodeBlockElement highlights and clears the marker
    expect(await ensureHljsLanguage('lua')).toBe(true);
    expect(highlightCodeBlockElement(pre!)).toBe(true);
    expect(pre?.hasAttribute('data-hljs-lang')).toBe(false);
    expect(pre?.querySelector('.hljs-keyword')).not.toBeNull();

    // Subsequent call is a no-op
    expect(highlightCodeBlockElement(pre!)).toBe(false);
  });

  it('preloadHighlightLanguages loads lazy backtick and tilde fenced languages (resolving aliases) without throwing', async () => {
    expect(hljs.getLanguage('rust')).toBeUndefined();
    expect(hljs.getLanguage('ruby')).toBeUndefined();
    expect(hljs.getLanguage('kotlin')).toBeUndefined();
    expect(hljs.getLanguage('yaml')).toBeUndefined();

    const md = [
      'Inline ```notafence``` text.',
      '',
      '```rs',
      'fn main() { let x = 1; }',
      '```',
      '',
      '~~~rb title="app.rb"',
      'def greet',
      '  "hi"',
      'end',
      '~~~',
      '',
      '> ```kt',
      '> fun main() = println("ok")',
      '> ```',
      '',
      '- ~~~yml',
      '  enabled: true',
      '  ~~~',
      '',
      '```totally-unknown-lang',
      'plain content',
      '```',
    ].join('\n');

    await expect(preloadHighlightLanguages('')).resolves.toBeUndefined();
    await expect(
      preloadHighlightLanguages('plain text without fences')
    ).resolves.toBeUndefined();
    await expect(preloadHighlightLanguages(md)).resolves.toBeUndefined();

    expect(hljs.getLanguage('rust')).toBeDefined();
    expect(hljs.getLanguage('ruby')).toBeDefined();
    expect(hljs.getLanguage('kotlin')).toBeDefined();
    expect(hljs.getLanguage('yaml')).toBeDefined();

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse(md);
    const codeBlocks = Array.from(root.querySelectorAll('pre.hljs code'));
    expect(codeBlocks.length).toBeGreaterThanOrEqual(4);
    expect(
      root.querySelector('code.language-rs .hljs-keyword')
    ).not.toBeNull();
    expect(
      root.querySelector('code.language-rb .hljs-keyword')
    ).not.toBeNull();
    expect(
      root.querySelector('code.language-kt .hljs-keyword')
    ).not.toBeNull();
    expect(
      root.querySelector('code.language-yml .hljs-attr, code.language-yml .hljs-literal')
    ).not.toBeNull();
  });

  it('resolves shell, console, and shellsession via eager bash without the dead shell loader', async () => {
    expect(normalizeHljsLanguage('console')).toBe('bash');
    expect(normalizeHljsLanguage('shellsession')).toBe('bash');
    expect(await ensureHljsLanguage('shell')).toBe(true);
    expect(await ensureHljsLanguage('console')).toBe(true);
    expect(await ensureHljsLanguage('shellsession')).toBe(true);

    const root = document.createElement('div');
    root.innerHTML = renderMarkdownProse('```console\necho "hello"\n```');
    expect(
      root.querySelector('code.language-console .hljs-string')
    ).not.toBeNull();
  });

  it('keeps file: links clickable while never emitting raw file: URLs into media/resource src attributes', () => {
    expect(isSafeMarkdownUrl('file:///Users/demo/note.md')).toBe(true);
    expect(isSafeMarkdownUrl('file://localhost/Users/demo/note.md')).toBe(true);
    expect(isSafeMarkdownUrl('file://remote.example/share/note.md')).toBe(false);

    const md = [
      '[LocalLink](file:///Users/demo/note.md)',
      '<a href="file:///Users/demo/raw.md">RawLink</a>',
      '',
      '![SafeLocal](assets/ok.png)',
      '![BadImg](file:///Users/demo/secret.png)',
      '![BadImgLocalhost](file://localhost/Users/demo/secret.png)',
      '![[file:///Users/demo/wiki.png]]',
      '',
      '![BadVideo](file:///Users/demo/clip.mp4)',
      '',
      '![BadAudio](file:///Users/demo/song.mp3)',
      '',
      '![BadPdf](file:///Users/demo/paper.pdf)',
      '',
      '![[file:///Users/demo/wiki.mp4]]',
      '',
      '![[file:///Users/demo/wiki.pdf]]',
      '',
      '<img src="file:///Users/demo/raw.png" alt="rawImg">',
      '<img src="&#102;ile:///Users/demo/entity.png" alt="entityImg">',
      '<video src="file:///Users/demo/raw.mp4" controls></video>',
      '<audio src="file:///Users/demo/raw.mp3" controls></audio>',
      '<video controls><source src="file:///Users/demo/source.mp4"></video>',
      '<iframe src="file:///Users/demo/frame.pdf"></iframe>',
      '<embed src="file:///Users/demo/embed.pdf">',
      '<object data="file:///Users/demo/object.pdf"></object>',
    ].join('\n');

    const html = renderMarkdownProse(md, {
      resolveAssetUrl: (src) => `asset://localhost/vault/${src}`,
    });
    const root = document.createElement('div');
    root.innerHTML = html;

    // file: links stay clickable
    expect(
      root.querySelector('a[href="file:///Users/demo/note.md"]')?.textContent
    ).toBe('LocalLink');
    expect(
      root.querySelector('a[href="file:///Users/demo/raw.md"]')?.textContent
    ).toBe('RawLink');

    // Local relative image converted by resolveAssetUrl still renders
    expect(
      root.querySelector('img[alt="SafeLocal"]')?.getAttribute('src')
    ).toBe('asset://localhost/vault/assets/ok.png');

    // Zero raw file: URLs on any resource-loading element
    const mediaEls = Array.from(
      root.querySelectorAll('img, video, audio, source, iframe, embed, object')
    );
    for (const el of mediaEls) {
      const src = el.getAttribute('src') ?? '';
      const data = el.getAttribute('data') ?? '';
      expect(src.toLowerCase()).not.toContain('file:');
      expect(data.toLowerCase()).not.toContain('file:');
    }
    expect(root.querySelector('source, iframe, embed, object')).toBeNull();
    expect(root.querySelectorAll('.beread-media-fallback').length).toBe(2);

    // Even if a resolver returns a raw file: URL, it is stripped from src
    const resolverFileHtml = renderMarkdownProse('![Leak](assets/leak.png)', {
      resolveAssetUrl: () => 'file:///etc/passwd',
    });
    const resolverRoot = document.createElement('div');
    resolverRoot.innerHTML = resolverFileHtml;
    expect(
      resolverRoot.querySelector('img')?.hasAttribute('src')
    ).toBe(false);

    // Direct sanitizeMarkdownHtml strips file: src while keeping file: href
    const directSanitized = sanitizeMarkdownHtml(
      '<a href="file:///Users/demo/ok.md">ok</a><img src="file:///etc/passwd"><video src="file:///a.mp4"></video><audio src="file:///a.mp3"></audio>'
    );
    const directRoot = document.createElement('div');
    directRoot.innerHTML = directSanitized;
    expect(
      directRoot.querySelector('a')?.getAttribute('href')
    ).toBe('file:///Users/demo/ok.md');
    expect(directRoot.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(directRoot.querySelector('video')?.hasAttribute('src')).toBe(false);
    expect(directRoot.querySelector('audio')?.hasAttribute('src')).toBe(false);
  });

  it('collects document-wide footnote order ignoring code/undefined refs and renders consistent cross-slice numbering and standalone footnote sections', () => {
    const fullDoc = [
      '---',
      'note: "Frontmatter ref [^fm] should be ignored"',
      '---',
      '',
      'Inline code `[^code]` and undefined [^missing] do not count.',
      '',
      '```md',
      'Fenced [^fence] does not count.',
      '```',
      '',
      'Slice 1 cites [^beta], then [^alpha], then repeats [^beta].',
      '',
      'Slice 2 cites [^gamma] and [^alpha].',
      '',
      '[^fm]: Frontmatter footnote',
      '[^code]: Code footnote',
      '[^fence]: Fence footnote',
      '[^alpha]: Alpha note with **bold** and [ref][doc-ref] plus ![Pic](assets/fn.png).',
      '[^beta]: Beta explanation.',
      '[^gamma]: Gamma note with <kbd>Esc</kbd> and <script>window.__fnXss = 1;</script><a href="javascript:alert(1)">bad</a>.',
      '[^unused]: Unused definition.',
      '',
      '[doc-ref]: https://example.com/ref',
    ].join('\n');

    const footnotes = extractMarkdownFootnotes(fullDoc);
    expect(footnotes).toBeDefined();

    // 1. collectMarkdownFootnoteRefs: citation counts in first-reference order, ignoring code/frontmatter/undefined/unused
    const refs = collectMarkdownFootnoteRefs(fullDoc, footnotes!);
    expect([...refs]).toEqual([['beta', 2], ['alpha', 2], ['gamma', 1]]);
    const order = [...refs.keys()];
    expect(collectMarkdownFootnoteRefs('', footnotes!).size).toBe(0);
    expect(collectMarkdownFootnoteRefs('No refs here', footnotes!).size).toBe(0);
    expect(collectMarkdownFootnoteRefs('Ref [^alpha]', {}).size).toBe(0);

    // 2. Numbering with footnoteOrder across independent slices (plus fallback when label not in order)
    const slice2Html = renderMarkdownProse(
      'Slice 2 cites [^gamma], [^alpha], repeat [^gamma], and extra [^unused].',
      {
        initialFootnotes: footnotes,
        footnoteOrder: order,
        omitFootnoteTail: true,
      }
    );
    const slice2Root = document.createElement('div');
    slice2Root.innerHTML = slice2Html;
    expect(slice2Root.querySelector('section.beread-footnotes')).toBeNull();
    const slice2Refs = Array.from(
      slice2Root.querySelectorAll('sup.beread-footnote-ref a')
    );
    expect(
      slice2Refs.map((a) => ({
        text: a.textContent,
        href: a.getAttribute('href'),
        id: a.getAttribute('id'),
      }))
    ).toEqual([
      { text: '3', href: '#fn-gamma', id: 'fnref-gamma' },
      { text: '2', href: '#fn-alpha', id: 'fnref-alpha' },
      { text: '3', href: '#fn-gamma', id: 'fnref-gamma-2' },
      // [^unused] is not in `order`, so it falls back to sequential `list.length + 1` (2 previous entries -> 3)
      { text: '3', href: '#fn-unused', id: 'fnref-unused' },
    ]);

    // Without footnoteOrder, numbering stays sequential from 1
    const defaultSliceRoot = document.createElement('div');
    defaultSliceRoot.innerHTML = renderMarkdownProse(
      'Slice 2 cites [^gamma] and [^alpha].',
      {
        initialFootnotes: footnotes,
        omitFootnoteTail: true,
      }
    );
    expect(
      Array.from(
        defaultSliceRoot.querySelectorAll('sup.beread-footnote-ref a')
      ).map((a) => a.textContent)
    ).toEqual(['1', '2']);

    // 3. renderMarkdownFootnoteSection matches beread_footnote_tail markup, sanitizes, and skips missing/empty
    const tailPairDoc = [
      'First[^beta] and second[^alpha].',
      '',
      '[^alpha]: Alpha note with **bold**.',
      '[^beta]: Beta explanation.',
    ].join('\n');
    const tailFootnotes = extractMarkdownFootnotes(tailPairDoc)!;
    const inlineTailFull = renderMarkdownProse(tailPairDoc);
    const tailStart = inlineTailFull.indexOf('<section class="beread-footnotes">');
    expect(tailStart).toBeGreaterThan(-1);
    const expectedTailHtml = inlineTailFull.slice(tailStart);
    const standaloneTailHtml = renderMarkdownFootnoteSection(
      tailFootnotes,
      new Map([['beta', 1], ['missing-label', 1], ['alpha', 1]])
    );
    expect(standaloneTailHtml).toBe(expectedTailHtml);

    // Sanitizes unsafe HTML/URLs and respects resolveAssetUrl & initialReferences
    const references = extractMarkdownReferences(fullDoc);
    expect(references).toBeDefined();
    const richSectionHtml = renderMarkdownFootnoteSection(footnotes!, refs, {
      resolveAssetUrl: (src) => `asset://localhost/vault/${src}`,
      initialReferences: references,
    });
    const secRoot = document.createElement('div');
    secRoot.innerHTML = richSectionHtml;
    const items = Array.from(secRoot.querySelectorAll('section.beread-footnotes > ol > li'));
    expect(items.map((li) => li.id)).toEqual(['fn-beta', 'fn-alpha', 'fn-gamma']);
    // One back-link per citation, in document order
    const backrefs = (li: Element) =>
      Array.from(li.querySelectorAll('a.beread-footnote-backref')).map((a) => a.getAttribute('href'));
    expect(backrefs(items[0])).toEqual(['#fnref-beta', '#fnref-beta-2']);
    expect(backrefs(items[2])).toEqual(['#fnref-gamma']);

    // Chunks rendered separately continue the citation numbering
    const seen = new Map<string, number>();
    const chunkIds = ['Cites [^beta] and [^alpha].', 'Cites [^alpha] and [^beta].'].map((md) => {
      const html = renderMarkdownProse(md, { initialFootnotes: footnotes, footnoteOrder: order, omitFootnoteTail: true });
      return Array.from(numberFootnoteRefs(html, seen).matchAll(/id="(fnref-[^"]+)"/g), (m) => m[1]);
    });
    expect(chunkIds).toEqual([['fnref-beta', 'fnref-alpha'], ['fnref-alpha-2', 'fnref-beta-2']]);
    expect(items[1].querySelector('strong')?.textContent).toBe('bold');
    expect(items[1].querySelector('a[href="https://example.com/ref"]')?.textContent).toBe(
      'ref'
    );
    expect(items[1].querySelector('img')?.getAttribute('src')).toBe(
      'asset://localhost/vault/assets/fn.png'
    );
    expect(items[2].querySelector('kbd')?.textContent).toBe('Esc');
    expect(items[2].querySelector('script')).toBeNull();
    expect(richSectionHtml).not.toContain('window.__fnXss');
    expect(richSectionHtml).not.toContain('javascript:');

    // Returns empty string when order is empty or contains no defined labels
    expect(renderMarkdownFootnoteSection(footnotes!, new Map())).toBe('');
    expect(renderMarkdownFootnoteSection(footnotes!, new Map([['missing', 1], ['unknown', 1]]))).toBe('');
    expect(renderMarkdownFootnoteSection({}, new Map([['alpha', 1]]))).toBe('');
  });

  it('disables Setext underline headings while preserving ATX headings, <hr> rules, and YAML frontmatter', () => {
    // 1. Lone `-` below a paragraph stays inside <p> (never <h2> or <hr>)
    const loneDashHtml = renderMarkdownProse('手机端：\n-');
    const loneDashBlocks = parseTopLevelBlocks(loneDashHtml);
    expect(loneDashBlocks.map((el) => el.tagName)).toEqual(['P']);
    expect(loneDashBlocks[0].querySelector('br')).not.toBeNull();
    expect(loneDashBlocks[0].textContent).toContain('手机端：');
    expect(loneDashBlocks[0].textContent).toContain('-');
    expect(loneDashBlocks[0].getAttribute('data-bk-start')).toBe('0');
    expect(loneDashBlocks[0].getAttribute('data-bk-end')).toBe('2');

    // 2. `===` underline below a paragraph stays inside <p> (never <h1>)
    const equalsHtml = renderMarkdownProse('Title\n===');
    const equalsBlocks = parseTopLevelBlocks(equalsHtml);
    expect(equalsBlocks.map((el) => el.tagName)).toEqual(['P']);
    expect(equalsBlocks[0].querySelector('br')).not.toBeNull();
    expect(equalsBlocks[0].textContent).toContain('Title');
    expect(equalsBlocks[0].textContent).toContain('===');
    expect(equalsBlocks[0].getAttribute('data-bk-start')).toBe('0');
    expect(equalsBlocks[0].getAttribute('data-bk-end')).toBe('2');

    // 3. `---` (>= 3 dashes) immediately below a paragraph renders <p> followed by <hr> (never <h2>)
    const hrBelowParaHtml = renderMarkdownProse('段落\n---');
    const hrBelowParaBlocks = parseTopLevelBlocks(hrBelowParaHtml);
    expect(hrBelowParaBlocks.map((el) => el.tagName)).toEqual(['P', 'HR']);
    expect(hrBelowParaBlocks[0].textContent).toBe('段落');
    expect(hrBelowParaBlocks[0].getAttribute('data-bk-start')).toBe('0');
    expect(hrBelowParaBlocks[0].getAttribute('data-bk-end')).toBe('1');
    expect(hrBelowParaBlocks[1].getAttribute('data-bk-start')).toBe('1');
    expect(hrBelowParaBlocks[1].getAttribute('data-bk-end')).toBe('2');

    const fourDashBlocks = parseTopLevelBlocks(renderMarkdownProse('段落\n----'));
    expect(fourDashBlocks.map((el) => el.tagName)).toEqual(['P', 'HR']);
    expect(fourDashBlocks[0].textContent).toBe('段落');

    // 4. Leading YAML frontmatter and ATX headings remain intact alongside Setext-like lines
    const combinedMd = [
      '---',
      'title: "Frontmatter Preserved"',
      '---',
      '',
      '# 一级标题',
      '',
      '## 二级标题',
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

    const combinedHtml = renderMarkdownProse(combinedMd);
    const root = document.createElement('div');
    root.innerHTML = combinedHtml;

    const headings = Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    expect(headings.map((el) => ({ tag: el.tagName, text: el.textContent, id: el.id }))).toEqual([
      { tag: 'H1', text: '一级标题', id: '一级标题' },
      { tag: 'H2', text: '二级标题', id: '二级标题' },
    ]);
    expect(headings[0].getAttribute('data-bk-start')).toBe('4');
    expect(headings[0].getAttribute('data-bk-end')).toBe('5');
    expect(root.querySelectorAll('hr')).toHaveLength(1);
    expect(combinedHtml).not.toContain('Frontmatter Preserved');

    const chunks = renderMarkdownProseChunks(combinedMd, undefined, {
      maxBlocksPerChunk: 1,
    });
    expect(normalizeHtml(chunks.join(''))).toBe(normalizeHtml(combinedHtml));
  });

  it('caches highlight.js output across language aliases and reuses it inside highlightCodeBlockElement', () => {
    const highlightSpy = vi.spyOn(hljs, 'highlight');
    const sampleCode = 'const cacheSentinel = 42;\nexport default cacheSentinel;';

    const first = highlightCodeHtmlCached(sampleCode, 'ts');
    const second = highlightCodeHtmlCached(sampleCode, 'typescript');
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(highlightSpy).toHaveBeenCalledTimes(1);

    // Unsupported language or oversized snippet returns null without caching
    expect(highlightCodeHtmlCached('hello', 'unknown-lang-xyz')).toBeNull();
    expect(highlightCodeHtmlCached('x'.repeat(50_001), 'ts')).toBeNull();

    // Deferred DOM highlight hits the warm cache without re-running hljs.highlight
    const pre = document.createElement('pre');
    pre.setAttribute('data-hljs-lang', 'tsx');
    const code = document.createElement('code');
    code.textContent = sampleCode;
    pre.appendChild(code);

    expect(highlightCodeBlockElement(pre)).toBe(true);
    expect(pre.hasAttribute('data-hljs-lang')).toBe(false);
    expect(code.innerHTML).toBe(first);
    expect(highlightSpy).toHaveBeenCalledTimes(1);
    highlightSpy.mockRestore();
  });

  it('strips leading YAML frontmatter closed by ... as well as ---', () => {
    const md = '---\ntitle: DotDelim\n...\n\n# Body Heading';
    expect(stripLeadingFrontmatter(md)).toBe('\n# Body Heading');
    const html = renderMarkdownProse(md);
    expect(html).not.toContain('DotDelim');
    expect(html).toContain('Body Heading');
  });
});
