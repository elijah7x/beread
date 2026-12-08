import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import hljs, {
  ensureHljsLanguage,
  isSupportedHljsLanguage,
  normalizeHljsLanguage,
} from './hljs';
import { parse as parseYaml } from 'yaml';
import {
  FRONTMATTER_RE,
  extractFrontmatterMeta,
  type FrontmatterMeta,
} from './frontmatter';
import {
  createHeadingSlugger,
  isRelativeMarkdownLink,
  parseWikilinkInner,
  slugifyHeading,
  type ParsedWikilink,
} from '../utils/markdownLink';
import {
  appendPdfPageHash,
  classifyMediaKind,
  parseMediaEmbedMeta,
  stripMediaUrlHash,
  type MediaKind,
  type ParsedMediaEmbedMeta,
} from './richMedia';

export { createHeadingSlugger, extractFrontmatterMeta, slugifyHeading, type FrontmatterMeta };

export type MarkdownReferenceMap = Record<
  string,
  { title: string; href: string }
>;

export type MarkdownFootnoteMap = Record<
  string,
  { label: string; content: string }
>;

export interface RenderMarkdownProseOptions {
  resolveAssetUrl?: (rawSrc: string) => string;
  /**
   * Optional vault-aware resolver for Obsidian-style image embeds (`![[diagram.png]]`)
   * so embeds resolve across vault subdirectories before falling back to `resolveAssetUrl`.
   */
  resolveWikilinkAsset?: (rawTarget: string) => string;
  /**
   * Optional document-wide heading slugger shared across multiple rendered slices
   * so duplicate headings disambiguate consistently across slice boundaries.
   */
  headingSlugger?: (rawText: string) => string;
  /**
   * Whether to strip leading YAML frontmatter before rendering.
   * Defaults to `true` for backward compatibility. Pass `false` when
   * frontmatter has already been separated by `segmentMarkdownDocument`.
   */
  stripFrontmatter?: boolean;
  /**
   * When true, fenced code blocks emit escaped plain text with a
   * `data-hljs-lang` marker on `<pre>` instead of invoking highlight.js
   * synchronously. Call `highlightCodeBlockElement` when blocks approach the
   * viewport. Defaults to `false`.
   */
  deferCodeHighlight?: boolean;
  /**
   * Document-wide link reference definitions extracted by `extractMarkdownReferences`.
   * Pre-seeding `env.references` preserves CommonMark first-definition-wins precedence
   * across sliced chunks without appending raw text to each slice.
   */
  initialReferences?: MarkdownReferenceMap;
  /**
   * Document-wide footnote definitions extracted by `extractMarkdownFootnotes`.
   * Pre-seeding `env.footnotes.defs` preserves `[^id]` references across chunk
   * boundaries when long documents are rendered in independent slices.
   */
  initialFootnotes?: MarkdownFootnoteMap;
  /**
   * When true, omits appending `<section class="beread-footnotes">` at the end
   * of the rendered fragment (useful for intermediate slices when footnotes are
   * collected separately). Defaults to `false`.
   */
  omitFootnoteTail?: boolean;
  /**
   * Optional vault-aware resolver checking whether a wikilink or note embed
   * target resolves to an existing note. When provided and returning `false`,
   * `[[wikilinks]]` receive `.is-unresolved` and note embed cards receive
   * `.is-missing`.
   */
  isNoteResolved?: (target: string) => boolean;
  /**
   * When true, permits `file:///` links during AI prose parsing and renders
   * local `file:///` and relative Markdown links as safe interactive file chips
   * without allowing raw `file:` URLs into `href` or DOMPurify. Defaults to `false`.
   */
  enableAiFileLinks?: boolean;
}

export type RenderMarkdownOptions = RenderMarkdownProseOptions;

export interface RenderMarkdownProseChunksOptions {
  /**
   * Maximum number of top-level blocks per rendered HTML chunk.
   * Defaults to `25`.
   */
  maxBlocksPerChunk?: number;
}

export interface ProseChunkDescriptor {
  html: string;
  blockCount: number;
}

export interface MarkdownProseChunkRenderer {
  readonly chunkCount: number;
  readonly totalBlocks: number;
  getChunkBlockCount: (chunkIndex: number) => number;
  renderChunk: (chunkIndex: number) => ProseChunkDescriptor;
}

export interface FrontmatterSummaryEntry {
  key: string;
  value: string;
}

export interface FrontmatterSummary {
  entries: FrontmatterSummaryEntry[];
  count: number;
  previewText: string;
}

const TOP_LEVEL_BLOCK_TOKEN_TYPES = new Set([
  'paragraph_open',
  'heading_open',
  'bullet_list_open',
  'ordered_list_open',
  'blockquote_open',
  'table_open',
  'dl_open',
  'fence',
  'code_block',
  'beread_math_block',
  'beread_embed_block',
  'beread_media_block',
  'hr',
]);

interface FootnoteDef {
  label: string;
  content: string;
}

interface FootnoteRefEntry {
  label: string;
  slug: string;
  num: number;
  refIds: string[];
}

interface FootnoteEnvState {
  defs: Record<string, FootnoteDef>;
  list: FootnoteRefEntry[];
  byLabel: Record<string, FootnoteRefEntry>;
}

interface MarkdownRenderEnv {
  resolveAssetUrl?: (rawSrc: string) => string;
  resolveWikilinkAsset?: (rawTarget: string) => string;
  headingSlugger?: (rawText: string) => string;
  deferCodeHighlight?: boolean;
  isNoteResolved?: (target: string) => boolean;
  enableAiFileLinks?: boolean;
  footnotes?: FootnoteEnvState;
  omitFootnoteTail?: boolean;
  isFootnoteContent?: boolean;
  references?: Record<string, { title: string; href: string }>;
  hasUnsafeRenderedAttr?: boolean;
  usePdfSlots?: boolean;
  trustedPdfSlots?: Array<{ slotId: string; html: string }>;
}

type CalloutTone =
  | 'note'
  | 'info'
  | 'abstract'
  | 'tip'
  | 'success'
  | 'question'
  | 'warning'
  | 'important'
  | 'danger'
  | 'example'
  | 'quote';

interface CalloutMeta {
  label: string;
  tone: CalloutTone;
}

const CALLOUT_TYPES: Record<string, CalloutMeta> = {
  note: { label: 'Note', tone: 'note' },
  info: { label: 'Info', tone: 'info' },
  todo: { label: 'Todo', tone: 'info' },
  abstract: { label: 'Abstract', tone: 'abstract' },
  summary: { label: 'Summary', tone: 'abstract' },
  tldr: { label: 'TL;DR', tone: 'abstract' },
  tip: { label: 'Tip', tone: 'tip' },
  hint: { label: 'Hint', tone: 'tip' },
  success: { label: 'Success', tone: 'success' },
  check: { label: 'Check', tone: 'success' },
  done: { label: 'Done', tone: 'success' },
  question: { label: 'Question', tone: 'question' },
  help: { label: 'Help', tone: 'question' },
  faq: { label: 'FAQ', tone: 'question' },
  warning: { label: 'Warning', tone: 'warning' },
  attention: { label: 'Attention', tone: 'warning' },
  important: { label: 'Important', tone: 'important' },
  caution: { label: 'Caution', tone: 'danger' },
  fail: { label: 'Fail', tone: 'danger' },
  failure: { label: 'Failure', tone: 'danger' },
  missing: { label: 'Missing', tone: 'danger' },
  danger: { label: 'Danger', tone: 'danger' },
  error: { label: 'Error', tone: 'danger' },
  bug: { label: 'Bug', tone: 'danger' },
  example: { label: 'Example', tone: 'example' },
  quote: { label: 'Quote', tone: 'quote' },
  cite: { label: 'Cite', tone: 'quote' },
};

const CALLOUT_HEADER_RE = new RegExp(
  `^\\[!(${Object.keys(CALLOUT_TYPES)
    .sort((a, b) => b.length - a.length)
    .join('|')})\\]([+-])?(?:[ \\t]+|$)`,
  'i'
);

const MATH_FENCE_LANGS = new Set(['math', 'latex', 'tex', 'katex']);

const WIKILINK_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;
const WIKILINK_MEDIA_EMBED_EXT_RE = /\.(mp3|wav|ogg|m4a|mp4|webm|mov|pdf)$/i;

function sanitizeFootnoteSlug(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'note';
}

function isRelativeUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\')
  ) {
    return false;
  }
  return !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed);
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SAFE_DATA_IMAGE_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_TABLE_ALIGN_STYLE_RE = /^text-align:(?:left|right|center)$/;

/**
 * Strict safe-URL allowlist used to verify whether markdown-it link/image
 * attributes can safely bypass redundant DOMPurify post-sanitization.
 * Rejects control chars, protocol-relative URLs, javascript:/vbscript:/data:text/html/
 * data:image/svg, and any relative path with a colon or backslash in its first segment.
 */
export function isSafeMarkdownUrl(
  rawUrl: string,
  allowDataImage = false
): boolean {
  if (!rawUrl || rawUrl !== rawUrl.trim() || CONTROL_CHAR_RE.test(rawUrl)) {
    return false;
  }

  if (rawUrl.startsWith('#')) {
    return true;
  }

  if (rawUrl.startsWith('/')) {
    return !rawUrl.startsWith('//') && !rawUrl.startsWith('/\\');
  }

  if (
    /^(?:https?:\/\/|asset:\/\/|mailto:|tel:|file:\/\/\/|file:\/\/localhost\/)/i.test(
      rawUrl
    )
  ) {
    return true;
  }

  if (allowDataImage && SAFE_DATA_IMAGE_URL_RE.test(rawUrl)) {
    return true;
  }

  // Relative path: reject colons or backslashes before the first '/', '?', or '#'.
  for (let i = 0; i < rawUrl.length; i++) {
    const ch = rawUrl.charCodeAt(i);
    if (ch === 0x2f /* / */ || ch === 0x3f /* ? */ || ch === 0x23 /* # */) {
      return true;
    }
    if (ch === 0x3a /* : */ || ch === 0x5c /* \ */) {
      return false;
    }
  }
  return true;
}

function escapeHtmlBasic(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stripHtmlComments(raw: string): string {
  return raw.replace(/<!--[\s\S]*?-->/g, '');
}

function enhanceAbbrElements(rawHtml: string): string {
  if (!/<abbr\b/i.test(rawHtml)) {
    return rawHtml;
  }
  return rawHtml.replace(/<abbr\b([^>]*)>/gi, (full, attrsRaw: string) => {
    const titleMatch = attrsRaw.match(
      /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i
    );
    if (!titleMatch) {
      return full;
    }
    const rawTitle = titleMatch[1] ?? titleMatch[2] ?? '';
    const escapedTooltip = rawTitle.replace(/"/g, '&quot;');
    let attrs = attrsRaw;

    const classMatch = attrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (classMatch) {
      const existing = (classMatch[1] ?? classMatch[2] ?? '').trim();
      const parts = existing ? existing.split(/\s+/) : [];
      if (!parts.includes('beread-abbr')) {
        parts.push('beread-abbr');
        attrs = attrs.replace(
          /\bclass\s*=\s*(?:"[^"]*"|'[^']*')/i,
          `class="${parts.join(' ').replace(/"/g, '&quot;')}"`
        );
      }
    } else {
      attrs += ' class="beread-abbr"';
    }

    if (!/\bdata-tooltip\s*=/i.test(attrs)) {
      attrs += ` data-tooltip="${escapedTooltip}"`;
    }
    if (!/\baria-label\s*=/i.test(attrs)) {
      attrs += ` aria-label="${escapedTooltip}"`;
    }
    if (!/\btabindex\s*=/i.test(attrs)) {
      attrs += ' tabindex="0"';
    }

    return `<abbr${attrs}>`;
  });
}

function rewriteInlineHtmlAssets(
  rawHtml: string,
  resolveAssetUrl?: (rawSrc: string) => string
): string {
  const enhanced = enhanceAbbrElements(stripHtmlComments(rawHtml));
  if (!resolveAssetUrl || !/<img\b/i.test(enhanced)) {
    return enhanced;
  }
  return enhanced.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, rawSrc: string) => {
      if (!isRelativeUrl(rawSrc)) {
        return full;
      }
      const resolved = resolveAssetUrl(rawSrc);
      if (!resolved) {
        return full;
      }
      return `${prefix}${quote}${escapeHtmlBasic(resolved)}${quote}`;
    }
  );
}

/**
 * Shared singleton markdown-it instance for prose segments.
 * Safe inline HTML is enabled and strictly filtered through DOMPurify's
 * allowlist in `sanitizeMarkdownHtml`.
 */
const markdownItInstance = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  breaks: true,
  highlight: (str: string, lang: string): string => {
    const cleanLang = lang.trim().split(/\s+/)[0] ?? '';
    if (cleanLang && hljs.getLanguage(cleanLang)) {
      try {
        const highlighted = hljs.highlight(str, {
          language: cleanLang,
          ignoreIllegals: true,
        }).value;
        return `<pre class="hljs"><code class="language-${escapeHtmlBasic(cleanLang)}">${highlighted}</code></pre>`;
      } catch {
        // Fall back to auto-escaped pre block below
      }
    }

    const escaped = escapeHtmlBasic(str);
    const classAttr = cleanLang
      ? ` class="language-${escapeHtmlBasic(cleanLang)}"`
      : '';
    return `<pre class="hljs"><code${classAttr}>${escaped}</code></pre>`;
  },
});

// Prevent `.md` filenames (like `BeRead.md`) from being auto-linked as Moldova ccTLD URLs.
markdownItInstance.linkify.set({ fuzzyLink: false });

const baseMarkdownValidateLink =
  markdownItInstance.validateLink.bind(markdownItInstance);

function isSafeAiFileUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return false;
  }
  return /^file:\/\/\/|^file:\/\/localhost\//i.test(trimmed);
}

const defaultMarkdownValidateLink = (url: string): boolean =>
  baseMarkdownValidateLink(url) || isSafeAiFileUrl(url);

markdownItInstance.validateLink = defaultMarkdownValidateLink;

interface ParsedAiFileChipMeta {
  path: string;
  hash: string;
  kind: 'file-url' | 'md-link';
  label: string;
  locBadge: string;
  tooltip: string;
}

const AI_FILE_CHIP_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 2.25h4.75L12.5 5.5v8.25a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z"/><polyline points="9 2.25 9 5.75 12.5 5.75"/><line x1="5.75" y1="8.75" x2="10.25" y2="8.75"/><line x1="5.75" y1="11.25" x2="8.75" y2="11.25"/></svg>';

function safeDecodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractPathBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const slashIdx = normalized.lastIndexOf('/');
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
}

function formatLineRangeBadge(startRaw: string, endRaw?: string): string {
  const start = Number(startRaw);
  if (!Number.isFinite(start) || start < 1) return '';
  if (endRaw !== undefined && endRaw !== '') {
    const end = Number(endRaw);
    if (Number.isFinite(end) && end > start) {
      return `L${start}-${end}`;
    }
  }
  return `L${start}`;
}

function buildAiFileChipMeta(
  rawHref: string,
  rawLabelText: string
): ParsedAiFileChipMeta | null {
  const trimmedHref = rawHref.trim();
  if (!trimmedHref || CONTROL_CHAR_RE.test(trimmedHref)) {
    return null;
  }

  const isFileUrl = isSafeAiFileUrl(trimmedHref);
  const isLocalMd = !isFileUrl && isRelativeMarkdownLink(trimmedHref);
  if (!isFileUrl && !isLocalMd) {
    return null;
  }

  const hashIdx = trimmedHref.indexOf('#');
  const beforeHash = hashIdx === -1 ? trimmedHref : trimmedHref.slice(0, hashIdx);
  const rawHash = hashIdx === -1 ? '' : trimmedHref.slice(hashIdx + 1);
  const pathBeforeQuery = beforeHash.split('?')[0];

  let rawPathPart = pathBeforeQuery;
  if (isFileUrl) {
    if (/^file:\/\/localhost\//i.test(rawPathPart)) {
      rawPathPart = rawPathPart.slice('file://localhost'.length);
    } else {
      rawPathPart = rawPathPart.slice('file://'.length);
    }
  }

  const decodedPath = safeDecodeUriSegment(rawPathPart).trim();
  if (!decodedPath) {
    return null;
  }

  let decodedHash = safeDecodeUriSegment(rawHash).trim();
  let locBadge = '';
  const hashLineMatch = decodedHash.match(/^L(\d+)(?:-L?(\d+))?$/i);
  if (hashLineMatch) {
    locBadge = formatLineRangeBadge(hashLineMatch[1], hashLineMatch[2]);
  }

  const trimmedLabel = rawLabelText.replace(/\s+/g, ' ').trim();
  let cleanLabel = trimmedLabel;

  const isRawUrlOrAbsPathLabel =
    !cleanLabel ||
    /^file:\/\//i.test(cleanLabel) ||
    cleanLabel === trimmedHref ||
    cleanLabel === decodedPath ||
    (isFileUrl && cleanLabel.startsWith('/') && cleanLabel.includes('/'));

  if (isRawUrlOrAbsPathLabel) {
    cleanLabel = extractPathBasename(decodedPath) || decodedPath;
  } else if (locBadge) {
    // Strip trailing redundant line specifiers like ":6-9", ":L6-L9", "#L6-L9", or " (L6-L9)"
    const stripped = cleanLabel
      .replace(/(?::L?|#L?|\s*\(L?)\d+(?:-L?\d+)?\)?$/i, '')
      .trim();
    if (stripped.length > 0) {
      cleanLabel = stripped;
    }
  } else if (!decodedHash) {
    // Support inline filename:6-9 labels when URL omitted the #L fragment
    const inlineLocMatch = cleanLabel.match(
      /^(.+\.[a-zA-Z0-9]{1,10}):L?(\d+)(?:-L?(\d+))?$/
    );
    if (inlineLocMatch) {
      const start = Number(inlineLocMatch[2]);
      const end = inlineLocMatch[3] ? Number(inlineLocMatch[3]) : undefined;
      if (Number.isFinite(start) && start >= 1) {
        cleanLabel = inlineLocMatch[1].trim();
        locBadge = formatLineRangeBadge(inlineLocMatch[2], inlineLocMatch[3]);
        decodedHash =
          end !== undefined && Number.isFinite(end) && end > start
            ? `L${start}-L${end}`
            : `L${start}`;
      }
    }
  }

  const tooltip = decodedHash ? `${decodedPath}#${decodedHash}` : decodedPath;

  return {
    path: decodedPath,
    hash: decodedHash,
    kind: isFileUrl ? 'file-url' : 'md-link',
    label: cleanLabel || extractPathBasename(decodedPath) || decodedPath,
    locBadge,
    tooltip,
  };
}

markdownItInstance.renderer.rules.beread_ai_file_chip = (tokens, idx) => {
  const meta = tokens[idx]?.meta as ParsedAiFileChipMeta | undefined;
  if (!meta) return '';
  const locHtml = meta.locBadge
    ? `<span class="beread-ai-file-chip-loc">${escapeHtmlBasic(meta.locBadge)}</span>`
    : '';
  return `<a class="beread-ai-file-chip" href="#beread-file" data-beread-file-link="${escapeHtmlBasic(meta.path)}" data-beread-file-hash="${escapeHtmlBasic(meta.hash)}" data-beread-file-kind="${meta.kind}" title="${escapeHtmlBasic(meta.tooltip)}"><span class="beread-ai-file-chip-icon" aria-hidden="true">${AI_FILE_CHIP_ICON_SVG}</span><span class="beread-ai-file-chip-name">${escapeHtmlBasic(meta.label)}</span>${locHtml}</a>`;
};

const defaultLinkOpen =
  markdownItInstance.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

markdownItInstance.renderer.rules.link_open = (
  tokens,
  idx,
  options,
  env,
  self
) => {
  const token = tokens[idx];
  const href = token?.attrGet('href') ?? '';
  const renderEnv = env as MarkdownRenderEnv | undefined;
  if (!href || !isSafeMarkdownUrl(href, false)) {
    if (renderEnv) {
      renderEnv.hasUnsafeRenderedAttr = true;
    }
  }
  if (/^https?:\/\//i.test(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  } else if (isRelativeMarkdownLink(href)) {
    token.attrSet('data-beread-md-link', href);
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

const defaultImageRenderer =
  markdownItInstance.renderer.rules.image ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

interface MediaBlockMeta {
  mediaKind: Exclude<MediaKind, 'image'>;
  rawTarget: string;
  altOrAlias: string;
  heading: string;
  isWikilink: boolean;
}

function resolveMediaAssetSrc(
  rawTarget: string,
  renderEnv: MarkdownRenderEnv | undefined,
  isWikilink: boolean
): string {
  const basePath = stripMediaUrlHash(rawTarget);
  const hashSuffix =
    basePath.length < rawTarget.length ? rawTarget.slice(basePath.length) : '';
  let resolved = rawTarget;

  if (basePath && isRelativeUrl(basePath)) {
    const fn = isWikilink
      ? (renderEnv?.resolveWikilinkAsset ?? renderEnv?.resolveAssetUrl)
      : renderEnv?.resolveAssetUrl;
    if (fn) {
      const candidate = fn(basePath);
      if (candidate) {
        resolved =
          hashSuffix && !candidate.includes('#')
            ? `${candidate}${hashSuffix}`
            : candidate;
      }
    }
  }
  return resolved;
}

let pdfSlotNonce = 0;

function renderMediaCardHtml(
  kind: Exclude<MediaKind, 'image'>,
  rawTarget: string,
  resolvedSrc: string,
  meta: ParsedMediaEmbedMeta,
  renderEnv: MarkdownRenderEnv | undefined,
  bkAttrs = ''
): string {
  const isSafe = Boolean(resolvedSrc) && isSafeMarkdownUrl(resolvedSrc, false);
  if (!isSafe && renderEnv) {
    renderEnv.hasUnsafeRenderedAttr = true;
  }

  const escapedTarget = escapeHtmlBasic(rawTarget);
  const titleText = meta.caption || meta.filename || rawTarget;
  const escapedTitle = escapeHtmlBasic(titleText);

  if (kind === 'video') {
    const widthAttr = meta.width ? ` width="${meta.width}"` : '';
    const heightAttr = meta.height ? ` height="${meta.height}"` : '';
    const srcAttr = isSafe ? ` src="${escapeHtmlBasic(resolvedSrc)}"` : '';
    const captionHtml = meta.caption
      ? `<figcaption class="beread-media-caption">${escapeHtmlBasic(meta.caption)}</figcaption>`
      : '';
    return `<figure class="beread-media-card is-video"${bkAttrs} data-media-kind="video" data-media-target="${escapedTarget}"><video class="beread-media-video"${srcAttr} controls preload="metadata" playsinline${widthAttr}${heightAttr}></video>${captionHtml}</figure>`;
  }

  if (kind === 'audio') {
    const srcAttr = isSafe ? ` src="${escapeHtmlBasic(resolvedSrc)}"` : '';
    return `<figure class="beread-media-card is-audio"${bkAttrs} data-media-kind="audio" data-media-target="${escapedTarget}"><div class="beread-media-header"><span class="beread-media-badge">AUDIO</span><span class="beread-media-title">${escapedTitle}</span></div><audio class="beread-media-audio"${srcAttr} controls preload="metadata"></audio></figure>`;
  }

  // kind === 'pdf'
  const page = meta.page;
  const pageAttr = page ? ` data-media-page="${page}"` : '';
  const pageBadge = page
    ? `<span class="beread-media-page-badge">P.${page}</span>`
    : '';
  const iframeHeight = meta.height ?? 520;
  const widthAttr = meta.width ? ` width="${meta.width}"` : '';

  let frameBodyHtml: string;
  if (!isSafe) {
    frameBodyHtml = `<div class="beread-media-fallback">无法预览此 PDF 资源</div>`;
  } else {
    const iframeSrc = appendPdfPageHash(resolvedSrc, page);
    const iframeHtml = `<iframe class="beread-media-pdf-frame" src="${escapeHtmlBasic(iframeSrc)}" title="${escapedTitle}" height="${iframeHeight}"${widthAttr} loading="lazy"></iframe>`;
    if (renderEnv?.usePdfSlots) {
      if (!renderEnv.trustedPdfSlots) {
        renderEnv.trustedPdfSlots = [];
      }
      const slotId = `pdf-${++pdfSlotNonce}-${renderEnv.trustedPdfSlots.length}`;
      renderEnv.trustedPdfSlots.push({ slotId, html: iframeHtml });
      frameBodyHtml = `<div class="beread-media-pdf-slot" data-media-slot="${slotId}"></div>`;
    } else {
      frameBodyHtml = iframeHtml;
    }
  }

  return `<figure class="beread-media-card is-pdf"${bkAttrs} data-media-kind="pdf" data-media-target="${escapedTarget}"${pageAttr}><div class="beread-media-header"><span class="beread-media-badge">PDF</span><span class="beread-media-title">${escapedTitle}</span>${pageBadge}</div>${frameBodyHtml}</figure>`;
}

markdownItInstance.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const src = token?.attrGet('src') ?? '';
  const renderEnv = env as MarkdownRenderEnv | undefined;
  const mediaKind = classifyMediaKind(src);

  if (mediaKind === 'video' || mediaKind === 'audio' || mediaKind === 'pdf') {
    const resolved = resolveMediaAssetSrc(src, renderEnv, false);
    const altText = token?.children
      ? self.renderInlineAsText(token.children, options, env)
      : '';
    const meta = parseMediaEmbedMeta(src, altText);
    return renderMediaCardHtml(mediaKind, src, resolved, meta, renderEnv);
  }

  const resolver = renderEnv?.resolveAssetUrl;
  if (src && resolver && isRelativeUrl(src)) {
    const resolved = resolver(src);
    if (resolved) {
      token.attrSet('src', resolved);
    }
  }
  const finalSrc = token?.attrGet('src') ?? '';
  if (!finalSrc || !isSafeMarkdownUrl(finalSrc, true)) {
    if (renderEnv) {
      renderEnv.hasUnsafeRenderedAttr = true;
    }
  }
  token?.attrSet('loading', 'lazy');
  token?.attrSet('decoding', 'async');
  return defaultImageRenderer(tokens, idx, options, env, self);
};

markdownItInstance.renderer.rules.html_block = (tokens, idx, _options, env) => {
  const resolver = (env as MarkdownRenderEnv | undefined)?.resolveAssetUrl;
  return rewriteInlineHtmlAssets(tokens[idx]?.content ?? '', resolver);
};

markdownItInstance.renderer.rules.html_inline = (tokens, idx, _options, env) => {
  const resolver = (env as MarkdownRenderEnv | undefined)?.resolveAssetUrl;
  return rewriteInlineHtmlAssets(tokens[idx]?.content ?? '', resolver);
};

const defaultTableOpen =
  markdownItInstance.renderer.rules.table_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

const defaultTableClose =
  markdownItInstance.renderer.rules.table_close ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

markdownItInstance.renderer.rules.table_open = (
  tokens,
  idx,
  options,
  env,
  self
) => {
  const token = tokens[idx];
  const bkStart = token?.attrGet('data-bk-start');
  const bkEnd = token?.attrGet('data-bk-end');
  const bkAttrs =
    bkStart !== null && bkEnd !== null
      ? ` data-bk-start="${escapeHtmlBasic(bkStart)}" data-bk-end="${escapeHtmlBasic(bkEnd)}"`
      : '';

  const origAttrs = token?.attrs ?? null;
  if (token && origAttrs && bkStart !== null && bkEnd !== null) {
    token.attrs = origAttrs.filter(
      ([name]) => name !== 'data-bk-start' && name !== 'data-bk-end'
    );
  }
  const rendered = defaultTableOpen(tokens, idx, options, env, self);
  if (token) {
    token.attrs = origAttrs;
  }

  return `<div class="beread-table-frame"${bkAttrs} data-overflow="false" data-can-scroll-left="false" data-can-scroll-right="false"><div class="beread-table-wrap"${bkAttrs}>${rendered}`;
};

markdownItInstance.renderer.rules.table_close = (
  tokens,
  idx,
  options,
  env,
  self
) => {
  return `${defaultTableClose(tokens, idx, options, env, self)}</div><div class="beread-table-xbar" aria-hidden="true"><div class="beread-table-xbar-track"><div class="beread-table-xbar-thumb"></div></div></div></div>\n`;
};

const defaultThOpen =
  markdownItInstance.renderer.rules.th_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

const defaultTdOpen =
  markdownItInstance.renderer.rules.td_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

function applyTableCellAlignClass(token: MarkdownToken | undefined): void {
  const styleAttr = token?.attrGet('style');
  if (!styleAttr) return;
  const match = styleAttr.match(/text-align\s*:\s*(left|center|right)/i);
  if (!match) return;
  const alignClass = `beread-align-${match[1].toLowerCase()}`;
  const existing = token?.attrGet('class') ?? '';
  if (!existing.split(/\s+/).includes(alignClass)) {
    token?.attrJoin('class', alignClass);
  }
}

markdownItInstance.renderer.rules.th_open = (tokens, idx, options, env, self) => {
  applyTableCellAlignClass(tokens[idx]);
  return defaultThOpen(tokens, idx, options, env, self);
};

markdownItInstance.renderer.rules.td_open = (tokens, idx, options, env, self) => {
  applyTableCellAlignClass(tokens[idx]);
  return defaultTdOpen(tokens, idx, options, env, self);
};

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx';

export interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface ParsedDiffBlock {
  filename: string | null;
  adds: number;
  dels: number;
  lines: ParsedDiffLine[];
}

const DIFF_META_PREFIX_RE =
  /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|new file mode |deleted file mode |old mode |new mode |rename from |rename to |copy from |copy to |similarity index |dissimilarity index |Binary files |---\s|\+\+\+\s)/;

function cleanDiffHeaderPath(rawPath: string): string | null {
  const pathPart = rawPath.split('\t')[0]?.trim() ?? '';
  if (!pathPart || pathPart === '/dev/null') {
    return null;
  }
  const stripped = pathPart.replace(/^(?:[ab])\//, '');
  return stripped || null;
}

/**
 * Parses a unified diff / patch code block into classified lines, extracted
 * filename (preferring `+++ b/<path>`, falling back to `--- a/<path>` or
 * `diff --git`), and addition/deletion line counts.
 */
export function parseDiffCode(rawDiff: string): ParsedDiffBlock {
  const normalized = rawDiff.replace(/\r\n?/g, '\n');
  const trimmed = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  const rawLines = trimmed.length > 0 ? trimmed.split('\n') : [];

  let plusFilename: string | null = null;
  let minusFilename: string | null = null;
  let gitFilename: string | null = null;
  let adds = 0;
  let dels = 0;
  const lines: ParsedDiffLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    let kind: DiffLineKind = 'ctx';

    if (line.startsWith('+++ ')) {
      kind = 'meta';
      if (plusFilename === null) {
        plusFilename = cleanDiffHeaderPath(line.slice(4));
      }
    } else if (line.startsWith('--- ')) {
      kind = 'meta';
      if (minusFilename === null) {
        minusFilename = cleanDiffHeaderPath(line.slice(4));
      }
    } else if (line.startsWith('diff --git ')) {
      kind = 'meta';
      if (gitFilename === null) {
        const gitMatch = line.match(/^diff --git\s+a\/(.+?)\s+b\/(.+)$/);
        if (gitMatch?.[2]) {
          gitFilename = gitMatch[2].trim();
        }
      }
    } else if (DIFF_META_PREFIX_RE.test(line)) {
      kind = 'meta';
    } else if (line.startsWith('@@')) {
      kind = 'hunk';
    } else if (line.startsWith('+')) {
      kind = 'add';
      adds++;
    } else if (line.startsWith('-')) {
      kind = 'del';
      dels++;
    }

    lines.push({ kind, text: line });
  }

  return {
    filename: plusFilename ?? minusFilename ?? gitFilename,
    adds,
    dels,
    lines,
  };
}

/**
 * Renders the optional `.beread-diff-header` bar displaying extracted filename
 * and `+adds` / `-dels` stat badges.
 */
export function formatDiffHeaderHtml(parsed: ParsedDiffBlock): string {
  if (!parsed.filename && parsed.adds === 0 && parsed.dels === 0) {
    return '';
  }
  const fileHtml = parsed.filename
    ? `<span class="beread-diff-file">${escapeHtmlBasic(parsed.filename)}</span>`
    : '';
  const statsHtml = `<span class="beread-diff-stats"><span class="beread-diff-stat is-add">+${parsed.adds}</span><span class="beread-diff-stat is-del">-${parsed.dels}</span></span>`;
  return `<div class="beread-diff-header">${fileHtml}${statsHtml}</div>`;
}

/**
 * Renders HTML-escaped `<span class="beread-diff-line is-...">` lines for a
 * parsed diff block. Reusable by both Read Mode and Live Preview widgets.
 */
export function formatDiffLinesHtml(parsed: ParsedDiffBlock): string {
  return parsed.lines
    .map(
      (line) =>
        `<span class="beread-diff-line is-${line.kind}">${escapeHtmlBasic(line.text)}</span>`
    )
    .join('\n');
}

/**
 * Formats a complete `.beread-code-block.is-diff` HTML block for `diff` / `patch`
 * fenced code blocks. Exported for reuse in Live Preview `blockWidgets.ts`.
 */
export function formatDiffCodeBlockHtml(
  rawDiff: string,
  options?: { lang?: string; bkAttrs?: string }
): string {
  const cleanLang = (options?.lang ?? 'diff').trim() || 'diff';
  const bkAttrs = options?.bkAttrs ?? '';
  const escapedLang = escapeHtmlBasic(cleanLang);
  const parsed = parseDiffCode(rawDiff);
  const diffHeaderHtml = formatDiffHeaderHtml(parsed);
  const linesHtml = formatDiffLinesHtml(parsed);

  return `<div class="beread-code-block is-diff"${bkAttrs} data-code-lang="${escapedLang}"><div class="beread-code-header"><span class="beread-code-lang">${escapedLang}</span><button type="button" class="beread-code-copy-btn" data-beread-copy-code="true" aria-label="复制代码">复制</button></div>${diffHeaderHtml}<pre class="hljs beread-diff-pre"><code class="language-${escapedLang}">${linesHtml}</code></pre></div>`;
}

export type DataviewBlockKind = 'dataview' | 'dataviewjs';

export interface DataviewClause {
  keyword: string;
  expr: string;
}

export interface ParsedDataviewBlock {
  kind: DataviewBlockKind;
  verb: string;
  clauses: DataviewClause[];
  rawSource: string;
}

const DATAVIEW_VERB_RE =
  /^\s*(TABLE(?:\s+WITHOUT\s+ID)?|LIST(?:\s+WITHOUT\s+ID)?|TASK|CALENDAR)\b/i;

const DATAVIEW_CLAUSE_RE =
  /^\s*(TABLE(?:\s+WITHOUT\s+ID)?|LIST(?:\s+WITHOUT\s+ID)?|TASK|CALENDAR|FROM|WHERE|SORT|GROUP\s+BY|FLATTEN|LIMIT)\b(.*)$/i;

/**
 * Parses a fenced `dataview` or `dataviewjs` code block into a query verb badge
 * and structured DQL clauses for static semantic rendering.
 */
export function parseDataviewCode(
  rawSource: string,
  kind: DataviewBlockKind = 'dataview'
): ParsedDataviewBlock {
  const normalized = rawSource.replace(/\r\n?/g, '\n');
  const trimmed = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;

  if (kind === 'dataviewjs') {
    return {
      kind,
      verb: 'JS',
      clauses: [],
      rawSource: trimmed,
    };
  }

  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let verb = 'TABLE';
  if (lines.length > 0) {
    const firstMatch = lines[0].match(DATAVIEW_VERB_RE);
    if (firstMatch) {
      verb = firstMatch[1].split(/\s+/)[0].toUpperCase();
    } else {
      verb = 'DQL';
    }
  } else {
    verb = 'DQL';
  }

  const clauses: DataviewClause[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(DATAVIEW_CLAUSE_RE);
    if (match) {
      const keyword = match[1].replace(/\s+/g, ' ').toUpperCase();
      const expr = match[2].trim();
      clauses.push({ keyword, expr });
    } else {
      clauses.push({ keyword: '', expr: line });
    }
  }

  return {
    kind,
    verb,
    clauses,
    rawSource: trimmed,
  };
}

/**
 * Formats a `.beread-dataview-card` static semantic view HTML block for
 * `dataview` and `dataviewjs` fences. Exported for reuse in Live Preview
 * `blockWidgets.ts`.
 */
export function formatDataviewCardHtml(
  rawSource: string,
  kind: DataviewBlockKind = 'dataview',
  options?: { bkAttrs?: string }
): string {
  const bkAttrs = options?.bkAttrs ?? '';
  const parsed = parseDataviewCode(rawSource, kind);

  let queryInnerHtml: string;
  if (parsed.kind === 'dataviewjs') {
    queryInnerHtml = `<pre class="beread-dv-js-code"><code>${escapeHtmlBasic(parsed.rawSource)}</code></pre>`;
  } else {
    queryInnerHtml = parsed.clauses
      .map((clause) => {
        const kwHtml = `<span class="beread-dv-kw">${escapeHtmlBasic(clause.keyword)}</span>`;
        const exprHtml = clause.expr
          ? `<span class="beread-dv-expr">${escapeHtmlBasic(clause.expr)}</span>`
          : '';
        return `<div class="beread-dv-clause">${kwHtml}${exprHtml}</div>`;
      })
      .join('');
  }

  return `<div class="beread-dataview-card"${bkAttrs} data-dv-kind="${parsed.kind}"><div class="beread-dv-header"><span class="beread-dv-badge">${escapeHtmlBasic(parsed.verb)}</span><span class="beread-dv-title">Dataview 静态语义视图</span></div><div class="beread-dv-query">${queryInnerHtml}</div></div>`;
}

const defaultFenceRenderer =
  markdownItInstance.renderer.rules.fence ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

markdownItInstance.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const bkStart = token?.attrGet('data-bk-start');
  const bkEnd = token?.attrGet('data-bk-end');
  const bkAttrs =
    bkStart !== null && bkEnd !== null
      ? ` data-bk-start="${escapeHtmlBasic(bkStart)}" data-bk-end="${escapeHtmlBasic(bkEnd)}"`
      : '';

  const info = token?.info
    ? markdownItInstance.utils.unescapeAll(token.info).trim()
    : '';
  const cleanLang = info.split(/\s+/)[0] ?? '';
  const lowerLang = cleanLang.toLowerCase();

  if (lowerLang === 'mermaid') {
    const rawMermaid = token?.content ?? '';
    const escapedSrc = escapeHtmlBasic(rawMermaid);
    const encodedSrc = encodeURIComponent(rawMermaid);
    return `<div class="beread-mermaid-block beread-mermaid-pending"${bkAttrs} data-mermaid-src="${encodedSrc}"><pre class="beread-mermaid-fallback"><code>${escapedSrc}</code></pre></div>\n`;
  }

  if (MATH_FENCE_LANGS.has(lowerLang)) {
    const mathSrc = (token?.content ?? '').trim();
    const escapedSrc = escapeHtmlBasic(mathSrc);
    return `<div class="beread-math-block beread-math-pending"${bkAttrs} data-math-src="${escapedSrc}" data-math-display="true">${escapedSrc}</div>\n`;
  }

  if (lowerLang === 'diff' || lowerLang === 'patch') {
    return `${formatDiffCodeBlockHtml(token?.content ?? '', {
      lang: cleanLang || lowerLang,
      bkAttrs,
    })}\n`;
  }

  if (lowerLang === 'dataview' || lowerLang === 'dataviewjs') {
    return `${formatDataviewCardHtml(token?.content ?? '', lowerLang, {
      bkAttrs,
    })}\n`;
  }

  let preHtml: string;
  if ((env as MarkdownRenderEnv | undefined)?.deferCodeHighlight && token) {
    const hasHighlightLang = Boolean(
      cleanLang && isSupportedHljsLanguage(cleanLang)
    );
    const langAttr = hasHighlightLang
      ? ` data-hljs-lang="${escapeHtmlBasic(cleanLang)}"`
      : '';
    const classAttr = cleanLang
      ? ` class="language-${escapeHtmlBasic(cleanLang)}"`
      : '';
    const escaped = escapeHtmlBasic(token.content);
    preHtml = `<pre class="hljs"${langAttr}><code${classAttr}>${escaped}</code></pre>`;
  } else {
    preHtml = defaultFenceRenderer(tokens, idx, options, env, self);
  }

  const escapedLang = escapeHtmlBasic(cleanLang);
  const displayLang = escapeHtmlBasic(cleanLang || 'text');
  return `<div class="beread-code-block"${bkAttrs} data-code-lang="${escapedLang}"><div class="beread-code-header"><span class="beread-code-lang">${displayLang}</span><button type="button" class="beread-code-copy-btn" data-beread-copy-code="true" aria-label="复制代码">复制</button></div>${preHtml}</div>\n`;
};

markdownItInstance.renderer.rules.beread_task_checkbox = (tokens, idx) => {
  const checked = Boolean(tokens[idx]?.meta?.checked);
  return `<input type="checkbox" class="beread-task-checkbox"${checked ? ' checked' : ''} disabled>`;
};

markdownItInstance.renderer.rules.beread_li_bullet = () =>
  '<span class="beread-li-bullet" aria-hidden="true"></span>';

const CALLOUT_ICON_PATHS: Record<string, string> = {
  note: '<path d="M11.5 2.5l2 2-7.5 7.5H4v-2l7.5-7.5z"/><path d="M3 13.5h10"/>',
  info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.5v3.5"/><circle cx="8" cy="5.2" r="0.6" fill="currentColor" stroke="none"/>',
  todo: '<rect x="2.5" y="2.5" width="11" height="11" rx="2.5"/><path d="M5.5 8.2l1.7 1.7 3.3-3.6"/>',
  abstract: '<rect x="3" y="2.5" width="10" height="11" rx="1.5"/><path d="M5.5 6h5"/><path d="M5.5 8.5h5"/><path d="M5.5 11h3"/>',
  summary: '<rect x="3" y="2.5" width="10" height="11" rx="1.5"/><path d="M5.5 6h5"/><path d="M5.5 8.5h5"/><path d="M5.5 11h3"/>',
  tldr: '<rect x="3" y="2.5" width="10" height="11" rx="1.5"/><path d="M5.5 6h5"/><path d="M5.5 8.5h5"/><path d="M5.5 11h3"/>',
  tip: '<path d="M8 2.2a4.3 4.3 0 0 0-2.5 7.8c.4.3.7.8.7 1.3V12h3.6v-.7c0-.5.3-1 .7-1.3A4.3 4.3 0 0 0 8 2.2z"/><path d="M6.4 13.8h3.2"/>',
  hint: '<path d="M8 2.2a4.3 4.3 0 0 0-2.5 7.8c.4.3.7.8.7 1.3V12h3.6v-.7c0-.5.3-1 .7-1.3A4.3 4.3 0 0 0 8 2.2z"/><path d="M6.4 13.8h3.2"/>',
  success: '<circle cx="8" cy="8" r="6"/><path d="M5.5 8.2l1.7 1.7 3.3-3.5"/>',
  check: '<circle cx="8" cy="8" r="6"/><path d="M5.5 8.2l1.7 1.7 3.3-3.5"/>',
  done: '<circle cx="8" cy="8" r="6"/><path d="M5.5 8.2l1.7 1.7 3.3-3.5"/>',
  question: '<circle cx="8" cy="8" r="6"/><path d="M6.4 6.2a1.7 1.7 0 0 1 3.2.7c0 1.1-1.6 1.3-1.6 2.3"/><circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none"/>',
  help: '<circle cx="8" cy="8" r="6"/><path d="M6.4 6.2a1.7 1.7 0 0 1 3.2.7c0 1.1-1.6 1.3-1.6 2.3"/><circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none"/>',
  faq: '<circle cx="8" cy="8" r="6"/><path d="M6.4 6.2a1.7 1.7 0 0 1 3.2.7c0 1.1-1.6 1.3-1.6 2.3"/><circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none"/>',
  warning: '<path d="M8 2.4L14 13H2L8 2.4z"/><path d="M8 6.4v3.2"/><circle cx="8" cy="11.3" r="0.6" fill="currentColor" stroke="none"/>',
  attention: '<path d="M8 2.4L14 13H2L8 2.4z"/><path d="M8 6.4v3.2"/><circle cx="8" cy="11.3" r="0.6" fill="currentColor" stroke="none"/>',
  important: '<path d="M8 2.3l1.7 3.5 3.8.5-2.8 2.7.7 3.8L8 11l-3.4 1.8.7-3.8-2.8-2.7 3.8-.5L8 2.3z"/>',
  caution: '<path d="M8 2.4L14 13H2L8 2.4z"/><path d="M8 6.4v3.2"/><circle cx="8" cy="11.3" r="0.6" fill="currentColor" stroke="none"/>',
  fail: '<circle cx="8" cy="8" r="6"/><path d="M5.8 5.8l4.4 4.4"/><path d="M10.2 5.8l-4.4 4.4"/>',
  failure: '<circle cx="8" cy="8" r="6"/><path d="M5.8 5.8l4.4 4.4"/><path d="M10.2 5.8l-4.4 4.4"/>',
  missing: '<circle cx="8" cy="8" r="6"/><path d="M5.8 5.8l4.4 4.4"/><path d="M10.2 5.8l-4.4 4.4"/>',
  danger: '<path d="M9 2L4.2 8.6H8L7 14l4.8-6.6H8L9 2z"/>',
  error: '<circle cx="8" cy="8" r="6"/><path d="M5.8 5.8l4.4 4.4"/><path d="M10.2 5.8l-4.4 4.4"/>',
  bug: '<rect x="5" y="5" width="6" height="7" rx="3"/><path d="M6.5 5V3.5M9.5 5V3.5M3 7.5h2M11 7.5h2M3 10.5h2M11 10.5h2"/>',
  example: '<path d="M3 4.5h10M3 8h10M3 11.5h6"/>',
  quote: '<path d="M3.5 6.5h3v3.5H4a1.5 1.5 0 0 1 1.5-5M9.5 6.5h3v3.5H10a1.5 1.5 0 0 1 1.5-5"/>',
  cite: '<path d="M3.5 6.5h3v3.5H4a1.5 1.5 0 0 1 1.5-5M9.5 6.5h3v3.5H10a1.5 1.5 0 0 1 1.5-5"/>',
};

markdownItInstance.renderer.rules.beread_callout_title = (tokens, idx) => {
  const meta = tokens[idx]?.meta as
    | {
        kind?: string;
        calloutType?: string;
        label?: string;
        isDefaultTitle?: boolean;
        foldable?: boolean;
      }
    | undefined;
  const label = String(meta?.label ?? 'Note');
  const calloutType = String(
    meta?.calloutType ?? meta?.kind ?? 'note'
  ).toLowerCase();
  const isDefaultTitle = meta?.isDefaultTitle !== false;
  const foldable = Boolean(meta?.foldable);
  const iconInner = CALLOUT_ICON_PATHS[calloutType] ?? CALLOUT_ICON_PATHS.note;
  const iconSvg = `<svg class="beread-callout-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${iconInner}</svg>`;
  const labelClass = isDefaultTitle
    ? 'beread-callout-label is-default-title'
    : 'beread-callout-label';
  const titleInner = `<span class="beread-callout-title-main">${iconSvg}<span class="${labelClass}">${escapeHtmlBasic(label)}</span></span>`;
  if (foldable) {
    return `<div class="beread-callout-title" role="button" aria-label="${escapeHtmlBasic(label)}">${titleInner}</div>`;
  }
  return `<div class="beread-callout-title">${titleInner}</div>`;
};

markdownItInstance.renderer.rules.beread_math_block = (tokens, idx) => {
  const token = tokens[idx];
  const bkStart = token?.attrGet('data-bk-start');
  const bkEnd = token?.attrGet('data-bk-end');
  const bkAttrs =
    bkStart !== null && bkEnd !== null
      ? ` data-bk-start="${escapeHtmlBasic(bkStart)}" data-bk-end="${escapeHtmlBasic(bkEnd)}"`
      : '';
  const escapedSrc = escapeHtmlBasic(token?.content ?? '');
  return `<div class="beread-math-block beread-math-pending"${bkAttrs} data-math-src="${escapedSrc}" data-math-display="true">${escapedSrc}</div>\n`;
};

markdownItInstance.renderer.rules.beread_math_inline = (tokens, idx) => {
  const escapedSrc = escapeHtmlBasic(tokens[idx]?.content ?? '');
  return `<span class="beread-math-inline beread-math-pending" data-math-src="${escapedSrc}" data-math-display="false">${escapedSrc}</span>`;
};

markdownItInstance.renderer.rules.beread_footnote_ref = (tokens, idx) => {
  const meta = tokens[idx]?.meta as
    | { num: number; refId: string; targetId: string }
    | undefined;
  if (!meta) return '';
  return `<sup class="beread-footnote-ref"><a href="#${escapeHtmlBasic(meta.targetId)}" id="${escapeHtmlBasic(meta.refId)}">${meta.num}</a></sup>`;
};

markdownItInstance.renderer.rules.beread_footnotes_open = () =>
  '<section class="beread-footnotes"><ol>\n';

markdownItInstance.renderer.rules.beread_footnotes_close = () =>
  '</ol></section>\n';

markdownItInstance.renderer.rules.beread_footnote_item_open = (tokens, idx) => {
  const id = String(tokens[idx]?.meta?.targetId ?? '');
  return `<li id="${escapeHtmlBasic(id)}">\n`;
};

markdownItInstance.renderer.rules.beread_footnote_item_close = () => '</li>\n';

markdownItInstance.renderer.rules.beread_footnote_backref = (tokens, idx) => {
  const refId = String(tokens[idx]?.meta?.refId ?? '');
  if (!refId) return '';
  return ` <a href="#${escapeHtmlBasic(refId)}" class="beread-footnote-backref" aria-label="返回正文">↩</a>`;
};

export function isMediaEmbedTarget(target: string): boolean {
  return (
    classifyMediaKind(target) !== null ||
    WIKILINK_IMAGE_EXT_RE.test(target) ||
    WIKILINK_MEDIA_EMBED_EXT_RE.test(target)
  );
}

function stripInlineMarkdownForEmbedSlug(raw: string): string {
  return raw
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, '$2$1')
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, t, a) =>
      a ? String(a) : String(t)
    )
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|\*|_|~~|==)/g, '')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/**
 * Slices a Markdown document (with frontmatter already stripped) to the body
 * of the first heading matching `headingQuery` (up to the next heading of equal
 * or shallower level, ignoring headings inside fenced code blocks). Returns
 * `null` when the requested heading does not exist.
 */
export function sliceEmbedHeadingSection(
  markdown: string,
  headingQuery: string
): string | null {
  const trimmedQuery = headingQuery.trim().replace(/^#+/, '').trim();
  if (!trimmedQuery) return markdown;

  const targetSlug = slugifyHeading(trimmedQuery);
  const lowerQuery = trimmedQuery.toLowerCase();
  const slugger = createHeadingSlugger();
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');

  let inFence: { char: string; len: number } | null = null;
  let matchStartLine = -1;
  let matchLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = { char: marker[0], len: marker.length };
      } else if (
        marker[0] === inFence.char &&
        marker.length >= inFence.len &&
        /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.test(line)
      ) {
        inFence = null;
      }
      continue;
    }
    if (inFence) continue;

    const headingMatch = line.match(
      /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/
    );
    if (!headingMatch) continue;

    const level = headingMatch[1].length;
    const rawHeading = headingMatch[2].trim();
    const plainHeading = stripInlineMarkdownForEmbedSlug(rawHeading);
    const uniqueSlug = slugger(plainHeading);
    const baseSlug = slugifyHeading(plainHeading);

    if (
      matchStartLine === -1 &&
      (uniqueSlug === targetSlug ||
        baseSlug === targetSlug ||
        plainHeading.toLowerCase() === lowerQuery ||
        rawHeading.toLowerCase() === lowerQuery)
    ) {
      matchStartLine = i;
      matchLevel = level;
      continue;
    }

    if (matchStartLine !== -1 && level <= matchLevel) {
      const bodyText = lines.slice(matchStartLine + 1, i).join('\n').trim();
      return bodyText.length > 0
        ? bodyText
        : lines.slice(matchStartLine, i).join('\n').trim();
    }
  }

  if (matchStartLine !== -1) {
    const bodyText = lines.slice(matchStartLine + 1).join('\n').trim();
    return bodyText.length > 0
      ? bodyText
      : lines.slice(matchStartLine).join('\n').trim();
  }

  return null;
}

/**
 * Single-level depth protection for note embeds: converts nested note embeds
 * `![[Other Note]]` into compact clickable `[[Other Note]]` wikilinks while
 * preserving all image/media embeds (`![[diagram.png]]`, `.pdf`, `.mp4`, etc.),
 * fenced code blocks, and inline code spans.
 */
export function flattenNestedNoteEmbeds(markdown: string): string {
  if (!markdown.includes('![[')) {
    return markdown;
  }

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let inFence: { char: string; len: number } | null = null;

  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = { char: marker[0], len: marker.length };
      } else if (
        marker[0] === inFence.char &&
        marker.length >= inFence.len &&
        /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.test(line)
      ) {
        inFence = null;
      }
      continue;
    }
    if (inFence || !line.includes('![[')) continue;

    let out = '';
    let i = 0;
    const len = line.length;
    while (i < len) {
      const ch = line.charCodeAt(i);
      if (ch === 0x5c /* \ */) {
        const end = i + 1 < len ? i + 2 : i + 1;
        out += line.slice(i, end);
        i = end;
        continue;
      }
      if (ch === 0x60 /* ` */) {
        let tickEnd = i + 1;
        while (tickEnd < len && line.charCodeAt(tickEnd) === 0x60) {
          tickEnd++;
        }
        const tickCount = tickEnd - i;
        let scan = tickEnd;
        let matchedClose = -1;
        while (scan < len) {
          if (line.charCodeAt(scan) === 0x60) {
            let closeEnd = scan + 1;
            while (closeEnd < len && line.charCodeAt(closeEnd) === 0x60) {
              closeEnd++;
            }
            if (closeEnd - scan === tickCount) {
              matchedClose = closeEnd;
              break;
            }
            scan = closeEnd;
            continue;
          }
          scan++;
        }
        const end = matchedClose !== -1 ? matchedClose : tickEnd;
        out += line.slice(i, end);
        i = end;
        continue;
      }
      if (
        ch === 0x21 /* ! */ &&
        i + 2 < len &&
        line.charCodeAt(i + 1) === 0x5b /* [ */ &&
        line.charCodeAt(i + 2) === 0x5b /* [ */
      ) {
        const closeIdx = line.indexOf(']]', i + 3);
        if (closeIdx !== -1) {
          const inner = line.slice(i + 3, closeIdx);
          const linkPart = inner.split('|')[0]?.trim() ?? '';
          const targetPart = linkPart.split('#')[0]?.trim() ?? '';
          if (isMediaEmbedTarget(targetPart)) {
            out += line.slice(i, closeIdx + 2);
          } else {
            out += `[[${inner}]]`;
          }
          i = closeIdx + 2;
          continue;
        }
      }
      out += line[i];
      i++;
    }
    lines[l] = out;
  }

  return lines.join('\n');
}

function extractEmbedTitle(parsed: ParsedWikilink): string {
  if (parsed.alias) {
    return parsed.alias;
  }
  if (parsed.target) {
    const normalized = parsed.target.replace(/\\/g, '/').replace(/\/+$/, '');
    const slash = normalized.lastIndexOf('/');
    const base = slash === -1 ? normalized : normalized.slice(slash + 1);
    const stripped = base.replace(/\.(?:md|markdown|mdx)$/i, '');
    return stripped || base;
  }
  return parsed.heading ? `#${parsed.heading}` : parsed.displayText;
}

function renderNoteEmbedCardHtml(
  parsed: ParsedWikilink,
  renderEnv?: MarkdownRenderEnv,
  bkAttrs = ''
): string {
  const isResolved =
    !parsed.target ||
    !renderEnv?.isNoteResolved ||
    renderEnv.isNoteResolved(parsed.target);
  const cardClass = isResolved
    ? 'beread-embed-card'
    : 'beread-embed-card is-missing';
  const titleText = extractEmbedTitle(parsed);
  const headingBadge =
    parsed.heading && parsed.target
      ? `<span class="beread-embed-heading">#${escapeHtmlBasic(parsed.heading)}</span>`
      : '';

  return `<div class="${cardClass}"${bkAttrs} data-embed-target="${escapeHtmlBasic(parsed.target)}" data-embed-heading="${escapeHtmlBasic(parsed.heading)}" data-embed-alias="${escapeHtmlBasic(parsed.alias)}"><div class="beread-embed-header"><span class="beread-embed-icon" aria-hidden="true"></span><span class="beread-embed-title">${escapeHtmlBasic(titleText)}</span>${headingBadge}<button type="button" class="beread-embed-open-btn" data-wikilink-target="${escapeHtmlBasic(parsed.target)}" data-wikilink-heading="${escapeHtmlBasic(parsed.heading)}">打开笔记</button></div><div class="beread-embed-body"></div></div>`;
}

markdownItInstance.renderer.rules.beread_obsidian_comment = () => '';

markdownItInstance.renderer.rules.beread_tag = (tokens, idx) => {
  const meta = tokens[idx]?.meta as
    | { tag: string; priority: string }
    | undefined;
  if (!meta) return '';
  const segments = meta.tag.split('/');
  const innerSegments = segments
    .map((seg, i) => {
      const cls =
        i < segments.length - 1 ? 'beread-tag-parent' : 'beread-tag-leaf';
      return `<span class="${cls}">${escapeHtmlBasic(seg)}</span>`;
    })
    .join('<span class="beread-tag-sep">/</span>');
  return `<span class="beread-tag" data-tag="${escapeHtmlBasic(meta.tag)}" data-tag-priority="${escapeHtmlBasic(meta.priority)}"><span class="beread-tag-hash">#</span>${innerSegments}</span>`;
};

markdownItInstance.renderer.rules.beread_inline_field = (tokens, idx) => {
  const meta = tokens[idx]?.meta as
    | { key: string; value: string }
    | undefined;
  if (!meta) return '';
  return `<span class="beread-inline-field" data-field-key="${escapeHtmlBasic(meta.key)}"><span class="beread-inline-field-key">${escapeHtmlBasic(meta.key)}</span><span class="beread-inline-field-val">${escapeHtmlBasic(meta.value)}</span></span>`;
};

markdownItInstance.renderer.rules.beread_inline_field_open = (tokens, idx) => {
  const key = String(tokens[idx]?.meta?.key ?? '');
  return `<span class="beread-inline-field" data-field-key="${escapeHtmlBasic(key)}"><span class="beread-inline-field-key">${escapeHtmlBasic(key)}</span><span class="beread-inline-field-val">`;
};

markdownItInstance.renderer.rules.beread_inline_field_close = () =>
  '</span></span>';

markdownItInstance.renderer.rules.beread_embed_block = (
  tokens,
  idx,
  _options,
  env
) => {
  const token = tokens[idx];
  const parsed = token?.meta as ParsedWikilink | undefined;
  if (!parsed) return '';
  const bkStart = token?.attrGet('data-bk-start');
  const bkEnd = token?.attrGet('data-bk-end');
  const bkAttrs =
    bkStart !== null && bkEnd !== null
      ? ` data-bk-start="${escapeHtmlBasic(bkStart)}" data-bk-end="${escapeHtmlBasic(bkEnd)}"`
      : '';
  return `${renderNoteEmbedCardHtml(parsed, env as MarkdownRenderEnv | undefined, bkAttrs)}\n`;
};

markdownItInstance.renderer.rules.beread_media_block = (
  tokens,
  idx,
  _options,
  env
) => {
  const token = tokens[idx];
  const meta = token?.meta as MediaBlockMeta | undefined;
  if (!meta) return '';
  const renderEnv = env as MarkdownRenderEnv | undefined;
  const bkStart = token?.attrGet('data-bk-start');
  const bkEnd = token?.attrGet('data-bk-end');
  const bkAttrs =
    bkStart !== null && bkEnd !== null
      ? ` data-bk-start="${escapeHtmlBasic(bkStart)}" data-bk-end="${escapeHtmlBasic(bkEnd)}"`
      : '';
  const resolved = resolveMediaAssetSrc(meta.rawTarget, renderEnv, meta.isWikilink);
  const parsedMeta = parseMediaEmbedMeta(
    meta.rawTarget,
    meta.altOrAlias,
    meta.heading
  );
  return `${renderMediaCardHtml(
    meta.mediaKind,
    meta.rawTarget,
    resolved,
    parsedMeta,
    renderEnv,
    bkAttrs
  )}\n`;
};

markdownItInstance.renderer.rules.beread_wikilink = (
  tokens,
  idx,
  _options,
  env
) => {
  const parsed = tokens[idx]?.meta as ParsedWikilink | undefined;
  if (!parsed) return '';
  const renderEnv = env as MarkdownRenderEnv | undefined;
  const mediaKind = classifyMediaKind(parsed.target);

  if (parsed.isEmbed && mediaKind === 'image') {
    const rawSrc = parsed.target;
    const src = resolveMediaAssetSrc(rawSrc, renderEnv, true);
    if (!src || !isSafeMarkdownUrl(src, true)) {
      if (renderEnv) {
        renderEnv.hasUnsafeRenderedAttr = true;
      }
    }

    const embedMeta = parseMediaEmbedMeta(parsed.target, parsed.alias, parsed.heading);
    const widthAttr = embedMeta.width ? ` width="${embedMeta.width}"` : '';
    const heightAttr = embedMeta.height ? ` height="${embedMeta.height}"` : '';
    const altText = embedMeta.caption || parsed.target;
    return `<img src="${escapeHtmlBasic(src)}" alt="${escapeHtmlBasic(altText)}"${widthAttr}${heightAttr} class="beread-wikilink-image" loading="lazy" decoding="async">`;
  }

  if (
    parsed.isEmbed &&
    (mediaKind === 'video' || mediaKind === 'audio' || mediaKind === 'pdf')
  ) {
    const resolved = resolveMediaAssetSrc(parsed.target, renderEnv, true);
    const embedMeta = parseMediaEmbedMeta(parsed.target, parsed.alias, parsed.heading);
    return renderMediaCardHtml(
      mediaKind,
      parsed.target,
      resolved,
      embedMeta,
      renderEnv
    );
  }

  if (parsed.isEmbed) {
    return renderNoteEmbedCardHtml(parsed, renderEnv);
  }

  // Non-embed binary media wikilinks (`[[clip.mp4]]`, `[[paper.pdf]]`, `[[pic.png]]`)
  // must never fire `.md` note navigation via `data-wikilink-target`.
  if (mediaKind !== null) {
    return `<span class="beread-media-link" data-media-kind="${mediaKind}" data-media-target="${escapeHtmlBasic(parsed.target)}">${escapeHtmlBasic(parsed.displayText)}</span>`;
  }

  const isUnresolved =
    Boolean(parsed.target) &&
    Boolean(renderEnv?.isNoteResolved) &&
    !renderEnv!.isNoteResolved!(parsed.target);
  const className = isUnresolved
    ? 'beread-wikilink is-unresolved'
    : 'beread-wikilink';
  return `<a href="#wikilink" class="${className}" data-wikilink-target="${escapeHtmlBasic(parsed.target)}" data-wikilink-heading="${escapeHtmlBasic(parsed.heading)}">${escapeHtmlBasic(parsed.displayText)}</a>`;
};

// Footnote definitions (`[^id]: ...`), registered BEFORE `reference` so they are
// never swallowed as link reference definitions.
markdownItInstance.block.ruler.before(
  'reference',
  'beread_footnote_def',
  (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) {
      return false;
    }

    const pos = state.bMarks[startLine] + state.tShift[startLine];
    const max = state.eMarks[startLine];
    if (
      pos + 4 > max ||
      state.src.charCodeAt(pos) !== 0x5b /* [ */ ||
      state.src.charCodeAt(pos + 1) !== 0x5e /* ^ */
    ) {
      return false;
    }

    const lineText = state.src.slice(pos, max);
    const match = lineText.match(/^\[\^([^\]\s]+)\]:(?:[ \t]+(.*))?$/);
    if (!match) {
      return false;
    }

    if (silent) {
      return true;
    }

    const label = match[1];
    const lines: string[] = [];
    if (match[2] !== undefined && match[2].length > 0) {
      lines.push(match[2]);
    }

    let nextLine = startLine + 1;
    while (nextLine < endLine) {
      if (state.isEmpty(nextLine)) {
        let lookAhead = nextLine + 1;
        while (lookAhead < endLine && state.isEmpty(lookAhead)) {
          lookAhead++;
        }
        if (
          lookAhead < endLine &&
          state.sCount[lookAhead] - state.blkIndent >= 2
        ) {
          lines.push('');
          nextLine = lookAhead;
          continue;
        }
        break;
      }

      const indent = state.sCount[nextLine] - state.blkIndent;
      if (indent < 2) {
        break;
      }

      const lineStart = state.bMarks[nextLine];
      const lineEnd = state.eMarks[nextLine];
      const rawLine = state.src.slice(lineStart, lineEnd);
      const dedented = rawLine.replace(/^(?:\t| {1,4})/, '');
      lines.push(dedented);
      nextLine++;
    }

    const env = state.env as MarkdownRenderEnv;
    if (!env.footnotes) {
      env.footnotes = { defs: {}, list: [], byLabel: {} };
    }
    if (!env.footnotes.defs[label]) {
      env.footnotes.defs[label] = {
        label,
        content: lines.join('\n').trim(),
      };
    }

    state.line = nextLine;
    return true;
  },
  { alt: ['paragraph', 'reference'] }
);

// Block math (`$$...$$`) rule.
markdownItInstance.block.ruler.after(
  'fence',
  'beread_math_block',
  (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) {
      return false;
    }

    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const startMax = state.eMarks[startLine];
    if (
      startPos + 2 > startMax ||
      state.src.charCodeAt(startPos) !== 0x24 /* $ */ ||
      state.src.charCodeAt(startPos + 1) !== 0x24 /* $ */
    ) {
      return false;
    }

    const firstLine = state.src.slice(startPos + 2, startMax);
    const trimmedFirst = firstLine.trim();

    // Single-line `$$ E = mc^2 $$`
    if (trimmedFirst.endsWith('$$') && trimmedFirst.length > 2) {
      if (silent) {
        return true;
      }
      const content = trimmedFirst.slice(0, -2).trim();
      const token = state.push('beread_math_block', 'div', 0);
      token.block = true;
      token.markup = '$$';
      token.content = content;
      token.map = [startLine, startLine + 1];
      state.line = startLine + 1;
      return true;
    }

    // Only treat as multi-line block math opening when nothing follows `$$`
    if (trimmedFirst.length > 0) {
      return false;
    }

    let nextLine = startLine + 1;
    let foundClose = false;
    let closingRemainder = '';

    while (nextLine < endLine) {
      const lineStart = state.bMarks[nextLine] + state.tShift[nextLine];
      const lineMax = state.eMarks[nextLine];
      const lineSlice = state.src.slice(lineStart, lineMax);
      const trimmed = lineSlice.trim();
      if (trimmed === '$$') {
        foundClose = true;
        break;
      }
      if (trimmed.endsWith('$$')) {
        closingRemainder = trimmed.slice(0, -2).trimEnd();
        foundClose = true;
        break;
      }
      nextLine++;
    }

    if (!foundClose) {
      return false;
    }

    if (silent) {
      return true;
    }

    const bodyLines: string[] = [];
    for (let ln = startLine + 1; ln < nextLine; ln++) {
      bodyLines.push(state.src.slice(state.bMarks[ln], state.eMarks[ln]));
    }
    if (closingRemainder) {
      bodyLines.push(closingRemainder);
    }

    const token = state.push('beread_math_block', 'div', 0);
    token.block = true;
    token.markup = '$$';
    token.content = bodyLines.join('\n').trim();
    token.map = [startLine, nextLine + 1];
    state.line = nextLine + 1;
    return true;
  },
  { alt: ['paragraph', 'reference', 'blockquote', 'list'] }
);

// E6: Block-level Obsidian comments (`%%...%%` and multi-line `%%\n...\n%%`).
// Registered after `html_block` (and `fence`) so fenced code blocks and raw
// HTML blocks are untouched, while consuming comment lines cleanly without
// shifting `token.map` line numbers on subsequent blocks.
markdownItInstance.block.ruler.after(
  'html_block',
  'beread_obsidian_comment_block',
  (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) {
      return false;
    }

    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const startMax = state.eMarks[startLine];
    if (
      startPos + 2 > startMax ||
      state.src.charCodeAt(startPos) !== 0x25 /* % */ ||
      state.src.charCodeAt(startPos + 1) !== 0x25 /* % */
    ) {
      return false;
    }

    const firstLineTrimmed = state.src.slice(startPos, startMax).trim();
    const sameLineClose = firstLineTrimmed.indexOf('%%', 2);
    if (sameLineClose !== -1) {
      // Only handle as a block comment if nothing non-whitespace follows `%%`.
      if (firstLineTrimmed.slice(sameLineClose + 2).trim().length > 0) {
        return false;
      }
      if (silent) {
        return true;
      }
      state.line = startLine + 1;
      return true;
    }

    // Multi-line block comment: scan forward for a closing `%%` line.
    let nextLine = startLine + 1;
    let foundClose = false;
    while (nextLine < endLine) {
      const lineStart = state.bMarks[nextLine] + state.tShift[nextLine];
      const lineMax = state.eMarks[nextLine];
      const lineTrimmed = state.src.slice(lineStart, lineMax).trim();
      const closePos = lineTrimmed.indexOf('%%');
      if (closePos !== -1 && lineTrimmed.slice(closePos + 2).trim().length === 0) {
        foundClose = true;
        break;
      }
      nextLine++;
    }

    if (!foundClose) {
      return false;
    }

    if (silent) {
      return true;
    }

    state.line = nextLine + 1;
    return true;
  },
  { alt: ['paragraph', 'reference', 'blockquote', 'list'] }
);

const DEFLIST_BLOCK_OPENER_RE =
  /^(?:#{1,6}[ \t]|>|```|~~~|\$\$|%%|\||(?:[-*_][ \t]*){3,}$|[-*+][ \t]|\d+[.)][ \t])/;

// E4: Markdown definition lists (`Term` followed by one or more `: Definition` lines).
// Registered immediately before `paragraph` so fences, HTML blocks, headings,
// blockquotes, lists, tables, and comment blocks take precedence.
markdownItInstance.block.ruler.before(
  'paragraph',
  'beread_deflist',
  (state, startLine, endLine, silent) => {
    const isDefLine = (line: number): boolean => {
      if (line >= endLine || state.isEmpty(line)) return false;
      if (state.sCount[line] - state.blkIndent >= 4) return false;
      const pos = state.bMarks[line] + state.tShift[line];
      const max = state.eMarks[line];
      if (pos + 2 > max) return false;
      const c0 = state.src.charCodeAt(pos);
      const c1 = state.src.charCodeAt(pos + 1);
      return c0 === 0x3a /* : */ && (c1 === 0x20 || c1 === 0x09);
    };

    const findDefLineAfterTerm = (termLine: number): number => {
      if (termLine + 1 >= endLine) return -1;
      if (isDefLine(termLine + 1)) return termLine + 1;
      if (
        state.isEmpty(termLine + 1) &&
        termLine + 2 < endLine &&
        isDefLine(termLine + 2)
      ) {
        return termLine + 2;
      }
      return -1;
    };

    if (
      state.isEmpty(startLine) ||
      state.sCount[startLine] - state.blkIndent >= 4
    ) {
      return false;
    }

    const firstDefLine = findDefLineAfterTerm(startLine);
    if (firstDefLine === -1) {
      return false;
    }

    if (silent) {
      return true;
    }

    const dlOpen = state.push('dl_open', 'dl', 1);
    dlOpen.block = true;
    dlOpen.map = [startLine, startLine + 1];

    let curTermLine = startLine;
    let curLine = startLine;

    while (curTermLine < endLine) {
      const defStart = findDefLineAfterTerm(curTermLine);
      if (defStart === -1) {
        break;
      }

      const termPos = state.bMarks[curTermLine] + state.tShift[curTermLine];
      const termMax = state.eMarks[curTermLine];
      const termText = state.src.slice(termPos, termMax).trim();

      const dtOpen = state.push('dt_open', 'dt', 1);
      dtOpen.map = [curTermLine, curTermLine + 1];
      const dtInline = state.push('inline', '', 0);
      dtInline.content = termText;
      dtInline.map = [curTermLine, curTermLine + 1];
      dtInline.children = [];
      state.push('dt_close', 'dt', -1);

      curLine = defStart;
      while (curLine < endLine && isDefLine(curLine)) {
        const ddStartLine = curLine;
        const pos = state.bMarks[curLine] + state.tShift[curLine];
        const max = state.eMarks[curLine];
        const ddLines: string[] = [state.src.slice(pos + 1, max).trim()];
        curLine++;

        // Collect indented continuation lines belonging to this definition.
        while (curLine < endLine && !state.isEmpty(curLine)) {
          if (isDefLine(curLine)) {
            break;
          }
          if (state.sCount[curLine] - state.blkIndent < 2) {
            break;
          }
          const contPos = state.bMarks[curLine] + state.tShift[curLine];
          const contMax = state.eMarks[curLine];
          ddLines.push(state.src.slice(contPos, contMax).trim());
          curLine++;
        }

        const ddOpen = state.push('dd_open', 'dd', 1);
        ddOpen.map = [ddStartLine, curLine];
        const ddInline = state.push('inline', '', 0);
        ddInline.content = ddLines.join('\n');
        ddInline.map = [ddStartLine, curLine];
        ddInline.children = [];
        state.push('dd_close', 'dd', -1);

        // Allow a single blank line between multiple `: ` definitions for the same term.
        if (
          curLine < endLine &&
          state.isEmpty(curLine) &&
          curLine + 1 < endLine &&
          isDefLine(curLine + 1)
        ) {
          curLine++;
        }
      }

      // Check whether another term + `: ` group continues this `<dl>`.
      let nextCandidate = curLine;
      if (nextCandidate < endLine && state.isEmpty(nextCandidate)) {
        nextCandidate++;
      }
      if (
        nextCandidate < endLine &&
        !state.isEmpty(nextCandidate) &&
        state.sCount[nextCandidate] - state.blkIndent < 4
      ) {
        const candPos =
          state.bMarks[nextCandidate] + state.tShift[nextCandidate];
        const candMax = state.eMarks[nextCandidate];
        const candText = state.src.slice(candPos, candMax).trim();
        if (
          !DEFLIST_BLOCK_OPENER_RE.test(candText) &&
          findDefLineAfterTerm(nextCandidate) !== -1
        ) {
          curTermLine = nextCandidate;
          continue;
        }
      }
      break;
    }

    dlOpen.map = [startLine, curLine];
    state.push('dl_close', 'dl', -1);
    state.line = curLine;
    return true;
  },
  { alt: ['paragraph', 'reference'] }
);

function hasOddLeadingBackslashes(src: string, idx: number): boolean {
  let count = 0;
  let p = idx - 1;
  while (p >= 0 && src.charCodeAt(p) === 0x5c /* \ */) {
    count++;
    p--;
  }
  return (count & 1) === 1;
}

// E6: Inline Obsidian comments (`%%...%%`, including multi-line spans inside a
// paragraph). Runs after `backticks` so inline code spans remain literal.
markdownItInstance.inline.ruler.after(
  'backticks',
  'beread_obsidian_comment_inline',
  (state, silent) => {
    const start = state.pos;
    const max = state.posMax;
    const src = state.src;
    if (
      start + 3 >= max ||
      src.charCodeAt(start) !== 0x25 /* % */ ||
      src.charCodeAt(start + 1) !== 0x25 /* % */
    ) {
      return false;
    }
    if (hasOddLeadingBackslashes(src, start)) {
      return false;
    }

    let closeIdx = -1;
    for (let i = start + 2; i < max - 1; i++) {
      if (
        src.charCodeAt(i) === 0x25 &&
        src.charCodeAt(i + 1) === 0x25 &&
        !hasOddLeadingBackslashes(src, i)
      ) {
        closeIdx = i;
        break;
      }
    }

    if (closeIdx === -1) {
      return false;
    }

    if (!silent) {
      const token = state.push('beread_obsidian_comment', '', 0);
      token.markup = '%%';
      token.content = '';
    }

    state.pos = closeIdx + 2;
    return true;
  }
);

// Obsidian-style wikilinks (`[[...]]`) and embeds (`![[...]]`).
markdownItInstance.inline.ruler.before(
  'link',
  'beread_wikilink',
  (state, silent) => {
    const start = state.pos;
    const max = state.posMax;
    const src = state.src;

    let isEmbed = false;
    let contentStart = -1;

    if (
      start + 4 < max &&
      src.charCodeAt(start) === 0x21 /* ! */ &&
      src.charCodeAt(start + 1) === 0x5b /* [ */ &&
      src.charCodeAt(start + 2) === 0x5b /* [ */
    ) {
      if (hasOddLeadingBackslashes(src, start)) {
        return false;
      }
      isEmbed = true;
      contentStart = start + 3;
    } else if (
      start + 3 < max &&
      src.charCodeAt(start) === 0x5b /* [ */ &&
      src.charCodeAt(start + 1) === 0x5b /* [ */
    ) {
      if (
        hasOddLeadingBackslashes(src, start) ||
        (start >= 2 &&
          src.charCodeAt(start - 1) === 0x21 /* ! */ &&
          hasOddLeadingBackslashes(src, start - 1))
      ) {
        return false;
      }
      contentStart = start + 2;
    } else {
      return false;
    }

    const closeIdx = src.indexOf(']]', contentStart);
    if (closeIdx === -1 || closeIdx + 2 > max) {
      return false;
    }

    const inner = src.slice(contentStart, closeIdx);
    const parsed = parseWikilinkInner(inner, isEmbed);
    if (!parsed) {
      return false;
    }

    if (!silent) {
      const token = state.push('beread_wikilink', isEmbed ? 'span' : 'a', 0);
      token.markup = isEmbed ? '![[' : '[[';
      token.content = parsed.displayText;
      token.meta = parsed;
    }

    state.pos = closeIdx + 2;
    return true;
  }
);

// Inline footnote references (`[^id]`).
markdownItInstance.inline.ruler.before(
  'link',
  'beread_footnote_ref',
  (state, silent) => {
    const start = state.pos;
    const max = state.posMax;
    if (
      start + 3 >= max ||
      state.src.charCodeAt(start) !== 0x5b /* [ */ ||
      state.src.charCodeAt(start + 1) !== 0x5e /* ^ */
    ) {
      return false;
    }

    let end = -1;
    for (let i = start + 2; i < max; i++) {
      const ch = state.src.charCodeAt(i);
      if (ch === 0x5d /* ] */) {
        end = i;
        break;
      }
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x5b) {
        return false;
      }
    }

    if (end === -1 || end === start + 2) {
      return false;
    }

    const label = state.src.slice(start + 2, end);
    const env = state.env as MarkdownRenderEnv;
    const def = env.footnotes?.defs?.[label];
    if (!def) {
      return false;
    }

    if (!silent) {
      const fnState = env.footnotes!;
      let entry = fnState.byLabel[label];
      if (!entry) {
        const slug = sanitizeFootnoteSlug(label);
        entry = {
          label,
          slug,
          num: fnState.list.length + 1,
          refIds: [],
        };
        fnState.byLabel[label] = entry;
        fnState.list.push(entry);
      }
      const refIdx = entry.refIds.length;
      const refId =
        refIdx === 0 ? `fnref-${entry.slug}` : `fnref-${entry.slug}-${refIdx + 1}`;
      entry.refIds.push(refId);

      const token = state.push('beread_footnote_ref', 'sup', 0);
      token.meta = {
        label,
        num: entry.num,
        refId,
        targetId: `fn-${entry.slug}`,
      };
    }

    state.pos = end + 1;
    return true;
  }
);

// Inline highlight (`==text==`) rendering `<mark class="beread-mark">`.
markdownItInstance.inline.ruler.before(
  'emphasis',
  'beread_mark',
  (state, silent) => {
    const start = state.pos;
    const max = state.posMax;
    if (
      start + 4 > max ||
      state.src.charCodeAt(start) !== 0x3d /* = */ ||
      state.src.charCodeAt(start + 1) !== 0x3d /* = */
    ) {
      return false;
    }

    const afterOpen = state.src.charCodeAt(start + 2);
    if (
      afterOpen === 0x3d ||
      afterOpen === 0x20 ||
      afterOpen === 0x09 ||
      afterOpen === 0x0a
    ) {
      return false;
    }

    let end = -1;
    for (let i = start + 2; i < max - 1; i++) {
      if (state.src.charCodeAt(i) === 0x5c /* \ */) {
        i++;
        continue;
      }
      if (
        state.src.charCodeAt(i) === 0x3d &&
        state.src.charCodeAt(i + 1) === 0x3d
      ) {
        const beforeClose = state.src.charCodeAt(i - 1);
        const afterClose = i + 2 < max ? state.src.charCodeAt(i + 2) : 0;
        if (
          beforeClose !== 0x20 &&
          beforeClose !== 0x09 &&
          beforeClose !== 0x0a &&
          afterClose !== 0x3d
        ) {
          end = i;
          break;
        }
      }
    }

    if (end === -1 || end === start + 2) {
      return false;
    }

    if (!silent) {
      const openToken = state.push('beread_mark_open', 'mark', 1);
      openToken.markup = '==';
      openToken.attrSet('class', 'beread-mark');

      const oldPos = state.pos;
      const oldMax = state.posMax;
      state.pos = start + 2;
      state.posMax = end;
      state.md.inline.tokenize(state);
      state.pos = oldPos;
      state.posMax = oldMax;

      const closeToken = state.push('beread_mark_close', 'mark', -1);
      closeToken.markup = '==';
    }

    state.pos = end + 2;
    return true;
  }
);

// Inline math (`$...$`) and mid-line single-line `$$...$$` math with currency heuristics:
// single `$` requires non-space after opening `$`, non-space before closing `$`,
// and closing `$` not immediately followed by an ASCII digit.
markdownItInstance.inline.ruler.after(
  'escape',
  'beread_math_inline',
  (state, silent) => {
    const start = state.pos;
    const max = state.posMax;
    if (start + 2 >= max || state.src.charCodeAt(start) !== 0x24 /* $ */) {
      return false;
    }

    const afterOpen = state.src.charCodeAt(start + 1);

    // Mid-line single-line `$$a + b$$` math without stray `$` delimiters.
    if (afterOpen === 0x24 /* $ */) {
      let closeDouble = -1;
      for (let i = start + 2; i < max - 1; i++) {
        const ch = state.src.charCodeAt(i);
        if (ch === 0x5c /* \ */) {
          i++;
          continue;
        }
        if (ch === 0x0a || ch === 0x0d) {
          return false;
        }
        if (ch === 0x24 && state.src.charCodeAt(i + 1) === 0x24) {
          closeDouble = i;
          break;
        }
      }
      if (closeDouble === -1) {
        return false;
      }
      const inner = state.src.slice(start + 2, closeDouble).trim();
      if (!inner) {
        return false;
      }
      if (!silent) {
        const token = state.push('beread_math_inline', 'span', 0);
        token.markup = '$$';
        token.content = inner;
      }
      state.pos = closeDouble + 2;
      return true;
    }

    if (
      afterOpen === 0x20 ||
      afterOpen === 0x09 ||
      afterOpen === 0x0a ||
      afterOpen === 0x0d
    ) {
      return false;
    }

    let end = -1;
    for (let i = start + 1; i < max; i++) {
      const ch = state.src.charCodeAt(i);
      if (ch === 0x5c /* \ */) {
        i++;
        continue;
      }
      if (ch === 0x0a || ch === 0x0d) {
        return false;
      }
      if (ch === 0x24 /* $ */) {
        const beforeClose = state.src.charCodeAt(i - 1);
        if (
          beforeClose === 0x20 ||
          beforeClose === 0x09 ||
          beforeClose === 0x0a ||
          beforeClose === 0x0d
        ) {
          return false;
        }
        const afterClose = i + 1 < max ? state.src.charCodeAt(i + 1) : 0;
        // Reject when closing `$` is immediately followed by a digit (e.g. `$5+$10`)
        if (afterClose >= 0x30 && afterClose <= 0x39) {
          return false;
        }
        end = i;
        break;
      }
    }

    if (end === -1 || end === start + 1) {
      return false;
    }

    if (!silent) {
      const token = state.push('beread_math_inline', 'span', 0);
      token.markup = '$';
      token.content = state.src.slice(start + 1, end);
    }

    state.pos = end + 1;
    return true;
  }
);

// Strip comment-only HTML blocks and Obsidian `%%...%%` comment tokens/empty
// comment-only paragraphs so comments never show as literal text or empty `<p>`.
markdownItInstance.core.ruler.after(
  'inline',
  'beread_strip_html_comments',
  (state) => {
    const tokens = state.tokens;
    let outTokens: typeof tokens | null = null;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type === 'html_block') {
        const stripped = stripHtmlComments(token.content);
        if (stripped.trim().length === 0) {
          if (!outTokens) {
            outTokens = tokens.slice(0, i);
          }
          continue;
        }
        token.content = stripped;
      } else if (
        token.type === 'paragraph_open' &&
        i + 2 < tokens.length &&
        tokens[i + 1].type === 'inline' &&
        tokens[i + 2].type === 'paragraph_close' &&
        tokens[i + 1].children
      ) {
        const children = tokens[i + 1].children!;
        let hasObsComment = false;
        let hasVisibleContent = false;
        for (let j = 0; j < children.length; j++) {
          const child = children[j];
          if (child.type === 'beread_obsidian_comment') {
            hasObsComment = true;
          } else if (child.type === 'html_inline') {
            child.content = stripHtmlComments(child.content);
            if (child.content.trim().length > 0) {
              hasVisibleContent = true;
            }
          } else if (child.type === 'text') {
            if (child.content.trim().length > 0) {
              hasVisibleContent = true;
            }
          } else if (child.type !== 'softbreak') {
            hasVisibleContent = true;
          }
        }
        if (hasObsComment && !hasVisibleContent) {
          if (!outTokens) {
            outTokens = tokens.slice(0, i);
          }
          i += 2;
          continue;
        }
        if (hasObsComment) {
          tokens[i + 1].children = children.filter(
            (child) => child.type !== 'beread_obsidian_comment'
          );
        }
      } else if (token.type === 'inline' && token.children) {
        let hasObsComment = false;
        for (let j = 0; j < token.children.length; j++) {
          const child = token.children[j];
          if (child.type === 'html_inline') {
            child.content = stripHtmlComments(child.content);
          } else if (child.type === 'beread_obsidian_comment') {
            hasObsComment = true;
          }
        }
        if (hasObsComment) {
          token.children = token.children.filter(
            (child) => child.type !== 'beread_obsidian_comment'
          );
        }
      }
      if (outTokens) {
        outTokens.push(token);
      }
    }
    if (outTokens) {
      state.tokens = outTokens;
    }
  }
);

// E3: Promote standalone note-embed paragraphs (`![[Note]]` on its own line)
// to top-level `beread_embed_block` tokens so `.beread-embed-card` avoids
// invalid `<p><div>` nesting and preserves exact `data-bk-start`/`data-bk-end`.
markdownItInstance.core.ruler.after(
  'beread_strip_html_comments',
  'beread_note_embed_blocks',
  (state) => {
    const tokens = state.tokens;
    let outTokens: typeof tokens | null = null;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (
        token.type === 'paragraph_open' &&
        i + 2 < tokens.length &&
        tokens[i + 1].type === 'inline' &&
        tokens[i + 2].type === 'paragraph_close' &&
        tokens[i + 1].children
      ) {
        const children = tokens[i + 1].children!;
        let embedChild: MarkdownToken | null = null;
        let onlyEmbed = true;
        for (let j = 0; j < children.length; j++) {
          const child = children[j];
          if (child.type === 'text' && child.content.trim().length === 0) {
            continue;
          }
          if (child.type === 'beread_wikilink' && embedChild === null) {
            const parsed = child.meta as ParsedWikilink | undefined;
            if (parsed?.isEmbed && !isMediaEmbedTarget(parsed.target)) {
              embedChild = child;
              continue;
            }
          }
          onlyEmbed = false;
          break;
        }

        if (onlyEmbed && embedChild) {
          if (!outTokens) {
            outTokens = tokens.slice(0, i);
          }
          const blockToken = new state.Token('beread_embed_block', 'div', 0);
          blockToken.block = true;
          blockToken.level = token.level;
          blockToken.map = token.map;
          blockToken.meta = embedChild.meta;
          outTokens.push(blockToken);
          i += 2;
          continue;
        }
      }

      if (outTokens) {
        outTokens.push(token);
      }
    }

    if (outTokens) {
      state.tokens = outTokens;
    }
  }
);

// Promote standalone video/audio/pdf media embeds (`![alt](url)` or `![[target|...]]`)
// out of `<p>` into top-level `beread_media_block` tokens so `<figure>` avoids
// invalid `<p><figure>` nesting and preserves exact `data-bk-start`/`data-bk-end`.
markdownItInstance.core.ruler.after(
  'beread_note_embed_blocks',
  'beread_media_embed_blocks',
  (state) => {
    const tokens = state.tokens;
    let outTokens: typeof tokens | null = null;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (
        token.type === 'paragraph_open' &&
        i + 2 < tokens.length &&
        tokens[i + 1].type === 'inline' &&
        tokens[i + 2].type === 'paragraph_close' &&
        tokens[i + 1].children
      ) {
        const children = tokens[i + 1].children!;
        let mediaMeta: MediaBlockMeta | null = null;
        let onlyMedia = true;

        for (let j = 0; j < children.length; j++) {
          const child = children[j];
          if (child.type === 'text' && child.content.trim().length === 0) {
            continue;
          }
          if (mediaMeta === null && child.type === 'beread_wikilink') {
            const parsed = child.meta as ParsedWikilink | undefined;
            if (parsed?.isEmbed) {
              const kind = classifyMediaKind(parsed.target);
              if (kind === 'video' || kind === 'audio' || kind === 'pdf') {
                mediaMeta = {
                  mediaKind: kind,
                  rawTarget: parsed.target,
                  altOrAlias: parsed.alias,
                  heading: parsed.heading,
                  isWikilink: true,
                };
                continue;
              }
            }
          } else if (mediaMeta === null && child.type === 'image') {
            const src = child.attrGet('src') ?? '';
            const kind = classifyMediaKind(src);
            if (kind === 'video' || kind === 'audio' || kind === 'pdf') {
              mediaMeta = {
                mediaKind: kind,
                rawTarget: src,
                altOrAlias: extractInlinePlainText(child.children),
                heading: '',
                isWikilink: false,
              };
              continue;
            }
          }
          onlyMedia = false;
          break;
        }

        if (onlyMedia && mediaMeta) {
          if (!outTokens) {
            outTokens = tokens.slice(0, i);
          }
          const blockToken = new state.Token('beread_media_block', 'figure', 0);
          blockToken.block = true;
          blockToken.level = token.level;
          blockToken.map = token.map;
          blockToken.meta = mediaMeta;
          outTokens.push(blockToken);
          i += 2;
          continue;
        }
      }

      if (outTokens) {
        outTokens.push(token);
      }
    }

    if (outTokens) {
      state.tokens = outTokens;
    }
  }
);

function extractInlinePlainText(
  children: MarkdownToken[] | null | undefined
): string {
  if (!children || children.length === 0) return '';
  let out = '';
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (
      child.type === 'text' ||
      child.type === 'code_inline' ||
      child.type === 'beread_math_inline' ||
      child.type === 'beread_wikilink'
    ) {
      out += child.content;
    } else if (child.type === 'softbreak' || child.type === 'hardbreak') {
      out += ' ';
    } else if (child.children && child.children.length > 0) {
      out += extractInlinePlainText(child.children);
    }
  }
  return out;
}

// Stamp unique CJK-safe `id` anchors on h1-h6 for `#heading` navigation.
markdownItInstance.core.ruler.after('inline', 'beread_heading_ids', (state) => {
  const env = state.env as MarkdownRenderEnv | undefined;
  const nextSlug = env?.headingSlugger ?? createHeadingSlugger();
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length - 1; i++) {
    const open = tokens[i];
    if (open.type !== 'heading_open') {
      continue;
    }
    if (open.attrGet('id')) {
      continue;
    }
    const inlineToken = tokens[i + 1];
    const headingText =
      inlineToken?.type === 'inline'
        ? extractInlinePlainText(inlineToken.children)
        : '';
    open.attrSet('id', nextSlug(headingText));
  }
});

// Lightweight GFM task-list rendering without mutating raw `.md` source.
// Task checkboxes remain strictly read-only (`disabled`) in reading mode.
markdownItInstance.core.ruler.after('inline', 'beread_task_lists', (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length - 2; i++) {
    const listItemOpen = tokens[i];
    const paragraphOpen = tokens[i + 1];
    const inlineToken = tokens[i + 2];

    if (
      listItemOpen.type !== 'list_item_open' ||
      paragraphOpen.type !== 'paragraph_open' ||
      inlineToken.type !== 'inline' ||
      !inlineToken.children ||
      inlineToken.children.length === 0
    ) {
      continue;
    }

    const firstChild = inlineToken.children[0];
    if (firstChild.type !== 'text') {
      continue;
    }

    const match = firstChild.content.match(/^\[([ xX])\](?:[ \t]+|$)/);
    if (!match) {
      continue;
    }

    const checked = match[1].toLowerCase() === 'x';
    firstChild.content = firstChild.content.slice(match[0].length);
    if (firstChild.content.length === 0 && inlineToken.children.length > 1) {
      inlineToken.children.shift();
    }

    const checkboxToken = new state.Token('beread_task_checkbox', 'input', 0);
    checkboxToken.meta = { checked };
    const labelOpen = new state.Token('beread_task_label_open', 'span', 1);
    labelOpen.attrSet(
      'class',
      checked ? 'beread-task-label is-checked' : 'beread-task-label'
    );
    const labelClose = new state.Token('beread_task_label_close', 'span', -1);
    inlineToken.children = [
      checkboxToken,
      labelOpen,
      ...inlineToken.children,
      labelClose,
    ];

    listItemOpen.attrJoin('class', 'task-list-item');
    if (checked) {
      listItemOpen.attrJoin('class', 'is-checked');
    }
  }
});

// Single-pass O(N) annotation for foldable nested list items without extra wrapper DOM.
markdownItInstance.core.ruler.after(
  'beread_task_lists',
  'beread_foldable_lists',
  (state) => {
    const tokens = state.tokens;
    const openItems: Array<{
      token: (typeof tokens)[number];
      level: number;
      inDirectList: boolean;
      childCount: number;
    }> = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const type = token.type;

      if (type === 'bullet_list_open' || type === 'ordered_list_open') {
        const parent = openItems[openItems.length - 1];
        if (parent && token.level === parent.level + 1) {
          parent.inDirectList = true;
        }
        continue;
      }

      if (type === 'bullet_list_close' || type === 'ordered_list_close') {
        const parent = openItems[openItems.length - 1];
        if (parent && token.level === parent.level + 1) {
          parent.inDirectList = false;
        }
        continue;
      }

      if (type === 'list_item_open') {
        const parent = openItems[openItems.length - 1];
        if (parent && parent.inDirectList && token.level === parent.level + 2) {
          parent.childCount++;
        }
        openItems.push({
          token,
          level: token.level,
          inDirectList: false,
          childCount: 0,
        });
        continue;
      }

      if (type === 'list_item_close') {
        const current = openItems[openItems.length - 1];
        if (current && current.level === token.level) {
          openItems.pop();
          if (current.childCount > 0) {
            current.token.attrJoin('class', 'beread-li-foldable');
            current.token.attrSet('data-child-count', String(current.childCount));
          }
        }
      }
    }
  }
);

// Non-selectable custom bullet span for unordered list items (excluding task lists)
// to avoid WKWebView RenderListMarker selection double-compositing.
markdownItInstance.core.ruler.after(
  'beread_foldable_lists',
  'beread_ul_bullets',
  (state) => {
    const tokens = state.tokens;
    const listStack: Array<'ul' | 'ol'> = [];
    let outTokens: typeof tokens | null = null;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const type = token.type;

      if (outTokens) {
        outTokens.push(token);
      }

      if (type === 'bullet_list_open') {
        listStack.push('ul');
        continue;
      }
      if (type === 'ordered_list_open') {
        listStack.push('ol');
        continue;
      }
      if (type === 'bullet_list_close' || type === 'ordered_list_close') {
        listStack.pop();
        continue;
      }

      if (type === 'list_item_open') {
        if (listStack[listStack.length - 1] !== 'ul') {
          continue;
        }
        const classAttr = token.attrGet('class') ?? '';
        const classes = classAttr.split(/\s+/);
        if (
          classes.includes('task-list-item') ||
          classes.includes('beread-li-custom-bullet')
        ) {
          continue;
        }
        token.attrJoin('class', 'beread-li-custom-bullet');
        const bulletToken = new state.Token('beread_li_bullet', 'span', 0);
        bulletToken.level = token.level + 1;
        if (!outTokens) {
          outTokens = tokens.slice(0, i + 1);
        }
        outTokens.push(bulletToken);
      }
    }

    if (outTokens) {
      state.tokens = outTokens;
    }
  }
);

function splitAdjacentCalloutsInTokens(
  state: {
    tokens: MarkdownToken[];
    Token: new (type: string, tag: string, nesting: -1 | 0 | 1) => MarkdownToken;
  }
): void {
  const initialTokens = state.tokens;
  let hasBlockquote = false;
  for (let i = 0; i < initialTokens.length; i++) {
    if (initialTokens[i].type === 'blockquote_open') {
      hasBlockquote = true;
      break;
    }
  }
  if (!hasBlockquote) return;

  // Phase 1: Split paragraphs inside blockquotes whenever a line after
  // softbreak/hardbreak begins with a callout header (`[!TYPE]`).
  const quoteLevels: number[] = [];
  let splitParaTokens: MarkdownToken[] | null = null;

  for (let i = 0; i < initialTokens.length; i++) {
    const token = initialTokens[i];

    if (token.type === 'blockquote_open') {
      quoteLevels.push(token.level);
      if (splitParaTokens) splitParaTokens.push(token);
      continue;
    }
    if (token.type === 'blockquote_close') {
      quoteLevels.pop();
      if (splitParaTokens) splitParaTokens.push(token);
      continue;
    }

    const topQuoteLevel =
      quoteLevels.length > 0 ? quoteLevels[quoteLevels.length - 1] : -1;

    if (
      topQuoteLevel !== -1 &&
      token.type === 'paragraph_open' &&
      token.level === topQuoteLevel + 1 &&
      i + 2 < initialTokens.length &&
      initialTokens[i + 1].type === 'inline' &&
      initialTokens[i + 2].type === 'paragraph_close' &&
      initialTokens[i + 1].children &&
      initialTokens[i + 1].children!.length > 1
    ) {
      const inlineToken = initialTokens[i + 1];
      const children = inlineToken.children!;
      const splitIndices: number[] = [];

      for (let j = 0; j < children.length - 1; j++) {
        const ch = children[j];
        if (ch.type === 'softbreak' || ch.type === 'hardbreak') {
          const next = children[j + 1];
          if (next.type === 'text' && CALLOUT_HEADER_RE.test(next.content)) {
            splitIndices.push(j);
          }
        }
      }

      if (splitIndices.length > 0) {
        if (!splitParaTokens) {
          splitParaTokens = initialTokens.slice(0, i);
        }
        const origMap = token.map;
        let segStartChild = 0;
        let curStartLine = origMap ? origMap[0] : -1;

        for (let s = 0; s <= splitIndices.length; s++) {
          const cutIdx = s < splitIndices.length ? splitIndices[s] : children.length;
          const segChildren = children.slice(segStartChild, cutIdx);
          let lineCount = 1;
          for (let k = 0; k < segChildren.length; k++) {
            if (
              segChildren[k].type === 'softbreak' ||
              segChildren[k].type === 'hardbreak'
            ) {
              lineCount++;
            }
          }
          const segEndLine =
            s === splitIndices.length
              ? origMap
                ? origMap[1]
                : -1
              : curStartLine !== -1
                ? curStartLine + lineCount
                : -1;

          const pOpen = new state.Token('paragraph_open', 'p', 1);
          pOpen.block = true;
          pOpen.level = token.level;
          if (curStartLine !== -1 && segEndLine !== -1) {
            pOpen.map = [curStartLine, segEndLine];
          }

          const inl = new state.Token('inline', '', 0);
          inl.level = inlineToken.level;
          inl.children = segChildren;
          inl.content = extractInlinePlainText(segChildren);
          if (curStartLine !== -1 && segEndLine !== -1) {
            inl.map = [curStartLine, segEndLine];
          }

          const pClose = new state.Token('paragraph_close', 'p', -1);
          pClose.block = true;
          pClose.level = token.level;

          splitParaTokens.push(pOpen, inl, pClose);

          segStartChild = cutIdx + 1;
          if (curStartLine !== -1) {
            curStartLine = segEndLine;
          }
        }

        i += 2;
        continue;
      }
    }

    if (splitParaTokens) {
      splitParaTokens.push(token);
    }
  }

  const phase1Tokens = splitParaTokens ?? initialTokens;

  // Phase 2: Split a blockquote whenever a subsequent direct-child paragraph
  // starts with a callout header (`[!TYPE]`), so adjacent callouts render as
  // distinct `<blockquote class="beread-callout">` cards.
  const quoteStack: Array<{
    openToken: MarkdownToken;
    origEndLine: number;
    hasDirectChild: boolean;
  }> = [];
  let splitQuoteTokens: MarkdownToken[] | null = null;

  for (let i = 0; i < phase1Tokens.length; i++) {
    const token = phase1Tokens[i];

    if (token.type === 'blockquote_open') {
      quoteStack.push({
        openToken: token,
        origEndLine: token.map ? token.map[1] : -1,
        hasDirectChild: false,
      });
      if (splitQuoteTokens) splitQuoteTokens.push(token);
      continue;
    }

    if (token.type === 'blockquote_close') {
      quoteStack.pop();
      if (splitQuoteTokens) splitQuoteTokens.push(token);
      continue;
    }

    if (quoteStack.length > 0) {
      const top = quoteStack[quoteStack.length - 1];
      if (token.level === top.openToken.level + 1) {
        if (
          top.hasDirectChild &&
          token.type === 'paragraph_open' &&
          i + 2 < phase1Tokens.length &&
          phase1Tokens[i + 1].type === 'inline' &&
          phase1Tokens[i + 1].children &&
          phase1Tokens[i + 1].children!.length > 0 &&
          phase1Tokens[i + 1].children![0].type === 'text' &&
          CALLOUT_HEADER_RE.test(phase1Tokens[i + 1].children![0].content)
        ) {
          if (!splitQuoteTokens) {
            splitQuoteTokens = phase1Tokens.slice(0, i);
          }
          const splitLine = token.map ? token.map[0] : -1;
          if (top.openToken.map && splitLine !== -1) {
            top.openToken.map = [top.openToken.map[0], splitLine];
          }

          const closeTok = new state.Token('blockquote_close', 'blockquote', -1);
          closeTok.block = true;
          closeTok.level = top.openToken.level;
          closeTok.markup = '>';

          const newOpen = new state.Token('blockquote_open', 'blockquote', 1);
          newOpen.block = true;
          newOpen.level = top.openToken.level;
          newOpen.markup = '>';
          if (splitLine !== -1 && top.origEndLine !== -1) {
            newOpen.map = [splitLine, top.origEndLine];
          }

          splitQuoteTokens.push(closeTok, newOpen);
          top.openToken = newOpen;
          top.hasDirectChild = true;
          splitQuoteTokens.push(token);
          continue;
        }

        if (token.nesting >= 0) {
          top.hasDirectChild = true;
        }
      }
    }

    if (splitQuoteTokens) {
      splitQuoteTokens.push(token);
    }
  }

  if (splitQuoteTokens) {
    state.tokens = splitQuoteTokens;
  } else if (splitParaTokens) {
    state.tokens = splitParaTokens;
  }
}

// Full GFM/Obsidian callouts with custom titles and foldable (`+` / `-`) headers.
markdownItInstance.core.ruler.after('inline', 'beread_callouts', (state) => {
  splitAdjacentCalloutsInTokens(state);
  const tokens = state.tokens;
  let outTokens: typeof tokens | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const quoteOpen = tokens[i];
    if (outTokens) {
      outTokens.push(quoteOpen);
    }

    if (i >= tokens.length - 2 || quoteOpen.type !== 'blockquote_open') {
      continue;
    }

    const paragraphOpen = tokens[i + 1];
    const inlineToken = tokens[i + 2];

    if (
      paragraphOpen.type !== 'paragraph_open' ||
      inlineToken.type !== 'inline' ||
      !inlineToken.children ||
      inlineToken.children.length === 0
    ) {
      continue;
    }

    const firstChild = inlineToken.children[0];
    if (firstChild.type !== 'text') {
      continue;
    }

    const match = firstChild.content.match(CALLOUT_HEADER_RE);
    if (!match) {
      continue;
    }

    const kind = match[1].toLowerCase();
    const foldMarker = match[2]; // '+' | '-' | undefined
    const meta = CALLOUT_TYPES[kind];
    if (!meta) {
      continue;
    }

    // Consume `[!TYPE][+-]?` prefix from first text node
    firstChild.content = firstChild.content.slice(match[0].length);

    // Collect any custom title tokens on the first line up to the first softbreak/hardbreak
    const children = inlineToken.children;
    let breakIdx = -1;
    for (let j = 0; j < children.length; j++) {
      if (children[j].type === 'softbreak' || children[j].type === 'hardbreak') {
        breakIdx = j;
        break;
      }
    }

    const headerChildren =
      breakIdx === -1 ? children.slice() : children.slice(0, breakIdx);
    const customTitle = extractInlinePlainText(headerChildren).trim();
    const isDefaultTitle = customTitle.length === 0;
    const label = isDefaultTitle ? meta.label : customTitle;

    if (breakIdx === -1) {
      // Entire first paragraph was the header line — remove the now-empty paragraph
      inlineToken.children = [];
    } else {
      inlineToken.children = children.slice(breakIdx + 1);
      inlineToken.content = extractInlinePlainText(inlineToken.children);
      if (paragraphOpen.map && paragraphOpen.map[0] + 1 < paragraphOpen.map[1]) {
        paragraphOpen.map = [paragraphOpen.map[0] + 1, paragraphOpen.map[1]];
      }
      if (inlineToken.map && inlineToken.map[0] + 1 < inlineToken.map[1]) {
        inlineToken.map = [inlineToken.map[0] + 1, inlineToken.map[1]];
      }
    }

    quoteOpen.attrJoin('class', 'beread-callout');
    quoteOpen.attrJoin('class', `beread-callout-${kind}`);
    quoteOpen.attrJoin('class', `beread-callout-tone-${meta.tone}`);
    quoteOpen.attrSet('data-callout', kind);

    const foldable = foldMarker === '-' || foldMarker === '+';
    if (foldable) {
      quoteOpen.attrSet('data-callout-foldable', 'true');
      quoteOpen.attrSet(
        'data-callout-collapsed',
        foldMarker === '-' ? 'true' : 'false'
      );
    }

    const titleToken = new state.Token('beread_callout_title', 'div', 0);
    titleToken.level = quoteOpen.level + 1;
    titleToken.meta = {
      kind,
      calloutType: kind,
      tone: meta.tone,
      label,
      isDefaultTitle,
      foldable,
    };

    if (!outTokens) {
      outTokens = tokens.slice(0, i + 1);
    }
    outTokens.push(titleToken);

    if (
      inlineToken.children.length === 0 &&
      tokens[i + 3]?.type === 'paragraph_close'
    ) {
      i += 3;
    }
  }

  if (outTokens) {
    state.tokens = outTokens;
  }
});

function hasVisibleInlineContent(children: MarkdownToken[]): boolean {
  for (let i = 0; i < children.length; i++) {
    const ch = children[i];
    if (ch.type === 'text') {
      if (ch.content.trim().length > 0) return true;
    } else if (ch.type !== 'softbreak' && ch.type !== 'hardbreak') {
      return true;
    }
  }
  return false;
}

// Split consecutive `>` lines inside plain blockquotes and callout bodies
// (parsed by markdown-it as a single paragraph separated by softbreak/hardbreak)
// into distinct `<p>` tokens so paragraph spacing matches explicit blank `>` lines.
markdownItInstance.core.ruler.after(
  'beread_callouts',
  'beread_blockquote_paragraphs',
  (state) => {
    const tokens = state.tokens;
    let hasBlockquote = false;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type === 'blockquote_open') {
        hasBlockquote = true;
        break;
      }
    }
    if (!hasBlockquote) return;

    const quoteLevels: number[] = [];
    let outTokens: MarkdownToken[] | null = null;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];

      if (token.type === 'blockquote_open') {
        quoteLevels.push(token.level);
        if (outTokens) outTokens.push(token);
        continue;
      }
      if (token.type === 'blockquote_close') {
        quoteLevels.pop();
        if (outTokens) outTokens.push(token);
        continue;
      }

      const topQuoteLevel =
        quoteLevels.length > 0 ? quoteLevels[quoteLevels.length - 1] : -1;

      if (
        topQuoteLevel !== -1 &&
        token.type === 'paragraph_open' &&
        token.level === topQuoteLevel + 1 &&
        i + 2 < tokens.length &&
        tokens[i + 1].type === 'inline' &&
        tokens[i + 2].type === 'paragraph_close' &&
        tokens[i + 1].children &&
        tokens[i + 1].children!.length > 1
      ) {
        const inlineToken = tokens[i + 1];
        const children = inlineToken.children!;
        const splitIndices: number[] = [];
        let inlineDepth = 0;

        for (let j = 0; j < children.length; j++) {
          const ch = children[j];
          if (inlineDepth === 0 && ch.type === 'softbreak') {
            splitIndices.push(j);
          } else if (ch.nesting !== 0) {
            inlineDepth = Math.max(0, inlineDepth + ch.nesting);
          }
        }

        if (splitIndices.length > 0) {
          if (!outTokens) {
            outTokens = tokens.slice(0, i);
          }

          const origMap = token.map;
          let segStartChild = 0;
          let curStartLine = origMap ? origMap[0] : -1;

          for (let s = 0; s <= splitIndices.length; s++) {
            const cutIdx =
              s < splitIndices.length ? splitIndices[s] : children.length;
            const segChildren = children.slice(segStartChild, cutIdx);
            let lineCount = 1;
            for (let k = 0; k < segChildren.length; k++) {
              if (
                segChildren[k].type === 'softbreak' ||
                segChildren[k].type === 'hardbreak'
              ) {
                lineCount++;
              }
            }
            const segEndLine =
              s === splitIndices.length
                ? origMap
                  ? origMap[1]
                  : -1
                : curStartLine !== -1
                  ? curStartLine + lineCount
                  : -1;

            if (hasVisibleInlineContent(segChildren)) {
              const pOpen = new state.Token('paragraph_open', 'p', 1);
              pOpen.block = true;
              pOpen.level = token.level;
              if (curStartLine !== -1 && segEndLine !== -1) {
                pOpen.map = [curStartLine, segEndLine];
              }

              const inl = new state.Token('inline', '', 0);
              inl.level = inlineToken.level;
              inl.children = segChildren;
              inl.content = extractInlinePlainText(segChildren);
              if (curStartLine !== -1 && segEndLine !== -1) {
                inl.map = [curStartLine, segEndLine];
              }

              const pClose = new state.Token('paragraph_close', 'p', -1);
              pClose.block = true;
              pClose.level = token.level;

              outTokens.push(pOpen, inl, pClose);
            }

            segStartChild = cutIdx + 1;
            if (curStartLine !== -1) {
              curStartLine = segEndLine;
            }
          }

          i += 2;
          continue;
        }
      }

      if (outTokens) {
        outTokens.push(token);
      }
    }

    if (outTokens) {
      state.tokens = outTokens;
    }
  }
);

const TAG_PRECEDING_RE = /^[\s([{（【「『《〈，。；：！？、“‘]$/;
const TAG_BODY_RE = /^([\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*)/u;
const TAG_HAS_NON_DIGIT_RE = /[\p{L}_]/u;
const TAG_PRIORITY_RE = /^p[0-3]$/i;

const LINE_INLINE_FIELD_RE =
  /^([ \t]*)([^:\s[\]()<>`,.;!?，。；！？、"'=/\\][^:\n[\]()<>`,.;!?，。；！？、"'=/\\]{0,63}?)::[ \t]+(.*)$/;
const BRACKET_INLINE_FIELD_RE =
  /^\[([^[\]\n:][^[\]\n]{0,63}?)::[ \t]*([^[\]\n]+?)\]/;
const PAREN_INLINE_FIELD_RE =
  /^\(([^()\n:][^()\n]{0,63}?)::[ \t]*([^()\n]+?)\)/;

function isValidInlineFieldKey(rawKey: string): boolean {
  const key = rawKey.trim();
  if (!key || key.length > 64) return false;
  if (key.includes('://') || key.includes('::')) return false;
  return true;
}

// E2 & E7: Parse hierarchical/priority Obsidian `#tags` and inline Dataview
// fields (`[key:: value]`, `(key:: value)`, and line-leading `key:: value`)
// strictly outside headings, links/URLs, code spans, math, wikilinks, and HTML.
markdownItInstance.core.ruler.after(
  'linkify',
  'beread_tags_and_inline_fields',
  (state) => {
    const transformLineLeadingFields = (
      children: MarkdownToken[]
    ): MarkdownToken[] => {
      // Preserve task-list wrapper (`[checkbox, labelOpen, ...inner, labelClose]`)
      if (
        children.length >= 3 &&
        children[0].type === 'beread_task_checkbox' &&
        children[1].type === 'beread_task_label_open' &&
        children[children.length - 1].type === 'beread_task_label_close'
      ) {
        const inner = transformLineLeadingFields(children.slice(2, -1));
        return [children[0], children[1], ...inner, children[children.length - 1]];
      }

      const out: MarkdownToken[] = [];
      let lineStart = 0;

      const processLineSegment = (seg: MarkdownToken[]): void => {
        if (seg.length === 0) return;
        const first = seg[0];
        if (first.type === 'text') {
          const match = first.content.match(LINE_INLINE_FIELD_RE);
          if (match && isValidInlineFieldKey(match[2])) {
            const lead = match[1];
            const key = match[2].trim();
            const rest = match[3];
            const hasRemainingTokens = seg.length > 1;
            if (rest.trim().length > 0 || hasRemainingTokens) {
              if (lead) {
                const leadToken = new state.Token('text', '', 0);
                leadToken.content = lead;
                out.push(leadToken);
              }
              const openToken = new state.Token(
                'beread_inline_field_open',
                'span',
                1
              );
              openToken.meta = { key };
              out.push(openToken);

              if (rest.length > 0) {
                const valToken = new state.Token('text', '', 0);
                valToken.content = rest;
                out.push(valToken);
              }
              for (let k = 1; k < seg.length; k++) {
                out.push(seg[k]);
              }

              const closeToken = new state.Token(
                'beread_inline_field_close',
                'span',
                -1
              );
              out.push(closeToken);
              return;
            }
          }
        }
        for (let k = 0; k < seg.length; k++) {
          out.push(seg[k]);
        }
      };

      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.type === 'softbreak' || child.type === 'hardbreak') {
          processLineSegment(children.slice(lineStart, i));
          out.push(child);
          lineStart = i + 1;
        }
      }
      processLineSegment(children.slice(lineStart));
      return out;
    };

    const transformInlineTextTokens = (
      children: MarkdownToken[]
    ): MarkdownToken[] => {
      const out: MarkdownToken[] = [];
      let linkDepth = 0;
      let prevChar = '';
      let changed = false;

      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const type = child.type;

        if (type === 'link_open') {
          linkDepth++;
          prevChar = 'a';
          out.push(child);
          continue;
        }
        if (type === 'link_close') {
          linkDepth = Math.max(0, linkDepth - 1);
          prevChar = 'a';
          out.push(child);
          continue;
        }

        if (
          type === 'softbreak' ||
          type === 'hardbreak' ||
          type === 'beread_task_label_open' ||
          type === 'beread_inline_field_open'
        ) {
          prevChar = '';
          out.push(child);
          continue;
        }

        if (
          type === 'strong_open' ||
          type === 'em_open' ||
          type === 's_open' ||
          type === 'beread_mark_open'
        ) {
          out.push(child);
          continue;
        }

        if (type !== 'text' || linkDepth > 0) {
          if (type === 'text_special') {
            prevChar = child.content
              ? child.content[child.content.length - 1]
              : 'a';
          } else if (
            type !== 'strong_close' &&
            type !== 'em_close' &&
            type !== 's_close' &&
            type !== 'beread_mark_close' &&
            type !== 'beread_task_label_close' &&
            type !== 'beread_inline_field_close'
          ) {
            prevChar = 'a';
          }
          out.push(child);
          continue;
        }

        const text = child.content;
        if (
          !text.includes('#') &&
          !text.includes('::')
        ) {
          if (text.length > 0) {
            prevChar = text[text.length - 1];
          }
          out.push(child);
          continue;
        }

        let pos = 0;
        let flushStart = 0;
        let localChanged = false;
        let curPrev = prevChar;

        const flushText = (endIdx: number): void => {
          if (endIdx <= flushStart) return;
          const slice = text.slice(flushStart, endIdx);
          const t = new state.Token('text', '', 0);
          t.content = slice;
          out.push(t);
          curPrev = slice[slice.length - 1];
        };

        while (pos < text.length) {
          const ch = text[pos];

          // 1. Bracketed `[key:: value]` or parenthesized `(key:: value)` inline field
          if (ch === '[' || ch === '(') {
            const sub = text.slice(pos);
            const fieldMatch =
              ch === '['
                ? sub.match(BRACKET_INLINE_FIELD_RE)
                : sub.match(PAREN_INLINE_FIELD_RE);
            if (fieldMatch && isValidInlineFieldKey(fieldMatch[1])) {
              const key = fieldMatch[1].trim();
              const value = fieldMatch[2].trim();
              if (value.length > 0) {
                flushText(pos);
                const fieldToken = new state.Token(
                  'beread_inline_field',
                  'span',
                  0
                );
                fieldToken.content = fieldMatch[0];
                fieldToken.meta = { key, value };
                out.push(fieldToken);
                pos += fieldMatch[0].length;
                flushStart = pos;
                curPrev = ch === '[' ? ']' : ')';
                localChanged = true;
                continue;
              }
            }
          }

          // 2. Hierarchical & priority Obsidian `#tag`
          if (
            ch === '#' &&
            (curPrev === '' || TAG_PRECEDING_RE.test(curPrev))
          ) {
            const tagMatch = text.slice(pos + 1).match(TAG_BODY_RE);
            if (tagMatch) {
              const tagBody = tagMatch[1];
              const endPos = pos + 1 + tagBody.length;
              const afterChar = endPos < text.length ? text[endPos] : '';
              if (
                TAG_HAS_NON_DIGIT_RE.test(tagBody) &&
                afterChar !== '/' &&
                afterChar !== '#'
              ) {
                flushText(pos);
                const priority = TAG_PRIORITY_RE.test(tagBody)
                  ? tagBody.toLowerCase()
                  : '';
                const tagToken = new state.Token('beread_tag', 'span', 0);
                tagToken.content = `#${tagBody}`;
                tagToken.meta = { tag: tagBody, priority };
                out.push(tagToken);
                pos = endPos;
                flushStart = pos;
                curPrev = tagBody[tagBody.length - 1];
                localChanged = true;
                continue;
              }
            }
          }

          curPrev = ch;
          pos++;
        }

        if (localChanged) {
          flushText(text.length);
          changed = true;
        } else {
          out.push(child);
        }
        prevChar = curPrev;
      }

      return changed ? out : children;
    };

    const tokens = state.tokens;
    let headingDepth = 0;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type === 'heading_open') {
        headingDepth++;
        continue;
      }
      if (token.type === 'heading_close') {
        headingDepth = Math.max(0, headingDepth - 1);
        continue;
      }
      if (headingDepth > 0 || token.type !== 'inline' || !token.children) {
        continue;
      }

      const withLineFields = transformLineLeadingFields(token.children);
      token.children = transformInlineTextTokens(withLineFields);
    }
  }
);

// Convert local `file:///` and relative Markdown links in AI prose into safe
// interactive file chips without ever emitting raw `file:` URLs in `href`.
markdownItInstance.core.ruler.after(
  'beread_tags_and_inline_fields',
  'beread_ai_file_links',
  (state) => {
    const env = state.env as MarkdownRenderEnv | undefined;
    if (!env?.enableAiFileLinks) {
      return;
    }

    for (let i = 0; i < state.tokens.length; i++) {
      const token = state.tokens[i];
      if (token.type !== 'inline' || !token.children || token.children.length === 0) {
        continue;
      }

      const children = token.children;
      let changed = false;
      const out: MarkdownToken[] = [];

      for (let j = 0; j < children.length; j++) {
        const child = children[j];
        if (child.type !== 'link_open') {
          out.push(child);
          continue;
        }

        const href = child.attrGet('href') ?? '';
        const isCandidate = isSafeAiFileUrl(href) || isRelativeMarkdownLink(href);
        if (!isCandidate) {
          out.push(child);
          continue;
        }

        let depth = 1;
        let closeIdx = -1;
        let textParts = '';
        for (let k = j + 1; k < children.length; k++) {
          const inner = children[k];
          if (inner.type === 'link_open') {
            depth++;
          } else if (inner.type === 'link_close') {
            depth--;
            if (depth === 0) {
              closeIdx = k;
              break;
            }
          } else if (inner.type === 'text' || inner.type === 'code_inline') {
            textParts += inner.content;
          } else if (inner.type === 'softbreak' || inner.type === 'hardbreak') {
            textParts += ' ';
          }
        }

        if (closeIdx === -1) {
          out.push(child);
          continue;
        }

        const meta = buildAiFileChipMeta(href, textParts);
        if (!meta) {
          out.push(child);
          continue;
        }

        const chipToken = new state.Token('beread_ai_file_chip', 'a', 0);
        chipToken.meta = meta;
        out.push(chipToken);
        j = closeIdx;
        changed = true;
      }

      if (changed) {
        token.children = out;
      }
    }
  }
);

// Append `<section class="beread-footnotes">` at the bottom when footnotes were referenced.
markdownItInstance.core.ruler.after(
  'beread_ai_file_links',
  'beread_footnote_tail',
  (state) => {
    const env = state.env as MarkdownRenderEnv;
    if (
      env.isFootnoteContent ||
      env.omitFootnoteTail ||
      !env.footnotes ||
      env.footnotes.list.length === 0
    ) {
      return;
    }

    const { defs, list } = env.footnotes;
    const openSection = new state.Token('beread_footnotes_open', 'section', 1);
    openSection.level = 0;
    state.tokens.push(openSection);

    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const def = defs[entry.label];
      if (!def) continue;

      const itemOpen = new state.Token('beread_footnote_item_open', 'li', 1);
      itemOpen.level = 1;
      itemOpen.meta = { targetId: `fn-${entry.slug}` };
      state.tokens.push(itemOpen);

      const subEnv: MarkdownRenderEnv = {
        resolveAssetUrl: env.resolveAssetUrl,
        resolveWikilinkAsset: env.resolveWikilinkAsset,
        deferCodeHighlight: env.deferCodeHighlight,
        isNoteResolved: env.isNoteResolved,
        enableAiFileLinks: env.enableAiFileLinks,
        references: env.references,
        isFootnoteContent: true,
      };
      const innerTokens = def.content
        ? state.md.parse(def.content, subEnv)
        : [];

      for (let j = 0; j < innerTokens.length; j++) {
        innerTokens[j].level += 2;
      }

      // Attach back-link(s) into the last paragraph's inline token when available
      const backrefTokens = entry.refIds.map((refId) => {
        const t = new state.Token('beread_footnote_backref', 'a', 0);
        t.meta = { refId };
        return t;
      });

      let attached = false;
      for (let j = innerTokens.length - 1; j >= 0; j--) {
        if (innerTokens[j].type === 'inline' && innerTokens[j].children) {
          innerTokens[j].children!.push(...backrefTokens);
          attached = true;
          break;
        }
      }

      state.tokens.push(...innerTokens);
      if (!attached) {
        for (const backref of backrefTokens) {
          backref.level = 2;
          state.tokens.push(backref);
        }
      }

      const itemClose = new state.Token('beread_footnote_item_close', 'li', -1);
      itemClose.level = 1;
      state.tokens.push(itemClose);
    }

    const closeSection = new state.Token('beread_footnotes_close', 'section', -1);
    closeSection.level = 0;
    state.tokens.push(closeSection);
  }
);

/**
 * Strip leading YAML frontmatter for clean reading presentation without
 * altering the underlying `.md` source bytes.
 */
export function stripLeadingFrontmatter(markdown: string): string {
  return markdown.replace(FRONTMATTER_RE, '');
}

function formatFrontmatterValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => formatFrontmatterValue(item)).filter(Boolean).join(', ');
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Parse a YAML frontmatter segment into a compact summary for reading mode's
 * collapsible property bar.
 */
export function parseFrontmatterSummary(rawFrontmatter: string): FrontmatterSummary {
  const match = rawFrontmatter.match(FRONTMATTER_RE);
  if (!match) {
    return { entries: [], count: 0, previewText: 'YAML 属性' };
  }
  const body = match[1];
  if (!body || body.trim().length === 0) {
    return { entries: [], count: 0, previewText: '空属性' };
  }
  try {
    const parsed: unknown = parseYaml(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { entries: [], count: 0, previewText: 'YAML 属性' };
    }
    const entries: FrontmatterSummaryEntry[] = Object.entries(
      parsed as Record<string, unknown>
    ).map(([key, val]) => ({
      key,
      value: formatFrontmatterValue(val),
    }));
    const count = entries.length;
    if (count === 0) {
      return { entries, count: 0, previewText: '空属性' };
    }
    const keyPreview = entries
      .slice(0, 2)
      .map((entry) => entry.key)
      .join(' · ');
    return {
      entries,
      count,
      previewText: `${keyPreview} · ${count} 项属性`,
    };
  } catch {
    return { entries: [], count: 0, previewText: 'YAML 属性' };
  }
}

type MarkdownToken = ReturnType<MarkdownIt['parse']>[number];

interface PreparedMarkdownTokens {
  tokens: MarkdownToken[];
  env: MarkdownRenderEnv;
}

interface TokenChunkSlice {
  start: number;
  end: number;
  blockCount: number;
}

const DEFAULT_MAX_BLOCKS_PER_CHUNK = 25;

const DOMPURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'p',
    'div',
    'section',
    'blockquote',
    'pre',
    'ul',
    'ol',
    'li',
    'hr',
    'table',
    'colgroup',
    'col',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'th',
    'td',
    'dl',
    'dt',
    'dd',
    'figure',
    'figcaption',
    'button',
    'input',
    'kbd',
    'mark',
    'u',
    'br',
    'sup',
    'sub',
    'details',
    'summary',
    'span',
    'a',
    'img',
    'video',
    'audio',
    'del',
    'ins',
    'abbr',
    'strong',
    'em',
    'code',
    'small',
    'b',
    'i',
    's',
    'q',
    'cite',
    'time',
    'wbr',
    'svg',
    'path',
    'circle',
    'line',
    'polyline',
    'rect',
  ],
  ALLOWED_ATTR: [
    'class',
    'id',
    'href',
    'src',
    'alt',
    'title',
    'width',
    'height',
    'loading',
    'decoding',
    'controls',
    'preload',
    'playsinline',
    'target',
    'rel',
    'open',
    'start',
    'colspan',
    'rowspan',
    'data-bk-start',
    'data-bk-end',
    'data-callout',
    'data-callout-foldable',
    'data-callout-collapsed',
    'data-code-lang',
    'data-beread-copy-code',
    'data-beread-md-link',
    'data-beread-file-link',
    'data-beread-file-hash',
    'data-beread-file-kind',
    'data-wikilink-target',
    'data-wikilink-heading',
    'data-hljs-lang',
    'data-math-src',
    'data-math-display',
    'data-mermaid-src',
    'data-child-count',
    'data-overflow',
    'data-can-scroll-left',
    'data-can-scroll-right',
    'data-tag',
    'data-tag-priority',
    'data-embed-target',
    'data-embed-heading',
    'data-embed-alias',
    'data-tooltip',
    'data-dv-kind',
    'data-field-key',
    'data-media-kind',
    'data-media-target',
    'data-media-page',
    'data-media-slot',
    'tabindex',
    'type',
    'checked',
    'disabled',
    'aria-hidden',
    'aria-label',
    'role',
    'viewBox',
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'd',
    'cx',
    'cy',
    'r',
    'x1',
    'y1',
    'x2',
    'y2',
    'points',
    'x',
    'y',
    'rx',
    'ry',
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'style', 'form'],
  FORBID_ATTR: ['style'],
  ALLOWED_URI_REGEXP:
    /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|asset|tauri):|file:\/\/(?:localhost)?\/|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

export function sanitizeMarkdownHtml(rawHtml: string): string {
  return DOMPurify.sanitize(stripHtmlComments(rawHtml), DOMPURIFY_CONFIG);
}

/**
 * Inspects a markdown-it token stream (including nested inline `token.children`)
 * to determine whether full DOMPurify sanitization is required.
 * Returns `true` whenever ANY raw HTML token (`html_block` / `html_inline`),
 * unsafe link/image/wikilink URL, or disallowed token attribute is present.
 */
export function hasRawHtmlOrUnsafeUrl(
  tokens: readonly MarkdownToken[]
): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const type = token.type;
    if (type === 'html_block' || type === 'html_inline') {
      return true;
    }

    if (type === 'link_open') {
      const href = token.attrGet('href');
      if (!href || !isSafeMarkdownUrl(href, false)) {
        return true;
      }
    } else if (type === 'image') {
      const src = token.attrGet('src');
      if (!src || !isSafeMarkdownUrl(src, true)) {
        return true;
      }
    } else if (type === 'beread_wikilink') {
      const parsed = token.meta as ParsedWikilink | undefined;
      if (
        parsed?.isEmbed &&
        classifyMediaKind(parsed.target) !== null &&
        !isSafeMarkdownUrl(parsed.target, true)
      ) {
        return true;
      }
    } else if (type === 'beread_media_block') {
      const meta = token.meta as MediaBlockMeta | undefined;
      if (!meta || !isSafeMarkdownUrl(meta.rawTarget, false)) {
        return true;
      }
    }

    if (token.attrs) {
      for (let j = 0; j < token.attrs.length; j++) {
        const attrName = token.attrs[j][0].toLowerCase();
        const attrVal = token.attrs[j][1];
        if (attrName.startsWith('on')) {
          return true;
        }
        if (
          attrName === 'style' &&
          !SAFE_TABLE_ALIGN_STYLE_RE.test(attrVal)
        ) {
          return true;
        }
      }
    }

    if (token.children && token.children.length > 0) {
      if (hasRawHtmlOrUnsafeUrl(token.children)) {
        return true;
      }
    }
  }
  return false;
}

function sanitizeProseHtml(rawHtml: string): string {
  return sanitizeMarkdownHtml(rawHtml);
}

function restoreTrustedPdfSlots(
  html: string,
  slots: ReadonlyArray<{ slotId: string; html: string }> | undefined
): string {
  if (!slots || slots.length === 0) {
    return html;
  }
  let out = html;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const re = new RegExp(
      `<div\\b[^>]*\\bdata-media-slot="${slot.slotId}"[^>]*>\\s*</div>`,
      'i'
    );
    out = out.replace(re, slot.html);
  }
  return out;
}

function renderAndSanitizeTokens(
  tokens: MarkdownToken[],
  env: MarkdownRenderEnv
): string {
  const needsSanitizeBeforeRender = hasRawHtmlOrUnsafeUrl(tokens);
  env.hasUnsafeRenderedAttr = false;
  env.usePdfSlots = needsSanitizeBeforeRender;
  env.trustedPdfSlots = needsSanitizeBeforeRender ? [] : undefined;

  let rawHtml = markdownItInstance.renderer.render(
    tokens,
    markdownItInstance.options,
    env
  );

  if (needsSanitizeBeforeRender) {
    const slots = env.trustedPdfSlots;
    env.usePdfSlots = false;
    env.trustedPdfSlots = undefined;
    return restoreTrustedPdfSlots(sanitizeProseHtml(rawHtml), slots);
  }

  if (env.hasUnsafeRenderedAttr) {
    env.hasUnsafeRenderedAttr = false;
    env.usePdfSlots = true;
    env.trustedPdfSlots = [];
    rawHtml = markdownItInstance.renderer.render(
      tokens,
      markdownItInstance.options,
      env
    );
    const slots = env.trustedPdfSlots;
    env.usePdfSlots = false;
    env.trustedPdfSlots = undefined;
    return restoreTrustedPdfSlots(sanitizeProseHtml(rawHtml), slots);
  }

  return rawHtml;
}

const CANDIDATE_LINK_REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:/m;
const CANDIDATE_FOOTNOTE_DEF_RE = /^ {0,3}\[\^[^\]\s]+\]:/m;

/**
 * Extracts document-wide `[^id]: ...` footnote definitions using markdown-it's
 * block parser so sliced/chunked rendering resolves cross-chunk footnotes with
 * first-definition-wins precedence.
 */
export function extractMarkdownFootnotes(
  markdown: string,
  options?: { stripFrontmatter?: boolean }
): MarkdownFootnoteMap | undefined {
  if (!markdown || !CANDIDATE_FOOTNOTE_DEF_RE.test(markdown)) {
    return undefined;
  }

  let cleaned = markdown;
  if (options?.stripFrontmatter !== false) {
    const fmMatch = markdown.match(FRONTMATTER_RE);
    if (fmMatch) {
      cleaned = markdown.slice(fmMatch[0].length);
    }
  }
  if (cleaned.charCodeAt(0) === 0xfeff) {
    cleaned = cleaned.slice(1);
  }
  if (!CANDIDATE_FOOTNOTE_DEF_RE.test(cleaned)) {
    return undefined;
  }

  const normalized = cleaned.replace(/\r\n?/g, '\n').replace(/\0/g, '\ufffd');
  const env: MarkdownRenderEnv = {};
  markdownItInstance.block.parse(normalized, markdownItInstance, env, []);
  const defs = env.footnotes?.defs;
  if (!defs || Object.keys(defs).length === 0) {
    return undefined;
  }
  return defs;
}

/**
 * Extracts CommonMark-validated link reference definitions from a Markdown document
 * using markdown-it's own block parser so invalid lines (e.g. `[label]:` without a
 * destination) are ignored and document-wide first-definition-wins precedence is preserved.
 */
export function extractMarkdownReferences(
  markdown: string,
  options?: { stripFrontmatter?: boolean }
): MarkdownReferenceMap | undefined {
  if (!markdown || !CANDIDATE_LINK_REF_DEF_RE.test(markdown)) {
    return undefined;
  }

  let cleaned = markdown;
  if (options?.stripFrontmatter !== false) {
    const fmMatch = markdown.match(FRONTMATTER_RE);
    if (fmMatch) {
      cleaned = markdown.slice(fmMatch[0].length);
    }
  }
  if (cleaned.charCodeAt(0) === 0xfeff) {
    cleaned = cleaned.slice(1);
  }
  if (!CANDIDATE_LINK_REF_DEF_RE.test(cleaned)) {
    return undefined;
  }

  const normalized = cleaned.replace(/\r\n?/g, '\n').replace(/\0/g, '\ufffd');
  const env: MarkdownRenderEnv = {};
  markdownItInstance.block.parse(normalized, markdownItInstance, env, []);
  const refs = env.references;
  if (!refs || Object.keys(refs).length === 0) {
    return undefined;
  }
  return refs;
}

function prepareMarkdownTokens(
  markdown: string,
  options?: RenderMarkdownProseOptions
): PreparedMarkdownTokens | null {
  if (!markdown || markdown.trim().length === 0) {
    return null;
  }

  let cleaned = markdown;
  let lineOffset = 0;

  if (options?.stripFrontmatter !== false) {
    const fmMatch = markdown.match(FRONTMATTER_RE);
    if (fmMatch) {
      const consumed = fmMatch[0];
      cleaned = markdown.slice(consumed.length);
      for (let i = 0; i < consumed.length; i++) {
        if (consumed.charCodeAt(i) === 10) {
          lineOffset++;
        }
      }
    }
  }

  // Strip leading UTF-8 BOM without shifting line numbers.
  if (cleaned.charCodeAt(0) === 0xfeff) {
    cleaned = cleaned.slice(1);
  }

  if (cleaned.trim().length === 0) {
    return null;
  }

  const env: MarkdownRenderEnv = {
    resolveAssetUrl: options?.resolveAssetUrl,
    resolveWikilinkAsset: options?.resolveWikilinkAsset,
    headingSlugger: options?.headingSlugger,
    deferCodeHighlight: options?.deferCodeHighlight,
    isNoteResolved: options?.isNoteResolved,
    enableAiFileLinks: options?.enableAiFileLinks,
    omitFootnoteTail: options?.omitFootnoteTail,
    ...(options?.initialReferences
      ? { references: { ...options.initialReferences } }
      : {}),
    ...(options?.initialFootnotes
      ? {
          footnotes: {
            defs: { ...options.initialFootnotes },
            list: [],
            byLabel: {},
          },
        }
      : {}),
  };
  const tokens = markdownItInstance.parse(cleaned, env);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      token.level === 0 &&
      token.map &&
      TOP_LEVEL_BLOCK_TOKEN_TYPES.has(token.type)
    ) {
      token.attrSet('data-bk-start', String(token.map[0] + lineOffset));
      token.attrSet('data-bk-end', String(token.map[1] + lineOffset));
    }
  }

  return { tokens, env };
}

function sliceTokensIntoChunks(
  tokens: MarkdownToken[],
  maxBlocksPerChunk: number
): TokenChunkSlice[] {
  if (tokens.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.floor(maxBlocksPerChunk));
  const slices: TokenChunkSlice[] = [];
  let chunkStart = 0;
  let blocksInChunk = 0;
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    depth += tokens[i].nesting;
    if (depth < 0) {
      depth = 0;
    }

    if (depth === 0) {
      blocksInChunk++;
      if (blocksInChunk >= limit) {
        slices.push({
          start: chunkStart,
          end: i + 1,
          blockCount: blocksInChunk,
        });
        chunkStart = i + 1;
        blocksInChunk = 0;
      }
    }
  }

  if (chunkStart < tokens.length) {
    slices.push({
      start: chunkStart,
      end: tokens.length,
      blockCount: Math.max(1, blocksInChunk),
    });
  }

  return slices;
}

const EMPTY_CHUNK_RENDERER: MarkdownProseChunkRenderer = {
  chunkCount: 0,
  totalBlocks: 0,
  getChunkBlockCount: () => 0,
  renderChunk: () => ({ html: '', blockCount: 0 }),
};

/**
 * Parse a Markdown prose segment once, partition top-level tokens into balanced
 * chunks, and allow callers to render & sanitize each chunk lazily on demand
 * while preserving shared `env` (e.g., reference link definitions) and
 * segment-relative `data-bk-start` / `data-bk-end` line annotations.
 */
export function createMarkdownProseChunkRenderer(
  markdown: string,
  options?: RenderMarkdownProseOptions,
  chunkOptions?: RenderMarkdownProseChunksOptions
): MarkdownProseChunkRenderer {
  const prepared = prepareMarkdownTokens(markdown, options);
  if (!prepared) {
    return EMPTY_CHUNK_RENDERER;
  }

  const { tokens, env } = prepared;
  const maxBlocks = chunkOptions?.maxBlocksPerChunk ?? DEFAULT_MAX_BLOCKS_PER_CHUNK;
  const slices = sliceTokensIntoChunks(tokens, maxBlocks);
  if (slices.length === 0) {
    return EMPTY_CHUNK_RENDERER;
  }

  let totalBlocks = 0;
  for (let i = 0; i < slices.length; i++) {
    totalBlocks += slices[i].blockCount;
  }

  return {
    chunkCount: slices.length,
    totalBlocks,
    getChunkBlockCount(chunkIndex: number): number {
      return slices[chunkIndex]?.blockCount ?? 0;
    },
    renderChunk(chunkIndex: number): ProseChunkDescriptor {
      const slice = slices[chunkIndex];
      if (!slice) {
        return { html: '', blockCount: 0 };
      }
      const chunkTokens = tokens.slice(slice.start, slice.end);
      return {
        html: renderAndSanitizeTokens(chunkTokens, env),
        blockCount: slice.blockCount,
      };
    },
  };
}

/**
 * Render a Markdown prose segment into an array of sanitized HTML chunks in a
 * single parse pass, splitting strictly on top-level block boundaries.
 */
export function renderMarkdownProseChunks(
  markdown: string,
  options?: RenderMarkdownProseOptions,
  chunkOptions?: RenderMarkdownProseChunksOptions
): string[] {
  const renderer = createMarkdownProseChunkRenderer(
    markdown,
    options,
    chunkOptions
  );
  if (renderer.chunkCount === 0) {
    return [];
  }

  const chunks: string[] = [];
  for (let i = 0; i < renderer.chunkCount; i++) {
    const { html } = renderer.renderChunk(i);
    if (html.length > 0) {
      chunks.push(html);
    }
  }
  return chunks;
}

/**
 * Lazily highlight a `<pre data-hljs-lang="...">` element produced with
 * `deferCodeHighlight: true`. Highlight.js HTML-escapes all source text before
 * wrapping tokens in `<span class="hljs-...">` elements.
 */
export function highlightCodeBlockElement(preEl: HTMLElement): boolean {
  const lang = preEl.getAttribute('data-hljs-lang');
  if (!lang) {
    return false;
  }
  preEl.removeAttribute('data-hljs-lang');

  const codeEl = preEl.querySelector('code');
  if (!codeEl) {
    return false;
  }
  const rawCode = codeEl.textContent ?? '';
  const resolvedLang = hljs.getLanguage(lang)
    ? lang
    : normalizeHljsLanguage(lang);
  if (!rawCode || !resolvedLang || !hljs.getLanguage(resolvedLang)) {
    return false;
  }

  try {
    const highlighted = hljs.highlight(rawCode, {
      language: resolvedLang,
      ignoreIllegals: true,
    }).value;
    codeEl.innerHTML = highlighted;
    return true;
  } catch {
    return false;
  }
}

/**
 * Lazily loads the requested highlight.js grammar chunk (if not already
 * registered) and highlights a `<pre data-hljs-lang="...">` element safely.
 */
export async function highlightCodeBlockElementAsync(
  preEl: HTMLElement
): Promise<boolean> {
  const lang = preEl.getAttribute('data-hljs-lang');
  if (!lang) {
    return false;
  }

  const wasConnected = preEl.isConnected;
  const loaded = await ensureHljsLanguage(lang);

  // Bail out if the element was detached from the live DOM while loading.
  if (wasConnected && !preEl.isConnected) {
    return false;
  }
  // Bail out if another call already highlighted or mutated this element.
  if (preEl.getAttribute('data-hljs-lang') !== lang) {
    return false;
  }
  if (!loaded) {
    preEl.removeAttribute('data-hljs-lang');
    return false;
  }

  return highlightCodeBlockElement(preEl);
}

/**
 * Render a Markdown prose segment into sanitized HTML in a single parse pass,
 * annotating top-level block elements with 0-based `data-bk-start` / `data-bk-end`
 * line ranges relative to the segment content.
 */
export function renderMarkdownProse(
  markdown: string,
  options?: RenderMarkdownProseOptions
): string {
  const prepared = prepareMarkdownTokens(markdown, options);
  if (!prepared) {
    return '';
  }

  return renderAndSanitizeTokens(prepared.tokens, prepared.env);
}
