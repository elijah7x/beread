import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  Prec,
  type ChangeSpec,
  type Extension,
  type SelectionRange,
  type Text,
} from '@codemirror/state';
import { EditorView, keymap, type KeyBinding } from '@codemirror/view';
import {
  serializeGfmTable,
  type ParsedGfmTable,
  type TableAlignment,
} from './tableParser';
import {
  blockWidgetsBlocksFacet,
  blockWidgetsInstalledFacet,
  hasPendingBlockRescan,
} from './blockWidgets';

export type HeadingLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type ListKind = 'bullet' | 'ordered' | 'task';

export interface LivePreviewKeymapHandlers {
  onOpenLinkPopover?: (view: EditorView) => void;
  onSendToAi?: (view: EditorView) => void;
  sendToAiKey?: string | null;
  suppressedFormattingKeys?: ReadonlySet<string>;
}

function countCharsLeft(docText: string, pos: number, char: string): number {
  let count = 0;
  let i = pos - 1;
  while (i >= 0 && docText[i] === char) {
    count += 1;
    i -= 1;
  }
  return count;
}

function countCharsRight(docText: string, pos: number, char: string): number {
  let count = 0;
  let i = pos;
  while (i < docText.length && docText[i] === char) {
    count += 1;
    i += 1;
  }
  return count;
}

function isWrappedOutside(
  state: EditorView['state'],
  from: number,
  to: number,
  marker: string
): boolean {
  const mLen = marker.length;
  if (from < mLen || to + mLen > state.doc.length) {
    return false;
  }
  const before = state.doc.sliceString(from - mLen, from);
  const after = state.doc.sliceString(to, to + mLen);
  if (before !== marker || after !== marker) {
    return false;
  }

  // Distinguish single `*` (italic) from `**` (bold) so toggling italic on
  // `**word**` wraps into `***word***` instead of corrupting bold markers.
  if (marker === '*') {
    const line = state.doc.lineAt(from);
    const leftCount = countCharsLeft(line.text, from - line.from, '*');
    const endLine = state.doc.lineAt(to);
    const rightCount = countCharsRight(endLine.text, to - endLine.from, '*');
    return leftCount % 2 === 1 && rightCount % 2 === 1;
  }

  return true;
}

function isWrappedInside(selected: string, marker: string): boolean {
  const mLen = marker.length;
  if (selected.length < mLen * 2) return false;
  if (!selected.startsWith(marker) || !selected.endsWith(marker)) {
    return false;
  }

  if (marker === '*') {
    const leftCount = countCharsRight(selected, 0, '*');
    const rightCount = countCharsLeft(selected, selected.length, '*');
    return leftCount % 2 === 1 && rightCount % 2 === 1;
  }

  return true;
}

/**
 * Toggles inline Markdown markers (`**`, `*`, `~~`, `` ` ``, `==`) around the
 * current selection, unwrapping if already wrapped, or inserting an empty pair
 * with the cursor centered when collapsed.
 */
export function toggleInlineWrap(view: EditorView, marker: string): boolean {
  if (!marker) return false;
  const mLen = marker.length;

  const tr = view.state.changeByRange((range) => {
    const { from, to } = range;

    if (from === to) {
      if (isWrappedOutside(view.state, from, to, marker)) {
        return {
          changes: { from: from - mLen, to: to + mLen, insert: '' },
          range: EditorSelection.cursor(from - mLen),
        };
      }
      return {
        changes: { from, to, insert: `${marker}${marker}` },
        range: EditorSelection.cursor(from + mLen),
      };
    }

    if (isWrappedOutside(view.state, from, to, marker)) {
      return {
        changes: [
          { from: from - mLen, to: from, insert: '' },
          { from: to, to: to + mLen, insert: '' },
        ],
        range: EditorSelection.range(from - mLen, to - mLen),
      };
    }

    const selected = view.state.doc.sliceString(from, to);
    if (isWrappedInside(selected, marker)) {
      const inner = selected.slice(mLen, selected.length - mLen);
      return {
        changes: { from, to, insert: inner },
        range: EditorSelection.range(from, to - mLen * 2),
      };
    }

    return {
      changes: { from, to, insert: `${marker}${selected}${marker}` },
      range: EditorSelection.range(from + mLen, to + mLen),
    };
  });

  view.dispatch({ ...tr, userEvent: 'input' });
  return true;
}

function collectSelectedLineNumbers(view: EditorView): number[] {
  const { doc, selection } = view.state;
  const lineNums = new Set<number>();
  for (const range of selection.ranges) {
    const startLine = doc.lineAt(range.from).number;
    const endPos =
      range.to > range.from && doc.lineAt(range.to).from === range.to
        ? range.to - 1
        : range.to;
    const endLine = doc.lineAt(endPos).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      lineNums.add(ln);
    }
  }
  return Array.from(lineNums).sort((a, b) => a - b);
}

function dispatchLineChanges(
  view: EditorView,
  changes: ChangeSpec[],
  userEvent: string
): boolean {
  if (changes.length === 0) return true;
  const changeSet = view.state.changes(changes);
  const mappedRanges: SelectionRange[] = view.state.selection.ranges.map(
    (range) => {
      if (range.empty) {
        return EditorSelection.cursor(changeSet.mapPos(range.head, 1));
      }
      return EditorSelection.range(
        changeSet.mapPos(range.anchor, 1),
        changeSet.mapPos(range.head, 1)
      );
    }
  );
  view.dispatch({
    changes: changeSet,
    selection: EditorSelection.create(
      mappedRanges,
      view.state.selection.mainIndex
    ),
    userEvent,
  });
  return true;
}

const HEADING_PREFIX_RE = /^([ \t]{0,3})(#{1,6})([ \t]+|$)/;

function stripLineBom(line: { number: number; text: string; from: number }): {
  cleanText: string;
  contentFrom: number;
} {
  const bomLen = line.number === 1 && line.text.charCodeAt(0) === 0xfeff ? 1 : 0;
  return {
    cleanText: bomLen > 0 ? line.text.slice(bomLen) : line.text,
    contentFrom: line.from + bomLen,
  };
}

/**
 * Sets or toggles ATX heading level (1..6) on selected lines, or clears heading
 * syntax when `level === 0`.
 */
export function toggleHeadingLevel(
  view: EditorView,
  level: HeadingLevel
): boolean {
  const lineNumbers = collectSelectedLineNumbers(view);
  const changes: ChangeSpec[] = [];

  for (const ln of lineNumbers) {
    const line = view.state.doc.line(ln);
    const { cleanText, contentFrom } = stripLineBom(line);
    const match = cleanText.match(HEADING_PREFIX_RE);
    if (level === 0) {
      if (match) {
        changes.push({
          from: contentFrom + match[1].length,
          to: contentFrom + match[0].length,
          insert: '',
        });
      }
      continue;
    }

    const desired = `${'#'.repeat(level)} `;
    if (match) {
      changes.push({
        from: contentFrom + match[1].length,
        to: contentFrom + match[0].length,
        insert: match[2].length === level ? '' : desired,
      });
    } else {
      const indent = cleanText.match(/^[ \t]{0,3}/)?.[0] ?? '';
      const insertPos = contentFrom + indent.length;
      changes.push({ from: insertPos, to: insertPos, insert: desired });
    }
  }

  return dispatchLineChanges(view, changes, 'input');
}

const LIST_PREFIX_PATTERNS: ReadonlyArray<readonly [ListKind, RegExp]> = [
  ['task', /^([ \t]*)([-*+])[ \t]+\[[ xX]\](?:[ \t]+|$)/],
  ['bullet', /^([ \t]*)([-*+])(?:[ \t]+|$)/],
  ['ordered', /^([ \t]*)(\d+)([.)])(?:[ \t]+|$)/],
];

function detectLineListPrefix(
  lineText: string
): { kind: ListKind; indent: string; prefixLen: number } | null {
  for (const [kind, re] of LIST_PREFIX_PATTERNS) {
    const match = lineText.match(re);
    if (match) {
      return { kind, indent: match[1], prefixLen: match[0].length };
    }
  }
  return null;
}

/**
 * Toggles bullet (`- `), ordered (`1. `), or task (`- [ ] `) list prefixes
 * across selected lines.
 */
export function toggleListType(view: EditorView, kind: ListKind): boolean {
  const lineNumbers = collectSelectedLineNumbers(view);
  const lines = lineNumbers.map((ln) => view.state.doc.line(ln));
  const targetLines =
    lines.length > 1 ? lines.filter((l) => l.text.trim().length > 0) : lines;
  if (targetLines.length === 0) return true;

  const allMatchKind = targetLines.every(
    (line) => detectLineListPrefix(stripLineBom(line).cleanText)?.kind === kind
  );

  const changes: ChangeSpec[] = [];
  let orderedCounter = 1;

  for (const line of targetLines) {
    const { cleanText, contentFrom } = stripLineBom(line);
    const existing = detectLineListPrefix(cleanText);
    if (allMatchKind && existing) {
      changes.push({
        from: contentFrom + existing.indent.length,
        to: contentFrom + existing.prefixLen,
        insert: '',
      });
      continue;
    }

    const indent = existing
      ? existing.indent
      : (cleanText.match(/^[ \t]*/)?.[0] ?? '');
    const replaceFrom = contentFrom + indent.length;
    const replaceTo = existing ? contentFrom + existing.prefixLen : replaceFrom;
    const marker =
      kind === 'bullet'
        ? '- '
        : kind === 'task'
          ? '- [ ] '
          : `${orderedCounter++}. `;

    changes.push({ from: replaceFrom, to: replaceTo, insert: marker });
  }

  return dispatchLineChanges(view, changes, 'input');
}

const BLOCKQUOTE_PREFIX_RE = /^([ \t]*)>[ \t]?/;

/**
 * Toggles blockquote (`> `) prefix on selected lines.
 */
export function toggleBlockquote(view: EditorView): boolean {
  const lineNumbers = collectSelectedLineNumbers(view);
  const lines = lineNumbers.map((ln) => view.state.doc.line(ln));
  if (lines.length === 0) return true;

  const allQuoted = lines.every((line) =>
    BLOCKQUOTE_PREFIX_RE.test(stripLineBom(line).cleanText)
  );
  const changes: ChangeSpec[] = [];

  for (const line of lines) {
    const { cleanText, contentFrom } = stripLineBom(line);
    if (allQuoted) {
      const match = cleanText.match(BLOCKQUOTE_PREFIX_RE);
      if (match) {
        changes.push({
          from: contentFrom + match[1].length,
          to: contentFrom + match[0].length,
          insert: '',
        });
      }
    } else {
      const indent = cleanText.match(/^[ \t]*/)?.[0] ?? '';
      const pos = contentFrom + indent.length;
      changes.push({ from: pos, to: pos, insert: '> ' });
    }
  }

  return dispatchLineChanges(view, changes, 'input');
}

const MAX_FRONTMATTER_SCAN_LINES = 200;
const FRONTMATTER_OPEN_RE = /^(?:\uFEFF)?---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const CODE_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CODE_FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function hasClosingDisplayMathDelimiter(doc: Text, fromLine: number): boolean {
  for (let ln = fromLine; ln <= doc.lines; ln++) {
    if (doc.line(ln).text.trim() === '$$') {
      return true;
    }
  }
  return false;
}

function isSingleLineDisplayMathText(trimmed: string): boolean {
  if (
    trimmed.length < 5 ||
    !trimmed.startsWith('$$') ||
    !trimmed.endsWith('$$')
  ) {
    return false;
  }
  const inner = trimmed.slice(2, -2).trim();
  return inner.length > 0 && !inner.includes('$$');
}

function isLineInFrontmatterOrCodeFence(doc: Text, lineNumber: number): boolean {
  if (lineNumber < 1 || lineNumber > doc.lines) return false;

  let frontmatterEndLine = 0;
  if (doc.lines >= 2 && FRONTMATTER_OPEN_RE.test(doc.line(1).text)) {
    const scanLimit = Math.min(doc.lines, MAX_FRONTMATTER_SCAN_LINES);
    for (let ln = 2; ln <= scanLimit; ln++) {
      if (FRONTMATTER_CLOSE_RE.test(doc.line(ln).text)) {
        frontmatterEndLine = ln;
        break;
      }
    }
  }

  if (frontmatterEndLine > 0 && lineNumber <= frontmatterEndLine) {
    return true;
  }

  let openFenceChar: '`' | '~' | null = null;
  let openFenceLen = 0;
  let inMathBlock = false;
  for (let ln = frontmatterEndLine + 1; ln <= lineNumber; ln++) {
    const text = stripLineBom(doc.line(ln)).cleanText;

    if (openFenceChar !== null) {
      if (ln === lineNumber) return true;
      const closeMatch = text.match(CODE_FENCE_CLOSE_RE);
      if (
        closeMatch &&
        closeMatch[1][0] === openFenceChar &&
        closeMatch[1].length >= openFenceLen
      ) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      continue;
    }

    if (inMathBlock) {
      if (ln === lineNumber) {
        return text.trim() === '$$' || hasClosingDisplayMathDelimiter(doc, ln + 1);
      }
      if (text.trim() === '$$') {
        inMathBlock = false;
      }
      continue;
    }

    const trimmed = text.trim();
    if (trimmed === '$$') {
      if (hasClosingDisplayMathDelimiter(doc, ln + 1)) {
        inMathBlock = true;
        if (ln === lineNumber) return true;
      }
      continue;
    }
    if (ln === lineNumber && isSingleLineDisplayMathText(trimmed)) {
      return true;
    }

    const openMatch = text.match(CODE_FENCE_OPEN_RE);
    if (openMatch) {
      const fence = openMatch[1];
      const ch = fence[0] as '`' | '~';
      const info = openMatch[2] ?? '';
      if (ch === '~' || !info.includes('`')) {
        openFenceChar = ch;
        openFenceLen = fence.length;
        if (ln === lineNumber) return true;
      }
    }
  }

  return false;
}

function isLineInFrontmatterOrCodeFenceViaBlocks(
  state: EditorView['state'],
  line: { from: number; to: number; number: number }
): boolean {
  if (
    !state.facet(blockWidgetsInstalledFacet) ||
    hasPendingBlockRescan(state)
  ) {
    return isLineInFrontmatterOrCodeFence(state.doc, line.number);
  }
  const blocks = state.facet(blockWidgetsBlocksFacet);
  if (blocks.length === 0) {
    return false;
  }

  let lo = 0;
  let hi = blocks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const block = blocks[mid];
    if (line.to < block.from) {
      hi = mid - 1;
    } else if (line.from > block.to) {
      lo = mid + 1;
    } else {
      return (
        block.kind === 'frontmatter' ||
        block.kind === 'code' ||
        block.kind === 'diagram' ||
        (block.kind === 'html' && block.slice.isFencedRender === true)
      );
    }
  }
  return false;
}

function isPosInCodeOrFrontmatter(
  state: EditorView['state'],
  line: { from: number; to: number; number: number; text: string },
  pos: number
): boolean {
  if (isLineInFrontmatterOrCodeFenceViaBlocks(state, line)) {
    return true;
  }
  const tree = syntaxTree(state);
  if (tree.length > 0) {
    for (const resolved of [
      tree.resolveInner(pos, -1),
      tree.resolveInner(line.from, 1),
    ]) {
      for (let cur: typeof resolved | null = resolved; cur; cur = cur.parent) {
        if (
          cur.name === 'CodeBlock' ||
          cur.name === 'FencedCode' ||
          cur.name === 'CodeText' ||
          cur.name === 'CodeMark' ||
          cur.name === 'CodeInfo' ||
          cur.name === 'HTMLBlock'
        ) {
          return true;
        }
      }
    }
    return false;
  }

  const { cleanText } = stripLineBom(line);
  if (/^(?: {4,}|\t)/.test(cleanText)) {
    if (line.number === 1) return true;
    const prev = stripLineBom(state.doc.line(line.number - 1)).cleanText;
    if (
      prev.trim().length === 0 ||
      !/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>)/.test(prev)
    ) {
      return true;
    }
  }
  return false;
}

const SMART_ENTER_TASK_RE =
  /^((?:[ \t]*>[ \t]?)*)([ \t]*)(?:([-*+])|(\d+)([.)]))[ \t]+\[[ xX]\](?:([ \t]+)|$)/;
const SMART_ENTER_BULLET_RE =
  /^((?:[ \t]*>[ \t]?)*)([ \t]*)([-*+])([ \t]+)/;
const SMART_ENTER_ORDERED_RE =
  /^((?:[ \t]*>[ \t]?)*)([ \t]*)(\d+)([.)])([ \t]+)/;
const SMART_ENTER_QUOTE_RE = /^([ \t]*(?:>[ \t]?)+)/;

function normalizeQuoteChain(raw: string): string {
  return raw.replace(/[ \t]+/g, '');
}

function buildOrderedRenumberChanges(
  doc: Text,
  afterLineNumber: number,
  quotePrefix: string,
  indent: string,
  delimiter: string,
  expectedOldStart: number,
  nextAssignedStart: number
): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  const targetQuotes = normalizeQuoteChain(quotePrefix);
  let expectedOld = expectedOldStart;
  let assigned = nextAssignedStart;

  for (let ln = afterLineNumber + 1; ln <= doc.lines; ln += 1) {
    const nextLine = doc.line(ln);
    const { cleanText, contentFrom } = stripLineBom(nextLine);
    if (cleanText.trim().length === 0) break;

    const sibling = cleanText.match(SMART_ENTER_ORDERED_RE);
    if (sibling) {
      const sibQuotes = normalizeQuoteChain(sibling[1]);
      if (sibQuotes !== targetQuotes) break;
      if (sibling[2].length > indent.length) continue;
      if (sibling[2] !== indent || sibling[4] !== delimiter) break;
      const oldNum = parseInt(sibling[3], 10);
      if (oldNum !== expectedOld) break;
      if (oldNum !== assigned) {
        const digitsFrom = contentFrom + sibling[1].length + sibling[2].length;
        changes.push({
          from: digitsFrom,
          to: digitsFrom + sibling[3].length,
          insert: String(assigned),
        });
      }
      expectedOld += 1;
      assigned += 1;
      continue;
    }

    const childLine = cleanText.match(/^((?:[ \t]*>[ \t]?)*)([ \t]*)\S/);
    if (
      childLine &&
      normalizeQuoteChain(childLine[1]) === targetQuotes &&
      childLine[2].length > indent.length
    ) {
      continue;
    }
    break;
  }

  return changes;
}

/**
 * Continues bullet, ordered (auto-incremented + renumbered), task (always
 * unchecked), and blockquote lines on Enter; clears or peels the prefix when
 * Enter is pressed on an empty prefix line.
 */
export function handleSmartEnter(view: EditorView): boolean {
  if (view.composing) return false;
  if (view.state.selection.ranges.length !== 1) return false;
  const range = view.state.selection.main;
  if (!range.empty) return false;

  const pos = range.head;
  const line = view.state.doc.lineAt(pos);
  if (isPosInCodeOrFrontmatter(view.state, line, pos)) {
    return false;
  }
  const { cleanText: text, contentFrom } = stripLineBom(line);
  const col = pos - contentFrom;
  if (col < 0) return false;

  const clearOrPeelQuote = (
    quotePrefix = '',
    extraChanges: ChangeSpec[] = []
  ) => {
    if (quotePrefix.length > 0) {
      const normalizedQuote = quotePrefix.endsWith(' ')
        ? quotePrefix
        : `${quotePrefix} `;
      view.dispatch({
        changes: [
          { from: contentFrom, to: line.to, insert: normalizedQuote },
          ...extraChanges,
        ],
        selection: EditorSelection.cursor(
          contentFrom + normalizedQuote.length
        ),
        userEvent: 'input',
      });
      return true;
    }
    view.dispatch({
      changes: [
        { from: contentFrom, to: line.to, insert: '' },
        ...extraChanges,
      ],
      selection: EditorSelection.cursor(contentFrom),
      userEvent: 'input',
    });
    return true;
  };
  const continueLine = (
    insert: string,
    replaceTo = pos,
    extraChanges: ChangeSpec[] = []
  ) => {
    view.dispatch({
      changes: [
        { from: pos, to: replaceTo, insert },
        ...extraChanges,
      ],
      selection: EditorSelection.cursor(pos + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  };

  // 1. Task list (unordered, ordered, and quoted; must precede bullet/ordered/quote)
  const taskMatch = text.match(SMART_ENTER_TASK_RE);
  if (taskMatch) {
    const trailingSpaceLen = taskMatch[6]?.length ?? 0;
    const fullPrefixEnd = taskMatch[0].length;
    if (col >= fullPrefixEnd - trailingSpaceLen) {
      const orderedNum = taskMatch[4] ? parseInt(taskMatch[4], 10) : null;
      const orderedDelim = taskMatch[5] ?? '';
      if (text.slice(fullPrefixEnd).trim().length === 0) {
        const renumber =
          orderedNum !== null
            ? buildOrderedRenumberChanges(
                view.state.doc,
                line.number,
                taskMatch[1],
                taskMatch[2],
                orderedDelim,
                orderedNum + 1,
                orderedNum
              )
            : [];
        return clearOrPeelQuote(taskMatch[1], renumber);
      }
      const nextMarker = taskMatch[3]
        ? taskMatch[3]
        : `${orderedNum! + 1}${orderedDelim}`;
      const renumber =
        orderedNum !== null
          ? buildOrderedRenumberChanges(
              view.state.doc,
              line.number,
              taskMatch[1],
              taskMatch[2],
              orderedDelim,
              orderedNum + 1,
              orderedNum + 2
            )
          : [];
      const replaceTo = col < fullPrefixEnd ? contentFrom + fullPrefixEnd : pos;
      return continueLine(
        `\n${taskMatch[1]}${taskMatch[2]}${nextMarker} [ ] `,
        replaceTo,
        renumber
      );
    }
  }

  // 2. Bullet list (including quoted bullet lists `> - item`)
  const bulletMatch = text.match(SMART_ENTER_BULLET_RE);
  if (bulletMatch && col >= bulletMatch[0].length) {
    if (text.slice(bulletMatch[0].length).trim().length === 0) {
      return clearOrPeelQuote(bulletMatch[1]);
    }
    return continueLine(
      `\n${bulletMatch[1]}${bulletMatch[2]}${bulletMatch[3]} `
    );
  }

  // 3. Ordered list (including quoted ordered lists `> 1. item` + sibling renumbering)
  const orderedMatch = text.match(SMART_ENTER_ORDERED_RE);
  if (orderedMatch && col >= orderedMatch[0].length) {
    const curNum = parseInt(orderedMatch[3], 10);
    const delim = orderedMatch[4];
    if (text.slice(orderedMatch[0].length).trim().length === 0) {
      const renumber = buildOrderedRenumberChanges(
        view.state.doc,
        line.number,
        orderedMatch[1],
        orderedMatch[2],
        delim,
        curNum + 1,
        curNum
      );
      return clearOrPeelQuote(orderedMatch[1], renumber);
    }
    const renumber = buildOrderedRenumberChanges(
      view.state.doc,
      line.number,
      orderedMatch[1],
      orderedMatch[2],
      delim,
      curNum + 1,
      curNum + 2
    );
    return continueLine(
      `\n${orderedMatch[1]}${orderedMatch[2]}${curNum + 1}${delim} `,
      pos,
      renumber
    );
  }

  // 4. Blockquote
  const quoteMatch = text.match(SMART_ENTER_QUOTE_RE);
  if (quoteMatch && col >= quoteMatch[0].length) {
    if (text.slice(quoteMatch[0].length).trim().length === 0) {
      return clearOrPeelQuote();
    }
    const prefix = quoteMatch[1].endsWith(' ')
      ? quoteMatch[1]
      : `${quoteMatch[1]} `;
    return continueLine(`\n${prefix}`);
  }

  return false;
}

const INDENT_UNIT = '  ';

/**
 * Indents or outdents selected lines by 2 spaces. Always returns `true` so Tab
 * never moves focus out of the editor.
 */
export function handleTabIndent(
  view: EditorView,
  direction: 'indent' | 'outdent'
): boolean {
  if (view.composing) return false;
  const lineNumbers = collectSelectedLineNumbers(view);
  const changes: ChangeSpec[] = [];

  for (const ln of lineNumbers) {
    const line = view.state.doc.line(ln);
    if (direction === 'indent') {
      changes.push({ from: line.from, to: line.from, insert: INDENT_UNIT });
    } else {
      if (line.text.startsWith('  ')) {
        changes.push({ from: line.from, to: line.from + 2, insert: '' });
      } else if (line.text.startsWith('\t') || line.text.startsWith(' ')) {
        changes.push({ from: line.from, to: line.from + 1, insert: '' });
      }
    }
  }

  if (changes.length > 0) {
    dispatchLineChanges(view, changes, 'input.indent');
  }
  return true;
}

const BACKSPACE_TASK_RE =
  /^((?:[ \t]*>[ \t]?)*[ \t]*)((?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]*)$/;
const BACKSPACE_BULLET_RE = /^((?:[ \t]*>[ \t]?)*[ \t]*)([-*+][ \t]+)$/;
const BACKSPACE_ORDERED_RE = /^((?:[ \t]*>[ \t]?)*[ \t]*)(\d+[.)][ \t]+)$/;
const BACKSPACE_HEADING_RE = /^([ \t]{0,3})(#{1,6}[ \t]+)$/;
const BACKSPACE_QUOTE_RE = /^([ \t]*(?:>[ \t]?)*)(>[ \t]?)$/;

/**
 * Cleanly removes a list, task, blockquote, or heading prefix when Backspace is
 * pressed with the cursor positioned immediately after the prefix.
 */
export function handleSmartBackspace(view: EditorView): boolean {
  if (view.composing) return false;
  if (view.state.selection.ranges.length !== 1) return false;
  const range = view.state.selection.main;
  if (!range.empty) return false;

  const pos = range.head;
  const line = view.state.doc.lineAt(pos);
  const { cleanText, contentFrom } = stripLineBom(line);
  const col = pos - contentFrom;
  if (col <= 0) return false;
  if (isPosInCodeOrFrontmatter(view.state, line, pos)) {
    return false;
  }

  const before = cleanText.slice(0, col);
  const after = cleanText.slice(col);

  const taskMatch = before.match(BACKSPACE_TASK_RE);
  if (taskMatch) {
    const hasTrailingWsInBefore = /[ \t]$/.test(taskMatch[2]);
    const hasLeadingWsInAfter = /^[ \t]/.test(after);
    if (hasTrailingWsInBefore || after.length === 0 || hasLeadingWsInAfter) {
      const removeFrom = contentFrom + taskMatch[1].length;
      const removeTo =
        !hasTrailingWsInBefore && hasLeadingWsInAfter ? pos + 1 : pos;
      view.dispatch({
        changes: { from: removeFrom, to: removeTo, insert: '' },
        selection: EditorSelection.cursor(removeFrom),
        userEvent: 'delete.backward',
      });
      return true;
    }
  }

  const match =
    before.match(BACKSPACE_BULLET_RE) ??
    before.match(BACKSPACE_ORDERED_RE) ??
    before.match(BACKSPACE_HEADING_RE) ??
    before.match(BACKSPACE_QUOTE_RE);

  if (!match) return false;

  const removeFrom = contentFrom + match[1].length;
  view.dispatch({
    changes: { from: removeFrom, to: pos, insert: '' },
    selection: EditorSelection.cursor(removeFrom),
    userEvent: 'delete.backward',
  });
  return true;
}

/**
 * Returns true if `text` is a single well-formed http(s) or mailto URL.
 */
export function isLikelyUrl(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (!/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return false;

  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const host = url.hostname;
      return host === 'localhost' || (host.includes('.') && !host.startsWith('.') && !host.endsWith('.'));
    }
    if (url.protocol === 'mailto:') {
      const addr = trimmed.slice('mailto:'.length).split('?')[0];
      return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr);
    }
    return false;
  } catch {
    return false;
  }
}

const SKIPPED_HTML_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'META', 'LINK', 'TITLE', 'HEAD', 'TEMPLATE', 'INPUT',
]);

const BLOCK_HTML_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'DL', 'DT', 'DD',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'UL',
]);

const INLINE_WRAP_MARKERS: Record<string, string> = {
  STRONG: '**',
  B: '**',
  EM: '*',
  I: '*',
  DEL: '~~',
  S: '~~',
  STRIKE: '~~',
  MARK: '==',
};

function wrapInlineMarker(content: string, marker: string): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  const leadSpace = /^\s/.test(content) ? ' ' : '';
  const trailSpace = /\s$/.test(content) ? ' ' : '';
  return `${leadSpace}${marker}${trimmed}${marker}${trailSpace}`;
}

function maxBacktickRun(text: string): number {
  const runs = text.match(/`+/g);
  return runs ? Math.max(...runs.map((r) => r.length)) : 0;
}

function formatInlineCode(codeText: string): string {
  if (!codeText) return '';
  const fence = '`'.repeat(maxBacktickRun(codeText) + 1);
  const needsSpace =
    codeText.startsWith('`') ||
    codeText.endsWith('`') ||
    (codeText.startsWith(' ') && codeText.endsWith(' ') && codeText.trim().length > 0);
  return needsSpace ? `${fence} ${codeText} ${fence}` : `${fence}${codeText}${fence}`;
}

function detectCodeLanguage(codeEl: Element | null, preEl: Element): string {
  const className = `${codeEl?.getAttribute('class') ?? ''} ${preEl.getAttribute('class') ?? ''}`;
  return className.match(/(?:^|\s)(?:language-|lang-)([a-zA-Z0-9_+#.-]+)/)?.[1] ?? '';
}

function formatFencedCode(codeText: string, language: string): string {
  const cleaned = codeText.replace(/\r\n/g, '\n').replace(/\n$/, '');
  const fence = '`'.repeat(Math.max(3, maxBacktickRun(cleaned) + 1));
  return `${fence}${language}\n${cleaned}\n${fence}`;
}

function cleanInlineBlock(text: string): string {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
}

function extractAlignmentFromCell(cell: Element): TableAlignment {
  const value =
    cell.getAttribute('style')?.toLowerCase().match(/text-align\s*:\s*(left|center|right)/)?.[1] ??
    cell.getAttribute('align')?.toLowerCase().trim();
  return value === 'left' || value === 'center' || value === 'right' ? value : null;
}

function convertTableElement(tableEl: Element): string {
  const rowsData: { cells: string[]; alignments: TableAlignment[] }[] = [];
  for (const tr of Array.from(tableEl.querySelectorAll('tr'))) {
    if (tr.closest('table') !== tableEl) continue;
    const cellEls = Array.from(tr.children).filter(
      (el) => el.tagName === 'TH' || el.tagName === 'TD'
    );
    if (cellEls.length === 0) continue;
    rowsData.push({
      cells: cellEls.map((c) => convertInlineNodes(c).replace(/\s*\n\s*/g, '<br>').trim()),
      alignments: cellEls.map(extractAlignmentFromCell),
    });
  }
  if (rowsData.length === 0) return '';

  const colCount = Math.max(...rowsData.map((r) => r.cells.length));
  const parsed: ParsedGfmTable = {
    headers: Array.from({ length: colCount }, (_, c) => rowsData[0].cells[c] ?? ''),
    alignments: rowsData[0].alignments,
    rows: rowsData.slice(1).map((r) => r.cells),
    leadingIndent: '',
  };
  return serializeGfmTable(parsed);
}

function convertInlineNodes(parent: Node): string {
  let out = '';
  for (const node of Array.from(parent.childNodes)) {
    out += convertInlineNode(node);
  }
  return out;
}

function convertInlineNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? '').replace(/[ \t\r\n]+/g, ' ');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as Element;
  const tag = el.tagName;
  if (SKIPPED_HTML_TAGS.has(tag)) return '';

  const marker = INLINE_WRAP_MARKERS[tag];
  if (marker) return wrapInlineMarker(convertInlineNodes(el), marker);
  if (tag === 'BR') return '\n';
  if (tag === 'CODE') return formatInlineCode(el.textContent ?? '');
  if (tag === 'A') {
    const href = el.getAttribute('href')?.trim() ?? '';
    const label = convertInlineNodes(el).trim();
    return href ? `[${label || href}](${href})` : label;
  }
  if (tag === 'IMG') {
    const src = el.getAttribute('src')?.trim() ?? '';
    return src ? `![${el.getAttribute('alt')?.trim() ?? ''}](${src})` : '';
  }
  return convertInlineNodes(el);
}

function findLeadingCheckbox(liEl: Element): HTMLInputElement | null {
  for (const child of Array.from(liEl.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? '').trim().length === 0) continue;
      return null;
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      if (el.tagName === 'INPUT' && el.getAttribute('type')?.toLowerCase() === 'checkbox') {
        return el as HTMLInputElement;
      }
      return el.tagName === 'P' ? findLeadingCheckbox(el) : null;
    }
  }
  return null;
}

function convertListElement(listEl: Element, depth: number): string {
  const isOrdered = listEl.tagName === 'OL';
  const startAttr = isOrdered ? parseInt(listEl.getAttribute('start') ?? '1', 10) : 1;
  let index = Number.isFinite(startAttr) ? startAttr : 1;
  const indent = '  '.repeat(depth);
  const itemLines: string[] = [];

  for (const child of Array.from(listEl.children)) {
    if (child.tagName !== 'LI') continue;

    const checkbox = !isOrdered ? findLeadingCheckbox(child) : null;
    const marker = checkbox
      ? checkbox.checked || checkbox.hasAttribute('checked')
        ? '- [x] '
        : '- [ ] '
      : isOrdered
        ? `${index++}. `
        : '- ';

    const inlineParts: string[] = [];
    const nestedLists: string[] = [];

    for (const liChild of Array.from(child.childNodes)) {
      if (liChild.nodeType === Node.ELEMENT_NODE) {
        const childEl = liChild as Element;
        if (childEl.tagName === 'UL' || childEl.tagName === 'OL') {
          const nested = convertListElement(childEl, depth + 1);
          if (nested) nestedLists.push(nested);
          continue;
        }
        if (childEl.tagName === 'P') {
          const text = convertInlineNodes(childEl).trim();
          if (text) inlineParts.push(text);
          continue;
        }
      }
      inlineParts.push(convertInlineNode(liChild));
    }

    const itemText = inlineParts
      .join('')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n /g, '\n')
      .trim();

    itemLines.push(`${indent}${marker}${itemText}`.trimEnd(), ...nestedLists);
  }

  return itemLines.join('\n');
}

function convertBlockElement(el: Element): string {
  const tag = el.tagName;
  if (/^H[1-6]$/.test(tag)) {
    const text = convertInlineNodes(el).replace(/\s*\n\s*/g, ' ').trim();
    return text ? `${'#'.repeat(Number(tag[1]))} ${text}` : '';
  }
  if (tag === 'P') return cleanInlineBlock(convertInlineNodes(el));
  if (tag === 'HR') return '---';
  if (tag === 'PRE') {
    const codeEl = el.querySelector('code');
    return formatFencedCode((codeEl ?? el).textContent ?? '', detectCodeLanguage(codeEl, el));
  }
  if (tag === 'BLOCKQUOTE') {
    const inner = convertBlockChildren(el);
    return inner
      ? inner
          .split('\n')
          .map((line) => (line.length > 0 ? `> ${line}` : '>'))
          .join('\n')
      : '';
  }
  if (tag === 'UL' || tag === 'OL') return convertListElement(el, 0);
  if (tag === 'TABLE') return convertTableElement(el);
  return convertBlockChildren(el);
}

function convertBlockChildren(container: Node): string {
  const blocks: string[] = [];
  let inlineBuffer = '';

  const flushInline = () => {
    const cleaned = cleanInlineBlock(inlineBuffer);
    if (cleaned) blocks.push(cleaned);
    inlineBuffer = '';
  };

  for (const node of Array.from(container.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      inlineBuffer += (node.textContent ?? '').replace(/[ \t\r\n]+/g, ' ');
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;

    const el = node as Element;
    if (SKIPPED_HTML_TAGS.has(el.tagName)) continue;

    if (!BLOCK_HTML_TAGS.has(el.tagName)) {
      inlineBuffer += convertInlineNode(el);
      continue;
    }

    flushInline();
    const md = convertBlockElement(el);
    if (md) blocks.push(md);
  }

  flushInline();
  return blocks.join('\n\n');
}

/**
 * Converts clipboard/rich HTML into clean GFM Markdown using the browser's
 * built-in `DOMParser` without external dependencies.
 */
export function htmlToCleanMarkdown(html: string): string {
  if (!html || !html.trim()) return '';
  if (typeof DOMParser === 'undefined') {
    return html.replace(/<[^>]+>/g, '').trim();
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const raw = convertBlockChildren(doc.body);

  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function defaultInsertLink(view: EditorView): boolean {
  const { from, to } = view.state.selection.main;
  const selected = view.state.doc.sliceString(from, to);

  if (selected && isLikelyUrl(selected)) {
    const insert = `[](${selected})`;
    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + 1),
      userEvent: 'input',
    });
    return true;
  }

  const insert = `[${selected}]()`;
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.cursor(from + selected.length + 3),
    userEvent: 'input',
  });
  return true;
}

/**
 * Builds the Live Preview CodeMirror 6 keymap extension with formatting,
 * heading, list, smart Enter/Tab/Backspace, link popover, and AI sidebar hooks.
 */
export function createLivePreviewKeymap(
  handlers: LivePreviewKeymapHandlers = {},
  sendToAiKey: string | null = handlers.sendToAiKey === undefined
    ? 'Mod-l'
    : handlers.sendToAiKey
): Extension {
  const suppressed = handlers.suppressedFormattingKeys;
  const isSuppressed = (key: string): boolean =>
    Boolean(sendToAiKey && sendToAiKey === key) || Boolean(suppressed?.has(key));

  const formattingBindings: KeyBinding[] = (
    [
      { key: 'Mod-b', run: (view: EditorView) => toggleInlineWrap(view, '**') },
      { key: 'Mod-i', run: (view: EditorView) => toggleInlineWrap(view, '*') },
      {
        key: 'Mod-Shift-x',
        run: (view: EditorView) => toggleInlineWrap(view, '~~'),
      },
      { key: 'Mod-e', run: (view: EditorView) => toggleInlineWrap(view, '`') },
      {
        key: 'Mod-Shift-h',
        run: (view: EditorView) => toggleInlineWrap(view, '=='),
      },
      {
        key: 'Mod-k',
        run: (view: EditorView) => {
          if (handlers.onOpenLinkPopover) {
            handlers.onOpenLinkPopover(view);
            return true;
          }
          return defaultInsertLink(view);
        },
      },
      { key: 'Mod-Alt-0', run: (view: EditorView) => toggleHeadingLevel(view, 0) },
      { key: 'Mod-Alt-1', run: (view: EditorView) => toggleHeadingLevel(view, 1) },
      { key: 'Mod-Alt-2', run: (view: EditorView) => toggleHeadingLevel(view, 2) },
      { key: 'Mod-Alt-3', run: (view: EditorView) => toggleHeadingLevel(view, 3) },
      { key: 'Mod-Alt-4', run: (view: EditorView) => toggleHeadingLevel(view, 4) },
      { key: 'Mod-Alt-5', run: (view: EditorView) => toggleHeadingLevel(view, 5) },
      { key: 'Mod-Alt-6', run: (view: EditorView) => toggleHeadingLevel(view, 6) },
      {
        key: 'Mod-Shift-7',
        run: (view: EditorView) => toggleListType(view, 'ordered'),
      },
      {
        key: 'Mod-Shift-8',
        run: (view: EditorView) => toggleListType(view, 'bullet'),
      },
      {
        key: 'Mod-Shift-9',
        run: (view: EditorView) => toggleListType(view, 'task'),
      },
    ] satisfies KeyBinding[]
  ).filter((b) => !b.key || !isSuppressed(b.key));

  const bindings: KeyBinding[] = [
    ...(sendToAiKey
      ? [
          {
            key: sendToAiKey,
            run: (view: EditorView) => {
              if (handlers.onSendToAi) {
                handlers.onSendToAi(view);
                return true;
              }
              return false;
            },
          },
        ]
      : []),
    ...formattingBindings,
    { key: 'Enter', run: (view) => handleSmartEnter(view) },
    { key: 'Tab', run: (view) => handleTabIndent(view, 'indent') },
    { key: 'Shift-Tab', run: (view) => handleTabIndent(view, 'outdent') },
    { key: 'Backspace', run: (view) => handleSmartBackspace(view) },
  ];

  return Prec.high(keymap.of(bindings));
}
