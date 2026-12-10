import React from 'react';
import { act, render } from '@testing-library/react';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Text } from '@codemirror/state';
import { EditorView, keymap, type WidgetType } from '@codemirror/view';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { useVaultStore } from '../../stores/vaultStore';
import hljs, { highlightCodeHtmlCached } from '../hljs';
import { setCachedNoteEmbedContent } from '../navigationAndAssets';
import { classifyMediaKind, parseMediaEmbedMeta, renderKatexToHtml } from '../richMedia';
import {
  blockWidgetsBlocksFacet,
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
  documentLinkRefsField,
  findPlainNewlineSplitOrMergeEdit,
  isCalloutLastLine,
  isPlainQuoteFirstLine,
  isPlainQuoteLastLine,
  multilineObsCommentsField,
  type PlainNewlineEdit,
} from './inlineDecorations';
import {
  createLivePreviewKeymap,
  handleSmartBackspace,
  handleSmartEnter,
  handleTabIndent,
  htmlToCleanMarkdown,
  isLikelyUrl,
  toggleBlockquote,
  toggleHeadingLevel,
  toggleInlineWrap,
  toggleListType,
} from './commands';
import { BubbleToolbar, SLASH_MENU_ITEMS } from './overlays';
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
      // Extra cells survive in the model (never dropped on write) but are not rendered.
      rows: [
        ['1', '2', ''],
        ['x', 'y', 'z', 'extra'],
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

  it('handles tables, nested lists, links, code spans/fences, images, and line breaks in htmlToCleanMarkdown', () => {
    expect(htmlToCleanMarkdown('   ')).toBe('');

    // Tables: style text-align, ragged rows, <br> inside cells, empty table, nested table ignored
    const tableMd = htmlToCleanMarkdown(`
      <table>
        <tr>
          <th style="text-align: center">Topic</th>
          <th>Detail</th>
        </tr>
        <tr>
          <td>Line 1<br>Line 2</td>
          <td><strong>Important</strong></td>
          <td>Extra</td>
        </tr>
      </table>
      <table><tr></tr></table>
    `);
    expect(tableMd).toBe(
      [
        '| Topic            | Detail        |       |',
        '| :--------------: | ------------- | ----- |',
        '| Line 1<br>Line 2 | **Important** | Extra |',
      ].join('\n')
    );

    const nestedTableMd = htmlToCleanMarkdown(
      '<table><tr><th>Outer</th></tr><tr><td>Top<table><tr><td>Inner</td></tr></table></td></tr></table>'
    );
    expect(nestedTableMd.split('\n')).toHaveLength(3);

    // Nested lists: nested <ul>, <ol start>, <p> inside <li>, checkbox inside <p>
    const listMd = htmlToCleanMarkdown(`
      <ul>
        <li><p>Parent</p>
          <ul>
            <li>Child A</li>
            <li>Child B</li>
          </ul>
        </li>
        <li>
          <p><input type="checkbox" checked> Nested task</p>
          <ol start="3">
            <li>Third</li>
            <li>Fourth</li>
          </ol>
        </li>
      </ul>
    `);
    expect(listMd).toBe(
      [
        '- Parent',
        '  - Child A',
        '  - Child B',
        '- [x] Nested task',
        '  3. Third',
        '  4. Fourth',
      ].join('\n')
    );

    // Links: empty label falls back to href, missing href unwraps, formatted label preserved
    const linkMd = htmlToCleanMarkdown(
      '<p><a href="https://example.com"></a> and <a>plain</a> and <a href="/docs"><strong>Docs</strong></a></p>'
    );
    expect(linkMd).toBe(
      '[https://example.com](https://example.com) and plain and [**Docs**](/docs)'
    );

    // Code: inline backticks, padded spaces, fenced triple backticks, lang- class on <pre>
    const codeMd = htmlToCleanMarkdown(
      '<p>Run <code>`a`</code> and <code> b </code></p><pre class="lang-py">print("```")\n</pre>'
    );
    expect(codeMd).toBe(
      'Run `` `a` `` and `  b  `\n\n````py\nprint("```")\n````'
    );

    // Images: missing alt allowed, missing src omitted
    const imgMd = htmlToCleanMarkdown(
      '<p><img src="https://example.com/pic.png"><img alt="missing src"></p>'
    );
    expect(imgMd).toBe('![](https://example.com/pic.png)');

    // Line breaks, inline marker variants, skipped tags, and multi-paragraph blockquotes
    const miscMd = htmlToCleanMarkdown(
      '<style>.x{color:red}</style><p>a<b> b </b>c<i>d</i><s>e</s><mark>f</mark><strong>   </strong><br>g</p><blockquote><p>First</p><p>Second</p></blockquote>'
    );
    expect(miscMd).toBe('a **b** c*d*~~e~~==f==\ng\n\n> First\n>\n> Second');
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

  it('supports custom sendToAiKey and null unbinding in createLivePreviewKeymap', () => {
    const onSendToAi = vi.fn();

    // Custom key via second parameter
    const customState = EditorState.create({
      doc: 'hello',
      extensions: [createLivePreviewKeymap({ onSendToAi }, 'Mod-Shift-l')],
    });
    const customBindings = customState.facet(keymap).flat();
    expect(customBindings.some((b) => b.key === 'Mod-l')).toBe(false);
    const customAi = customBindings.find((b) => b.key === 'Mod-Shift-l');
    expect(customAi).toBeDefined();

    const view = createTestView('hello');
    expect(customAi?.run?.(view)).toBe(true);
    expect(onSendToAi).toHaveBeenCalledWith(view);

    // Null unbinding removes the sendToAi binding while preserving formatting shortcuts
    const unboundState = EditorState.create({
      doc: 'hello',
      extensions: [createLivePreviewKeymap({ onSendToAi }, null)],
    });
    const unboundBindings = unboundState.facet(keymap).flat();
    expect(unboundBindings.some((b) => b.key === 'Mod-l')).toBe(false);
    expect(unboundBindings.some((b) => b.key === 'Mod-Shift-l')).toBe(false);
    expect(unboundBindings.some((b) => b.key === 'Mod-b')).toBe(true);

    // Rebinding sendToAiKey to Mod-b or suppressing formatting keys gives user binding priority over Mod-b bold
    const reboundToBoldState = EditorState.create({
      doc: 'hello',
      extensions: [
        createLivePreviewKeymap(
          {
            onSendToAi,
            suppressedFormattingKeys: new Set(['Mod-b', 'Mod-k']),
          },
          'Mod-b'
        ),
      ],
    });
    const reboundBindings = reboundToBoldState.facet(keymap).flat();
    const modBEntries = reboundBindings.filter((b) => b.key === 'Mod-b');
    expect(modBEntries).toHaveLength(1);
    expect(reboundBindings.some((b) => b.key === 'Mod-k')).toBe(false);
    expect(reboundBindings.some((b) => b.key === 'Mod-i')).toBe(true);

    onSendToAi.mockClear();
    const boldOverrideView = createTestView('hello', { anchor: 0, head: 5 });
    expect(modBEntries[0]?.run?.(boldOverrideView)).toBe(true);
    expect(onSendToAi).toHaveBeenCalledWith(boldOverrideView);
    expect(boldOverrideView.state.doc.toString()).toBe('hello');
  });
});

describe('frontmatter /frontmatter slash command', () => {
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
    // jsdom has no layout: give table containers a width so smart layout runs.
    const tableWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return /beread-(?:lp-)?table-(?:wrap|scroll|frame)/.test(this.className) ? 720 : 0;
      });
    onTestFinished(() => tableWidthSpy.mockRestore());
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
          markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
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
          markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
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

describe('incremental inline state, per-file embed revisions, media heights/wrappers, width image deletion, math Smart Enter, and BOM', () => {
  function collectViewWidgets(view: EditorView): WidgetType[] {
    const widgets: WidgetType[] = [];
    for (const source of view.state.facet(EditorView.decorations)) {
      const set = typeof source === 'function' ? source(view) : source;
      set.between(0, view.state.doc.length, (_from, _to, deco) => {
        if (deco.spec.widget) {
          widgets.push(deco.spec.widget);
        }
      });
    }
    return widgets;
  }

  it('keeps documentLinkRefsField cached across plain prose edits and recomputes on ref-def, multiline URL, fence, or BOM edits', () => {
    const doc = [
      '\uFEFF[bomref]: https://bom.example',
      'See [docs] and [multi].',
      '',
      '[docs]: https://docs.example',
      '[multi]:',
      'https://multi.example',
    ].join('\n');

    let state = EditorState.create({
      doc,
      extensions: [documentLinkRefsField],
    });

    const initialRefs = state.field(documentLinkRefsField);
    expect(initialRefs.get('bomref')).toBe('https://bom.example');
    expect(initialRefs.get('docs')).toBe('https://docs.example');
    expect(initialRefs.get('multi')).toBe('https://multi.example');

    // Editing unrelated prose keeps the exact same Map reference (no full rescan)
    const prosePos = state.doc.line(2).to;
    state = state.update({
      changes: { from: prosePos, to: prosePos, insert: ' extra' },
    }).state;
    expect(state.field(documentLinkRefsField)).toBe(initialRefs);

    // Editing a link-reference definition line recomputes
    const docsLine = state.doc.line(4);
    state = state.update({
      changes: {
        from: docsLine.from,
        to: docsLine.to,
        insert: '[docs]: https://updated.example',
      },
    }).state;
    const afterDefEdit = state.field(documentLinkRefsField);
    expect(afterDefEdit).not.toBe(initialRefs);
    expect(afterDefEdit.get('docs')).toBe('https://updated.example');

    // Editing the continuation URL line of a 2-line definition recomputes
    const multiUrlLine = state.doc.line(6);
    state = state.update({
      changes: {
        from: multiUrlLine.from,
        to: multiUrlLine.to,
        insert: 'https://multi-v2.example',
      },
    }).state;
    expect(state.field(documentLinkRefsField).get('multi')).toBe(
      'https://multi-v2.example'
    );

    // Inserting a code fence above `[docs]` hides it
    const line3 = state.doc.line(3);
    state = state.update({
      changes: { from: line3.from, to: line3.to, insert: '```' },
    }).state;
    expect(state.field(documentLinkRefsField).has('docs')).toBe(false);
  });

  it('tracks multiline Obsidian comments once per transaction in multilineObsCommentsField and remaps on plain edits', () => {
    const doc = [
      'Intro line',
      '',
      '%%',
      'Hidden line 1',
      'Hidden line 2',
      '%%',
      '',
      'Tail line',
    ].join('\n');

    let state = EditorState.create({
      doc,
      extensions: [multilineObsCommentsField],
    });

    const initialBlocks = state.field(multilineObsCommentsField);
    expect(initialBlocks).toHaveLength(1);
    expect(initialBlocks[0].startLine).toBe(3);
    expect(initialBlocks[0].endLine).toBe(6);

    // Editing after the comment block keeps the exact same array reference
    const tailPos = state.doc.line(8).to;
    state = state.update({
      changes: { from: tailPos, to: tailPos, insert: '!' },
    }).state;
    expect(state.field(multilineObsCommentsField)).toBe(initialBlocks);

    // Inserting a newline before the comment remaps line numbers cleanly
    const introPos = state.doc.line(1).to;
    state = state.update({
      changes: { from: introPos, to: introPos, insert: '\nSecond intro' },
    }).state;
    const remapped = state.field(multilineObsCommentsField);
    expect(remapped).toHaveLength(1);
    expect(remapped[0].startLine).toBe(4);
    expect(remapped[0].endLine).toBe(7);

    // Removing the closing `%%` recomputes and clears the block
    const closeLine = state.doc.line(7);
    state = state.update({
      changes: { from: closeLine.from, to: closeLine.to, insert: '' },
    }).state;
    expect(state.field(multilineObsCommentsField)).toHaveLength(0);
  });

  it('keys note embeds by fileRevisionByPath so saving the current note does not rebuild embeds of other notes', async () => {
    const prev = useVaultStore.getState();
    const targetPath = '/DemoVault/TargetNote.md';
    const currentPath = '/DemoVault/CurrentNote.md';

    try {
      useVaultStore.setState({
        vaultPath: '/DemoVault',
        activePath: currentPath,
        tree: [
          { name: 'CurrentNote.md', path: currentPath, isDir: false },
          { name: 'TargetNote.md', path: targetPath, isDir: false },
        ],
        tabDocs: {
          ...prev.tabDocs,
          [targetPath]: {
            path: targetPath,
            content: 'Original target content',
            savedContent: 'Original target content',
            lastDiskContent: 'Original target content',
            sha256: 'sha-1',
            isDirty: false,
            externalConflict: null,
            undoStack: [],
            redoStack: [],
            loaded: true,
          },
        },
        fileRevisionSeq: 0,
        fileRevisionByPath: {},
      });

      const docText = 'Intro\n\n![[TargetNote]]\n\nTail';
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: docText,
          selection: EditorSelection.cursor(docText.length),
          extensions: [
            markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
            createInlineLivePreviewExtension({
              resolveAssetUrl: (s) => s,
              onLinkClick: vi.fn(),
              getColorMode: () => 'light',
            }),
          ],
        }),
      });
      mountedViews.push(view);

      const wrap = parent.querySelector<HTMLElement>('.beread-lp-embed-wrap');
      expect(wrap).not.toBeNull();
      const initialCard = wrap!.querySelector<HTMLElement>(
        '.beread-embed-card.beread-lp-embed-card'
      );
      expect(initialCard).not.toBeNull();
      expect(initialCard!.textContent).toContain('Original target content');

      // Saving the current note increments global seq & currentPath revision only -> embed card DOM stays intact
      useVaultStore.setState({
        fileRevisionSeq: 1,
        fileRevisionByPath: { [currentPath]: 1 },
      });
      await Promise.resolve();
      await Promise.resolve();

      const afterCurrentSaveCard = parent.querySelector<HTMLElement>(
        '.beread-embed-card.beread-lp-embed-card'
      );
      expect(afterCurrentSaveCard).toBe(initialCard);

      // Saving the embedded target note bumps targetPath revision -> embed card refreshes with updated content
      useVaultStore.setState({
        tabDocs: {
          ...useVaultStore.getState().tabDocs,
          [targetPath]: {
            ...useVaultStore.getState().tabDocs[targetPath],
            content: 'Updated target content',
            savedContent: 'Updated target content',
            lastDiskContent: 'Updated target content',
          },
        },
        fileRevisionSeq: 2,
        fileRevisionByPath: { [currentPath]: 1, [targetPath]: 1 },
      });
      await Promise.resolve();
      await Promise.resolve();

      const afterTargetSaveCard = parent.querySelector<HTMLElement>(
        '.beread-embed-card.beread-lp-embed-card'
      );
      expect(afterTargetSaveCard).not.toBeNull();
      expect(afterTargetSaveCard!.textContent).toContain(
        'Updated target content'
      );

      view.destroy();
      parent.remove();
    } finally {
      useVaultStore.setState({
        vaultPath: prev.vaultPath,
        activePath: prev.activePath,
        tree: prev.tree,
        tabDocs: prev.tabDocs,
        fileRevisionSeq: prev.fileRevisionSeq,
        fileRevisionByPath: prev.fileRevisionByPath,
      });
    }
  });

  it('wraps inline block widgets in height-map-safe wrappers, provides estimatedHeight, and revokes inline media Blob URLs on destroy', async () => {
    const createdBlobUrls: string[] = [];
    const revokedBlobUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    URL.createObjectURL = vi.fn(() => {
      const url = `blob:inline-media-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedBlobUrls.push(url);
    });

    try {
      const docText = [
        '![Sized|400](sized-test.png)',
        '![Plain](plain-test.png)',
        'Watch ![Clip|640x360](clip.mp4) now',
        'Listen ![Track](voice.mp3) now',
        'Read ![Deck|800x600](slides.pdf) now',
        '',
      ].join('\n');

      const parent = document.createElement('div');
      document.body.appendChild(parent);
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: docText,
          selection: EditorSelection.cursor(docText.length),
          extensions: [
            markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
            createInlineLivePreviewExtension({
              resolveAssetUrl: (s) => `asset://vault/${s}`,
              readBinaryBase64: vi.fn().mockResolvedValue({
                base64: 'JVBERi0xLjQK',
                mime: 'application/pdf',
              }),
              onLinkClick: vi.fn(),
              getColorMode: () => 'light',
            }),
          ],
        }),
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(
        parent.querySelectorAll('.beread-lp-image-wrap > .beread-lp-image-card')
      ).toHaveLength(2);
      expect(
        parent.querySelectorAll(
          '.beread-lp-media-inline-wrap > .cm-lp-media-card.beread-lp-media-card.is-inline'
        )
      ).toHaveLength(3);

      const widgets = collectViewWidgets(view);
      const heights = widgets.map((w) => w.estimatedHeight);
      // Sized image (400px -> 400*0.625 + 20 = 270), plain image (-1), video (360+12+28 = 400), audio (96), pdf (600+48 = 648)
      expect(heights).toContain(270);
      expect(heights).toContain(-1);
      expect(heights).toContain(400);
      expect(heights).toContain(96);
      expect(heights).toContain(648);

      // Destroying the view must revoke Blob URLs tracked on the wrapper root
      view.destroy();
      parent.remove();
      expect(revokedBlobUrls).toEqual(['blob:inline-media-1']);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('deletes the exact range of an image written with width syntax even after earlier edits shift offsets', () => {
    const docText = 'Intro line\n\nBefore ![Hero Banner|320](hero.png) after\n';
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: docText,
        selection: EditorSelection.cursor(docText.length),
        extensions: [
          markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
          createInlineLivePreviewExtension({
            resolveAssetUrl: (s) => `asset://rel/${s}`,
            onLinkClick: vi.fn(),
            getColorMode: () => 'light',
          }),
        ],
      }),
    });
    mountedViews.push(view);

    // Edit line 1 via single-line fast path so line 3's image widget keeps stale initial offsets
    const line1End = view.state.doc.line(1).to;
    view.dispatch({
      selection: EditorSelection.cursor(line1End),
    });
    view.dispatch({
      changes: { from: line1End, to: line1End, insert: ' extended' },
      selection: EditorSelection.cursor(line1End + ' extended'.length),
    });

    const deleteBtn = parent.querySelector<HTMLButtonElement>(
      '.beread-lp-image-delete'
    );
    expect(deleteBtn).not.toBeNull();
    deleteBtn!.click();

    expect(view.state.doc.toString()).toBe(
      'Intro line extended\n\nBefore  after\n'
    );
  });

  it('does not continue lists or quotes on Smart Enter inside $$ math blocks (with or without blockWidgets)', () => {
    const mathDoc = '$$\n- x\n> y\n$$\n\n- outside';

    // 1. Without blockWidgets (fallback scanner)
    const plainView = createTestView(mathDoc);
    const mathBullet = plainView.state.doc.line(2);
    plainView.dispatch({ selection: EditorSelection.cursor(mathBullet.to) });
    expect(handleSmartEnter(plainView)).toBe(false);
    expect(plainView.state.doc.toString()).toBe(mathDoc);

    const mathQuote = plainView.state.doc.line(3);
    plainView.dispatch({ selection: EditorSelection.cursor(mathQuote.to) });
    expect(handleSmartEnter(plainView)).toBe(false);
    expect(plainView.state.doc.toString()).toBe(mathDoc);

    const outsideLine = plainView.state.doc.line(6);
    plainView.dispatch({ selection: EditorSelection.cursor(outsideLine.to) });
    expect(handleSmartEnter(plainView)).toBe(true);
    expect(plainView.state.doc.toString()).toBe(
      '$$\n- x\n> y\n$$\n\n- outside\n- '
    );

    // 2. With blockWidgets installed (blocks fast path)
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const blockView = new EditorView({
      parent,
      state: EditorState.create({
        doc: mathDoc,
        selection: EditorSelection.cursor(mathDoc.indexOf('- x') + 3),
        extensions: [
          createBlockWidgetsExtension({
            getFilePath: () => '/DemoVault/math.md',
            getVaultPath: () => '/DemoVault',
            getColorMode: () => 'light',
            bridgeCss: '',
            resolveAssetUrl: (s) => s,
            onCommitHtmlBlockPatch: vi.fn().mockResolvedValue(undefined),
            onAskAiForHtmlBlock: vi.fn(),
            onOpenLink: vi.fn(),
          }),
        ],
      }),
    });
    mountedViews.push(blockView);

    expect(handleSmartEnter(blockView)).toBe(false);
    expect(blockView.state.doc.toString()).toBe(mathDoc);
  });

  it('handles a leading UTF-8 BOM without breaking frontmatter, first-line decorations, or Smart Enter', () => {
    const inlineExt = () => [
      markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
      createInlineLivePreviewExtension({
        resolveAssetUrl: (s) => s,
        onLinkClick: vi.fn(),
        getColorMode: () => 'light',
      }),
    ];

    // 1. BOM + YAML frontmatter
    const fmDoc = '\uFEFF---\ntitle: BOM\n---\n\n# Heading\nBody';
    const fmParent = document.createElement('div');
    document.body.appendChild(fmParent);
    const fmView = new EditorView({
      parent: fmParent,
      state: EditorState.create({
        doc: fmDoc,
        selection: EditorSelection.cursor(fmDoc.length),
        extensions: inlineExt(),
      }),
    });
    mountedViews.push(fmView);
    expect(fmParent.querySelector('.beread-lp-hr-widget')).toBeNull();
    expect(fmParent.querySelector('.cm-line.beread-lp-h1')).not.toBeNull();

    // 2. BOM + first-line ATX heading
    const hDoc = '\uFEFF# First Heading\nBody';
    const hParent = document.createElement('div');
    document.body.appendChild(hParent);
    const hView = new EditorView({
      parent: hParent,
      state: EditorState.create({
        doc: hDoc,
        selection: EditorSelection.cursor(hDoc.length),
        extensions: inlineExt(),
      }),
    });
    mountedViews.push(hView);
    const hLines = Array.from(hParent.querySelectorAll('.cm-line'));
    expect(hLines[0]?.classList.contains('beread-lp-h1')).toBe(true);
    expect(hLines[0]?.classList.contains('beread-lp-heading-first')).toBe(true);
    expect(hLines[0]?.textContent).toBe('First Heading');

    // 3. BOM + first-line quote & task checkbox toggle (preserves BOM)
    const qDoc = '\uFEFF> First quote\n> Second quote\n';
    const qParent = document.createElement('div');
    document.body.appendChild(qParent);
    const qView = new EditorView({
      parent: qParent,
      state: EditorState.create({
        doc: qDoc,
        selection: EditorSelection.cursor(qDoc.length),
        extensions: inlineExt(),
      }),
    });
    mountedViews.push(qView);
    const qLines = Array.from(qParent.querySelectorAll('.cm-line'));
    expect(qLines[0]?.classList.contains('beread-lp-quote-first')).toBe(true);
    expect(qLines[1]?.classList.contains('beread-lp-quote-first')).toBe(false);
    expect(qLines[1]?.classList.contains('beread-lp-quote-last')).toBe(true);

    const taskDoc = '\uFEFF- [ ] First task\nBody';
    const taskParent = document.createElement('div');
    document.body.appendChild(taskParent);
    const taskView = new EditorView({
      parent: taskParent,
      state: EditorState.create({
        doc: taskDoc,
        selection: EditorSelection.cursor(taskDoc.length),
        extensions: inlineExt(),
      }),
    });
    mountedViews.push(taskView);
    const checkbox = taskParent.querySelector<HTMLInputElement>(
      'input.beread-lp-checkbox'
    );
    expect(checkbox).not.toBeNull();
    checkbox!.click();
    expect(taskView.state.doc.toString()).toBe('\uFEFF- [x] First task\nBody');

    // 4. Smart Enter on BOM-prefixed bullet does not copy BOM to the next line
    const enterView = createTestView('\uFEFF- item', { anchor: 7 });
    expect(handleSmartEnter(enterView)).toBe(true);
    expect(enterView.state.doc.toString()).toBe('\uFEFF- item\n- ');
  });

  it('reflects dynamic sendSelectionToAi shortcutOverrides in BubbleToolbar tooltip', () => {
    const view = createTestView('Hello world', { anchor: 0, head: 5 });
    const rect = {
      left: 100,
      top: 100,
      right: 160,
      bottom: 120,
      width: 60,
      height: 20,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect;

    const prevOverrides = useVaultStore.getState().shortcutOverrides;
    try {
      useVaultStore.setState({ shortcutOverrides: {} });
      const res = render(
        React.createElement(BubbleToolbar, {
          view,
          rect,
          onOpenLinkPopover: vi.fn(),
          onSendToAi: vi.fn(),
        })
      );
      const getAiBtn = () =>
        res.container.querySelector<HTMLButtonElement>('.beread-lp-bubble-btn.is-ai');
      expect(getAiBtn()?.getAttribute('title')).toBe('发送选中内容到 AI (⌘L)');

      act(() => {
        useVaultStore.setState({
          shortcutOverrides: { sendSelectionToAi: 'Mod+Shift+KeyL' },
        });
      });
      expect(getAiBtn()?.getAttribute('title')).toBe('发送选中内容到 AI (⌘⇧L)');

      act(() => {
        useVaultStore.setState({
          shortcutOverrides: { sendSelectionToAi: null },
        });
      });
      expect(getAiBtn()?.getAttribute('title')).toBe('发送选中内容到 AI');

      res.unmount();
    } finally {
      useVaultStore.setState({ shortcutOverrides: prevOverrides });
    }
  });

  it('disables Setext underline headings while preserving HorizontalRule, ATX headings, and leading YAML frontmatter', () => {
    const docText = [
      '---',
      'title: Note',
      '---',
      '',
      '# H1',
      '## H2',
      '',
      '手机端：',
      '-',
      '',
      'Title',
      '===',
      '',
      '段落',
      '---',
      '',
      'End',
    ].join('\n');

    const parent = document.createElement('div');
    document.body.appendChild(parent);

    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: docText,
        selection: EditorSelection.cursor(docText.length),
        extensions: [
          markdown({
            base: markdownLanguage,
            extensions: [{ remove: ['SetextHeading'] }],
          }),
          createInlineLivePreviewExtension({
            resolveAssetUrl: (s) => s,
            onLinkClick: vi.fn(),
            getColorMode: () => 'light',
          }),
        ],
      }),
    });
    mountedViews.push(view);

    const nodeNames = new Set<string>();
    const hrNodes: Array<{ from: number; to: number }> = [];
    syntaxTree(view.state).iterate({
      enter(node) {
        nodeNames.add(node.name);
        if (node.name === 'HorizontalRule') {
          hrNodes.push({ from: node.from, to: node.to });
        }
      },
    });

    expect(nodeNames.has('SetextHeading1')).toBe(false);
    expect(nodeNames.has('SetextHeading2')).toBe(false);
    expect(nodeNames.has('ATXHeading1')).toBe(true);
    expect(nodeNames.has('ATXHeading2')).toBe(true);

    const paragraphHrLine = view.state.doc.line(15);
    expect(paragraphHrLine.text).toBe('---');
    expect(
      hrNodes.some(
        (n) => n.from === paragraphHrLine.from && n.to === paragraphHrLine.to
      )
    ).toBe(true);

    const cmLines = Array.from(parent.querySelectorAll<HTMLElement>('.cm-line'));
    // Leading YAML frontmatter lines must not get heading or HR widget decorations
    for (const idx of [0, 1, 2]) {
      expect(cmLines[idx]?.classList.contains('beread-lp-h1')).toBe(false);
      expect(cmLines[idx]?.classList.contains('beread-lp-h2')).toBe(false);
      expect(cmLines[idx]?.querySelector('.beread-lp-hr-widget')).toBeNull();
    }

    // ATX headings stay decorated
    expect(cmLines[4]?.classList.contains('beread-lp-h1')).toBe(true);
    expect(cmLines[5]?.classList.contains('beread-lp-h2')).toBe(true);

    // `手机端：\n-` and `Title\n===` must not produce H1/H2 classes
    for (const idx of [7, 8, 10, 11]) {
      expect(cmLines[idx]?.classList.contains('beread-lp-h1')).toBe(false);
      expect(cmLines[idx]?.classList.contains('beread-lp-h2')).toBe(false);
    }

    // `段落\n---` renders `---` as HR without turning `段落` into H2
    expect(cmLines[13]?.classList.contains('beread-lp-h1')).toBe(false);
    expect(cmLines[13]?.classList.contains('beread-lp-h2')).toBe(false);
    expect(cmLines[14]?.querySelector('.beread-lp-hr-widget')).not.toBeNull();
  });

  it('renders inline math synchronously from the shared richMedia KaTeX cache without pending state', async () => {
    const tex = 'a^2 + b^2 = c^2';
    const warmed = await renderKatexToHtml(tex, false);
    expect(warmed.error).toBeUndefined();
    expect(warmed.html).toContain('katex');

    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: 'Intro\n\nFormula $$' + tex + '$$ and $' + tex + '$ end',
        selection: EditorSelection.cursor(0),
        extensions: [
          markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
          createInlineLivePreviewExtension({
            resolveAssetUrl: (s) => s,
            onLinkClick: vi.fn(),
            getColorMode: () => 'light',
          }),
        ],
      }),
    });
    mountedViews.push(view);

    const mathNodes = Array.from(parent.querySelectorAll<HTMLElement>('.beread-lp-math-inline'));
    expect(mathNodes.length).toBe(2);
    for (const node of mathNodes) {
      expect(node.classList.contains('beread-math-rendered')).toBe(true);
      expect(node.classList.contains('beread-math-pending')).toBe(false);
      expect(node.querySelector('.katex')).not.toBeNull();
    }
  });

  it('reuses shared highlightCodeHtmlCached output without re-highlighting warm code blocks', () => {
    const code = 'const warmSharedCacheToken = 123;';
    const warmed = highlightCodeHtmlCached(code, 'typescript');
    expect(warmed).not.toBeNull();
    expect(warmed).toContain('hljs-keyword');

    const hljsSpy = vi.spyOn(hljs, 'highlight');
    onTestFinished(() => hljsSpy.mockRestore());

    const docText = ['Intro', '', '```ts', code, '```', ''].join('\n');
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: docText,
        selection: EditorSelection.cursor(0),
        extensions: [
          markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
          createInlineLivePreviewExtension({
            resolveAssetUrl: (s) => s,
            onLinkClick: vi.fn(),
            getColorMode: () => 'light',
          }),
        ],
      }),
    });
    mountedViews.push(view);

    expect(parent.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(hljsSpy).not.toHaveBeenCalled();
  });

  it('renders note embed previews synchronously from shared navigationAndAssets cache and strips frontmatter', () => {
    const prev = useVaultStore.getState();
    const targetPath = '/DemoVault/SharedCachedNote.md';
    const currentPath = '/DemoVault/CurrentEditorNote.md';

    try {
      setCachedNoteEmbedContent(
        targetPath,
        '---\ntitle: Frontmatter Secret\n---\n\nShared cached embed excerpt',
        4
      );
      useVaultStore.setState({
        vaultPath: '/DemoVault',
        activePath: currentPath,
        tree: [
          { name: 'CurrentEditorNote.md', path: currentPath, isDir: false },
          { name: 'SharedCachedNote.md', path: targetPath, isDir: false },
        ],
        tabDocs: {},
        fileRevisionByPath: { [targetPath]: 4 },
      });

      const docText = 'Intro\n\n![[SharedCachedNote]]\n\nTail';
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: docText,
          selection: EditorSelection.cursor(docText.length),
          extensions: [
            markdown({ base: markdownLanguage, extensions: [{ remove: ['SetextHeading'] }] }),
            createInlineLivePreviewExtension({
              resolveAssetUrl: (s) => s,
              onLinkClick: vi.fn(),
              getColorMode: () => 'light',
            }),
          ],
        }),
      });
      mountedViews.push(view);

      const card = parent.querySelector<HTMLElement>('.beread-lp-embed-card');
      expect(card).not.toBeNull();
      expect(card!.querySelector('.beread-embed-loading')).toBeNull();
      expect(card!.textContent).toContain('Shared cached embed excerpt');
      expect(card!.textContent).not.toContain('Frontmatter Secret');
    } finally {
      useVaultStore.setState({
        vaultPath: prev.vaultPath,
        activePath: prev.activePath,
        tree: prev.tree,
        tabDocs: prev.tabDocs,
        fileRevisionByPath: prev.fileRevisionByPath,
      });
    }
  });
});
