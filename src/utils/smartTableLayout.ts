/**
 * Content-aware wide table layout engine and bottom hover scrollbar controller.
 * Pure render-time DOM utility: never mutates underlying `.md` source bytes.
 * Works identically in Read Mode (`.beread-table-frame` + `.beread-table-wrap`)
 * and Live Preview (`.beread-lp-table-frame` + `.beread-lp-table-scroll`).
 */

export type SmartTableColumnTier = 'compact' | 'medium' | 'prose';

export interface SmartTableColumnSpec {
  index: number;
  tier: SmartTableColumnTier;
  width: number;
  nowrap: boolean;
}

export interface SmartTableLayoutResult {
  columns: SmartTableColumnSpec[];
  totalWidth: number;
  availableWidth: number;
  overflows: boolean;
}

export interface SmartTableLayoutOptions {
  /** Compact sizing profile tuned for narrow (~340-380px) AI chat panels. Defaults to false. */
  compact?: boolean;
}

export interface AttachSmartTableFrameOptions extends SmartTableLayoutOptions {
  getAvailableWidth?: () => number;
  /** The width the table is expected to get; the first layout uses it and reads nothing from the DOM, and ResizeObserver corrects it once the table is on screen. */
  initialWidth?: number;
}

export interface SmartTableLayoutCacheStats {
  hits: number;
  misses: number;
  size: number;
}

const MAX_SAMPLE_ROWS = 30;
const MAX_COL_SPAN = 100;
const MAX_MEASURED_CACHE_ENTRIES = 256;
const EM_PX = 14;
const CELL_HORIZONTAL_PADDING_PX = 24;
const COMPACT_MIN_PX = 52;
const COMPACT_MAX_PX = 112;
const MEDIUM_MIN_PX = 112;
const MEDIUM_MAX_PX = 196;
const PROSE_FLOOR_PX = 240;
const PROSE_TARGET_MIN_PX = 280;
const PROSE_TARGET_MAX_PX = 330;
const LP_ACTION_COL_WIDTH_PX = 36;
const MIN_THUMB_WIDTH_PX = 36;
const SCROLL_HOLD_DURATION_MS = 900;
const NARROW_ASCII_PUNCT = new Set('.,:;!|\'"()[]/-+');

interface SmartTableSizingProfile {
  readonly compact: boolean;
  readonly emPx: number;
  readonly cellHorizontalPaddingPx: number;
  readonly compactMinPx: number;
  readonly compactMaxPx: number;
  readonly mediumMinPx: number;
  readonly mediumMaxPx: number;
  readonly mediumViableFloorPx: number;
  readonly proseFloorPx: number;
  readonly proseViableFloorPx: number;
  readonly proseTargetMinPx: number;
  readonly proseTargetMaxPx: number;
}

const STANDARD_SIZING_PROFILE: SmartTableSizingProfile = {
  compact: false,
  emPx: EM_PX,
  cellHorizontalPaddingPx: CELL_HORIZONTAL_PADDING_PX,
  compactMinPx: COMPACT_MIN_PX,
  compactMaxPx: COMPACT_MAX_PX,
  mediumMinPx: MEDIUM_MIN_PX,
  mediumMaxPx: MEDIUM_MAX_PX,
  mediumViableFloorPx: 96,
  proseFloorPx: PROSE_FLOOR_PX,
  proseViableFloorPx: 200,
  proseTargetMinPx: PROSE_TARGET_MIN_PX,
  proseTargetMaxPx: PROSE_TARGET_MAX_PX,
};

const COMPACT_SIZING_PROFILE: SmartTableSizingProfile = {
  compact: true,
  emPx: 12.5,
  cellHorizontalPaddingPx: 18,
  compactMinPx: 44,
  compactMaxPx: 96,
  mediumMinPx: 96,
  mediumMaxPx: 168,
  mediumViableFloorPx: 80,
  proseFloorPx: 172,
  proseViableFloorPx: 148,
  proseTargetMinPx: 196,
  proseTargetMaxPx: 256,
};

const getSizingProfile = (compact?: boolean): SmartTableSizingProfile =>
  compact ? COMPACT_SIZING_PROFILE : STANDARD_SIZING_PROFILE;

const buildMeasuredCacheKey = (signature: string, compact: boolean): string =>
  `${compact ? 'compact' : 'standard'}:${signature}`;

interface SampledCell {
  colStart: number;
  colSpan: number;
  isHeader: boolean;
  isActionCell: boolean;
  rawText: string;
}

interface AnnotationCell {
  cell: HTMLTableCellElement;
  colStart: number;
  colSpan: number;
}

interface TableGridScan {
  colCount: number;
  totalRows: number;
  signature: string;
  fixedActionCols: Set<number>;
  sampled: SampledCell[];
  allCells: AnnotationCell[];
  existingColgroup: HTMLTableColElement | null;
}

interface ColumnMetrics {
  headerEm: number;
  maxEm: number;
  p85Em: number;
  maxUnbreakableEm: number;
  isSlashPathCol: boolean;
  naturalPx: number;
  hasExplicitLineBreak: boolean;
}

interface TableMeasuredModel {
  fixedActionCols: Set<number>;
  baseColumns: SmartTableColumnSpec[];
  colMetrics: ColumnMetrics[];
  minViableWidths: number[];
  naturalTotal: number;
}

interface TableDomCacheEntry {
  cacheKey: string;
  availableWidth: number;
  totalRows: number;
  totalCells: number;
  result: SmartTableLayoutResult;
}

interface PreparedTableLayout {
  cacheKey: string;
  totalRows: number;
  allCells: AnnotationCell[];
  colgroupEl: HTMLTableColElement | null;
  result: SmartTableLayoutResult;
  alreadyApplied: boolean;
}

interface ScrollbarReadMetrics {
  clientW: number;
  scrollW: number;
  maxScroll: number;
  scrollLeft: number;
  trackW: number;
}

const measuredModelCache = new Map<string, TableMeasuredModel>();
let tableDomCache = new WeakMap<HTMLTableElement, TableDomCacheEntry>();
let cacheHits = 0;
let cacheMisses = 0;

export function clearSmartTableLayoutCache(): void {
  measuredModelCache.clear();
  tableDomCache = new WeakMap<HTMLTableElement, TableDomCacheEntry>();
  cacheHits = 0;
  cacheMisses = 0;
}

export function getSmartTableLayoutCacheStats(): SmartTableLayoutCacheStats {
  return { hits: cacheHits, misses: cacheMisses, size: measuredModelCache.size };
}

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));
const sumColumnWidths = (columns: readonly SmartTableColumnSpec[]): number =>
  columns.reduce((sum, col) => sum + col.width, 0);
const emptyLayoutResult = (availableWidth = 0): SmartTableLayoutResult => ({
  columns: [],
  totalWidth: 0,
  availableWidth,
  overflows: false,
});
const cloneLayoutResult = (r: SmartTableLayoutResult): SmartTableLayoutResult => ({
  columns: r.columns.map((c) => ({ ...c })),
  totalWidth: r.totalWidth,
  availableWidth: r.availableWidth,
  overflows: r.overflows,
});
const getTierCeiling = (tier: SmartTableColumnTier, profile: SmartTableSizingProfile): number =>
  tier === 'compact'
    ? profile.compactMaxPx
    : tier === 'medium'
      ? profile.mediumMaxPx
      : profile.proseTargetMaxPx;
const syncCompactNowrap = (col: SmartTableColumnSpec, metric: ColumnMetrics): void => {
  col.nowrap = !metric.hasExplicitLineBreak && metric.naturalPx <= col.width;
};

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  );
}

/** Visual width in `em` for a whitespace-normalized string (CJK=1.0, space=0.30, punct=0.36, ASCII=0.55). */
function measureVisualEmNormalized(clean: string): number {
  let em = 0;
  for (const ch of clean) {
    if (ch === ' ') em += 0.3;
    else if (NARROW_ASCII_PUNCT.has(ch)) em += 0.36;
    else em += isWideCodePoint(ch.codePointAt(0) ?? 0) ? 1.0 : 0.55;
  }
  return em;
}

const DATE_TOKEN_RE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/;
const TIME_TOKEN_RE = /^\d{2}:\d{2}(:\d{2})?$/;
const SHORT_IDENT_TOKEN_RE = /^[A-Za-z0-9._:#+-]{2,20}$/;
const NON_CJK_RUN_RE = /[A-Za-z0-9._:~@#%=+-]+/g;

/** Longest unbreakable non-CJK token in `em`, splitting slash paths at `/` and capping at 12em. */
function measureLongestUnbreakableEmNormalized(clean: string): number {
  let longest = 0;
  for (const token of clean.split(' ')) {
    if (!token) continue;
    if (DATE_TOKEN_RE.test(token) || TIME_TOKEN_RE.test(token) || SHORT_IDENT_TOKEN_RE.test(token)) {
      longest = Math.max(longest, measureVisualEmNormalized(token));
      continue;
    }
    const segments = /^https?:\/\//i.test(token) || token.includes('/') ? token.split('/') : [token];
    let best = 0;
    for (let s = 0; s < segments.length; s++) {
      const runs = segments[s].match(NON_CJK_RUN_RE);
      if (!runs) continue;
      const hasTrailingSlash = segments.length > 1 && s < segments.length - 1;
      for (let r = 0; r < runs.length; r++) {
        const slashEm = hasTrailingSlash && r === runs.length - 1 ? 0.36 : 0;
        best = Math.max(best, measureVisualEmNormalized(runs[r]) + slashEm);
      }
    }
    longest = Math.max(longest, Math.min(12, best));
  }
  return longest;
}

function measureSlashPathTokenEm(clean: string): number {
  let em = 0;
  for (const token of clean.split(' ')) {
    if (!token || !token.includes('/') || /^\/+$/.test(token) || DATE_TOKEN_RE.test(token)) continue;
    em += measureVisualEmNormalized(token);
  }
  return em;
}

function measureCellText(rawText: string) {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { visualEm: 0, unbreakableEm: 0, hasExplicitLineBreak: false, isSlashPath: false };
  }
  const clean = trimmed.replace(/\s+/g, ' ');
  const visualEm = measureVisualEmNormalized(clean);
  const unbreakableEm = measureLongestUnbreakableEmNormalized(clean);
  return {
    visualEm,
    unbreakableEm,
    hasExplicitLineBreak: trimmed.includes('\n'),
    isSlashPath: visualEm > 0 && measureSlashPathTokenEm(clean) / visualEm >= 0.75,
  };
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  return sortedAsc[clamp(Math.floor(p * (sortedAsc.length - 1)), 0, sortedAsc.length - 1)];
}

const isLivePreviewActionCell = (cell: HTMLTableCellElement): boolean =>
  cell.classList.contains('beread-lp-table-row-action-head') ||
  cell.classList.contains('beread-lp-table-row-actions');

const readColSpan = (cell: HTMLTableCellElement): number =>
  Number.isFinite(cell.colSpan) && cell.colSpan > 0 ? clamp(Math.floor(cell.colSpan), 1, MAX_COL_SPAN) : 1;

const readRowSpan = (cell: HTMLTableCellElement): number =>
  cell.rowSpan === 0 ? Infinity : Number.isFinite(cell.rowSpan) && cell.rowSpan > 0 ? Math.max(1, Math.floor(cell.rowSpan)) : 1;

function findSmartColgroup(tableEl: HTMLTableElement): HTMLTableColElement | null {
  for (let i = 0; i < tableEl.children.length; i++) {
    const child = tableEl.children[i];
    if (child.tagName === 'COLGROUP' && (child as HTMLElement).dataset.smartColgroup === 'true') {
      return child as HTMLTableColElement;
    }
  }
  return null;
}

function hasUsableTHead(tHead: HTMLTableSectionElement | null): boolean {
  if (!tHead) return false;
  for (let i = 0; i < tHead.rows.length; i++) {
    if (!tHead.rows[i].classList.contains('beread-lp-table-col-controls-row')) return true;
  }
  return false;
}

/**
 * Single DOM read pass: builds a span-aware column grid (expanding `colspan`
 * and `rowspan` per table section), reads each sampled cell's text once, and
 * hashes a 64-bit content signature for per-table measurement caching.
 */
function scanTableGrid(tableEl: HTMLTableElement, includeAllCells: boolean): TableGridScan {
  const existingColgroup = includeAllCells ? findSmartColgroup(tableEl) : null;
  const tHead = tableEl.tHead;
  const explicitHead = hasUsableTHead(tHead);
  const rows = tableEl.rows;

  const fixedActionCols = new Set<number>();
  const sampled: SampledCell[] = [];
  const allCells: AnnotationCell[] = [];
  const occupied = new Map<number, number>();

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let textLen = 0;
  const hashInt = (v: number) => {
    const n = v | 0;
    h1 = Math.imul(h1 ^ n, 0x01000193);
    h2 = Math.imul(h2 ^ (n + 0x517cc1b7), 0x85ebca6b);
  };

  let colCount = 0;
  let totalRows = 0;
  let bodyRowCount = 0;
  let sampledRowIdx = 0;
  let sectionIdx = 0;
  let prevSection: HTMLElement | null = null;
  let sawFirstRow = false;

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (row.classList.contains('beread-lp-table-col-controls-row')) continue;

    const section = row.parentElement;
    const isHeader = explicitHead ? section === tHead : !sawFirstRow;
    sawFirstRow = true;

    const isSampled = isHeader || ++bodyRowCount <= MAX_SAMPLE_ROWS;
    if (!isSampled && !includeAllCells) break;

    if (section !== prevSection) {
      occupied.clear();
      sectionIdx++;
      prevSection = section;
    }

    let colCursor = 0;
    const cells = row.cells;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      while ((occupied.get(colCursor) ?? 0) > 0) colCursor++;

      const colSpan = readColSpan(cell);
      const rowSpan = readRowSpan(cell);
      const isActionCell = isLivePreviewActionCell(cell);

      if (colCursor + colSpan > colCount) colCount = colCursor + colSpan;
      if (isActionCell && colSpan === 1 && isHeader) fixedActionCols.add(colCursor);

      if (rowSpan > 1) {
        for (let off = 0; off < colSpan; off++) {
          const col = colCursor + off;
          if (rowSpan > (occupied.get(col) ?? 0)) occupied.set(col, rowSpan);
        }
      }

      if (isSampled) {
        const rawText = isActionCell ? '' : (cell.textContent ?? '');
        hashInt(sampledRowIdx);
        hashInt(sectionIdx);
        hashInt((isHeader ? 2 : 0) | (isActionCell ? 1 : 0));
        hashInt(colCursor);
        hashInt(colSpan);
        hashInt(rowSpan === Infinity ? 0 : rowSpan);
        textLen += rawText.length;
        hashInt(rawText.length);
        for (let k = 0; k < rawText.length; k++) {
          const ch = rawText.charCodeAt(k);
          h1 = Math.imul(h1 ^ ch, 0x01000193);
          h2 = Math.imul(h2 ^ (ch + k), 0x85ebca6b);
        }
        sampled.push({ colStart: colCursor, colSpan, isHeader, isActionCell, rawText });
      }
      if (includeAllCells) allCells.push({ cell, colStart: colCursor, colSpan });
      colCursor += colSpan;
    }

    if (isSampled) sampledRowIdx++;
    totalRows++;

    for (const [col, rem] of occupied) {
      if (rem === Infinity) continue;
      if (rem <= 1) occupied.delete(col);
      else occupied.set(col, rem - 1);
    }
  }

  const signature = `${colCount}:${sampled.length}:${textLen}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
  return { colCount, totalRows, signature, fixedActionCols, sampled, allCells, existingColgroup };
}

function buildTableMeasuredModel(
  scan: TableGridScan,
  profile: SmartTableSizingProfile
): TableMeasuredModel {
  const { colCount, fixedActionCols, sampled } = scan;
  const accs = Array.from({ length: colCount }, () => ({
    headerEm: 0,
    maxUnbreakableEm: 0,
    hasExplicitLineBreak: false,
    hasSingleCell: false,
    nonEmptyBodyCells: 0,
    slashPathBodyCells: 0,
    cellEms: [] as number[],
  }));
  const spanned: Array<{
    colStart: number;
    colSpan: number;
    isHeader: boolean;
    visualEm: number;
    unbreakableEm: number;
    hasExplicitLineBreak: boolean;
    isSlashPath: boolean;
  }> = [];

  for (const p of sampled) {
    if (p.isActionCell) continue;
    const m = measureCellText(p.rawText);
    if (p.colSpan === 1) {
      const acc = accs[p.colStart];
      acc.hasSingleCell = true;
      if (m.hasExplicitLineBreak) acc.hasExplicitLineBreak = true;
      if (m.unbreakableEm > acc.maxUnbreakableEm) acc.maxUnbreakableEm = m.unbreakableEm;
      if (p.isHeader) {
        if (m.visualEm > acc.headerEm) acc.headerEm = m.visualEm;
      } else {
        acc.cellEms.push(m.visualEm);
        if (m.visualEm > 0) {
          acc.nonEmptyBodyCells++;
          if (m.isSlashPath) acc.slashPathBodyCells++;
        }
      }
    } else {
      spanned.push({ colStart: p.colStart, colSpan: p.colSpan, isHeader: p.isHeader, ...m });
    }
  }

  // Fallback for columns covered solely by spanning cells.
  if (spanned.length > 0 && accs.some((a, c) => !fixedActionCols.has(c) && !a.hasSingleCell)) {
    for (const sc of spanned) {
      const end = Math.min(colCount, sc.colStart + sc.colSpan);
      let spanCols = 0;
      for (let c = sc.colStart; c < end; c++) {
        if (!fixedActionCols.has(c)) spanCols++;
      }
      if (spanCols <= 0) continue;
      const shareEm = sc.visualEm / spanCols;
      const shareUnbreakable = sc.unbreakableEm / spanCols;
      for (let c = sc.colStart; c < end; c++) {
        if (fixedActionCols.has(c) || accs[c].hasSingleCell) continue;
        const acc = accs[c];
        if (sc.hasExplicitLineBreak) acc.hasExplicitLineBreak = true;
        if (shareUnbreakable > acc.maxUnbreakableEm) acc.maxUnbreakableEm = shareUnbreakable;
        if (sc.isHeader) {
          if (shareEm > acc.headerEm) acc.headerEm = shareEm;
        } else {
          acc.cellEms.push(shareEm);
        }
      }
    }
  }

  const baseColumns: SmartTableColumnSpec[] = [];
  const colMetrics: ColumnMetrics[] = [];

  for (let c = 0; c < colCount; c++) {
    if (fixedActionCols.has(c)) {
      baseColumns.push({ index: c, tier: 'compact', width: LP_ACTION_COL_WIDTH_PX, nowrap: true });
      colMetrics.push({
        headerEm: 0,
        maxEm: 0,
        p85Em: 0,
        maxUnbreakableEm: 0,
        isSlashPathCol: false,
        naturalPx: LP_ACTION_COL_WIDTH_PX,
        hasExplicitLineBreak: false,
      });
      continue;
    }

    const { headerEm, maxUnbreakableEm, hasExplicitLineBreak, nonEmptyBodyCells, slashPathBodyCells, cellEms } = accs[c];
    const isSlashPathCol = nonEmptyBodyCells > 0 && slashPathBodyCells * 2 >= nonEmptyBodyCells;
    const sorted = (cellEms.length > 0 ? cellEms : [headerEm]).slice().sort((a, b) => a - b);
    const maxCellEm = sorted[sorted.length - 1] ?? headerEm;
    const p85CellEm = percentile(sorted, 0.85);
    const maxEm = Math.max(headerEm, maxCellEm);

    let tier: SmartTableColumnTier;
    let width: number;
    let nowrap = false;
    let compactNaturalPx = 0;

    if (p85CellEm <= 6 && maxEm <= 8) {
      tier = 'compact';
      compactNaturalPx = Math.ceil(
        Math.max(headerEm, maxCellEm, maxUnbreakableEm) * profile.emPx + profile.cellHorizontalPaddingPx
      );
      width = clamp(compactNaturalPx, profile.compactMinPx, profile.compactMaxPx);
      nowrap = !hasExplicitLineBreak && compactNaturalPx <= width;
    } else if (isSlashPathCol) {
      tier = 'medium';
      const wrappedEm = Math.max(headerEm, maxUnbreakableEm * 1.15, Math.min(12, p85CellEm * 0.5));
      width = clamp(
        Math.ceil(wrappedEm * profile.emPx + profile.cellHorizontalPaddingPx),
        profile.mediumMinPx,
        profile.mediumMaxPx
      );
    } else if (p85CellEm > 18 || maxEm > 24) {
      tier = 'prose';
      if (profile.compact) {
        width =
          p85CellEm > 18
            ? clamp(
                Math.round(profile.proseFloorPx + Math.sqrt(p85CellEm) * 8.5),
                profile.proseTargetMinPx,
                profile.proseTargetMaxPx
              )
            : clamp(
                Math.round(profile.proseFloorPx - 16 + Math.sqrt(maxEm) * 8),
                profile.proseFloorPx,
                profile.proseTargetMaxPx
              );
      } else {
        width =
          p85CellEm > 18
            ? clamp(Math.round(240 + Math.sqrt(p85CellEm) * 11), profile.proseTargetMinPx, profile.proseTargetMaxPx)
            : clamp(Math.round(220 + Math.sqrt(maxEm) * 10), profile.proseFloorPx, profile.proseTargetMaxPx);
      }
    } else {
      tier = 'medium';
      const targetEm = Math.max(headerEm, p85CellEm * 1.05, maxCellEm * 0.85, maxUnbreakableEm);
      width = clamp(
        Math.ceil(targetEm * profile.emPx + profile.cellHorizontalPaddingPx),
        profile.mediumMinPx,
        profile.mediumMaxPx
      );
    }

    baseColumns.push({ index: c, tier, width, nowrap });
    colMetrics.push({
      headerEm,
      maxEm,
      p85Em: p85CellEm,
      maxUnbreakableEm,
      isSlashPathCol,
      naturalPx: compactNaturalPx,
      hasExplicitLineBreak,
    });
  }

  // Proportionally distribute any spanning-cell deficit within each column's tier ceiling.
  for (const sc of spanned) {
    const end = Math.min(colCount, sc.colStart + sc.colSpan);
    const targetCols: number[] = [];
    let currentSpanWidth = 0;
    for (let c = sc.colStart; c < end; c++) {
      if (fixedActionCols.has(c)) continue;
      targetCols.push(c);
      currentSpanWidth += baseColumns[c].width;
    }
    if (targetCols.length === 0) continue;

    const targetPx =
      sc.visualEm > 18
        ? Math.max(profile.proseFloorPx, Math.ceil(sc.unbreakableEm * profile.emPx + profile.cellHorizontalPaddingPx))
        : Math.ceil(Math.max(sc.visualEm, sc.unbreakableEm) * profile.emPx + profile.cellHorizontalPaddingPx);
    const deficit = targetPx - currentSpanWidth;
    if (deficit <= 0) continue;

    const headrooms = targetCols.map((c) =>
      Math.max(0, getTierCeiling(baseColumns[c].tier, profile) - baseColumns[c].width)
    );
    const totalHeadroom = headrooms.reduce((sum, hr) => sum + hr, 0);
    if (totalHeadroom <= 0) continue;

    const budget = Math.min(deficit, totalHeadroom);
    let distributed = 0;
    let maxIdx = 0;
    let maxRem = -1;
    for (let k = 0; k < targetCols.length; k++) {
      if (headrooms[k] <= 0) continue;
      const add = Math.min(headrooms[k], Math.floor((budget * headrooms[k]) / totalHeadroom));
      baseColumns[targetCols[k]].width += add;
      distributed += add;
      if (headrooms[k] - add > maxRem) {
        maxRem = headrooms[k] - add;
        maxIdx = k;
      }
    }
    let remainder = budget - distributed;
    for (let step = 0; step < targetCols.length && remainder > 0; step++) {
      const colIdx = targetCols[(maxIdx + step) % targetCols.length];
      const extra = Math.min(
        remainder,
        getTierCeiling(baseColumns[colIdx].tier, profile) - baseColumns[colIdx].width
      );
      if (extra > 0) {
        baseColumns[colIdx].width += extra;
        remainder -= extra;
      }
    }
    for (const c of targetCols) {
      if (baseColumns[c].tier === 'compact') syncCompactNowrap(baseColumns[c], colMetrics[c]);
    }
  }

  const minViableWidths = baseColumns.map((col, i) => {
    if (fixedActionCols.has(col.index)) return col.width;
    const m = colMetrics[i];
    if (col.tier === 'compact') {
      return Math.min(
        col.width,
        clamp(
          Math.ceil(Math.max(m.headerEm, m.maxEm) * profile.emPx + profile.cellHorizontalPaddingPx),
          profile.compactMinPx,
          profile.compactMaxPx
        )
      );
    }
    if (m.isSlashPathCol) {
      return Math.min(
        col.width,
        clamp(
          Math.ceil(Math.max(m.headerEm, m.maxUnbreakableEm) * profile.emPx + profile.cellHorizontalPaddingPx),
          profile.compactMinPx,
          profile.mediumMaxPx
        )
      );
    }
    if (col.tier === 'medium') {
      return Math.max(
        profile.mediumViableFloorPx,
        Math.min(
          col.width,
          Math.ceil(Math.max(m.headerEm, m.p85Em * 0.78) * profile.emPx + profile.cellHorizontalPaddingPx)
        )
      );
    }
    return Math.min(col.width, profile.proseViableFloorPx);
  });

  return { fixedActionCols, baseColumns, colMetrics, minViableWidths, naturalTotal: sumColumnWidths(baseColumns) };
}

function getOrBuildMeasuredModel(scan: TableGridScan, compact: boolean): TableMeasuredModel {
  const cacheKey = buildMeasuredCacheKey(scan.signature, compact);
  const cached = measuredModelCache.get(cacheKey);
  if (cached) {
    cacheHits++;
    measuredModelCache.delete(cacheKey);
    measuredModelCache.set(cacheKey, cached);
    return cached;
  }
  cacheMisses++;
  const model = buildTableMeasuredModel(scan, getSizingProfile(compact));
  if (measuredModelCache.size >= MAX_MEASURED_CACHE_ENTRIES) {
    const oldestKey = measuredModelCache.keys().next().value;
    if (oldestKey !== undefined) measuredModelCache.delete(oldestKey);
  }
  measuredModelCache.set(cacheKey, model);
  return model;
}

function resolveLayoutForWidth(model: TableMeasuredModel, safeAvailable: number): SmartTableLayoutResult {
  const { fixedActionCols, colMetrics, minViableWidths, naturalTotal } = model;
  const columns = model.baseColumns.map((col) => ({ ...col }));

  if (naturalTotal <= safeAvailable) {
    const slack = safeAvailable - naturalTotal;
    if (slack > 0) {
      const weights = columns.map((col) =>
        fixedActionCols.has(col.index)
          ? 0
          : Math.max(1, col.width * (col.tier === 'prose' ? 1.5 : col.tier === 'medium' ? 1.15 : 0.75))
      );
      const weightSum = weights.reduce((sum, w) => sum + w, 0);
      if (weightSum > 0) {
        let distributed = 0;
        let widestIdx = 0;
        let widestWeight = -1;
        for (let i = 0; i < columns.length; i++) {
          if (weights[i] <= 0) continue;
          const add = Math.floor((slack * weights[i]) / weightSum);
          columns[i].width += add;
          distributed += add;
          if (weights[i] > widestWeight) {
            widestWeight = weights[i];
            widestIdx = i;
          }
        }
        const remainder = slack - distributed;
        if (remainder > 0) columns[widestIdx].width += remainder;
      }
    }
    return { columns, totalWidth: sumColumnWidths(columns), availableWidth: safeAvailable, overflows: false };
  }

  if (minViableWidths.reduce((sum, w) => sum + w, 0) <= safeAvailable) {
    const weights = new Array<number>(columns.length);
    let remainingExcess = naturalTotal - safeAvailable;
    while (remainingExcess > 0) {
      let totalWeighted = 0;
      for (let i = 0; i < columns.length; i++) {
        const avail = columns[i].width - minViableWidths[i];
        const w = avail > 0 ? avail * (columns[i].tier === 'prose' ? 1.25 : 1) : 0;
        weights[i] = w;
        totalWeighted += w;
      }
      if (totalWeighted <= 0) break;

      let reduced = 0;
      for (let i = 0; i < columns.length; i++) {
        if (weights[i] <= 0) continue;
        const cut = Math.min(columns[i].width - minViableWidths[i], Math.floor((remainingExcess * weights[i]) / totalWeighted));
        if (cut > 0) {
          columns[i].width -= cut;
          reduced += cut;
        }
      }
      remainingExcess -= reduced;

      if (reduced === 0 && remainingExcess > 0) {
        const order = columns
          .map((_, i) => i)
          .filter((i) => weights[i] > 0)
          .sort((a, b) => weights[b] - weights[a]);
        for (let k = 0; k < order.length && remainingExcess > 0; k++) {
          columns[order[k]].width -= 1;
          remainingExcess -= 1;
        }
      }
    }

    for (let i = 0; i < columns.length; i++) {
      if (columns[i].tier === 'compact' && !fixedActionCols.has(columns[i].index)) {
        syncCompactNowrap(columns[i], colMetrics[i]);
      }
    }
    return { columns, totalWidth: sumColumnWidths(columns), availableWidth: safeAvailable, overflows: false };
  }

  return { columns, totalWidth: naturalTotal, availableWidth: safeAvailable, overflows: true };
}

/** Pure read phase: scans grid, checks caches, and computes widths with zero DOM writes. */
function prepareSmartTableLayout(
  tableEl: HTMLTableElement,
  availableWidth: number,
  compact = false
): PreparedTableLayout | null {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return null;
  const safeAvailable = Math.round(availableWidth);
  const scan = scanTableGrid(tableEl, true);
  if (scan.colCount === 0) return null;
  const cacheKey = buildMeasuredCacheKey(scan.signature, compact);

  const prevDom = tableDomCache.get(tableEl);
  if (
    prevDom &&
    prevDom.cacheKey === cacheKey &&
    prevDom.availableWidth === safeAvailable &&
    prevDom.totalRows === scan.totalRows &&
    prevDom.totalCells === scan.allCells.length &&
    tableEl.dataset.smartCols === 'true' &&
    scan.existingColgroup !== null &&
    scan.existingColgroup.children.length === scan.colCount
  ) {
    cacheHits++;
    return {
      cacheKey,
      totalRows: scan.totalRows,
      allCells: scan.allCells,
      colgroupEl: scan.existingColgroup,
      result: cloneLayoutResult(prevDom.result),
      alreadyApplied: true,
    };
  }

  return {
    cacheKey,
    totalRows: scan.totalRows,
    allCells: scan.allCells,
    colgroupEl: scan.existingColgroup,
    result: resolveLayoutForWidth(getOrBuildMeasuredModel(scan, compact), safeAvailable),
    alreadyApplied: false,
  };
}

/** Pure write phase: commits `<colgroup>`, `data-smart-cols`, width, and cell classes without layout reads. */
function commitSmartTableLayout(tableEl: HTMLTableElement, plan: PreparedTableLayout): SmartTableLayoutResult {
  const { result, allCells } = plan;
  if (plan.alreadyApplied || result.columns.length === 0) return result;

  let colgroupEl = plan.colgroupEl;
  if (!colgroupEl) {
    colgroupEl = document.createElement('colgroup');
    colgroupEl.dataset.smartColgroup = 'true';
    tableEl.insertBefore(colgroupEl, tableEl.firstChild);
  }

  if (colgroupEl.children.length === result.columns.length) {
    for (let i = 0; i < result.columns.length; i++) {
      const colEl = colgroupEl.children[i] as HTMLElement;
      const widthStr = `${result.columns[i].width}px`;
      if (colEl.style.width !== widthStr) colEl.style.width = widthStr;
    }
  } else {
    const fragment = document.createDocumentFragment();
    for (const col of result.columns) {
      const colEl = document.createElement('col');
      colEl.style.width = `${col.width}px`;
      fragment.appendChild(colEl);
    }
    colgroupEl.replaceChildren(fragment);
  }

  if (tableEl.dataset.smartCols !== 'true') tableEl.dataset.smartCols = 'true';
  const nextTableWidth = result.overflows ? `${result.totalWidth}px` : '100%';
  if (tableEl.style.width !== nextTableWidth) tableEl.style.width = nextTableWidth;

  for (const { cell, colStart, colSpan } of allCells) {
    if (colStart < result.columns.length) {
      cell.classList.toggle('is-smart-nowrap', colSpan === 1 && result.columns[colStart].nowrap);
    }
  }

  tableDomCache.set(tableEl, {
    cacheKey: plan.cacheKey,
    availableWidth: result.availableWidth,
    totalRows: plan.totalRows,
    totalCells: allCells.length,
    result: cloneLayoutResult(result),
  });
  return result;
}

/**
 * Computes content-aware column widths across 3 tiers (compact, medium, prose)
 * using header + up to 30 body rows, respecting `colspan`/`rowspan` grids.
 * Returns an empty result when `availableWidth` is 0 or non-finite.
 */
export function computeSmartTableColumnWidths(
  tableEl: HTMLTableElement,
  availableWidth: number,
  options?: SmartTableLayoutOptions
): SmartTableLayoutResult {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return emptyLayoutResult(0);
  const safeAvailable = Math.round(availableWidth);
  const scan = scanTableGrid(tableEl, false);
  return scan.colCount === 0
    ? emptyLayoutResult(safeAvailable)
    : resolveLayoutForWidth(getOrBuildMeasuredModel(scan, Boolean(options?.compact)), safeAvailable);
}

/**
 * Injects or updates `<colgroup data-smart-colgroup="true">` on `tableEl`,
 * sets `tableEl.dataset.smartCols = 'true'`, and marks compact columns via
 * `.is-smart-nowrap`. Never commits when width <= 0.
 */
export function applySmartTableColumnWidths(
  tableEl: HTMLTableElement,
  availableWidth: number,
  options?: SmartTableLayoutOptions
): SmartTableLayoutResult {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return emptyLayoutResult(0);
  const safeAvailable = Math.round(availableWidth);
  const plan = prepareSmartTableLayout(tableEl, safeAvailable, Boolean(options?.compact));
  return plan ? commitSmartTableLayout(tableEl, plan) : emptyLayoutResult(safeAvailable);
}

function readResizeEntryWidth(entry: ResizeObserverEntry): number | null {
  if (entry.contentRect && Number.isFinite(entry.contentRect.width)) return entry.contentRect.width;
  const rawBox = entry.contentBoxSize as readonly ResizeObserverSize[] | ResizeObserverSize | undefined;
  const first = Array.isArray(rawBox) ? rawBox[0] : rawBox;
  return first && Number.isFinite(first.inlineSize) ? first.inlineSize : null;
}

/**
 * Attaches smart column layout and interactive bottom hover horizontal
 * scrollbar behavior to a Read Mode (`.beread-table-frame`) or Live Preview
 * (`.beread-lp-table-frame`) table frame. Defers layout until a real positive
 * width is reported by `ResizeObserver` or `IntersectionObserver`.
 */
export function attachSmartTableFrame(
  frameEl: HTMLElement,
  options?: AttachSmartTableFrameOptions
): () => void {
  const scrollEl =
    frameEl.querySelector<HTMLElement>(':scope > .beread-table-wrap, :scope > .beread-lp-table-scroll') ??
    frameEl.querySelector<HTMLElement>('.beread-table-wrap, .beread-lp-table-scroll');
  const tableEl = scrollEl?.querySelector<HTMLTableElement>('table') ?? null;
  if (!scrollEl || !tableEl) return () => {};

  const xbarEl =
    frameEl.querySelector<HTMLElement>(':scope > .beread-table-xbar') ??
    frameEl.querySelector<HTMLElement>('.beread-table-xbar');
  const trackEl = xbarEl?.querySelector<HTMLElement>('.beread-table-xbar-track') ?? null;
  const thumbEl = xbarEl?.querySelector<HTMLElement>('.beread-table-xbar-thumb') ?? null;
  const compact = Boolean(options?.compact);

  let disposed = false;
  let scrollHideTimer: ReturnType<typeof setTimeout> | null = null;
  let isDragging = false;
  let dragStartX = 0;
  let dragStartScrollLeft = 0;
  let activePointerId: number | null = null;
  let lastAppliedWidth = -1;
  let lastLayout: SmartTableLayoutResult | null = null;
  let layoutDeferred = false;

  let lastOverflow: boolean | null = null;
  let lastCanLeft: boolean | null = null;
  let lastCanRight: boolean | null = null;
  let lastThumbWidthStr: string | null = null;
  let lastThumbTransformStr: string | null = null;
  let lastAriaValueNow: string | null = null;
  let lastThumbPx = MIN_THUMB_WIDTH_PX;

  let resizeObserver: ResizeObserver | null = null;
  let intersectionObserver: IntersectionObserver | null = null;

  const disconnectIntersectionObserver = (): void => {
    intersectionObserver?.disconnect();
    intersectionObserver = null;
  };

  // Pure READ: resolves a positive container width or 0 when hidden / unattached.
  const resolveAvailableWidth = (
    entries?: readonly ResizeObserverEntry[],
    intersectionWidth?: number
  ): { width: number; scrollClientW?: number } => {
    if (options?.getAvailableWidth) {
      const provided = options.getAvailableWidth();
      if (Number.isFinite(provided) && provided > 0) return { width: Math.round(provided) };
    }

    if (entries && entries.length > 0) {
      let scrollW: number | null = null;
      let frameW: number | null = null;
      for (const entry of entries) {
        const w = readResizeEntryWidth(entry);
        if (w === null) continue;
        if (entry.target === scrollEl) scrollW = w;
        else if (entry.target === frameEl) frameW = w;
      }
      if (scrollW !== null) return { width: scrollW > 0 ? Math.round(scrollW) : 0 };
      if (frameW !== null) return { width: frameW > 0 ? Math.round(frameW) : 0 };
    }

    if (!frameEl.isConnected && !scrollEl.isConnected) return { width: 0 };

    const scrollClientW = scrollEl.clientWidth;
    const measured =
      scrollClientW ||
      frameEl.clientWidth ||
      Math.round(scrollEl.getBoundingClientRect().width) ||
      Math.round(frameEl.getBoundingClientRect().width);
    if (Number.isFinite(measured) && measured > 0) return { width: Math.round(measured), scrollClientW };
    if (intersectionWidth !== undefined && Number.isFinite(intersectionWidth) && intersectionWidth > 0) {
      return { width: Math.round(intersectionWidth), scrollClientW };
    }
    return { width: 0, scrollClientW };
  };

  // Pure READ: batches scroll + track geometry reads before any writes.
  const readScrollbarMetrics = (
    overrideClientW?: number,
    knownScrollClientW?: number,
    knownTrackW?: number
  ): ScrollbarReadMetrics => {
    const domClientW = knownScrollClientW ?? scrollEl.clientWidth;
    const domScrollW = scrollEl.scrollWidth;
    const scrollLeft = scrollEl.scrollLeft;

    const clientW =
      domClientW > 0
        ? domClientW
        : overrideClientW && overrideClientW > 0
          ? overrideClientW
          : (lastLayout?.availableWidth ?? 0);
    const scrollW = domScrollW > 0 ? domScrollW : (lastLayout?.totalWidth ?? domScrollW);
    const measuredTrack =
      knownTrackW !== undefined
        ? knownTrackW
        : trackEl
          ? trackEl.clientWidth || Math.round(trackEl.getBoundingClientRect().width)
          : 0;
    const trackW = measuredTrack > 0 ? measuredTrack : Math.max(120, clientW - 20);
    return { clientW, scrollW, maxScroll: Math.max(0, scrollW - clientW), scrollLeft, trackW };
  };

  const readThumbWidth = (): number => {
    if (!thumbEl) return MIN_THUMB_WIDTH_PX;
    if (thumbEl.offsetWidth > 0) return thumbEl.offsetWidth;
    const parsed = parseFloat(thumbEl.style.width);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : lastThumbPx > 0 ? lastThumbPx : MIN_THUMB_WIDTH_PX;
  };

  // Pure WRITE: updates frame classes/datasets and thumb geometry with zero DOM reads.
  const writeScrollbarState = (metrics: ScrollbarReadMetrics): void => {
    if (disposed) return;
    const { clientW, scrollW, maxScroll, scrollLeft, trackW } = metrics;
    const hasOverflow = maxScroll > 1;
    const clampedScrollLeft = clamp(scrollLeft, 0, maxScroll);
    const canLeft = hasOverflow && clampedScrollLeft > 2;
    const canRight = hasOverflow && clampedScrollLeft < maxScroll - 2;

    if (hasOverflow !== lastOverflow) {
      lastOverflow = hasOverflow;
      frameEl.dataset.overflow = String(hasOverflow);
    }
    if (canLeft !== lastCanLeft) {
      lastCanLeft = canLeft;
      frameEl.dataset.canScrollLeft = String(canLeft);
      frameEl.classList.toggle('can-scroll-left', canLeft);
    }
    if (canRight !== lastCanRight) {
      lastCanRight = canRight;
      frameEl.dataset.canScrollRight = String(canRight);
      frameEl.classList.toggle('can-scroll-right', canRight);
    }
    if (!xbarEl || !trackEl || !thumbEl) return;

    let widthStr = '100%';
    let transformStr = 'translate3d(0, 0, 0)';
    let ariaStr = '0';
    if (!hasOverflow) {
      lastThumbPx = trackW;
    } else {
      const thumbW = clamp(
        Math.round(trackW * (scrollW > 0 ? clientW / scrollW : 1)),
        Math.min(MIN_THUMB_WIDTH_PX, trackW),
        trackW
      );
      lastThumbPx = thumbW;
      const progress = maxScroll > 0 ? clampedScrollLeft / maxScroll : 0;
      widthStr = `${thumbW}px`;
      transformStr = `translate3d(${Math.round(progress * Math.max(0, trackW - thumbW))}px, 0, 0)`;
      ariaStr = String(Math.round(progress * 100));
    }

    if (lastThumbWidthStr !== widthStr) {
      lastThumbWidthStr = widthStr;
      thumbEl.style.width = widthStr;
    }
    if (lastThumbTransformStr !== transformStr) {
      lastThumbTransformStr = transformStr;
      thumbEl.style.transform = transformStr;
    }
    if (lastAriaValueNow !== ariaStr) {
      lastAriaValueNow = ariaStr;
      xbarEl.setAttribute('aria-valuenow', ariaStr);
    }
  };

  // Batched READ-then-WRITE sync.
  const recomputeAndSync = (
    force = false,
    entries?: readonly ResizeObserverEntry[],
    intersectionWidth?: number
  ): void => {
    if (disposed) return;

    // READ PHASE
    const { width: nextWidth, scrollClientW } = resolveAvailableWidth(entries, intersectionWidth);
    if (nextWidth <= 0) {
      if (lastLayout === null) layoutDeferred = true;
      return;
    }
    layoutDeferred = false;
    const needsLayout = force || lastLayout === null || Math.abs(nextWidth - lastAppliedWidth) >= 1;
    const preMetrics = readScrollbarMetrics(nextWidth, scrollClientW);
    const plan = needsLayout ? prepareSmartTableLayout(tableEl, nextWidth, compact) : null;

    // WRITE PHASE (zero DOM reads below)
    if (needsLayout && plan) {
      lastLayout = commitSmartTableLayout(tableEl, plan);
      lastAppliedWidth = lastLayout.availableWidth;
    }
    disconnectIntersectionObserver();

    if (needsLayout && lastLayout) {
      const clientW = preMetrics.clientW > 0 ? preMetrics.clientW : lastLayout.availableWidth;
      const scrollW = lastLayout.overflows ? Math.max(preMetrics.scrollW, lastLayout.totalWidth) : lastLayout.totalWidth;
      writeScrollbarState({
        clientW,
        scrollW,
        maxScroll: Math.max(0, scrollW - clientW),
        scrollLeft: preMetrics.scrollLeft,
        trackW: preMetrics.trackW,
      });
    } else {
      writeScrollbarState(preMetrics);
    }
  };

  const onScroll = (): void => {
    if (disposed) return;
    const metrics = readScrollbarMetrics();
    frameEl.classList.add('is-scrolling-x');
    writeScrollbarState(metrics);
    if (scrollHideTimer !== null) clearTimeout(scrollHideTimer);
    scrollHideTimer = setTimeout(() => {
      scrollHideTimer = null;
      if (!disposed) frameEl.classList.remove('is-scrolling-x');
    }, SCROLL_HOLD_DURATION_MS);
  };

  const preventSelectionSteal = (e: MouseEvent): void => e.preventDefault();

  const onThumbPointerDown = (e: PointerEvent): void => {
    if (disposed || e.button !== 0 || !thumbEl) return;
    e.preventDefault();
    e.stopPropagation();
    dragStartScrollLeft = scrollEl.scrollLeft;
    isDragging = true;
    dragStartX = e.clientX;
    activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
    frameEl.classList.add('is-dragging-xbar');
    if (activePointerId !== null && typeof thumbEl.setPointerCapture === 'function') {
      try {
        thumbEl.setPointerCapture(activePointerId);
      } catch {
        // Synthetic pointer events in test environments may not support capture.
      }
    }
  };

  const onThumbPointerMove = (e: PointerEvent): void => {
    if (disposed || !isDragging) return;
    e.preventDefault();
    const metrics = readScrollbarMetrics();
    if (metrics.maxScroll <= 0) return;
    const maxThumbX = Math.max(1, metrics.trackW - readThumbWidth());
    const nextScrollLeft = clamp(
      dragStartScrollLeft + ((e.clientX - dragStartX) / maxThumbX) * metrics.maxScroll,
      0,
      metrics.maxScroll
    );
    scrollEl.scrollLeft = nextScrollLeft;
    writeScrollbarState({ ...metrics, scrollLeft: nextScrollLeft });
  };

  const endThumbDrag = (e?: PointerEvent): void => {
    if (!isDragging) return;
    isDragging = false;
    frameEl.classList.remove('is-dragging-xbar');
    const pointerId = e?.pointerId ?? activePointerId;
    activePointerId = null;
    if (thumbEl && pointerId !== null && typeof thumbEl.releasePointerCapture === 'function') {
      try {
        thumbEl.releasePointerCapture(pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
  };

  const onTrackPointerDown = (e: PointerEvent): void => {
    if (disposed || e.target === thumbEl || e.button !== 0 || !trackEl) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = trackEl.getBoundingClientRect();
    const metrics = readScrollbarMetrics(undefined, undefined, rect.width > 0 ? rect.width : undefined);
    if (metrics.maxScroll <= 0) return;
    const thumbW = readThumbWidth();
    const ratio = clamp((e.clientX - rect.left - thumbW / 2) / Math.max(1, metrics.trackW - thumbW), 0, 1);
    const targetLeft = Math.round(ratio * metrics.maxScroll);

    if (typeof scrollEl.scrollTo === 'function') {
      try {
        scrollEl.scrollTo({ left: targetLeft, behavior: 'smooth' });
      } catch {
        scrollEl.scrollLeft = targetLeft;
      }
    } else {
      scrollEl.scrollLeft = targetLeft;
    }
    writeScrollbarState({ ...metrics, scrollLeft: targetLeft });
  };

  scrollEl.addEventListener('scroll', onScroll, { passive: true });
  xbarEl?.addEventListener('mousedown', preventSelectionSteal);
  thumbEl?.addEventListener('pointerdown', onThumbPointerDown);
  thumbEl?.addEventListener('pointermove', onThumbPointerMove);
  thumbEl?.addEventListener('pointerup', endThumbDrag);
  thumbEl?.addEventListener('pointercancel', endThumbDrag);
  trackEl?.addEventListener('pointerdown', onTrackPointerDown);

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver((entries) => {
      if (disposed) return;
      recomputeAndSync(false, entries);
    });
    resizeObserver.observe(scrollEl);
    if (frameEl !== scrollEl) resizeObserver.observe(frameEl);
  }

  const rawInitialWidth = options?.initialWidth;
  let initialLayoutApplied = false;
  if (resizeObserver !== null && rawInitialWidth !== undefined && Number.isFinite(rawInitialWidth) && rawInitialWidth > 0) {
    const width = Math.round(rawInitialWidth);
    const plan = prepareSmartTableLayout(tableEl, width, compact);
    if (plan) {
      lastLayout = commitSmartTableLayout(tableEl, plan);
      lastAppliedWidth = lastLayout.availableWidth;
      const scrollW = lastLayout.totalWidth;
      writeScrollbarState({
        clientW: width,
        scrollW,
        maxScroll: Math.max(0, scrollW - width),
        scrollLeft: 0,
        trackW: Math.max(120, width - 20),
      });
      initialLayoutApplied = true;
    }
  }

  if (!initialLayoutApplied) recomputeAndSync(false);

  if (layoutDeferred && typeof IntersectionObserver !== 'undefined') {
    intersectionObserver = new IntersectionObserver((entries) => {
      if (disposed || !layoutDeferred) {
        disconnectIntersectionObserver();
        return;
      }
      for (const entry of entries) {
        const rectW = entry.boundingClientRect?.width ?? 0;
        if (entry.isIntersecting || rectW > 0) {
          recomputeAndSync(false, undefined, rectW);
          if (!layoutDeferred) {
            disconnectIntersectionObserver();
            break;
          }
        }
      }
    });
    intersectionObserver.observe(frameEl);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    if (scrollHideTimer !== null) {
      clearTimeout(scrollHideTimer);
      scrollHideTimer = null;
    }
    endThumbDrag();
    frameEl.classList.remove('is-scrolling-x', 'is-dragging-xbar');
    scrollEl.removeEventListener('scroll', onScroll);
    xbarEl?.removeEventListener('mousedown', preventSelectionSteal);
    thumbEl?.removeEventListener('pointerdown', onThumbPointerDown);
    thumbEl?.removeEventListener('pointermove', onThumbPointerMove);
    thumbEl?.removeEventListener('pointerup', endThumbDrag);
    thumbEl?.removeEventListener('pointercancel', endThumbDrag);
    trackEl?.removeEventListener('pointerdown', onTrackPointerDown);
    resizeObserver?.disconnect();
    resizeObserver = null;
    disconnectIntersectionObserver();
  };
}
