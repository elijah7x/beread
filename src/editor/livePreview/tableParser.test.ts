import React from 'react';
import { render } from '@testing-library/react';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BubbleToolbar } from './overlays';
import {
  deleteTableColumn,
  insertTableColumn,
  parseGfmTable,
  patchGfmTableCell,
  serializeGfmTable,
  updateTableCell,
} from './tableParser';

function applyPatch(
  raw: string,
  patch: { from: number; to: number; insert: string } | null
): string {
  expect(patch).not.toBeNull();
  return raw.slice(0, patch!.from) + patch!.insert + raw.slice(patch!.to);
}

describe('tableParser: escaped pipes and inline code spans', () => {
  it('parses and surgically patches cells with escaped pipes without disturbing untouched cells', () => {
    const raw = [
      '| Expr | Desc |',
      '| --- | --- |',
      '| a \\| b | c |',
    ].join('\n');

    expect(parseGfmTable(raw)).toEqual({
      headers: ['Expr', 'Desc'],
      alignments: [null, null],
      rows: [['a | b', 'c']],
      leadingIndent: '',
    });

    const patchAdjacent = patchGfmTableCell(raw, 0, 1, 'd');
    expect(patchAdjacent).not.toBeNull();
    expect(raw.slice(patchAdjacent!.from, patchAdjacent!.to)).toBe('c');
    expect(applyPatch(raw, patchAdjacent)).toBe(
      ['| Expr | Desc |', '| --- | --- |', '| a \\| b | d |'].join('\n')
    );

    const patchEscaped = patchGfmTableCell(raw, 0, 0, 'x | y');
    expect(patchEscaped).not.toBeNull();
    expect(raw.slice(patchEscaped!.from, patchEscaped!.to)).toBe('a \\| b');
    expect(applyPatch(raw, patchEscaped)).toBe(
      ['| Expr | Desc |', '| --- | --- |', '| x \\| y | c |'].join('\n')
    );
  });

  it('treats even preceding backslashes before a pipe as a real cell delimiter', () => {
    const raw = [
      '| A | B |',
      '| --- | --- |',
      '| foo\\\\| bar |',
    ].join('\n');

    expect(parseGfmTable(raw)?.rows).toEqual([['foo\\\\', 'bar']]);

    const patch = patchGfmTableCell(raw, 0, 1, 'baz');
    expect(patch).not.toBeNull();
    expect(raw.slice(patch!.from, patch!.to)).toBe('bar');
    expect(applyPatch(raw, patch)).toBe(
      ['| A | B |', '| --- | --- |', '| foo\\\\| baz |'].join('\n')
    );
  });

  it('preserves compact pipe style and guards trailing backslashes before pipes', () => {
    const raw = ['|A|B|', '|---|---|', '|foo|bar|'].join('\n');

    const compactPatch = patchGfmTableCell(raw, 0, 0, 'baz');
    expect(compactPatch).not.toBeNull();
    expect(raw.slice(compactPatch!.from, compactPatch!.to)).toBe('foo');
    expect(applyPatch(raw, compactPatch)).toBe(
      ['|A|B|', '|---|---|', '|baz|bar|'].join('\n')
    );

    const trailingBackslashPatch = patchGfmTableCell(raw, 0, 0, 'end\\');
    const patched = applyPatch(raw, trailingBackslashPatch);
    expect(patched).toBe(['|A|B|', '|---|---|', '|end\\ |bar|'].join('\n'));
    expect(parseGfmTable(patched)?.rows).toEqual([['end\\', 'bar']]);
  });

  it('skips unclosed backtick runs and pipes inside code spans when patching cells', () => {
    const raw = [
      '| Col1 | Col2 | Col3 |',
      '| --- | --- | --- |',
      '| ``unclosed | `a | b` | keep |',
    ].join('\n');

    expect(parseGfmTable(raw)?.rows).toEqual([
      ['``unclosed', '`a | b`', 'keep'],
    ]);

    const patchLast = patchGfmTableCell(raw, 0, 2, 'updated');
    expect(patchLast).not.toBeNull();
    expect(raw.slice(patchLast!.from, patchLast!.to)).toBe('keep');
    expect(applyPatch(raw, patchLast)).toBe(
      [
        '| Col1 | Col2 | Col3 |',
        '| --- | --- | --- |',
        '| ``unclosed | `a | b` | updated |',
      ].join('\n')
    );

    const patchCode = patchGfmTableCell(raw, 0, 1, '`x | y`');
    const afterCode = applyPatch(raw, patchCode);
    expect(afterCode).toBe(
      [
        '| Col1 | Col2 | Col3 |',
        '| --- | --- | --- |',
        '| ``unclosed | `x \\| y` | keep |',
      ].join('\n')
    );
    expect(parseGfmTable(afterCode)?.rows).toEqual([
      ['``unclosed', '`x | y`', 'keep'],
    ]);
  });

  it('handles multi-backtick code spans containing pipes and escaped backticks', () => {
    const multiTick = [
      '| Code | Note |',
      '| --- | --- |',
      '| ``a | `b` | c`` | ok |',
    ].join('\n');

    expect(parseGfmTable(multiTick)?.rows).toEqual([['``a | `b` | c``', 'ok']]);
    const patchNote = patchGfmTableCell(multiTick, 0, 1, 'done');
    expect(applyPatch(multiTick, patchNote)).toBe(
      ['| Code | Note |', '| --- | --- |', '| ``a | `b` | c`` | done |'].join(
        '\n'
      )
    );

    const escapedTick = [
      '| A | B |',
      '| --- | --- |',
      '| \\`left | right` |',
    ].join('\n');
    expect(parseGfmTable(escapedTick)?.rows).toEqual([['\\`left', 'right`']]);
    const patchRight = patchGfmTableCell(escapedTick, 0, 1, 'fixed');
    expect(applyPatch(escapedTick, patchRight)).toBe(
      ['| A | B |', '| --- | --- |', '| \\`left | fixed |'].join('\n')
    );
  });

  it('skips full unclosed multi-backtick runs consistently across parse and patch', () => {
    const raw = [
      '| Col1 | Col2 | Col3 |',
      '| --- | --- | --- |',
      '| ```unclosed | ``a | b`` | tail |',
    ].join('\n');

    expect(parseGfmTable(raw)?.rows).toEqual([
      ['```unclosed', '``a | b``', 'tail'],
    ]);

    const patchTail = patchGfmTableCell(raw, 0, 2, 'next');
    expect(patchTail).not.toBeNull();
    expect(raw.slice(patchTail!.from, patchTail!.to)).toBe('tail');
    expect(applyPatch(raw, patchTail)).toBe(
      [
        '| Col1 | Col2 | Col3 |',
        '| --- | --- | --- |',
        '| ```unclosed | ``a | b`` | next |',
      ].join('\n')
    );
  });
});

describe('tableParser: ragged rows and byte-preserving surgical edits', () => {
  it('preserves extra cells on body rows longer than the header across parse, serialize, mutations, and patching', () => {
    const raw = [
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 | extra1 | extra2 |',
      '| 3 | 4 |',
    ].join('\n');

    const parsed = parseGfmTable(raw);
    expect(parsed).toEqual({
      headers: ['A', 'B'],
      alignments: [null, null],
      rows: [
        ['1', '2', 'extra1', 'extra2'],
        ['3', '4'],
      ],
      leadingIndent: '',
    });

    const roundTripped = parseGfmTable(serializeGfmTable(parsed!));
    expect(roundTripped).toEqual(parsed);

    expect(updateTableCell(parsed!, 0, 2, 'EXTRA1').rows[0]).toEqual([
      '1',
      '2',
      'EXTRA1',
      'extra2',
    ]);
    expect(insertTableColumn(parsed!, 1, 'Mid').rows).toEqual([
      ['1', '', '2', 'extra1', 'extra2'],
      ['3', '', '4'],
    ]);
    expect(deleteTableColumn(parsed!, 0).rows).toEqual([
      ['2', 'extra1', 'extra2'],
      ['4'],
    ]);

    const patchNormal = patchGfmTableCell(raw, 0, 0, 'one');
    expect(raw.slice(patchNormal!.from, patchNormal!.to)).toBe('1');
    expect(applyPatch(raw, patchNormal)).toBe(
      [
        '| A | B |',
        '| --- | --- |',
        '| one | 2 | extra1 | extra2 |',
        '| 3 | 4 |',
      ].join('\n')
    );

    const patchExtra = patchGfmTableCell(raw, 0, 2, 'EXTRA1');
    expect(raw.slice(patchExtra!.from, patchExtra!.to)).toBe('extra1');
    expect(applyPatch(raw, patchExtra)).toBe(
      [
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 | EXTRA1 | extra2 |',
        '| 3 | 4 |',
      ].join('\n')
    );

    expect(patchGfmTableCell(raw, 0, 4, 'oob')).toBeNull();
  });

  it('pads short ragged rows only in the model and never rewrites untouched bytes when patching', () => {
    const raw = [
      '| A   | B   | C   |',
      '| --- | --- | --- |',
      '| 1   |',
      '| x   | y   | z   |',
    ].join('\n');

    const parsed = parseGfmTable(raw);
    expect(parsed?.rows).toEqual([
      ['1', '', ''],
      ['x', 'y', 'z'],
    ]);

    // Patching an existing cell on the short row leaves it unpadded on disk
    const patchExisting = patchGfmTableCell(raw, 0, 0, '10');
    expect(patchExisting).not.toBeNull();
    expect(raw.slice(patchExisting!.from, patchExisting!.to)).toBe('1');
    expect(applyPatch(raw, patchExisting)).toBe(
      [
        '| A   | B   | C   |',
        '| --- | --- | --- |',
        '| 10   |',
        '| x   | y   | z   |',
      ].join('\n')
    );

    // Patching a model-padded missing cell inserts only at the end of that row
    const patchMissing = patchGfmTableCell(raw, 0, 2, '3');
    expect(patchMissing).not.toBeNull();
    expect(patchMissing!.from).toBe(patchMissing!.to);
    const afterMissing = applyPatch(raw, patchMissing);
    expect(afterMissing).toBe(
      [
        '| A   | B   | C   |',
        '| --- | --- | --- |',
        '| 1   |  | 3 |',
        '| x   | y   | z   |',
      ].join('\n')
    );
    expect(parseGfmTable(afterMissing)?.rows[0]).toEqual(['1', '', '3']);

    // Writing empty string to an already model-padded missing cell rewrites zero bytes
    const patchNoop = patchGfmTableCell(raw, 0, 1, '');
    expect(patchNoop).not.toBeNull();
    expect(patchNoop!.from).toBe(patchNoop!.to);
    expect(patchNoop!.insert).toBe('');
    expect(applyPatch(raw, patchNoop)).toBe(raw);

    // Out-of-bounds indices return null
    expect(patchGfmTableCell(raw, 0, 3, 'oob')).toBeNull();
    expect(patchGfmTableCell(raw, -2, 0, 'bad')).toBeNull();
  });

  it('handles ragged rows without outer pipes', () => {
    const raw = [
      'A | B | C',
      '--- | --- | ---',
      '1 | 2',
      'x | y | z | extra',
    ].join('\n');

    expect(parseGfmTable(raw)?.rows).toEqual([
      ['1', '2', ''],
      ['x', 'y', 'z', 'extra'],
    ]);

    const patchExisting = patchGfmTableCell(raw, 0, 0, 'one');
    expect(applyPatch(raw, patchExisting)).toBe(
      ['A | B | C', '--- | --- | ---', 'one | 2', 'x | y | z | extra'].join('\n')
    );

    const patchMissing = patchGfmTableCell(raw, 0, 2, 'three');
    expect(patchMissing!.from).toBe(patchMissing!.to);
    expect(applyPatch(raw, patchMissing)).toBe(
      [
        'A | B | C',
        '--- | --- | ---',
        '1 | 2 | three',
        'x | y | z | extra',
      ].join('\n')
    );
  });

  it('changes only the targeted cell bytes while preserving indentation, padding, and trailing spaces', () => {
    const raw = [
      '  |  Name   |   Role   |',
      '  | :------ | :------: |',
      '  |  Alice  |   Dev    |  ',
      '  |  Bob    |   PM     |',
    ].join('\n');

    const bodyPatch = patchGfmTableCell(raw, 0, 0, 'Ada');
    expect(bodyPatch).not.toBeNull();
    expect(raw.slice(bodyPatch!.from, bodyPatch!.to)).toBe('Alice');
    expect(applyPatch(raw, bodyPatch)).toBe(
      [
        '  |  Name   |   Role   |',
        '  | :------ | :------: |',
        '  |  Ada  |   Dev    |  ',
        '  |  Bob    |   PM     |',
      ].join('\n')
    );

    const headerPatch = patchGfmTableCell(raw, -1, 1, 'Title');
    expect(headerPatch).not.toBeNull();
    expect(raw.slice(headerPatch!.from, headerPatch!.to)).toBe('Role');
    expect(applyPatch(raw, headerPatch)).toBe(
      [
        '  |  Name   |   Title   |',
        '  | :------ | :------: |',
        '  |  Alice  |   Dev    |  ',
        '  |  Bob    |   PM     |',
      ].join('\n')
    );
  });
});

describe('tableParser: CJK and CRLF', () => {
  it('parses and surgically patches CJK and emoji cells with code spans and escaped pipes', () => {
    const raw = [
      '| 标题 | 表达式 | 备注 |',
      '| --- | --- | --- |',
      '| 中文名称 | `甲 | 乙` | 原始 \\| 备注 🚀 |',
    ].join('\n');

    expect(parseGfmTable(raw)).toEqual({
      headers: ['标题', '表达式', '备注'],
      alignments: [null, null, null],
      rows: [['中文名称', '`甲 | 乙`', '原始 | 备注 🚀']],
      leadingIndent: '',
    });

    const patchFirst = patchGfmTableCell(raw, 0, 0, '新名称');
    expect(patchFirst).not.toBeNull();
    expect(raw.slice(patchFirst!.from, patchFirst!.to)).toBe('中文名称');
    expect(applyPatch(raw, patchFirst)).toBe(
      [
        '| 标题 | 表达式 | 备注 |',
        '| --- | --- | --- |',
        '| 新名称 | `甲 | 乙` | 原始 \\| 备注 🚀 |',
      ].join('\n')
    );

    const patchLast = patchGfmTableCell(raw, 0, 2, '更新 | 完成 🎉');
    expect(patchLast).not.toBeNull();
    expect(raw.slice(patchLast!.from, patchLast!.to)).toBe('原始 \\| 备注 🚀');
    const afterLast = applyPatch(raw, patchLast);
    expect(afterLast).toBe(
      [
        '| 标题 | 表达式 | 备注 |',
        '| --- | --- | --- |',
        '| 中文名称 | `甲 | 乙` | 更新 \\| 完成 🎉 |',
      ].join('\n')
    );
    expect(parseGfmTable(afterLast)?.rows[0][2]).toBe('更新 | 完成 🎉');
  });

  it('preserves CRLF line endings byte-for-byte across header, body, and ragged short-row patches', () => {
    const raw =
      '| A | B | C |\r\n| :--- | :---: | ---: |\r\n| 1 | `a | b` | 3 |\r\n| 短行 |\r\n';

    expect(parseGfmTable(raw)).toEqual({
      headers: ['A', 'B', 'C'],
      alignments: ['left', 'center', 'right'],
      rows: [
        ['1', '`a | b`', '3'],
        ['短行', '', ''],
      ],
      leadingIndent: '',
    });

    const patchBody = patchGfmTableCell(raw, 0, 2, '三');
    expect(raw.slice(patchBody!.from, patchBody!.to)).toBe('3');
    const afterBody = applyPatch(raw, patchBody);
    expect(afterBody).toBe(
      '| A | B | C |\r\n| :--- | :---: | ---: |\r\n| 1 | `a | b` | 三 |\r\n| 短行 |\r\n'
    );
    expect(afterBody.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);

    const patchShortRow = patchGfmTableCell(raw, 1, 2, '补齐');
    const afterShortRow = applyPatch(raw, patchShortRow);
    expect(afterShortRow).toBe(
      '| A | B | C |\r\n| :--- | :---: | ---: |\r\n| 1 | `a | b` | 3 |\r\n| 短行 |  | 补齐 |\r\n'
    );
    expect(afterShortRow.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);

    const patchHeader = patchGfmTableCell(raw, -1, 0, '甲');
    expect(applyPatch(raw, patchHeader)).toBe(
      '| 甲 | B | C |\r\n| :--- | :---: | ---: |\r\n| 1 | `a | b` | 3 |\r\n| 短行 |\r\n'
    );
  });
});

describe('overlays: BubbleToolbar bold + italic detection', () => {
  const mountedViews: EditorView[] = [];

  function createView(doc: string, from: number, to: number): EditorView {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const state = EditorState.create({
      doc,
      selection: EditorSelection.single(from, to),
    });
    const view = new EditorView({ state, parent });
    mountedViews.push(view);
    return view;
  }

  function renderToolbar(view: EditorView) {
    const rect = {
      left: 120,
      top: 120,
      right: 180,
      bottom: 140,
      width: 60,
      height: 20,
      x: 120,
      y: 120,
      toJSON: () => ({}),
    } as DOMRect;
    return render(
      React.createElement(BubbleToolbar, {
        view,
        rect,
        onOpenLinkPopover: vi.fn(),
      })
    );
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

  it('detects both bold and italic as active for ***text*** selections', () => {
    // Inner text selected inside ***text***
    const viewInner = createView('***text***', 3, 7);
    const resInner = renderToolbar(viewInner);
    expect(
      resInner.getByRole('button', { name: '加粗' }).getAttribute('aria-pressed')
    ).toBe('true');
    expect(
      resInner.getByRole('button', { name: '斜体' }).getAttribute('aria-pressed')
    ).toBe('true');
    resInner.unmount();

    // Full ***text*** selected including markers
    const viewFull = createView('***text***', 0, 10);
    const resFull = renderToolbar(viewFull);
    expect(
      resFull.getByRole('button', { name: '加粗' }).getAttribute('aria-pressed')
    ).toBe('true');
    expect(
      resFull.getByRole('button', { name: '斜体' }).getAttribute('aria-pressed')
    ).toBe('true');
    resFull.unmount();

    // **text** selected inside ***text***
    const viewMid = createView('***text***', 1, 9);
    const resMid = renderToolbar(viewMid);
    expect(
      resMid.getByRole('button', { name: '加粗' }).getAttribute('aria-pressed')
    ).toBe('true');
    expect(
      resMid.getByRole('button', { name: '斜体' }).getAttribute('aria-pressed')
    ).toBe('true');
    resMid.unmount();
  });

  it('distinguishes **text** (bold only) from *text* (italic only)', () => {
    const viewBold = createView('**text**', 2, 6);
    const resBold = renderToolbar(viewBold);
    expect(
      resBold.getByRole('button', { name: '加粗' }).getAttribute('aria-pressed')
    ).toBe('true');
    expect(
      resBold.getByRole('button', { name: '斜体' }).getAttribute('aria-pressed')
    ).toBe('false');
    resBold.unmount();

    const viewItalic = createView('*text*', 1, 5);
    const resItalic = renderToolbar(viewItalic);
    expect(
      resItalic.getByRole('button', { name: '加粗' }).getAttribute('aria-pressed')
    ).toBe('false');
    expect(
      resItalic.getByRole('button', { name: '斜体' }).getAttribute('aria-pressed')
    ).toBe('true');
    resItalic.unmount();
  });
});
