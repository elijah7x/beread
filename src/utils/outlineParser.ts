import {
  createHeadingSlugger,
  stripInlineMarkdownForSlug,
} from './markdownLink';

export interface OutlineHeadingItem {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  line: number;
  fromOffset: number;
}

const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const FRONTMATTER_OPEN_RE = /^(?:\uFEFF)?---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const HTML_END_TOKEN_OPENERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^ {0,3}<!--/, '-->'],
  [/^ {0,3}<!\[CDATA\[/, ']]>'],
  [/^ {0,3}<\?/, '?>'],
  [/^ {0,3}<![A-Z]/, '>'],
];
const HTML_BLOCK_OPEN_RE = /^ {0,3}<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/;

const THEMATIC_BREAK_RE =
  /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const LIST_ITEM_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const REF_OR_FOOTNOTE_DEF_RE = /^ {0,3}\[[^\]]+\]:/;
const MATH_FENCE_RE = /^ {0,3}\$\$[ \t]*$/;
const GFM_TABLE_SEP_RE =
  /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;

const RAW_TEXT_HTML_TAGS = new Set(['style', 'script', 'pre', 'textarea']);

const BALANCED_HTML_BLOCK_TAGS = new Set([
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
  'iframe',
  'form',
  'main',
  'canvas',
  'blockquote',
  'ul',
  'ol',
  'dl',
  'template',
  'video',
  'audio',
  'picture',
  'dialog',
  'fieldset',
  'address',
  'center',
  'search',
  'menu',
  'noscript',
  'object',
  'math',
]);

const OTHER_HTML_BLOCK_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'dt',
  'dd',
  'tr',
  'td',
  'th',
  'thead',
  'tbody',
  'tfoot',
  'caption',
  'colgroup',
  'col',
  'figcaption',
  'summary',
  'legend',
  'optgroup',
  'option',
  'param',
  'source',
  'track',
  'base',
  'basefont',
  'body',
  'dir',
  'frame',
  'frameset',
  'head',
  'html',
  'link',
  'menuitem',
  'noframes',
  'title',
]);

const VOID_HTML_BLOCK_TAGS = new Set([
  'hr',
  'base',
  'basefont',
  'col',
  'frame',
  'link',
  'param',
  'source',
  'track',
]);

const TAG_BALANCE_RE_CACHE = new Map<string, RegExp>();
const RAW_TEXT_CLOSE_RE_CACHE = new Map<string, RegExp>();

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function leadingIndentColumns(line: string): number {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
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

function stripAtxClosingHashes(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /^#+$/.test(trimmed)) {
    return '';
  }
  return trimmed.replace(/[ \t]+#+$/, '').trimEnd();
}

/**
 * Strips inline Markdown syntax and HTML tags from raw heading text to produce
 * clean, human-readable text for outline labels and heading slugs.
 */
export function stripInlineMarkdownForOutline(raw: string): string {
  return stripInlineMarkdownForSlug(raw, { stripClosingHashes: false });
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
  let htmlEndToken: string | null = null;
  let htmlBlockTag: string | null = null;
  let htmlBlockDepth = 0;
  let inBlankTerminatedHtmlBlock = false;
  let blankHtmlCloseTag: string | null = null;
  let inParagraph = false;

  while (pos <= len) {
    const entry =
      peekedLine !== null ? peekedLine : readLine(pos, lineNum, lfOffset);
    peekedLine = null;
    pos = entry.nextPos;
    lineNum = entry.line + 1;
    lfOffset = entry.nextLfOffset;

    const lineText =
      entry.line === 1 && entry.text.charCodeAt(0) === 0xfeff
        ? entry.text.slice(1)
        : entry.text;
    const isBlank = lineText.trim().length === 0;

    // 1. Inside fenced code block
    if (fenceChar !== null) {
      const closeMatch = lineText.match(FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    // 2. Inside multi-line HTML comment / PI / declaration / CDATA
    if (htmlEndToken !== null) {
      if (lineText.includes(htmlEndToken)) {
        htmlEndToken = null;
      }
      continue;
    }

    // 3. Inside top-level raw-text or balanced HTML block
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

    // 4. Inside blank-line-terminated HTML block (CommonMark Type 6 / unclosed tag)
    if (inBlankTerminatedHtmlBlock) {
      if (isBlank) {
        inBlankTerminatedHtmlBlock = false;
        blankHtmlCloseTag = null;
      } else if (
        blankHtmlCloseTag !== null &&
        getRawTextCloseRegex(blankHtmlCloseTag).test(lineText)
      ) {
        inBlankTerminatedHtmlBlock = false;
        blankHtmlCloseTag = null;
      }
      continue;
    }

    // 5. Blank line ends any active paragraph (and preserves indented code continuation)
    if (isBlank) {
      inParagraph = false;
      continue;
    }

    const indentCols = leadingIndentColumns(lineText);

    // 6. Indented code block (4+ columns) or lazy continuation line of an active paragraph
    if (indentCols >= 4) {
      continue;
    }

    // 7. Fenced code block start
    const fenceOpen = lineText.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const ch = fenceOpen[1][0] as '`' | '~';
      const info = fenceOpen[2];
      if (ch !== '`' || !info.includes('`')) {
        inParagraph = false;
        fenceChar = ch;
        fenceLen = fenceOpen[1].length;
        continue;
      }
    }

    // 8. HTML comment / CDATA / PI / declaration start
    let matchedHtmlOpener = false;
    for (const [openerRe, endToken] of HTML_END_TOKEN_OPENERS) {
      if (openerRe.test(lineText)) {
        inParagraph = false;
        if (!lineText.includes(endToken)) {
          htmlEndToken = endToken;
        }
        matchedHtmlOpener = true;
        break;
      }
    }
    if (matchedHtmlOpener) {
      continue;
    }

    // 9. Top-level HTML block start
    const htmlOpen = lineText.match(HTML_BLOCK_OPEN_RE);
    if (htmlOpen) {
      const isClosingTag = htmlOpen[1] === '/';
      const tagName = htmlOpen[2].toLowerCase();
      if (RAW_TEXT_HTML_TAGS.has(tagName)) {
        inParagraph = false;
        if (!isClosingTag) {
          const closeRe = getRawTextCloseRegex(tagName);
          if (!closeRe.test(lineText)) {
            htmlBlockTag = tagName;
            htmlBlockDepth = 1;
          }
        }
        continue;
      }
      if (BALANCED_HTML_BLOCK_TAGS.has(tagName)) {
        inParagraph = false;
        if (!isClosingTag) {
          const { delta, matchedAny } = countTagBalanceOnLine(lineText, tagName);
          if (delta > 0 || !matchedAny) {
            const closeRe = getRawTextCloseRegex(tagName);
            if (pos <= len && closeRe.test(markdown.slice(pos))) {
              htmlBlockTag = tagName;
              htmlBlockDepth = matchedAny ? delta : 1;
            } else {
              inBlankTerminatedHtmlBlock = true;
              blankHtmlCloseTag = tagName;
            }
          }
        }
        continue;
      }
      if (OTHER_HTML_BLOCK_TAGS.has(tagName)) {
        inParagraph = false;
        if (!isClosingTag && !VOID_HTML_BLOCK_TAGS.has(tagName)) {
          const { delta, matchedAny } = countTagBalanceOnLine(lineText, tagName);
          if (delta > 0 || !matchedAny) {
            inBlankTerminatedHtmlBlock = true;
            blankHtmlCloseTag = tagName;
          }
        }
        continue;
      }
    }

    // 10. ATX heading
    const atxMatch = lineText.match(ATX_HEADING_RE);
    if (atxMatch) {
      inParagraph = false;
      const level = atxMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const rawContent = atxMatch[2] ? stripAtxClosingHashes(atxMatch[2]) : '';
      const cleanText = rawContent ? stripInlineMarkdownForOutline(rawContent) : '';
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

    // 11. Non-paragraph block constructs terminate any active paragraph
    if (
      THEMATIC_BREAK_RE.test(lineText) ||
      BLOCKQUOTE_RE.test(lineText) ||
      LIST_ITEM_RE.test(lineText) ||
      MATH_FENCE_RE.test(lineText) ||
      GFM_TABLE_SEP_RE.test(lineText) ||
      (!inParagraph && REF_OR_FOOTNOTE_DEF_RE.test(lineText))
    ) {
      inParagraph = false;
      continue;
    }

    // 12. Active paragraph line (Setext underline headings are intentionally disabled)
    inParagraph = true;
  }

  return headings;
}
