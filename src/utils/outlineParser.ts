import { createHeadingSlugger } from './markdownLink';

export interface OutlineHeadingItem {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  line: number;
  fromOffset: number;
}

const ATX_HEADING_RE = /^(?: {0,3})(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const FRONTMATTER_OPEN_RE = /^(?:\uFEFF)?---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const HTML_COMMENT_OPEN_RE = /^ {0,3}<!--/;
const HTML_BLOCK_OPEN_RE = /^ {0,3}<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/;

const TOP_LEVEL_HTML_BLOCK_TAGS = new Set([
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
  'script',
  'pre',
  'iframe',
  'form',
  'main',
  'canvas',
  'blockquote',
  'ul',
  'ol',
  'dl',
]);

const RAW_TEXT_HTML_TAGS = new Set(['style', 'script', 'pre']);

const NON_SETEXT_LINE_RE =
  /^(?: {4,}|\t| {0,3}>| {0,3}(?:[-+*]|\d+[.)])[ \t]+| {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$)/;

const TAG_BALANCE_RE_CACHE = new Map<string, RegExp>();
const RAW_TEXT_CLOSE_RE_CACHE = new Map<string, RegExp>();

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getTagBalanceRegex(tagName: string): RegExp {
  let re = TAG_BALANCE_RE_CACHE.get(tagName);
  if (!re) {
    const escaped = escapeRegExp(tagName);
    re = new RegExp(
      `<(/)?${escaped}(?=[\\s/>]|$)(?:[^>"']|"[^"]*"|'[^']*')*>`,
      'gi'
    );
    TAG_BALANCE_RE_CACHE.set(tagName, re);
  }
  re.lastIndex = 0;
  return re;
}

function getRawTextCloseRegex(tagName: string): RegExp {
  let re = RAW_TEXT_CLOSE_RE_CACHE.get(tagName);
  if (!re) {
    re = new RegExp(`</${escapeRegExp(tagName)}\\s*>`, 'i');
    RAW_TEXT_CLOSE_RE_CACHE.set(tagName, re);
  }
  return re;
}

function countTagBalanceOnLine(
  lineText: string,
  tagName: string
): { delta: number; matchedAny: boolean } {
  const tagRe = getTagBalanceRegex(tagName);
  let delta = 0;
  let matchedAny = false;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(lineText)) !== null) {
    matchedAny = true;
    const full = match[0];
    const isClose = match[1] === '/';
    if (isClose) {
      delta -= 1;
    } else if (!/\/\s*>$/.test(full)) {
      delta += 1;
    }
  }
  return { delta, matchedAny };
}

/**
 * Strips inline Markdown syntax and HTML tags from raw heading text to produce
 * clean, human-readable text for outline labels and heading slugs.
 */
export function stripInlineMarkdownForOutline(raw: string): string {
  let text = raw.trim().replace(/[ \t]+#+[ \t]*$/, '').trim();
  if (!text) return '';

  // Protect inline code spans so tags/markers inside backticks stay intact.
  const codeSpans: string[] = [];
  text = text.replace(/(`+)([\s\S]*?)\1/g, (_match, _ticks: string, inner: string) => {
    const cleaned =
      inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)
        ? inner.slice(1, -1)
        : inner;
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(cleaned);
    return token;
  });

  // Strip HTML comments and HTML tags.
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*?)?\/?>/g, '');

  // Images: ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');

  // Wikilinks (and embedded wikilinks): [[target|alias]] -> alias, [[target]] -> target
  text = text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2');
  text = text.replace(/!?\[\[([^\]]+)\]\]/g, '$1');

  // Inline and reference Markdown links: [label](url) / [label][ref] -> label
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');

  // Strip nested bold/italic/strikethrough/highlight markers.
  for (let pass = 0; pass < 3; pass++) {
    const prev = text;
    text = text.replace(/~~([^~]+?)~~/g, '$1');
    text = text.replace(/==([^=]+?)==/g, '$1');
    text = text.replace(/\*\*\*([^*]+?)\*\*\*/g, '$1');
    text = text.replace(/\*\*([^*]+?)\*\*/g, '$1');
    text = text.replace(/\*([^*]+?)\*/g, '$1');
    text = text.replace(/(^|[^\p{L}\p{N}])___([^_]+?)___(?=[^\p{L}\p{N}]|$)/gu, '$1$2');
    text = text.replace(/(^|[^\p{L}\p{N}])__([^_]+?)__(?=[^\p{L}\p{N}]|$)/gu, '$1$2');
    text = text.replace(/(^|[^\p{L}\p{N}])_([^_]+?)_(?=[^\p{L}\p{N}]|$)/gu, '$1$2');
    if (text === prev) break;
  }

  // Unescape backslash-escaped Markdown punctuation.
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, '$1');

  // Restore inline code spans without their surrounding backticks.
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_match, idxStr: string) => {
    const idx = Number(idxStr);
    return codeSpans[idx] ?? '';
  });

  return text.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * Extracts document headings with 1-based line numbers, 0-based LF-normalized
 * character offsets (matching CodeMirror 6 doc offsets), and slugified IDs
 * matching ReadingSurface rendered headings.
 */
export function extractDocumentOutline(markdown: string): OutlineHeadingItem[] {
  if (!markdown) return [];

  const len = markdown.length;
  const hasCr = markdown.indexOf('\r') !== -1;

  interface LineSlice {
    line: number;
    fromOffset: number;
    text: string;
    nextPos: number;
    nextLfOffset: number;
  }

  const readLine = (pos: number, lineNum: number, lfOffset: number): LineSlice => {
    let end: number;
    let nextPos: number;

    if (!hasCr) {
      const nl = markdown.indexOf('\n', pos);
      if (nl === -1) {
        end = len;
        nextPos = len + 1;
      } else {
        end = nl;
        nextPos = nl + 1;
      }
    } else {
      const nl = markdown.indexOf('\n', pos);
      const cr = markdown.indexOf('\r', pos);
      if (cr !== -1 && (nl === -1 || cr < nl)) {
        end = cr;
        nextPos = cr + 1 < len && markdown.charCodeAt(cr + 1) === 10 ? cr + 2 : cr + 1;
      } else if (nl !== -1) {
        end = nl;
        nextPos = nl + 1;
      } else {
        end = len;
        nextPos = len + 1;
      }
    }

    const text = markdown.slice(pos, end);
    return {
      line: lineNum,
      fromOffset: lfOffset,
      text,
      nextPos,
      nextLfOffset: lfOffset + text.length + 1,
    };
  };

  const slugger = createHeadingSlugger();
  const headings: OutlineHeadingItem[] = [];

  let pos = 0;
  let lineNum = 1;
  let lfOffset = 0;
  let peekedLine: LineSlice | null = null;

  // Skip leading YAML frontmatter if present at line 1 and closed before EOF.
  const firstLine = readLine(0, 1, 0);
  if (firstLine.nextPos <= len && FRONTMATTER_OPEN_RE.test(firstLine.text)) {
    let scanPos = firstLine.nextPos;
    let scanLineNum = 2;
    let scanLfOffset = firstLine.nextLfOffset;
    let closedFrontmatter = false;
    while (scanPos <= len) {
      const cur = readLine(scanPos, scanLineNum, scanLfOffset);
      if (FRONTMATTER_CLOSE_RE.test(cur.text)) {
        pos = cur.nextPos;
        lineNum = cur.line + 1;
        lfOffset = cur.nextLfOffset;
        closedFrontmatter = true;
        break;
      }
      scanPos = cur.nextPos;
      scanLineNum = cur.line + 1;
      scanLfOffset = cur.nextLfOffset;
    }
    if (!closedFrontmatter) {
      peekedLine = firstLine;
    }
  } else {
    peekedLine = firstLine;
  }

  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inHtmlComment = false;
  let htmlBlockTag: string | null = null;
  let htmlBlockDepth = 0;

  while (pos <= len) {
    const entry =
      peekedLine !== null ? peekedLine : readLine(pos, lineNum, lfOffset);
    peekedLine = null;
    pos = entry.nextPos;
    lineNum = entry.line + 1;
    lfOffset = entry.nextLfOffset;

    const lineText = entry.text;

    // 1. Inside fenced code block
    if (fenceChar !== null) {
      const closeMatch = lineText.match(FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    // 2. Inside multi-line HTML comment
    if (inHtmlComment) {
      if (lineText.includes('-->')) {
        inHtmlComment = false;
      }
      continue;
    }

    // 3. Inside top-level HTML block
    if (htmlBlockTag !== null) {
      if (RAW_TEXT_HTML_TAGS.has(htmlBlockTag)) {
        const closeRe = getRawTextCloseRegex(htmlBlockTag);
        if (closeRe.test(lineText)) {
          htmlBlockTag = null;
          htmlBlockDepth = 0;
        }
      } else {
        htmlBlockDepth += countTagBalanceOnLine(lineText, htmlBlockTag).delta;
        if (htmlBlockDepth <= 0) {
          htmlBlockTag = null;
          htmlBlockDepth = 0;
        }
      }
      continue;
    }

    // 4. Check for fenced code block start
    const fenceOpen = lineText.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const ch = fenceOpen[1][0] as '`' | '~';
      const info = fenceOpen[2];
      if (ch !== '`' || !info.includes('`')) {
        fenceChar = ch;
        fenceLen = fenceOpen[1].length;
        continue;
      }
    }

    // 5. Check for top-level HTML comment start
    if (HTML_COMMENT_OPEN_RE.test(lineText)) {
      if (!lineText.includes('-->')) {
        inHtmlComment = true;
      }
      continue;
    }

    // 6. Check for top-level HTML block start
    const htmlOpen = lineText.match(HTML_BLOCK_OPEN_RE);
    if (htmlOpen) {
      const tagName = htmlOpen[1].toLowerCase();
      if (TOP_LEVEL_HTML_BLOCK_TAGS.has(tagName)) {
        if (RAW_TEXT_HTML_TAGS.has(tagName)) {
          const closeRe = getRawTextCloseRegex(tagName);
          if (!closeRe.test(lineText)) {
            htmlBlockTag = tagName;
            htmlBlockDepth = 1;
          }
        } else {
          const { delta, matchedAny } = countTagBalanceOnLine(lineText, tagName);
          if (delta > 0 || !matchedAny) {
            htmlBlockTag = tagName;
            htmlBlockDepth = matchedAny ? delta : 1;
          }
        }
        continue;
      }
    }

    // 7. ATX heading
    const atxMatch = lineText.match(ATX_HEADING_RE);
    if (atxMatch) {
      const level = atxMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const cleanText = stripInlineMarkdownForOutline(atxMatch[2]);
      if (cleanText) {
        headings.push({
          id: slugger(cleanText),
          level,
          text: cleanText,
          line: entry.line,
          fromOffset: entry.fromOffset,
        });
      }
      continue;
    }

    // 8. Setext H1 / H2 heading (text line followed by === or --- underline)
    if (
      pos <= len &&
      lineText.trim().length > 0 &&
      !NON_SETEXT_LINE_RE.test(lineText)
    ) {
      const nextEntry = readLine(pos, lineNum, lfOffset);
      const underlineMatch = nextEntry.text.match(SETEXT_UNDERLINE_RE);
      if (underlineMatch) {
        const level: 1 | 2 = underlineMatch[1][0] === '=' ? 1 : 2;
        const cleanText = stripInlineMarkdownForOutline(lineText);
        if (cleanText) {
          headings.push({
            id: slugger(cleanText),
            level,
            text: cleanText,
            line: entry.line,
            fromOffset: entry.fromOffset,
          });
        }
        pos = nextEntry.nextPos;
        lineNum = nextEntry.line + 1;
        lfOffset = nextEntry.nextLfOffset;
      } else {
        peekedLine = nextEntry;
      }
    }
  }

  return headings;
}
