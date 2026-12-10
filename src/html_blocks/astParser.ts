import DOMPurify from 'dompurify';
import * as parse5 from 'parse5';
import type { EditableCheckboxBinding, EditableTextBinding, HtmlBlockSlice } from '../types';
import { LruCache } from '../editor/richMedia';
import { createUtf16ToByteMapper } from './offsetMapper';

export interface ParseHtmlBlockOptions {
  resolveAssetUrl?: (rawSrc: string) => string;
}

const EDITABLE_TAGS = new Set(
  'p span div h1 h2 h3 h4 h5 h6 li td th caption figcaption summary a strong em b i code small label dt dd blockquote pre mark del s ins u sub sup kbd abbr cite q time legend address'.split(' ')
);
const SINGLE_LINE_TAGS = new Set(
  'h1 h2 h3 h4 h5 h6 span th td caption summary a strong em b i code small label dt mark del s ins u sub sup kbd abbr cite q time legend'.split(' ')
);
const SKIP_DESCEND_TAGS = new Set('style script noscript svg template iframe object embed'.split(' '));
const URI_CHECK_ATTRS = new Set('href src xlink:href action formaction poster data cite background longdesc ping dynsrc lowsrc'.split(' '));
const SVG_PAINT_URL_ATTRS = new Set('fill stroke filter clip-path mask marker-start marker-mid marker-end'.split(' '));

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
// Images (including SVG) loaded through <img>/CSS run in secure static mode: no
// scripts and no external fetches, so SVG data URIs are safe here.
const SAFE_DATA_IMAGE_URL_RE =
  /^data:image\/(?:(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+|svg\+xml(?:;[a-z0-9=_.-]+)*,[^\u0000-\u001F]*)$/i;
const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z\d+.-]*):/;

type Parse5Node = parse5.DefaultTreeAdapterTypes.Node;
type Parse5Element = parse5.DefaultTreeAdapterTypes.Element;
type Parse5TextNode = parse5.DefaultTreeAdapterTypes.TextNode;
type Parse5ParentNode = parse5.DefaultTreeAdapterTypes.ParentNode;
type DomPurifyAttributeHookEvent = { attrName: string; attrValue: string; keepAttr: boolean };

const isElementNode = (node: Parse5Node): node is Parse5Element => 'tagName' in node;
const isTextNode = (node: Parse5Node): node is Parse5TextNode => node.nodeName === '#text';
const hasChildNodes = (node: Parse5Node): node is Parse5ParentNode =>
  'childNodes' in node && Array.isArray(node.childNodes);

function isRelativeAssetUrl(raw: string): boolean {
  const t = raw.trim();
  return Boolean(t) && !t.startsWith('#') && !t.startsWith('//') && !t.startsWith('/\\') && !EXPLICIT_SCHEME_RE.test(t);
}

function hasColonBeforePathDelimiter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 0x2f || ch === 0x3f || ch === 0x23) return false;
    if (ch === 0x3a || ch === 0x5c) return true;
  }
  return false;
}

function isAllowedUrl(
  rawValue: string,
  allowMailto: boolean,
  allowImageDataUri: boolean,
  allowEmpty: boolean
): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return allowEmpty;
  if (CONTROL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.startsWith('#')) return true;

  const schemeMatch = trimmed.replace(/[\u0000-\u0020\u007F]+/g, '').match(EXPLICIT_SCHEME_RE);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https') return true;
    if (allowMailto && (scheme === 'mailto' || scheme === 'tel' || scheme === 'sms')) return true;
    return scheme === 'data' && allowImageDataUri && SAFE_DATA_IMAGE_URL_RE.test(trimmed);
  }
  if (trimmed.startsWith('/\\') || trimmed.startsWith('\\')) return false;
  return !hasColonBeforePathDelimiter(trimmed);
}

const isAllowedHtmlUrl = (rawValue: string, allowImageDataUri: boolean): boolean =>
  isAllowedUrl(rawValue, true, allowImageDataUri, true);

const isAllowedCssImageUrl = (rawValue: string): boolean =>
  isAllowedUrl(rawValue, false, true, false);

export function isSafeShadowLinkHref(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return false;
  return isAllowedHtmlUrl(trimmed, false);
}

function isAllowedResolvedAssetUrl(resolved: string): boolean {
  const trimmed = resolved.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  return /^asset:\/\//i.test(trimmed) || isAllowedCssImageUrl(trimmed);
}

function isAllowedSrcset(value: string): boolean {
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) return false;
  const len = value.length;
  let pos = 0;
  let count = 0;
  while (pos < len) {
    while (pos < len && /[\s,]/.test(value[pos])) pos++;
    if (pos >= len) break;
    const urlStart = pos;
    while (pos < len && !/\s/.test(value[pos])) pos++;
    let url = value.slice(urlStart, pos);
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      let depth = 0;
      while (pos < len) {
        const ch = value[pos++];
        if (ch === '(') depth++;
        else if (ch === ')' && depth > 0) depth--;
        else if (ch === ',' && depth === 0) break;
      }
    }
    if (!url || !isAllowedHtmlUrl(url, true)) return false;
    count++;
  }
  return count > 0;
}

function decodeCssEscapes(raw: string): string {
  return raw.replace(
    /\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f0-9a-fA-F])/g,
    (_m, hex: string | undefined, ch: string | undefined) => {
      if (!hex) return ch ?? '';
      const cp = parseInt(hex, 16);
      return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
        ? '\uFFFD'
        : String.fromCodePoint(cp);
    }
  );
}

/** Scans a CSS quoted string starting at `start`; returns index past closing quote, or `-1` if unterminated. */
function scanCssStringEnd(css: string, start: number): number {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return -1;
}

function stripCssComments(css: string): string {
  if (!css.includes('/*')) return css;
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const end = scanCssStringEnd(css, i);
      const next = end === -1 ? css.length : end;
      out += css.slice(i, next);
      i = next;
    } else if (ch === '/' && css[i + 1] === '*') {
      const closeIdx = css.indexOf('*/', i + 2);
      if (closeIdx === -1) break;
      i = closeIdx + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function isCssIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2d ||
    code === 0x5f ||
    code >= 0x80
  );
}

function readCssIdent(css: string, start: number): { raw: string; end: number } {
  let i = start;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\' && i + 1 < css.length && css[i + 1] !== '\n' && css[i + 1] !== '\r') {
      i++;
      if (/[0-9a-fA-F]/.test(css[i])) {
        for (let count = 0; i < css.length && count < 6 && /[0-9a-fA-F]/.test(css[i]); count++) i++;
        if (i < css.length && /[ \t\r\n\f]/.test(css[i])) i++;
      } else {
        i++;
      }
      continue;
    }
    if (!isCssIdentChar(ch)) break;
    i++;
  }
  return { raw: css.slice(start, i), end: i };
}

function findMatchingParen(css: string, openParenIdx: number): number {
  let depth = 1;
  for (let i = openParenIdx + 1; i < css.length; i++) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const end = scanCssStringEnd(css, i);
      if (end === -1) return css.length;
      i = end - 1;
    } else if (ch === '\\') {
      i++;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')' && --depth === 0) {
      return i;
    }
  }
  return css.length;
}

function extractCssUrlArgument(rawArg: string): string | null {
  const trimmed = rawArg.trim();
  if (!trimmed) return null;
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const end = scanCssStringEnd(trimmed, 0);
    if (end === -1 || trimmed.slice(end).trim().length > 0) return null;
    return decodeCssEscapes(trimmed.slice(1, end - 1));
  }
  return /[\s"'()]/.test(trimmed) ? null : decodeCssEscapes(trimmed);
}

function sanitizeImageSetBody(body: string): string | null {
  let out = '';
  let parenDepth = 0;
  let i = 0;

  while (i < body.length) {
    const ch = body[i];
    if (ch === '"' || ch === "'") {
      const end = scanCssStringEnd(body, i);
      if (end === -1) return null;
      const token = body.slice(i, end);
      if (parenDepth === 0 && !isAllowedCssImageUrl(decodeCssEscapes(token.slice(1, -1)))) return null;
      out += token;
      i = end;
      continue;
    }
    if (ch === '(' || ch === ')') {
      if (ch === '(') parenDepth++;
      else if (parenDepth > 0) parenDepth--;
      out += ch;
      i++;
      continue;
    }
    const prevCh = i > 0 ? body[i - 1] : '';
    if ((i === 0 || (!isCssIdentChar(prevCh) && prevCh !== '\\')) && (isCssIdentChar(ch) || ch === '\\')) {
      const ident = readCssIdent(body, i);
      if (ident.end < body.length && body[ident.end] === '(' && decodeCssEscapes(ident.raw).toLowerCase() === 'url') {
        const closeIdx = findMatchingParen(body, ident.end);
        const arg = extractCssUrlArgument(body.slice(ident.end + 1, closeIdx));
        if (!arg || !isAllowedCssImageUrl(arg)) return null;
        const nextIdx = closeIdx < body.length ? closeIdx + 1 : body.length;
        out += body.slice(i, nextIdx);
        i = nextIdx;
        continue;
      }
      out += ident.raw;
      i = ident.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function skipCssImportRule(css: string, start: number): number {
  let j = start;
  let parenDepth = 0;
  let braceDepth = 0;
  while (j < css.length) {
    const c = css[j];
    if (c === '"' || c === "'") {
      const end = scanCssStringEnd(css, j);
      if (end === -1) return css.length;
      j = end;
      continue;
    }
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '(') parenDepth++;
    else if (c === ')' && parenDepth > 0) parenDepth--;
    else if (c === '{') braceDepth++;
    else if (c === '}') {
      if (braceDepth > 0) braceDepth--;
      else break;
    } else if (c === ';' && parenDepth === 0 && braceDepth === 0) {
      return j + 1;
    }
    j++;
  }
  return j;
}

function sanitizeCssOnce(css: string): string {
  let out = '';
  let i = 0;

  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const end = scanCssStringEnd(css, i);
      const next = end === -1 ? css.length : end;
      out += css.slice(i, next);
      i = next;
      continue;
    }
    if (ch === '@') {
      const ident = readCssIdent(css, i + 1);
      if (decodeCssEscapes(ident.raw).toLowerCase() === 'import') {
        i = skipCssImportRule(css, ident.end);
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    const prevCh = i > 0 ? css[i - 1] : '';
    if ((i === 0 || (!isCssIdentChar(prevCh) && prevCh !== '\\')) && (isCssIdentChar(ch) || ch === '\\')) {
      const ident = readCssIdent(css, i);
      if (ident.end < css.length && css[ident.end] === '(') {
        const fnName = decodeCssEscapes(ident.raw).toLowerCase();
        if (fnName === 'url' || fnName === 'image-set' || fnName === '-webkit-image-set') {
          const closeIdx = findMatchingParen(css, ident.end);
          const nextIdx = closeIdx < css.length ? closeIdx + 1 : css.length;
          const inner = css.slice(ident.end + 1, closeIdx);
          if (fnName === 'url') {
            const arg = extractCssUrlArgument(inner);
            out += arg && isAllowedCssImageUrl(arg) ? css.slice(i, nextIdx) : 'none';
          } else {
            const sanitizedBody = sanitizeImageSetBody(inner);
            out += sanitizedBody !== null ? `${ident.raw}(${sanitizedBody})` : 'none';
          }
          i = nextIdx;
          continue;
        }
      }
      out += ident.raw;
      i = ident.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function sanitizeCssText(css: string): string {
  if (!css || !/[/*@\\]|(?:url|image-set)\s*\(/i.test(css)) return css;
  let current = stripCssComments(css);
  for (let pass = 0; pass < 4; pass++) {
    const next = sanitizeCssOnce(current);
    if (next === current) return next;
    current = next;
  }
  return current;
}

function injectAttrIntoOpenTag(rawOpenTag: string, attrText: string): string {
  const close = rawOpenTag.endsWith('/>') ? '/>' : rawOpenTag.endsWith('>') ? '>' : '';
  if (!close) return rawOpenTag;
  const before = rawOpenTag.slice(0, -close.length);
  const tail = close === '/>' && /\s$/.test(before) ? ' />' : close;
  return /\s$/.test(before) ? `${before}${attrText}${tail}` : `${before} ${attrText}${close}`;
}

const HTML_BLOCK_PURIFY_CONFIG = {
  FORCE_BODY: true,
  ADD_TAGS: ['style', 'input'],
  ADD_ATTR: [
    'data-beread-text-id', 'data-beread-single-line', 'data-beread-checkbox-id',
    'type', 'checked', 'disabled', 'class', 'style',
  ],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'noscript', 'foreignObject'],
  // Form controls stay (AI mockups use them); submission is impossible: CSP
  // form-action is 'none' and every submission attribute is stripped below.
  FORBID_ATTR: ['action', 'formaction', 'formenctype', 'formmethod', 'formnovalidate', 'formtarget', 'form'],
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|sms):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

function afterSanitizeElementsHook(node: Node): void {
  if (node?.nodeType === 1 && (node as Element).tagName?.toLowerCase() === 'style') {
    (node as Element).textContent = sanitizeCssText((node as Element).textContent ?? '');
  }
}

function uponSanitizeAttributeHook(node: Element, data: DomPurifyAttributeHookEvent): void {
  if (!data || typeof data.attrName !== 'string') return;
  const attrName = data.attrName.toLowerCase();
  if (attrName === 'style') {
    const cleaned = sanitizeCssText(data.attrValue);
    if (!cleaned.trim()) data.keepAttr = false;
    else data.attrValue = cleaned;
    return;
  }
  if (attrName === 'srcset') {
    if (!isAllowedSrcset(data.attrValue)) data.keepAttr = false;
    return;
  }
  if (URI_CHECK_ATTRS.has(attrName)) {
    const tag = node?.tagName?.toLowerCase() ?? '';
    const allowImageDataUri =
      (tag === 'img' && attrName === 'src') ||
      (tag === 'image' && (attrName === 'href' || attrName === 'xlink:href')) ||
      (tag === 'source' && attrName === 'src');
    if (!isAllowedHtmlUrl(data.attrValue, allowImageDataUri)) data.keepAttr = false;
    return;
  }
  if (SVG_PAINT_URL_ATTRS.has(attrName) && /url\s*\(/i.test(data.attrValue)) {
    data.attrValue = sanitizeCssText(data.attrValue);
  }
}

function sanitizeAnnotatedHtml(
  rawAnnotated: string,
  resolveAssetUrl?: (rawSrc: string) => string
): string {
  DOMPurify.addHook('afterSanitizeElements', afterSanitizeElementsHook);
  DOMPurify.addHook('uponSanitizeAttribute', uponSanitizeAttributeHook);
  if (resolveAssetUrl) {
    DOMPurify.addHook('afterSanitizeAttributes', (node: Node) => {
      if (node?.nodeType !== 1) return;
      const el = node as Element;
      if (el.tagName?.toLowerCase() !== 'img') return;
      const src = el.getAttribute('src');
      if (!src || !isRelativeAssetUrl(src)) return;
      const resolved = resolveAssetUrl(src);
      if (!resolved) return;
      if (isAllowedResolvedAssetUrl(resolved)) el.setAttribute('src', resolved);
      else el.removeAttribute('src');
    });
  }
  try {
    return DOMPurify.sanitize(rawAnnotated, HTML_BLOCK_PURIFY_CONFIG);
  } finally {
    DOMPurify.removeHook('afterSanitizeElements');
    DOMPurify.removeHook('uponSanitizeAttribute');
    if (resolveAssetUrl) DOMPurify.removeHook('afterSanitizeAttributes');
  }
}

const IMG_TAG_TEST_RE = /<img\b/i;
const DISPLAY_HTML_CACHE_MAX = 128;
const PARSED_BLOCK_CACHE_MAX = 128;
const MAX_CACHED_HTML_BLOCK_CHARS = 500_000;
const TEMPLATE_BLOCK_ID = '__beread_tpl_blk__';
const TEMPLATE_ATTR_RE =
  /(data-beread-(?:text|checkbox)-id=")__beread_tpl_blk__(:(?:t|cb)-\d+")/g;

interface CachedTextBindingTemplate {
  localSuffix: string;
  trimmedStartUtf16: number;
  trimmedEndUtf16: number;
  localStartByte: number;
  localEndByte: number;
  rawText: string;
  decodedText: string;
  tagName: string;
  isSingleLine: boolean;
}

interface CachedCheckboxBindingTemplate {
  localSuffix: string;
  localTagStartByte: number;
  localTagEndByte: number;
  rawOpenTag: string;
  checked: boolean;
}

interface CachedParsedHtmlBlockTemplate {
  bindings: readonly CachedTextBindingTemplate[];
  checkboxBindings: readonly CachedCheckboxBindingTemplate[];
  annotatedHtml: string;
}

const displayHtmlCache = new LruCache<string, string>(DISPLAY_HTML_CACHE_MAX);
const parsedBlockTemplateCache = new LruCache<string, CachedParsedHtmlBlockTemplate>(
  PARSED_BLOCK_CACHE_MAX
);

function escapeAttrValue(val: string): string {
  return val.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function materializeParsedHtmlBlockTemplate(
  template: CachedParsedHtmlBlockTemplate,
  blockId: string,
  fileStartByte: number
): {
  bindings: EditableTextBinding[];
  checkboxBindings: EditableCheckboxBinding[];
  annotatedHtml: string;
} {
  const bindings: EditableTextBinding[] = template.bindings.map((b) => ({
    nodeId: `${blockId}${b.localSuffix}`,
    blockId,
    trimmedStartUtf16: b.trimmedStartUtf16,
    trimmedEndUtf16: b.trimmedEndUtf16,
    fileStartByte: fileStartByte + b.localStartByte,
    fileEndByte: fileStartByte + b.localEndByte,
    rawText: b.rawText,
    decodedText: b.decodedText,
    tagName: b.tagName,
    isSingleLine: b.isSingleLine,
  }));
  const checkboxBindings: EditableCheckboxBinding[] = template.checkboxBindings.map((cb) => ({
    checkboxId: `${blockId}${cb.localSuffix}`,
    blockId,
    tagStartByte: fileStartByte + cb.localTagStartByte,
    tagEndByte: fileStartByte + cb.localTagEndByte,
    rawOpenTag: cb.rawOpenTag,
    checked: cb.checked,
  }));
  const escapedBlockId = escapeAttrValue(blockId);
  const annotatedHtml = template.annotatedHtml.replace(
    TEMPLATE_ATTR_RE,
    (_m, prefix: string, suffix: string) => `${prefix}${escapedBlockId}${suffix}`
  );
  return { bindings, checkboxBindings, annotatedHtml };
}

/**
 * Sanitizes a block for read-only display with exactly the editable policy,
 * skipping parse5 and edit-binding annotation.
 */
export function sanitizeHtmlBlockForDisplay(
  rawHtml: string,
  resolveAssetUrl?: (rawSrc: string) => string
): string {
  const canUseCache =
    rawHtml.length <= MAX_CACHED_HTML_BLOCK_CHARS &&
    (!resolveAssetUrl || !IMG_TAG_TEST_RE.test(rawHtml));
  if (canUseCache) {
    const cached = displayHtmlCache.get(rawHtml);
    if (cached !== undefined) return cached;
  }
  const sanitized = sanitizeAnnotatedHtml(
    rawHtml,
    canUseCache ? undefined : resolveAssetUrl
  );
  if (canUseCache) {
    displayHtmlCache.set(rawHtml, sanitized);
  }
  return sanitized;
}

interface SourceSplice {
  startUtf16: number;
  endUtf16: number;
  replacement: string;
}

function computeHtmlBlockBindings(
  rawHtml: string,
  blockId: string,
  fileStartByte: number,
  resolveAssetUrl?: (rawSrc: string) => string
): {
  bindings: EditableTextBinding[];
  checkboxBindings: EditableCheckboxBinding[];
  annotatedHtml: string;
} {
  const fragment = parse5.parseFragment(rawHtml, { sourceCodeLocationInfo: true });
  const toFileByte = createUtf16ToByteMapper(rawHtml, fileStartByte);
  const bindings: EditableTextBinding[] = [];
  const checkboxBindings: EditableCheckboxBinding[] = [];
  const splices: SourceSplice[] = [];
  let textCounter = 0;
  let checkboxCounter = 0;

  const walk = (node: Parse5Node, parentTagName: string | null): void => {
    if (node.nodeName === '#comment') return;

    if (isElementNode(node)) {
      const tag = node.tagName.toLowerCase();
      if (SKIP_DESCEND_TAGS.has(tag)) return;

      const startTagLoc = node.sourceCodeLocation?.startTag;
      if (tag === 'input' && startTagLoc) {
        const typeAttr = node.attrs.find((a) => a.name.toLowerCase() === 'type');
        if (typeAttr?.value.trim().toLowerCase() === 'checkbox') {
          const rawOpenTag = rawHtml.slice(startTagLoc.startOffset, startTagLoc.endOffset);
          const checkboxId = `${blockId}:cb-${checkboxCounter++}`;
          checkboxBindings.push({
            checkboxId,
            blockId,
            tagStartByte: toFileByte(startTagLoc.startOffset),
            tagEndByte: toFileByte(startTagLoc.endOffset),
            rawOpenTag,
            checked: node.attrs.some((a) => a.name.toLowerCase() === 'checked'),
          });
          splices.push({
            startUtf16: startTagLoc.startOffset,
            endUtf16: startTagLoc.endOffset,
            replacement: injectAttrIntoOpenTag(rawOpenTag, `data-beread-checkbox-id="${checkboxId}"`),
          });
        }
      }

      if (
        (tag === 'td' || tag === 'th') &&
        startTagLoc &&
        node.childNodes.every((c) => isTextNode(c) && /^[ \t\r\n\f]*$/.test(c.value))
      ) {
        const insertUtf16 = startTagLoc.endOffset;
        const insertByte = toFileByte(insertUtf16);
        const nodeId = `${blockId}:t-${textCounter++}`;
        bindings.push({
          nodeId,
          blockId,
          trimmedStartUtf16: insertUtf16,
          trimmedEndUtf16: insertUtf16,
          fileStartByte: insertByte,
          fileEndByte: insertByte,
          rawText: '',
          decodedText: '',
          tagName: tag,
          isSingleLine: true,
        });
        splices.push({
          startUtf16: insertUtf16,
          endUtf16: insertUtf16,
          replacement: `<span data-beread-text-id="${nodeId}" data-beread-single-line="true"></span>`,
        });
        return;
      }

      for (const child of node.childNodes) walk(child, tag);
      return;
    }

    if (isTextNode(node)) {
      if (!parentTagName || !EDITABLE_TAGS.has(parentTagName) || !node.sourceCodeLocation) return;
      const { startOffset, endOffset } = node.sourceCodeLocation;
      const rawSlice = rawHtml.slice(startOffset, endOffset);
      const trimmedStartUtf16 = startOffset + (rawSlice.match(/^[ \t\r\n\f]+/)?.[0].length ?? 0);
      const trimmedEndUtf16 = endOffset - (rawSlice.match(/[ \t\r\n\f]+$/)?.[0].length ?? 0);
      if (trimmedEndUtf16 <= trimmedStartUtf16) return;

      const rawText = rawHtml.slice(trimmedStartUtf16, trimmedEndUtf16);
      const decodedText = node.value.replace(/^[ \t\r\n\f]+/, '').replace(/[ \t\r\n\f]+$/, '');
      if (!rawText.length || !decodedText.length) return;

      const nodeId = `${blockId}:t-${textCounter++}`;
      const isSingleLine =
        SINGLE_LINE_TAGS.has(parentTagName) || (parentTagName === 'div' && !decodedText.includes('\n'));
      bindings.push({
        nodeId,
        blockId,
        trimmedStartUtf16,
        trimmedEndUtf16,
        fileStartByte: toFileByte(trimmedStartUtf16),
        fileEndByte: toFileByte(trimmedEndUtf16),
        rawText,
        decodedText,
        tagName: parentTagName,
        isSingleLine,
      });
      splices.push({
        startUtf16: trimmedStartUtf16,
        endUtf16: trimmedEndUtf16,
        replacement: `<span data-beread-text-id="${nodeId}" data-beread-single-line="${isSingleLine ? 'true' : 'false'}">${rawText}</span>`,
      });
      return;
    }

    if (hasChildNodes(node)) {
      for (const child of node.childNodes) walk(child, parentTagName);
    }
  };

  walk(fragment, null);

  bindings.sort((a, b) => a.trimmedStartUtf16 - b.trimmedStartUtf16);
  checkboxBindings.sort((a, b) => a.tagStartByte - b.tagStartByte);
  splices.sort((a, b) => a.startUtf16 - b.startUtf16);

  const chunks: string[] = [];
  let cursor = 0;
  for (const splice of splices) {
    if (splice.startUtf16 < cursor) continue;
    chunks.push(rawHtml.slice(cursor, splice.startUtf16), splice.replacement);
    cursor = splice.endUtf16;
  }
  chunks.push(rawHtml.slice(cursor));

  return {
    bindings,
    checkboxBindings,
    annotatedHtml: sanitizeAnnotatedHtml(chunks.join(''), resolveAssetUrl),
  };
}

/**
 * Parses an `HtmlBlockSlice` with `parse5` (preserving exact source locations),
 * extracts editable text and checkbox bindings with exact UTF-8 byte offsets,
 * and builds sanitized `annotatedHtml` ready for Shadow DOM injection.
 */
export function parseHtmlBlockBindings(
  slice: HtmlBlockSlice,
  options?: ParseHtmlBlockOptions
): {
  bindings: EditableTextBinding[];
  checkboxBindings: EditableCheckboxBinding[];
  annotatedHtml: string;
} {
  const canUseCache =
    slice.rawHtml.length <= MAX_CACHED_HTML_BLOCK_CHARS &&
    (!options?.resolveAssetUrl || !IMG_TAG_TEST_RE.test(slice.rawHtml)) &&
    !slice.rawHtml.includes(TEMPLATE_BLOCK_ID);

  if (canUseCache) {
    let template = parsedBlockTemplateCache.get(slice.rawHtml);
    if (!template) {
      const base = computeHtmlBlockBindings(
        slice.rawHtml,
        TEMPLATE_BLOCK_ID,
        0,
        undefined
      );
      template = {
        bindings: base.bindings.map((b) => ({
          localSuffix: b.nodeId.slice(TEMPLATE_BLOCK_ID.length),
          trimmedStartUtf16: b.trimmedStartUtf16,
          trimmedEndUtf16: b.trimmedEndUtf16,
          localStartByte: b.fileStartByte,
          localEndByte: b.fileEndByte,
          rawText: b.rawText,
          decodedText: b.decodedText,
          tagName: b.tagName,
          isSingleLine: b.isSingleLine,
        })),
        checkboxBindings: base.checkboxBindings.map((cb) => ({
          localSuffix: cb.checkboxId.slice(TEMPLATE_BLOCK_ID.length),
          localTagStartByte: cb.tagStartByte,
          localTagEndByte: cb.tagEndByte,
          rawOpenTag: cb.rawOpenTag,
          checked: cb.checked,
        })),
        annotatedHtml: base.annotatedHtml,
      };
      parsedBlockTemplateCache.set(slice.rawHtml, template);
    }
    return materializeParsedHtmlBlockTemplate(
      template,
      slice.blockId,
      slice.fileStartByte
    );
  }

  return computeHtmlBlockBindings(
    slice.rawHtml,
    slice.blockId,
    slice.fileStartByte,
    options?.resolveAssetUrl
  );
}
