import DOMPurify from 'dompurify';

export type RichMediaColorMode = 'light' | 'dark';

export type MediaKind = 'image' | 'video' | 'audio' | 'pdf';

export interface ParsedMediaEmbedMeta {
  caption: string;
  width?: number;
  height?: number;
  page?: number;
  filename: string;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|heic|heif|tiff?)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|ogv)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|m4a|aac|flac)$/i;
const PDF_EXT_RE = /\.pdf$/i;

/**
 * Classifies a local path or URL into a multimedia kind (`image`, `video`,
 * `audio`, `pdf`) based on its extension (ignoring query string and hash) or
 * data-URI MIME prefix.
 */
export function classifyMediaKind(urlOrPath: string): MediaKind | null {
  if (!urlOrPath) return null;
  const trimmed = urlOrPath.trim();
  if (!trimmed) return null;

  if (/^data:image\//i.test(trimmed)) return 'image';
  if (/^data:video\//i.test(trimmed)) return 'video';
  if (/^data:audio\//i.test(trimmed)) return 'audio';
  if (/^data:application\/pdf\b/i.test(trimmed)) return 'pdf';

  const cleanPath = trimmed.split('#')[0].split('?')[0].trim();
  if (!cleanPath) return null;

  if (IMAGE_EXT_RE.test(cleanPath)) return 'image';
  if (VIDEO_EXT_RE.test(cleanPath)) return 'video';
  if (AUDIO_EXT_RE.test(cleanPath)) return 'audio';
  if (PDF_EXT_RE.test(cleanPath)) return 'pdf';
  return null;
}

/**
 * Strips the `#hash` fragment from a media URL or path while preserving the
 * path and any query parameters.
 */
export function stripMediaUrlHash(urlOrPath: string): string {
  const hashIdx = urlOrPath.indexOf('#');
  return hashIdx === -1 ? urlOrPath : urlOrPath.slice(0, hashIdx);
}

/**
 * Appends `#page=N` (or `&page=N` if a hash already exists without `page=`)
 * to a PDF URL.
 */
export function appendPdfPageHash(url: string, page?: number): string {
  if (!url || !page || !Number.isFinite(page) || page < 1) {
    return url;
  }
  const normalizedPage = Math.floor(page);
  const hashIdx = url.indexOf('#');
  if (hashIdx === -1) {
    return `${url}#page=${normalizedPage}`;
  }
  const fragment = url.slice(hashIdx + 1);
  if (/(?:^|&)page=\d+/i.test(fragment)) {
    return url;
  }
  return fragment.length > 0
    ? `${url}&page=${normalizedPage}`
    : `${url}page=${normalizedPage}`;
}

function extractPageFromFragment(fragment: string): number | undefined {
  if (!fragment) return undefined;
  const clean = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  const match = clean.match(/(?:^|&)page=(\d+)/i);
  if (!match) return undefined;
  const page = parseInt(match[1], 10);
  return Number.isFinite(page) && page >= 1 ? page : undefined;
}

function extractMediaFilename(urlOrPath: string): string {
  const clean = urlOrPath.split('#')[0].split('?')[0].replace(/\\/g, '/').replace(/\/+$/, '');
  const slashIdx = clean.lastIndexOf('/');
  const rawBase = slashIdx === -1 ? clean : clean.slice(slashIdx + 1);
  if (!rawBase) return '';
  try {
    return decodeURIComponent(rawBase);
  } catch {
    return rawBase;
  }
}

/**
 * Parses multimedia embed metadata from target/alt/alias/heading tokens:
 * supports `|640`, `|640x360`, `|Caption|640`, `|Caption|640x360`, and `#page=N`.
 */
export function parseMediaEmbedMeta(
  rawTarget: string,
  rawAliasOrAlt = '',
  rawHeading = ''
): ParsedMediaEmbedMeta {
  const filename = extractMediaFilename(rawTarget);
  const hashIdx = rawTarget.indexOf('#');
  const targetHash = hashIdx === -1 ? '' : rawTarget.slice(hashIdx + 1);
  const page =
    extractPageFromFragment(rawHeading) ?? extractPageFromFragment(targetHash);

  const trimmed = rawAliasOrAlt.trim();
  if (!trimmed) {
    return {
      caption: '',
      ...(page !== undefined ? { page } : {}),
      filename,
    };
  }

  const dimOnly = trimmed.match(/^(\d+)(?:x(\d+))?$/i);
  if (dimOnly) {
    const width = parseInt(dimOnly[1], 10);
    const height = dimOnly[2] ? parseInt(dimOnly[2], 10) : undefined;
    return {
      caption: '',
      ...(Number.isFinite(width) && width > 0 ? { width } : {}),
      ...(height !== undefined && Number.isFinite(height) && height > 0
        ? { height }
        : {}),
      ...(page !== undefined ? { page } : {}),
      filename,
    };
  }

  const pipeDim = trimmed.match(/^(.*)\|(\d+)(?:x(\d+))?$/i);
  if (pipeDim) {
    const caption = pipeDim[1].trim();
    const width = parseInt(pipeDim[2], 10);
    const height = pipeDim[3] ? parseInt(pipeDim[3], 10) : undefined;
    return {
      caption,
      ...(Number.isFinite(width) && width > 0 ? { width } : {}),
      ...(height !== undefined && Number.isFinite(height) && height > 0
        ? { height }
        : {}),
      ...(page !== undefined ? { page } : {}),
      filename,
    };
  }

  return {
    caption: trimmed,
    ...(page !== undefined ? { page } : {}),
    filename,
  };
}

export interface KatexRenderResult {
  html: string;
  error?: string;
}

export interface MermaidRenderResult {
  svg: string;
  error?: string;
}

class LruCache<K, V> {
  private readonly maxEntries: number;
  private readonly map = new Map<K, V>();

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) {
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
  }
}

const KATEX_CACHE_MAX = 500;
const MERMAID_CACHE_MAX = 100;

const katexCache = new LruCache<string, KatexRenderResult>(KATEX_CACHE_MAX);
const mermaidCache = new LruCache<string, MermaidRenderResult>(MERMAID_CACHE_MAX);

interface KatexLike {
  renderToString(
    tex: string,
    options?: {
      displayMode?: boolean;
      throwOnError?: boolean;
      strict?: boolean | string;
      output?: 'html' | 'mathml' | 'htmlAndMathml';
    }
  ): string;
}

interface MermaidLike {
  initialize(config: {
    securityLevel?: 'strict' | 'loose' | 'antiscript' | 'sandbox';
    startOnLoad?: boolean;
    theme?: 'default' | 'dark' | 'forest' | 'neutral' | 'base' | 'null';
  }): void;
  render(id: string, text: string): Promise<{ svg: string }>;
}

let katexLoaderPromise: Promise<KatexLike> | null = null;
let mermaidLoaderPromise: Promise<MermaidLike> | null = null;
let lastMermaidTheme: 'dark' | 'default' | null = null;
let mermaidRenderSeq = 0;
let mermaidQueue: Promise<unknown> = Promise.resolve();

function loadKatex(): Promise<KatexLike> {
  if (!katexLoaderPromise) {
    katexLoaderPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ])
      .then(([mod]) => {
        const m = mod as unknown as { default?: KatexLike } & KatexLike;
        return m.default ?? m;
      })
      .catch((err) => {
        katexLoaderPromise = null;
        throw err;
      });
  }
  return katexLoaderPromise;
}

function loadMermaid(): Promise<MermaidLike> {
  if (!mermaidLoaderPromise) {
    mermaidLoaderPromise = import('mermaid')
      .then((mod) => {
        const m = mod as unknown as { default?: MermaidLike } & MermaidLike;
        return m.default ?? m;
      })
      .catch((err) => {
        mermaidLoaderPromise = null;
        throw err;
      });
  }
  return mermaidLoaderPromise;
}

function enqueueMermaid<T>(task: () => Promise<T>): Promise<T> {
  const next = mermaidQueue.then(task, task);
  mermaidQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Lazily loads KaTeX + stylesheet on first call and renders LaTeX to HTML+MathML
 * with an LRU cache (max 500 entries).
 */
export async function renderKatexToHtml(
  latex: string,
  displayMode: boolean
): Promise<KatexRenderResult> {
  const cacheKey = `${displayMode ? 'D' : 'I'}:${latex}`;
  const cached = katexCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  try {
    const katex = await loadKatex();
    const html = katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      output: 'htmlAndMathml',
    });
    const result: KatexRenderResult = { html };
    katexCache.set(cacheKey, result);
    return result;
  } catch (err) {
    return { html: '', error: formatError(err) };
  }
}

/**
 * Lazily loads Mermaid on first call and renders diagrams sequentially
 * (never overlapping concurrent `mermaid.render()` calls), with DOMPurify SVG
 * sanitization and an LRU cache (max 100 entries).
 */
export async function renderMermaidToSvg(
  code: string,
  colorMode: RichMediaColorMode
): Promise<MermaidRenderResult> {
  const cacheKey = `${colorMode}:${code}`;
  const cached = mermaidCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  return enqueueMermaid(async () => {
    const queuedCached = mermaidCache.get(cacheKey);
    if (queuedCached) {
      return queuedCached;
    }

    const renderId = `beread-mermaid-${++mermaidRenderSeq}`;
    try {
      const mermaid = await loadMermaid();
      const targetTheme = colorMode === 'dark' ? 'dark' : 'default';
      if (lastMermaidTheme !== targetTheme) {
        mermaid.initialize({
          securityLevel: 'strict',
          startOnLoad: false,
          theme: targetTheme,
        });
        lastMermaidTheme = targetTheme;
      }

      const { svg } = await mermaid.render(renderId, code);
      const sanitizedSvg = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: ['foreignObject'],
      });
      const result: MermaidRenderResult = { svg: sanitizedSvg };
      mermaidCache.set(cacheKey, result);
      return result;
    } catch (err) {
      return { svg: '', error: formatError(err) };
    } finally {
      if (typeof document !== 'undefined') {
        document.getElementById(`d${renderId}`)?.remove();
      }
    }
  });
}

function isDisplayMathElement(el: Element): boolean {
  const displayAttr =
    el.getAttribute('data-math-display') ?? el.getAttribute('data-display');
  if (displayAttr !== null) {
    return (
      displayAttr === 'true' || displayAttr === '1' || displayAttr === 'block'
    );
  }
  return el.classList.contains('beread-math-block') || el.tagName === 'DIV';
}

const mermaidElementRenderSeq = new WeakMap<HTMLElement, number>();

async function hydrateMathElement(
  el: HTMLElement,
  container?: HTMLElement
): Promise<void> {
  const src = el.getAttribute('data-math-src') ?? '';
  const displayMode = isDisplayMathElement(el);
  const result = await renderKatexToHtml(src, displayMode);
  if (!el.isConnected || (container && !container.contains(el))) {
    return;
  }
  if ((el.getAttribute('data-math-src') ?? '') !== src) {
    return;
  }
  el.classList.remove('beread-math-pending');
  if (result.error || !result.html) {
    el.classList.remove('beread-math-rendered');
    el.classList.add('beread-math-error');
    el.textContent = src;
    if (result.error) {
      el.setAttribute('title', result.error);
    }
  } else {
    el.innerHTML = result.html;
    el.classList.remove('beread-math-error');
    el.classList.add('beread-math-rendered');
    el.removeAttribute('title');
  }
}

async function hydrateMermaidElement(
  el: HTMLElement,
  colorMode: RichMediaColorMode,
  container?: HTMLElement
): Promise<void> {
  const rawAttr = el.getAttribute('data-mermaid-src') ?? '';
  let src = rawAttr;
  try {
    src = decodeURIComponent(rawAttr);
  } catch {
    src = rawAttr;
  }
  if (!src) {
    src = el.querySelector('pre.beread-mermaid-fallback code')?.textContent ?? '';
  }

  const seq = (mermaidElementRenderSeq.get(el) ?? 0) + 1;
  mermaidElementRenderSeq.set(el, seq);

  const result = await renderMermaidToSvg(src, colorMode);
  if (!el.isConnected || (container && !container.contains(el))) {
    return;
  }
  if (mermaidElementRenderSeq.get(el) !== seq) {
    return;
  }
  if ((el.getAttribute('data-mermaid-src') ?? '') !== rawAttr) {
    return;
  }
  el.classList.remove('beread-mermaid-pending');
  el.removeAttribute('data-mermaid-stale');
  if (result.error || !result.svg) {
    el.classList.remove('beread-mermaid-rendered');
    el.classList.add('beread-mermaid-error');
    const pre = document.createElement('pre');
    pre.className = 'beread-mermaid-error-source';
    pre.textContent = src;
    el.replaceChildren(pre);
    if (result.error) {
      el.setAttribute('data-mermaid-error', result.error);
      el.setAttribute('title', result.error);
    }
  } else {
    el.innerHTML = result.svg;
    el.classList.remove('beread-mermaid-error');
    el.classList.add('beread-mermaid-rendered');
    el.setAttribute('data-mermaid-theme', colorMode);
    el.removeAttribute('data-mermaid-error');
    el.removeAttribute('title');
  }
}

/**
 * Hydrates a single pending KaTeX or pending/stale Mermaid placeholder element.
 * Intended for viewport-gated IntersectionObserver hydration.
 */
export async function hydrateRichMediaElement(
  el: HTMLElement,
  colorMode: RichMediaColorMode
): Promise<void> {
  if (!el.isConnected) {
    return;
  }
  if (
    el.classList.contains('beread-math-pending') &&
    el.hasAttribute('data-math-src')
  ) {
    await hydrateMathElement(el);
    return;
  }
  if (
    el.hasAttribute('data-mermaid-src') &&
    (el.classList.contains('beread-mermaid-pending') ||
      el.hasAttribute('data-mermaid-stale'))
  ) {
    await hydrateMermaidElement(el, colorMode);
  }
}

/**
 * Hydrates pending KaTeX (`.beread-math-pending[data-math-src]`) and Mermaid
 * (`.beread-mermaid-pending[data-mermaid-src]`) placeholders inside `container`.
 * No-ops without loading KaTeX/Mermaid if no matching placeholders exist.
 */
export async function hydrateRichMediaInContainer(
  container: HTMLElement,
  colorMode: RichMediaColorMode
): Promise<void> {
  const mathNodes = Array.from(
    container.querySelectorAll<HTMLElement>('.beread-math-pending[data-math-src]')
  );
  const mermaidNodes = Array.from(
    container.querySelectorAll<HTMLElement>(
      '.beread-mermaid-pending[data-mermaid-src], .beread-mermaid-block[data-mermaid-stale][data-mermaid-src]'
    )
  );

  if (mathNodes.length === 0 && mermaidNodes.length === 0) {
    return;
  }

  const tasks: Promise<void>[] = [];

  for (const el of mathNodes) {
    tasks.push(hydrateMathElement(el, container));
  }

  for (const el of mermaidNodes) {
    tasks.push(hydrateMermaidElement(el, colorMode, container));
  }

  await Promise.all(tasks);
}
