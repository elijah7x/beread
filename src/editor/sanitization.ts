import DOMPurify from 'dompurify';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SAFE_URL_SCHEME_RE =
  /^(?:https?:\/\/|mailto:|tel:|file:\/\/\/|file:\/\/localhost\/)/i;
const SAFE_DATA_IMAGE_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_ASSET_MEDIA_URL_RE = /^asset:\/\/localhost\//i;
const URI_SCHEME_CONTROL_RE = /[\u0000-\u0020\u007F]+/g;
const FILE_SCHEME_RE = /^file:/i;
const ASSET_SCHEME_RE = /^asset:/i;
const TAURI_SCHEME_RE = /^tauri:/i;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

const ABBR_TAG_TEST_RE = /<abbr\b/i;
const ABBR_TAG_RE = /<abbr\b([^>]*)>/gi;
const ABBR_TITLE_ATTR_RE = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const ABBR_CLASS_ATTR_RE = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const ABBR_CLASS_REPLACE_RE = /\bclass\s*=\s*(?:"[^"]*"|'[^']*')/i;
const ABBR_DATA_TOOLTIP_RE = /\bdata-tooltip\s*=/i;
const ABBR_ARIA_LABEL_RE = /\baria-label\s*=/i;
const ABBR_TABINDEX_RE = /\btabindex\s*=/i;
const WHITESPACE_SPLIT_RE = /\s+/;

const normalizeSchemeCheck = (rawUrl: string): string =>
  rawUrl.replace(URI_SCHEME_CONTROL_RE, '');

const isFileSchemeUrl = (rawUrl: string): boolean =>
  FILE_SCHEME_RE.test(normalizeSchemeCheck(rawUrl));

const isAssetSchemeUrl = (rawUrl: string): boolean =>
  ASSET_SCHEME_RE.test(normalizeSchemeCheck(rawUrl));

const isTauriSchemeUrl = (rawUrl: string): boolean =>
  TAURI_SCHEME_RE.test(normalizeSchemeCheck(rawUrl));

const stripHtmlComments = (raw: string): string =>
  raw.replace(HTML_COMMENT_RE, '');

export function isSafeMarkdownUrl(
  rawUrl: string,
  allowDataImage = false,
  allowAssetMedia = allowDataImage
): boolean {
  if (!rawUrl || rawUrl !== rawUrl.trim() || CONTROL_CHAR_RE.test(rawUrl)) {
    return false;
  }
  if (rawUrl.startsWith('#')) return true;
  if (rawUrl.startsWith('/')) {
    return !rawUrl.startsWith('//') && !rawUrl.startsWith('/\\');
  }
  if (SAFE_URL_SCHEME_RE.test(rawUrl)) return true;
  if (allowDataImage && SAFE_DATA_IMAGE_URL_RE.test(rawUrl)) {
    return true;
  }
  if (allowAssetMedia && SAFE_ASSET_MEDIA_URL_RE.test(rawUrl)) {
    return true;
  }
  // Relative path: reject colons or backslashes before the first '/', '?', or '#'.
  for (let i = 0; i < rawUrl.length; i++) {
    const ch = rawUrl.charCodeAt(i);
    if (ch === 0x2f || ch === 0x3f || ch === 0x23) return true;
    if (ch === 0x3a || ch === 0x5c) return false;
  }
  return true;
}

export function enhanceAbbrHtml(html: string): string {
  if (!ABBR_TAG_TEST_RE.test(html)) return html;
  return html.replace(ABBR_TAG_RE, (full, attrsRaw: string) => {
    const titleMatch = attrsRaw.match(ABBR_TITLE_ATTR_RE);
    if (!titleMatch) return full;
    const escapedTooltip = (titleMatch[1] ?? titleMatch[2] ?? '').replace(
      /"/g,
      '&quot;'
    );
    let attrs = attrsRaw;
    const classMatch = attrs.match(ABBR_CLASS_ATTR_RE);
    if (classMatch) {
      const existing = (classMatch[1] ?? classMatch[2] ?? '').trim();
      const parts = existing ? existing.split(WHITESPACE_SPLIT_RE) : [];
      if (!parts.includes('beread-abbr')) {
        parts.push('beread-abbr');
        const escapedClass = parts.join(' ').replace(/"/g, '&quot;');
        attrs = attrs.replace(
          ABBR_CLASS_REPLACE_RE,
          () => `class="${escapedClass}"`
        );
      }
    } else {
      attrs += ' class="beread-abbr"';
    }
    if (!ABBR_DATA_TOOLTIP_RE.test(attrs)) {
      attrs += ` data-tooltip="${escapedTooltip}"`;
    }
    if (!ABBR_ARIA_LABEL_RE.test(attrs)) {
      attrs += ` aria-label="${escapedTooltip}"`;
    }
    if (!ABBR_TABINDEX_RE.test(attrs)) {
      attrs += ' tabindex="0"';
    }
    return `<abbr${attrs}>`;
  });
}

const DOMPURIFY_CONFIG = {
  ALLOWED_TAGS: (
    'h1 h2 h3 h4 h5 h6 p div section blockquote pre ul ol li hr table colgroup col thead tbody tfoot tr th td dl dt dd figure figcaption button input kbd mark u br sup sub details summary span a img video audio del ins abbr strong em code small b i s q cite time wbr svg path circle line polyline rect'
  ).split(' '),
  ALLOWED_ATTR: (
    'class id href src alt title width height loading decoding controls preload playsinline target rel open start colspan rowspan data-bk-start data-bk-end data-callout data-callout-foldable data-callout-collapsed data-code-lang data-beread-copy-code data-beread-md-link data-beread-file-link data-beread-file-hash data-beread-file-kind data-wikilink-target data-wikilink-heading data-hljs-lang data-math-src data-math-display data-mermaid-src data-child-count data-overflow data-can-scroll-left data-can-scroll-right data-tag data-tag-priority data-embed-target data-embed-heading data-embed-alias data-tooltip data-dv-kind data-field-key data-media-kind data-media-target data-media-page data-media-slot tabindex type checked disabled aria-hidden aria-label role viewBox fill stroke stroke-width stroke-linecap stroke-linejoin d cx cy r x1 y1 x2 y2 points x y rx ry'
  ).split(' '),
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'style', 'form'],
  FORBID_ATTR: ['style'],
  ALLOWED_URI_REGEXP:
    /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|asset):|file:\/\/(?:localhost)?\/|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

const SAFE_INLINE_HTML_PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'kbd',
    'mark',
    'u',
    'sup',
    'sub',
    'abbr',
    'br',
    'b',
    'i',
    'em',
    'strong',
    'code',
    'span',
  ],
  ALLOWED_ATTR: ['class', 'title', 'data-tooltip', 'aria-label', 'tabindex'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

const SRC_FILE_URL_FORBID_TAGS = new Set([
  'img',
  'video',
  'audio',
  'source',
  'iframe',
  'embed',
  'object',
]);

function enforceAttributeUriPolicyHook(
  node: Element,
  data: { attrName: string; attrValue: string; keepAttr: boolean }
): void {
  const attrName = data.attrName.toLowerCase();
  if (!node.tagName) return;

  if (attrName === 'href') {
    if (isAssetSchemeUrl(data.attrValue) || isTauriSchemeUrl(data.attrValue)) {
      data.keepAttr = false;
    }
    return;
  }

  if (attrName === 'src' || attrName === 'data') {
    if (isTauriSchemeUrl(data.attrValue)) {
      data.keepAttr = false;
      return;
    }
    if (
      SRC_FILE_URL_FORBID_TAGS.has(node.tagName.toLowerCase()) &&
      isFileSchemeUrl(data.attrValue)
    ) {
      data.keepAttr = false;
    }
  }
}

export function sanitizeMarkdownHtml(rawHtml: string): string {
  DOMPurify.addHook('uponSanitizeAttribute', enforceAttributeUriPolicyHook);
  try {
    return DOMPurify.sanitize(stripHtmlComments(rawHtml), DOMPURIFY_CONFIG);
  } finally {
    DOMPurify.removeHook('uponSanitizeAttribute');
  }
}

export function sanitizeInlineMarkdownHtml(rawHtml: string): string {
  DOMPurify.addHook('uponSanitizeAttribute', enforceAttributeUriPolicyHook);
  try {
    return DOMPurify.sanitize(
      enhanceAbbrHtml(stripHtmlComments(rawHtml)),
      SAFE_INLINE_HTML_PURIFY_CONFIG
    );
  } finally {
    DOMPurify.removeHook('uponSanitizeAttribute');
  }
}
