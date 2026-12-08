import DOMPurify from 'dompurify';
import * as parse5 from 'parse5';
import type {
  EditableCheckboxBinding,
  EditableTextBinding,
  HtmlBlockSlice,
} from '../types';
import { createUtf16ToByteMapper } from './offsetMapper';

export interface ParseHtmlBlockOptions {
  resolveAssetUrl?: (rawSrc: string) => string;
}

const EDITABLE_TAGS = new Set([
  'p',
  'span',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'td',
  'th',
  'caption',
  'figcaption',
  'summary',
  'a',
  'strong',
  'em',
  'b',
  'i',
  'code',
  'small',
  'label',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'mark',
  'del',
  's',
  'ins',
  'u',
  'sub',
  'sup',
  'kbd',
  'abbr',
  'cite',
  'q',
  'time',
  'legend',
  'address',
]);

const SINGLE_LINE_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'span',
  'th',
  'td',
  'caption',
  'summary',
  'a',
  'strong',
  'em',
  'b',
  'i',
  'code',
  'small',
  'label',
  'dt',
  'mark',
  'del',
  's',
  'ins',
  'u',
  'sub',
  'sup',
  'kbd',
  'abbr',
  'cite',
  'q',
  'time',
  'legend',
]);

const SKIP_DESCEND_TAGS = new Set([
  'style',
  'script',
  'noscript',
  'svg',
  'template',
  'iframe',
  'object',
  'embed',
]);

const FORBIDDEN_SANITIZE_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'noscript',
  'foreignobject',
]);

const URI_ATTRS = new Set([
  'href',
  'src',
  'xlink:href',
  'action',
  'formaction',
  'poster',
  'data',
]);

type Parse5Node = parse5.DefaultTreeAdapterTypes.Node;
type Parse5Element = parse5.DefaultTreeAdapterTypes.Element;
type Parse5TextNode = parse5.DefaultTreeAdapterTypes.TextNode;
type Parse5ParentNode = parse5.DefaultTreeAdapterTypes.ParentNode;

function isElementNode(node: Parse5Node): node is Parse5Element {
  return 'tagName' in node;
}

function isTextNode(node: Parse5Node): node is Parse5TextNode {
  return node.nodeName === '#text';
}

function hasChildNodes(node: Parse5Node): node is Parse5ParentNode {
  return 'childNodes' in node && Array.isArray(node.childNodes);
}

function isUnsafeUri(value: string): boolean {
  // Strip ASCII control characters and whitespace before checking protocol
  const normalized = value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:text/html')
  );
}

function isRelativeAssetUrl(raw: string): boolean {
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

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function injectAttrIntoOpenTag(rawOpenTag: string, attrText: string): string {
  if (rawOpenTag.endsWith('/>')) {
    const before = rawOpenTag.slice(0, -2);
    return /\s$/.test(before)
      ? `${before}${attrText} />`
      : `${before} ${attrText}/>`;
  }
  if (rawOpenTag.endsWith('>')) {
    const before = rawOpenTag.slice(0, -1);
    return /\s$/.test(before)
      ? `${before}${attrText}>`
      : `${before} ${attrText}>`;
  }
  return rawOpenTag;
}

/**
 * Deterministic parse5-based sanitizer fallback used when running in a DOM-less
 * Node environment where DOMPurify has no `window.document`.
 */
function fallbackSanitizeHtml(html: string): string {
  const fragment = parse5.parseFragment(html);

  const cleanNodes = (
    nodes: parse5.DefaultTreeAdapterTypes.ChildNode[]
  ): parse5.DefaultTreeAdapterTypes.ChildNode[] => {
    const out: parse5.DefaultTreeAdapterTypes.ChildNode[] = [];
    for (const node of nodes) {
      if (node.nodeName === '#comment') {
        continue;
      }
      if (isElementNode(node)) {
        const tag = node.tagName.toLowerCase();
        if (FORBIDDEN_SANITIZE_TAGS.has(tag)) {
          continue;
        }
        node.attrs = node.attrs.filter((attr) => {
          const name = attr.name.toLowerCase();
          if (name.startsWith('on')) {
            return false;
          }
          if (URI_ATTRS.has(name) && isUnsafeUri(attr.value)) {
            return false;
          }
          return true;
        });
        node.childNodes = cleanNodes(node.childNodes);
      }
      out.push(node);
    }
    return out;
  };

  fragment.childNodes = cleanNodes(fragment.childNodes);
  return parse5.serialize(fragment);
}

function sanitizeAnnotatedHtml(rawAnnotated: string): string {
  const maybePurifier = DOMPurify as unknown as {
    sanitize?: (dirty: string, cfg?: Record<string, unknown>) => string;
  };
  const cfg = {
    FORCE_BODY: true,
    ADD_TAGS: ['style', 'input'],
    ADD_ATTR: [
      'data-beread-text-id',
      'data-beread-single-line',
      'data-beread-checkbox-id',
      'type',
      'checked',
      'disabled',
      'class',
      'style',
    ],
    FORBID_TAGS: [
      'script',
      'iframe',
      'object',
      'embed',
      'noscript',
      'foreignObject',
    ],
    ALLOWED_URI_REGEXP:
      /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|asset|tauri):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  };

  if (typeof maybePurifier?.sanitize === 'function') {
    return maybePurifier.sanitize(rawAnnotated, cfg);
  }

  if (typeof DOMPurify === 'function' && typeof window !== 'undefined') {
    const instance = (
      DOMPurify as unknown as (win: Window) => {
        sanitize?: (dirty: string, cfg?: Record<string, unknown>) => string;
      }
    )(window);
    if (typeof instance?.sanitize === 'function') {
      return instance.sanitize(rawAnnotated, cfg);
    }
  }

  return fallbackSanitizeHtml(rawAnnotated);
}

interface SourceSplice {
  startUtf16: number;
  endUtf16: number;
  replacement: string;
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
  const fragment = parse5.parseFragment(slice.rawHtml, {
    sourceCodeLocationInfo: true,
  });

  const toFileByte = createUtf16ToByteMapper(slice.rawHtml, slice.fileStartByte);
  const bindings: EditableTextBinding[] = [];
  const checkboxBindings: EditableCheckboxBinding[] = [];
  const splices: SourceSplice[] = [];
  let textCounter = 0;
  let checkboxCounter = 0;

  const walk = (node: Parse5Node, parentTagName: string | null): void => {
    if (node.nodeName === '#comment') {
      return;
    }

    if (isElementNode(node)) {
      const tag = node.tagName.toLowerCase();
      if (SKIP_DESCEND_TAGS.has(tag)) {
        return;
      }

      if (tag === 'input') {
        const typeAttr = node.attrs.find(
          (attr) => attr.name.toLowerCase() === 'type'
        );
        const startTagLoc = node.sourceCodeLocation?.startTag;
        if (
          typeAttr &&
          typeAttr.value.trim().toLowerCase() === 'checkbox' &&
          startTagLoc
        ) {
          const rawOpenTag = slice.rawHtml.slice(
            startTagLoc.startOffset,
            startTagLoc.endOffset
          );
          const checkboxId = `${slice.blockId}:cb-${checkboxCounter++}`;
          const checked = node.attrs.some(
            (attr) => attr.name.toLowerCase() === 'checked'
          );

          checkboxBindings.push({
            checkboxId,
            blockId: slice.blockId,
            tagStartByte: toFileByte(startTagLoc.startOffset),
            tagEndByte: toFileByte(startTagLoc.endOffset),
            rawOpenTag,
            checked,
          });

          splices.push({
            startUtf16: startTagLoc.startOffset,
            endUtf16: startTagLoc.endOffset,
            replacement: injectAttrIntoOpenTag(
              rawOpenTag,
              `data-beread-checkbox-id="${checkboxId}"`
            ),
          });
        }
      }

      if (tag === 'img' && options?.resolveAssetUrl) {
        const srcAttr = node.attrs.find(
          (attr) => attr.name.toLowerCase() === 'src'
        );
        const srcLoc = node.sourceCodeLocation?.attrs?.src;
        if (srcAttr && srcLoc && isRelativeAssetUrl(srcAttr.value)) {
          const resolved = options.resolveAssetUrl(srcAttr.value);
          if (resolved) {
            splices.push({
              startUtf16: srcLoc.startOffset,
              endUtf16: srcLoc.endOffset,
              replacement: `src="${escapeHtmlAttr(resolved)}"`,
            });
          }
        }
      }

      if (tag === 'td' || tag === 'th') {
        const hasOnlyEmptyText = node.childNodes.every(
          (child) => isTextNode(child) && /^[ \t\r\n\f]*$/.test(child.value)
        );
        const startTagLoc = node.sourceCodeLocation?.startTag;
        if (hasOnlyEmptyText && startTagLoc) {
          const insertUtf16 = startTagLoc.endOffset;
          const insertByte = toFileByte(insertUtf16);
          const nodeId = `${slice.blockId}:t-${textCounter++}`;
          const binding: EditableTextBinding = {
            nodeId,
            blockId: slice.blockId,
            trimmedStartUtf16: insertUtf16,
            trimmedEndUtf16: insertUtf16,
            fileStartByte: insertByte,
            fileEndByte: insertByte,
            rawText: '',
            decodedText: '',
            tagName: tag,
            isSingleLine: true,
          };
          bindings.push(binding);
          splices.push({
            startUtf16: insertUtf16,
            endUtf16: insertUtf16,
            replacement: `<span data-beread-text-id="${binding.nodeId}" data-beread-single-line="true"></span>`,
          });
          return;
        }
      }

      for (const child of node.childNodes) {
        walk(child, tag);
      }
      return;
    }

    if (isTextNode(node)) {
      if (!parentTagName || !EDITABLE_TAGS.has(parentTagName)) {
        return;
      }
      const loc = node.sourceCodeLocation;
      if (!loc) {
        return;
      }

      const rawSlice = slice.rawHtml.slice(loc.startOffset, loc.endOffset);
      const leadingMatch = rawSlice.match(/^[ \t\r\n\f]+/);
      const trailingMatch = rawSlice.match(/[ \t\r\n\f]+$/);
      const leadLen = leadingMatch ? leadingMatch[0].length : 0;
      const trailLen = trailingMatch ? trailingMatch[0].length : 0;

      const trimmedStartUtf16 = loc.startOffset + leadLen;
      const trimmedEndUtf16 = loc.endOffset - trailLen;
      if (trimmedEndUtf16 <= trimmedStartUtf16) {
        return;
      }

      const rawText = slice.rawHtml.slice(trimmedStartUtf16, trimmedEndUtf16);
      const decodedText = node.value
        .replace(/^[ \t\r\n\f]+/, '')
        .replace(/[ \t\r\n\f]+$/, '');

      if (rawText.length === 0 || decodedText.length === 0) {
        return;
      }

      const nodeId = `${slice.blockId}:t-${textCounter++}`;
      const isSingleLine =
        SINGLE_LINE_TAGS.has(parentTagName) ||
        (parentTagName === 'div' && !decodedText.includes('\n'));

      const binding: EditableTextBinding = {
        nodeId,
        blockId: slice.blockId,
        trimmedStartUtf16,
        trimmedEndUtf16,
        fileStartByte: toFileByte(trimmedStartUtf16),
        fileEndByte: toFileByte(trimmedEndUtf16),
        rawText,
        decodedText,
        tagName: parentTagName,
        isSingleLine,
      };
      bindings.push(binding);

      splices.push({
        startUtf16: trimmedStartUtf16,
        endUtf16: trimmedEndUtf16,
        replacement:
          `<span data-beread-text-id="${binding.nodeId}" data-beread-single-line="${binding.isSingleLine ? 'true' : 'false'}">` +
          rawText +
          '</span>',
      });
      return;
    }

    if (hasChildNodes(node)) {
      for (const child of node.childNodes) {
        walk(child, parentTagName);
      }
    }
  };

  walk(fragment, null);

  // Sort ascending by source offset so splicing never goes out of order
  bindings.sort((a, b) => a.trimmedStartUtf16 - b.trimmedStartUtf16);
  checkboxBindings.sort((a, b) => a.tagStartByte - b.tagStartByte);
  splices.sort((a, b) => a.startUtf16 - b.startUtf16);

  const chunks: string[] = [];
  let cursor = 0;

  for (const splice of splices) {
    if (splice.startUtf16 < cursor) {
      // Guard against any non-monotonic parse5 offset
      continue;
    }
    chunks.push(slice.rawHtml.slice(cursor, splice.startUtf16));
    chunks.push(splice.replacement);
    cursor = splice.endUtf16;
  }
  chunks.push(slice.rawHtml.slice(cursor));

  const rawAnnotated = chunks.join('');
  const annotatedHtml = sanitizeAnnotatedHtml(rawAnnotated);

  return {
    bindings,
    checkboxBindings,
    annotatedHtml,
  };
}
