import DOMPurify from 'dompurify';
import { t } from '../i18n';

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

export type RichMediaCardKind = 'video' | 'audio' | 'pdf';

export interface MediaCardDomOptions {
  variant: 'inline' | 'block';
  mediaKind: RichMediaCardKind;
  rawSrc: string;
  resolvedUrl: string;
  binaryTarget: string;
  meta: ParsedMediaEmbedMeta;
  onEditSource: () => void;
  readBinaryBase64?: (
    targetOrPath: string
  ) => Promise<{ base64: string; mime: string } | null>;
  onVideoLoadedMetadata?: (video: HTMLVideoElement) => void;
}

export interface MediaCardDomHandle {
  card: HTMLElement;
  destroy: () => void;
}

export function decodeBase64ToBlobUrl(base64: string, mime: string): string | null {
  if (
    !base64 ||
    typeof atob !== 'function' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return null;
  }
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], {
      type: mime || 'application/octet-stream',
    });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export function createMediaCardDom(
  options: MediaCardDomOptions
): MediaCardDomHandle {
  const {
    variant,
    mediaKind,
    rawSrc,
    resolvedUrl,
    binaryTarget,
    meta,
    onEditSource,
    readBinaryBase64,
    onVideoLoadedMetadata,
  } = options;
  const isInline = variant === 'inline';

  const card = document.createElement(isInline ? 'span' : 'figure');
  card.className = isInline
    ? `cm-lp-media-card beread-lp-media-card is-inline is-${mediaKind}`
    : `cm-lp-media-card beread-lp-media-card is-${mediaKind}`;
  card.dataset.mediaKind = mediaKind;
  card.dataset.mediaTarget = rawSrc;
  if (meta.page !== undefined) {
    card.dataset.mediaPage = String(meta.page);
  }

  const blobUrls: string[] = [];
  let destroyed = false;
  let fallbackAttempted = false;

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'cm-lp-media-edit-btn';
  const editLabel = t('编辑源码', 'Edit Source');
  editBtn.textContent = editLabel;
  editBtn.title = editLabel;
  editBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  editBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onEditSource();
  });
  card.appendChild(editBtn);

  const triggerBlobFallback = (
    defaultMime: string,
    applyUrl: (blobUrl: string) => void
  ) => {
    if (
      fallbackAttempted ||
      destroyed ||
      !readBinaryBase64 ||
      !binaryTarget
    ) {
      return;
    }
    fallbackAttempted = true;
    void readBinaryBase64(binaryTarget)
      .then((res) => {
        if (destroyed || !res || !res.base64) {
          return;
        }
        const blobUrl = decodeBase64ToBlobUrl(
          res.base64,
          res.mime || defaultMime
        );
        if (!blobUrl) {
          return;
        }
        if (destroyed) {
          if (
            typeof URL !== 'undefined' &&
            typeof URL.revokeObjectURL === 'function'
          ) {
            URL.revokeObjectURL(blobUrl);
          }
          return;
        }
        blobUrls.push(blobUrl);
        applyUrl(blobUrl);
      })
      .catch(() => {
        // Ignore binary fallback errors; keep native fallback UI
      });
  };

  const titleText = meta.caption || meta.filename || rawSrc;
  const headerTag = isInline ? 'span' : 'div';

  if (mediaKind === 'video') {
    const video = document.createElement('video');
    video.className = 'beread-media-video';
    video.controls = true;
    video.preload = 'metadata';
    video.setAttribute('playsinline', '');
    if (resolvedUrl) {
      video.src = resolvedUrl;
    }
    if (meta.width) {
      video.style.width = `${meta.width}px`;
      video.style.maxWidth = '100%';
    }
    if (meta.height) {
      video.style.height = `${meta.height}px`;
    }
    if (onVideoLoadedMetadata) {
      video.addEventListener('loadedmetadata', () => {
        onVideoLoadedMetadata(video);
      });
    }
    video.addEventListener('error', () => {
      triggerBlobFallback('video/mp4', (blobUrl) => {
        video.src = blobUrl;
      });
    });
    if (!resolvedUrl) {
      triggerBlobFallback('video/mp4', (blobUrl) => {
        video.src = blobUrl;
      });
    }
    card.appendChild(video);

    if (meta.caption) {
      const captionEl = document.createElement(isInline ? 'span' : 'figcaption');
      captionEl.className = 'beread-media-caption';
      captionEl.textContent = meta.caption;
      card.appendChild(captionEl);
    }
  } else if (mediaKind === 'audio') {
    if (meta.width) {
      card.style.maxWidth = `${meta.width}px`;
    }
    const header = document.createElement(headerTag);
    header.className = 'beread-media-header';
    const badge = document.createElement('span');
    badge.className = 'beread-media-badge';
    badge.textContent = 'AUDIO';
    const titleEl = document.createElement('span');
    titleEl.className = 'beread-media-title';
    titleEl.textContent = titleText;
    header.appendChild(badge);
    header.appendChild(titleEl);
    card.appendChild(header);

    const audio = document.createElement('audio');
    audio.className = 'beread-media-audio';
    audio.controls = true;
    audio.preload = 'metadata';
    if (resolvedUrl) {
      audio.src = resolvedUrl;
    }
    audio.addEventListener('error', () => {
      triggerBlobFallback('audio/mpeg', (blobUrl) => {
        audio.src = blobUrl;
      });
    });
    if (!resolvedUrl) {
      triggerBlobFallback('audio/mpeg', (blobUrl) => {
        audio.src = blobUrl;
      });
    }
    card.appendChild(audio);
  } else {
    if (meta.width) {
      card.style.maxWidth = `${meta.width}px`;
    }
    const header = document.createElement(headerTag);
    header.className = 'beread-media-header';
    const badge = document.createElement('span');
    badge.className = 'beread-media-badge';
    badge.textContent = 'PDF';
    const titleEl = document.createElement('span');
    titleEl.className = 'beread-media-title';
    titleEl.textContent = titleText;
    header.appendChild(badge);
    header.appendChild(titleEl);
    if (meta.page !== undefined) {
      const pageBadge = document.createElement('span');
      pageBadge.className = 'beread-media-page-badge';
      pageBadge.textContent = `P.${meta.page}`;
      header.appendChild(pageBadge);
    }
    card.appendChild(header);

    const frameHeight = meta.height ?? 520;
    const iframe = document.createElement('iframe');
    iframe.className = 'beread-media-pdf-frame';
    iframe.title = titleText;
    iframe.height = String(frameHeight);
    iframe.style.height = `${frameHeight}px`;
    iframe.loading = 'lazy';

    const applyPdfBlob = (blobUrl: string) => {
      iframe.src = appendPdfPageHash(blobUrl, meta.page);
    };

    const shouldPreferBlobForPdf =
      Boolean(readBinaryBase64) &&
      (!resolvedUrl || /^(?:asset|tauri):\/\//i.test(resolvedUrl));

    if (shouldPreferBlobForPdf) {
      if (resolvedUrl) {
        iframe.src = appendPdfPageHash(resolvedUrl, meta.page);
      }
      triggerBlobFallback('application/pdf', applyPdfBlob);
    } else if (resolvedUrl) {
      iframe.src = appendPdfPageHash(resolvedUrl, meta.page);
      iframe.addEventListener('error', () => {
        triggerBlobFallback('application/pdf', applyPdfBlob);
      });
    }
    card.appendChild(iframe);
  }

  const destroy = () => {
    destroyed = true;
    if (
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      for (const url of blobUrls) {
        URL.revokeObjectURL(url);
      }
    }
    blobUrls.length = 0;
  };

  return { card, destroy };
}

export interface KatexRenderResult {
  html: string;
  error?: string;
}

export interface MermaidRenderResult {
  svg: string;
  error?: string;
}

export class LruCache<K, V> {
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

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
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
let mermaidInstanceSeq = 0;
let mermaidQueue: Promise<unknown> = Promise.resolve();

const SVG_IDREF_ATTRS = new Set([
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
  'aria-flowto',
  'aria-activedescendant',
  'for',
  'headers',
]);

const SVG_HREF_ATTRS = new Set(['href', 'xlink:href']);

const SVG_TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|(<style\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/style>)|<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

const SVG_ATTR_RE =
  /(\s+)([a-zA-Z_:][\w:.-]*)(\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;

const CSS_URL_REF_RE =
  /url\(\s*(&quot;|&#34;|&#39;|&apos;|["'])?#([^)'"\s]+?)\1\s*\)/gi;

const AT_GROUP_RULE_RE =
  /^@(?:media|supports|layer|container|document|scope|keyframes|-webkit-keyframes|-moz-keyframes)\b/i;

function replaceUrlRefs(
  input: string,
  definedIds: ReadonlySet<string>,
  prefix: string
): string {
  return input.replace(
    CSS_URL_REF_RE,
    (match, quote: string | undefined, id: string) => {
      if (!definedIds.has(id)) {
        return match;
      }
      const q = quote ?? '';
      return `url(${q}#${prefix}${id}${q})`;
    }
  );
}

function rewriteStyleCss(
  css: string,
  definedIds: ReadonlySet<string>,
  prefix: string
): string {
  const withUrls = replaceUrlRefs(css, definedIds, prefix);
  let out = '';
  let i = 0;
  const len = withUrls.length;
  const blockStack: Array<'group' | 'decl'> = [];
  let prelude = '';

  const inDecl = (): boolean =>
    blockStack.length > 0 && blockStack[blockStack.length - 1] === 'decl';

  while (i < len) {
    const ch = withUrls[i];

    if (ch === '/' && withUrls[i + 1] === '*') {
      const end = withUrls.indexOf('*/', i + 2);
      const next = end === -1 ? len : end + 2;
      out += withUrls.slice(i, next);
      i = next;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (withUrls[j] === '\\') {
          j += 2;
          continue;
        }
        if (withUrls[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const rawStr = withUrls.slice(i, j);
      if (!inDecl() && /\[\s*id\s*=\s*$/i.test(prelude)) {
        const inner = rawStr.slice(1, -1);
        if (definedIds.has(inner)) {
          const replaced = `${quote}${prefix}${inner}${quote}`;
          out += replaced;
          prelude += replaced;
          i = j;
          continue;
        }
      }
      out += rawStr;
      if (!inDecl()) {
        prelude += rawStr;
      }
      i = j;
      continue;
    }

    if (ch === '{') {
      const trimmedPrelude = prelude.trim();
      blockStack.push(AT_GROUP_RULE_RE.test(trimmedPrelude) ? 'group' : 'decl');
      prelude = '';
      out += ch;
      i++;
      continue;
    }

    if (ch === '}') {
      blockStack.pop();
      prelude = '';
      out += ch;
      i++;
      continue;
    }

    if (ch === ';') {
      if (!inDecl()) {
        prelude = '';
      }
      out += ch;
      i++;
      continue;
    }

    if (ch === '#' && !inDecl()) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_-]/.test(withUrls[j])) {
        j++;
      }
      const id = withUrls.slice(i + 1, j);
      if (id && definedIds.has(id)) {
        const replaced = `#${prefix}${id}`;
        out += replaced;
        prelude += replaced;
        i = j;
        continue;
      }
    }

    out += ch;
    if (!inDecl()) {
      prelude += ch;
    }
    i++;
  }

  return out;
}

function rewriteTagAttrs(
  tag: string,
  definedIds: ReadonlySet<string>,
  prefix: string
): string {
  return tag.replace(
    SVG_ATTR_RE,
    (
      match,
      ws: string,
      attrName: string,
      eq: string,
      doubleVal: string | undefined,
      singleVal: string | undefined
    ) => {
      const quote = doubleVal !== undefined ? '"' : "'";
      const rawVal = doubleVal ?? singleVal ?? '';
      const lowerName = attrName.toLowerCase();

      if (lowerName === 'id') {
        if (rawVal && definedIds.has(rawVal)) {
          return `${ws}${attrName}${eq}${quote}${prefix}${rawVal}${quote}`;
        }
        return match;
      }

      if (SVG_HREF_ATTRS.has(lowerName)) {
        const trimmed = rawVal.trim();
        if (trimmed.startsWith('#')) {
          const refId = trimmed.slice(1);
          if (definedIds.has(refId)) {
            return `${ws}${attrName}${eq}${quote}#${prefix}${refId}${quote}`;
          }
        }
        return match;
      }

      if (SVG_IDREF_ATTRS.has(lowerName)) {
        let changed = false;
        const rewritten = rawVal.replace(/\S+/g, (token) => {
          if (definedIds.has(token)) {
            changed = true;
            return `${prefix}${token}`;
          }
          return token;
        });
        return changed
          ? `${ws}${attrName}${eq}${quote}${rewritten}${quote}`
          : match;
      }

      if (rawVal.includes('#')) {
        const rewritten = replaceUrlRefs(rawVal, definedIds, prefix);
        if (rewritten !== rawVal) {
          return `${ws}${attrName}${eq}${quote}${rewritten}${quote}`;
        }
      }

      return match;
    }
  );
}

/**
 * Re-prefixes every internal SVG `id` attribute and every reference to it
 * (`url(#...)`, `href`/`xlink:href`, `aria-labelledby`/`aria-describedby`,
 * marker/clip-path/gradient/filter/mask refs, and `<style>` `#id` selectors)
 * so cached SVGs inserted multiple times into the same document never collide.
 */
export function scopeSvgIds(svg: string, prefix: string): string {
  if (!svg || !prefix) {
    return svg;
  }

  const definedIds = new Set<string>();
  const collectIds = (tag: string) => {
    SVG_ATTR_RE.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = SVG_ATTR_RE.exec(tag)) !== null) {
      if (attrMatch[2].toLowerCase() === 'id') {
        const idVal = attrMatch[4] ?? attrMatch[5] ?? '';
        if (idVal) {
          definedIds.add(idVal);
        }
      }
    }
  };

  SVG_TOKEN_RE.lastIndex = 0;
  let tokenMatch: RegExpExecArray | null;
  while ((tokenMatch = SVG_TOKEN_RE.exec(svg)) !== null) {
    const token = tokenMatch[0];
    if (token.startsWith('<!--') || token.startsWith('<![CDATA[')) {
      continue;
    }
    const styleOpen = tokenMatch[1];
    collectIds(styleOpen ?? token);
  }

  if (definedIds.size === 0) {
    return svg;
  }

  SVG_TOKEN_RE.lastIndex = 0;
  return svg.replace(
    SVG_TOKEN_RE,
    (
      token,
      styleOpen: string | undefined,
      styleBody: string | undefined,
      styleClose: string | undefined
    ) => {
      if (token.startsWith('<!--') || token.startsWith('<![CDATA[')) {
        return token;
      }
      if (
        styleOpen !== undefined &&
        styleBody !== undefined &&
        styleClose !== undefined
      ) {
        return `${rewriteTagAttrs(styleOpen, definedIds, prefix)}${rewriteStyleCss(styleBody, definedIds, prefix)}${styleClose}`;
      }
      return rewriteTagAttrs(token, definedIds, prefix);
    }
  );
}

function nextMermaidSvgPrefix(): string {
  return `bm${++mermaidInstanceSeq}-`;
}

function instantiateCachedMermaid(result: MermaidRenderResult): MermaidRenderResult {
  if (!result.svg) {
    return result;
  }
  return {
    ...result,
    svg: scopeSvgIds(result.svg, nextMermaidSvgPrefix()),
  };
}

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
 * Synchronously peeks a cached KaTeX render result without triggering lazy loading.
 */
export function peekCachedKatex(
  latex: string,
  displayMode: boolean
): KatexRenderResult | undefined {
  return katexCache.get(`${displayMode ? 'D' : 'I'}:${latex}`);
}

/**
 * Synchronously peeks a cached Mermaid render result and returns an instance
 * with freshly scoped SVG IDs so callers never collide on DOM insertion.
 */
export function peekCachedMermaid(
  code: string,
  colorMode: RichMediaColorMode
): MermaidRenderResult | undefined {
  const resolvedMode: RichMediaColorMode = colorMode === 'dark' ? 'dark' : 'light';
  const cached = mermaidCache.get(`${resolvedMode}:${code}`);
  return cached ? instantiateCachedMermaid(cached) : undefined;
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
  const resolvedMode: RichMediaColorMode = colorMode === 'dark' ? 'dark' : 'light';
  const cacheKey = `${resolvedMode}:${code}`;
  const cached = mermaidCache.get(cacheKey);
  if (cached) {
    return instantiateCachedMermaid(cached);
  }

  return enqueueMermaid(async () => {
    const queuedCached = mermaidCache.get(cacheKey);
    if (queuedCached) {
      return instantiateCachedMermaid(queuedCached);
    }

    const renderId = `beread-mermaid-${++mermaidRenderSeq}`;
    try {
      const mermaid = await loadMermaid();
      const targetTheme = resolvedMode === 'dark' ? 'dark' : 'default';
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
      const baseResult: MermaidRenderResult = { svg: sanitizedSvg };
      mermaidCache.set(cacheKey, baseResult);
      return instantiateCachedMermaid(baseResult);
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

function applyKatexResultToElement(
  el: HTMLElement,
  src: string,
  result: KatexRenderResult
): void {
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

function decodeMermaidElementSrc(el: HTMLElement): { rawAttr: string; src: string } {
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
  return { rawAttr, src };
}

function applyMermaidResultToElement(
  el: HTMLElement,
  src: string,
  colorMode: RichMediaColorMode,
  result: MermaidRenderResult
): void {
  el.classList.remove('beread-mermaid-pending');
  el.removeAttribute('data-mermaid-stale');
  if (result.error || !result.svg) {
    el.classList.remove('beread-mermaid-rendered');
    el.classList.add('beread-mermaid-error');
    el.setAttribute('data-mermaid-theme', colorMode);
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
 * Synchronously hydrates a KaTeX or Mermaid element when its rendered output is
 * already warm in the shared LRU cache, returning `true` on hit and `false` on miss.
 */
export function tryHydrateRichMediaElementSync(
  el: HTMLElement,
  colorMode: RichMediaColorMode
): boolean {
  if (
    el.classList.contains('beread-math-pending') &&
    el.hasAttribute('data-math-src')
  ) {
    const src = el.getAttribute('data-math-src') ?? '';
    const displayMode = isDisplayMathElement(el);
    const cached = peekCachedKatex(src, displayMode);
    if (!cached) {
      return false;
    }
    applyKatexResultToElement(el, src, cached);
    return true;
  }

  if (
    el.hasAttribute('data-mermaid-src') &&
    (el.classList.contains('beread-mermaid-pending') ||
      el.hasAttribute('data-mermaid-stale') ||
      (el.classList.contains('beread-mermaid-rendered') &&
        el.getAttribute('data-mermaid-theme') !== colorMode))
  ) {
    const { src } = decodeMermaidElementSrc(el);
    const cached = peekCachedMermaid(src, colorMode);
    if (!cached) {
      return false;
    }
    const seq = (mermaidElementRenderSeq.get(el) ?? 0) + 1;
    mermaidElementRenderSeq.set(el, seq);
    applyMermaidResultToElement(el, src, colorMode, cached);
    return true;
  }

  return false;
}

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
  applyKatexResultToElement(el, src, result);
}

async function hydrateMermaidElement(
  el: HTMLElement,
  colorMode: RichMediaColorMode,
  container?: HTMLElement
): Promise<void> {
  const { rawAttr, src } = decodeMermaidElementSrc(el);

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
  applyMermaidResultToElement(el, src, colorMode, result);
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
  if (tryHydrateRichMediaElementSync(el, colorMode)) {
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
      el.hasAttribute('data-mermaid-stale') ||
      (el.classList.contains('beread-mermaid-rendered') &&
        el.getAttribute('data-mermaid-theme') !== colorMode))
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
      '.beread-mermaid-pending[data-mermaid-src], .beread-mermaid-block[data-mermaid-stale][data-mermaid-src], .beread-mermaid-rendered[data-mermaid-src]'
    )
  ).filter(
    (el) =>
      el.classList.contains('beread-mermaid-pending') ||
      el.hasAttribute('data-mermaid-stale') ||
      el.getAttribute('data-mermaid-theme') !== colorMode
  );

  if (mathNodes.length === 0 && mermaidNodes.length === 0) {
    return;
  }

  const tasks: Promise<void>[] = [];

  for (const el of mathNodes) {
    if (!tryHydrateRichMediaElementSync(el, colorMode)) {
      tasks.push(hydrateMathElement(el, container));
    }
  }

  for (const el of mermaidNodes) {
    if (!tryHydrateRichMediaElementSync(el, colorMode)) {
      tasks.push(hydrateMermaidElement(el, colorMode, container));
    }
  }

  await Promise.all(tasks);
}
