import React from 'react';
import { act, render } from '@testing-library/react';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState, Text } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyMediaKind, parseMediaEmbedMeta } from '../richMedia';
import {
  blockWidgetsBlocksFacet,
  computeFrontmatterRemovalRange,
  createBlockWidgetsExtension,
  extractTableCellMarkdown,
  forceRescanBlocksEffect,
  hasPendingBlockRescan,
  pointerSelectingField,
  scanDocumentBlocks,
  setPointerSelectingEffect,
  tryPatchSingleBlockInPlace,
} from './blockWidgets';
import {
  computeListIndentLevel,
  createInlineLivePreviewExtension,
  findPlainNewlineSplitOrMergeEdit,
  isCalloutLastLine,
  isPlainQuoteFirstLine,
  isPlainQuoteLastLine,
  type PlainNewlineEdit,
} from './inlineDecorations';
import {
  createLivePreviewKeymap,
  handleSmartBackspace,
  handleSmartEnter,
  handleTabIndent,
  htmlToCleanMarkdown,
  insertMarkdownSnippet,
  isLikelyUrl,
  toggleBlockquote,
  toggleHeadingLevel,
  toggleInlineWrap,
  toggleListType,
} from './commands';
import { BubbleToolbar, FRONTMATTER_HEAD_RE, SLASH_MENU_ITEMS } from './overlays';
import {
  cycleColumnAlignment,
  deleteTableColumn,
  deleteTableRow,
  escapeCellPipes,
  insertTableColumn,
  insertTableRow,
  parseGfmTable,
  patchGfmTableCell,
  serializeGfmTable,
  updateTableCell,
  type ParsedGfmTable,
} from './tableParser';

const mountedViews: EditorView[] = [];

function createTestView(
  doc: string,
  selection?: { anchor: number; head?: number }
): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection: selection
      ? EditorSelection.single(selection.anchor, selection.head ?? selection.anchor)
      : undefined,
  });
  const view = new EditorView({ state, parent });
  mountedViews.push(view);
  return view;
}

afterEach(() => {
  while (mountedViews.length > 0) {
    const view = mountedViews.pop();
    if (view) {
      const parent = view.dom.parentElement;
      view.destroy();
      parent?.remove();
    }
  }
});

describe('tableParser', () => {
  it('parses a standard GFM table with alignments and body rows', () => {
    const raw = [
      '| Name | Role | Score | Notes |',
      '| :--- | :---: | ---: | --- |',
      '| Ada | Engineer | 99 | Great |',
      '| Lin | Designer | 95 | Fast |',
    ].join('\n');

    const parsed = parseGfmTable(raw);
    expect(parsed).toEqual({
      headers: ['Name', 'Role', 'Score', 'Notes'],
      alignments: ['left', 'center', 'right', null],
      rows: [
        ['Ada', 'Engineer', '99', 'Great'],
        ['Lin', 'Designer', '95', 'Fast'],
      ],
      leadingIndent: '',
    });
  });

  it('parses a header-only table with 0 body rows', () => {
    const parsed = parseGfmTable('| Col A | Col B |\n| --- | :--- |');
    expect(parsed).toEqual({
      headers: ['Col A', 'Col B'],
      alignments: [null, 'left'],
      rows: [],
      leadingIndent: '',
    });
  });

  it('respects escaped pipes and pipes inside inline code spans', () => {
    const raw = [
      '| Expr | Desc |',
      '| --- | --- |',
      '| `a | b` | union \\| pipe |',
      '| ``x | y`` | ok |',
    ].join('\n');

    const parsed = parseGfmTable(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.rows).toEqual([
      ['`a | b`', 'union | pipe'],
      ['``x | y``', 'ok'],
    ]);
  });

  it('captures common leadingIndent and supports CRLF line endings', () => {
    const raw = [
      '  | A | B |',
      '  | --- | ---: |',
      '  | 1 | 2 |',
    ].join('\r\n');

    const parsed = parseGfmTable(raw);
    expect(parsed).toEqual({
      headers: ['A', 'B'],
      alignments: [null, 'right'],
      rows: [['1', '2']],
      leadingIndent: '  ',
    });

    const serialized = serializeGfmTable(parsed!, '\r\n');
    expect(serialized).toContain('\r\n');
    expect(serialized.split('\r\n').every((l) => l.startsWith('  |'))).toBe(true);
    expect(parseGfmTable(serialized)).toEqual(parsed);
  });

  it('parses tables without outer pipes and normalizes uneven body rows', () => {
    const raw = ['A | B | C', '--- | :---: | ---:', '1 | 2', 'x | y | z | extra'].join(
      '\n'
    );
    const parsed = parseGfmTable(raw);
    expect(parsed).toEqual({
      headers: ['A', 'B', 'C'],
      alignments: [null, 'center', 'right'],
      rows: [
        ['1', '2', ''],
        ['x', 'y', 'z'],
      ],
      leadingIndent: '',
    });
  });

  it('returns null for invalid GFM tables', () => {
    expect(parseGfmTable('')).toBeNull();
    expect(parseGfmTable('| Only Header |')).toBeNull();
    expect(parseGfmTable('Setext Heading\n---')).toBeNull();
    expect(parseGfmTable('| A | B |\n| --- |')).toBeNull();
    expect(parseGfmTable('| A | B |\n| not | valid |')).toBeNull();
    expect(parseGfmTable('| A | B |\n| --- | --- |\n\n| 1 | 2 |')).toBeNull();
  });

  it('serializes cleanly with aligned columns and escapes unescaped pipes without double-escaping', () => {
    const table: ParsedGfmTable = {
      headers: ['Key', 'Formula'],
      alignments: ['left', 'center'],
      rows: [
        ['pipe', 'a | b'],
        ['already', 'c \\| d'],
        ['code', '`e | f`'],
      ],
      leadingIndent: '',
    };

    const output = serializeGfmTable(table);
    expect(output).toBe(
      [
        '| Key     | Formula  |',
        '| :------ | :------: |',
        '| pipe    | a \\| b   |',
        '| already | c \\| d   |',
        '| code    | `e \\| f` |',
      ].join('\n')
    );

    const reparsed = parseGfmTable(output);
    expect(reparsed).toEqual({
      headers: ['Key', 'Formula'],
      alignments: ['left', 'center'],
      rows: [
        ['pipe', 'a | b'],
        ['already', 'c | d'],
        ['code', '`e | f`'],
      ],
      leadingIndent: '',
    });
  });

  it('performs pure immutable mutations via helper functions', () => {
    const initial: ParsedGfmTable = {
      headers: ['A', 'B'],
      alignments: [null, 'right'],
      rows: [
        ['1', '2'],
        ['3', '4'],
      ],
      leadingIndent: '',
    };

    const updatedBody = updateTableCell(initial, 1, 0, '30');
    expect(updatedBody.rows[1][0]).toBe('30');
    expect(initial.rows[1][0]).toBe('3');

    const updatedHeader = updateTableCell(initial, -1, 1, 'Beta');
    expect(updatedHeader.headers[1]).toBe('Beta');
    expect(initial.headers[1]).toBe('B');

    const withRow = insertTableRow(initial, 1, ['x', 'y']);
    expect(withRow.rows).toEqual([
      ['1', '2'],
      ['x', 'y'],
      ['3', '4'],
    ]);
    expect(initial.rows).toHaveLength(2);

    const withoutRow = deleteTableRow(withRow, 1);
    expect(withoutRow.rows).toEqual(initial.rows);

    const withCol = insertTableColumn(initial, 1, 'Mid', 'center');
    expect(withCol.headers).toEqual(['A', 'Mid', 'B']);
    expect(withCol.alignments).toEqual([null, 'center', 'right']);
    expect(withCol.rows).toEqual([
      ['1', '', '2'],
      ['3', '', '4'],
    ]);

    const withoutCol = deleteTableColumn(withCol, 1);
    expect(withoutCol).toEqual(initial);

    // Refuses to delete last remaining column
    const singleCol = deleteTableColumn(initial, 1);
    expect(singleCol.headers).toEqual(['A']);
    expect(deleteTableColumn(singleCol, 0)).toBe(singleCol);

    // Cycles alignment null -> left -> center -> right -> null
    const c1 = cycleColumnAlignment(initial, 0);
    const c2 = cycleColumnAlignment(c1, 0);
    const c3 = cycleColumnAlignment(c2, 0);
    const c4 = cycleColumnAlignment(c3, 0);
    expect(c1.alignments[0]).toBe('left');
    expect(c2.alignments[0]).toBe('center');
    expect(c3.alignments[0]).toBe('right');
    expect(c4.alignments[0]).toBeNull();
    expect(initial.alignments[0]).toBeNull();
  });
});

describe('commands: inline formatting & block toggles', () => {
  it('wraps and unwraps inline markers on selection', () => {
    const view = createTestView('hello world', { anchor: 0, head: 5 });

    toggleInlineWrap(view, '**');
    expect(view.state.doc.toString()).toBe('**hello** world');
    expect(view.state.selection.main.from).toBe(2);
    expect(view.state.selection.main.to).toBe(7);

    // Unwrap when markers are immediately outside selection
    toggleInlineWrap(view, '**');
    expect(view.state.doc.toString()).toBe('hello world');
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(5);

    // Unwrap when selection includes the markers
    view.dispatch({
      changes: { from: 0, to: 5, insert: '~~hello~~' },
      selection: EditorSelection.single(0, 9),
    });
    toggleInlineWrap(view, '~~');
    expect(view.state.doc.toString()).toBe('hello world');
  });

  it('handles single * italic inside **bold** without corrupting bold markers', () => {
    const view = createTestView('**bold**', { anchor: 2, head: 6 });
    toggleInlineWrap(view, '*');
    expect(view.state.doc.toString()).toBe('***bold***');
    toggleInlineWrap(view, '*');
    expect(view.state.doc.toString()).toBe('**bold**');
  });

  it('inserts and removes empty marker pairs on collapsed cursor', () => {
    const view = createTestView('text ', { anchor: 5 });
    toggleInlineWrap(view, '==');
    expect(view.state.doc.toString()).toBe('text ====');
    expect(view.state.selection.main.head).toBe(7);

    // Calling again between empty markers removes the pair
    toggleInlineWrap(view, '==');
    expect(view.state.doc.toString()).toBe('text ');
    expect(view.state.selection.main.head).toBe(5);
  });

  it('toggles heading levels 0..6 cleanly', () => {
    const view = createTestView('Title', { anchor: 5 });

    toggleHeadingLevel(view, 2);
    expect(view.state.doc.toString()).toBe('## Title');

    toggleHeadingLevel(view, 4);
    expect(view.state.doc.toString()).toBe('#### Title');

    // Same level toggles heading off
    toggleHeadingLevel(view, 4);
    expect(view.state.doc.toString()).toBe('Title');

    toggleHeadingLevel(view, 1);
    expect(view.state.doc.toString()).toBe('# Title');

    // Level 0 clears heading
    toggleHeadingLevel(view, 0);
    expect(view.state.doc.toString()).toBe('Title');
  });

  it('toggles bullet, ordered, and task lists across single and multiple lines', () => {
    const view = createTestView('one\ntwo\nthree', { anchor: 0, head: 13 });

    toggleListType(view, 'bullet');
    expect(view.state.doc.toString()).toBe('- one\n- two\n- three');

    toggleListType(view, 'ordered');
    expect(view.state.doc.toString()).toBe('1. one\n2. two\n3. three');

    toggleListType(view, 'task');
    expect(view.state.doc.toString()).toBe('- [ ] one\n- [ ] two\n- [ ] three');

    // Calling same kind again strips the list prefix
    toggleListType(view, 'task');
    expect(view.state.doc.toString()).toBe('one\ntwo\nthree');
  });

  it('toggles blockquote on and off', () => {
    const view = createTestView('line 1\nline 2', { anchor: 0, head: 13 });
    toggleBlockquote(view);
    expect(view.state.doc.toString()).toBe('> line 1\n> line 2');

    toggleBlockquote(view);
    expect(view.state.doc.toString()).toBe('line 1\nline 2');
  });

  it('inserts markdown snippet with custom cursorOffset', () => {
    const view = createTestView('Hello ', { anchor: 6 });
    insertMarkdownSnippet(view, '[](https://example.com)', 1);
    expect(view.state.doc.toString()).toBe('Hello [](https://example.com)');
    expect(view.state.selection.main.head).toBe(7);
  });
});

describe('commands: smart Enter, Tab indent, smart Backspace', () => {
  it('continues bullet, ordered, task (unchecked), and blockquote lines on Enter', () => {
    const bulletView = createTestView('* item', { anchor: 6 });
    expect(handleSmartEnter(bulletView)).toBe(true);
    expect(bulletView.state.doc.toString()).toBe('* item\n* ');

    const orderedView = createTestView('9. ninth', { anchor: 8 });
    expect(handleSmartEnter(orderedView)).toBe(true);
    expect(orderedView.state.doc.toString()).toBe('9. ninth\n10. ');

    const taskView = createTestView('- [x] completed', { anchor: 15 });
    expect(handleSmartEnter(taskView)).toBe(true);
    expect(taskView.state.doc.toString()).toBe('- [x] completed\n- [ ] ');

    const quoteView = createTestView('> thought', { anchor: 9 });
    expect(handleSmartEnter(quoteView)).toBe(true);
    expect(quoteView.state.doc.toString()).toBe('> thought\n> ');
  });

  it('clears empty prefix lines on Enter instead of continuing', () => {
    for (const prefix of ['- ', '1. ', '- [ ] ', '> ']) {
      const view = createTestView(prefix, { anchor: prefix.length });
      expect(handleSmartEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('');
      expect(view.state.selection.main.head).toBe(0);
    }

    const plain = createTestView('plain text', { anchor: 10 });
    expect(handleSmartEnter(plain)).toBe(false);
  });

  it('indents and outdents by 2 spaces and always returns true', () => {
    const view = createTestView('- a\n- b', { anchor: 0, head: 7 });
    expect(handleTabIndent(view, 'indent')).toBe(true);
    expect(view.state.doc.toString()).toBe('  - a\n  - b');

    expect(handleTabIndent(view, 'outdent')).toBe(true);
    expect(view.state.doc.toString()).toBe('- a\n- b');

    // Outdenting at column 0 still returns true so focus never leaves editor
    expect(handleTabIndent(view, 'outdent')).toBe(true);
    expect(view.state.doc.toString()).toBe('- a\n- b');
  });

  it('removes list, task, quote, and heading prefixes cleanly on smart Backspace', () => {
    const cases: Array<{ input: string; cursor: number; expected: string }> = [
      { input: '- item', cursor: 2, expected: 'item' },
      { input: '  - [ ] todo', cursor: 8, expected: '  todo' },
      { input: '12. step', cursor: 4, expected: 'step' },
      { input: '### heading', cursor: 4, expected: 'heading' },
      { input: '> quote', cursor: 2, expected: 'quote' },
      { input: '> > nested', cursor: 4, expected: '> nested' },
    ];

    for (const { input, cursor, expected } of cases) {
      const view = createTestView(input, { anchor: cursor });
      expect(handleSmartBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
    }

    const midText = createTestView('- item', { anchor: 4 });
    expect(handleSmartBackspace(midText)).toBe(false);
  });

  it('returns false for handleSmartEnter inside fenced code blocks and YAML frontmatter while working in normal Markdown', () => {
    // Inside backtick fenced code block
    const backtickDoc = '```md\n- item inside fence\n```\n\n- outside item';
    const backtickView = createTestView(backtickDoc);
    const fencedBulletLine = backtickView.state.doc.line(2);
    backtickView.dispatch({
      selection: EditorSelection.cursor(fencedBulletLine.to),
    });
    expect(handleSmartEnter(backtickView)).toBe(false);
    expect(backtickView.state.doc.toString()).toBe(backtickDoc);

    // Outside the fenced code block still works
    const outsideBulletLine = backtickView.state.doc.line(5);
    backtickView.dispatch({
      selection: EditorSelection.cursor(outsideBulletLine.to),
    });
    expect(handleSmartEnter(backtickView)).toBe(true);
    expect(backtickView.state.doc.toString()).toBe(
      '```md\n- item inside fence\n```\n\n- outside item\n- '
    );

    // Inside tilde fenced code block
    const tildeDoc = '~~~\n> quote inside tilde\n~~~';
    const tildeView = createTestView(tildeDoc);
    const tildeQuoteLine = tildeView.state.doc.line(2);
    tildeView.dispatch({
      selection: EditorSelection.cursor(tildeQuoteLine.to),
    });
    expect(handleSmartEnter(tildeView)).toBe(false);
    expect(tildeView.state.doc.toString()).toBe(tildeDoc);

    // Inside YAML frontmatter
    const fmDoc = '---\ntags:\n  - alpha\n---\n\n> normal quote';
    const fmView = createTestView(fmDoc);
    const fmListLine = fmView.state.doc.line(3);
    fmView.dispatch({
      selection: EditorSelection.cursor(fmListLine.to),
    });
    expect(handleSmartEnter(fmView)).toBe(false);
    expect(fmView.state.doc.toString()).toBe(fmDoc);

    // Normal Markdown after frontmatter still works
    const afterFmLine = fmView.state.doc.line(6);
    fmView.dispatch({
      selection: EditorSelection.cursor(afterFmLine.to),
    });
    expect(handleSmartEnter(fmView)).toBe(true);
    expect(fmView.state.doc.toString()).toBe(
      '---\ntags:\n  - alpha\n---\n\n> normal quote\n> '
    );
  });

  it('returns false for handleSmartBackspace inside fenced code blocks and YAML frontmatter while working in normal Markdown', () => {
    // Inside backtick fenced code block (# comment and - flag)
    const codeDoc = '```bash\n# comment\n- flag\n```\n\n- normal item';
    const codeView = createTestView(codeDoc);
    const hashLine = codeView.state.doc.line(2);
    codeView.dispatch({
      selection: EditorSelection.cursor(hashLine.from + 2),
    });
    expect(handleSmartBackspace(codeView)).toBe(false);
    expect(codeView.state.doc.toString()).toBe(codeDoc);

    const dashLine = codeView.state.doc.line(3);
    codeView.dispatch({
      selection: EditorSelection.cursor(dashLine.from + 2),
    });
    expect(handleSmartBackspace(codeView)).toBe(false);
    expect(codeView.state.doc.toString()).toBe(codeDoc);

    // Normal Markdown after fenced code block still works
    const normalAfterCode = codeView.state.doc.line(6);
    codeView.dispatch({
      selection: EditorSelection.cursor(normalAfterCode.from + 2),
    });
    expect(handleSmartBackspace(codeView)).toBe(true);
    expect(codeView.state.doc.toString()).toBe(
      '```bash\n# comment\n- flag\n```\n\nnormal item'
    );

    // Inside tilde fenced code block
    const tildeDoc = '~~~\n> quoted\n~~~';
    const tildeView = createTestView(tildeDoc);
    const tildeLine = tildeView.state.doc.line(2);
    tildeView.dispatch({
      selection: EditorSelection.cursor(tildeLine.from + 2),
    });
    expect(handleSmartBackspace(tildeView)).toBe(false);
    expect(tildeView.state.doc.toString()).toBe(tildeDoc);

    // Inside YAML frontmatter
    const fmDoc = '---\ntags:\n  - alpha\n---\n\n### Heading';
    const fmView = createTestView(fmDoc);
    const fmItemLine = fmView.state.doc.line(3);
    fmView.dispatch({
      selection: EditorSelection.cursor(fmItemLine.from + 4),
    });
    expect(handleSmartBackspace(fmView)).toBe(false);
    expect(fmView.state.doc.toString()).toBe(fmDoc);

    // Normal Markdown after frontmatter still works
    const headingAfterFm = fmView.state.doc.line(6);
    fmView.dispatch({
      selection: EditorSelection.cursor(headingAfterFm.from + 4),
    });
    expect(handleSmartBackspace(fmView)).toBe(true);
    expect(fmView.state.doc.toString()).toBe(
      '---\ntags:\n  - alpha\n---\n\nHeading'
    );
  });
});

describe('commands: URL detection, HTML-to-Markdown, and keymap', () => {
  it('detects likely URLs accurately', () => {
    expect(isLikelyUrl('https://example.com/docs?q=1#top')).toBe(true);
    expect(isLikelyUrl('http://localhost:1420/app')).toBe(true);
    expect(isLikelyUrl('mailto:hello@example.com')).toBe(true);

    expect(isLikelyUrl('not a url')).toBe(false);
    expect(isLikelyUrl('https://')).toBe(false);
    expect(isLikelyUrl('https://example.com extra')).toBe(false);
    expect(isLikelyUrl('ftp://example.com')).toBe(false);
    expect(isLikelyUrl('')).toBe(false);
  });

  it('converts rich HTML into clean GFM Markdown', () => {
    const html = `
      <script>window.evil = 1;</script>
      <h1>Title</h1>
      <p>Hello <strong>bold</strong>, <em>italic</em>, <del>gone</del>, <code>x = 1</code>, and <a href="https://example.com">link</a>.<br>Next line</p>
      <pre><code class="language-ts">const a = 1;\nconst b = 2;</code></pre>
      <blockquote><p>Quoted text</p></blockquote>
      <ul>
        <li><input type="checkbox" checked> Done task</li>
        <li><input type="checkbox"> Open task</li>
      </ul>
      <ol>
        <li>First</li>
        <li>Second</li>
      </ol>
      <p><img src="https://example.com/a.png" alt="Diagram"></p>
      <hr>
      <table>
        <thead><tr><th align="left">Col</th><th align="right">Val</th></tr></thead>
        <tbody><tr><td>A</td><td>1</td></tr></tbody>
      </table>
    `;

    const md = htmlToCleanMarkdown(html);
    expect(md).not.toContain('window.evil');
    expect(md).toContain('# Title');
    expect(md).toContain(
      'Hello **bold**, *italic*, ~~gone~~, `x = 1`, and [link](https://example.com).\nNext line'
    );
    expect(md).toContain('```ts\nconst a = 1;\nconst b = 2;\n```');
    expect(md).toContain('> Quoted text');
    expect(md).toContain('- [x] Done task\n- [ ] Open task');
    expect(md).toContain('1. First\n2. Second');
    expect(md).toContain('![Diagram](https://example.com/a.png)');
    expect(md).toContain('---');
    expect(md).toContain('| Col  | Val  |');
    expect(md).toContain('| :--- | ---: |');
    expect(md).toContain('| A    | 1    |');
  });

  it('creates a valid Live Preview keymap extension wiring all expected shortcuts', () => {
    const onOpenLinkPopover = vi.fn();
    const onSendToAi = vi.fn();
    const ext = createLivePreviewKeymap({ onOpenLinkPopover, onSendToAi });

    const state = EditorState.create({
      doc: 'hello',
      extensions: [ext],
    });
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({ state, parent });
    mountedViews.push(view);

    const registered = state.facet(keymap).flat();
    const keys = new Set(registered.map((b) => b.key));

    for (const expectedKey of [
      'Mod-b',
      'Mod-i',
      'Mod-Shift-x',
      'Mod-e',
      'Mod-Shift-h',
      'Mod-k',
      'Mod-l',
      'Mod-Alt-0',
      'Mod-Alt-1',
      'Mod-Alt-2',
      'Mod-Alt-3',
      'Mod-Alt-4',
      'Mod-Alt-5',
      'Mod-Alt-6',
      'Mod-Shift-7',
      'Mod-Shift-8',
      'Mod-Shift-9',
      'Enter',
      'Tab',
      'Shift-Tab',
      'Backspace',
    ]) {
      expect(keys.has(expectedKey)).toBe(true);
    }

    const linkBinding = registered.find((b) => b.key === 'Mod-k');
    const aiBinding = registered.find((b) => b.key === 'Mod-l');
    expect(linkBinding?.run?.(view)).toBe(true);
    expect(onOpenLinkPopover).toHaveBeenCalledWith(view);
    expect(aiBinding?.run?.(view)).toBe(true);
    expect(onSendToAi).toHaveBeenCalledWith(view);
  });
});

describe('frontmatter helpers: removal range, empty regex, and /frontmatter slash command', () => {
  it('computes byte-preserving removal ranges for LF, CRLF, separator blank lines, no body, and BOM', () => {
    // LF with separator blank line + body
    const lfWithBlank = '---\ntitle: Hello\n---\n\n# Heading\nBody';
    const lfEnd = '---\ntitle: Hello\n---'.length;
    const r1 = computeFrontmatterRemovalRange(lfWithBlank, 0, lfEnd);
    expect(lfWithBlank.slice(0, r1.from) + lfWithBlank.slice(r1.to)).toBe(
      '# Heading\nBody'
    );

    // LF with two blank lines consumes at most ONE separator blank line
    const lfTwoBlanks = '---\ntitle: Hello\n---\n\n\n# Heading';
    const r2 = computeFrontmatterRemovalRange(lfTwoBlanks, 0, lfEnd);
    expect(lfTwoBlanks.slice(0, r2.from) + lfTwoBlanks.slice(r2.to)).toBe(
      '\n# Heading'
    );

    // LF with no separator blank line before body
    const lfNoBlank = '---\ntitle: Hello\n---\n# Heading';
    const r3 = computeFrontmatterRemovalRange(lfNoBlank, 0, lfEnd);
    expect(lfNoBlank.slice(0, r3.from) + lfNoBlank.slice(r3.to)).toBe(
      '# Heading'
    );

    // CRLF with separator blank line + body
    const crlfWithBlank = '---\r\ntitle: Hello\r\n---\r\n\r\n# Heading\r\nBody';
    const crlfEnd = '---\r\ntitle: Hello\r\n---'.length;
    const r4 = computeFrontmatterRemovalRange(crlfWithBlank, 0, crlfEnd);
    expect(crlfWithBlank.slice(0, r4.from) + crlfWithBlank.slice(r4.to)).toBe(
      '# Heading\r\nBody'
    );

    // No body (with and without trailing newline)
    const noBodyNoNl = '---\ntitle: \n---';
    const r5 = computeFrontmatterRemovalRange(noBodyNoNl, 0, noBodyNoNl.length);
    expect(noBodyNoNl.slice(0, r5.from) + noBodyNoNl.slice(r5.to)).toBe('');

    const noBodyWithNl = '---\ntitle: \n---\n';
    const r6 = computeFrontmatterRemovalRange(
      noBodyWithNl,
      0,
      '---\ntitle: \n---'.length
    );
    expect(noBodyWithNl.slice(0, r6.from) + noBodyWithNl.slice(r6.to)).toBe('');

    // Leading UTF-8 BOM is preserved
    const bomWithBody = '\uFEFF---\ntitle: Hello\n---\n\nBody';
    const bomEnd = '\uFEFF---\ntitle: Hello\n---'.length;
    const r7 = computeFrontmatterRemovalRange(bomWithBody, 0, bomEnd);
    expect(r7.from).toBe(1);
    expect(bomWithBody.slice(0, r7.from) + bomWithBody.slice(r7.to)).toBe(
      '\uFEFFBody'
    );

    const bomNoBody = '\uFEFF---\ntitle: \n---\n';
    const r8 = computeFrontmatterRemovalRange(
      bomNoBody,
      0,
      '\uFEFF---\ntitle: \n---'.length
    );
    expect(r8.from).toBe(1);
    expect(bomNoBody.slice(0, r8.from) + bomNoBody.slice(r8.to)).toBe('\uFEFF');
  });

  it('matches empty and non-empty frontmatter consistently with detectYamlFrontmatterEnd', () => {
    expect(FRONTMATTER_HEAD_RE.test('---\n---')).toBe(true);
    expect(FRONTMATTER_HEAD_RE.test('---\r\n---')).toBe(true);
    expect(FRONTMATTER_HEAD_RE.test('---\n...')).toBe(true);
    expect(FRONTMATTER_HEAD_RE.test('---\r\n...\r\nBody')).toBe(true);
    expect(FRONTMATTER_HEAD_RE.test('\uFEFF---\n---')).toBe(true);
    expect(FRONTMATTER_HEAD_RE.test('\uFEFF---\r\ntitle: A\r\n...\r\n')).toBe(
      true
    );
    expect(FRONTMATTER_HEAD_RE.test('---\ntitle: A\n---\n\nBody')).toBe(true);

    expect(FRONTMATTER_HEAD_RE.test('---')).toBe(false);
    expect(FRONTMATTER_HEAD_RE.test('---\n')).toBe(false);
    expect(FRONTMATTER_HEAD_RE.test('---\ntitle: A\n')).toBe(false);
    expect(FRONTMATTER_HEAD_RE.test('---\n---extra\n')).toBe(false);
  });

  it('omits /frontmatter (文档属性) from SlashMenu under Scheme A zero-noise frontmatter UX', () => {
    const fmItem = SLASH_MENU_ITEMS.find((item) => item.id === 'frontmatter');
    expect(fmItem).toBeUndefined();
    expect(
      SLASH_MENU_ITEMS.some((item) => item.label.includes('文档属性'))
    ).toBe(false);
  });
});

describe('blockWidgets: in-place single table and frontmatter patching', () => {
  const dummyBlockWidgetsConfig = {
    getFilePath: () => '/DemoVault/test.md',
    getVaultPath: () => '/DemoVault',
    getColorMode: () => 'light' as const,
    bridgeCss: '',
    resolveAssetUrl: (src: string) => src,
    onCommitHtmlBlockPatch: vi.fn().mockResolvedValue(undefined),
    onAskAiForHtmlBlock: vi.fn(),
    onOpenLink: vi.fn(),
  };

  it('patches a single table cell edit in-place and matches full scanDocumentBlocks output including shifted subsequent blocks', () => {
    const doc = [
      '---',
      'title: Demo',
      '---',
      '',
      '| Name | Role |',
      '| --- | --- |',
      '| Alice | Dev |',
      '| Bob | PM |',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '$$',
      'E = mc^2',
      '$$',
      '',
      '<div class="card">Hello</div>',
    ].join('\n');

    const state = EditorState.create({
      doc,
      extensions: [createBlockWidgetsExtension(dummyBlockWidgetsConfig)],
    });
    const initialBlocks = state.facet(blockWidgetsBlocksFacet);
    const aliceStart = doc.indexOf('Alice');
    const tr = state.update({
      changes: {
        from: aliceStart,
        to: aliceStart + 'Alice'.length,
        insert: 'Alexandra',
      },
    });

    const patched = tryPatchSingleBlockInPlace(initialBlocks, tr);
    const fullScan = scanDocumentBlocks(tr.state.doc);

    expect(patched).not.toBeNull();
    expect(patched).toEqual(fullScan);
    expect(tr.state.facet(blockWidgetsBlocksFacet)).toEqual(fullScan);

    // Adding a row inside the table also shifts line numbers, keys, and HTML byte offsets cleanly
    const tableBlock = fullScan.find((b) => b.kind === 'table')!;
    const trAddRow = tr.state.update({
      changes: {
        from: tableBlock.from,
        to: tableBlock.to,
        insert: [
          '| Name | Role |',
          '| --- | --- |',
          '| Alexandra | Dev |',
          '| Bob | PM |',
          '| Carol | QA |',
        ].join('\n'),
      },
    });
    const patchedAfterRow = tryPatchSingleBlockInPlace(
      tr.state.facet(blockWidgetsBlocksFacet),
      trAddRow
    );
    const fullScanAfterRow = scanDocumentBlocks(trAddRow.state.doc);

    expect(patchedAfterRow).not.toBeNull();
    expect(patchedAfterRow).toEqual(fullScanAfterRow);
    expect(trAddRow.state.facet(blockWidgetsBlocksFacet)).toEqual(
      fullScanAfterRow
    );
  });

  it('patches YAML frontmatter edits in-place and matches full scanDocumentBlocks output', () => {
    const doc = [
      '---',
      'title: Old Title',
      'tags:',
      '  - alpha',
      '---',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '<section><p>Block</p></section>',
    ].join('\n');

    const state = EditorState.create({
      doc,
      extensions: [createBlockWidgetsExtension(dummyBlockWidgetsConfig)],
    });
    const initialBlocks = state.facet(blockWidgetsBlocksFacet);
    const oldStart = doc.indexOf('Old Title');
    const tr = state.update({
      changes: {
        from: oldStart,
        to: oldStart + 'Old Title'.length,
        insert: 'Updated Multilingual 标题',
      },
    });

    const patched = tryPatchSingleBlockInPlace(initialBlocks, tr);
    const fullScan = scanDocumentBlocks(tr.state.doc);

    expect(patched).not.toBeNull();
    expect(patched).toEqual(fullScan);
    expect(tr.state.facet(blockWidgetsBlocksFacet)).toEqual(fullScan);

    // Adding a new frontmatter key shifts subsequent table and HTML blocks
    const fmBlock = fullScan[0];
    const trAddKey = tr.state.update({
      changes: {
        from: fmBlock.from,
        to: fmBlock.to,
        insert: [
          '---',
          'title: Updated Multilingual 标题',
          'author: Vera',
          'tags:',
          '  - alpha',
          '---',
        ].join('\n'),
      },
    });
    const patchedAddKey = tryPatchSingleBlockInPlace(
      tr.state.facet(blockWidgetsBlocksFacet),
      trAddKey
    );
    const fullScanAddKey = scanDocumentBlocks(trAddKey.state.doc);

    expect(patchedAddKey).not.toBeNull();
    expect(patchedAddKey).toEqual(fullScanAddKey);
    expect(trAddKey.state.facet(blockWidgetsBlocksFacet)).toEqual(
      fullScanAddKey
    );
  });

  it('falls back cleanly to null (full scan) on structural ambiguity in table or frontmatter edits', () => {
    const doc = [
      '---',
      'title: Hello',
      '---',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n');

    const state = EditorState.create({
      doc,
      extensions: [createBlockWidgetsExtension(dummyBlockWidgetsConfig)],
    });
    const initialBlocks = state.facet(blockWidgetsBlocksFacet);

    // 1. Blank line introduced inside table
    const rowPos = doc.indexOf('| 1 | 2 |');
    const trBlankTable = state.update({
      changes: { from: rowPos, to: rowPos, insert: '\n' },
    });
    expect(tryPatchSingleBlockInPlace(initialBlocks, trBlankTable)).toBeNull();
    expect(trBlankTable.state.facet(blockWidgetsBlocksFacet)).toEqual(
      scanDocumentBlocks(trBlankTable.state.doc)
    );

    // 2. Breaking frontmatter closing delimiter
    const closeDelimPos = doc.indexOf('---', 4);
    const trBrokenClose = state.update({
      changes: { from: closeDelimPos, to: closeDelimPos + 1, insert: 'x' },
    });
    expect(tryPatchSingleBlockInPlace(initialBlocks, trBrokenClose)).toBeNull();
    expect(trBrokenClose.state.facet(blockWidgetsBlocksFacet)).toEqual(
      scanDocumentBlocks(trBrokenClose.state.doc)
    );

    // 3. Introducing an early --- inside frontmatter body
    const titlePos = doc.indexOf('Hello');
    const trEarlyDelim = state.update({
      changes: {
        from: titlePos,
        to: titlePos + 'Hello'.length,
        insert: 'Hello\n---\nextra: 1',
      },
    });
    expect(tryPatchSingleBlockInPlace(initialBlocks, trEarlyDelim)).toBeNull();
    expect(trEarlyDelim.state.facet(blockWidgetsBlocksFacet)).toEqual(
      scanDocumentBlocks(trEarlyDelim.state.doc)
    );

    // 4. Introducing a fence inside table
    const onePos = doc.indexOf('1');
    const trFenceInTable = state.update({
      changes: { from: onePos, to: onePos + 1, insert: '1 |\n```ts\nx' },
    });
    expect(
      tryPatchSingleBlockInPlace(initialBlocks, trFenceInTable)
    ).toBeNull();
    expect(trFenceInTable.state.facet(blockWidgetsBlocksFacet)).toEqual(
      scanDocumentBlocks(trFenceInTable.state.doc)
    );
  });
});

describe('Wave 2 fixes: table <br>/pipes/padding, IME .compose fast path, and Frontmatter updateDOM & YAML types', () => {
  const dummyBlockWidgetsConfig = {
    getFilePath: () => '/DemoVault/test.md',
    getVaultPath: () => '/DemoVault',
    getColorMode: () => 'light' as const,
    bridgeCss: '',
    resolveAssetUrl: (src: string) => src,
    onCommitHtmlBlockPatch: vi.fn().mockResolvedValue(undefined),
    onAskAiForHtmlBlock: vi.fn(),
    onOpenLink: vi.fn(),
  };

  it('extractTableCellMarkdown strips WebKit trailing sentinel <br> without losing Shift+Enter line breaks', () => {
    const emptyCell = document.createElement('td');
    emptyCell.innerHTML = '<br>';
    expect(extractTableCellMarkdown(emptyCell)).toBe('');

    const shiftEnterCell = document.createElement('td');
    shiftEnterCell.innerHTML = 'a<br><br>';
    expect(extractTableCellMarkdown(shiftEnterCell)).toBe('a<br>');

    const twoLineCell = document.createElement('td');
    twoLineCell.innerHTML = 'a<br>b';
    expect(extractTableCellMarkdown(twoLineCell)).toBe('a<br>b');

    const blockLinesCell = document.createElement('td');
    blockLinesCell.innerHTML = '<div>first<br></div><div><br></div>';
    expect(extractTableCellMarkdown(blockLinesCell)).toBe('first<br>');
  });

  it('escapeCellPipes escapes unescaped pipes inside inline backtick code spans without double-escaping', () => {
    expect(escapeCellPipes('`a | b`')).toBe('`a \\| b`');
    expect(escapeCellPipes('``x | y``')).toBe('``x \\| y``');
    expect(escapeCellPipes('`a \\| b`')).toBe('`a \\| b`');
    expect(escapeCellPipes('p | `q | r` | s')).toBe('p \\| `q \\| r` \\| s');
  });

  it('patchGfmTableCell normalizes whitespace-only cells to single-space padding without exponential growth', () => {
    const tableWithEmpty = ['| A | B |', '| --- | --- |', '|   | ok |'].join(
      '\n'
    );

    const patchValue = patchGfmTableCell(tableWithEmpty, 0, 0, 'val');
    expect(patchValue).not.toBeNull();
    const afterVal =
      tableWithEmpty.slice(0, patchValue!.from) +
      patchValue!.insert +
      tableWithEmpty.slice(patchValue!.to);
    expect(afterVal).toBe(['| A | B |', '| --- | --- |', '| val | ok |'].join('\n'));

    const patchEmpty1 = patchGfmTableCell(tableWithEmpty, 0, 0, '');
    expect(patchEmpty1).not.toBeNull();
    const afterEmpty1 =
      tableWithEmpty.slice(0, patchEmpty1!.from) +
      patchEmpty1!.insert +
      tableWithEmpty.slice(patchEmpty1!.to);
    expect(afterEmpty1).toBe(
      ['| A | B |', '| --- | --- |', '|  | ok |'].join('\n')
    );

    // Repeating empty patches must stay idempotent instead of doubling spaces
    const patchEmpty2 = patchGfmTableCell(afterEmpty1, 0, 0, '');
    expect(patchEmpty2).not.toBeNull();
    const afterEmpty2 =
      afterEmpty1.slice(0, patchEmpty2!.from) +
      patchEmpty2!.insert +
      afterEmpty1.slice(patchEmpty2!.to);
    expect(afterEmpty2).toBe(afterEmpty1);
  });

  it('defers full block scanning for .compose userEvents (input.type.compose / delete.compose)', () => {
    const state = EditorState.create({
      doc: 'Hello world',
      extensions: [createBlockWidgetsExtension(dummyBlockWidgetsConfig)],
    });

    // @codemirror/view 6.43 emits 'input.type.compose' during CJK IME composition
    const trTypeCompose = state.update({
      changes: {
        from: state.doc.length,
        to: state.doc.length,
        insert: '\n```ts\nconst x = 1;\n```',
      },
      userEvent: 'input.type.compose',
    });
    expect(hasPendingBlockRescan(trTypeCompose.state)).toBe(true);
    expect(trTypeCompose.state.facet(blockWidgetsBlocksFacet)).toEqual([]);

    // 'delete.compose' also stays on the O(blocks) fast path
    const trDeleteCompose = trTypeCompose.state.update({
      changes: { from: 0, to: 1, insert: '' },
      userEvent: 'delete.compose',
    });
    expect(hasPendingBlockRescan(trDeleteCompose.state)).toBe(true);
    expect(trDeleteCompose.state.facet(blockWidgetsBlocksFacet)).toEqual([]);

    // Deferred rescan runs once forceRescanBlocksEffect is dispatched
    const trRescanned = trDeleteCompose.state.update({
      effects: forceRescanBlocksEffect.of(null),
    });
    expect(hasPendingBlockRescan(trRescanned.state)).toBe(false);
    expect(trRescanned.state.facet(blockWidgetsBlocksFacet)).toEqual(
      scanDocumentBlocks(trRescanned.state.doc)
    );
  });

  it('CollapsedFrontmatterPillWidget folds existing YAML into a 1-line pill when cursor is in body and unfolds raw YAML lines on click', () => {
    const doc = [
      '---',
      'title: Hello',
      'tags:',
      '  - alpha',
      'meta:',
      '  author: Ada',
      '  nested:',
      '    level: 2',
      'scores:',
      '  - 1',
      '  - 2',
      '---',
      '',
      'Body text',
    ].join('\n');

    const bodyPos = doc.indexOf('Body text');
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const state = EditorState.create({
      doc,
      selection: { anchor: bodyPos },
      extensions: [createBlockWidgetsExtension(dummyBlockWidgetsConfig)],
    });
    const view = new EditorView({ state, parent });
    mountedViews.push(view);

    const pill = parent.querySelector<HTMLElement>('.beread-lp-fm-pill');
    expect(pill).not.toBeNull();
    expect(
      pill!.querySelector('.beread-lp-fm-pill-badge')?.textContent
    ).toBe('YAML');
    expect(
      pill!.querySelector('.beread-lp-fm-pill-summary')?.textContent
    ).toBe('title, tags, meta 等 4 项');

    // Clicking the pill moves cursor inside frontmatter and reveals native raw YAML lines
    pill!.click();
    expect(parent.querySelector('.beread-lp-fm-pill')).toBeNull();
    expect(
      parent.querySelectorAll('.beread-lp-fm-raw-line').length
    ).toBeGreaterThanOrEqual(4);
    expect(view.state.doc.toString()).toBe(doc);

    // Moving cursor back into body re-collapses frontmatter into the 1-line pill
    view.dispatch({ selection: { anchor: bodyPos } });
    expect(parent.querySelector('.beread-lp-fm-pill')).not.toBeNull();
  });

  it('freezes block widget collapse while pointerSelectingField is active and resets on pointerup, keyboard selection, or docChanged', () => {
    const doc = ['$$', 'E = mc^2', '$$', '', '## Heading Below'].join('\n');
    const mathLinePos = doc.indexOf('E = mc^2');
    const headingPos = doc.indexOf('## Heading Below');

    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(mathLinePos),
      extensions: [createBlockWidgetsExtension(dummyBlockWidgetsConfig)],
    });
    const view = new EditorView({ state, parent });
    mountedViews.push(view);

    // Cursor inside display math -> raw source shown, no diagram widget
    expect(view.state.field(pointerSelectingField)).toBe(false);
    expect(parent.querySelector('.beread-lp-diagram')).toBeNull();

    // Pointer down freezes block widgets while moving selection to heading below
    view.dispatch({ effects: setPointerSelectingEffect.of(true) });
    expect(view.state.field(pointerSelectingField)).toBe(true);

    view.dispatch({
      selection: EditorSelection.cursor(headingPos),
      userEvent: 'select.pointer',
    });
    expect(view.state.field(pointerSelectingField)).toBe(true);
    expect(parent.querySelector('.beread-lp-diagram')).toBeNull();

    // Releasing pointer collapses the math block into DiagramBlockWidget
    view.dispatch({ effects: setPointerSelectingEffect.of(false) });
    expect(view.state.field(pointerSelectingField)).toBe(false);
    expect(parent.querySelector('.beread-lp-diagram')).not.toBeNull();

    // Keyboard selection resets pointerSelectingField immediately
    view.dispatch({ effects: setPointerSelectingEffect.of(true) });
    expect(view.state.field(pointerSelectingField)).toBe(true);
    view.dispatch({
      selection: EditorSelection.cursor(mathLinePos),
      userEvent: 'select',
    });
    expect(view.state.field(pointerSelectingField)).toBe(false);
    expect(parent.querySelector('.beread-lp-diagram')).toBeNull();

    // docChanged also resets pointerSelectingField immediately
    view.dispatch({ effects: setPointerSelectingEffect.of(true) });
    expect(view.state.field(pointerSelectingField)).toBe(true);
    view.dispatch({
      changes: { from: view.state.doc.length, to: view.state.doc.length, insert: '!' },
    });
    expect(view.state.field(pointerSelectingField)).toBe(false);
  });

  it('detects C1 callout last lines in O(1) across single-line, multi-line, EOF, and adjacent callouts', () => {
    const doc = Text.of([
      '> [!note] First',
      '> Body 1',
      '> Body 2',
      'Plain line',
      '> [!tip] Solo',
      '> [!warning] Adjacent',
      '> Adjacent body',
    ]);

    expect(isCalloutLastLine(doc, 1)).toBe(false);
    expect(isCalloutLastLine(doc, 2)).toBe(false);
    expect(isCalloutLastLine(doc, 3)).toBe(true);
    expect(isCalloutLastLine(doc, 5)).toBe(true);
    expect(isCalloutLastLine(doc, 6)).toBe(false);
    expect(isCalloutLastLine(doc, 7)).toBe(true);
  });

  it('detects Q3 plain blockquote first/last boundaries across multi-line, single-line, frontmatter-adjacent, and callout-adjacent quotes', () => {
    const doc = Text.of([
      '---',
      'title: Quotes',
      '---',
      '> First line',
      '> Middle line',
      '> Last line',
      'Plain paragraph',
      '> Single line quote',
      '',
      '> Before callout',
      '> [!note] Callout header',
      '> Callout body',
    ]);

    // Frontmatter ends at line 3; lines 4..6 are a 3-line plain quote
    expect(isPlainQuoteFirstLine(doc, 4, 3)).toBe(true);
    expect(isPlainQuoteLastLine(doc, 4)).toBe(false);
    expect(isPlainQuoteFirstLine(doc, 5, 3)).toBe(false);
    expect(isPlainQuoteLastLine(doc, 5)).toBe(false);
    expect(isPlainQuoteFirstLine(doc, 6, 3)).toBe(false);
    expect(isPlainQuoteLastLine(doc, 6)).toBe(true);

    // Line 8 is a single-line plain quote -> both first and last
    expect(isPlainQuoteFirstLine(doc, 8, 3)).toBe(true);
    expect(isPlainQuoteLastLine(doc, 8)).toBe(true);

    // Line 10 is followed immediately by a callout header -> ends the plain quote
    expect(isPlainQuoteFirstLine(doc, 10, 3)).toBe(true);
    expect(isPlainQuoteLastLine(doc, 10)).toBe(true);
  });

  it('tags diff, patch, dataview, and dataviewjs fenced blocks with richKind while keeping standard code blocks plain', () => {
    const doc = Text.of([
      '```diff',
      '-old',
      '+new',
      '```',
      '',
      '```patch',
      '@@ -1 +1 @@',
      '```',
      '',
      '```dataview',
      'TABLE status FROM "Projects"',
      '```',
      '',
      '```dataviewjs',
      'dv.list(dv.pages())',
      '```',
      '',
      '```ts',
      'const n = 1;',
      '```',
    ]);

    const codeBlocks = scanDocumentBlocks(doc).filter((b) => b.kind === 'code');
    expect(codeBlocks).toHaveLength(5);
    expect(codeBlocks[0].richKind).toBe('diff');
    expect(codeBlocks[1].richKind).toBe('diff');
    expect(codeBlocks[2].richKind).toBe('dataview');
    expect(codeBlocks[3].richKind).toBe('dataviewjs');
    expect(codeBlocks[4].richKind).toBeUndefined();
  });

  it('mounts Smart Table frame with attachSmartTableFrame and invokes its dispose callback on view destroy', () => {
    const observedTargets: Element[] = [];
    const disconnectSpy = vi.fn();
    const OriginalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockResizeObserver {
      observe(target: Element) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {
        disconnectSpy();
      }
    } as unknown as typeof ResizeObserver;

    try {
      const doc = [
        'Intro',
        '',
        '| ID | Title | Description |',
        '| --- | --- | --- |',
        '| 1 | Alpha | Longer prose description cell |',
        '| 2 | Beta | Another prose description cell |',
      ].join('\n');

      const parent = document.createElement('div');
      document.body.appendChild(parent);
      const state = EditorState.create({
        doc,
        extensions: [createBlockWidgetsExtension(dummyBlockWidgetsConfig)],
      });
      const view = new EditorView({ state, parent });

      const frameEl = parent.querySelector<HTMLElement>('.beread-lp-table-frame');
      expect(frameEl).not.toBeNull();
      const scrollEl = frameEl!.querySelector<HTMLElement>('.beread-lp-table-scroll');
      expect(scrollEl).not.toBeNull();
      expect(frameEl!.querySelector('.beread-table-xbar')).not.toBeNull();
      expect(frameEl!.querySelector('.beread-table-xbar-track')).not.toBeNull();
      expect(frameEl!.querySelector('.beread-table-xbar-thumb')).not.toBeNull();

      const tableEl = frameEl!.querySelector<HTMLTableElement>('table.beread-lp-table');
      expect(tableEl).not.toBeNull();
      expect(tableEl!.dataset.smartCols).toBe('true');
      expect(tableEl!.querySelector('colgroup[data-smart-colgroup="true"]')).not.toBeNull();
      expect(observedTargets).toContain(frameEl);
      expect(observedTargets).toContain(scrollEl);

      // Scroll listener from attachSmartTableFrame is active while mounted
      scrollEl!.dispatchEvent(new Event('scroll'));
      expect(frameEl!.classList.contains('is-scrolling-x')).toBe(true);
      expect(disconnectSpy).not.toHaveBeenCalled();

      // Destroying the view runs TableBlockWidget.destroy() -> disposeSmartTable()
      view.destroy();
      parent.remove();

      expect(disconnectSpy).toHaveBeenCalled();
      expect(frameEl!.classList.contains('is-scrolling-x')).toBe(false);
      // Scroll listener was cleanly removed by dispose()
      scrollEl!.dispatchEvent(new Event('scroll'));
      expect(frameEl!.classList.contains('is-scrolling-x')).toBe(false);
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });
});

describe('Read/Edit parity, newline fast path, live multimedia widgets, and overlay dismissal', () => {
  it('classifies media kinds, parses embed metadata, and counts tab list indentation as 4 spaces', () => {
    expect(classifyMediaKind('clip.mp4')).toBe('video');
    expect(classifyMediaKind('movie.m4v?token=1')).toBe('video');
    expect(classifyMediaKind('voice.flac')).toBe('audio');
    expect(classifyMediaKind('slides.pdf#page=9')).toBe('pdf');
    expect(classifyMediaKind('diagram.svg')).toBe('image');
    expect(classifyMediaKind('note.md')).toBeNull();

    expect(parseMediaEmbedMeta('slides.pdf#page=9', 'Deck|800x600')).toEqual({
      caption: 'Deck',
      width: 800,
      height: 600,
      page: 9,
      filename: 'slides.pdf',
    });
    expect(parseMediaEmbedMeta('video.webm', '640')).toEqual({
      caption: '',
      width: 640,
      filename: 'video.webm',
    });

    expect(computeListIndentLevel('')).toBe(0);
    expect(computeListIndentLevel('  ')).toBe(1);
    expect(computeListIndentLevel('    ')).toBe(2);
    expect(computeListIndentLevel('\t')).toBe(2);
    expect(computeListIndentLevel('\t\t')).toBe(4);
  });

  it('uses the 1-to-2 split and 2-to-1 merge fast paths on ### Heading + Enter / Backspace and bails out on structural hazards', () => {
    let lastFastPath: PlainNewlineEdit | null = null;
    const parent = document.createElement('div');
    document.body.appendChild(parent);

    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '### Heading\n\nBody line\n> Quote line',
        selection: EditorSelection.cursor(11),
        extensions: [
          markdown({ base: markdownLanguage }),
          createInlineLivePreviewExtension({
            resolveAssetUrl: (s) => s,
            onLinkClick: vi.fn(),
            getColorMode: () => 'light',
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              lastFastPath = findPlainNewlineSplitOrMergeEdit(update);
            }
          }),
        ],
      }),
    });
    mountedViews.push(view);

    // 1. Enter at end of `### Heading` -> 1-to-2 split fast path on lines [1, 2]
    view.dispatch({
      changes: { from: 11, to: 11, insert: '\n' },
      selection: EditorSelection.cursor(12),
    });
    expect(lastFastPath).toEqual({ kind: 'split', lines: [1, 2] });
    expect(parent.querySelector('.cm-line.beread-lp-h3')).not.toBeNull();

    // 2. Backspace at start of line 2 -> symmetric 2-to-1 merge fast path on line [1]
    view.dispatch({
      changes: { from: 11, to: 12, insert: '' },
      selection: EditorSelection.cursor(11),
    });
    expect(lastFastPath).toEqual({ kind: 'merge', lines: [1] });

    // 3. Structural blockquote line `> Quote line` must bail out to full rebuild (null)
    const quoteLine = view.state.doc.line(4);
    view.dispatch({
      selection: EditorSelection.cursor(quoteLine.to),
    });
    view.dispatch({
      changes: { from: quoteLine.to, to: quoteLine.to, insert: '\n' },
      selection: EditorSelection.cursor(quoteLine.to + 1),
    });
    expect(lastFastPath).toBeNull();
  });

  it('supports Escape/HardBreak hiding, nested ==highlight==, formatted #tags, mid-line $$math$$, code-safe %%comments%%, foldable callouts, and non-navigating media wikilinks', () => {
    const onWikilinkClick = vi.fn();
    const resolveWikilinkAsset = vi.fn((t: string) => `asset://vault/assets/${t}`);

    const lines = [
      'Escaped \\*star\\* and \\#hash and hardbreak\\',
      'Next line',
      '==mark `code` **bold** $x$==',
      '**#boldtag** ==#marktag== (#parentag)，#cjktag',
      '>#quotetag',
      'Mid-line $$a + b$$ formula',
      'Code `%%literal%%` and %%secret%%',
      '> [!TIP]- **Fold** `Title`',
      '> Hidden callout line',
      'Media link [[clip.mp4]] and image ![[hero.png|240]]',
      '',
    ];
    const docText = lines.join('\n');

    const parent = document.createElement('div');
    document.body.appendChild(parent);

    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: docText,
        selection: EditorSelection.cursor(docText.length),
        extensions: [
          markdown({ base: markdownLanguage }),
          createInlineLivePreviewExtension({
            resolveAssetUrl: (s) => `asset://rel/${s}`,
            resolveWikilinkAsset,
            onLinkClick: vi.fn(),
            onWikilinkClick,
            getColorMode: () => 'light',
          }),
        ],
      }),
    });
    mountedViews.push(view);

    const cmLines = Array.from(parent.querySelectorAll('.cm-line'));

    // 1. Escape and trailing HardBreak `\` hidden
    expect(cmLines[0]?.textContent).not.toContain('\\');
    expect(cmLines[0]?.textContent).toContain('*star*');
    expect(cmLines[0]?.textContent).toContain('#hash');

    // 2. ==highlight== wraps nested inline code, bold, and math
    expect(cmLines[2]?.querySelector('.beread-lp-mark')).not.toBeNull();
    expect(cmLines[2]?.querySelector('.beread-lp-inline-code')).not.toBeNull();
    expect(cmLines[2]?.querySelector('.beread-lp-strong')).not.toBeNull();
    expect(cmLines[2]?.querySelector('.beread-lp-math-inline')).not.toBeNull();

    // 3. #tags match after **, ==, (, fullwidth punctuation, and >
    const tagsLine3 = Array.from(
      cmLines[3]?.querySelectorAll('.beread-lp-tag') ?? []
    ).map((el) => el.getAttribute('data-tag'));
    expect(tagsLine3).toEqual(['boldtag', 'marktag', 'parentag', 'cjktag']);
    const tagsLine4 = Array.from(
      cmLines[4]?.querySelectorAll('.beread-lp-tag') ?? []
    ).map((el) => el.getAttribute('data-tag'));
    expect(tagsLine4).toEqual(['quotetag']);

    // 4. Mid-line $$a + b$$ renders inline math without stray `$`
    expect(cmLines[5]?.querySelector('.beread-lp-math-inline')).not.toBeNull();
    expect(cmLines[5]?.textContent).not.toContain('$');

    // 5. %% inside backticks is ignored; real %%secret%% is styled as comment
    expect(cmLines[6]?.querySelector('.beread-lp-inline-code')?.textContent).toBe(
      '%%literal%%'
    );
    expect(
      cmLines[6]?.querySelector('.beread-lp-obs-comment-body')?.textContent
    ).toBe('secret');

    // 6. Foldable callout header strips Markdown from custom title and collapses body
    const calloutHeader = cmLines[7]?.querySelector('.beread-lp-callout-header');
    expect(calloutHeader?.querySelector('.beread-lp-callout-title')?.textContent).toBe(
      'Fold Title'
    );
    const foldBtn = calloutHeader?.querySelector<HTMLButtonElement>(
      '.beread-lp-callout-fold-btn'
    );
    expect(foldBtn?.getAttribute('data-callout-fold')).toBe('-');
    expect(cmLines[8]?.classList.contains('beread-lp-callout-body-collapsed')).toBe(
      true
    );

    // Clicking fold button toggles `-` -> `+` surgically
    foldBtn!.click();
    expect(view.state.doc.line(8).text).toBe('> [!TIP]+ **Fold** `Title`');

    // 7. Binary media wikilink does not trigger note navigation; wikilink image uses resolveWikilinkAsset
    const mediaLink = parent.querySelector<HTMLElement>(
      '.beread-lp-wikilink.is-media'
    );
    expect(mediaLink).not.toBeNull();
    expect(mediaLink?.hasAttribute('data-wikilink-target')).toBe(false);
    mediaLink!.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    mediaLink!.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true }));
    expect(onWikilinkClick).not.toHaveBeenCalled();

    // Move cursor back to end so image widget is unfocused and verify resolveWikilinkAsset
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    const img = parent.querySelector<HTMLImageElement>('img.beread-lp-image');
    expect(img?.getAttribute('src')).toBe('asset://vault/assets/hero.png');
    expect(img?.style.width).toBe('240px');
    expect(resolveWikilinkAsset).toHaveBeenCalledWith('hero.png');
  });

  it('renders standalone video, audio, and PDF block widgets with 编辑源码 toggle and Blob URL cleanup on destroy', async () => {
    const createdBlobUrls: string[] = [];
    const revokedBlobUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    URL.createObjectURL = vi.fn(() => {
      const url = `blob:beread-test-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedBlobUrls.push(url);
    });

    try {
      const docText = [
        '![Demo|640x360](clip.mp4)',
        '',
        '![[track.mp3|Episode 1]]',
        '',
        '![[paper.pdf#page=4|Research]]',
        '',
      ].join('\n');

      const scanned = scanDocumentBlocks(Text.of(docText.split('\n')));
      const mediaBlocks = scanned.filter((b) => b.kind === 'media');
      expect(mediaBlocks).toHaveLength(3);
      expect(mediaBlocks.map((b) => b.mediaKind)).toEqual([
        'video',
        'audio',
        'pdf',
      ]);

      const readBinaryBase64 = vi.fn().mockResolvedValue({
        base64: 'JVBERi0xLjQK',
        mime: 'application/pdf',
      });

      const parent = document.createElement('div');
      document.body.appendChild(parent);
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: docText,
          selection: EditorSelection.cursor(docText.length),
          extensions: [
            createBlockWidgetsExtension({
              getFilePath: () => '/DemoVault/sub/note.md',
              getVaultPath: () => '/DemoVault',
              getColorMode: () => 'light',
              bridgeCss: '',
              resolveAssetUrl: (src) => `asset://vault/${src}`,
              resolveWikilinkAsset: (target) =>
                target.endsWith('.pdf') ? '' : `asset://vault/assets/${target}`,
              readBinaryBase64,
              onCommitHtmlBlockPatch: vi.fn().mockResolvedValue(undefined),
              onAskAiForHtmlBlock: vi.fn(),
              onOpenLink: vi.fn(),
            }),
          ],
        }),
      });

      // Wait a microtask for lazy PDF Blob fallback to resolve
      await Promise.resolve();
      await Promise.resolve();

      const videoEl = parent.querySelector<HTMLVideoElement>(
        '.cm-lp-media-card.is-video video'
      );
      expect(videoEl?.getAttribute('src')).toBe('asset://vault/clip.mp4');
      expect(videoEl?.controls).toBe(true);

      const audioEl = parent.querySelector<HTMLAudioElement>(
        '.cm-lp-media-card.is-audio audio'
      );
      expect(audioEl?.getAttribute('src')).toBe('asset://vault/assets/track.mp3');

      const pdfCard = parent.querySelector<HTMLElement>(
        '.cm-lp-media-card.is-pdf'
      );
      expect(pdfCard?.querySelector('.beread-media-page-badge')?.textContent).toBe(
        'P.4'
      );
      const pdfFrame = pdfCard?.querySelector<HTMLIFrameElement>(
        'iframe.beread-media-pdf-frame'
      );
      expect(readBinaryBase64).toHaveBeenCalledWith('paper.pdf');
      expect(pdfFrame?.getAttribute('src')).toBe('blob:beread-test-1#page=4');
      expect(pdfFrame?.getAttribute('height')).toBe('520');

      // Clicking 编辑源码 moves cursor onto the media line and reveals source
      const editBtn = parent.querySelector<HTMLButtonElement>(
        '.cm-lp-media-card.is-video .cm-lp-media-edit-btn'
      );
      expect(editBtn).not.toBeNull();
      editBtn!.click();
      expect(view.state.selection.main.head).toBe(0);

      // Destroy revokes all created Blob URLs cleanly
      view.destroy();
      parent.remove();
      expect(revokedBlobUrls).toEqual(['blob:beread-test-1']);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('dismisses BubbleToolbar on outside pointerdown, Escape, and window blur', () => {
    const view = createTestView('Hello world', { anchor: 0, head: 5 });
    const makeRect = () =>
      ({
        left: 100,
        top: 100,
        right: 160,
        bottom: 120,
        width: 60,
        height: 20,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

    // 1. Outside pointerdown dismisses
    const onClose1 = vi.fn();
    const res1 = render(
      React.createElement(BubbleToolbar, {
        view,
        rect: makeRect(),
        onOpenLinkPopover: vi.fn(),
        onClose: onClose1,
      })
    );
    expect(res1.container.querySelector('.beread-lp-bubble')).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onClose1).toHaveBeenCalledTimes(1);
    expect(res1.container.querySelector('.beread-lp-bubble')).toBeNull();
    res1.unmount();

    // 2. Escape dismisses
    const onClose2 = vi.fn();
    const res2 = render(
      React.createElement(BubbleToolbar, {
        view,
        rect: makeRect(),
        onOpenLinkPopover: vi.fn(),
        onClose: onClose2,
      })
    );
    expect(res2.container.querySelector('.beread-lp-bubble')).not.toBeNull();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
    });
    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(res2.container.querySelector('.beread-lp-bubble')).toBeNull();
    res2.unmount();

    // 3. Window blur dismisses
    const onClose3 = vi.fn();
    const res3 = render(
      React.createElement(BubbleToolbar, {
        view,
        rect: makeRect(),
        onOpenLinkPopover: vi.fn(),
        onClose: onClose3,
      })
    );
    expect(res3.container.querySelector('.beread-lp-bubble')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(onClose3).toHaveBeenCalledTimes(1);
    expect(res3.container.querySelector('.beread-lp-bubble')).toBeNull();
    res3.unmount();
  });
});
