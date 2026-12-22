export type TableAlignment = 'left' | 'center' | 'right' | null;

export interface ParsedGfmTable {
  headers: string[];
  alignments: TableAlignment[];
  rows: string[][];
  leadingIndent: string;
}

const DELIMITER_CELL_RE = /^:?-+:?$/;

/**
 * Counts consecutive backslashes immediately preceding `index` in `text`.
 */
function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0;
  let i = index - 1;
  while (i >= 0 && text.charCodeAt(i) === 92 /* \ */) {
    count += 1;
    i -= 1;
  }
  return count;
}

/**
 * Finds the closing backtick run matching `tickLen` starting at `startIndex`.
 * Returns the index immediately after the closing run, or -1 if unclosed.
 */
function findClosingBackticks(
  text: string,
  startIndex: number,
  tickLen: number
): number {
  let i = startIndex;
  while (i < text.length) {
    if (text.charCodeAt(i) === 96 /* ` */) {
      let run = 0;
      while (i + run < text.length && text.charCodeAt(i + run) === 96) {
        run += 1;
      }
      if (run === tickLen) {
        return i + run;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Unescapes `\|` -> `|` across table cell text (including inside inline code
 * spans, matching GFM table cell parsing) while preserving `\\|`.
 */
function unescapeCellPipes(cell: string): string {
  let out = '';
  let i = 0;
  while (i < cell.length) {
    const ch = cell.charCodeAt(i);
    if (
      ch === 92 /* \ */ &&
      i + 1 < cell.length &&
      cell.charCodeAt(i + 1) === 124 /* | */ &&
      countPrecedingBackslashes(cell, i) % 2 === 0
    ) {
      out += '|';
      i += 2;
      continue;
    }
    out += cell[i];
    i += 1;
  }
  return out;
}

/**
 * Escapes unescaped `|` characters as `\|` across the entire cell, including
 * inside inline backtick code spans (GFM splits table cells on `|` before
 * parsing inline code). Already-escaped `\|` sequences are left intact.
 */
export function escapeCellPipes(cell: string): string {
  const normalized = cell.replace(/\r?\n/g, '<br>');
  let out = '';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized.charCodeAt(i);
    if (
      ch === 124 /* | */ &&
      countPrecedingBackslashes(normalized, i) % 2 === 0
    ) {
      out += '\\|';
      i += 1;
      continue;
    }
    out += normalized[i];
    i += 1;
  }
  return out;
}

/**
 * Locates indices of unescaped `|` separators outside balanced inline backtick
 * code spans.
 */
function findUnescapedPipeIndices(text: string): number[] {
  const pipeIndices: number[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 96 /* ` */ && countPrecedingBackslashes(text, i) % 2 === 0) {
      let run = 0;
      while (i + run < text.length && text.charCodeAt(i + run) === 96) {
        run += 1;
      }
      const closeEnd = findClosingBackticks(text, i + run, run);
      if (closeEnd !== -1) {
        i = closeEnd;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === 124 /* | */ && countPrecedingBackslashes(text, i) % 2 === 0) {
      pipeIndices.push(i);
    }
    i += 1;
  }
  return pipeIndices;
}

interface TokenizedGfmRow {
  cells: Array<{ start: number; end: number }>;
  pipeCount: number;
  hasLeadingPipe: boolean;
  hasTrailingPipe: boolean;
  trimmedStart: number;
  trimmedEnd: number;
}

/**
 * Tokenizes a single GFM table row into raw cell `[start, end)` spans in `line`,
 * respecting escaped pipes (`\|`), balanced inline code spans, and outer pipes.
 */
function tokenizeGfmRowCells(line: string): TokenizedGfmRow {
  const trimmedStart = line.search(/\S/);
  if (trimmedStart === -1) {
    return { cells: [], pipeCount: 0, hasLeadingPipe: false, hasTrailingPipe: false, trimmedStart: -1, trimmedEnd: 0 };
  }

  const trimmedEnd = line.trimEnd().length;
  const pipeIndices = findUnescapedPipeIndices(line);
  const pipeCount = pipeIndices.length;
  const hasLeadingPipe = pipeCount > 0 && pipeIndices[0] === trimmedStart;
  const lastPipe = pipeCount > 0 ? pipeIndices[pipeCount - 1] : -1;

  // A lone outer pipe (`|`) encloses zero cells.
  if (hasLeadingPipe && pipeCount === 1 && lastPipe === trimmedEnd - 1) {
    return { cells: [], pipeCount: 1, hasLeadingPipe: true, hasTrailingPipe: true, trimmedStart, trimmedEnd };
  }

  const hasTrailingPipe = pipeCount > (hasLeadingPipe ? 1 : 0) && lastPipe === trimmedEnd - 1;
  const cells: Array<{ start: number; end: number }> = [];
  let segStart = hasLeadingPipe ? pipeIndices[0] + 1 : trimmedStart;
  for (let i = hasLeadingPipe ? 1 : 0, end = hasTrailingPipe ? pipeCount - 1 : pipeCount; i < end; i++) {
    cells.push({ start: segStart, end: pipeIndices[i] });
    segStart = pipeIndices[i] + 1;
  }
  cells.push({ start: segStart, end: hasTrailingPipe ? lastPipe : trimmedEnd });
  return { cells, pipeCount, hasLeadingPipe, hasTrailingPipe, trimmedStart, trimmedEnd };
}

function splitTableRow(line: string, unescapePipes: boolean): { cells: string[]; pipeCount: number } {
  const { cells: spans, pipeCount, trimmedStart } = tokenizeGfmRowCells(line);
  if (trimmedStart === -1) return { cells: [''], pipeCount: 0 };
  const cells = spans.map(({ start, end }) => {
    const t = line.slice(start, end).trim();
    return unescapePipes ? unescapeCellPipes(t) : t;
  });
  return { cells, pipeCount };
}

function normalizeAlignments(alignments: readonly TableAlignment[], colCount: number): TableAlignment[] {
  return Array.from({ length: colCount }, (_, c) => (c < alignments.length ? alignments[c] : null));
}

function padRow(row: readonly string[], colCount: number): string[] {
  const copy = row.slice();
  while (copy.length < colCount) copy.push('');
  return copy;
}

const insertAt = <T>(arr: readonly T[], index: number, value: T): T[] => [
  ...arr.slice(0, index),
  value,
  ...arr.slice(index),
];

const removeAt = <T>(arr: readonly T[], index: number): T[] => [
  ...arr.slice(0, index),
  ...arr.slice(index + 1),
];

function parseAlignment(cell: string): TableAlignment | undefined {
  const trimmed = cell.trim();
  if (!DELIMITER_CELL_RE.test(trimmed)) {
    return undefined;
  }
  const startsColon = trimmed.startsWith(':');
  const endsColon = trimmed.endsWith(':');
  if (startsColon && endsColon) return 'center';
  if (startsColon) return 'left';
  if (endsColon) return 'right';
  return null;
}

function computeCommonLeadingIndent(lines: string[]): string {
  if (lines.length === 0) return '';
  let common = lines[0].match(/^[ \t]*/)?.[0] ?? '';
  for (let i = 1; i < lines.length; i++) {
    const indent = lines[i].match(/^[ \t]*/)?.[0] ?? '';
    let j = 0;
    const maxLen = Math.min(common.length, indent.length);
    while (j < maxLen && common.charCodeAt(j) === indent.charCodeAt(j)) {
      j += 1;
    }
    common = common.slice(0, j);
    if (common.length === 0) break;
  }
  return common;
}

/**
 * Parses a valid GFM pipe table (header row, delimiter row, 0+ body rows).
 * Returns `null` if `rawText` is not a valid GFM table.
 */
export function parseGfmTable(rawText: string): ParsedGfmTable | null {
  if (!rawText) return null;

  // Strip a single trailing line break if present, but reject blank lines inside the table
  const normalized = rawText.replace(/\r?\n$/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines.length < 2) return null;

  for (const line of lines) {
    if (line.trim().length === 0) {
      return null;
    }
  }

  const headerSplit = splitTableRow(lines[0], true);
  if (headerSplit.pipeCount === 0 || headerSplit.cells.length === 0) {
    return null;
  }

  const delimiterSplit = splitTableRow(lines[1], false);
  if (
    delimiterSplit.pipeCount === 0 ||
    delimiterSplit.cells.length !== headerSplit.cells.length
  ) {
    return null;
  }

  const alignments: TableAlignment[] = [];
  for (const delimCell of delimiterSplit.cells) {
    const align = parseAlignment(delimCell);
    if (align === undefined) {
      return null;
    }
    alignments.push(align);
  }

  const colCount = headerSplit.cells.length;
  const rows: string[][] = [];
  for (let i = 2; i < lines.length; i++) {
    rows.push(padRow(splitTableRow(lines[i], true).cells, colCount));
  }

  const leadingIndent = computeCommonLeadingIndent(lines);

  return {
    headers: headerSplit.cells,
    alignments,
    rows,
    leadingIndent,
  };
}

function buildDelimiterToken(alignment: TableAlignment, width: number): string {
  if (alignment === 'center') return `:${'-'.repeat(Math.max(3, width - 2))}:`;
  if (alignment === 'left') return `:${'-'.repeat(Math.max(3, width - 1))}`;
  if (alignment === 'right') return `${'-'.repeat(Math.max(3, width - 1))}:`;
  return '-'.repeat(Math.max(3, width));
}

function minDelimiterWidth(alignment: TableAlignment): number {
  return alignment === 'center' ? 5 : alignment ? 4 : 3;
}

/**
 * Serializes a `ParsedGfmTable` into a clean, column-aligned GFM Markdown table.
 */
export function serializeGfmTable(
  table: ParsedGfmTable,
  lineEnding: '\n' | '\r\n' = '\n'
): string {
  const colCount = table.headers.length;
  if (colCount === 0) return '';

  const alignments = normalizeAlignments(table.alignments, colCount);

  const escapedHeaders = table.headers.map((h) => escapeCellPipes(h.trim()));
  const escapedRows = table.rows.map((row) => {
    const rowLen = Math.max(colCount, row.length);
    return Array.from({ length: rowLen }, (_, c) =>
      escapeCellPipes((row[c] ?? '').trim())
    );
  });

  const maxCols = escapedRows.reduce(
    (max, row) => Math.max(max, row.length),
    colCount
  );
  const widths: number[] = Array.from({ length: maxCols }, (_, c) => {
    let w =
      c < colCount
        ? Math.max(minDelimiterWidth(alignments[c]), escapedHeaders[c].length)
        : 0;
    for (const row of escapedRows) {
      if (c < row.length && row[c].length > w) {
        w = row[c].length;
      }
    }
    return w;
  });

  const indent = table.leadingIndent ?? '';
  const formatRow = (cells: string[]): string =>
    `${indent}| ${cells.map((cell, c) => cell.padEnd(widths[c], ' ')).join(' | ')} |`;

  const headerLine = formatRow(escapedHeaders);
  const delimiterLine = `${indent}| ${widths
    .slice(0, colCount)
    .map((w, c) => buildDelimiterToken(alignments[c], w))
    .join(' | ')} |`;
  const bodyLines = escapedRows.map((row) => formatRow(row));

  return [headerLine, delimiterLine, ...bodyLines].join(lineEnding);
}

/**
 * Immutably updates a single cell in the table.
 * Use `rowIndex === -1` to update a header cell, or `0..rows.length - 1` for body rows.
 */
export function updateTableCell(
  table: ParsedGfmTable,
  rowIndex: number,
  colIndex: number,
  value: string
): ParsedGfmTable {
  if (colIndex < 0) {
    return table;
  }

  if (rowIndex === -1) {
    if (colIndex >= table.headers.length) {
      return table;
    }
    const nextHeaders = table.headers.slice();
    nextHeaders[colIndex] = value;
    return {
      ...table,
      headers: nextHeaders,
    };
  }

  if (rowIndex < 0 || rowIndex >= table.rows.length) {
    return table;
  }

  if (colIndex >= Math.max(table.headers.length, table.rows[rowIndex].length)) {
    return table;
  }

  const nextRows = table.rows.map((row, idx) => {
    if (idx !== rowIndex) return row;
    const copy = padRow(row, table.headers.length);
    copy[colIndex] = value;
    return copy;
  });

  return {
    ...table,
    rows: nextRows,
  };
}

/**
 * Immutably inserts a body row at `atIndex` (defaults to appending at the end).
 */
export function insertTableRow(
  table: ParsedGfmTable,
  atIndex: number = table.rows.length,
  cells?: string[]
): ParsedGfmTable {
  const clampedIndex = Math.max(0, Math.min(table.rows.length, atIndex));
  const newRow = Array.from({ length: table.headers.length }, (_, c) => cells?.[c] ?? '');
  return { ...table, rows: insertAt(table.rows, clampedIndex, newRow) };
}

/**
 * Immutably deletes the body row at `rowIndex`.
 */
export function deleteTableRow(
  table: ParsedGfmTable,
  rowIndex: number
): ParsedGfmTable {
  if (rowIndex < 0 || rowIndex >= table.rows.length) return table;
  return { ...table, rows: removeAt(table.rows, rowIndex) };
}

/**
 * Immutably inserts a new column at `atIndex` (defaults to appending at the end).
 */
export function insertTableColumn(
  table: ParsedGfmTable,
  atIndex: number = table.headers.length,
  header = '',
  alignment: TableAlignment = null
): ParsedGfmTable {
  const colCount = table.headers.length;
  const clampedIndex = Math.max(0, Math.min(colCount, atIndex));
  return {
    ...table,
    headers: insertAt(table.headers, clampedIndex, header),
    alignments: insertAt(normalizeAlignments(table.alignments, colCount), clampedIndex, alignment),
    rows: table.rows.map((row) => insertAt(padRow(row, colCount), clampedIndex, '')),
  };
}

/**
 * Immutably deletes the column at `colIndex`.
 * Refuses to delete the last remaining column to keep the table valid.
 */
export function deleteTableColumn(
  table: ParsedGfmTable,
  colIndex: number
): ParsedGfmTable {
  const colCount = table.headers.length;
  if (colCount <= 1 || colIndex < 0 || colIndex >= colCount) return table;
  return {
    ...table,
    headers: removeAt(table.headers, colIndex),
    alignments: removeAt(normalizeAlignments(table.alignments, colCount), colIndex),
    rows: table.rows.map((row) => removeAt(padRow(row, colCount), colIndex)),
  };
}

const ALIGNMENT_CYCLE: readonly TableAlignment[] = [
  null,
  'left',
  'center',
  'right',
];

/**
 * Immutably cycles a column's alignment: null -> left -> center -> right -> null.
 */
export function cycleColumnAlignment(
  table: ParsedGfmTable,
  colIndex: number
): ParsedGfmTable {
  const colCount = table.headers.length;
  if (colIndex < 0 || colIndex >= colCount) {
    return table;
  }

  const nextAlignments = normalizeAlignments(table.alignments, colCount);
  const current = nextAlignments[colIndex];
  const currentIdx = ALIGNMENT_CYCLE.indexOf(current);
  nextAlignments[colIndex] =
    ALIGNMENT_CYCLE[(currentIdx + 1) % ALIGNMENT_CYCLE.length];

  return {
    ...table,
    alignments: nextAlignments,
  };
}

/**
 * Surgically computes a single-cell replacement span inside a raw GFM table
 * string without reformatting any untouched cells, rows, or pipe spacing.
 * `rowIndex === -1` targets the header row; `rowIndex >= 0` targets body row `rowIndex`.
 */
export function patchGfmTableCell(
  rawText: string,
  rowIndex: number,
  colIndex: number,
  nextValue: string
): { from: number; to: number; insert: string } | null {
  if (colIndex < 0 || rowIndex < -1) return null;

  // Map each line to its [start, end] offsets inside rawText (excluding line break).
  const lineSpans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor <= rawText.length) {
    let end = cursor;
    while (
      end < rawText.length &&
      rawText.charCodeAt(end) !== 10 &&
      rawText.charCodeAt(end) !== 13
    ) {
      end += 1;
    }
    lineSpans.push({ start: cursor, end });
    if (end >= rawText.length) break;
    cursor =
      rawText.charCodeAt(end) === 13 && rawText.charCodeAt(end + 1) === 10
        ? end + 2
        : end + 1;
  }

  const targetLineIndex = rowIndex === -1 ? 0 : rowIndex + 2;
  if (targetLineIndex < 0 || targetLineIndex >= lineSpans.length) {
    return null;
  }

  const { start: lineStart, end: lineEnd } = lineSpans[targetLineIndex];
  const line = rawText.slice(lineStart, lineEnd);
  const row = tokenizeGfmRowCells(line);
  if (row.trimmedStart === -1) return null;

  const escapedNext = escapeCellPipes(nextValue.replace(/\r?\n/g, ' ').trim());

  if (colIndex >= row.cells.length) {
    // Only body rows can be shorter than the header (padded in the model).
    if (rowIndex < 0 || lineSpans.length < 2) {
      return null;
    }
    const headerLine = rawText.slice(lineSpans[0].start, lineSpans[0].end);
    const headerColCount = tokenizeGfmRowCells(headerLine).cells.length;
    if (colIndex >= headerColCount) {
      return null;
    }
    const insertPos = lineStart + row.trimmedEnd;
    // Editing a model-padded missing cell to empty requires rewriting zero bytes.
    if (escapedNext.length === 0) {
      return { from: insertPos, to: insertPos, insert: '' };
    }
    const missingBefore = colIndex - row.cells.length;
    const insert = row.hasTrailingPipe
      ? `${'  |'.repeat(missingBefore)} ${escapedNext} |`
      : ` |${'  |'.repeat(missingBefore)} ${escapedNext}`;
    return { from: insertPos, to: insertPos, insert };
  }

  const { start: rawCellStart, end: rawCellEnd } = row.cells[colIndex];
  const rawCell = line.slice(rawCellStart, rawCellEnd);
  const isFirstUnpiped = !row.hasLeadingPipe && colIndex === 0;
  const isLastUnpiped = !row.hasTrailingPipe && colIndex === row.cells.length - 1;

  // For whitespace-only cells, normalize to single-space padding so repeated
  // edits stay idempotent and never capture the same whitespace twice.
  if (rawCell.trim().length === 0) {
    const leadPad = isFirstUnpiped ? '' : ' ';
    const trailPad = isLastUnpiped ? '' : ' ';
    return {
      from: lineStart + rawCellStart,
      to: lineStart + rawCellEnd,
      insert: `${leadPad}${escapedNext}${trailPad}`,
    };
  }

  // For non-empty cells, keep existing leading/trailing whitespace outside the
  // replacement span so only the cell's own content bytes change.
  const leadLen = rawCell.match(/^[ \t]*/)?.[0].length ?? 0;
  const trailLen = rawCell.match(/[ \t]*$/)?.[0].length ?? 0;
  const needsEscapeGuard =
    !isLastUnpiped &&
    trailLen === 0 &&
    escapedNext.length > 0 &&
    countPrecedingBackslashes(escapedNext, escapedNext.length) % 2 === 1;

  return {
    from: lineStart + rawCellStart + leadLen,
    to: lineStart + rawCellEnd - trailLen,
    insert: needsEscapeGuard ? `${escapedNext} ` : escapedNext,
  };
}
