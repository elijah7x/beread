import MarkdownIt from 'markdown-it';
import hljs, {
  ensureHljsLanguage,
  highlightCodeHtmlCached,
  isSupportedHljsLanguage,
  normalizeHljsLanguage,
} from './hljs';
import { extractFrontmatterMeta } from './frontmatter';
import {
  BRACKET_INLINE_FIELD_RE,
  CALLOUT_HEADER_RE,
  CALLOUT_TYPES,
  LINE_INLINE_FIELD_RE,
  MATH_FENCE_LANGS,
  PAREN_INLINE_FIELD_RE,
  TAG_BODY_RE,
  TAG_HAS_NON_DIGIT_RE,
  TAG_PRECEDING_RE,
  TAG_PRIORITY_RE,
  isValidInlineFieldKey,
  renderCalloutIconSvg,
  stripLeadingFrontmatterBlock,
} from './syntaxSpecs';
import {
  enhanceAbbrHtml,
  isSafeMarkdownUrl,
  sanitizeMarkdownHtml,
} from './sanitization';
import { t } from '../i18n';
import {
  createHeadingSlugger,
  extractPathBasename,
  isRelativeMarkdownLink,
  isSafeLocalFileUrl,
  parseWikilinkInner,
  safeDecodeUriSegment,
  slugifyHeading,
  stripInlineMarkdownForSlug,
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

export { extractFrontmatterMeta, isSafeMarkdownUrl, sanitizeMarkdownHtml };

export type MarkdownReferenceMap = Record<string, { title: string; href: string }>;
export type MarkdownFootnoteMap = Record<string, { label: string; content: string }>;

export interface RenderMarkdownProseOptions {
  resolveAssetUrl?: (rawSrc: string) => string;
  resolveWikilinkAsset?: (rawTarget: string) => string;
  headingSlugger?: (rawText: string) => string;
  stripFrontmatter?: boolean;
  deferCodeHighlight?: boolean;
  initialReferences?: MarkdownReferenceMap;
  initialFootnotes?: MarkdownFootnoteMap;
  omitFootnoteTail?: boolean;
  footnoteOrder?: readonly string[];
  isNoteResolved?: (target: string) => boolean;
  enableAiFileLinks?: boolean;
}

export interface RenderMarkdownProseChunksOptions {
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

const TOP_LEVEL_BLOCK_TOKEN_TYPES = new Set([
  'paragraph_open', 'heading_open', 'bullet_list_open', 'ordered_list_open',
  'blockquote_open', 'table_open', 'dl_open', 'fence', 'code_block',
  'beread_math_block', 'beread_embed_block', 'beread_media_block', 'hr',
]);

interface FootnoteDef { label: string; content: string; }
interface FootnoteRefEntry { label: string; slug: string; num: number; refIds: string[]; }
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
  footnoteOrder?: readonly string[];
  footnoteOrderIndex?: ReadonlyMap<string, number>;
  omitFootnoteTail?: boolean;
  isFootnoteContent?: boolean;
  references?: Record<string, { title: string; href: string }>;
  hasUnsafeRenderedAttr?: boolean;
  usePdfSlots?: boolean;
  trustedPdfSlots?: Array<{ slotId: string; html: string }>;
}

const RELATIVE_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const FILE_SCHEME_CONTROL_RE = /[\u0000-\u0020\u007F]+/g;
const FILE_SCHEME_RE = /^file:/i;
const HTTP_URL_RE = /^https?:\/\//i;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const INLINE_IMG_TEST_RE = /<img\b/i;
const INLINE_IMG_SRC_RE = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi;
const TABLE_ALIGN_STYLE_RE = /text-align\s*:\s*(left|center|right)/i;
const WHITESPACE_SPLIT_RE = /\s+/;
const CRLF_RE = /\r\n?/g;
const FENCE_LINE_PREFIX_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_LINE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const FOOTNOTE_DEF_HEADER_RE = /^\[\^([^\]\s]+)\]:(?:[ \t]+(.*))?$/;
const FOOTNOTE_DEDENT_RE = /^(?:\t| {1,4})/;
const TASK_LIST_PREFIX_RE = /^\[([ xX])\](?:[ \t]+|$)/;
const FOOTNOTE_REF_ID_RE = /(<sup class="beread-footnote-ref"><a href="#fn-([^"]+)" id=")[^"]*"/g;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SAFE_TABLE_ALIGN_STYLE_RE = /^text-align:(?:left|right|center)$/;

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);
const isAsciiWs = (ch: number): boolean =>
  ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d;
const isNonImageMediaKind = (kind: MediaKind | null): kind is Exclude<MediaKind, 'image'> =>
  kind === 'video' || kind === 'audio' || kind === 'pdf';
const isBreakToken = (t: MarkdownToken): boolean =>
  t.type === 'softbreak' || t.type === 'hardbreak';
const isSimpleParagraphAt = (tokens: readonly MarkdownToken[], i: number): boolean =>
  tokens[i].type === 'paragraph_open' &&
  i + 2 < tokens.length &&
  tokens[i + 1].type === 'inline' &&
  tokens[i + 2].type === 'paragraph_close' &&
  Boolean(tokens[i + 1].children);

function sanitizeFootnoteSlug(label: string): string {
  return (
    label
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '') || 'note'
  );
}

function footnoteRefId(slug: string, index: number): string {
  return index === 0 ? `fnref-${slug}` : `fnref-${slug}-${index + 1}`;
}

export function numberFootnoteRefs(html: string, seen: Map<string, number>): string {
  if (!html.includes('class="beread-footnote-ref"')) return html;
  return html.replace(FOOTNOTE_REF_ID_RE, (_m, prefix: string, slug: string) => {
    const index = seen.get(slug) ?? 0;
    seen.set(slug, index + 1);
    return `${prefix}${footnoteRefId(slug, index)}"`;
  });
}

function isRelativeUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return false;
  }
  return !RELATIVE_URL_SCHEME_RE.test(trimmed);
}

const isFileSchemeUrl = (rawUrl: string): boolean =>
  FILE_SCHEME_RE.test(rawUrl.replace(FILE_SCHEME_CONTROL_RE, ''));

function isSafeMediaSrcUrl(rawUrl: string, allowDataImage = false): boolean {
  return Boolean(rawUrl) && !isFileSchemeUrl(rawUrl) && isSafeMarkdownUrl(rawUrl, allowDataImage, true);
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

function escapeHtmlBasic(str: string): string {
  return str.replace(/[&<>"]/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

const stripHtmlComments = (raw: string): string => raw.replace(HTML_COMMENT_RE, '');

function rewriteInlineHtmlAssets(
  rawHtml: string,
  resolveAssetUrl?: (rawSrc: string) => string
): string {
  const enhanced = enhanceAbbrHtml(stripHtmlComments(rawHtml));
  if (!resolveAssetUrl || !INLINE_IMG_TEST_RE.test(enhanced)) return enhanced;
  return enhanced.replace(INLINE_IMG_SRC_RE, (full, prefix: string, quote: string, rawSrc: string) => {
    if (!isRelativeUrl(rawSrc)) return full;
    const resolved = resolveAssetUrl(rawSrc);
    return resolved ? `${prefix}${quote}${escapeHtmlBasic(resolved)}${quote}` : full;
  });
}

function resolveHljsLang(lang: string): string | null {
  if (!lang) return null;
  const resolved = hljs.getLanguage(lang) ? lang : normalizeHljsLanguage(lang);
  return resolved && hljs.getLanguage(resolved) ? resolved : null;
}

const markdownItInstance = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  breaks: true,
  highlight: (str: string, lang: string): string => {
    const cleanLang = lang.trim().split(WHITESPACE_SPLIT_RE)[0] ?? '';
    const resolvedLang = resolveHljsLang(cleanLang);
    if (resolvedLang) {
      const cached = highlightCodeHtmlCached(str, resolvedLang);
      if (cached !== null) {
        return `<pre class="hljs"><code class="language-${escapeHtmlBasic(cleanLang)}">${cached}</code></pre>`;
      }
      try {
        const highlighted = hljs.highlight(str, { language: resolvedLang, ignoreIllegals: true }).value;
        return `<pre class="hljs"><code class="language-${escapeHtmlBasic(cleanLang)}">${highlighted}</code></pre>`;
      } catch {
        // Fall back to auto-escaped pre block below
      }
    }
    const classAttr = cleanLang ? ` class="language-${escapeHtmlBasic(cleanLang)}"` : '';
    return `<pre class="hljs"><code${classAttr}>${escapeHtmlBasic(str)}</code></pre>`;
  },
});

// Prevent `.md` filenames (like `BeRead.md`) from being auto-linked as Moldova ccTLD URLs.
markdownItInstance.linkify.set({ fuzzyLink: false });

// Disable CommonMark Setext underline headings (`===` / `---`) so only ATX
// headings (`# `..`###### `) are recognized as headings.
markdownItInstance.disable('lheading');

const baseMarkdownValidateLink = markdownItInstance.validateLink.bind(markdownItInstance);
markdownItInstance.validateLink = (url: string): boolean =>
  baseMarkdownValidateLink(url) || isSafeLocalFileUrl(url);

const getDefaultRule = (
  name: string
): NonNullable<(typeof markdownItInstance.renderer.rules)[string]> =>
  markdownItInstance.renderer.rules[name] ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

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

function formatLineRangeBadge(startRaw: string, endRaw?: string): string {
  const start = Number(startRaw);
  if (!Number.isFinite(start) || start < 1) return '';
  if (endRaw) {
    const end = Number(endRaw);
    if (Number.isFinite(end) && end > start) return `L${start}-${end}`;
  }
  return `L${start}`;
}

function buildAiFileChipMeta(rawHref: string, rawLabelText: string): ParsedAiFileChipMeta | null {
  const trimmedHref = rawHref.trim();
  if (!trimmedHref || CONTROL_CHAR_RE.test(trimmedHref)) return null;
  const isFileUrl = isSafeLocalFileUrl(trimmedHref);
  if (!isFileUrl && !isRelativeMarkdownLink(trimmedHref)) return null;

  const hashIdx = trimmedHref.indexOf('#');
  const beforeHash = hashIdx === -1 ? trimmedHref : trimmedHref.slice(0, hashIdx);
  const rawHash = hashIdx === -1 ? '' : trimmedHref.slice(hashIdx + 1);
  let rawPathPart = beforeHash.split('?')[0];
  if (isFileUrl) {
    rawPathPart = rawPathPart.slice(
      /^file:\/\/localhost\//i.test(rawPathPart) ? 'file://localhost'.length : 'file://'.length
    );
  }

  const decodedPath = safeDecodeUriSegment(rawPathPart).trim();
  if (!decodedPath) return null;

  let decodedHash = safeDecodeUriSegment(rawHash).trim();
  const hashLineMatch = decodedHash.match(/^L(\d+)(?:-L?(\d+))?$/i);
  let locBadge = hashLineMatch ? formatLineRangeBadge(hashLineMatch[1], hashLineMatch[2]) : '';
  let cleanLabel = rawLabelText.replace(/\s+/g, ' ').trim();

  const isRawUrlOrAbsPathLabel =
    !cleanLabel ||
    /^file:\/\//i.test(cleanLabel) ||
    cleanLabel === trimmedHref ||
    cleanLabel === decodedPath ||
    (isFileUrl && cleanLabel.startsWith('/') && cleanLabel.includes('/'));

  if (isRawUrlOrAbsPathLabel) {
    cleanLabel = extractPathBasename(decodedPath) || decodedPath;
  } else if (locBadge) {
    const stripped = cleanLabel.replace(/(?::L?|#L?|\s*\(L?)\d+(?:-L?\d+)?\)?$/i, '').trim();
    if (stripped.length > 0) cleanLabel = stripped;
  } else if (!decodedHash) {
    const inlineLocMatch = cleanLabel.match(/^(.+\.[a-zA-Z0-9]{1,10}):L?(\d+)(?:-L?(\d+))?$/);
    if (inlineLocMatch) {
      const start = Number(inlineLocMatch[2]);
      const end = inlineLocMatch[3] ? Number(inlineLocMatch[3]) : undefined;
      if (Number.isFinite(start) && start >= 1) {
        cleanLabel = inlineLocMatch[1].trim();
        locBadge = formatLineRangeBadge(inlineLocMatch[2], inlineLocMatch[3]);
        decodedHash = end !== undefined && Number.isFinite(end) && end > start ? `L${start}-L${end}` : `L${start}`;
      }
    }
  }

  return {
    path: decodedPath,
    hash: decodedHash,
    kind: isFileUrl ? 'file-url' : 'md-link',
    label: cleanLabel || extractPathBasename(decodedPath) || decodedPath,
    locBadge,
    tooltip: decodedHash ? `${decodedPath}#${decodedHash}` : decodedPath,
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

const defaultLinkOpen = getDefaultRule('link_open');
markdownItInstance.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token?.attrGet('href') ?? '';
  const renderEnv = env as MarkdownRenderEnv | undefined;
  if ((!href || !isSafeMarkdownUrl(href, false)) && renderEnv) {
    renderEnv.hasUnsafeRenderedAttr = true;
  }
  if (HTTP_URL_RE.test(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  } else if (isRelativeMarkdownLink(href)) {
    token.attrSet('data-beread-md-link', href);
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

const defaultImageRenderer = getDefaultRule('image');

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
  const hashSuffix = basePath.length < rawTarget.length ? rawTarget.slice(basePath.length) : '';
  if (basePath && isRelativeUrl(basePath)) {
    const fn = isWikilink
      ? (renderEnv?.resolveWikilinkAsset ?? renderEnv?.resolveAssetUrl)
      : renderEnv?.resolveAssetUrl;
    const candidate = fn?.(basePath);
    if (candidate) {
      return hashSuffix && !candidate.includes('#') ? `${candidate}${hashSuffix}` : candidate;
    }
  }
  return rawTarget;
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
  const isSafe = Boolean(resolvedSrc) && isSafeMediaSrcUrl(resolvedSrc, false);
  if (!isSafe && renderEnv) renderEnv.hasUnsafeRenderedAttr = true;

  const escapedTarget = escapeHtmlBasic(rawTarget);
  const escapedTitle = escapeHtmlBasic(meta.caption || meta.filename || rawTarget);
  const widthAttr = meta.width ? ` width="${meta.width}"` : '';
  const heightAttr = meta.height ? ` height="${meta.height}"` : '';
  const srcAttr = isSafe ? ` src="${escapeHtmlBasic(resolvedSrc)}"` : '';

  if (kind === 'video') {
    const captionHtml = meta.caption
      ? `<figcaption class="beread-media-caption">${escapeHtmlBasic(meta.caption)}</figcaption>`
      : '';
    return `<figure class="beread-media-card is-video"${bkAttrs} data-media-kind="video" data-media-target="${escapedTarget}"><video class="beread-media-video"${srcAttr} controls preload="metadata" playsinline${widthAttr}${heightAttr}></video>${captionHtml}</figure>`;
  }

  if (kind === 'audio') {
    return `<figure class="beread-media-card is-audio"${bkAttrs} data-media-kind="audio" data-media-target="${escapedTarget}"><div class="beread-media-header"><span class="beread-media-badge">AUDIO</span><span class="beread-media-title">${escapedTitle}</span></div><audio class="beread-media-audio"${srcAttr} controls preload="metadata"></audio></figure>`;
  }

  const page = meta.page;
  const pageAttr = page ? ` data-media-page="${page}"` : '';
  const pageBadge = page ? `<span class="beread-media-page-badge">P.${page}</span>` : '';
  let frameBodyHtml: string;
  if (!isSafe) {
    frameBodyHtml = `<div class="beread-media-fallback">${escapeHtmlBasic(t('无法预览此 PDF 资源', 'Unable to preview this PDF resource'))}</div>`;
  } else {
    const iframeHtml = `<iframe class="beread-media-pdf-frame" src="${escapeHtmlBasic(appendPdfPageHash(resolvedSrc, page))}" title="${escapedTitle}" height="${meta.height ?? 520}"${widthAttr} loading="lazy"></iframe>`;
    if (renderEnv?.usePdfSlots) {
      const slots = (renderEnv.trustedPdfSlots ??= []);
      const slotId = `pdf-${++pdfSlotNonce}-${slots.length}`;
      slots.push({ slotId, html: iframeHtml });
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

  if (isNonImageMediaKind(mediaKind)) {
    const resolved = resolveMediaAssetSrc(src, renderEnv, false);
    const altText = token?.children ? self.renderInlineAsText(token.children, options, env) : '';
    return renderMediaCardHtml(mediaKind, src, resolved, parseMediaEmbedMeta(src, altText), renderEnv);
  }

  const resolver = renderEnv?.resolveAssetUrl;
  if (src && resolver && isRelativeUrl(src)) {
    const resolved = resolver(src);
    if (resolved) token.attrSet('src', resolved);
  }
  const finalSrc = token?.attrGet('src') ?? '';
  if ((!finalSrc || !isSafeMediaSrcUrl(finalSrc, true)) && renderEnv) {
    renderEnv.hasUnsafeRenderedAttr = true;
  }
  token?.attrSet('loading', 'lazy');
  token?.attrSet('decoding', 'async');
  return defaultImageRenderer(tokens, idx, options, env, self);
};

const renderInlineHtmlToken: NonNullable<(typeof markdownItInstance.renderer.rules)[string]> = (
  tokens,
  idx,
  _options,
  env
) => rewriteInlineHtmlAssets(tokens[idx]?.content ?? '', (env as MarkdownRenderEnv | undefined)?.resolveAssetUrl);

markdownItInstance.renderer.rules.html_block = renderInlineHtmlToken;
markdownItInstance.renderer.rules.html_inline = renderInlineHtmlToken;

const HTML_BR_RE = /^<br\s*\/?>$/i;

/** `<br>` right before a newline (common in AI-written files) is one line break, not two. */
const renderLineBreakToken: typeof renderInlineHtmlToken = (tokens, idx, options) => {
  let prev = idx - 1;
  // Closing marks such as the end of `**bold<br>**` show nothing in between.
  while (
    prev >= 0 &&
    (tokens[prev].nesting === -1 || (tokens[prev].type === 'text' && !tokens[prev].content.trim()))
  ) {
    prev -= 1;
  }
  if (tokens[prev]?.type === 'html_inline' && HTML_BR_RE.test(tokens[prev].content)) return '\n';
  return options.xhtmlOut ? '<br />\n' : '<br>\n';
};
markdownItInstance.renderer.rules.softbreak = renderLineBreakToken;
markdownItInstance.renderer.rules.hardbreak = renderLineBreakToken;

const defaultTableOpen = getDefaultRule('table_open');
const defaultTableClose = getDefaultRule('table_close');

function formatBkAttrs(token: MarkdownToken | undefined): string {
  const bkStart = token?.attrGet('data-bk-start');
  const bkEnd = token?.attrGet('data-bk-end');
  return bkStart != null && bkEnd != null
    ? ` data-bk-start="${escapeHtmlBasic(bkStart)}" data-bk-end="${escapeHtmlBasic(bkEnd)}"`
    : '';
}

markdownItInstance.renderer.rules.table_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const bkAttrs = formatBkAttrs(token);
  const origAttrs = token?.attrs ?? null;
  if (token && origAttrs && bkAttrs) {
    token.attrs = origAttrs.filter(([name]) => name !== 'data-bk-start' && name !== 'data-bk-end');
  }
  const rendered = defaultTableOpen(tokens, idx, options, env, self);
  if (token) token.attrs = origAttrs;
  return `<div class="beread-table-frame"${bkAttrs} data-overflow="false" data-can-scroll-left="false" data-can-scroll-right="false"><div class="beread-table-wrap"${bkAttrs}>${rendered}`;
};

markdownItInstance.renderer.rules.table_close = (tokens, idx, options, env, self) =>
  `${defaultTableClose(tokens, idx, options, env, self)}</div><div class="beread-table-xbar" aria-hidden="true"><div class="beread-table-xbar-track"><div class="beread-table-xbar-thumb"></div></div></div></div>\n`;

function applyTableCellAlignClass(token: MarkdownToken | undefined): void {
  const match = token?.attrGet('style')?.match(TABLE_ALIGN_STYLE_RE);
  if (!match) return;
  const alignClass = `beread-align-${match[1].toLowerCase()}`;
  if (!(token?.attrGet('class') ?? '').split(WHITESPACE_SPLIT_RE).includes(alignClass)) {
    token?.attrJoin('class', alignClass);
  }
}

for (const cellRule of ['th_open', 'td_open'] as const) {
  const baseRule = getDefaultRule(cellRule);
  markdownItInstance.renderer.rules[cellRule] = (tokens, idx, options, env, self) => {
    applyTableCellAlignClass(tokens[idx]);
    return baseRule(tokens, idx, options, env, self);
  };
}

type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx';
interface ParsedDiffLine { kind: DiffLineKind; text: string; }
interface ParsedDiffBlock { filename: string | null; adds: number; dels: number; lines: ParsedDiffLine[]; }

const DIFF_META_PREFIX_RE =
  /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|new file mode |deleted file mode |old mode |new mode |rename from |rename to |copy from |copy to |similarity index |dissimilarity index |Binary files |---\s|\+\+\+\s)/;

function cleanDiffHeaderPath(rawPath: string): string | null {
  const pathPart = rawPath.split('\t')[0]?.trim() ?? '';
  if (!pathPart || pathPart === '/dev/null') return null;
  return pathPart.replace(/^(?:[ab])\//, '') || null;
}

function normalizeTrailingNewline(raw: string): string {
  const normalized = raw.replace(CRLF_RE, '\n');
  return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
}

function parseDiffCode(rawDiff: string): ParsedDiffBlock {
  const trimmed = normalizeTrailingNewline(rawDiff);
  const rawLines = trimmed ? trimmed.split('\n') : [];
  let plusFilename: string | null = null;
  let minusFilename: string | null = null;
  let gitFilename: string | null = null;
  let adds = 0;
  let dels = 0;
  const lines: ParsedDiffLine[] = [];

  for (const line of rawLines) {
    let kind: DiffLineKind = 'ctx';
    if (line.startsWith('+++ ')) {
      kind = 'meta';
      plusFilename ??= cleanDiffHeaderPath(line.slice(4));
    } else if (line.startsWith('--- ')) {
      kind = 'meta';
      minusFilename ??= cleanDiffHeaderPath(line.slice(4));
    } else if (line.startsWith('diff --git ')) {
      kind = 'meta';
      if (gitFilename === null) {
        const gitMatch = line.match(/^diff --git\s+a\/(.+?)\s+b\/(.+)$/);
        if (gitMatch?.[2]) gitFilename = gitMatch[2].trim();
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

  return { filename: plusFilename ?? minusFilename ?? gitFilename, adds, dels, lines };
}

export function formatDiffCodeBlockHtml(
  rawDiff: string,
  options?: { lang?: string; bkAttrs?: string }
): string {
  const cleanLang = (options?.lang ?? 'diff').trim() || 'diff';
  const bkAttrs = options?.bkAttrs ?? '';
  const escapedLang = escapeHtmlBasic(cleanLang);
  const parsed = parseDiffCode(rawDiff);
  const diffHeaderHtml =
    !parsed.filename && parsed.adds === 0 && parsed.dels === 0
      ? ''
      : `<div class="beread-diff-header">${
          parsed.filename ? `<span class="beread-diff-file">${escapeHtmlBasic(parsed.filename)}</span>` : ''
        }<span class="beread-diff-stats"><span class="beread-diff-stat is-add">+${parsed.adds}</span><span class="beread-diff-stat is-del">-${parsed.dels}</span></span></div>`;
  const linesHtml = parsed.lines
    .map((line) => `<span class="beread-diff-line is-${line.kind}">${escapeHtmlBasic(line.text)}</span>`)
    .join('\n');

  const copyCodeLabel = escapeHtmlBasic(t('复制代码', 'Copy code'));
  const copyLabel = escapeHtmlBasic(t('复制', 'Copy'));
  return `<div class="beread-code-block is-diff"${bkAttrs} data-code-lang="${escapedLang}"><div class="beread-code-header"><span class="beread-code-lang">${escapedLang}</span><button type="button" class="beread-code-copy-btn" data-beread-copy-code="true" aria-label="${copyCodeLabel}">${copyLabel}</button></div>${diffHeaderHtml}<pre class="hljs beread-diff-pre"><code class="language-${escapedLang}">${linesHtml}</code></pre></div>`;
}

export type DataviewBlockKind = 'dataview' | 'dataviewjs';
interface DataviewClause { keyword: string; expr: string; }
interface ParsedDataviewBlock { kind: DataviewBlockKind; verb: string; clauses: DataviewClause[]; rawSource: string; }

const DATAVIEW_VERB_RE = /^\s*(TABLE(?:\s+WITHOUT\s+ID)?|LIST(?:\s+WITHOUT\s+ID)?|TASK|CALENDAR)\b/i;
const DATAVIEW_CLAUSE_RE =
  /^\s*(TABLE(?:\s+WITHOUT\s+ID)?|LIST(?:\s+WITHOUT\s+ID)?|TASK|CALENDAR|FROM|WHERE|SORT|GROUP\s+BY|FLATTEN|LIMIT)\b(.*)$/i;

function parseDataviewCode(rawSource: string, kind: DataviewBlockKind = 'dataview'): ParsedDataviewBlock {
  const trimmed = normalizeTrailingNewline(rawSource);
  if (kind === 'dataviewjs') return { kind, verb: 'JS', clauses: [], rawSource: trimmed };

  const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
  const firstMatch = lines[0]?.match(DATAVIEW_VERB_RE);
  const verb = firstMatch ? firstMatch[1].split(/\s+/)[0].toUpperCase() : 'DQL';
  const clauses: DataviewClause[] = lines.map((line) => {
    const match = line.match(DATAVIEW_CLAUSE_RE);
    return match
      ? { keyword: match[1].replace(/\s+/g, ' ').toUpperCase(), expr: match[2].trim() }
      : { keyword: '', expr: line };
  });
  return { kind, verb, clauses, rawSource: trimmed };
}

export function formatDataviewCardHtml(
  rawSource: string,
  kind: DataviewBlockKind = 'dataview',
  options?: { bkAttrs?: string }
): string {
  const bkAttrs = options?.bkAttrs ?? '';
  const parsed = parseDataviewCode(rawSource, kind);
  const queryInnerHtml =
    parsed.kind === 'dataviewjs'
      ? `<pre class="beread-dv-js-code"><code>${escapeHtmlBasic(parsed.rawSource)}</code></pre>`
      : parsed.clauses
          .map(
            (clause) =>
              `<div class="beread-dv-clause"><span class="beread-dv-kw">${escapeHtmlBasic(clause.keyword)}</span>${
                clause.expr ? `<span class="beread-dv-expr">${escapeHtmlBasic(clause.expr)}</span>` : ''
              }</div>`
          )
          .join('');
  const dvTitle = escapeHtmlBasic(t('Dataview 静态语义视图', 'Dataview Static View'));
  return `<div class="beread-dataview-card"${bkAttrs} data-dv-kind="${parsed.kind}"><div class="beread-dv-header"><span class="beread-dv-badge">${escapeHtmlBasic(parsed.verb)}</span><span class="beread-dv-title">${dvTitle}</span></div><div class="beread-dv-query">${queryInnerHtml}</div></div>`;
}

const defaultFenceRenderer = getDefaultRule('fence');

markdownItInstance.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const bkAttrs = formatBkAttrs(token);
  const info = token?.info ? markdownItInstance.utils.unescapeAll(token.info).trim() : '';
  const cleanLang = info.split(WHITESPACE_SPLIT_RE)[0] ?? '';
  const lowerLang = cleanLang.toLowerCase();

  if (lowerLang === 'mermaid') {
    const rawMermaid = token?.content ?? '';
    return `<div class="beread-mermaid-block beread-mermaid-pending"${bkAttrs} data-mermaid-src="${encodeURIComponent(rawMermaid)}"><pre class="beread-mermaid-fallback"><code>${escapeHtmlBasic(rawMermaid)}</code></pre></div>\n`;
  }
  if (MATH_FENCE_LANGS.has(lowerLang)) {
    const escapedSrc = escapeHtmlBasic((token?.content ?? '').trim());
    return `<div class="beread-math-block beread-math-pending"${bkAttrs} data-math-src="${escapedSrc}" data-math-display="true">${escapedSrc}</div>\n`;
  }
  if (lowerLang === 'diff' || lowerLang === 'patch') {
    return `${formatDiffCodeBlockHtml(token?.content ?? '', { lang: cleanLang || lowerLang, bkAttrs })}\n`;
  }
  if (lowerLang === 'dataview' || lowerLang === 'dataviewjs') {
    return `${formatDataviewCardHtml(token?.content ?? '', lowerLang, { bkAttrs })}\n`;
  }

  let preHtml: string;
  if ((env as MarkdownRenderEnv | undefined)?.deferCodeHighlight && token) {
    const escapedCleanLang = cleanLang ? escapeHtmlBasic(cleanLang) : '';
    const langAttr = cleanLang && isSupportedHljsLanguage(cleanLang) ? ` data-hljs-lang="${escapedCleanLang}"` : '';
    const classAttr = cleanLang ? ` class="language-${escapedCleanLang}"` : '';
    preHtml = `<pre class="hljs"${langAttr}><code${classAttr}>${escapeHtmlBasic(token.content)}</code></pre>`;
  } else {
    preHtml = defaultFenceRenderer(tokens, idx, options, env, self);
  }

  const escapedLang = escapeHtmlBasic(cleanLang);
  const displayLang = escapeHtmlBasic(cleanLang || 'text');
  const copyCodeLabel = escapeHtmlBasic(t('复制代码', 'Copy code'));
  const copyLabel = escapeHtmlBasic(t('复制', 'Copy'));
  return `<div class="beread-code-block"${bkAttrs} data-code-lang="${escapedLang}"><div class="beread-code-header"><span class="beread-code-lang">${displayLang}</span><button type="button" class="beread-code-copy-btn" data-beread-copy-code="true" aria-label="${copyCodeLabel}">${copyLabel}</button></div>${preHtml}</div>\n`;
};

markdownItInstance.renderer.rules.beread_task_checkbox = (tokens, idx) =>
  `<input type="checkbox" class="beread-task-checkbox"${tokens[idx]?.meta?.checked ? ' checked' : ''} disabled>`;

markdownItInstance.renderer.rules.beread_li_bullet = () =>
  '<span class="beread-li-bullet" aria-hidden="true"></span>';

markdownItInstance.renderer.rules.beread_callout_title = (tokens, idx) => {
  const meta = tokens[idx]?.meta as
    | { kind?: string; calloutType?: string; label?: string; isDefaultTitle?: boolean; foldable?: boolean }
    | undefined;
  const label = String(meta?.label ?? 'Note');
  const calloutType = String(meta?.calloutType ?? meta?.kind ?? 'note').toLowerCase();
  const iconSvg = renderCalloutIconSvg(calloutType, 'beread-callout-icon');
  const labelClass = meta?.isDefaultTitle !== false ? 'beread-callout-label is-default-title' : 'beread-callout-label';
  const escapedLabel = escapeHtmlBasic(label);
  const titleInner = `<span class="beread-callout-title-main">${iconSvg}<span class="${labelClass}">${escapedLabel}</span></span>`;
  return meta?.foldable
    ? `<div class="beread-callout-title" role="button" aria-label="${escapedLabel}">${titleInner}</div>`
    : `<div class="beread-callout-title">${titleInner}</div>`;
};

markdownItInstance.renderer.rules.beread_math_block = (tokens, idx) => {
  const token = tokens[idx];
  const escapedSrc = escapeHtmlBasic(token?.content ?? '');
  return `<div class="beread-math-block beread-math-pending"${formatBkAttrs(token)} data-math-src="${escapedSrc}" data-math-display="true">${escapedSrc}</div>\n`;
};

markdownItInstance.renderer.rules.beread_math_inline = (tokens, idx) => {
  const escapedSrc = escapeHtmlBasic(tokens[idx]?.content ?? '');
  return `<span class="beread-math-inline beread-math-pending" data-math-src="${escapedSrc}" data-math-display="false">${escapedSrc}</span>`;
};

markdownItInstance.renderer.rules.beread_footnote_ref = (tokens, idx) => {
  const meta = tokens[idx]?.meta as { num: number; refId: string; targetId: string } | undefined;
  if (!meta) return '';
  return `<sup class="beread-footnote-ref"><a href="#${escapeHtmlBasic(meta.targetId)}" id="${escapeHtmlBasic(meta.refId)}">${meta.num}</a></sup>`;
};

markdownItInstance.renderer.rules.beread_footnotes_open = () => '<section class="beread-footnotes"><ol>\n';
markdownItInstance.renderer.rules.beread_footnotes_close = () => '</ol></section>\n';
markdownItInstance.renderer.rules.beread_footnote_item_open = (tokens, idx) =>
  `<li id="${escapeHtmlBasic(String(tokens[idx]?.meta?.targetId ?? ''))}">\n`;
markdownItInstance.renderer.rules.beread_footnote_item_close = () => '</li>\n';
markdownItInstance.renderer.rules.beread_footnote_backref = (tokens, idx) => {
  const refId = String(tokens[idx]?.meta?.refId ?? '');
  const backrefLabel = escapeHtmlBasic(t('返回正文', 'Back to content'));
  return refId ? ` <a href="#${escapeHtmlBasic(refId)}" class="beread-footnote-backref" aria-label="${backrefLabel}">↩</a>` : '';
};

const isMediaEmbedTarget = (target: string): boolean => classifyMediaKind(target) !== null;

interface FenceState { char: string; len: number; }

function updateFenceState(
  line: string,
  inFence: FenceState | null
): { next: FenceState | null; isFenceLine: boolean } {
  const fenceMatch = line.match(FENCE_LINE_PREFIX_RE);
  if (!fenceMatch) return { next: inFence, isFenceLine: false };
  const marker = fenceMatch[1];
  if (!inFence) return { next: { char: marker[0], len: marker.length }, isFenceLine: true };
  const closes = marker[0] === inFence.char && marker.length >= inFence.len && FENCE_CLOSE_LINE_RE.test(line);
  return { next: closes ? null : inFence, isFenceLine: true };
}

export function sliceEmbedHeadingSection(markdown: string, headingQuery: string): string | null {
  const trimmedQuery = headingQuery.trim().replace(/^#+/, '').trim();
  if (!trimmedQuery) return markdown;

  const targetSlug = slugifyHeading(trimmedQuery);
  const lowerQuery = trimmedQuery.toLowerCase();
  const slugger = createHeadingSlugger();
  const lines = markdown.replace(CRLF_RE, '\n').split('\n');
  let inFence: FenceState | null = null;
  let matchStartLine = -1;
  let matchLevel = 0;

  const extractRange = (endIdx?: number): string => {
    const bodyText = lines.slice(matchStartLine + 1, endIdx).join('\n').trim();
    return bodyText || lines.slice(matchStartLine, endIdx).join('\n').trim();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceStep = updateFenceState(line, inFence);
    inFence = fenceStep.next;
    if (fenceStep.isFenceLine || inFence) continue;

    const headingMatch = line.match(ATX_HEADING_RE);
    if (!headingMatch) continue;
    const level = headingMatch[1].length;
    const rawHeading = headingMatch[2].trim();
    const plainHeading = stripInlineMarkdownForSlug(rawHeading, { stripClosingHashes: false });
    const uniqueSlug = slugger(plainHeading);

    if (
      matchStartLine === -1 &&
      (uniqueSlug === targetSlug ||
        slugifyHeading(plainHeading) === targetSlug ||
        plainHeading.toLowerCase() === lowerQuery ||
        rawHeading.toLowerCase() === lowerQuery)
    ) {
      matchStartLine = i;
      matchLevel = level;
      continue;
    }
    if (matchStartLine !== -1 && level <= matchLevel) return extractRange(i);
  }

  return matchStartLine !== -1 ? extractRange() : null;
}

export function flattenNestedNoteEmbeds(markdown: string): string {
  if (!markdown.includes('![[')) return markdown;
  const lines = markdown.replace(CRLF_RE, '\n').split('\n');
  let inFence: FenceState | null = null;

  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    const fenceStep = updateFenceState(line, inFence);
    inFence = fenceStep.next;
    if (fenceStep.isFenceLine || inFence || !line.includes('![[')) continue;

    let out = '';
    for (let i = 0, len = line.length; i < len; ) {
      const ch = line.charCodeAt(i);
      if (ch === 0x5c) {
        const end = Math.min(len, i + 2);
        out += line.slice(i, end);
        i = end;
      } else if (ch === 0x60) {
        let tickEnd = i + 1;
        while (tickEnd < len && line.charCodeAt(tickEnd) === 0x60) tickEnd++;
        const tickCount = tickEnd - i;
        let end = tickEnd;
        for (let scan = tickEnd; scan < len; ) {
          if (line.charCodeAt(scan) === 0x60) {
            let closeEnd = scan + 1;
            while (closeEnd < len && line.charCodeAt(closeEnd) === 0x60) closeEnd++;
            if (closeEnd - scan === tickCount) {
              end = closeEnd;
              break;
            }
            scan = closeEnd;
          } else {
            scan++;
          }
        }
        out += line.slice(i, end);
        i = end;
      } else if (line.startsWith('![[', i)) {
        const closeIdx = line.indexOf(']]', i + 3);
        if (closeIdx !== -1) {
          const inner = line.slice(i + 3, closeIdx);
          const targetPart = (inner.split('|')[0]?.trim() ?? '').split('#')[0]?.trim() ?? '';
          out += isMediaEmbedTarget(targetPart) ? line.slice(i, closeIdx + 2) : `[[${inner}]]`;
          i = closeIdx + 2;
        } else {
          out += line[i++];
        }
      } else {
        out += line[i++];
      }
    }
    lines[l] = out;
  }

  return lines.join('\n');
}

function extractEmbedTitle(parsed: ParsedWikilink): string {
  if (parsed.alias) return parsed.alias;
  if (parsed.target) {
    const base = extractPathBasename(parsed.target);
    return base.replace(/\.(?:md|markdown|mdx)$/i, '') || base;
  }
  return parsed.heading ? `#${parsed.heading}` : parsed.displayText;
}

function renderNoteEmbedCardHtml(
  parsed: ParsedWikilink,
  renderEnv?: MarkdownRenderEnv,
  bkAttrs = ''
): string {
  const isResolved = !parsed.target || !renderEnv?.isNoteResolved || renderEnv.isNoteResolved(parsed.target);
  const targetAttr = escapeHtmlBasic(parsed.target);
  const headingAttr = escapeHtmlBasic(parsed.heading);
  const headingBadge = parsed.heading && parsed.target
    ? `<span class="beread-embed-heading">#${headingAttr}</span>`
    : '';
  const openNoteLabel = escapeHtmlBasic(t('打开笔记', 'Open Note'));
  return `<div class="${isResolved ? 'beread-embed-card' : 'beread-embed-card is-missing'}"${bkAttrs} data-embed-target="${targetAttr}" data-embed-heading="${headingAttr}" data-embed-alias="${escapeHtmlBasic(parsed.alias)}"><div class="beread-embed-header"><span class="beread-embed-icon" aria-hidden="true"></span><span class="beread-embed-title">${escapeHtmlBasic(extractEmbedTitle(parsed))}</span>${headingBadge}<button type="button" class="beread-embed-open-btn" data-wikilink-target="${targetAttr}" data-wikilink-heading="${headingAttr}">${openNoteLabel}</button></div><div class="beread-embed-body"></div></div>`;
}

markdownItInstance.renderer.rules.beread_obsidian_comment = () => '';

markdownItInstance.renderer.rules.beread_tag = (tokens, idx) => {
  const meta = tokens[idx]?.meta as { tag: string; priority: string } | undefined;
  if (!meta) return '';
  const segments = meta.tag.split('/');
  const innerSegments = segments
    .map((seg, i) => `<span class="${i < segments.length - 1 ? 'beread-tag-parent' : 'beread-tag-leaf'}">${escapeHtmlBasic(seg)}</span>`)
    .join('<span class="beread-tag-sep">/</span>');
  return `<span class="beread-tag" data-tag="${escapeHtmlBasic(meta.tag)}" data-tag-priority="${escapeHtmlBasic(meta.priority)}"><span class="beread-tag-hash">#</span>${innerSegments}</span>`;
};

markdownItInstance.renderer.rules.beread_inline_field = (tokens, idx) => {
  const meta = tokens[idx]?.meta as { key: string; value: string } | undefined;
  if (!meta) return '';
  const escapedKey = escapeHtmlBasic(meta.key);
  return `<span class="beread-inline-field" data-field-key="${escapedKey}"><span class="beread-inline-field-key">${escapedKey}</span><span class="beread-inline-field-val">${escapeHtmlBasic(meta.value)}</span></span>`;
};

markdownItInstance.renderer.rules.beread_inline_field_open = (tokens, idx) => {
  const escapedKey = escapeHtmlBasic(String(tokens[idx]?.meta?.key ?? ''));
  return `<span class="beread-inline-field" data-field-key="${escapedKey}"><span class="beread-inline-field-key">${escapedKey}</span><span class="beread-inline-field-val">`;
};

markdownItInstance.renderer.rules.beread_inline_field_close = () => '</span></span>';

markdownItInstance.renderer.rules.beread_embed_block = (tokens, idx, _options, env) => {
  const token = tokens[idx];
  const parsed = token?.meta as ParsedWikilink | undefined;
  return parsed ? `${renderNoteEmbedCardHtml(parsed, env as MarkdownRenderEnv | undefined, formatBkAttrs(token))}\n` : '';
};

markdownItInstance.renderer.rules.beread_media_block = (tokens, idx, _options, env) => {
  const token = tokens[idx];
  const meta = token?.meta as MediaBlockMeta | undefined;
  if (!meta) return '';
  const renderEnv = env as MarkdownRenderEnv | undefined;
  return `${renderMediaCardHtml(
    meta.mediaKind,
    meta.rawTarget,
    resolveMediaAssetSrc(meta.rawTarget, renderEnv, meta.isWikilink),
    parseMediaEmbedMeta(meta.rawTarget, meta.altOrAlias, meta.heading),
    renderEnv,
    formatBkAttrs(token)
  )}\n`;
};

markdownItInstance.renderer.rules.beread_wikilink = (tokens, idx, _options, env) => {
  const parsed = tokens[idx]?.meta as ParsedWikilink | undefined;
  if (!parsed) return '';
  const renderEnv = env as MarkdownRenderEnv | undefined;
  const mediaKind = classifyMediaKind(parsed.target);

  if (parsed.isEmbed) {
    if (mediaKind === 'image') {
      const src = resolveMediaAssetSrc(parsed.target, renderEnv, true);
      if ((!src || !isSafeMediaSrcUrl(src, true)) && renderEnv) renderEnv.hasUnsafeRenderedAttr = true;
      const embedMeta = parseMediaEmbedMeta(parsed.target, parsed.alias, parsed.heading);
      const widthAttr = embedMeta.width ? ` width="${embedMeta.width}"` : '';
      const heightAttr = embedMeta.height ? ` height="${embedMeta.height}"` : '';
      return `<img src="${escapeHtmlBasic(src)}" alt="${escapeHtmlBasic(embedMeta.caption || parsed.target)}"${widthAttr}${heightAttr} class="beread-wikilink-image" loading="lazy" decoding="async">`;
    }
    if (isNonImageMediaKind(mediaKind)) {
      return renderMediaCardHtml(
        mediaKind,
        parsed.target,
        resolveMediaAssetSrc(parsed.target, renderEnv, true),
        parseMediaEmbedMeta(parsed.target, parsed.alias, parsed.heading),
        renderEnv
      );
    }
    return renderNoteEmbedCardHtml(parsed, renderEnv);
  }

  if (mediaKind !== null) {
    return `<span class="beread-media-link" data-media-kind="${mediaKind}" data-media-target="${escapeHtmlBasic(parsed.target)}">${escapeHtmlBasic(parsed.displayText)}</span>`;
  }

  const isUnresolved = Boolean(parsed.target && renderEnv?.isNoteResolved && !renderEnv.isNoteResolved(parsed.target));
  return `<a href="#wikilink" class="${isUnresolved ? 'beread-wikilink is-unresolved' : 'beread-wikilink'}" data-wikilink-target="${escapeHtmlBasic(parsed.target)}" data-wikilink-heading="${escapeHtmlBasic(parsed.heading)}">${escapeHtmlBasic(parsed.displayText)}</a>`;
};

const blockLineText = (
  state: { bMarks: number[]; tShift: number[]; eMarks: number[]; src: string },
  ln: number
): string => state.src.slice(state.bMarks[ln] + state.tShift[ln], state.eMarks[ln]);

// Footnote definitions (`[^id]: ...`), registered BEFORE `reference`.
markdownItInstance.block.ruler.before(
  'reference',
  'beread_footnote_def',
  (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const pos = state.bMarks[startLine] + state.tShift[startLine];
    const max = state.eMarks[startLine];
    if (pos + 4 > max || state.src.charCodeAt(pos) !== 0x5b || state.src.charCodeAt(pos + 1) !== 0x5e) {
      return false;
    }
    const match = state.src.slice(pos, max).match(FOOTNOTE_DEF_HEADER_RE);
    if (!match) return false;
    if (silent) return true;

    const label = match[1];
    const lines: string[] = match[2] ? [match[2]] : [];
    let nextLine = startLine + 1;
    while (nextLine < endLine) {
      if (state.isEmpty(nextLine)) {
        let lookAhead = nextLine + 1;
        while (lookAhead < endLine && state.isEmpty(lookAhead)) lookAhead++;
        if (lookAhead < endLine && state.sCount[lookAhead] - state.blkIndent >= 2) {
          lines.push('');
          nextLine = lookAhead;
          continue;
        }
        break;
      }
      if (state.sCount[nextLine] - state.blkIndent < 2) break;
      lines.push(state.src.slice(state.bMarks[nextLine], state.eMarks[nextLine]).replace(FOOTNOTE_DEDENT_RE, ''));
      nextLine++;
    }

    const env = state.env as MarkdownRenderEnv;
    const fnState = (env.footnotes ??= { defs: {}, list: [], byLabel: {} });
    if (!hasOwn(fnState.defs, label)) {
      fnState.defs[label] = { label, content: lines.join('\n').trim() };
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
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const startMax = state.eMarks[startLine];
    if (startPos + 2 > startMax || state.src.charCodeAt(startPos) !== 0x24 || state.src.charCodeAt(startPos + 1) !== 0x24) {
      return false;
    }

    const trimmedFirst = state.src.slice(startPos + 2, startMax).trim();
    const emitMathBlock = (content: string, endLn: number): true => {
      const token = state.push('beread_math_block', 'div', 0);
      token.block = true;
      token.markup = '$$';
      token.content = content;
      token.map = [startLine, endLn];
      state.line = endLn;
      return true;
    };

    if (trimmedFirst.endsWith('$$') && trimmedFirst.length > 2) {
      return silent ? true : emitMathBlock(trimmedFirst.slice(0, -2).trim(), startLine + 1);
    }
    if (trimmedFirst.length > 0) return false;

    let nextLine = startLine + 1;
    let foundClose = false;
    let closingRemainder = '';
    while (nextLine < endLine) {
      const trimmed = blockLineText(state, nextLine).trim();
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
    if (!foundClose) return false;
    if (silent) return true;

    const bodyLines: string[] = [];
    for (let ln = startLine + 1; ln < nextLine; ln++) {
      bodyLines.push(state.src.slice(state.bMarks[ln], state.eMarks[ln]));
    }
    if (closingRemainder) bodyLines.push(closingRemainder);
    return emitMathBlock(bodyLines.join('\n').trim(), nextLine + 1);
  },
  { alt: ['paragraph', 'reference', 'blockquote', 'list'] }
);

// Block-level Obsidian comments (`%%...%%` and multi-line `%%\n...\n%%`).
markdownItInstance.block.ruler.after(
  'html_block',
  'beread_obsidian_comment_block',
  (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const startMax = state.eMarks[startLine];
    if (startPos + 2 > startMax || state.src.charCodeAt(startPos) !== 0x25 || state.src.charCodeAt(startPos + 1) !== 0x25) {
      return false;
    }

    const firstLineTrimmed = state.src.slice(startPos, startMax).trim();
    const sameLineClose = firstLineTrimmed.indexOf('%%', 2);
    if (sameLineClose !== -1) {
      if (firstLineTrimmed.slice(sameLineClose + 2).trim().length > 0) return false;
      if (!silent) state.line = startLine + 1;
      return true;
    }

    let nextLine = startLine + 1;
    let foundClose = false;
    while (nextLine < endLine) {
      const lineTrimmed = blockLineText(state, nextLine).trim();
      const closePos = lineTrimmed.indexOf('%%');
      if (closePos !== -1 && lineTrimmed.slice(closePos + 2).trim().length === 0) {
        foundClose = true;
        break;
      }
      nextLine++;
    }
    if (!foundClose) return false;
    if (!silent) state.line = nextLine + 1;
    return true;
  },
  { alt: ['paragraph', 'reference', 'blockquote', 'list'] }
);

const DEFLIST_BLOCK_OPENER_RE =
  /^(?:#{1,6}[ \t]|>|```|~~~|\$\$|%%|\||(?:[-*_][ \t]*){3,}$|[-*+][ \t]|\d+[.)][ \t])/;

// Markdown definition lists (`Term` followed by one or more `: Definition` lines).
markdownItInstance.block.ruler.before(
  'paragraph',
  'beread_deflist',
  (state, startLine, endLine, silent) => {
    const isDefLine = (line: number): boolean => {
      if (line >= endLine || state.isEmpty(line) || state.sCount[line] - state.blkIndent >= 4) return false;
      const pos = state.bMarks[line] + state.tShift[line];
      if (pos + 2 > state.eMarks[line]) return false;
      const c1 = state.src.charCodeAt(pos + 1);
      return state.src.charCodeAt(pos) === 0x3a && (c1 === 0x20 || c1 === 0x09);
    };

    const findDefLineAfterTerm = (termLine: number): number => {
      if (termLine + 1 >= endLine) return -1;
      if (isDefLine(termLine + 1)) return termLine + 1;
      return state.isEmpty(termLine + 1) && termLine + 2 < endLine && isDefLine(termLine + 2)
        ? termLine + 2
        : -1;
    };

    if (state.isEmpty(startLine) || state.sCount[startLine] - state.blkIndent >= 4) return false;
    if (findDefLineAfterTerm(startLine) === -1) return false;
    if (silent) return true;

    const dlOpen = state.push('dl_open', 'dl', 1);
    dlOpen.block = true;
    dlOpen.map = [startLine, startLine + 1];

    const pushDefEntry = (tag: 'dt' | 'dd', content: string, fromLn: number, toLn: number) => {
      const open = state.push(`${tag}_open`, tag, 1);
      open.map = [fromLn, toLn];
      const inl = state.push('inline', '', 0);
      inl.content = content;
      inl.map = [fromLn, toLn];
      inl.children = [];
      state.push(`${tag}_close`, tag, -1);
    };

    let curTermLine = startLine;
    let curLine = startLine;
    while (curTermLine < endLine) {
      const defStart = findDefLineAfterTerm(curTermLine);
      if (defStart === -1) break;
      pushDefEntry('dt', blockLineText(state, curTermLine).trim(), curTermLine, curTermLine + 1);

      curLine = defStart;
      while (curLine < endLine && isDefLine(curLine)) {
        const ddStartLine = curLine;
        const pos = state.bMarks[curLine] + state.tShift[curLine];
        const ddLines: string[] = [state.src.slice(pos + 1, state.eMarks[curLine]).trim()];
        curLine++;
        while (curLine < endLine && !state.isEmpty(curLine) && !isDefLine(curLine) && state.sCount[curLine] - state.blkIndent >= 2) {
          ddLines.push(blockLineText(state, curLine).trim());
          curLine++;
        }
        pushDefEntry('dd', ddLines.join('\n'), ddStartLine, curLine);
        if (curLine < endLine && state.isEmpty(curLine) && curLine + 1 < endLine && isDefLine(curLine + 1)) {
          curLine++;
        }
      }

      let nextCandidate = curLine;
      if (nextCandidate < endLine && state.isEmpty(nextCandidate)) nextCandidate++;
      if (
        nextCandidate < endLine &&
        !state.isEmpty(nextCandidate) &&
        state.sCount[nextCandidate] - state.blkIndent < 4 &&
        !DEFLIST_BLOCK_OPENER_RE.test(blockLineText(state, nextCandidate).trim()) &&
        findDefLineAfterTerm(nextCandidate) !== -1
      ) {
        curTermLine = nextCandidate;
        continue;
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
  let p = idx - 1;
  while (p >= 0 && src.charCodeAt(p) === 0x5c) p--;
  return ((idx - 1 - p) & 1) === 1;
}

// Inline Obsidian comments (`%%...%%`).
markdownItInstance.inline.ruler.after('backticks', 'beread_obsidian_comment_inline', (state, silent) => {
  const { pos: start, posMax: max, src } = state;
  if (start + 3 >= max || !src.startsWith('%%', start) || hasOddLeadingBackslashes(src, start)) {
    return false;
  }
  let closeIdx = -1;
  for (let i = start + 2; i < max - 1; i++) {
    if (src.charCodeAt(i) === 0x25 && src.charCodeAt(i + 1) === 0x25 && !hasOddLeadingBackslashes(src, i)) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return false;
  if (!silent) {
    const token = state.push('beread_obsidian_comment', '', 0);
    token.markup = '%%';
    token.content = '';
  }
  state.pos = closeIdx + 2;
  return true;
});

// Obsidian-style wikilinks (`[[...]]`) and embeds (`![[...]]`).
markdownItInstance.inline.ruler.before('link', 'beread_wikilink', (state, silent) => {
  const { pos: start, posMax: max, src } = state;
  let isEmbed = false;
  let contentStart = -1;

  if (start + 4 < max && src.startsWith('![[', start)) {
    if (hasOddLeadingBackslashes(src, start)) return false;
    isEmbed = true;
    contentStart = start + 3;
  } else if (start + 3 < max && src.startsWith('[[', start)) {
    if (
      hasOddLeadingBackslashes(src, start) ||
      (start >= 2 && src.charCodeAt(start - 1) === 0x21 && hasOddLeadingBackslashes(src, start - 1))
    ) {
      return false;
    }
    contentStart = start + 2;
  } else {
    return false;
  }

  const closeIdx = src.indexOf(']]', contentStart);
  if (closeIdx === -1 || closeIdx + 2 > max) return false;
  const parsed = parseWikilinkInner(src.slice(contentStart, closeIdx), isEmbed);
  if (!parsed) return false;

  if (!silent) {
    const token = state.push('beread_wikilink', isEmbed ? 'span' : 'a', 0);
    token.markup = isEmbed ? '![[' : '[[';
    token.content = parsed.displayText;
    token.meta = parsed;
  }
  state.pos = closeIdx + 2;
  return true;
});

// Inline footnote references (`[^id]`).
markdownItInstance.inline.ruler.before('link', 'beread_footnote_ref', (state, silent) => {
  const { pos: start, posMax: max, src } = state;
  if (start + 3 >= max || src.charCodeAt(start) !== 0x5b || src.charCodeAt(start + 1) !== 0x5e) {
    return false;
  }
  let end = -1;
  for (let i = start + 2; i < max; i++) {
    const ch = src.charCodeAt(i);
    if (ch === 0x5d) {
      end = i;
      break;
    }
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x5b) return false;
  }
  if (end <= start + 2) return false;

  const label = src.slice(start + 2, end);
  const env = state.env as MarkdownRenderEnv;
  if (!env.footnotes?.defs || !hasOwn(env.footnotes.defs, label)) return false;

  if (!silent) {
    const fnState = env.footnotes;
    let entry = fnState.byLabel[label];
    if (!entry) {
      const slug = sanitizeFootnoteSlug(label);
      const orderIdx = env.footnoteOrderIndex
        ? (env.footnoteOrderIndex.get(label) ?? -1)
        : (env.footnoteOrder?.indexOf(label) ?? -1);
      entry = {
        label,
        slug,
        num: orderIdx !== -1 ? orderIdx + 1 : fnState.list.length + 1,
        refIds: [],
      };
      fnState.byLabel[label] = entry;
      fnState.list.push(entry);
    }
    const refId = footnoteRefId(entry.slug, entry.refIds.length);
    entry.refIds.push(refId);
    const token = state.push('beread_footnote_ref', 'sup', 0);
    token.meta = { label, num: entry.num, refId, targetId: `fn-${entry.slug}` };
  }
  state.pos = end + 1;
  return true;
});

// Inline highlight (`==text==`) rendering `<mark class="beread-mark">`.
markdownItInstance.inline.ruler.before('emphasis', 'beread_mark', (state, silent) => {
  const { pos: start, posMax: max, src } = state;
  if (start + 4 > max || src.charCodeAt(start) !== 0x3d || src.charCodeAt(start + 1) !== 0x3d) {
    return false;
  }
  const afterOpen = src.charCodeAt(start + 2);
  if (afterOpen === 0x3d || afterOpen === 0x20 || afterOpen === 0x09 || afterOpen === 0x0a) {
    return false;
  }

  let end = -1;
  for (let i = start + 2; i < max - 1; i++) {
    if (src.charCodeAt(i) === 0x5c) {
      i++;
      continue;
    }
    if (src.charCodeAt(i) === 0x3d && src.charCodeAt(i + 1) === 0x3d) {
      const beforeClose = src.charCodeAt(i - 1);
      const afterClose = i + 2 < max ? src.charCodeAt(i + 2) : 0;
      if (beforeClose !== 0x20 && beforeClose !== 0x09 && beforeClose !== 0x0a && afterClose !== 0x3d) {
        end = i;
        break;
      }
    }
  }
  if (end <= start + 2) return false;

  if (!silent) {
    const openToken = state.push('beread_mark_open', 'mark', 1);
    openToken.markup = '==';
    openToken.attrSet('class', 'beread-mark');
    const [oldPos, oldMax] = [state.pos, state.posMax];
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
});

// Inline math (`$...$`) and mid-line single-line `$$...$$` with currency heuristics.
markdownItInstance.inline.ruler.after('escape', 'beread_math_inline', (state, silent) => {
  const { pos: start, posMax: max, src } = state;
  if (start + 2 >= max || src.charCodeAt(start) !== 0x24) return false;
  const afterOpen = src.charCodeAt(start + 1);

  if (afterOpen === 0x24) {
    let closeDouble = -1;
    for (let i = start + 2; i < max - 1; i++) {
      const ch = src.charCodeAt(i);
      if (ch === 0x5c) { i++; continue; }
      if (ch === 0x0a || ch === 0x0d) return false;
      if (ch === 0x24 && src.charCodeAt(i + 1) === 0x24) { closeDouble = i; break; }
    }
    if (closeDouble === -1) return false;
    const inner = src.slice(start + 2, closeDouble).trim();
    if (!inner) return false;
    if (!silent) {
      const token = state.push('beread_math_inline', 'span', 0);
      token.markup = '$$';
      token.content = inner;
    }
    state.pos = closeDouble + 2;
    return true;
  }

  if (isAsciiWs(afterOpen)) return false;
  let end = -1;
  for (let i = start + 1; i < max; i++) {
    const ch = src.charCodeAt(i);
    if (ch === 0x5c) { i++; continue; }
    if (ch === 0x0a || ch === 0x0d) return false;
    if (ch === 0x24) {
      if (isAsciiWs(src.charCodeAt(i - 1))) return false;
      const afterClose = i + 1 < max ? src.charCodeAt(i + 1) : 0;
      if (afterClose >= 0x30 && afterClose <= 0x39) return false;
      end = i;
      break;
    }
  }
  if (end <= start + 1) return false;

  if (!silent) {
    const token = state.push('beread_math_inline', 'span', 0);
    token.markup = '$';
    token.content = src.slice(start + 1, end);
  }
  state.pos = end + 1;
  return true;
});

// Strip comment-only HTML blocks and Obsidian `%%...%%` comments.
markdownItInstance.core.ruler.after('inline', 'beread_strip_html_comments', (state) => {
  const tokens = state.tokens;
  let outTokens: typeof tokens | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'html_block') {
      const stripped = stripHtmlComments(token.content);
      if (!stripped.trim()) {
        outTokens ??= tokens.slice(0, i);
        continue;
      }
      token.content = stripped;
    } else if (isSimpleParagraphAt(tokens, i)) {
      const children = tokens[i + 1].children!;
      let hasObsComment = false;
      let hasVisibleContent = false;
      for (const child of children) {
        if (child.type === 'beread_obsidian_comment') {
          hasObsComment = true;
        } else if (child.type === 'html_inline') {
          child.content = stripHtmlComments(child.content);
          if (child.content.trim()) hasVisibleContent = true;
        } else if (child.type === 'text') {
          if (child.content.trim()) hasVisibleContent = true;
        } else if (child.type !== 'softbreak') {
          hasVisibleContent = true;
        }
      }
      if (hasObsComment && !hasVisibleContent) {
        outTokens ??= tokens.slice(0, i);
        i += 2;
        continue;
      }
      if (hasObsComment) {
        tokens[i + 1].children = children.filter((c) => c.type !== 'beread_obsidian_comment');
      }
    } else if (token.type === 'inline' && token.children) {
      let hasObsComment = false;
      for (const child of token.children) {
        if (child.type === 'html_inline') child.content = stripHtmlComments(child.content);
        else if (child.type === 'beread_obsidian_comment') hasObsComment = true;
      }
      if (hasObsComment) {
        token.children = token.children.filter((c) => c.type !== 'beread_obsidian_comment');
      }
    }
    outTokens?.push(token);
  }
  if (outTokens) state.tokens = outTokens;
});

function matchStandaloneEmbedChild(
  child: MarkdownToken
): { type: string; tag: string; meta: unknown } | null {
  if (child.type === 'beread_wikilink') {
    const parsed = child.meta as ParsedWikilink | undefined;
    if (!parsed?.isEmbed) return null;
    const kind = classifyMediaKind(parsed.target);
    if (isNonImageMediaKind(kind)) {
      return {
        type: 'beread_media_block',
        tag: 'figure',
        meta: {
          mediaKind: kind,
          rawTarget: parsed.target,
          altOrAlias: parsed.alias,
          heading: parsed.heading,
          isWikilink: true,
        } satisfies MediaBlockMeta,
      };
    }
    return isMediaEmbedTarget(parsed.target)
      ? null
      : { type: 'beread_embed_block', tag: 'div', meta: parsed };
  }
  if (child.type === 'image') {
    const src = child.attrGet('src') ?? '';
    const kind = classifyMediaKind(src);
    if (isNonImageMediaKind(kind)) {
      return {
        type: 'beread_media_block',
        tag: 'figure',
        meta: {
          mediaKind: kind,
          rawTarget: src,
          altOrAlias: extractInlinePlainText(child.children),
          heading: '',
          isWikilink: false,
        } satisfies MediaBlockMeta,
      };
    }
  }
  return null;
}

// Promote standalone note/media-embed paragraphs to top-level block tokens.
markdownItInstance.core.ruler.after('beread_strip_html_comments', 'beread_standalone_embed_blocks', (state) => {
  const tokens = state.tokens;
  let outTokens: typeof tokens | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (isSimpleParagraphAt(tokens, i)) {
      let promoted: { type: string; tag: string; meta: unknown } | null = null;
      let onlyPromoted = true;
      for (const child of tokens[i + 1].children!) {
        if (child.type === 'text' && !child.content.trim()) continue;
        if (promoted === null) {
          const candidate = matchStandaloneEmbedChild(child);
          if (candidate) { promoted = candidate; continue; }
        }
        onlyPromoted = false;
        break;
      }
      if (onlyPromoted && promoted) {
        outTokens ??= tokens.slice(0, i);
        const blockToken = new state.Token(promoted.type, promoted.tag, 0);
        blockToken.block = true;
        blockToken.level = token.level;
        blockToken.map = token.map;
        blockToken.meta = promoted.meta;
        outTokens.push(blockToken);
        i += 2;
        continue;
      }
    }
    outTokens?.push(token);
  }
  if (outTokens) state.tokens = outTokens;
});

const INLINE_TEXT_CONTENT_TYPES = new Set([
  'text', 'code_inline', 'beread_math_inline', 'beread_wikilink',
]);

function extractInlinePlainText(children: MarkdownToken[] | null | undefined): string {
  if (!children?.length) return '';
  let out = '';
  for (const child of children) {
    if (INLINE_TEXT_CONTENT_TYPES.has(child.type)) out += child.content;
    else if (isBreakToken(child)) out += ' ';
    else if (child.children?.length) out += extractInlinePlainText(child.children);
  }
  return out;
}

// Stamp unique CJK-safe `id` anchors on h1-h6 for `#heading` navigation.
markdownItInstance.core.ruler.after('inline', 'beread_heading_ids', (state) => {
  const nextSlug = (state.env as MarkdownRenderEnv | undefined)?.headingSlugger ?? createHeadingSlugger();
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length - 1; i++) {
    const open = tokens[i];
    if (open.type !== 'heading_open' || open.attrGet('id')) continue;
    const inlineToken = tokens[i + 1];
    open.attrSet('id', nextSlug(inlineToken?.type === 'inline' ? extractInlinePlainText(inlineToken.children) : ''));
  }
});

// Lightweight GFM task-list rendering (strictly read-only `disabled` checkboxes).
markdownItInstance.core.ruler.after('inline', 'beread_task_lists', (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length - 2; i++) {
    const [listItemOpen, paragraphOpen, inlineToken] = [tokens[i], tokens[i + 1], tokens[i + 2]];
    const firstChild = inlineToken.children?.[0];
    if (
      listItemOpen.type !== 'list_item_open' ||
      paragraphOpen.type !== 'paragraph_open' ||
      inlineToken.type !== 'inline' ||
      firstChild?.type !== 'text'
    ) {
      continue;
    }
    const match = firstChild.content.match(TASK_LIST_PREFIX_RE);
    if (!match) continue;

    const checked = match[1].toLowerCase() === 'x';
    firstChild.content = firstChild.content.slice(match[0].length);
    if (!firstChild.content && inlineToken.children!.length > 1) inlineToken.children!.shift();

    const checkboxToken = new state.Token('beread_task_checkbox', 'input', 0);
    checkboxToken.meta = { checked };
    const labelOpen = new state.Token('beread_task_label_open', 'span', 1);
    labelOpen.attrSet('class', checked ? 'beread-task-label is-checked' : 'beread-task-label');
    inlineToken.children = [
      checkboxToken,
      labelOpen,
      ...inlineToken.children!,
      new state.Token('beread_task_label_close', 'span', -1),
    ];
    listItemOpen.attrJoin('class', 'task-list-item');
    if (checked) listItemOpen.attrJoin('class', 'is-checked');
  }
});

// Single-pass O(N) annotation for foldable nested list items.
markdownItInstance.core.ruler.after('beread_task_lists', 'beread_foldable_lists', (state) => {
  const openItems: Array<{ token: MarkdownToken; level: number; inDirectList: boolean; childCount: number }> = [];
  for (const token of state.tokens) {
    const { type, level } = token;
    const parent = openItems[openItems.length - 1];
    if (type === 'bullet_list_open' || type === 'ordered_list_open') {
      if (parent && level === parent.level + 1) parent.inDirectList = true;
    } else if (type === 'bullet_list_close' || type === 'ordered_list_close') {
      if (parent && level === parent.level + 1) parent.inDirectList = false;
    } else if (type === 'list_item_open') {
      if (parent?.inDirectList && level === parent.level + 2) parent.childCount++;
      openItems.push({ token, level, inDirectList: false, childCount: 0 });
    } else if (type === 'list_item_close' && parent?.level === level) {
      openItems.pop();
      if (parent.childCount > 0) {
        parent.token.attrJoin('class', 'beread-li-foldable');
        parent.token.attrSet('data-child-count', String(parent.childCount));
      }
    }
  }
});

// Non-selectable custom bullet span for unordered list items (excluding task lists).
markdownItInstance.core.ruler.after('beread_foldable_lists', 'beread_ul_bullets', (state) => {
  const tokens = state.tokens;
  const listStack: Array<'ul' | 'ol'> = [];
  let outTokens: typeof tokens | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    outTokens?.push(token);
    if (token.type === 'bullet_list_open') listStack.push('ul');
    else if (token.type === 'ordered_list_open') listStack.push('ol');
    else if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') listStack.pop();
    else if (token.type === 'list_item_open' && listStack[listStack.length - 1] === 'ul') {
      const classes = (token.attrGet('class') ?? '').split(WHITESPACE_SPLIT_RE);
      if (classes.includes('task-list-item') || classes.includes('beread-li-custom-bullet')) continue;
      token.attrJoin('class', 'beread-li-custom-bullet');
      const bulletToken = new state.Token('beread_li_bullet', 'span', 0);
      bulletToken.level = token.level + 1;
      outTokens ??= tokens.slice(0, i + 1);
      outTokens.push(bulletToken);
    }
  }
  if (outTokens) state.tokens = outTokens;
});

type TokenCtor = new (type: string, tag: string, nesting: -1 | 0 | 1) => MarkdownToken;

function hasVisibleInlineContent(children: MarkdownToken[]): boolean {
  return children.some((ch) =>
    ch.type === 'text' ? ch.content.trim().length > 0 : !isBreakToken(ch)
  );
}

function splitBlockquoteParagraphTokens(
  tokens: MarkdownToken[],
  Token: TokenCtor,
  findSplitIndices: (children: MarkdownToken[]) => number[],
  skipEmptySegments: boolean
): MarkdownToken[] | null {
  if (!tokens.some((t) => t.type === 'blockquote_open')) return null;

  const quoteLevels: number[] = [];
  let outTokens: MarkdownToken[] | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'blockquote_open') {
      quoteLevels.push(token.level);
      outTokens?.push(token);
      continue;
    }
    if (token.type === 'blockquote_close') {
      quoteLevels.pop();
      outTokens?.push(token);
      continue;
    }

    const topQuoteLevel = quoteLevels[quoteLevels.length - 1] ?? -1;
    if (
      topQuoteLevel !== -1 &&
      token.level === topQuoteLevel + 1 &&
      isSimpleParagraphAt(tokens, i) &&
      tokens[i + 1].children!.length > 1
    ) {
      const inlineToken = tokens[i + 1];
      const children = inlineToken.children!;
      const splitIndices = findSplitIndices(children);
      if (splitIndices.length > 0) {
        outTokens ??= tokens.slice(0, i);
        const origMap = token.map;
        let segStartChild = 0;
        let curStartLine = origMap ? origMap[0] : -1;

        for (let s = 0; s <= splitIndices.length; s++) {
          const cutIdx = s < splitIndices.length ? splitIndices[s] : children.length;
          const segChildren = children.slice(segStartChild, cutIdx);
          let lineCount = 1;
          for (const c of segChildren) {
            if (isBreakToken(c)) lineCount++;
          }
          const segEndLine =
            s === splitIndices.length
              ? (origMap ? origMap[1] : -1)
              : curStartLine !== -1
                ? curStartLine + lineCount
                : -1;

          if (!skipEmptySegments || hasVisibleInlineContent(segChildren)) {
            const pOpen = new Token('paragraph_open', 'p', 1);
            pOpen.block = true;
            pOpen.level = token.level;
            const inl = new Token('inline', '', 0);
            inl.level = inlineToken.level;
            inl.children = segChildren;
            inl.content = extractInlinePlainText(segChildren);
            if (curStartLine !== -1 && segEndLine !== -1) {
              pOpen.map = [curStartLine, segEndLine];
              inl.map = [curStartLine, segEndLine];
            }
            const pClose = new Token('paragraph_close', 'p', -1);
            pClose.block = true;
            pClose.level = token.level;
            outTokens.push(pOpen, inl, pClose);
          }

          segStartChild = cutIdx + 1;
          if (curStartLine !== -1) curStartLine = segEndLine;
        }
        i += 2;
        continue;
      }
    }
    outTokens?.push(token);
  }

  return outTokens;
}

function splitAdjacentCalloutsInTokens(state: { tokens: MarkdownToken[]; Token: TokenCtor }): void {
  const initialTokens = state.tokens;
  if (!initialTokens.some((t) => t.type === 'blockquote_open')) return;

  // Phase 1: Split blockquote paragraphs when a line after break starts with `[!TYPE]`.
  const splitParaTokens = splitBlockquoteParagraphTokens(
    initialTokens,
    state.Token,
    (children) => {
      const splitIndices: number[] = [];
      for (let j = 0; j < children.length - 1; j++) {
        if (isBreakToken(children[j]) && children[j + 1].type === 'text' && CALLOUT_HEADER_RE.test(children[j + 1].content)) {
          splitIndices.push(j);
        }
      }
      return splitIndices;
    },
    false
  );

  // Phase 2: Split blockquote whenever a subsequent direct-child paragraph starts with `[!TYPE]`.
  const phase1Tokens = splitParaTokens ?? initialTokens;
  const quoteStack: Array<{ openToken: MarkdownToken; origEndLine: number; hasDirectChild: boolean }> = [];
  let splitQuoteTokens: MarkdownToken[] | null = null;

  for (let i = 0; i < phase1Tokens.length; i++) {
    const token = phase1Tokens[i];
    if (token.type === 'blockquote_open') {
      quoteStack.push({ openToken: token, origEndLine: token.map ? token.map[1] : -1, hasDirectChild: false });
      splitQuoteTokens?.push(token);
      continue;
    }
    if (token.type === 'blockquote_close') {
      quoteStack.pop();
      splitQuoteTokens?.push(token);
      continue;
    }

    const top = quoteStack[quoteStack.length - 1];
    if (top && token.level === top.openToken.level + 1) {
      const firstChild = i + 2 < phase1Tokens.length && phase1Tokens[i + 1].type === 'inline'
        ? phase1Tokens[i + 1].children?.[0]
        : undefined;
      if (
        top.hasDirectChild &&
        token.type === 'paragraph_open' &&
        firstChild?.type === 'text' &&
        CALLOUT_HEADER_RE.test(firstChild.content)
      ) {
        splitQuoteTokens ??= phase1Tokens.slice(0, i);
        const splitLine = token.map ? token.map[0] : -1;
        if (top.openToken.map && splitLine !== -1) top.openToken.map = [top.openToken.map[0], splitLine];

        const closeTok = new state.Token('blockquote_close', 'blockquote', -1);
        closeTok.block = true;
        closeTok.level = top.openToken.level;
        closeTok.markup = '>';
        const newOpen = new state.Token('blockquote_open', 'blockquote', 1);
        newOpen.block = true;
        newOpen.level = top.openToken.level;
        newOpen.markup = '>';
        if (splitLine !== -1 && top.origEndLine !== -1) newOpen.map = [splitLine, top.origEndLine];

        splitQuoteTokens.push(closeTok, newOpen, token);
        top.openToken = newOpen;
        top.hasDirectChild = true;
        continue;
      }
      if (token.nesting >= 0) top.hasDirectChild = true;
    }
    splitQuoteTokens?.push(token);
  }

  if (splitQuoteTokens) state.tokens = splitQuoteTokens;
  else if (splitParaTokens) state.tokens = splitParaTokens;
}

// Full GFM/Obsidian callouts with custom titles and foldable (`+` / `-`) headers.
markdownItInstance.core.ruler.after('inline', 'beread_callouts', (state) => {
  splitAdjacentCalloutsInTokens(state);
  const tokens = state.tokens;
  let outTokens: typeof tokens | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const quoteOpen = tokens[i];
    outTokens?.push(quoteOpen);
    if (i >= tokens.length - 2 || quoteOpen.type !== 'blockquote_open') continue;

    const [paragraphOpen, inlineToken] = [tokens[i + 1], tokens[i + 2]];
    const firstChild = inlineToken.children?.[0];
    if (paragraphOpen.type !== 'paragraph_open' || inlineToken.type !== 'inline' || firstChild?.type !== 'text') {
      continue;
    }

    const match = firstChild.content.match(CALLOUT_HEADER_RE);
    if (!match) continue;
    const kind = match[1].toLowerCase();
    const foldMarker = match[2];
    const meta = CALLOUT_TYPES[kind];
    if (!meta) continue;

    firstChild.content = firstChild.content.slice(match[0].length);
    const children = inlineToken.children!;
    const breakIdx = children.findIndex(isBreakToken);
    const customTitle = extractInlinePlainText(breakIdx === -1 ? children : children.slice(0, breakIdx)).trim();
    const isDefaultTitle = customTitle.length === 0;

    if (breakIdx === -1) {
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
      quoteOpen.attrSet('data-callout-collapsed', foldMarker === '-' ? 'true' : 'false');
    }

    const titleToken = new state.Token('beread_callout_title', 'div', 0);
    titleToken.level = quoteOpen.level + 1;
    titleToken.meta = {
      kind,
      calloutType: kind,
      tone: meta.tone,
      label: isDefaultTitle ? meta.label : customTitle,
      isDefaultTitle,
      foldable,
    };

    outTokens ??= tokens.slice(0, i + 1);
    outTokens.push(titleToken);
    if (inlineToken.children.length === 0 && tokens[i + 3]?.type === 'paragraph_close') i += 3;
  }

  if (outTokens) state.tokens = outTokens;
});

// Split consecutive `>` lines inside plain blockquotes and callout bodies into `<p>` tokens.
markdownItInstance.core.ruler.after('beread_callouts', 'beread_blockquote_paragraphs', (state) => {
  const outTokens = splitBlockquoteParagraphTokens(
    state.tokens,
    state.Token,
    (children) => {
      const splitIndices: number[] = [];
      let inlineDepth = 0;
      for (let j = 0; j < children.length; j++) {
        const ch = children[j];
        if (inlineDepth === 0 && ch.type === 'softbreak') splitIndices.push(j);
        else if (ch.nesting !== 0) inlineDepth = Math.max(0, inlineDepth + ch.nesting);
      }
      return splitIndices;
    },
    true
  );
  if (outTokens) state.tokens = outTokens;
});

const RESET_PREV_CHAR_TYPES = new Set([
  'softbreak', 'hardbreak', 'beread_task_label_open', 'beread_inline_field_open',
]);
const TRANSPARENT_OPEN_TYPES = new Set([
  'strong_open', 'em_open', 's_open', 'beread_mark_open',
]);
const TRANSPARENT_CLOSE_TYPES = new Set([
  'strong_close', 'em_close', 's_close', 'beread_mark_close', 'beread_task_label_close', 'beread_inline_field_close',
]);

// Parse hierarchical/priority Obsidian `#tags` and inline Dataview fields.
markdownItInstance.core.ruler.after('linkify', 'beread_tags_and_inline_fields', (state) => {
  const makeTextToken = (content: string): MarkdownToken => {
    const t = new state.Token('text', '', 0);
    t.content = content;
    return t;
  };

  const transformLineLeadingFields = (children: MarkdownToken[]): MarkdownToken[] => {
    if (
      children.length >= 3 &&
      children[0].type === 'beread_task_checkbox' &&
      children[1].type === 'beread_task_label_open' &&
      children[children.length - 1].type === 'beread_task_label_close'
    ) {
      return [children[0], children[1], ...transformLineLeadingFields(children.slice(2, -1)), children[children.length - 1]];
    }

    const out: MarkdownToken[] = [];
    const processLineSegment = (seg: MarkdownToken[]): void => {
      if (seg.length === 0) return;
      if (seg[0].type === 'text') {
        const match = seg[0].content.match(LINE_INLINE_FIELD_RE);
        if (match && isValidInlineFieldKey(match[2]) && (match[3].trim().length > 0 || seg.length > 1)) {
          if (match[1]) out.push(makeTextToken(match[1]));
          const openToken = new state.Token('beread_inline_field_open', 'span', 1);
          openToken.meta = { key: match[2].trim() };
          out.push(openToken);
          if (match[3]) out.push(makeTextToken(match[3]));
          for (let k = 1; k < seg.length; k++) out.push(seg[k]);
          out.push(new state.Token('beread_inline_field_close', 'span', -1));
          return;
        }
      }
      out.push(...seg);
    };

    let lineStart = 0;
    for (let i = 0; i < children.length; i++) {
      if (isBreakToken(children[i])) {
        processLineSegment(children.slice(lineStart, i));
        out.push(children[i]);
        lineStart = i + 1;
      }
    }
    processLineSegment(children.slice(lineStart));
    return out;
  };

  const transformInlineTextTokens = (children: MarkdownToken[]): MarkdownToken[] => {
    const out: MarkdownToken[] = [];
    let linkDepth = 0;
    let prevChar = '';
    let changed = false;

    for (const child of children) {
      const type = child.type;
      if (type === 'link_open' || type === 'link_close') {
        linkDepth = type === 'link_open' ? linkDepth + 1 : Math.max(0, linkDepth - 1);
        prevChar = 'a';
        out.push(child);
        continue;
      }
      if (RESET_PREV_CHAR_TYPES.has(type)) {
        prevChar = '';
        out.push(child);
        continue;
      }
      if (TRANSPARENT_OPEN_TYPES.has(type)) {
        out.push(child);
        continue;
      }
      if (type !== 'text' || linkDepth > 0) {
        if (type === 'text_special') {
          prevChar = child.content ? child.content[child.content.length - 1] : 'a';
        } else if (!TRANSPARENT_CLOSE_TYPES.has(type)) {
          prevChar = 'a';
        }
        out.push(child);
        continue;
      }

      const text = child.content;
      if (!text.includes('#') && !text.includes('::')) {
        if (text.length > 0) prevChar = text[text.length - 1];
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
        out.push(makeTextToken(slice));
        curPrev = slice[slice.length - 1];
      };

      while (pos < text.length) {
        const ch = text[pos];
        if (ch === '[' || ch === '(') {
          const fieldRe = ch === '[' ? BRACKET_INLINE_FIELD_RE : PAREN_INLINE_FIELD_RE;
          fieldRe.lastIndex = pos;
          const fieldMatch = fieldRe.exec(text);
          const value = fieldMatch?.[2].trim() ?? '';
          if (fieldMatch && isValidInlineFieldKey(fieldMatch[1]) && value) {
            flushText(pos);
            const fieldToken = new state.Token('beread_inline_field', 'span', 0);
            fieldToken.content = fieldMatch[0];
            fieldToken.meta = { key: fieldMatch[1].trim(), value };
            out.push(fieldToken);
            pos += fieldMatch[0].length;
            flushStart = pos;
            curPrev = ch === '[' ? ']' : ')';
            localChanged = true;
            continue;
          }
        }

        if (ch === '#' && (curPrev === '' || TAG_PRECEDING_RE.test(curPrev))) {
          TAG_BODY_RE.lastIndex = pos + 1;
          const tagMatch = TAG_BODY_RE.exec(text);
          if (tagMatch) {
            const tagBody = tagMatch[1];
            const endPos = pos + 1 + tagBody.length;
            const afterChar = endPos < text.length ? text[endPos] : '';
            if (TAG_HAS_NON_DIGIT_RE.test(tagBody) && afterChar !== '/' && afterChar !== '#') {
              flushText(pos);
              const tagToken = new state.Token('beread_tag', 'span', 0);
              tagToken.content = `#${tagBody}`;
              tagToken.meta = { tag: tagBody, priority: TAG_PRIORITY_RE.test(tagBody) ? tagBody.toLowerCase() : '' };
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

  let headingDepth = 0;
  for (const token of state.tokens) {
    if (token.type === 'heading_open') headingDepth++;
    else if (token.type === 'heading_close') headingDepth = Math.max(0, headingDepth - 1);
    else if (headingDepth === 0 && token.type === 'inline' && token.children) {
      token.children = transformInlineTextTokens(transformLineLeadingFields(token.children));
    }
  }
});

// Convert local `file:///` and relative Markdown links in AI prose into safe interactive file chips.
markdownItInstance.core.ruler.after('beread_tags_and_inline_fields', 'beread_ai_file_links', (state) => {
  if (!(state.env as MarkdownRenderEnv | undefined)?.enableAiFileLinks) return;

  for (const token of state.tokens) {
    if (token.type !== 'inline' || !token.children?.length) continue;
    const children = token.children;
    let changed = false;
    const out: MarkdownToken[] = [];

    for (let j = 0; j < children.length; j++) {
      const child = children[j];
      const href = child.type === 'link_open' ? (child.attrGet('href') ?? '') : '';
      if (!href || (!isSafeLocalFileUrl(href) && !isRelativeMarkdownLink(href))) {
        out.push(child);
        continue;
      }

      let depth = 1;
      let closeIdx = -1;
      let textParts = '';
      for (let k = j + 1; k < children.length; k++) {
        const inner = children[k];
        if (inner.type === 'link_open') depth++;
        else if (inner.type === 'link_close') {
          if (--depth === 0) { closeIdx = k; break; }
        } else if (inner.type === 'text' || inner.type === 'code_inline') textParts += inner.content;
        else if (isBreakToken(inner)) textParts += ' ';
      }

      const meta = closeIdx !== -1 ? buildAiFileChipMeta(href, textParts) : null;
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
    if (changed) token.children = out;
  }
});

interface FootnoteTailEntry { label: string; slug: string; refIds: readonly string[]; }

function appendFootnoteSectionTokens(
  state: { md: MarkdownIt; tokens: MarkdownToken[]; Token: TokenCtor },
  defs: Record<string, FootnoteDef>,
  entries: readonly FootnoteTailEntry[],
  env: MarkdownRenderEnv
): void {
  const validEntries = entries.filter((entry) => hasOwn(defs, entry.label));
  if (validEntries.length === 0) return;

  const openSection = new state.Token('beread_footnotes_open', 'section', 1);
  openSection.level = 0;
  state.tokens.push(openSection);

  for (const entry of validEntries) {
    const itemOpen = new state.Token('beread_footnote_item_open', 'li', 1);
    itemOpen.level = 1;
    itemOpen.meta = { targetId: `fn-${entry.slug}` };
    state.tokens.push(itemOpen);

    const def = defs[entry.label];
    const innerTokens = def.content
      ? state.md.parse(def.content, {
          resolveAssetUrl: env.resolveAssetUrl,
          resolveWikilinkAsset: env.resolveWikilinkAsset,
          deferCodeHighlight: env.deferCodeHighlight,
          isNoteResolved: env.isNoteResolved,
          enableAiFileLinks: env.enableAiFileLinks,
          references: env.references,
          isFootnoteContent: true,
        } satisfies MarkdownRenderEnv)
      : [];
    for (const t of innerTokens) t.level += 2;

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

markdownItInstance.core.ruler.after('beread_ai_file_links', 'beread_footnote_tail', (state) => {
  const env = state.env as MarkdownRenderEnv;
  if (env.isFootnoteContent || env.omitFootnoteTail || !env.footnotes?.list.length) return;
  appendFootnoteSectionTokens(state, env.footnotes.defs, env.footnotes.list, env);
});

export function stripLeadingFrontmatter(markdown: string): string {
  return stripLeadingFrontmatterBlock(markdown);
}

type MarkdownToken = ReturnType<MarkdownIt['parse']>[number];
interface PreparedMarkdownTokens { tokens: MarkdownToken[]; env: MarkdownRenderEnv; }
interface TokenChunkSlice { start: number; end: number; blockCount: number; }

const DEFAULT_MAX_BLOCKS_PER_CHUNK = 25;

export function hasRawHtmlOrUnsafeUrl(tokens: readonly MarkdownToken[]): boolean {
  for (const token of tokens) {
    const type = token.type;
    if (type === 'html_block' || type === 'html_inline') return true;
    if (type === 'link_open') {
      const href = token.attrGet('href');
      if (!href || !isSafeMarkdownUrl(href, false)) return true;
    } else if (type === 'image') {
      const src = token.attrGet('src');
      if (!src || !isSafeMediaSrcUrl(src, true)) return true;
    } else if (type === 'beread_wikilink') {
      const parsed = token.meta as ParsedWikilink | undefined;
      if (parsed?.isEmbed && classifyMediaKind(parsed.target) !== null && !isSafeMediaSrcUrl(parsed.target, true)) {
        return true;
      }
    } else if (type === 'beread_media_block') {
      const meta = token.meta as MediaBlockMeta | undefined;
      if (!meta || !isSafeMediaSrcUrl(meta.rawTarget, false)) return true;
    }

    if (token.attrs) {
      for (const [rawName, attrVal] of token.attrs) {
        const attrName = rawName.toLowerCase();
        if (attrName.startsWith('on') || (attrName === 'style' && !SAFE_TABLE_ALIGN_STYLE_RE.test(attrVal))) {
          return true;
        }
      }
    }
    if (token.children?.length && hasRawHtmlOrUnsafeUrl(token.children)) return true;
  }
  return false;
}

const TRUSTED_PDF_SLOT_RE = /<div\b[^>]*\bdata-media-slot="([^"]+)"[^>]*>\s*<\/div>/gi;

function restoreTrustedPdfSlots(
  html: string,
  slots: ReadonlyArray<{ slotId: string; html: string }> | undefined
): string {
  if (!slots?.length) return html;
  const slotMap = new Map<string, string>(slots.map((s): [string, string] => [s.slotId, s.html]));
  return html.replace(TRUSTED_PDF_SLOT_RE, (full, slotId: string) => {
    const replacement = slotMap.get(slotId);
    if (replacement === undefined) return full;
    slotMap.delete(slotId);
    return replacement;
  });
}

function renderAndSanitizeTokens(tokens: MarkdownToken[], env: MarkdownRenderEnv): string {
  const renderSanitized = (rawHtml: string): string => {
    const slots = env.trustedPdfSlots;
    env.usePdfSlots = false;
    env.trustedPdfSlots = undefined;
    return restoreTrustedPdfSlots(sanitizeMarkdownHtml(rawHtml), slots);
  };

  const needsSanitizeBeforeRender = hasRawHtmlOrUnsafeUrl(tokens);
  env.hasUnsafeRenderedAttr = false;
  env.usePdfSlots = needsSanitizeBeforeRender;
  env.trustedPdfSlots = needsSanitizeBeforeRender ? [] : undefined;

  let rawHtml = markdownItInstance.renderer.render(tokens, markdownItInstance.options, env);
  if (needsSanitizeBeforeRender) return renderSanitized(rawHtml);

  if (env.hasUnsafeRenderedAttr) {
    env.hasUnsafeRenderedAttr = false;
    env.usePdfSlots = true;
    env.trustedPdfSlots = [];
    rawHtml = markdownItInstance.renderer.render(tokens, markdownItInstance.options, env);
    return renderSanitized(rawHtml);
  }
  return rawHtml;
}

const CANDIDATE_LINK_REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:/m;
const CANDIDATE_FOOTNOTE_DEF_RE = /^ {0,3}\[\^[^\]\s]+\]:/m;

function stripFrontmatterAndBom(
  markdown: string,
  stripFrontmatter: boolean
): { text: string; lineOffset: number } {
  let text = markdown;
  let lineOffset = 0;
  if (stripFrontmatter) {
    const stripped = stripLeadingFrontmatterBlock(markdown);
    if (stripped.length !== markdown.length) {
      const consumedLen = markdown.length - stripped.length;
      text = stripped;
      for (let i = 0; i < consumedLen; i++) {
        if (markdown.charCodeAt(i) === 10) lineOffset++;
      }
    }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, lineOffset };
}

function parseMarkdownBlockDefs<T extends Record<string, unknown>>(
  markdown: string,
  candidateRe: RegExp,
  pick: (env: MarkdownRenderEnv) => T | undefined,
  options?: { stripFrontmatter?: boolean }
): T | undefined {
  if (!markdown || !candidateRe.test(markdown)) return undefined;
  const { text: cleaned } = stripFrontmatterAndBom(markdown, options?.stripFrontmatter !== false);
  if (!candidateRe.test(cleaned)) return undefined;

  const env: MarkdownRenderEnv = {};
  markdownItInstance.block.parse(cleaned.replace(CRLF_RE, '\n').replace(/\0/g, '\ufffd'), markdownItInstance, env, []);
  const result = pick(env);
  return result && Object.keys(result).length > 0 ? result : undefined;
}

export function extractMarkdownFootnotes(
  markdown: string,
  options?: { stripFrontmatter?: boolean }
): MarkdownFootnoteMap | undefined {
  return parseMarkdownBlockDefs(markdown, CANDIDATE_FOOTNOTE_DEF_RE, (env) => env.footnotes?.defs, options);
}

export function extractMarkdownReferences(
  markdown: string,
  options?: { stripFrontmatter?: boolean }
): MarkdownReferenceMap | undefined {
  return parseMarkdownBlockDefs(markdown, CANDIDATE_LINK_REF_DEF_RE, (env) => env.references, options);
}

function createMarkdownRenderEnv(options?: RenderMarkdownProseOptions): MarkdownRenderEnv {
  let footnoteOrderIndex: Map<string, number> | undefined;
  if (options?.footnoteOrder?.length) {
    footnoteOrderIndex = new Map<string, number>();
    for (let i = 0; i < options.footnoteOrder.length; i++) {
      if (!footnoteOrderIndex.has(options.footnoteOrder[i])) {
        footnoteOrderIndex.set(options.footnoteOrder[i], i);
      }
    }
  }

  return {
    resolveAssetUrl: options?.resolveAssetUrl,
    resolveWikilinkAsset: options?.resolveWikilinkAsset,
    headingSlugger: options?.headingSlugger,
    deferCodeHighlight: options?.deferCodeHighlight,
    isNoteResolved: options?.isNoteResolved,
    enableAiFileLinks: options?.enableAiFileLinks,
    omitFootnoteTail: options?.omitFootnoteTail,
    footnoteOrder: options?.footnoteOrder,
    footnoteOrderIndex,
    ...(options?.initialReferences ? { references: { ...options.initialReferences } } : {}),
    ...(options?.initialFootnotes
      ? { footnotes: { defs: { ...options.initialFootnotes }, list: [], byLabel: {} } }
      : {}),
  };
}

export function collectMarkdownFootnoteRefs(
  markdown: string,
  footnotes: MarkdownFootnoteMap,
  options?: { stripFrontmatter?: boolean }
): Map<string, number> {
  if (!markdown || !markdown.includes('[^') || !footnotes || Object.keys(footnotes).length === 0) {
    return new Map();
  }
  const prepared = prepareMarkdownTokens(markdown, {
    initialFootnotes: footnotes,
    omitFootnoteTail: true,
    stripFrontmatter: options?.stripFrontmatter,
  });
  const refs = new Map<string, number>();
  for (const entry of prepared?.env.footnotes?.list ?? []) {
    if (hasOwn(footnotes, entry.label)) refs.set(entry.label, entry.refIds.length);
  }
  return refs;
}

export function renderMarkdownFootnoteSection(
  footnotes: MarkdownFootnoteMap,
  refs: ReadonlyMap<string, number>,
  options?: RenderMarkdownProseOptions
): string {
  const entries: FootnoteTailEntry[] = [];
  for (const [label, count] of refs) {
    if (!footnotes || !hasOwn(footnotes, label)) continue;
    const slug = sanitizeFootnoteSlug(label);
    entries.push({
      label,
      slug,
      refIds: Array.from({ length: Math.max(1, count) }, (_, i) => footnoteRefId(slug, i)),
    });
  }
  if (entries.length === 0) return '';

  const env = createMarkdownRenderEnv(options);
  const coreState = new markdownItInstance.core.State('', markdownItInstance, env);
  appendFootnoteSectionTokens(coreState, footnotes, entries, env);
  return coreState.tokens.length ? renderAndSanitizeTokens(coreState.tokens, env) : '';
}

function skipLineBreak(source: string, idx: number, limit: number): number {
  if (idx < limit && source.charCodeAt(idx) === 0x0d /* \r */) {
    return idx + 1 < limit && source.charCodeAt(idx + 1) === 0x0a /* \n */ ? idx + 2 : idx + 1;
  }
  if (idx < limit && source.charCodeAt(idx) === 0x0a /* \n */) {
    return idx + 1;
  }
  return idx;
}

function isFollowedByBlankLine(source: string, lineBreakIdx: number, limit: number): boolean {
  let k = skipLineBreak(source, lineBreakIdx, limit);
  while (k < limit && (source.charCodeAt(k) === 0x20 || source.charCodeAt(k) === 0x09)) {
    k++;
  }
  if (k >= limit) return false;
  const ch = source.charCodeAt(k);
  return ch === 0x0a || ch === 0x0d;
}

function matchFenceOpenerAt(
  source: string,
  lineStart: number,
  limit: number
): { char: string; len: number; nextLineStart: number } | null {
  let lineEnd = lineStart;
  while (lineEnd < limit) {
    const ch = source.charCodeAt(lineEnd);
    if (ch === 0x0a || ch === 0x0d) break;
    lineEnd++;
  }
  const line = source.slice(lineStart, lineEnd);
  const match = FENCE_LINE_PREFIX_RE.exec(line);
  if (!match) return null;
  const marker = match[1];
  if (marker[0] === '`' && line.slice(match[0].length).includes('`')) return null;
  return {
    char: marker[0],
    len: marker.length,
    nextLineStart: skipLineBreak(source, lineEnd, limit),
  };
}

function findInlineCodeSpanEnd(source: string, start: number, limit: number): number {
  let tickEnd = start;
  while (tickEnd < limit && source.charCodeAt(tickEnd) === 0x60 /* ` */) {
    tickEnd++;
  }
  const tickLen = tickEnd - start;
  let j = tickEnd;
  while (j < limit) {
    const ch = source.charCodeAt(j);
    if (ch === 0x0a || ch === 0x0d) {
      if (isFollowedByBlankLine(source, j, limit)) return -1;
      const nextLine = skipLineBreak(source, j, limit);
      if (matchFenceOpenerAt(source, nextLine, limit)) return -1;
      j = nextLine;
      continue;
    }
    if (ch === 0x60 /* ` */) {
      let runEnd = j;
      while (runEnd < limit && source.charCodeAt(runEnd) === 0x60) runEnd++;
      if (runEnd - j === tickLen) return runEnd;
      j = runEnd;
      continue;
    }
    j++;
  }
  return -1;
}

function splitOptionalLinkTitle(trimmed: string): { dest: string; titleSuffix: string } {
  const len = trimmed.length;
  if (len < 4) return { dest: trimmed, titleSuffix: '' };
  const quote = trimmed.charCodeAt(len - 1);
  if (
    (quote !== 0x22 /* " */ && quote !== 0x27 /* ' */) ||
    hasOddLeadingBackslashes(trimmed, len - 1)
  ) {
    return { dest: trimmed, titleSuffix: '' };
  }
  for (let q = len - 2; q >= 1; q--) {
    if (trimmed.charCodeAt(q) === quote && !hasOddLeadingBackslashes(trimmed, q)) {
      const prev = trimmed.charCodeAt(q - 1);
      if (prev === 0x20 || prev === 0x09) {
        let wsStart = q - 1;
        while (
          wsStart > 0 &&
          (trimmed.charCodeAt(wsStart - 1) === 0x20 || trimmed.charCodeAt(wsStart - 1) === 0x09)
        ) {
          wsStart--;
        }
        if (wsStart > 0) {
          return {
            dest: trimmed.slice(0, wsStart),
            titleSuffix: trimmed.slice(wsStart),
          };
        }
      }
      break;
    }
  }
  return { dest: trimmed, titleSuffix: '' };
}

function isNormalizableAiFileDestination(dest: string): boolean {
  if (!dest.includes(' ') || CONTROL_CHAR_RE.test(dest)) return false;
  return isSafeLocalFileUrl(dest) || isRelativeMarkdownLink(dest);
}

const BLANK_LINE_RE = /^[ \t]*$/;
const LIST_ITEM_PREFIX_RE = /^([ \t]*)(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_LINE_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function measureColumnWidth(text: string): number {
  let cols = 0;
  for (let idx = 0; idx < text.length; idx++) {
    const ch = text.charCodeAt(idx);
    if (ch === 0x09 /* \t */) {
      cols += 4 - (cols % 4);
    } else {
      cols += 1;
    }
  }
  return cols;
}

function measureLeadingIndentCols(line: string): number {
  let cols = 0;
  for (let idx = 0; idx < line.length; idx++) {
    const ch = line.charCodeAt(idx);
    if (ch === 0x20 /* space */) {
      cols += 1;
    } else if (ch === 0x09 /* tab */) {
      cols += 4 - (cols % 4);
    } else {
      break;
    }
  }
  return cols;
}

/**
 * Encodes literal ASCII spaces inside local `file:///` and relative Markdown
 * link destinations (outside fenced code blocks, indented code blocks, and
 * inline code spans) so CommonMark/markdown-it parses them as links instead
 * of raw literal text.
 */
export function normalizeAiFileLinkDestinations(source: string): string {
  if (!source || !source.includes('](') || !source.includes(' ')) return source;

  const len = source.length;
  let out = '';
  let lastCopied = 0;
  let i = 0;
  let atLineStart = true;
  let fenceChar = '';
  let fenceLen = 0;
  let canStartIndentedCode = true;
  let inIndentedCode = false;
  let listContentCol = 0;

  while (i < len) {
    if (atLineStart) {
      let lineEnd = i;
      while (lineEnd < len) {
        const c = source.charCodeAt(lineEnd);
        if (c === 0x0a || c === 0x0d) break;
        lineEnd++;
      }
      const line = source.slice(i, lineEnd);

      if (fenceChar) {
        const closeMatch = FENCE_CLOSE_LINE_RE.exec(line);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          fenceChar = '';
          fenceLen = 0;
          canStartIndentedCode = true;
        }
        i = skipLineBreak(source, lineEnd, len);
        atLineStart = true;
        continue;
      }

      if (BLANK_LINE_RE.test(line)) {
        canStartIndentedCode = true;
        i = skipLineBreak(source, lineEnd, len);
        atLineStart = true;
        continue;
      }

      const opener = matchFenceOpenerAt(source, i, len);
      if (opener) {
        fenceChar = opener.char;
        fenceLen = opener.len;
        inIndentedCode = false;
        canStartIndentedCode = false;
        i = opener.nextLineStart;
        atLineStart = true;
        continue;
      }

      const indentCols = measureLeadingIndentCols(line);
      if ((canStartIndentedCode || inIndentedCode) && indentCols >= listContentCol + 4) {
        inIndentedCode = true;
        canStartIndentedCode = false;
        i = skipLineBreak(source, lineEnd, len);
        atLineStart = true;
        continue;
      }

      inIndentedCode = false;
      if (indentCols < listContentCol) {
        listContentCol = 0;
      }
      const listMatch = LIST_ITEM_PREFIX_RE.exec(line);
      if (listMatch) {
        listContentCol = measureColumnWidth(listMatch[0]);
        canStartIndentedCode = false;
      } else if (ATX_HEADING_LINE_RE.test(line) || THEMATIC_BREAK_LINE_RE.test(line)) {
        canStartIndentedCode = true;
      } else {
        canStartIndentedCode = false;
      }
      atLineStart = false;
    }

    const ch = source.charCodeAt(i);
    if (ch === 0x0a || ch === 0x0d) {
      i = skipLineBreak(source, i, len);
      atLineStart = true;
      continue;
    }

    if (ch === 0x60 /* ` */ && !hasOddLeadingBackslashes(source, i)) {
      const codeEnd = findInlineCodeSpanEnd(source, i, len);
      if (codeEnd !== -1) {
        i = codeEnd;
      } else {
        while (i < len && source.charCodeAt(i) === 0x60) i++;
      }
      continue;
    }

    if (
      ch === 0x5b /* [ */ &&
      !hasOddLeadingBackslashes(source, i) &&
      !(i > 0 && source.charCodeAt(i - 1) === 0x21 /* ! */ && !hasOddLeadingBackslashes(source, i - 1))
    ) {
      let j = i + 1;
      let bracketDepth = 1;
      let closeBracket = -1;
      while (j < len) {
        const c = source.charCodeAt(j);
        if (c === 0x0a || c === 0x0d) {
          if (isFollowedByBlankLine(source, j, len)) break;
          const nextLine = skipLineBreak(source, j, len);
          if (matchFenceOpenerAt(source, nextLine, len)) break;
          j = nextLine;
          continue;
        }
        if (c === 0x5c /* \ */) {
          if (j + 1 < len && source.charCodeAt(j + 1) !== 0x0a && source.charCodeAt(j + 1) !== 0x0d) {
            j += 2;
            continue;
          }
          j++;
          continue;
        }
        if (c === 0x60 /* ` */) {
          const codeEnd = findInlineCodeSpanEnd(source, j, len);
          if (codeEnd !== -1) {
            j = codeEnd;
          } else {
            while (j < len && source.charCodeAt(j) === 0x60) j++;
          }
          continue;
        }
        if (c === 0x5b /* [ */) {
          bracketDepth++;
        } else if (c === 0x5d /* ] */) {
          if (--bracketDepth === 0) {
            closeBracket = j;
            break;
          }
        }
        j++;
      }

      if (closeBracket !== -1 && closeBracket + 1 < len && source.charCodeAt(closeBracket + 1) === 0x28 /* ( */) {
        const parenOpen = closeBracket + 1;
        let firstNonSpace = parenOpen + 1;
        while (
          firstNonSpace < len &&
          (source.charCodeAt(firstNonSpace) === 0x20 || source.charCodeAt(firstNonSpace) === 0x09)
        ) {
          firstNonSpace++;
        }

        if (
          firstNonSpace < len &&
          source.charCodeAt(firstNonSpace) !== 0x3c /* < */ &&
          source.charCodeAt(firstNonSpace) !== 0x0a &&
          source.charCodeAt(firstNonSpace) !== 0x0d
        ) {
          let k = parenOpen + 1;
          let parenDepth = 1;
          let closeParen = -1;
          while (k < len) {
            const c = source.charCodeAt(k);
            if (c === 0x0a || c === 0x0d) break;
            if (c === 0x5c /* \ */) {
              if (k + 1 < len && source.charCodeAt(k + 1) !== 0x0a && source.charCodeAt(k + 1) !== 0x0d) {
                k += 2;
                continue;
              }
              k++;
              continue;
            }
            if (c === 0x28 /* ( */) {
              parenDepth++;
            } else if (c === 0x29 /* ) */) {
              if (--parenDepth === 0) {
                closeParen = k;
                break;
              }
            }
            k++;
          }

          if (closeParen !== -1) {
            const rawInner = source.slice(parenOpen + 1, closeParen);
            const trimmedInner = rawInner.replace(/^ +| +$/g, '');
            const { dest, titleSuffix } = splitOptionalLinkTitle(trimmedInner);
            if (isNormalizableAiFileDestination(dest)) {
              const encodedDest = dest.replace(/ /g, '%20');
              out += source.slice(lastCopied, parenOpen + 1) + encodedDest + titleSuffix;
              lastCopied = closeParen;
              i = closeParen + 1;
              continue;
            }
          }
        }
      }
    }

    i++;
  }

  return lastCopied === 0 ? source : out + source.slice(lastCopied);
}

function prepareMarkdownTokens(
  markdown: string,
  options?: RenderMarkdownProseOptions
): PreparedMarkdownTokens | null {
  if (!markdown?.trim()) return null;
  const { text: cleaned, lineOffset } = stripFrontmatterAndBom(markdown, options?.stripFrontmatter !== false);
  if (!cleaned.trim()) return null;

  const source = options?.enableAiFileLinks
    ? normalizeAiFileLinkDestinations(cleaned)
    : cleaned;
  const env = createMarkdownRenderEnv(options);
  const tokens = markdownItInstance.parse(source, env);
  for (const token of tokens) {
    if (token.level === 0 && token.map && TOP_LEVEL_BLOCK_TOKEN_TYPES.has(token.type)) {
      token.attrSet('data-bk-start', String(token.map[0] + lineOffset));
      token.attrSet('data-bk-end', String(token.map[1] + lineOffset));
    }
  }
  return { tokens, env };
}

function sliceTokensIntoChunks(tokens: MarkdownToken[], maxBlocksPerChunk: number): TokenChunkSlice[] {
  if (tokens.length === 0) return [];
  const limit = Math.max(1, Math.floor(maxBlocksPerChunk));
  const slices: TokenChunkSlice[] = [];
  let chunkStart = 0;
  let blocksInChunk = 0;
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    depth = Math.max(0, depth + tokens[i].nesting);
    if (depth === 0 && ++blocksInChunk >= limit) {
      slices.push({ start: chunkStart, end: i + 1, blockCount: blocksInChunk });
      chunkStart = i + 1;
      blocksInChunk = 0;
    }
  }
  if (chunkStart < tokens.length) {
    slices.push({ start: chunkStart, end: tokens.length, blockCount: Math.max(1, blocksInChunk) });
  }
  return slices;
}

const EMPTY_CHUNK_RENDERER: MarkdownProseChunkRenderer = {
  chunkCount: 0,
  totalBlocks: 0,
  getChunkBlockCount: () => 0,
  renderChunk: () => ({ html: '', blockCount: 0 }),
};

export function createMarkdownProseChunkRenderer(
  markdown: string,
  options?: RenderMarkdownProseOptions,
  chunkOptions?: RenderMarkdownProseChunksOptions
): MarkdownProseChunkRenderer {
  const prepared = prepareMarkdownTokens(markdown, options);
  if (!prepared) return EMPTY_CHUNK_RENDERER;

  const { tokens, env } = prepared;
  const slices = sliceTokensIntoChunks(tokens, chunkOptions?.maxBlocksPerChunk ?? DEFAULT_MAX_BLOCKS_PER_CHUNK);
  if (slices.length === 0) return EMPTY_CHUNK_RENDERER;

  const totalBlocks = slices.reduce((sum, s) => sum + s.blockCount, 0);
  return {
    chunkCount: slices.length,
    totalBlocks,
    getChunkBlockCount: (chunkIndex: number) => slices[chunkIndex]?.blockCount ?? 0,
    renderChunk(chunkIndex: number): ProseChunkDescriptor {
      const slice = slices[chunkIndex];
      if (!slice) return { html: '', blockCount: 0 };
      return {
        html: renderAndSanitizeTokens(tokens.slice(slice.start, slice.end), env),
        blockCount: slice.blockCount,
      };
    },
  };
}

export function highlightCodeBlockElement(preEl: HTMLElement): boolean {
  const lang = preEl.getAttribute('data-hljs-lang');
  const codeEl = lang ? preEl.querySelector('code') : null;
  const resolvedLang = lang && codeEl ? resolveHljsLang(lang) : null;
  if (!codeEl || !resolvedLang) return false;

  const rawCode = codeEl.textContent ?? '';
  if (!rawCode) {
    preEl.removeAttribute('data-hljs-lang');
    return false;
  }
  const cachedHtml = highlightCodeHtmlCached(rawCode, resolvedLang);
  if (cachedHtml !== null) {
    codeEl.innerHTML = cachedHtml;
    preEl.removeAttribute('data-hljs-lang');
    return true;
  }
  try {
    codeEl.innerHTML = hljs.highlight(rawCode, { language: resolvedLang, ignoreIllegals: true }).value;
    preEl.removeAttribute('data-hljs-lang');
    return true;
  } catch {
    preEl.removeAttribute('data-hljs-lang');
    return false;
  }
}

export async function highlightCodeBlockElementAsync(preEl: HTMLElement): Promise<boolean> {
  const lang = preEl.getAttribute('data-hljs-lang');
  if (!lang) return false;

  const wasConnected = preEl.isConnected;
  const loaded = await ensureHljsLanguage(lang);
  if ((wasConnected && !preEl.isConnected) || preEl.getAttribute('data-hljs-lang') !== lang) {
    return false;
  }
  if (!loaded) {
    preEl.removeAttribute('data-hljs-lang');
    return false;
  }
  return highlightCodeBlockElement(preEl);
}

export function renderMarkdownProse(markdown: string, options?: RenderMarkdownProseOptions): string {
  const prepared = prepareMarkdownTokens(markdown, options);
  return prepared ? renderAndSanitizeTokens(prepared.tokens, prepared.env) : '';
}
