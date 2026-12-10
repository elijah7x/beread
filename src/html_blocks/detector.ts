import type { DocumentSegment, HtmlBlockSlice } from '../types';
import { LruCache } from '../editor/richMedia';

const SEGMENT_CACHE_MAX = 16;
const SEGMENT_CACHE_MAX_CHARS = 2_000_000;
const segmentDocumentCache = new LruCache<string, readonly DetectedDocumentSegment[]>(
  SEGMENT_CACHE_MAX
);

function cloneDetectedSegments(
  segments: readonly DetectedDocumentSegment[]
): DetectedDocumentSegment[] {
  return segments.map((seg) =>
    seg.kind === 'html' ? { ...seg, slice: { ...seg.slice } } : { ...seg }
  );
}

export type MarkdownDocumentSegment = Extract<DocumentSegment, { kind: 'markdown' }> & {
  isFrontmatter?: boolean;
};

export type FrontmatterDocumentSegment = Extract<DocumentSegment, { kind: 'markdown' }> & {
  isFrontmatter: true;
};

export type DetectedDocumentSegment =
  | MarkdownDocumentSegment
  | Extract<DocumentSegment, { kind: 'html' }>;

export function isFrontmatterSegment(
  segment: DetectedDocumentSegment
): segment is FrontmatterDocumentSegment {
  return segment.kind === 'markdown' && segment.isFrontmatter === true;
}

interface LineMeta {
  startChar: number;
  contentEndChar: number;
  fullEndChar: number;
}

const TOP_LEVEL_BLOCK_TAGS = new Set([
  'div',
  'section',
  'article',
  'table',
  'figure',
  'details',
  'svg',
  'aside',
  'header',
  'footer',
  'nav',
  'style',
]);

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Splits on "\n", "\r\n" and a lone "\r", like markdown-it and the byte index, with zero string slices. */
function scanLines(source: string): LineMeta[] {
  const lines: LineMeta[] = [];
  const len = source.length;
  let lineStart = 0;

  for (let i = 0; i < len; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10) {
      lines.push({ startChar: lineStart, contentEndChar: i, fullEndChar: i + 1 });
      lineStart = i + 1;
    } else if (ch === 13) {
      if (i + 1 < len && source.charCodeAt(i + 1) === 10) {
        lines.push({ startChar: lineStart, contentEndChar: i, fullEndChar: i + 2 });
        i++;
        lineStart = i + 1;
      } else {
        lines.push({ startChar: lineStart, contentEndChar: i, fullEndChar: i + 1 });
        lineStart = i + 1;
      }
    }
  }
  if (lineStart < len) {
    lines.push({ startChar: lineStart, contentEndChar: len, fullEndChar: len });
  }

  return lines;
}

function findLineIndexForChar(lines: LineMeta[], charOffset: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const line = lines[mid];
    if (charOffset < line.startChar) {
      hi = mid - 1;
    } else if (charOffset >= line.fullEndChar && mid < lines.length - 1) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return Math.max(0, Math.min(lines.length - 1, lo));
}

function detectYamlFrontmatterEnd(source: string, lines: LineMeta[]): number | null {
  if (lines.length < 2) {
    return null;
  }
  const firstLine = source.slice(lines[0].startChar, lines[0].contentEndChar).replace(/^\uFEFF/, '');
  if (!/^---[ \t]*$/.test(firstLine)) {
    return null;
  }
  for (let i = 1; i < lines.length; i++) {
    const start = lines[i].startChar;
    const end = lines[i].contentEndChar;
    if (end - start < 3) continue;
    const c0 = source.charCodeAt(start);
    if ((c0 === 45 || c0 === 46) && /^(?:---|\.\.\.)[ \t]*$/.test(source.slice(start, end))) {
      return i;
    }
  }
  return null;
}

interface FenceOpen {
  char: '`' | '~';
  length: number;
  info: string;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const TOP_BLOCK_OPEN_RE = /^( {0,3})<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/;

function firstAfterUpTo3SpacesRange(source: string, start: number, end: number): number {
  let k = start;
  const lim = Math.min(end, start + 3);
  while (k < lim && source.charCodeAt(k) === 32) k++;
  return k < end ? source.charCodeAt(k) : -1;
}

function parseFenceOpenLine(source: string, line: LineMeta): FenceOpen | null {
  const fc = firstAfterUpTo3SpacesRange(source, line.startChar, line.contentEndChar);
  if (fc !== 96 /* '`' */ && fc !== 126 /* '~' */) {
    return null;
  }
  const match = FENCE_OPEN_RE.exec(source.slice(line.startChar, line.contentEndChar));
  if (!match) {
    return null;
  }
  const fence = match[1];
  const char = fence[0] as '`' | '~';
  const info = match[2].trim();
  if (char === '`' && info.includes('`')) {
    return null;
  }
  return {
    char,
    length: fence.length,
    info,
  };
}

function isFenceCloseLine(source: string, line: LineMeta, char: '`' | '~', minLen: number): boolean {
  const fc = firstAfterUpTo3SpacesRange(source, line.startChar, line.contentEndChar);
  if (fc !== (char === '`' ? 96 : 126)) {
    return false;
  }
  const match = FENCE_CLOSE_RE.exec(source.slice(line.startChar, line.contentEndChar));
  if (!match) {
    return false;
  }
  return match[1][0] === char && match[1].length >= minLen;
}

function isHtmlRenderFence(info: string): boolean {
  return /^html\s+render(?:\s|$)/i.test(info);
}

function matchTopLevelBlockOpenRange(
  source: string,
  start: number,
  end: number,
  allowedTags: Set<string>
): { leadingIndent: number; tagName: string } | null {
  // CommonMark: lines indented 4+ spaces (or starting with a tab) are indented code, not HTML blocks.
  if (firstAfterUpTo3SpacesRange(source, start, end) !== 60 /* '<' */) {
    return null;
  }
  const match = TOP_BLOCK_OPEN_RE.exec(source.slice(start, end));
  if (!match) {
    return null;
  }
  const tagName = match[2].toLowerCase();
  if (!allowedTags.has(tagName)) {
    return null;
  }
  return {
    leadingIndent: match[1].length,
    tagName,
  };
}

/**
 * Scans forward from the end of a start-tag name to its matching `>`,
 * respecting quoted and unquoted attribute values.
 * Returns `{ endPos, selfClosing }` or `null`.
 */
function scanTagEnd(
  source: string,
  fromPos: number
): { endPos: number; selfClosing: boolean } | null {
  type State =
    | 'beforeName'
    | 'inName'
    | 'afterName'
    | 'beforeValue'
    | 'inQuotedValue'
    | 'inUnquotedValue';

  let state: State = 'beforeName';
  let quote: '"' | "'" | null = null;

  for (let i = fromPos; i < source.length; i++) {
    const ch = source[i];
    const isWs = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

    if (state === 'inQuotedValue') {
      if (ch === quote) {
        quote = null;
        state = 'beforeName';
      }
      continue;
    }

    if (state === 'inUnquotedValue') {
      if (isWs) {
        state = 'beforeName';
      } else if (ch === '>') {
        // Trailing '/' inside an unquoted value (e.g. href=https://a.com/) is
        // part of the attribute value, not a self-closing solidus.
        return { endPos: i + 1, selfClosing: false };
      }
      continue;
    }

    if (state === 'beforeValue') {
      if (isWs) {
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        state = 'inQuotedValue';
      } else if (ch === '>') {
        return { endPos: i + 1, selfClosing: false };
      } else {
        state = 'inUnquotedValue';
      }
      continue;
    }

    if (ch === '>') {
      return { endPos: i + 1, selfClosing: false };
    }

    if (ch === '/') {
      if (i + 1 < source.length && source[i + 1] === '>') {
        return { endPos: i + 2, selfClosing: true };
      }
      state = 'beforeName';
      continue;
    }

    if (state === 'beforeName') {
      if (isWs) {
        continue;
      }
      state = 'inName';
    } else if (state === 'inName') {
      if (isWs) {
        state = 'afterName';
      } else if (ch === '=') {
        state = 'beforeValue';
      }
    } else if (state === 'afterName') {
      if (isWs) {
        continue;
      }
      if (ch === '=') {
        state = 'beforeValue';
      } else {
        state = 'inName';
      }
    }
  }
  return null;
}

const CLOSE_TAG_STICKY_RE = /<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>/y;
const OPEN_TAG_STICKY_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/y;
const RAW_TEXT_CLOSE_RE_CACHE = new Map<string, RegExp>();

function getRawTextCloseRegex(tagName: string): RegExp {
  let re = RAW_TEXT_CLOSE_RE_CACHE.get(tagName);
  if (!re) {
    re = new RegExp(`</${tagName}\\s*>`, 'gi');
    RAW_TEXT_CLOSE_RE_CACHE.set(tagName, re);
  }
  return re;
}

/**
 * Scans a balanced HTML element tree starting at `startChar` (pointing at `<`).
 * Returns the char offset immediately after the matching closing tag, or `null` if unbalanced.
 */
function scanBalancedHtmlBlock(
  source: string,
  startChar: number
): number | null {
  const stack: string[] = [];
  let pos = startChar;

  while (pos < source.length) {
    const top = stack.length > 0 ? stack[stack.length - 1] : null;
    if (
      top === 'style' ||
      top === 'script' ||
      top === 'textarea' ||
      top === 'title'
    ) {
      const closeRe = getRawTextCloseRegex(top);
      closeRe.lastIndex = pos;
      const m = closeRe.exec(source);
      if (!m) {
        return null;
      }
      stack.pop();
      pos = m.index + m[0].length;
      if (stack.length === 0) {
        return pos;
      }
      continue;
    }

    const ltIdx = source.indexOf('<', pos);
    if (ltIdx === -1) {
      return null;
    }

    // HTML comment
    if (source.startsWith('<!--', ltIdx)) {
      const endComment = source.indexOf('-->', ltIdx + 4);
      if (endComment === -1) {
        return null;
      }
      pos = endComment + 3;
      continue;
    }

    // CDATA
    if (source.startsWith('<![CDATA[', ltIdx)) {
      const endCdata = source.indexOf(']]>', ltIdx + 9);
      if (endCdata === -1) {
        return null;
      }
      pos = endCdata + 3;
      continue;
    }

    // Closing tag
    CLOSE_TAG_STICKY_RE.lastIndex = ltIdx;
    const closeMatch = CLOSE_TAG_STICKY_RE.exec(source);
    if (closeMatch) {
      const closeTag = closeMatch[1].toLowerCase();
      pos = ltIdx + closeMatch[0].length;
      const idxInStack = stack.lastIndexOf(closeTag);
      if (idxInStack !== -1) {
        stack.length = idxInStack;
      }
      if (stack.length === 0) {
        return pos;
      }
      continue;
    }

    // Opening tag
    OPEN_TAG_STICKY_RE.lastIndex = ltIdx;
    const openMatch = OPEN_TAG_STICKY_RE.exec(source);
    if (openMatch) {
      const openTag = openMatch[1].toLowerCase();
      const tagEnd = scanTagEnd(source, ltIdx + 1 + openMatch[1].length);
      if (!tagEnd) {
        return null;
      }
      pos = tagEnd.endPos;
      const inForeignContext =
        openTag === 'svg' ||
        openTag === 'math' ||
        stack.includes('svg') ||
        stack.includes('math');
      const isSelfClosed =
        VOID_HTML_TAGS.has(openTag) || (tagEnd.selfClosing && inForeignContext);
      if (!isSelfClosed) {
        stack.push(openTag);
      } else if (stack.length === 0) {
        return pos;
      }
      continue;
    }

    // Stray '<' inside text
    pos = ltIdx + 1;
  }

  return null;
}

/**
 * Splits a Markdown document into ordered frontmatter, `'markdown'`, and `'html'`
 * segments with exact 1-based line numbers and UTF-8 byte offsets.
 */
export function segmentMarkdownDocument(source: string): DetectedDocumentSegment[] {
  if (source.length === 0) {
    return [];
  }

  const cacheable = source.length <= SEGMENT_CACHE_MAX_CHARS;
  if (cacheable) {
    const cached = segmentDocumentCache.get(source);
    if (cached) {
      return cloneDetectedSegments(cached);
    }
  }

  const lines = scanLines(source);
  // Zero-allocation monotonic UTF-16 -> UTF-8 byte cursor (avoids allocating
  // a full Uint32Array per call while producing byte-identical offsets).
  let byteCursorUtf16 = 0;
  let byteCursorBytes = 0;
  const toByte = (utf16Offset: number): number => {
    const target =
      utf16Offset <= 0
        ? 0
        : utf16Offset >= source.length
          ? source.length
          : utf16Offset;
    if (target < byteCursorUtf16) {
      byteCursorUtf16 = 0;
      byteCursorBytes = 0;
    }
    while (byteCursorUtf16 < target) {
      const code = source.charCodeAt(byteCursorUtf16);
      if (code < 0x80) {
        byteCursorBytes += 1;
        byteCursorUtf16 += 1;
      } else if (code < 0x800) {
        byteCursorBytes += 2;
        byteCursorUtf16 += 1;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        byteCursorUtf16 + 1 < source.length
      ) {
        const next = source.charCodeAt(byteCursorUtf16 + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (byteCursorUtf16 + 1 === target) {
            return byteCursorBytes;
          }
          byteCursorBytes += 4;
          byteCursorUtf16 += 2;
          continue;
        }
        byteCursorBytes += 3;
        byteCursorUtf16 += 1;
      } else {
        byteCursorBytes += 3;
        byteCursorUtf16 += 1;
      }
    }
    return byteCursorBytes;
  };
  const segments: DetectedDocumentSegment[] = [];

  let mdCounter = 0;
  let htmlCounter = 0;
  let mdStartLineIdx: number | null = null;
  let mdStartChar: number | null = null;

  const flushMarkdown = (endLineIdx: number) => {
    if (
      mdStartLineIdx === null ||
      mdStartChar === null ||
      endLineIdx < mdStartLineIdx
    ) {
      mdStartLineIdx = null;
      mdStartChar = null;
      return;
    }
    const endChar = lines[endLineIdx].contentEndChar;
    const content = source.slice(mdStartChar, endChar);
    if (content.trim().length > 0) {
      segments.push({
        kind: 'markdown',
        id: `md-${mdCounter++}`,
        startLine: mdStartLineIdx + 1,
        endLine: endLineIdx + 1,
        content,
      });
    }
    mdStartLineIdx = null;
    mdStartChar = null;
  };

  const extendStyleWithAdjacentContainer = (
    openTagName: string,
    endChar: number
  ): number => {
    if (openTagName !== 'style') {
      return endChar;
    }
    let currentEnd = endChar;
    while (true) {
      const currentEndLineIdx = findLineIndexForChar(
        lines,
        Math.max(0, currentEnd - 1)
      );
      let lookahead = currentEnd;
      while (lookahead < source.length && /[ \t\r\n]/.test(source[lookahead])) {
        lookahead++;
      }
      if (lookahead >= source.length || source[lookahead] !== '<') {
        break;
      }
      const nextLineIdx = findLineIndexForChar(lines, lookahead);
      const nextLine = lines[nextLineIdx];
      let nextOpen: { leadingIndent: number; tagName: string } | null = null;
      const lineOpen = matchTopLevelBlockOpenRange(
        source,
        nextLine.startChar,
        nextLine.contentEndChar,
        TOP_LEVEL_BLOCK_TAGS
      );
      if (
        lineOpen &&
        lookahead === nextLine.startChar + lineOpen.leadingIndent
      ) {
        nextOpen = lineOpen;
      } else if (nextLineIdx === currentEndLineIdx) {
        const inlineOpen = matchTopLevelBlockOpenRange(
          source,
          lookahead,
          nextLine.contentEndChar,
          TOP_LEVEL_BLOCK_TAGS
        );
        if (inlineOpen && inlineOpen.leadingIndent === 0) {
          nextOpen = inlineOpen;
        }
      }
      if (!nextOpen) {
        break;
      }
      const siblingEnd = scanBalancedHtmlBlock(source, lookahead);
      if (siblingEnd === null) {
        break;
      }
      currentEnd = siblingEnd;
    }
    return currentEnd;
  };

  let i = 0;

  // Emit YAML frontmatter as its own independent segment so subsequent
  // markdown segments keep exact 1-based line alignment with the source file.
  const fmEnd = detectYamlFrontmatterEnd(source, lines);
  if (fmEnd !== null) {
    const fmStartChar = lines[0].startChar;
    const fmEndChar = lines[fmEnd].contentEndChar;
    segments.push({
      kind: 'markdown',
      isFrontmatter: true,
      id: 'fm-0',
      startLine: 1,
      endLine: fmEnd + 1,
      content: source.slice(fmStartChar, fmEndChar),
    });
    i = fmEnd + 1;
  }

  while (i < lines.length) {
    const line = lines[i];
    // Check fenced code blocks (`html render` vs normal fenced code)
    const fence = parseFenceOpenLine(source, line);
    if (fence) {
      let closeIdx = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        if (isFenceCloseLine(source, lines[j], fence.char, fence.length)) {
          closeIdx = j;
          break;
        }
      }

      if (isHtmlRenderFence(fence.info)) {
        flushMarkdown(i - 1);

        const hasPayload = closeIdx > i + 1;
        const innerStartChar = hasPayload
          ? lines[i + 1].startChar
          : line.fullEndChar;
        const innerEndChar = hasPayload
          ? lines[closeIdx - 1].contentEndChar
          : innerStartChar;
        const rawHtml = source.slice(innerStartChar, innerEndChar);
        const blockId = `blk-${htmlCounter++}`;
        const startLine = hasPayload ? i + 2 : i + 1;
        const endLine = hasPayload ? closeIdx : i + 1;

        const slice: HtmlBlockSlice = {
          blockId,
          fileStartByte: toByte(innerStartChar),
          fileEndByte: toByte(innerEndChar),
          startLine,
          endLine,
          rawHtml,
          isFencedRender: true,
        };
        segments.push({
          kind: 'html',
          id: blockId,
          slice,
        });

        i = closeIdx < lines.length ? closeIdx + 1 : lines.length;
        continue;
      }

      // Normal fenced code block (or fence inside a list continuation) -> stays in markdown segment
      if (mdStartLineIdx === null) {
        mdStartLineIdx = i;
        mdStartChar = lines[i].startChar;
      }
      i = closeIdx < lines.length ? closeIdx + 1 : lines.length;
      continue;
    }

    // Check top-level HTML block (lines indented 4+ spaces are indented code).
    // HTML indented under a list item is lifted out too, so AI cards keep their
    // isolated Shadow DOM rendering and styles.
    const blockOpen = matchTopLevelBlockOpenRange(
      source,
      line.startChar,
      line.contentEndChar,
      TOP_LEVEL_BLOCK_TAGS
    );
    if (blockOpen) {
      const startChar = line.startChar + blockOpen.leadingIndent;
      let endChar = scanBalancedHtmlBlock(source, startChar);

      if (endChar !== null) {
        // If this block started with <style>, combine with an immediately adjacent container block
        endChar = extendStyleWithAdjacentContainer(blockOpen.tagName, endChar);

        flushMarkdown(i - 1);

        let curStartChar = startChar;
        let curStartLineIdx = i;
        let curEndChar = endChar;
        let curEndLineIdx = findLineIndexForChar(
          lines,
          Math.max(curStartChar, curEndChar - 1)
        );

        while (true) {
          const blockId = `blk-${htmlCounter++}`;
          const rawHtml = source.slice(curStartChar, curEndChar);
          const slice: HtmlBlockSlice = {
            blockId,
            fileStartByte: toByte(curStartChar),
            fileEndByte: toByte(curEndChar),
            startLine: curStartLineIdx + 1,
            endLine: curEndLineIdx + 1,
            rawHtml,
          };
          segments.push({
            kind: 'html',
            id: blockId,
            slice,
          });

          const endLineContentEnd = lines[curEndLineIdx].contentEndChar;
          if (curEndChar >= endLineContentEnd) {
            break;
          }

          let trailingStart = curEndChar;
          while (
            trailingStart < endLineContentEnd &&
            (source[trailingStart] === ' ' || source[trailingStart] === '\t')
          ) {
            trailingStart++;
          }
          if (trailingStart >= endLineContentEnd) {
            break;
          }

          const nextBlockOpen = matchTopLevelBlockOpenRange(
            source,
            trailingStart,
            endLineContentEnd,
            TOP_LEVEL_BLOCK_TAGS
          );
          if (nextBlockOpen && nextBlockOpen.leadingIndent === 0) {
            const nextEnd = scanBalancedHtmlBlock(source, trailingStart);
            if (nextEnd !== null) {
              curStartChar = trailingStart;
              curStartLineIdx = curEndLineIdx;
              curEndChar = extendStyleWithAdjacentContainer(
                nextBlockOpen.tagName,
                nextEnd
              );
              curEndLineIdx = findLineIndexForChar(
                lines,
                Math.max(curStartChar, curEndChar - 1)
              );
              continue;
            }
          }

          // Preserve non-HTML trailing text on the closing-tag line as markdown
          mdStartLineIdx = curEndLineIdx;
          mdStartChar = trailingStart;
          break;
        }

        i = curEndLineIdx + 1;
        continue;
      }

      // No matching close tag: keep the line in the surrounding markdown segment
      // (a half-typed tag must not turn into an HTML block while editing).
    }

    if (mdStartLineIdx === null) {
      mdStartLineIdx = i;
      mdStartChar = lines[i].startChar;
    }
    i++;
  }

  flushMarkdown(lines.length - 1);
  if (cacheable) {
    segmentDocumentCache.set(source, segments);
    return cloneDetectedSegments(segments);
  }
  return segments;
}
