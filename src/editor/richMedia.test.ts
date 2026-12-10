import { beforeEach, describe, expect, it, vi } from 'vitest';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({
  default: mermaidMock,
}));

import {
  LruCache,
  appendPdfPageHash,
  classifyMediaKind,
  createMediaCardDom,
  decodeBase64ToBlobUrl,
  hydrateRichMediaElement,
  hydrateRichMediaInContainer,
  parseMediaEmbedMeta,
  peekCachedKatex,
  peekCachedMermaid,
  renderKatexToHtml,
  renderMermaidToSvg,
  scopeSvgIds,
  stripMediaUrlHash,
  tryHydrateRichMediaElementSync,
} from './richMedia';

function extractAllIds(svg: string): string[] {
  const container = document.createElement('div');
  container.innerHTML = svg;
  return Array.from(container.querySelectorAll('[id]')).map(
    (el) => el.getAttribute('id') ?? ''
  );
}

describe('scopeSvgIds', () => {
  it('re-prefixes all internal id definitions and references without corrupting colors, text, or external hrefs', () => {
    const sampleSvg = [
      '<svg id="beread-mermaid-1" aria-labelledby="chart-title chart-sub" aria-describedby="chart-desc">',
      '<!-- <g id="comment-only"></g> -->',
      '<style>',
      '#beread-mermaid-1 { fill: #fff; color: #333333; }',
      '#beread-mermaid-1 .edge { stroke: url(#grad-1); }',
      '@media (prefers-color-scheme: dark) { #beread-mermaid-1 .node { fill: #abc; } }',
      '[id="beread-mermaid-1"] .label { opacity: 1; }',
      '</style>',
      '<title id="chart-title">Title</title>',
      '<desc id="chart-desc">Description</desc>',
      '<g id="chart-sub"></g>',
      '<defs>',
      '  <marker id="beread-mermaid-1_arrow"><path d="M0,0 L10,5 L0,10 z" /></marker>',
      '  <clipPath id="clip-box"><rect width="10" height="10" /></clipPath>',
      '  <linearGradient id="grad-1"><stop offset="0%" stop-color="#fff" /></linearGradient>',
      '  <filter id="shadow"><feGaussianBlur stdDeviation="2" /></filter>',
      '  <g id="reusable-node"><rect width="20" height="20" /></g>',
      '  <g id="fff"></g>',
      '</defs>',
      '<path marker-end="url(#beread-mermaid-1_arrow)" marker-start="url(\'#beread-mermaid-1_arrow\')" clip-path="url(&quot;#clip-box&quot;)" fill="url(#grad-1)" filter="url(#shadow)" style="mask: url(#clip-box); stroke: url(#grad-1)" />',
      '<use href="#reusable-node" xlink:href="#reusable-node" />',
      '<a href="https://example.com#beread-mermaid-1" xlink:href="#external-missing">Link</a>',
      '<text>Literal id="beread-mermaid-1" url(#grad-1) #beread-mermaid-1</text>',
      '</svg>',
    ].join('\n');

    const scoped = scopeSvgIds(sampleSvg, 'bm7-');

    // Definitions re-prefixed
    expect(scoped).toContain('<svg id="bm7-beread-mermaid-1"');
    expect(scoped).toContain('<title id="bm7-chart-title">');
    expect(scoped).toContain('<desc id="bm7-chart-desc">');
    expect(scoped).toContain('<marker id="bm7-beread-mermaid-1_arrow">');
    expect(scoped).toContain('<clipPath id="bm7-clip-box">');
    expect(scoped).toContain('<linearGradient id="bm7-grad-1">');
    expect(scoped).toContain('<filter id="bm7-shadow">');
    expect(scoped).toContain('<g id="bm7-reusable-node">');

    // ARIA IDREFS re-prefixed
    expect(scoped).toContain(
      'aria-labelledby="bm7-chart-title bm7-chart-sub"'
    );
    expect(scoped).toContain('aria-describedby="bm7-chart-desc"');

    // url(#...), marker, clip-path, gradient, filter, inline style re-prefixed
    expect(scoped).toContain('marker-end="url(#bm7-beread-mermaid-1_arrow)"');
    expect(scoped).toContain(
      'marker-start="url(\'#bm7-beread-mermaid-1_arrow\')"'
    );
    expect(scoped).toContain('clip-path="url(&quot;#bm7-clip-box&quot;)"');
    expect(scoped).toContain('fill="url(#bm7-grad-1)"');
    expect(scoped).toContain('filter="url(#bm7-shadow)"');
    expect(scoped).toContain(
      'style="mask: url(#bm7-clip-box); stroke: url(#bm7-grad-1)"'
    );

    // href and xlink:href re-prefixed; external/missing refs untouched
    expect(scoped).toContain(
      '<use href="#bm7-reusable-node" xlink:href="#bm7-reusable-node" />'
    );
    expect(scoped).toContain(
      '<a href="https://example.com#beread-mermaid-1" xlink:href="#external-missing">Link</a>'
    );

    // <style> selectors and url() updated while hex colors stay intact even if id="fff" exists
    expect(scoped).toContain('#bm7-beread-mermaid-1 { fill: #fff; color: #333333; }');
    expect(scoped).toContain('#bm7-beread-mermaid-1 .edge { stroke: url(#bm7-grad-1); }');
    expect(scoped).toContain(
      '@media (prefers-color-scheme: dark) { #bm7-beread-mermaid-1 .node { fill: #abc; } }'
    );
    expect(scoped).toContain('[id="bm7-beread-mermaid-1"] .label { opacity: 1; }');

    // Comments and literal text nodes untouched
    expect(scoped).toContain('<!-- <g id="comment-only"></g> -->');
    expect(scoped).toContain(
      '<text>Literal id="beread-mermaid-1" url(#grad-1) #beread-mermaid-1</text>'
    );
  });

  it('returns input unchanged when svg has no id attributes or empty prefix', () => {
    const plain = '<svg><rect width="10" height="10" /></svg>';
    expect(scopeSvgIds(plain, 'bm1-')).toBe(plain);
    expect(scopeSvgIds('<svg id="a"></svg>', '')).toBe('<svg id="a"></svg>');
  });
});

describe('renderMermaidToSvg caching, unique SVG ids, and theme switching', () => {
  beforeEach(() => {
    mermaidMock.initialize.mockClear();
    mermaidMock.render.mockClear();
  });

  it('re-prefixes cached SVG ids uniquely on every insertion so cache hits never duplicate ids', async () => {
    mermaidMock.render.mockImplementation(async (id: string) => ({
      svg: [
        `<svg id="${id}" aria-labelledby="title-${id}" aria-describedby="desc-${id}">`,
        `<style>#${id} .edge { stroke: url(#grad-${id}); }</style>`,
        `<title id="title-${id}">Flow</title>`,
        `<desc id="desc-${id}">Desc</desc>`,
        '<defs>',
        `  <marker id="${id}_arrow"><path d="M0,0 L4,2 L0,4 z"></path></marker>`,
        `  <clipPath id="clip-${id}"><rect width="10" height="10"></rect></clipPath>`,
        `  <linearGradient id="grad-${id}"><stop offset="0%"></stop></linearGradient>`,
        `  <g id="tpl-${id}"><rect width="5" height="5"></rect></g>`,
        '</defs>',
        `<path marker-end="url(#${id}_arrow)" clip-path="url(#clip-${id})" fill="url(#grad-${id})"></path>`,
        '</svg>',
      ].join(''),
    }));

    const code = 'graph TD; CacheHitA-->CacheHitB;';
    const first = await renderMermaidToSvg(code, 'light');
    const second = await renderMermaidToSvg(code, 'light');

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    // Second call must hit the cache rather than re-running mermaid.render
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);

    const firstIds = extractAllIds(first.svg);
    const secondIds = extractAllIds(second.svg);
    expect(firstIds.length).toBeGreaterThanOrEqual(6);
    expect(secondIds.length).toBe(firstIds.length);

    // Every id in the second insertion must be disjoint from the first
    const firstSet = new Set(firstIds);
    for (const id of secondIds) {
      expect(firstSet.has(id)).toBe(false);
    }

    // Internal references in the cached hit must point to the second insertion's prefixed ids
    const secondRoot = document.createElement('div');
    secondRoot.innerHTML = second.svg;
    const svgEl = secondRoot.querySelector('svg')!;
    const secondIdSet = new Set(secondIds);

    expect(secondIdSet.has(svgEl.getAttribute('aria-labelledby') ?? '')).toBe(true);
    expect(secondIdSet.has(svgEl.getAttribute('aria-describedby') ?? '')).toBe(true);

    const pathEl = secondRoot.querySelector('path[marker-end]')!;
    const markerRef = pathEl.getAttribute('marker-end')?.match(/^url\(#([^)]+)\)$/)?.[1];
    const clipRef = pathEl.getAttribute('clip-path')?.match(/^url\(#([^)]+)\)$/)?.[1];
    const fillRef = pathEl.getAttribute('fill')?.match(/^url\(#([^)]+)\)$/)?.[1];
    expect(markerRef && secondIdSet.has(markerRef)).toBe(true);
    expect(clipRef && secondIdSet.has(clipRef)).toBe(true);
    expect(fillRef && secondIdSet.has(fillRef)).toBe(true);
  });

  it('includes light/dark theme in the cache key and re-renders on theme switch', async () => {
    mermaidMock.render.mockImplementation(async (id: string) => ({
      svg: `<svg id="${id}" data-rendered-id="${id}"><rect width="10" height="10"></rect></svg>`,
    }));

    const code = 'graph LR; ThemeA-->ThemeB;';
    const lightRes = await renderMermaidToSvg(code, 'light');
    const darkRes = await renderMermaidToSvg(code, 'dark');
    const darkCachedRes = await renderMermaidToSvg(code, 'dark');

    expect(lightRes.error).toBeUndefined();
    expect(darkRes.error).toBeUndefined();
    expect(darkCachedRes.error).toBeUndefined();

    // Rendered once for light and once for dark; third call hits dark cache
    expect(mermaidMock.render).toHaveBeenCalledTimes(2);
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ theme: 'dark' })
    );

    const darkIds1 = extractAllIds(darkRes.svg);
    const darkIds2 = extractAllIds(darkCachedRes.svg);
    expect(darkIds1).not.toEqual(darkIds2);
  });

  it('re-hydrates already-rendered mermaid elements when colorMode changes and avoids duplicate ids across identical blocks', async () => {
    mermaidMock.render.mockImplementation(async (id: string) => ({
      svg: `<svg id="${id}"><defs><marker id="m-${id}"></marker></defs><path marker-end="url(#m-${id})"></path></svg>`,
    }));

    const code = 'graph TD; SameBlock-->End;';
    const container = document.createElement('div');
    document.body.appendChild(container);
    try {
      const makeBlock = () => {
        const el = document.createElement('div');
        el.className = 'beread-mermaid-block beread-mermaid-pending';
        el.setAttribute('data-mermaid-src', encodeURIComponent(code));
        return el;
      };
      const blockA = makeBlock();
      const blockB = makeBlock();
      container.append(blockA, blockB);

      await hydrateRichMediaInContainer(container, 'light');
      expect(blockA.getAttribute('data-mermaid-theme')).toBe('light');
      expect(blockB.getAttribute('data-mermaid-theme')).toBe('light');

      const allLightIds = Array.from(container.querySelectorAll('[id]')).map(
        (el) => el.getAttribute('id')
      );
      expect(new Set(allLightIds).size).toBe(allLightIds.length);

      // Theme switch re-renders via hydrateRichMediaElement even without data-mermaid-stale
      await hydrateRichMediaElement(blockA, 'dark');
      expect(blockA.getAttribute('data-mermaid-theme')).toBe('dark');

      // Container hydration picks up remaining blockB whose theme is still light
      await hydrateRichMediaInContainer(container, 'dark');
      expect(blockB.getAttribute('data-mermaid-theme')).toBe('dark');

      const allDarkIds = Array.from(container.querySelectorAll('[id]')).map(
        (el) => el.getAttribute('id')
      );
      expect(new Set(allDarkIds).size).toBe(allDarkIds.length);
    } finally {
      container.remove();
    }
  });
});

describe('media helpers', () => {
  it('classifies media kinds, strips hashes, appends PDF pages, and parses embed metadata', () => {
    expect(classifyMediaKind('assets/pic.webp?v=2#top')).toBe('image');
    expect(classifyMediaKind('assets/demo.mp4#t=5')).toBe('video');
    expect(classifyMediaKind('assets/audio.flac')).toBe('audio');
    expect(classifyMediaKind('docs/paper.pdf#page=3')).toBe('pdf');
    expect(classifyMediaKind('notes/Node.js.md')).toBeNull();

    expect(stripMediaUrlHash('assets/pic.png?v=1#frag')).toBe('assets/pic.png?v=1');
    expect(appendPdfPageHash('assets/doc.pdf', 4)).toBe('assets/doc.pdf#page=4');
    expect(appendPdfPageHash('assets/doc.pdf#zoom=100', 4)).toBe(
      'assets/doc.pdf#zoom=100&page=4'
    );
    expect(appendPdfPageHash('assets/doc.pdf#page=2', 4)).toBe(
      'assets/doc.pdf#page=2'
    );

    expect(parseMediaEmbedMeta('docs/paper.pdf#page=7', 'Architecture|640x360')).toEqual({
      caption: 'Architecture',
      width: 640,
      height: 360,
      page: 7,
      filename: 'paper.pdf',
    });
  });

  it('evicts least-recently-used entries in LruCache', () => {
    const cache = new LruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
  });

  it('decodes base64 to Blob URLs and creates inline/block media card DOM with cleanup', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createMock = vi.fn(() => 'blob:mock-media-1');
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;

    try {
      expect(decodeBase64ToBlobUrl('', 'video/mp4')).toBeNull();
      expect(decodeBase64ToBlobUrl('SGVsbG8=', 'video/mp4')).toBe(
        'blob:mock-media-1'
      );
      expect(createMock).toHaveBeenCalledTimes(1);

      const onEditBlock = vi.fn();
      const blockHandle = createMediaCardDom({
        variant: 'block',
        mediaKind: 'pdf',
        rawSrc: 'docs/paper.pdf#page=2',
        resolvedUrl: 'asset://vault/docs/paper.pdf',
        binaryTarget: '/vault/docs/paper.pdf',
        meta: parseMediaEmbedMeta('docs/paper.pdf#page=2', 'Spec|600x400'),
        onEditSource: onEditBlock,
        readBinaryBase64: vi
          .fn()
          .mockResolvedValue({ base64: 'JVBERg==', mime: 'application/pdf' }),
      });

      expect(blockHandle.card.tagName).toBe('FIGURE');
      expect(blockHandle.card.className).toBe(
        'cm-lp-media-card beread-lp-media-card is-pdf'
      );
      expect(blockHandle.card.dataset.mediaPage).toBe('2');
      expect(
        blockHandle.card.querySelector('div.beread-media-header')
      ).not.toBeNull();

      await Promise.resolve();
      const iframe = blockHandle.card.querySelector<HTMLIFrameElement>(
        'iframe.beread-media-pdf-frame'
      );
      expect(iframe?.getAttribute('src')).toBe('blob:mock-media-1#page=2');

      blockHandle.card
        .querySelector<HTMLButtonElement>('.cm-lp-media-edit-btn')
        ?.click();
      expect(onEditBlock).toHaveBeenCalledTimes(1);

      blockHandle.destroy();
      expect(revokeMock).toHaveBeenCalledWith('blob:mock-media-1');

      const inlineHandle = createMediaCardDom({
        variant: 'inline',
        mediaKind: 'video',
        rawSrc: 'assets/clip.mp4',
        resolvedUrl: 'https://example.com/clip.mp4',
        binaryTarget: 'assets/clip.mp4',
        meta: parseMediaEmbedMeta('assets/clip.mp4', 'Demo|320'),
        onEditSource: vi.fn(),
      });
      expect(inlineHandle.card.tagName).toBe('SPAN');
      expect(inlineHandle.card.className).toBe(
        'cm-lp-media-card beread-lp-media-card is-inline is-video'
      );
      expect(
        inlineHandle.card.querySelector('span.beread-media-caption')?.textContent
      ).toBe('Demo');
      inlineHandle.destroy();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('supports LruCache delete and clear operations', () => {
    const cache = new LruCache<string, number>(3);
    cache.set('x', 10);
    cache.set('y', 20);
    expect(cache.delete('x')).toBe(true);
    expect(cache.delete('x')).toBe(false);
    expect(cache.get('x')).toBeUndefined();
    expect(cache.get('y')).toBe(20);
    cache.clear();
    expect(cache.get('y')).toBeUndefined();
  });
});

describe('synchronous rich media cache peek and hydration', () => {
  beforeEach(() => {
    mermaidMock.initialize.mockClear();
    mermaidMock.render.mockClear();
  });

  it('peeks warmed KaTeX entries and hydrates pending math elements synchronously', async () => {
    const tex = 'x^2 + y^2 = z^2';
    expect(peekCachedKatex(tex, false)).toBeUndefined();

    const pendingEl = document.createElement('span');
    pendingEl.className = 'beread-math-inline beread-math-pending';
    pendingEl.setAttribute('data-math-src', tex);
    pendingEl.setAttribute('data-math-display', 'false');
    expect(tryHydrateRichMediaElementSync(pendingEl, 'light')).toBe(false);
    expect(pendingEl.classList.contains('beread-math-pending')).toBe(true);

    const rendered = await renderKatexToHtml(tex, false);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('katex');

    const peeked = peekCachedKatex(tex, false);
    expect(peeked).toEqual(rendered);
    expect(peekCachedKatex(tex, true)).toBeUndefined();

    expect(tryHydrateRichMediaElementSync(pendingEl, 'light')).toBe(true);
    expect(pendingEl.classList.contains('beread-math-pending')).toBe(false);
    expect(pendingEl.classList.contains('beread-math-rendered')).toBe(true);
    expect(pendingEl.innerHTML).toContain('katex');
  });

  it('peeks warmed Mermaid entries with uniquely scoped SVG IDs and hydrates synchronously', async () => {
    mermaidMock.render.mockImplementation(async (id: string) => ({
      svg: `<svg id="${id}"><defs><marker id="arr-${id}"></marker></defs><path marker-end="url(#arr-${id})"></path></svg>`,
    }));

    const code = 'graph TD; SyncA-->SyncB;';
    expect(peekCachedMermaid(code, 'light')).toBeUndefined();

    const el1 = document.createElement('div');
    el1.className = 'beread-mermaid-block beread-mermaid-pending';
    el1.setAttribute('data-mermaid-src', encodeURIComponent(code));
    expect(tryHydrateRichMediaElementSync(el1, 'light')).toBe(false);

    await renderMermaidToSvg(code, 'light');
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);

    const peekA = peekCachedMermaid(code, 'light');
    const peekB = peekCachedMermaid(code, 'light');
    expect(peekA?.svg).toBeTruthy();
    expect(peekB?.svg).toBeTruthy();
    expect(extractAllIds(peekA!.svg)).not.toEqual(extractAllIds(peekB!.svg));
    expect(peekCachedMermaid(code, 'dark')).toBeUndefined();

    expect(tryHydrateRichMediaElementSync(el1, 'light')).toBe(true);
    expect(el1.classList.contains('beread-mermaid-pending')).toBe(false);
    expect(el1.classList.contains('beread-mermaid-rendered')).toBe(true);
    expect(el1.getAttribute('data-mermaid-theme')).toBe('light');

    const el2 = document.createElement('div');
    el2.className = 'beread-mermaid-block beread-mermaid-pending';
    el2.setAttribute('data-mermaid-src', encodeURIComponent(code));
    expect(tryHydrateRichMediaElementSync(el2, 'light')).toBe(true);

    // Every sync hydration gets disjoint SVG IDs and never re-invokes mermaid.render
    expect(extractAllIds(el1.innerHTML)).not.toEqual(extractAllIds(el2.innerHTML));
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);

    // Theme mismatch misses sync cache until dark theme is warmed
    expect(tryHydrateRichMediaElementSync(el1, 'dark')).toBe(false);
  });
});
