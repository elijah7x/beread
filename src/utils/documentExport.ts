import DOMPurify from 'dompurify';
import tokensCss from '../styles/tokens.css?raw';
import themesCss from '../styles/themes.css?raw';
import shadowBridgeCss from '../styles/shadowBridge.css?raw';
import {
  isFrontmatterSegment,
  segmentMarkdownDocument,
  type DetectedDocumentSegment,
} from '../html_blocks/detector';
import { FRONTMATTER_RE } from '../editor/frontmatter';
import { preloadHighlightLanguages } from '../editor/hljs';
import {
  extractFrontmatterMeta,
  extractMarkdownFootnotes,
  extractMarkdownReferences,
  flattenNestedNoteEmbeds,
  renderMarkdownProse,
  sliceEmbedHeadingSection,
  stripLeadingFrontmatter,
  type MarkdownFootnoteMap,
  type MarkdownReferenceMap,
} from '../editor/markdownRenderer';
import { renderKatexToHtml, renderMermaidToSvg } from '../editor/richMedia';
import type { TreeNode } from '../types';
import {
  createHeadingSlugger,
  resolveRelativeMarkdownLink,
  resolveWikilinkTarget,
} from './markdownLink';

export const EXPORT_MAX_SINGLE_ASSET_BYTES = 20 * 1024 * 1024;
export const EXPORT_MAX_TOTAL_ASSET_BYTES = 100 * 1024 * 1024;

export interface FrontmatterSummaryEntry {
  key: string;
  value: string;
}

export interface FrontmatterSummary {
  entries: FrontmatterSummaryEntry[];
  count: number;
  previewText: string;
}

export interface BuildStandaloneHtmlOptions {
  title: string;
  markdown: string;
  filePath: string;
  vaultPath: string;
  /** @deprecated Theme presets have been removed; ignored if provided. */
  themePreset?: string;
  colorMode: 'light' | 'dark';
  readBinaryBase64?: (absPath: string) => Promise<string | null>;
  getAssetByteSize?: (absPath: string) => Promise<number | null> | number | null;
  maxAssetBytes?: number;
  maxTotalAssetBytes?: number;
  readNoteContent?: (absPath: string) => Promise<string | null>;
  tree?: TreeNode[];
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
  ico: 'image/x-icon', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', pdf: 'application/pdf',
};

const HTML_BLOCK_EXPORT_PURIFY_CONFIG = {
  FORCE_BODY: true,
  ADD_TAGS: ['style', 'input'],
  ADD_ATTR: ['type', 'checked', 'disabled', 'class', 'style', 'aria-hidden', 'aria-label', 'role', 'target', 'rel'],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'noscript', 'foreignObject', 'base', 'meta', 'link'],
  ALLOWED_URI_REGEXP:
    /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|asset|tauri):|data:image\/(?:png|jpe?g|gif|webp|svg\+xml|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

const escapeHtml = (str: string): string =>
  str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function guessImageMime(pathStr: string): string {
  const clean = pathStr.split('#')[0].split('?')[0];
  const dot = clean.lastIndexOf('.');
  return dot === -1 ? 'application/octet-stream' : (MIME_BY_EXT[clean.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream');
}

function isLocalAssetSrc(rawSrc: string): boolean {
  const t = rawSrc.trim();
  return Boolean(t) && !t.startsWith('#') && !t.startsWith('//') && !/^(?:https?|data|blob|mailto|tel|javascript|asset|tauri):/i.test(t);
}

const escapeCssForStyleTag = (css: string): string => css.replace(/<\/style/gi, '<\\/style');
const sanitizeExportHtmlBlock = (rawHtml: string): string => DOMPurify.sanitize(rawHtml, HTML_BLOCK_EXPORT_PURIFY_CONFIG);

const EXPORT_ONLY_CSS = `:root {
  --header-h: 0px;
  --beread-panel-alpha: 1;
  --beread-tray-alpha: 1;
  --beread-bg-window: #f5f6f8;
  --beread-bg-tray: #ffffff;
  --beread-bg-canvas: #ffffff;
  --beread-doc-subblock-gap: 8px;
  --beread-doc-li-gap: var(--beread-doc-subblock-gap, 8px);
}
:root[data-color-mode='dark'] {
  --beread-panel-alpha: 1;
  --beread-tray-alpha: 1;
  --beread-bg-window: #161719;
  --beread-bg-tray: #1e1f22;
  --beread-bg-canvas: #1e1e20;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  background-color: var(--beread-bg-canvas);
  color: var(--beread-doc-text, var(--beread-text-primary));
  font-family: var(--beread-font-sans);
  -webkit-font-smoothing: antialiased;
}
.beread-export-page { max-width: var(--beread-doc-page-width, 820px); margin: 0 auto; padding: 52px 36px 88px; }
.beread-export-frontmatter {
  margin: 0 0 28px; padding: 12px 16px;
  border: 1px solid var(--beread-border-subtle); border-radius: 8px;
  background-color: var(--beread-bg-muted);
  display: grid; grid-template-columns: auto 1fr; gap: 6px 16px;
  font-family: var(--beread-font-sans); font-size: 13px; line-height: 1.5;
}
.beread-export-frontmatter dt { color: var(--beread-doc-muted, var(--beread-text-secondary)); font-weight: 500; }
.beread-export-frontmatter dd { margin: 0; color: var(--beread-doc-text, var(--beread-text-primary)); word-break: break-word; }
.beread-export-html-block { margin: 20px 0; }
.beread-prose .beread-code-copy-btn,
.beread-prose .beread-table-xbar,
.beread-prose li.beread-li-foldable::before { display: none; }
.beread-prose .beread-table-wrap { scrollbar-width: auto; }
.beread-prose .beread-table-wrap::-webkit-scrollbar { display: revert; }
.beread-prose blockquote[data-callout-foldable='true'] > .beread-callout-title { cursor: default; }
.beread-prose blockquote[data-callout-foldable='true'] > .beread-callout-title::after { display: none; }
.beread-prose blockquote[data-callout-foldable='true'][data-callout-collapsed='true'] > :not(.beread-callout-title) { display: revert; }
.beread-prose li { position: relative; margin-bottom: var(--beread-doc-subblock-gap, 8px); }
.beread-prose li:last-child { margin-bottom: 0; }
.beread-prose li > p { margin-top: 0; margin-bottom: var(--beread-doc-subblock-gap, 8px); }
.beread-prose li > p:last-child { margin-bottom: 0; }
.beread-prose blockquote > :is(p, ul, ol) {
  margin-top: 0;
  margin-bottom: var(--beread-doc-subblock-gap, 8px);
}
.beread-prose blockquote > p {
  line-height: var(--beread-reading-line-height, 1.65);
}
.beread-prose blockquote > :last-child,
.beread-prose blockquote > p:last-child { margin-bottom: 0; }
.beread-prose .beread-obs-comment,
.beread-obs-comment { display: none !important; }
@media print {
  :root,
  :root[data-color-mode='dark'],
  [data-color-mode='dark'] {
    color-scheme: light;
    --beread-bg-canvas: #ffffff;
    --beread-bg-window: #ffffff;
    --beread-bg-tray: #ffffff;
    --beread-bg-card: #f7f8fa;
    --beread-bg-muted: #f2f4f7;
    --beread-bg-code: #f5f6f8;
    --beread-text-primary: #111111;
    --beread-text-secondary: #595b5f;
    --beread-text-tertiary: #6e7172;
    --beread-text-quote: #4a4d52;
    --beread-text-code: #303335;
    --beread-doc-text: #111111;
    --beread-doc-muted: #595b5f;
    --beread-doc-faint: #6e7172;
    --beread-doc-code-color: #1f2225;
    --beread-doc-code-bg: rgba(15, 23, 42, 0.045);
    --beread-doc-code-border: rgba(15, 23, 42, 0.09);
    --beread-doc-pre-color: #4c4d50;
    --beread-border-subtle: rgba(0, 0, 0, 0.08);
    --beread-border-default: rgba(0, 0, 0, 0.12);
    --beread-rim-subtle: rgba(68, 82, 97, 0.12);
  }
  html, body { background: #ffffff !important; color: #111111 !important; }
  .beread-export-page { max-width: none; padding: 0; }
  .beread-prose { color: #111111; font-size: 11pt; line-height: 1.6; }
  .beread-prose h1, .beread-prose h2, .beread-prose h3,
  .beread-prose h4, .beread-prose h5, .beread-prose h6 { break-after: avoid; page-break-after: avoid; }
  .beread-prose pre, .beread-prose .beread-code-block, .beread-prose blockquote,
  .beread-prose table, .beread-prose figure, .beread-export-html-block { break-inside: avoid; page-break-inside: avoid; }
  .beread-prose .beread-table-frame,
  .beread-prose .beread-table-wrap { width: 100% !important; max-width: 100% !important; overflow: visible !important; }
  .beread-prose .beread-table-xbar { display: none !important; }
  .beread-prose .beread-table-wrap > table,
  .beread-prose table[data-smart-cols='true'] { width: 100% !important; table-layout: auto !important; }
  .beread-prose th,
  .beread-prose td { min-width: 0 !important; }
  .beread-prose blockquote:not(.beread-callout):not([data-callout])::before,
  .beread-prose blockquote[data-callout]::before,
  .beread-prose hr::before,
  .beread-prose mark,
  .beread-prose .beread-mark,
  .beread-prose .beread-diff-line { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .beread-prose pre { white-space: pre-wrap; word-break: break-word; }
  .beread-prose a { color: inherit; }
}`;

const EXPORT_DOCUMENT_CSS = [tokensCss, themesCss, EXPORT_ONLY_CSS]
  .map((css) => escapeCssForStyleTag(css.trim()))
  .join('\n\n');
const EXPORT_SHADOW_EXTRA_CSS = `:where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]) > :is(p, ul, ol)) {
  margin-top: 0;
  margin-bottom: var(--beread-doc-subblock-gap, 8px);
}
:where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]) > p) {
  line-height: var(--beread-reading-line-height, 1.65);
}
:where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]) > :last-child) {
  margin-bottom: 0;
}
@media print { :where(.beread-html-root:has(table)) { overflow: visible; } }`;
const EXPORT_SHADOW_BASE_CSS = `${escapeCssForStyleTag(shadowBridgeCss.trim())}\n${EXPORT_SHADOW_EXTRA_CSS}`;

const ASSET_READ_CONCURRENCY = 6;
const EXPORT_ASSET_MARKER_RE = /asset:\/\/beread-export-asset-\d+\//g;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await mapper(items[current], current);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function formatFrontmatterValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(formatFrontmatterValue).filter(Boolean).join(', ');
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Lazily parses a YAML frontmatter segment into a summary entry list, loading
 * the `yaml` package on demand so it stays out of the startup bundle.
 */
export async function parseFrontmatterSummary(rawFrontmatter: string): Promise<FrontmatterSummary> {
  const match = rawFrontmatter.match(FRONTMATTER_RE);
  if (!match) return { entries: [], count: 0, previewText: 'YAML 属性' };
  const body = match[1];
  if (!body?.trim()) return { entries: [], count: 0, previewText: '空属性' };
  try {
    const { parse } = await import('yaml');
    const parsed: unknown = parse(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { entries: [], count: 0, previewText: 'YAML 属性' };
    }
    const entries: FrontmatterSummaryEntry[] = Object.entries(parsed as Record<string, unknown>).map(([key, val]) => ({
      key,
      value: formatFrontmatterValue(val),
    }));
    const count = entries.length;
    if (count === 0) return { entries, count: 0, previewText: '空属性' };
    const keyPreview = entries.slice(0, 2).map((e) => e.key).join(' · ');
    return { entries, count, previewText: `${keyPreview} · ${count} 项属性` };
  } catch {
    return { entries: [], count: 0, previewText: 'YAML 属性' };
  }
}

interface CollectedExportAsset {
  marker: string;
  rawSrc: string;
  absPath: string | null;
  mime: string;
}

function buildTreeSizeMap(tree?: TreeNode[]): Map<string, number> {
  const map = new Map<string, number>();
  if (!tree?.length) return map;
  const stack: TreeNode[] = [...tree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.isDir) {
      if (node.children) stack.push(...node.children);
    } else if (typeof node.size === 'number' && Number.isFinite(node.size) && node.size >= 0) {
      map.set(node.path, node.size);
    }
  }
  return map;
}

function estimateBase64DecodedBytes(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (b64.charCodeAt(len - 1) === 61) padding++;
  if (len > 1 && b64.charCodeAt(len - 2) === 61) padding++;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

interface ResolveCollectedAssetsOptions {
  entries: CollectedExportAsset[];
  readBinaryBase64?: (absPath: string) => Promise<string | null>;
  tree?: TreeNode[];
  getAssetByteSize?: (absPath: string) => Promise<number | null> | number | null;
  maxAssetBytes?: number;
  maxTotalAssetBytes?: number;
  getFallbackUrl: (entry: CollectedExportAsset) => string;
}

async function resolveCollectedAssets(options: ResolveCollectedAssetsOptions): Promise<Map<string, string>> {
  const { entries, readBinaryBase64, tree, getAssetByteSize, getFallbackUrl } = options;
  const perAssetCap = options.maxAssetBytes ?? EXPORT_MAX_SINGLE_ASSET_BYTES;
  const totalCap = options.maxTotalAssetBytes ?? EXPORT_MAX_TOTAL_ASSET_BYTES;

  const replacementByMarker = new Map<string, string>();
  if (entries.length === 0) return replacementByMarker;

  const setFallback = (entry: CollectedExportAsset) =>
    replacementByMarker.set(entry.marker, escapeHtml(getFallbackUrl(entry)));

  if (!readBinaryBase64) {
    for (const entry of entries) setFallback(entry);
    return replacementByMarker;
  }

  let inlinedBytes = 0;
  const recordReadResult = (entry: CollectedExportAsset, b64: string | null) => {
    if (b64 && b64.length > 0) {
      const decodedBytes = estimateBase64DecodedBytes(b64);
      if (decodedBytes <= perAssetCap && inlinedBytes + decodedBytes <= totalCap) {
        inlinedBytes += decodedBytes;
        replacementByMarker.set(entry.marker, escapeHtml(`data:${entry.mime};base64,${b64}`));
        return;
      }
    }
    setFallback(entry);
  };

  const treeSizeMap = buildTreeSizeMap(tree);
  const inspected = await mapWithConcurrency(entries, ASSET_READ_CONCURRENCY, async (entry) => {
    if (!entry.absPath) return { entry, knownSize: null as number | null, readable: false };
    let knownSize: number | null = treeSizeMap.get(entry.absPath) ?? null;
    if (knownSize === null && getAssetByteSize) {
      try {
        const queried = await getAssetByteSize(entry.absPath);
        if (typeof queried === 'number' && Number.isFinite(queried) && queried >= 0) knownSize = queried;
      } catch {
        knownSize = null;
      }
    }
    return { entry, knownSize, readable: knownSize === null || knownSize <= perAssetCap };
  });

  const safeReadBase64 = async (absPath: string): Promise<string | null> => {
    try {
      return await readBinaryBase64(absPath);
    } catch {
      return null;
    }
  };

  if (!inspected.some((item) => item.readable && item.knownSize === null)) {
    // All readable assets have known sizes: reserve total budget in document order
    // before reading so over-cap files are never loaded into memory.
    let reservedBytes = 0;
    const approved: typeof inspected = [];
    for (const item of inspected) {
      if (!item.readable || item.knownSize === null || reservedBytes + item.knownSize > totalCap) {
        setFallback(item.entry);
      } else {
        reservedBytes += item.knownSize;
        approved.push(item);
      }
    }
    const readResults = await mapWithConcurrency(approved, ASSET_READ_CONCURRENCY, async (item) => ({
      entry: item.entry,
      b64: await safeReadBase64(item.entry.absPath!),
    }));
    for (const { entry, b64 } of readResults) recordReadResult(entry, b64);
    return replacementByMarker;
  }

  // Some assets have unknown sizes: read sequentially in document order while enforcing caps.
  for (const { entry, knownSize, readable } of inspected) {
    if (
      !readable ||
      !entry.absPath ||
      (knownSize !== null ? inlinedBytes + knownSize > totalCap : inlinedBytes >= totalCap)
    ) {
      setFallback(entry);
      continue;
    }
    recordReadResult(entry, await safeReadBase64(entry.absPath));
  }
  return replacementByMarker;
}

function collectDocumentDefinitions(segments: DetectedDocumentSegment[]): {
  references: MarkdownReferenceMap | undefined;
  footnotes: MarkdownFootnoteMap | undefined;
  proseSegmentCount: number;
} {
  const proseParts = segments
    .filter((s): s is Extract<DetectedDocumentSegment, { kind: 'markdown' }> => s.kind === 'markdown' && !isFrontmatterSegment(s))
    .map((s) => s.content);
  if (proseParts.length === 0) return { references: undefined, footnotes: undefined, proseSegmentCount: 0 };
  const combined = proseParts.length === 1 ? proseParts[0] : proseParts.join('\n\n');
  return {
    references: extractMarkdownReferences(combined, { stripFrontmatter: false }),
    footnotes: extractMarkdownFootnotes(combined, { stripFrontmatter: false }),
    proseSegmentCount: proseParts.length,
  };
}

function sanitizeFootnoteSlugLocal(label: string): string {
  return (
    label
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '') || 'note'
  );
}

interface CrossSegmentFootnoteEntry {
  label: string;
  slug: string;
  num: number;
  count: number;
}

interface CrossSegmentFootnoteTracker {
  labelByTargetId: Map<string, string>;
  entriesByTargetId: Map<string, CrossSegmentFootnoteEntry>;
  ordered: CrossSegmentFootnoteEntry[];
}

function createCrossSegmentFootnoteTracker(footnotes: MarkdownFootnoteMap): CrossSegmentFootnoteTracker {
  const labelByTargetId = new Map<string, string>();
  for (const def of Object.values(footnotes)) {
    const targetId = `fn-${sanitizeFootnoteSlugLocal(def.label)}`;
    if (!labelByTargetId.has(targetId)) labelByTargetId.set(targetId, def.label);
  }
  return { labelByTargetId, entriesByTargetId: new Map(), ordered: [] };
}

const FOOTNOTE_REF_RE = /<sup\b[^>]*class="beread-footnote-ref"[^>]*><a\b([^>]*)>\d+<\/a><\/sup>/g;

function renumberCrossSegmentFootnoteRefs(html: string, tracker: CrossSegmentFootnoteTracker): string {
  if (!html.includes('beread-footnote-ref')) return html;
  return html.replace(FOOTNOTE_REF_RE, (full, attrs: string) => {
    const targetId = attrs.match(/\bhref="#([^"]+)"/)?.[1];
    const label = targetId ? tracker.labelByTargetId.get(targetId) : undefined;
    if (!targetId || !label) return full;
    let entry = tracker.entriesByTargetId.get(targetId);
    if (!entry) {
      const slug = targetId.startsWith('fn-') ? targetId.slice(3) : sanitizeFootnoteSlugLocal(label);
      entry = { label, slug, num: tracker.ordered.length + 1, count: 0 };
      tracker.entriesByTargetId.set(targetId, entry);
      tracker.ordered.push(entry);
    }
    entry.count += 1;
    const refId = entry.count === 1 ? `fnref-${entry.slug}` : `fnref-${entry.slug}-${entry.count}`;
    return `<sup class="beread-footnote-ref"><a href="#${escapeHtml(targetId)}" id="${escapeHtml(refId)}">${entry.num}</a></sup>`;
  });
}

function renderUnifiedFootnoteSection(
  tracker: CrossSegmentFootnoteTracker,
  footnotes: MarkdownFootnoteMap,
  options: {
    references?: MarkdownReferenceMap;
    resolveAssetUrl?: (rawSrc: string) => string;
    resolveWikilinkAsset?: (rawTarget: string) => string;
    isNoteResolved?: (target: string) => boolean;
  }
): string {
  if (tracker.ordered.length === 0) return '';
  const syntheticRefs: string[] = [];
  for (const entry of tracker.ordered) {
    for (let i = 0; i < entry.count; i++) syntheticRefs.push(`[^${entry.label}]`);
  }
  const rendered = renderMarkdownProse(syntheticRefs.join(' '), {
    stripFrontmatter: false,
    initialReferences: options.references,
    initialFootnotes: footnotes,
    resolveAssetUrl: options.resolveAssetUrl,
    resolveWikilinkAsset: options.resolveWikilinkAsset,
    isNoteResolved: options.isNoteResolved,
  });
  const sectionIdx = rendered.indexOf('<section class="beread-footnotes">');
  return sectionIdx >= 0 ? rendered.slice(sectionIdx) : '';
}

let katexRawCssPromise: Promise<string> | null = null;
const katexFontDataUrlCache = new Map<string, string>();
const FONT_FACE_BLOCK_RE = /@font-face\s*\{([^}]*)\}/gi;
const FONT_SRC_DECL_RE = /(src\s*:\s*)((?:[^;()"']|\([^)]*\)|"[^"]*"|'[^']*')+)/i;

function loadKatexRawCss(): Promise<string> {
  return (katexRawCssPromise ??= import('katex/dist/katex.min.css?raw')
    .then((mod) => (typeof (mod as { default?: string }).default === 'string' ? (mod as { default: string }).default : ''))
    .catch(() => ''));
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

const normalizeFontFamily = (raw: string): string => raw.trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
const normalizeFontWeight = (raw: string): string => {
  const c = raw.trim().toLowerCase();
  return !c || c === 'normal' ? '400' : c === 'bold' ? '700' : c;
};
const normalizeFontStyle = (raw: string): string => raw.trim().toLowerCase() || 'normal';

function getDocumentBaseHref(): string | null {
  return (
    (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) ||
    (typeof window !== 'undefined' ? (window.location?.href ?? null) : null)
  );
}

function buildFontFaceKey(body: string): { family: string; key: string } | null {
  const familyMatch = body.match(/font-family\s*:\s*([^;]+)/i);
  if (!familyMatch) return null;
  const family = normalizeFontFamily(familyMatch[1]);
  const style = normalizeFontStyle(body.match(/font-style\s*:\s*([^;]+)/i)?.[1] ?? '');
  const weight = normalizeFontWeight(body.match(/font-weight\s*:\s*([^;]+)/i)?.[1] ?? '');
  return { family, key: `${family}|${style}|${weight}` };
}

function extractKatexFontStem(rawUrl: string): string | null {
  const clean = rawUrl.split('#')[0].split('?')[0];
  const file = clean.slice(clean.lastIndexOf('/') + 1);
  if (!/\.woff2$/i.test(file)) return null;
  const withoutExt = file.slice(0, -6);
  const match = withoutExt.match(/^(KaTeX_[A-Za-z0-9]+-[A-Za-z]+)/i);
  return (match ? match[1] : withoutExt).toLowerCase();
}

function extractWoff2UrlFromSrc(srcValue: string): string | null {
  const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(srcValue)) !== null) {
    const candidate = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!candidate) continue;
    if (/^data:font\/woff2\b/i.test(candidate) || /\.woff2$/i.test(candidate.split('#')[0].split('?')[0])) {
      return candidate;
    }
  }
  return null;
}

function resolveBundleFontUrl(rawUrl: string, baseHref: string | null): string | null {
  if (/^(?:data|https?|tauri|asset):/i.test(rawUrl)) return rawUrl;
  if (baseHref && !/^about:/i.test(baseHref)) {
    try {
      return new URL(rawUrl, baseHref).href;
    } catch {
      // Fall through to root-relative check.
    }
  }
  return rawUrl.startsWith('/') ? rawUrl : null;
}

interface BundleKatexFontMap {
  byKey: Map<string, string>;
  byStem: Map<string, string>;
}

function parseFontFaceDeclarationsFromCssText(cssText: string, baseHref: string | null, out: BundleKatexFontMap): number {
  let added = 0;
  FONT_FACE_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FONT_FACE_BLOCK_RE.exec(cssText)) !== null) {
    const body = match[1];
    const parsedKey = buildFontFaceKey(body);
    if (!parsedKey || !parsedKey.family.startsWith('katex_')) continue;
    const srcMatch = body.match(FONT_SRC_DECL_RE);
    const rawWoff2 = srcMatch ? extractWoff2UrlFromSrc(srcMatch[2]) : null;
    const resolved = rawWoff2 ? resolveBundleFontUrl(rawWoff2, baseHref) : null;
    if (!rawWoff2 || !resolved) continue;

    if (!out.byKey.has(parsedKey.key)) {
      out.byKey.set(parsedKey.key, resolved);
      added++;
    }
    const stem = extractKatexFontStem(rawWoff2);
    if (stem && !out.byStem.has(stem)) out.byStem.set(stem, resolved);
  }
  return added;
}

async function collectAppKatexBundleFontUrls(): Promise<BundleKatexFontMap> {
  const out: BundleKatexFontMap = { byKey: new Map(), byStem: new Map() };
  if (typeof document === 'undefined' || !document.styleSheets) return out;

  const docBase = getDocumentBaseHref();
  const unreadableKatexHrefs: string[] = [];

  for (let i = 0; i < document.styleSheets.length; i++) {
    const sheet = document.styleSheets[i];
    const baseHref = sheet.href || docBase;
    let foundInSheet = 0;
    try {
      for (let j = 0; j < sheet.cssRules.length; j++) {
        const cssText = sheet.cssRules[j].cssText;
        if (/^@font-face\b/i.test(cssText)) foundInSheet += parseFontFaceDeclarationsFromCssText(cssText, baseHref, out);
      }
    } catch {
      if (sheet.href && /katex/i.test(sheet.href)) unreadableKatexHrefs.push(sheet.href);
    }
    if (
      foundInSheet === 0 &&
      sheet.ownerNode?.nodeName === 'STYLE' &&
      sheet.ownerNode.textContent &&
      /KaTeX_/i.test(sheet.ownerNode.textContent)
    ) {
      parseFontFaceDeclarationsFromCssText(sheet.ownerNode.textContent, baseHref, out);
    }
  }

  if (unreadableKatexHrefs.length > 0 && typeof fetch === 'function') {
    for (const href of unreadableKatexHrefs) {
      try {
        const res = await fetch(href);
        if (res.ok) parseFontFaceDeclarationsFromCssText(await res.text(), href, out);
      } catch {
        // Ignore unreadable external stylesheets.
      }
    }
  }
  return out;
}

async function fetchWoff2AsDataUrl(url: string): Promise<string | null> {
  if (/^data:font\/woff2\b/i.test(url)) return url;
  const cached = katexFontDataUrlCache.get(url);
  if (cached) return cached;
  if (typeof fetch !== 'function') return null;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0) return null;
    const dataUrl = `data:font/woff2;base64,${arrayBufferToBase64(buf)}`;
    katexFontDataUrlCache.set(url, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

async function loadKatexExportCss(): Promise<string> {
  const rawCss = await loadKatexRawCss();
  if (!rawCss) return '';

  const bundleFonts = await collectAppKatexBundleFontUrls();
  const docBase = getDocumentBaseHref();

  const resolveForBlock = (body: string): { rawWoff2: string | null; fetchUrl: string | null } => {
    const srcMatch = body.match(FONT_SRC_DECL_RE);
    const rawWoff2 = srcMatch ? extractWoff2UrlFromSrc(srcMatch[2]) : null;
    if (!rawWoff2) return { rawWoff2: null, fetchUrl: null };
    const key = buildFontFaceKey(body)?.key ?? '';
    const stem = extractKatexFontStem(rawWoff2);
    const bundleUrl =
      (key ? bundleFonts.byKey.get(key) : undefined) ??
      (stem ? bundleFonts.byStem.get(stem) : undefined) ??
      (/^(?:data:font\/woff2|https?:|tauri:|asset:|\/)/i.test(rawWoff2)
        ? resolveBundleFontUrl(rawWoff2, docBase)
        : null);
    return { rawWoff2, fetchUrl: bundleUrl ?? null };
  };

  const urlsToFetch = new Set<string>();
  FONT_FACE_BLOCK_RE.lastIndex = 0;
  let scanMatch: RegExpExecArray | null;
  while ((scanMatch = FONT_FACE_BLOCK_RE.exec(rawCss)) !== null) {
    const { fetchUrl } = resolveForBlock(scanMatch[1]);
    if (fetchUrl) urlsToFetch.add(fetchUrl);
  }

  const dataUrlByFetchUrl = new Map<string, string>();
  if (urlsToFetch.size > 0) {
    const fetched = await mapWithConcurrency(Array.from(urlsToFetch), ASSET_READ_CONCURRENCY, async (url) => ({
      url,
      dataUrl: await fetchWoff2AsDataUrl(url),
    }));
    for (const item of fetched) {
      if (item.dataUrl) dataUrlByFetchUrl.set(item.url, item.dataUrl);
    }
  }

  FONT_FACE_BLOCK_RE.lastIndex = 0;
  return rawCss.replace(FONT_FACE_BLOCK_RE, (full, body: string) => {
    const { rawWoff2, fetchUrl } = resolveForBlock(body);
    if (!rawWoff2) return full;
    const finalUrl = (fetchUrl ? dataUrlByFetchUrl.get(fetchUrl) : undefined) ?? rawWoff2;
    const rewrittenBody = body.replace(
      FONT_SRC_DECL_RE,
      (_srcFull, prefix: string) => `${prefix}url("${finalUrl}") format("woff2")`
    );
    return `@font-face{${rewrittenBody}}`;
  });
}

async function hydrateExportProseRichMedia(
  proseHtml: string,
  colorMode: 'light' | 'dark'
): Promise<{ html: string; usedKatex: boolean }> {
  const hasMath = proseHtml.includes('beread-math-pending');
  const hasMermaid = proseHtml.includes('beread-mermaid-pending');
  if ((!hasMath && !hasMermaid) || typeof document === 'undefined') return { html: proseHtml, usedKatex: false };

  let usedKatex = false;
  const container = document.createElement('div');
  container.innerHTML = proseHtml;

  if (hasMath) {
    for (const el of Array.from(container.querySelectorAll<HTMLElement>('.beread-math-pending[data-math-src]'))) {
      const displayAttr = el.getAttribute('data-math-display');
      const displayMode = displayAttr === 'true' || displayAttr === '1' || el.classList.contains('beread-math-block');
      const result = await renderKatexToHtml(el.getAttribute('data-math-src') ?? '', displayMode);
      if (!result.error && result.html) {
        el.innerHTML = result.html;
        el.classList.remove('beread-math-pending');
        el.classList.add('beread-math-rendered');
        usedKatex = true;
      }
    }
  }

  if (hasMermaid) {
    for (const el of Array.from(container.querySelectorAll<HTMLElement>('.beread-mermaid-pending[data-mermaid-src]'))) {
      const rawAttr = el.getAttribute('data-mermaid-src') ?? '';
      let src = rawAttr;
      try {
        src = decodeURIComponent(rawAttr);
      } catch {
        src = rawAttr;
      }
      if (!src) src = el.querySelector('pre.beread-mermaid-fallback code')?.textContent ?? '';
      if (!src) continue;
      const result = await renderMermaidToSvg(src, colorMode);
      if (!result.error && result.svg) {
        el.innerHTML = result.svg;
        el.classList.remove('beread-mermaid-pending');
        el.classList.add('beread-mermaid-rendered');
        el.setAttribute('data-mermaid-theme', colorMode);
      }
    }
  }

  return { html: container.innerHTML, usedKatex };
}

function rewriteHtmlBlockImgSrcsWithResolver(html: string, resolveAssetUrl?: (rawSrc: string) => string): string {
  if (!resolveAssetUrl || !/<img\b/i.test(html)) return html;
  return html.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi, (full, prefix: string, quote: string, rawSrc: string) => {
    if (!isLocalAssetSrc(rawSrc)) return full;
    const resolved = resolveAssetUrl(rawSrc);
    return resolved ? `${prefix}${quote}${escapeHtml(resolved)}${quote}` : full;
  });
}

function createNoteResolvedChecker(
  tree: TreeNode[] | undefined,
  basePath: string,
  vaultPath: string
): ((rawTarget: string) => boolean) | undefined {
  if (!tree?.length || !basePath) return undefined;
  return (rawTarget: string): boolean => {
    const trimmed = rawTarget.trim();
    return !trimmed || resolveWikilinkTarget(trimmed, '', tree, basePath, vaultPath).exists;
  };
}

interface HydrateExportEmbedsOptions {
  hostFilePath: string;
  hostMarkdown: string;
  vaultPath: string;
  tree?: TreeNode[];
  readNoteContent?: (absPath: string) => Promise<string | null>;
  makeAssetResolver: (baseFilePath: string) => ((rawSrc: string) => string) | undefined;
  makeWikilinkAssetResolver: (baseFilePath: string) => ((rawTarget: string) => string) | undefined;
}

async function hydrateExportEmbedCards(proseHtml: string, opts: HydrateExportEmbedsOptions): Promise<string> {
  if (!proseHtml || !proseHtml.includes('beread-embed-card') || typeof document === 'undefined') return proseHtml;

  const container = document.createElement('div');
  container.innerHTML = proseHtml;
  const cards = Array.from(container.querySelectorAll<HTMLElement>('.beread-embed-card'));
  if (cards.length === 0) return proseHtml;

  const noteCache = new Map<string, Promise<string | null>>();
  const loadNote = (targetPath: string): Promise<string | null> => {
    if (opts.hostFilePath && targetPath === opts.hostFilePath) return Promise.resolve(opts.hostMarkdown);
    if (!opts.readNoteContent) return Promise.resolve(null);
    let pending = noteCache.get(targetPath);
    if (!pending) {
      pending = opts.readNoteContent(targetPath).catch(() => null);
      noteCache.set(targetPath, pending);
    }
    return pending;
  };

  const setEmbedMissing = (cardEl: HTMLElement, bodyEl: HTMLElement, message: string) => {
    cardEl.classList.add('is-missing');
    const missingEl = document.createElement('div');
    missingEl.className = 'beread-embed-missing';
    missingEl.textContent = message;
    bodyEl.replaceChildren(missingEl);
  };

  const hasTree = Boolean(opts.tree?.length);

  for (const cardEl of cards) {
    if (cardEl.parentElement?.closest('.beread-embed-card')) continue;
    // Exported HTML/PDF and rich clipboard payloads must not leave dead UI buttons.
    for (const btn of Array.from(cardEl.querySelectorAll('.beread-embed-open-btn'))) btn.remove();

    const bodyEl = cardEl.querySelector<HTMLElement>('.beread-embed-body');
    if (!bodyEl) continue;

    const target = (cardEl.getAttribute('data-embed-target') ?? '').trim();
    const heading = (cardEl.getAttribute('data-embed-heading') ?? '').trim();

    if (!hasTree && !opts.readNoteContent) {
      if (!bodyEl.textContent?.trim() && bodyEl.children.length === 0) bodyEl.remove();
      continue;
    }

    const resolved = hasTree
      ? resolveWikilinkTarget(target, heading, opts.tree!, opts.hostFilePath, opts.vaultPath)
      : target
        ? {
            exists: true,
            path: resolveRelativeMarkdownLink(target.endsWith('.md') ? target : `${target}.md`, opts.hostFilePath, opts.vaultPath),
          }
        : { exists: Boolean(opts.hostFilePath), path: opts.hostFilePath || null };

    if (!resolved.exists || !resolved.path) {
      setEmbedMissing(cardEl, bodyEl, target ? `未找到笔记「${target}」` : '未找到目标笔记');
      continue;
    }
    if (!opts.readNoteContent && (!opts.hostFilePath || resolved.path !== opts.hostFilePath)) {
      if (!bodyEl.textContent?.trim() && bodyEl.children.length === 0) bodyEl.remove();
      continue;
    }

    const rawNote = await loadNote(resolved.path);
    if (rawNote === null) {
      setEmbedMissing(cardEl, bodyEl, target ? `未找到笔记「${target}」` : '无法读取目标笔记');
      continue;
    }

    const stripped = stripLeadingFrontmatter(rawNote);
    let sectionMd = stripped;
    if (heading) {
      const sliced = sliceEmbedHeadingSection(stripped, heading);
      if (sliced === null) {
        setEmbedMissing(cardEl, bodyEl, `未找到章节「#${heading}」`);
        continue;
      }
      sectionMd = sliced;
    }

    const flattened = flattenNestedNoteEmbeds(sectionMd);
    cardEl.classList.remove('is-missing');
    if (!flattened.trim()) {
      bodyEl.innerHTML = '';
      continue;
    }

    await preloadHighlightLanguages(flattened);
    bodyEl.innerHTML = renderMarkdownProse(flattened, {
      stripFrontmatter: true,
      resolveAssetUrl: opts.makeAssetResolver(resolved.path),
      resolveWikilinkAsset: opts.makeWikilinkAssetResolver(resolved.path),
      isNoteResolved: createNoteResolvedChecker(opts.tree, resolved.path, opts.vaultPath),
    });
  }

  return container.innerHTML;
}

interface RenderExportBodyOptions {
  markdown: string;
  filePath: string;
  vaultPath: string;
  colorMode: 'light' | 'dark';
  tree?: TreeNode[];
  readBinaryBase64?: (absPath: string) => Promise<string | null>;
  getAssetByteSize?: (absPath: string) => Promise<number | null> | number | null;
  maxAssetBytes?: number;
  maxTotalAssetBytes?: number;
  readNoteContent?: (absPath: string) => Promise<string | null>;
  resolveAssetUrl?: (rawSrc: string) => string;
  includeFrontmatter: boolean;
  wrapHtmlBlock: (sanitizedWithMarkers: string) => string | null;
  postProcessProse?: (hydratedHtml: string) => string;
}

async function renderExportDocumentBody(options: RenderExportBodyOptions): Promise<{ bodyHtml: string; usedKatex: boolean }> {
  const {
    markdown, filePath, vaultPath, colorMode, tree, readBinaryBase64, getAssetByteSize,
    maxAssetBytes, maxTotalAssetBytes, readNoteContent, resolveAssetUrl,
    includeFrontmatter, wrapHtmlBlock, postProcessProse,
  } = options;

  await preloadHighlightLanguages(markdown);

  const collectedAssets = new Map<string, CollectedExportAsset>();
  let assetCounter = 0;
  const canInlineAssets = Boolean(readBinaryBase64);

  const registerLocalAssetForBase = (rawSrc: string, baseFilePath = filePath): string => {
    const trimmed = rawSrc.trim();
    if (!canInlineAssets || !baseFilePath || !isLocalAssetSrc(trimmed)) {
      return resolveAssetUrl ? resolveAssetUrl(rawSrc) : rawSrc;
    }
    const absPath = resolveRelativeMarkdownLink(trimmed, baseFilePath, vaultPath);
    const dedupKey = absPath ?? `${baseFilePath}\0${trimmed}`;
    const existing = collectedAssets.get(dedupKey);
    if (existing) return existing.marker;
    const marker = `asset://beread-export-asset-${assetCounter++}/`;
    collectedAssets.set(dedupKey, { marker, rawSrc: trimmed, absPath, mime: guessImageMime(absPath ?? trimmed) });
    return marker;
  };

  const makeAssetResolver = (baseFilePath: string) =>
    canInlineAssets || resolveAssetUrl ? (rawSrc: string) => registerLocalAssetForBase(rawSrc, baseFilePath) : undefined;

  const makeWikilinkAssetResolver = (baseFilePath: string) =>
    canInlineAssets || resolveAssetUrl
      ? (rawTarget: string): string => {
          if (tree?.length && baseFilePath) {
            const resolved = resolveWikilinkTarget(rawTarget, '', tree, baseFilePath, vaultPath);
            if (resolved.exists && resolved.path) return registerLocalAssetForBase(resolved.path, baseFilePath);
          }
          return registerLocalAssetForBase(rawTarget, baseFilePath);
        }
      : undefined;

  const segments = segmentMarkdownDocument(markdown);
  const { references: docReferences, footnotes: docFootnotes, proseSegmentCount } = collectDocumentDefinitions(segments);
  const useCrossSegmentFootnotes = proseSegmentCount > 1 && Boolean(docFootnotes);
  const footnoteTracker = useCrossSegmentFootnotes && docFootnotes ? createCrossSegmentFootnoteTracker(docFootnotes) : null;
  const docHeadingSlugger = createHeadingSlugger();
  const isHostNoteResolved = createNoteResolvedChecker(tree, filePath, vaultPath);
  const hostAssetResolver = makeAssetResolver(filePath);
  const hostWikilinkAssetResolver = makeWikilinkAssetResolver(filePath);
  const hydrateEmbedsOpts: HydrateExportEmbedsOptions = {
    hostFilePath: filePath,
    hostMarkdown: markdown,
    vaultPath,
    tree,
    readNoteContent,
    makeAssetResolver,
    makeWikilinkAssetResolver,
  };

  const bodyParts: string[] = [];
  let usedKatex = false;

  const finalizeProseFragment = async (rendered: string): Promise<void> => {
    if (!rendered) return;
    const withEmbeds = await hydrateExportEmbedCards(rendered, hydrateEmbedsOpts);
    const hydrated = await hydrateExportProseRichMedia(withEmbeds, colorMode);
    if (hydrated.usedKatex) usedKatex = true;
    bodyParts.push(postProcessProse ? postProcessProse(hydrated.html) : hydrated.html);
  };

  for (const segment of segments) {
    if (isFrontmatterSegment(segment)) {
      if (includeFrontmatter) {
        const summary = await parseFrontmatterSummary(segment.content);
        if (summary.entries.length > 0) {
          const rows = summary.entries.map((e) => `<dt>${escapeHtml(e.key)}</dt><dd>${escapeHtml(e.value)}</dd>`).join('');
          bodyParts.push(`<dl class="beread-export-frontmatter">${rows}</dl>`);
        }
      }
      continue;
    }

    if (segment.kind === 'markdown') {
      let rendered = renderMarkdownProse(segment.content, {
        stripFrontmatter: false,
        resolveAssetUrl: hostAssetResolver,
        resolveWikilinkAsset: hostWikilinkAssetResolver,
        isNoteResolved: isHostNoteResolved,
        initialReferences: docReferences,
        initialFootnotes: docFootnotes,
        omitFootnoteTail: useCrossSegmentFootnotes,
        headingSlugger: docHeadingSlugger,
      });
      if (rendered && footnoteTracker) rendered = renumberCrossSegmentFootnoteRefs(rendered, footnoteTracker);
      await finalizeProseFragment(rendered);
      continue;
    }

    const withMarkers = rewriteHtmlBlockImgSrcsWithResolver(sanitizeExportHtmlBlock(segment.slice.rawHtml), hostAssetResolver);
    const wrapped = wrapHtmlBlock(withMarkers);
    if (wrapped !== null) bodyParts.push(wrapped);
  }

  if (footnoteTracker && docFootnotes && footnoteTracker.ordered.length > 0) {
    await finalizeProseFragment(
      renderUnifiedFootnoteSection(footnoteTracker, docFootnotes, {
        references: docReferences,
        resolveAssetUrl: hostAssetResolver,
        resolveWikilinkAsset: hostWikilinkAssetResolver,
        isNoteResolved: isHostNoteResolved,
      })
    );
  }

  let bodyHtml = bodyParts.join('\n');
  if (collectedAssets.size > 0 && readBinaryBase64) {
    const replacementByMarker = await resolveCollectedAssets({
      entries: Array.from(collectedAssets.values()),
      readBinaryBase64,
      tree,
      getAssetByteSize,
      maxAssetBytes,
      maxTotalAssetBytes,
      getFallbackUrl: (entry) => (resolveAssetUrl ? resolveAssetUrl(entry.rawSrc) : entry.rawSrc),
    });
    bodyHtml = bodyHtml.replace(EXPORT_ASSET_MARKER_RE, (match) => replacementByMarker.get(match) ?? match);
  }

  return { bodyHtml, usedKatex };
}

/**
 * Builds a self-contained standalone HTML document reproducing BeRead's theme,
 * typography, sanitized embedded HTML blocks, rendered KaTeX/Mermaid, and
 * inlined local vault images.
 */
export async function buildStandaloneHtmlDocument(opts: BuildStandaloneHtmlOptions): Promise<string> {
  const fmMeta = extractFrontmatterMeta(opts.markdown);
  const { bodyHtml, usedKatex } = await renderExportDocumentBody({
    markdown: opts.markdown,
    filePath: opts.filePath,
    vaultPath: opts.vaultPath,
    colorMode: opts.colorMode,
    tree: opts.tree,
    readBinaryBase64: opts.readBinaryBase64,
    getAssetByteSize: opts.getAssetByteSize,
    maxAssetBytes: opts.maxAssetBytes,
    maxTotalAssetBytes: opts.maxTotalAssetBytes,
    readNoteContent: opts.readNoteContent,
    includeFrontmatter: true,
    wrapHtmlBlock: (withMarkers) =>
      `<div class="beread-export-html-block"><template shadowrootmode="open"><style>${EXPORT_SHADOW_BASE_CSS}</style><div class="beread-html-root">${withMarkers}</div></template></div>`,
  });

  const docTitle = opts.title.trim() || fmMeta.title || 'Untitled';
  const katexCss = usedKatex ? await loadKatexExportCss() : '';
  const katexStyleTag = katexCss ? `  <style data-beread-katex>\n${escapeCssForStyleTag(katexCss)}\n  </style>` : '';

  return [
    '<!doctype html>',
    `<html lang="zh-CN" data-color-mode="${escapeHtml(opts.colorMode)}">`,
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <meta name="generator" content="BeRead">',
    `  <title>${escapeHtml(docTitle)}</title>`,
    `  <style>\n${EXPORT_DOCUMENT_CSS}\n  </style>`,
    ...(katexStyleTag ? [katexStyleTag] : []),
    '</head>',
    '<body>',
    '  <main class="beread-export-page">',
    '    <article class="beread-prose">',
    bodyHtml,
    '    </article>',
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n');
}

const CALLOUT_ACCENT_COLORS: Record<string, { border: string; bg: string }> = {
  note: { border: '#3a85f7', bg: '#f0f6ff' },
  info: { border: '#0284c7', bg: '#f0f9ff' },
  todo: { border: '#0284c7', bg: '#f0f9ff' },
  abstract: { border: '#0891b2', bg: '#ecfeff' },
  summary: { border: '#0891b2', bg: '#ecfeff' },
  tip: { border: '#10a893', bg: '#f0fdfa' },
  success: { border: '#008658', bg: '#ecfdf5' },
  check: { border: '#008658', bg: '#ecfdf5' },
  question: { border: '#ca8a04', bg: '#fefce8' },
  help: { border: '#ca8a04', bg: '#fefce8' },
  warning: { border: '#d97c00', bg: '#fffbeb' },
  important: { border: '#7c5cff', bg: '#f5f3ff' },
  caution: { border: '#e7000b', bg: '#fef2f2' },
  failure: { border: '#e7000b', bg: '#fef2f2' },
  danger: { border: '#e7000b', bg: '#fef2f2' },
  error: { border: '#e7000b', bg: '#fef2f2' },
  bug: { border: '#e7000b', bg: '#fef2f2' },
  example: { border: '#6366f1', bg: '#eef2ff' },
  quote: { border: '#64748b', bg: '#f8fafc' },
};

const capitalizeWord = (word: string): string =>
  word ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : 'Note';

export function applyRichClipboardProseStyles(rendered: string): string {
  if (!rendered || typeof document === 'undefined') return rendered;

  const container = document.createElement('div');
  container.innerHTML = rendered;

  const elements = container.querySelectorAll('*');
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.hasAttribute('data-bk-start')) el.removeAttribute('data-bk-start');
    if (el.hasAttribute('data-bk-end')) el.removeAttribute('data-bk-end');

    if (el.classList.length > 0) {
      if (
        el.classList.contains('beread-li-bullet') ||
        el.classList.contains('beread-obs-comment') ||
        el.classList.contains('beread-table-xbar') ||
        el.classList.contains('beread-embed-open-btn')
      ) {
        el.remove();
        continue;
      }

      if (el.classList.contains('beread-embed-card')) {
        el.setAttribute(
          'style',
          el.classList.contains('is-missing')
            ? 'border: 1px dashed #cf222e; border-radius: 8px; padding: 10px 14px; margin: 12px 0; background: #fff5f5;'
            : 'border: 1px solid #d0d7de; border-left: 3px solid #3a85f7; border-radius: 8px; padding: 10px 14px; margin: 12px 0; background: #f8fafc;'
        );
      } else if (el.classList.contains('beread-embed-header')) {
        const bodySibling = el.parentElement?.querySelector('.beread-embed-body');
        const hasBody = Boolean(bodySibling && (bodySibling.textContent?.trim() || bodySibling.children.length > 0));
        el.setAttribute(
          'style',
          hasBody
            ? 'font-weight: 600; font-size: 0.92em; color: #1f2328; margin-bottom: 6px;'
            : 'font-weight: 600; font-size: 0.92em; color: #1f2328;'
        );
      } else if (el.classList.contains('beread-embed-heading') || el.classList.contains('beread-embed-section')) {
        el.setAttribute('style', 'font-family: monospace; font-size: 0.9em; color: #57606a; margin-left: 6px; font-weight: 400;');
      } else if (el.classList.contains('beread-embed-body')) {
        if (!el.textContent?.trim() && el.children.length === 0) {
          el.remove();
          continue;
        }
      } else if (el.classList.contains('beread-embed-missing')) {
        el.setAttribute('style', 'color: #cf222e; font-size: 0.92em;');
      }

      if (el.classList.contains('beread-code-block')) {
        const pre = el.querySelector('pre');
        if (pre) el.replaceWith(pre);
        else el.remove();
        continue;
      }

      if (el.classList.contains('beread-table-frame') || el.classList.contains('beread-table-wrap')) {
        const table = el.querySelector('table');
        if (table) {
          for (const colgroup of Array.from(table.querySelectorAll('colgroup'))) colgroup.remove();
          el.replaceWith(table);
          continue;
        }
      }
    }

    switch (el.tagName) {
      case 'PRE':
        el.setAttribute('style', 'background: #f6f8fa; padding: 12px; border-radius: 6px; font-family: monospace; overflow-x: auto; line-height: 1.5;');
        break;
      case 'CODE':
        if (!el.closest('pre')) {
          el.setAttribute('style', 'background: #f3f4f6; padding: 2px 4px; border-radius: 3px; font-family: monospace; font-size: 0.9em;');
        }
        break;
      case 'TABLE':
        el.setAttribute('style', 'border-collapse: collapse; border: 1px solid #d0d7de; width: 100%; margin: 12px 0;');
        break;
      case 'TH':
      case 'TD': {
        const align = el.classList.contains('beread-align-center')
          ? 'center'
          : el.classList.contains('beread-align-right')
            ? 'right'
            : 'left';
        const headerCss = el.tagName === 'TH' ? ' background: #f6f8fa; font-weight: 600;' : '';
        el.setAttribute('style', `border: 1px solid #d0d7de; padding: 6px 10px;${headerCss} text-align: ${align};`);
        break;
      }
      case 'BLOCKQUOTE': {
        const calloutKind = el.getAttribute('data-callout');
        if (calloutKind) {
          const palette = CALLOUT_ACCENT_COLORS[calloutKind.toLowerCase()] ?? CALLOUT_ACCENT_COLORS.note;
          const labelTag = capitalizeWord(calloutKind);
          const titleEl = Array.from(el.children).find((c) => c.classList.contains('beread-callout-title')) ?? null;
          const customTitle = titleEl?.textContent?.trim() ?? '';
          const titleP = document.createElement('p');
          const strong = document.createElement('strong');
          strong.textContent =
            customTitle && customTitle.toLowerCase() !== labelTag.toLowerCase()
              ? `[${labelTag}] ${customTitle}`
              : `[${labelTag}]`;
          titleP.appendChild(strong);
          if (titleEl) titleEl.replaceWith(titleP);
          else el.prepend(titleP);
          el.setAttribute('style', `border-left: 3px solid ${palette.border}; background: ${palette.bg}; padding: 8px 12px; margin: 12px 0;`);
          el.removeAttribute('data-callout');
          el.removeAttribute('data-callout-foldable');
          el.removeAttribute('data-callout-collapsed');
          el.removeAttribute('class');
        } else {
          el.setAttribute('style', 'padding: 4px 4px 4px 28px; margin: 12px 0; color: #4a4d52; line-height: 1.65;');
        }
        break;
      }
      case 'A':
        if (el.classList.contains('beread-wikilink') && !/^https?:\/\//i.test(el.getAttribute('href') ?? '')) {
          const strong = document.createElement('strong');
          strong.textContent = el.textContent ?? '';
          el.replaceWith(strong);
        }
        break;
      default:
        break;
    }
  }

  return container.innerHTML;
}

/**
 * Builds rich HTML and plain-text clipboard payloads optimized for pasting into
 * external destinations (Feishu, Notion, Mail, Pages): hydrates KaTeX, Mermaid,
 * highlight.js grammars, and note embeds, preserves embedded HTML block inline
 * styles, and embeds local vault images as portable `data:` URIs within size caps.
 */
export async function buildRichClipboardPayloadAsync(
  markdown: string,
  opts?: {
    filePath?: string;
    vaultPath?: string;
    tree?: TreeNode[];
    colorMode?: 'light' | 'dark';
    readBinaryBase64?: (absPath: string) => Promise<string | null>;
    getAssetByteSize?: (absPath: string) => Promise<number | null> | number | null;
    maxAssetBytes?: number;
    maxTotalAssetBytes?: number;
    readNoteContent?: (absPath: string) => Promise<string | null>;
    resolveAssetUrl?: (rawSrc: string) => string;
  }
): Promise<{ html: string; plainText: string }> {
  const plainText = markdown.trim();
  if (!plainText) return { html: '', plainText };

  const { bodyHtml } = await renderExportDocumentBody({
    markdown,
    filePath: opts?.filePath ?? '',
    vaultPath: opts?.vaultPath ?? '',
    colorMode: opts?.colorMode ?? 'light',
    tree: opts?.tree,
    readBinaryBase64: opts?.readBinaryBase64,
    getAssetByteSize: opts?.getAssetByteSize,
    maxAssetBytes: opts?.maxAssetBytes,
    maxTotalAssetBytes: opts?.maxTotalAssetBytes,
    readNoteContent: opts?.readNoteContent,
    resolveAssetUrl: opts?.resolveAssetUrl,
    includeFrontmatter: false,
    wrapHtmlBlock: (withMarkers) => (withMarkers.trim() ? withMarkers : null),
    postProcessProse: applyRichClipboardProseStyles,
  });

  return { html: bodyHtml, plainText };
}
