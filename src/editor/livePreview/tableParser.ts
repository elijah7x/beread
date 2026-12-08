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

interface SplitRowResult {
  cells: string[];
  pipeCount: number;
}

/**
 * Splits a single GFM table row into trimmed cells, respecting escaped pipes
 * (`\|`) and inline code spans (`` `a | b` ``).
 */
function splitTableRow(line: string, unescapePipes: boolean): SplitRowResult {
  const trimmed = line.trim();
  const pipeIndices: number[] = [];

  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 96 /* ` */ && countPrecedingBackslashes(trimmed, i) % 2 === 0) {
      let run = 0;
      while (i + run < trimmed.length && trimmed.charCodeAt(i + run) === 96) {
        run += 1;
      }
      const closeEnd = findClosingBackticks(trimmed, i + run, run);
      if (closeEnd !== -1) {
        i = closeEnd;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === 124 /* | */ && countPrecedingBackslashes(trimmed, i) % 2 === 0) {
      pipeIndices.push(i);
    }
    i += 1;
  }

  if (pipeIndices.length === 0) {
    const cell = unescapePipes ? unescapeCellPipes(trimmed) : trimmed;
    return { cells: [cell], pipeCount: 0 };
  }

  const rawParts: string[] = [];
  let start = 0;
  for (const pipeIdx of pipeIndices) {
    rawParts.push(trimmed.slice(start, pipeIdx));
    start = pipeIdx + 1;
  }
  rawParts.push(trimmed.slice(start));

  // Drop empty leading/trailing elements produced by outer pipes
  if (pipeIndices[0] === 0) {
    rawParts.shift();
  }
  if (pipeIndices[pipeIndices.length - 1] === trimmed.length - 1) {
    rawParts.pop();
  }

  const cells = rawParts.map((part) => {
    const t = part.trim();
    return unescapePipes ? unescapeCellPipes(t) : t;
  });

  return { cells, pipeCount: pipeIndices.length };
}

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
    const bodySplit = splitTableRow(lines[i], true);
    const rowCells = bodySplit.cells.slice(0, colCount);
    while (rowCells.length < colCount) {
      rowCells.push('');
    }
    rows.push(rowCells);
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
  if (alignment === 'center') {
    const dashes = Math.max(3, width - 2);
    return `:${'-'.repeat(dashes)}:`;
  }
  if (alignment === 'left') {
    const dashes = Math.max(3, width - 1);
    return `:${'-'.repeat(dashes)}`;
  }
  if (alignment === 'right') {
    const dashes = Math.max(3, width - 1);
    return `${'-'.repeat(dashes)}:`;
  }
  return '-'.repeat(Math.max(3, width));
}

function minDelimiterWidth(alignment: TableAlignment): number {
  if (alignment === 'center') return 5;
  if (alignment === 'left' || alignment === 'right') return 4;
  return 3;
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

  const alignments: TableAlignment[] = Array.from({ length: colCount }, (_, c) =>
    c < table.alignments.length ? table.alignments[c] : null
  );

  const escapedHeaders = table.headers.map((h) => escapeCellPipes(h.trim()));
  const escapedRows = table.rows.map((row) =>
    Array.from({ length: colCount }, (_, c) =>
      escapeCellPipes((row[c] ?? '').trim())
    )
  );

  const widths: number[] = Array.from({ length: colCount }, (_, c) => {
    let w = Math.max(minDelimiterWidth(alignments[c]), escapedHeaders[c].length);
    for (const row of escapedRows) {
      if (row[c].length > w) {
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
  if (colIndex < 0 || colIndex >= table.headers.length) {
    return table;
  }

  if (rowIndex === -1) {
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

  const nextRows = table.rows.map((row, idx) => {
    if (idx !== rowIndex) return row;
    const copy = row.slice();
    while (copy.length < table.headers.length) {
      copy.push('');
    }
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
  const colCount = table.headers.length;
  const clampedIndex = Math.max(0, Math.min(table.rows.length, atIndex));
  const newRow = Array.from({ length: colCount }, (_, c) => cells?.[c] ?? '');
  const nextRows = [
    ...table.rows.slice(0, clampedIndex),
    newRow,
    ...table.rows.slice(clampedIndex),
  ];

  return {
    ...table,
    rows: nextRows,
  };
}

/**
 * Immutably deletes the body row at `rowIndex`.
 */
export function deleteTableRow(
  table: ParsedGfmTable,
  rowIndex: number
): ParsedGfmTable {
  if (rowIndex < 0 || rowIndex >= table.rows.length) {
    return table;
  }

  return {
    ...table,
    rows: [
      ...table.rows.slice(0, rowIndex),
      ...table.rows.slice(rowIndex + 1),
    ],
  };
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

  const nextHeaders = [
    ...table.headers.slice(0, clampedIndex),
    header,
    ...table.headers.slice(clampedIndex),
  ];

  const normalizedAlignments: TableAlignment[] = Array.from(
    { length: colCount },
    (_, c) => (c < table.alignments.length ? table.alignments[c] : null)
  );
  const nextAlignments = [
    ...normalizedAlignments.slice(0, clampedIndex),
    alignment,
    ...normalizedAlignments.slice(clampedIndex),
  ];

  const nextRows = table.rows.map((row) => {
    const padded = Array.from({ length: colCount }, (_, c) => row[c] ?? '');
    return [
      ...padded.slice(0, clampedIndex),
      '',
      ...padded.slice(clampedIndex),
    ];
  });

  return {
    ...table,
    headers: nextHeaders,
    alignments: nextAlignments,
    rows: nextRows,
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
  if (colCount <= 1 || colIndex < 0 || colIndex >= colCount) {
    return table;
  }

  const nextHeaders = [
    ...table.headers.slice(0, colIndex),
    ...table.headers.slice(colIndex + 1),
  ];

  const normalizedAlignments: TableAlignment[] = Array.from(
    { length: colCount },
    (_, c) => (c < table.alignments.length ? table.alignments[c] : null)
  );
  const nextAlignments = [
    ...normalizedAlignments.slice(0, colIndex),
    ...normalizedAlignments.slice(colIndex + 1),
  ];

  const nextRows = table.rows.map((row) => {
    const padded = Array.from({ length: colCount }, (_, c) => row[c] ?? '');
    return [...padded.slice(0, colIndex), ...padded.slice(colIndex + 1)];
  });

  return {
    ...table,
    headers: nextHeaders,
    alignments: nextAlignments,
    rows: nextRows,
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

  const nextAlignments: TableAlignment[] = Array.from(
    { length: colCount },
    (_, c) => (c < table.alignments.length ? table.alignments[c] : null)
  );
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
  if (colIndex < 0) return null;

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

  // Locate unescaped `|` separators outside inline code spans.
  const pipeIndices: number[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line.charCodeAt(i);
    if (ch === 96 /* ` */ && countPrecedingBackslashes(line, i) % 2 === 0) {
      let run = 0;
      while (i + run < line.length && line.charCodeAt(i + run) === 96) {
        run += 1;
      }
      const closeEnd = findClosingBackticks(line, i + run, run);
      if (closeEnd !== -1) {
        i = closeEnd;
        continue;
      }
    }
    if (ch === 124 /* | */ && countPrecedingBackslashes(line, i) % 2 === 0) {
      pipeIndices.push(i);
    }
    i += 1;
  }

  // Determine cell segment bounds (handling optional leading/trailing pipes).
  const trimmedStartIdx = line.search(/\S/);
  if (trimmedStartIdx === -1) return null;
  const trimmedEndIdx = line.trimEnd().length;

  const hasLeadingPipe =
    pipeIndices.length > 0 && pipeIndices[0] === trimmedStartIdx;
  const hasTrailingPipe =
    pipeIndices.length > (hasLeadingPipe ? 1 : 0) &&
    pipeIndices[pipeIndices.length - 1] === trimmedEndIdx - 1;

  const internalPipes = pipeIndices.slice(
    hasLeadingPipe ? 1 : 0,
    hasTrailingPipe ? pipeIndices.length - 1 : pipeIndices.length
  );

  const cellStartBounds: number[] = [];
  const cellEndBounds: number[] = [];
  let segStart = hasLeadingPipe ? pipeIndices[0] + 1 : trimmedStartIdx;
  for (const pIdx of internalPipes) {
    cellStartBounds.push(segStart);
    cellEndBounds.push(pIdx);
    segStart = pIdx + 1;
  }
  const finalEnd = hasTrailingPipe
    ? pipeIndices[pipeIndices.length - 1]
    : trimmedEndIdx;
  cellStartBounds.push(segStart);
  cellEndBounds.push(finalEnd);

  if (colIndex >= cellStartBounds.length) {
    return null;
  }

  const rawCellStart = cellStartBounds[colIndex];
  const rawCellEnd = cellEndBounds[colIndex];
  const rawCell = line.slice(rawCellStart, rawCellEnd);
  const escapedNext = escapeCellPipes(nextValue.replace(/\r?\n/g, ' ').trim());

  // Preserve leading/trailing padding convention around non-empty cells;
  // for whitespace-only cells, use single-space padding so the same whitespace
  // is not captured by both leadMatch and trailMatch.
  const isWhitespaceOnly = rawCell.trim().length === 0;
  const leadMatch = isWhitespaceOnly ? null : rawCell.match(/^[ \t]*/);
  const trailMatch = isWhitespaceOnly ? null : rawCell.match(/[ \t]*$/);
  const leadPad = leadMatch && leadMatch[0].length > 0 ? leadMatch[0] : ' ';
  const trailPad = trailMatch && trailMatch[0].length > 0 ? trailMatch[0] : ' ';
  const isFirstUnpiped = !hasLeadingPipe && colIndex === 0;
  const isLastUnpiped = !hasTrailingPipe && colIndex === cellStartBounds.length - 1;

  const formattedCell =
    (isFirstUnpiped ? '' : leadPad) +
    escapedNext +
    (isLastUnpiped ? '' : trailPad);

  return {
    from: lineStart + rawCellStart,
    to: lineStart + rawCellEnd,
    insert: formattedCell,
  };
}
