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
    const match = line.text.match(HEADING_PREFIX_RE);
    if (level === 0) {
      if (match) {
        const prefixStart = line.from + match[1].length;
        const prefixEnd = line.from + match[0].length;
        changes.push({ from: prefixStart, to: prefixEnd, insert: '' });
      }
      continue;
    }

    const desired = `${'#'.repeat(level)} `;
    if (match) {
      const existingLevel = match[2].length;
      const prefixStart = line.from + match[1].length;
      const prefixEnd = line.from + match[0].length;
      if (existingLevel === level) {
        changes.push({ from: prefixStart, to: prefixEnd, insert: '' });
      } else {
        changes.push({ from: prefixStart, to: prefixEnd, insert: desired });
      }
    } else {
      const indent = line.text.match(/^[ \t]{0,3}/)?.[0] ?? '';
      const insertPos = line.from + indent.length;
      changes.push({ from: insertPos, to: insertPos, insert: desired });
    }
  }

  return dispatchLineChanges(view, changes, 'input');
}

const TASK_LIST_PREFIX_RE = /^([ \t]*)([-*+])[ \t]+\[[ xX]\](?:[ \t]+|$)/;
const BULLET_LIST_PREFIX_RE = /^([ \t]*)([-*+])(?:[ \t]+|$)/;
const ORDERED_LIST_PREFIX_RE = /^([ \t]*)(\d+)([.)])(?:[ \t]+|$)/;

function detectLineListPrefix(
  lineText: string
): { kind: ListKind; indent: string; prefixLen: number } | null {
  const taskMatch = lineText.match(TASK_LIST_PREFIX_RE);
  if (taskMatch) {
    return {
      kind: 'task',
      indent: taskMatch[1],
      prefixLen: taskMatch[0].length,
    };
  }
  const bulletMatch = lineText.match(BULLET_LIST_PREFIX_RE);
  if (bulletMatch) {
    return {
      kind: 'bullet',
      indent: bulletMatch[1],
      prefixLen: bulletMatch[0].length,
    };
  }
  const orderedMatch = lineText.match(ORDERED_LIST_PREFIX_RE);
  if (orderedMatch) {
    return {
      kind: 'ordered',
      indent: orderedMatch[1],
      prefixLen: orderedMatch[0].length,
    };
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
    (line) => detectLineListPrefix(line.text)?.kind === kind
  );

  const changes: ChangeSpec[] = [];
  let orderedCounter = 1;

  for (const line of targetLines) {
    const existing = detectLineListPrefix(line.text);
    if (allMatchKind && existing) {
      changes.push({
        from: line.from + existing.indent.length,
        to: line.from + existing.prefixLen,
        insert: '',
      });
      continue;
    }

    const indent = existing
      ? existing.indent
      : (line.text.match(/^[ \t]*/)?.[0] ?? '');
    const replaceFrom = line.from + indent.length;
    const replaceTo = existing ? line.from + existing.prefixLen : replaceFrom;

    let marker: string;
    if (kind === 'bullet') {
      marker = '- ';
    } else if (kind === 'task') {
      marker = '- [ ] ';
    } else {
      marker = `${orderedCounter}. `;
      orderedCounter += 1;
    }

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

  const allQuoted = lines.every((line) => BLOCKQUOTE_PREFIX_RE.test(line.text));
  const changes: ChangeSpec[] = [];

  for (const line of lines) {
    if (allQuoted) {
      const match = line.text.match(BLOCKQUOTE_PREFIX_RE);
      if (match) {
        changes.push({
          from: line.from + match[1].length,
          to: line.from + match[0].length,
          insert: '',
        });
      }
    } else {
      const indent = line.text.match(/^[ \t]*/)?.[0] ?? '';
      const pos = line.from + indent.length;
      changes.push({ from: pos, to: pos, insert: '> ' });
    }
  }

  return dispatchLineChanges(view, changes, 'input');
}

/**
 * Inserts a Markdown snippet at the current selection and places the cursor at
 * `from + cursorOffset` (or at the end of the inserted snippet if omitted).
 */
export function insertMarkdownSnippet(
  view: EditorView,
  snippet: string,
  cursorOffset?: number
): boolean {
  const offset =
    cursorOffset === undefined
      ? snippet.length
      : Math.max(0, Math.min(snippet.length, cursorOffset));

  const tr = view.state.changeByRange((range) => ({
    changes: { from: range.from, to: range.to, insert: snippet },
    range: EditorSelection.cursor(range.from + offset),
  }));

  view.dispatch({ ...tr, scrollIntoView: true, userEvent: 'input' });
  return true;
}

const MAX_FRONTMATTER_SCAN_LINES = 200;
const FRONTMATTER_OPEN_RE = /^(?:\uFEFF)?---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const CODE_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CODE_FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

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
  for (let ln = frontmatterEndLine + 1; ln <= lineNumber; ln++) {
    const text = doc.line(ln).text;
    if (openFenceChar === null) {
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
    } else {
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
      if (block.kind === 'frontmatter' || block.kind === 'code') {
        return true;
      }
      if (block.kind === 'diagram' && block.diagramKind === 'mermaid') {
        return true;
      }
      if (block.kind === 'html' && block.slice.isFencedRender) {
        return true;
      }
      return false;
    }
  }
  return false;
}

const SMART_ENTER_TASK_RE =
  /^((?:[ \t]*>[ \t]?)*)([ \t]*)(?:([-*+])|(\d+)([.)]))[ \t]+\[[ xX]\](?:([ \t]+)|$)/;
const SMART_ENTER_BULLET_RE = /^([ \t]*)([-*+])([ \t]+)$|^([ \t]*)([-*+])[ \t]+/;
const SMART_ENTER_ORDERED_RE = /^([ \t]*)(\d+)([.)])([ \t]+)/;
const SMART_ENTER_QUOTE_RE = /^([ \t]*(?:>[ \t]?)+)/;

/**
 * Continues bullet, ordered (auto-incremented), task (always unchecked), and
 * blockquote lines on Enter; clears the prefix when Enter is pressed on an
 * empty prefix line.
 */
export function handleSmartEnter(view: EditorView): boolean {
  if (view.composing) return false;
  if (view.state.selection.ranges.length !== 1) return false;
  const range = view.state.selection.main;
  if (!range.empty) return false;

  const pos = range.head;
  const line = view.state.doc.lineAt(pos);
  if (isLineInFrontmatterOrCodeFenceViaBlocks(view.state, line)) {
    return false;
  }
  const col = pos - line.from;
  const text = line.text;

  // 1. Task list (unordered, ordered, and quoted; must precede bullet/ordered/quote)
  const taskMatch = text.match(SMART_ENTER_TASK_RE);
  if (taskMatch) {
    const trailingSpaceLen = taskMatch[6]?.length ?? 0;
    const fullPrefixEnd = taskMatch[0].length;
    const bracketEnd = fullPrefixEnd - trailingSpaceLen;
    if (col >= bracketEnd) {
      const rest = text.slice(fullPrefixEnd);
      if (rest.trim().length === 0) {
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: '' },
          selection: EditorSelection.cursor(line.from),
          userEvent: 'input',
        });
        return true;
      }
      const quotePrefix = taskMatch[1];
      const indent = taskMatch[2];
      const nextMarker = taskMatch[3]
        ? taskMatch[3]
        : `${parseInt(taskMatch[4], 10) + 1}${taskMatch[5]}`;
      const insert = `\n${quotePrefix}${indent}${nextMarker} [ ] `;
      const replaceTo =
        col < fullPrefixEnd ? line.from + fullPrefixEnd : pos;
      view.dispatch({
        changes: { from: pos, to: replaceTo, insert },
        selection: EditorSelection.cursor(pos + insert.length),
        scrollIntoView: true,
        userEvent: 'input',
      });
      return true;
    }
  }

  // 2. Bullet list
  const bulletMatch = text.match(SMART_ENTER_BULLET_RE);
  if (bulletMatch && col >= bulletMatch[0].length) {
    const indent = bulletMatch[1] ?? bulletMatch[4] ?? '';
    const marker = bulletMatch[2] ?? bulletMatch[5] ?? '-';
    const rest = text.slice(bulletMatch[0].length);
    if (rest.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: '' },
        selection: EditorSelection.cursor(line.from),
        userEvent: 'input',
      });
      return true;
    }
    const insert = `\n${indent}${marker} `;
    view.dispatch({
      changes: { from: pos, to: pos, insert },
      selection: EditorSelection.cursor(pos + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }

  // 3. Ordered list
  const orderedMatch = text.match(SMART_ENTER_ORDERED_RE);
  if (orderedMatch && col >= orderedMatch[0].length) {
    const indent = orderedMatch[1];
    const num = parseInt(orderedMatch[2], 10);
    const delim = orderedMatch[3];
    const rest = text.slice(orderedMatch[0].length);
    if (rest.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: '' },
        selection: EditorSelection.cursor(line.from),
        userEvent: 'input',
      });
      return true;
    }
    const insert = `\n${indent}${num + 1}${delim} `;
    view.dispatch({
      changes: { from: pos, to: pos, insert },
      selection: EditorSelection.cursor(pos + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }

  // 4. Blockquote
  const quoteMatch = text.match(SMART_ENTER_QUOTE_RE);
  if (quoteMatch && col >= quoteMatch[0].length) {
    const rest = text.slice(quoteMatch[0].length);
    if (rest.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: '' },
        selection: EditorSelection.cursor(line.from),
        userEvent: 'input',
      });
      return true;
    }
    const prefix = quoteMatch[1].endsWith(' ')
      ? quoteMatch[1]
      : `${quoteMatch[1]} `;
    const insert = `\n${prefix}`;
    view.dispatch({
      changes: { from: pos, to: pos, insert },
      selection: EditorSelection.cursor(pos + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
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
const BACKSPACE_BULLET_RE = /^([ \t]*)([-*+][ \t]+)$/;
const BACKSPACE_ORDERED_RE = /^([ \t]*)(\d+[.)][ \t]+)$/;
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
  const col = pos - line.from;
  if (col === 0) return false;
  if (isLineInFrontmatterOrCodeFenceViaBlocks(view.state, line)) {
    return false;
  }

  const before = line.text.slice(0, col);
  const after = line.text.slice(col);

  const taskMatch = before.match(BACKSPACE_TASK_RE);
  if (taskMatch) {
    const hasTrailingWsInBefore = /[ \t]$/.test(taskMatch[2]);
    const hasLeadingWsInAfter = /^[ \t]/.test(after);
    if (hasTrailingWsInBefore || after.length === 0 || hasLeadingWsInAfter) {
      const removeFrom = line.from + taskMatch[1].length;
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

  const removeFrom = line.from + match[1].length;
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
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'META',
  'LINK',
  'TITLE',
  'HEAD',
  'TEMPLATE',
]);

const BLOCK_HTML_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DIV',
  'DL',
  'DT',
  'DD',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'UL',
]);

function wrapInlineMarker(content: string, marker: string): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  const leadSpace = /^\s/.test(content) ? ' ' : '';
  const trailSpace = /\s$/.test(content) ? ' ' : '';
  return `${leadSpace}${marker}${trimmed}${marker}${trailSpace}`;
}

function formatInlineCode(codeText: string): string {
  if (!codeText) return '';
  let maxTicks = 0;
  let current = 0;
  for (let i = 0; i < codeText.length; i++) {
    if (codeText[i] === '`') {
      current += 1;
      if (current > maxTicks) maxTicks = current;
    } else {
      current = 0;
    }
  }
  const fence = '`'.repeat(maxTicks + 1);
  const needsSpace =
    codeText.startsWith('`') ||
    codeText.endsWith('`') ||
    (codeText.startsWith(' ') && codeText.endsWith(' ') && codeText.trim().length > 0);
  return needsSpace ? `${fence} ${codeText} ${fence}` : `${fence}${codeText}${fence}`;
}

function detectCodeLanguage(codeEl: Element | null, preEl: Element): string {
  const className = `${codeEl?.getAttribute('class') ?? ''} ${preEl.getAttribute('class') ?? ''}`;
  const match = className.match(/(?:^|\s)(?:language-|lang-)([a-zA-Z0-9_+#.-]+)/);
  return match ? match[1] : '';
}

function formatFencedCode(codeText: string, language: string): string {
  const cleaned = codeText.replace(/\r\n/g, '\n').replace(/\n$/, '');
  const backtickMatches = cleaned.match(/`{3,}/g);
  const fenceLen = backtickMatches
    ? Math.max(...backtickMatches.map((m) => m.length)) + 1
    : 3;
  const fence = '`'.repeat(fenceLen);
  return `${fence}${language}\n${cleaned}\n${fence}`;
}

function extractAlignmentFromCell(cell: Element): TableAlignment {
  const alignAttr = cell.getAttribute('align')?.toLowerCase().trim();
  const styleAttr = cell.getAttribute('style')?.toLowerCase() ?? '';
  const styleMatch = styleAttr.match(/text-align\s*:\s*(left|center|right)/);
  const value = styleMatch?.[1] ?? alignAttr;
  if (value === 'left' || value === 'center' || value === 'right') {
    return value;
  }
  return null;
}

function convertTableElement(tableEl: Element): string {
  const trElements = Array.from(tableEl.querySelectorAll('tr')).filter(
    (tr) => tr.closest('table') === tableEl
  );
  if (trElements.length === 0) return '';

  const rowsData: { cells: string[]; alignments: TableAlignment[] }[] = [];
  for (const tr of trElements) {
    const cellEls = Array.from(tr.children).filter(
      (el) => el.tagName === 'TH' || el.tagName === 'TD'
    );
    if (cellEls.length === 0) continue;
    rowsData.push({
      cells: cellEls.map((cell) =>
        convertInlineNodes(cell).replace(/\s*\n\s*/g, '<br>').trim()
      ),
      alignments: cellEls.map((cell) => extractAlignmentFromCell(cell)),
    });
  }

  if (rowsData.length === 0) return '';

  const colCount = Math.max(...rowsData.map((r) => r.cells.length));
  if (colCount === 0) return '';

  const headerRow = rowsData[0];
  const headers = Array.from({ length: colCount }, (_, c) => headerRow.cells[c] ?? '');
  const alignments = Array.from(
    { length: colCount },
    (_, c) => headerRow.alignments[c] ?? null
  );
  const bodyRows = rowsData.slice(1).map((r) =>
    Array.from({ length: colCount }, (_, c) => r.cells[c] ?? '')
  );

  const parsed: ParsedGfmTable = {
    headers,
    alignments,
    rows: bodyRows,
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
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }

  const el = node as Element;
  const tag = el.tagName;
  if (SKIPPED_HTML_TAGS.has(tag)) return '';

  switch (tag) {
    case 'BR':
      return '\n';
    case 'STRONG':
    case 'B':
      return wrapInlineMarker(convertInlineNodes(el), '**');
    case 'EM':
    case 'I':
      return wrapInlineMarker(convertInlineNodes(el), '*');
    case 'DEL':
    case 'S':
    case 'STRIKE':
      return wrapInlineMarker(convertInlineNodes(el), '~~');
    case 'MARK':
      return wrapInlineMarker(convertInlineNodes(el), '==');
    case 'CODE':
      return formatInlineCode(el.textContent ?? '');
    case 'A': {
      const href = el.getAttribute('href')?.trim() ?? '';
      const label = convertInlineNodes(el).trim();
      if (!href) return label;
      return `[${label || href}](${href})`;
    }
    case 'IMG': {
      const src = el.getAttribute('src')?.trim() ?? '';
      if (!src) return '';
      const alt = el.getAttribute('alt')?.trim() ?? '';
      return `![${alt}](${src})`;
    }
    case 'INPUT':
      return '';
    default:
      return convertInlineNodes(el);
  }
}

function findLeadingCheckbox(liEl: Element): HTMLInputElement | null {
  for (const child of Array.from(liEl.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? '').trim().length === 0) continue;
      return null;
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      if (
        el.tagName === 'INPUT' &&
        el.getAttribute('type')?.toLowerCase() === 'checkbox'
      ) {
        return el as HTMLInputElement;
      }
      if (el.tagName === 'P') {
        return findLeadingCheckbox(el);
      }
      return null;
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
    let marker: string;
    if (checkbox) {
      const isChecked =
        checkbox.checked || checkbox.hasAttribute('checked');
      marker = isChecked ? '- [x] ' : '- [ ] ';
    } else if (isOrdered) {
      marker = `${index}. `;
      index += 1;
    } else {
      marker = '- ';
    }

    const inlineParts: string[] = [];
    const nestedLists: string[] = [];

    for (const liChild of Array.from(child.childNodes)) {
      if (
        liChild.nodeType === Node.ELEMENT_NODE &&
        ((liChild as Element).tagName === 'UL' ||
          (liChild as Element).tagName === 'OL')
      ) {
        const nested = convertListElement(liChild as Element, depth + 1);
        if (nested) nestedLists.push(nested);
      } else if (
        liChild.nodeType === Node.ELEMENT_NODE &&
        (liChild as Element).tagName === 'P'
      ) {
        const text = convertInlineNodes(liChild).trim();
        if (text) inlineParts.push(text);
      } else {
        inlineParts.push(convertInlineNode(liChild));
      }
    }

    const itemText = inlineParts
      .join('')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n /g, '\n')
      .trim();

    const firstLine = `${indent}${marker}${itemText}`.trimEnd();
    itemLines.push(firstLine);
    for (const nested of nestedLists) {
      itemLines.push(nested);
    }
  }

  return itemLines.join('\n');
}

function convertBlockChildren(container: Node, listDepth = 0): string {
  const blocks: string[] = [];
  let inlineBuffer = '';

  const flushInline = () => {
    const cleaned = inlineBuffer
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .trim();
    if (cleaned) {
      blocks.push(cleaned);
    }
    inlineBuffer = '';
  };

  for (const node of Array.from(container.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      inlineBuffer += (node.textContent ?? '').replace(/[ \t\r\n]+/g, ' ');
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;

    const el = node as Element;
    const tag = el.tagName;
    if (SKIPPED_HTML_TAGS.has(tag)) continue;

    if (!BLOCK_HTML_TAGS.has(tag)) {
      inlineBuffer += convertInlineNode(el);
      continue;
    }

    flushInline();

    if (/^H[1-6]$/.test(tag)) {
      const level = parseInt(tag[1], 10);
      const text = convertInlineNodes(el).replace(/\s*\n\s*/g, ' ').trim();
      if (text) {
        blocks.push(`${'#'.repeat(level)} ${text}`);
      }
      continue;
    }

    if (tag === 'P') {
      const text = convertInlineNodes(el)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .trim();
      if (text) blocks.push(text);
      continue;
    }

    if (tag === 'HR') {
      blocks.push('---');
      continue;
    }

    if (tag === 'PRE') {
      const codeEl = el.querySelector('code');
      const rawCode = (codeEl ?? el).textContent ?? '';
      const lang = detectCodeLanguage(codeEl, el);
      blocks.push(formatFencedCode(rawCode, lang));
      continue;
    }

    if (tag === 'BLOCKQUOTE') {
      const inner = convertBlockChildren(el, listDepth);
      if (inner) {
        const quoted = inner
          .split('\n')
          .map((line) => (line.length > 0 ? `> ${line}` : '>'))
          .join('\n');
        blocks.push(quoted);
      }
      continue;
    }

    if (tag === 'UL' || tag === 'OL') {
      const listMd = convertListElement(el, listDepth);
      if (listMd) blocks.push(listMd);
      continue;
    }

    if (tag === 'TABLE') {
      const tableMd = convertTableElement(el);
      if (tableMd) blocks.push(tableMd);
      continue;
    }

    const nested = convertBlockChildren(el, listDepth);
    if (nested) blocks.push(nested);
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
  handlers: LivePreviewKeymapHandlers = {}
): Extension {
  const bindings: KeyBinding[] = [
    { key: 'Mod-b', run: (view) => toggleInlineWrap(view, '**') },
    { key: 'Mod-i', run: (view) => toggleInlineWrap(view, '*') },
    { key: 'Mod-Shift-x', run: (view) => toggleInlineWrap(view, '~~') },
    { key: 'Mod-e', run: (view) => toggleInlineWrap(view, '`') },
    { key: 'Mod-Shift-h', run: (view) => toggleInlineWrap(view, '==') },
    {
      key: 'Mod-k',
      run: (view) => {
        if (handlers.onOpenLinkPopover) {
          handlers.onOpenLinkPopover(view);
          return true;
        }
        return defaultInsertLink(view);
      },
    },
    {
      key: 'Mod-l',
      run: (view) => {
        if (handlers.onSendToAi) {
          handlers.onSendToAi(view);
          return true;
        }
        return false;
      },
    },
    { key: 'Mod-Alt-0', run: (view) => toggleHeadingLevel(view, 0) },
    { key: 'Mod-Alt-1', run: (view) => toggleHeadingLevel(view, 1) },
    { key: 'Mod-Alt-2', run: (view) => toggleHeadingLevel(view, 2) },
    { key: 'Mod-Alt-3', run: (view) => toggleHeadingLevel(view, 3) },
    { key: 'Mod-Alt-4', run: (view) => toggleHeadingLevel(view, 4) },
    { key: 'Mod-Alt-5', run: (view) => toggleHeadingLevel(view, 5) },
    { key: 'Mod-Alt-6', run: (view) => toggleHeadingLevel(view, 6) },
    { key: 'Mod-Shift-7', run: (view) => toggleListType(view, 'ordered') },
    { key: 'Mod-Shift-8', run: (view) => toggleListType(view, 'bullet') },
    { key: 'Mod-Shift-9', run: (view) => toggleListType(view, 'task') },
    { key: 'Enter', run: (view) => handleSmartEnter(view) },
    { key: 'Tab', run: (view) => handleTabIndent(view, 'indent') },
    { key: 'Shift-Tab', run: (view) => handleTabIndent(view, 'outdent') },
    { key: 'Backspace', run: (view) => handleSmartBackspace(view) },
  ];

  return Prec.high(keymap.of(bindings));
}
