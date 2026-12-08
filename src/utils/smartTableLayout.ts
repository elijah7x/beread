/**
 * Content-aware wide table layout engine and bottom hover scrollbar controller.
 *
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

export interface AttachSmartTableFrameOptions {
  getAvailableWidth?: () => number;
}

const DEFAULT_AVAILABLE_WIDTH = 692;
const MAX_SAMPLE_ROWS = 30;
const EM_PX = 14;
const CELL_HORIZONTAL_PADDING_PX = 22;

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

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x30ff) || // CJK symbols, Hiragana, Katakana
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0xff00 && code <= 0xffef) || // Halfwidth & Fullwidth Forms
    (code >= 0x1f300 && code <= 0x1faff) || // Emoji & Pictographs
    (code >= 0x20000 && code <= 0x2fa1f) // CJK Extensions B-F
  );
}

const NARROW_ASCII_PUNCT = new Set([
  '.',
  ',',
  ':',
  ';',
  '!',
  '|',
  "'",
  '"',
  '(',
  ')',
  '[',
  ']',
  '/',
  '-',
  '+',
]);

/**
 * Estimates visual width in `em` units using CJK = 1.0em, ASCII space = 0.30em,
 * narrow ASCII punctuation = 0.36em, and other ASCII = 0.55em.
 */
function measureVisualEm(text: string): number {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return 0;

  let em = 0;
  for (const ch of clean) {
    if (ch === ' ') {
      em += 0.3;
    } else if (NARROW_ASCII_PUNCT.has(ch)) {
      em += 0.36;
    } else {
      const code = ch.codePointAt(0) ?? 0;
      em += isWideCodePoint(code) ? 1.0 : 0.55;
    }
  }
  return em;
}

/**
 * Estimates the longest unbreakable non-CJK token (dates, codes, version tags,
 * compact URL segments) in `em` units, capped so long slash-delimited URLs or
 * standards lists do not blow past their tier ceiling.
 */
function measureLongestUnbreakableEm(text: string): number {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return 0;

  let longest = 0;
  const tokens = clean.split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    // Dates, timestamps, and short ASCII codes/IDs stay intact when possible.
    if (
      /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(token) ||
      /^\d{2}:\d{2}(:\d{2})?$/.test(token) ||
      /^[A-Za-z0-9._:#+-]{2,20}$/.test(token)
    ) {
      longest = Math.max(longest, measureVisualEm(token));
      continue;
    }

    // URLs or long slash-separated strings can break on '/' segments; cap floor at 12em.
    if (/^https?:\/\//i.test(token) || token.includes('/')) {
      const parts = token.split('/');
      let bestPart = 0;
      for (let j = 0; j < parts.length; j++) {
        const part = parts[j];
        if (!part) continue;
        // Measure contiguous non-CJK spans inside each segment (CJK wraps freely).
        const asciiRuns = part.match(/[A-Za-z0-9._:#+-]+/g);
        if (asciiRuns) {
          for (let k = 0; k < asciiRuns.length; k++) {
            bestPart = Math.max(bestPart, measureVisualEm(asciiRuns[k]));
          }
        }
      }
      longest = Math.max(longest, Math.min(12, bestPart));
      continue;
    }

    // Extract longest contiguous ASCII/numeric run inside mixed tokens.
    const runs = token.match(/[A-Za-z0-9._:#+-]+/g);
    if (runs) {
      for (let j = 0; j < runs.length; j++) {
        longest = Math.max(longest, Math.min(12, measureVisualEm(runs[j])));
      }
    }
  }

  return longest;
}

function percentile(sortedAsc: number[], p: number): number {
  const len = sortedAsc.length;
  if (len === 0) return 0;
  if (len === 1) return sortedAsc[0];
  const idx = clamp(Math.floor(p * (len - 1)), 0, len - 1);
  return sortedAsc[idx];
}

function findHeaderRow(tableEl: HTMLTableElement): HTMLTableRowElement | null {
  const lpHeader = tableEl.querySelector<HTMLTableRowElement>(
    'thead tr.beread-lp-table-header-row'
  );
  if (lpHeader) return lpHeader;

  if (tableEl.tHead && tableEl.tHead.rows.length > 0) {
    for (let i = tableEl.tHead.rows.length - 1; i >= 0; i--) {
      const row = tableEl.tHead.rows[i];
      if (!row.classList.contains('beread-lp-table-col-controls-row')) {
        return row;
      }
    }
    return tableEl.tHead.rows[0];
  }

  return tableEl.querySelector('tr');
}

function collectSampleBodyRows(
  tableEl: HTMLTableElement,
  headerRow: HTMLTableRowElement
): HTMLTableRowElement[] {
  const rows: HTMLTableRowElement[] = [];

  if (tableEl.tBodies.length > 0) {
    for (let b = 0; b < tableEl.tBodies.length && rows.length < MAX_SAMPLE_ROWS; b++) {
      const bodyRows = tableEl.tBodies[b].rows;
      for (let r = 0; r < bodyRows.length && rows.length < MAX_SAMPLE_ROWS; r++) {
        const tr = bodyRows[r];
        if (tr !== headerRow) {
          rows.push(tr);
        }
      }
    }
    return rows;
  }

  const allRows = tableEl.rows;
  let pastHeader = false;
  for (let i = 0; i < allRows.length && rows.length < MAX_SAMPLE_ROWS; i++) {
    const tr = allRows[i];
    if (tr === headerRow) {
      pastHeader = true;
      continue;
    }
    if (pastHeader && !tr.classList.contains('beread-lp-table-col-controls-row')) {
      rows.push(tr);
    }
  }
  return rows;
}

function getRowCells(row: HTMLTableRowElement): HTMLTableCellElement[] {
  const cells: HTMLTableCellElement[] = [];
  for (let i = 0; i < row.children.length; i++) {
    const child = row.children[i];
    if (child.tagName === 'TH' || child.tagName === 'TD') {
      cells.push(child as HTMLTableCellElement);
    }
  }
  return cells;
}

function isLivePreviewActionCell(cell: HTMLTableCellElement): boolean {
  return (
    cell.classList.contains('beread-lp-table-row-action-head') ||
    cell.classList.contains('beread-lp-table-row-actions')
  );
}

/**
 * Computes content-aware column widths across 3 tiers (compact, medium, prose)
 * using header + up to 30 body rows.
 *
 * - When natural tier total <= `availableWidth`, slack is distributed
 *   proportionally so `overflows` is `false` and column widths sum exactly to
 *   `availableWidth`.
 * - When natural tier total > `availableWidth`, compact widths on short columns
 *   and >= 240px prose widths on long columns are preserved with `overflows: true`.
 */
export function computeSmartTableColumnWidths(
  tableEl: HTMLTableElement,
  availableWidth: number
): SmartTableLayoutResult {
  const safeAvailable =
    Number.isFinite(availableWidth) && availableWidth > 0
      ? Math.round(availableWidth)
      : DEFAULT_AVAILABLE_WIDTH;

  const headerRow = findHeaderRow(tableEl);
  if (!headerRow) {
    return {
      columns: [],
      totalWidth: 0,
      availableWidth: safeAvailable,
      overflows: false,
    };
  }

  const headerCells = getRowCells(headerRow);
  const colCount = headerCells.length;
  if (colCount === 0) {
    return {
      columns: [],
      totalWidth: 0,
      availableWidth: safeAvailable,
      overflows: false,
    };
  }

  const bodyRows = collectSampleBodyRows(tableEl, headerRow);
  const fixedActionCols = new Set<number>();
  const columns: SmartTableColumnSpec[] = [];
  const colMetrics: Array<{
    headerEm: number;
    maxEm: number;
    p85Em: number;
    naturalPx: number;
    hasExplicitLineBreak: boolean;
  }> = [];

  for (let c = 0; c < colCount; c++) {
    const headerCell = headerCells[c];

    if (isLivePreviewActionCell(headerCell)) {
      fixedActionCols.add(c);
      columns.push({
        index: c,
        tier: 'compact',
        width: LP_ACTION_COL_WIDTH_PX,
        nowrap: true,
      });
      colMetrics.push({
        headerEm: 0,
        maxEm: 0,
        p85Em: 0,
        naturalPx: LP_ACTION_COL_WIDTH_PX,
        hasExplicitLineBreak: false,
      });
      continue;
    }

    const headerText = (headerCell.textContent ?? '').trim();
    const headerEm = measureVisualEm(headerText);
    let maxUnbreakableEm = measureLongestUnbreakableEm(headerText);

    const cellEms: number[] = [];
    let hasExplicitLineBreak = headerText.includes('\n');

    for (let r = 0; r < bodyRows.length; r++) {
      const cells = getRowCells(bodyRows[r]);
      const cell = cells[c];
      const text = cell ? (cell.textContent ?? '').trim() : '';
      if (text.includes('\n')) {
        hasExplicitLineBreak = true;
      }
      cellEms.push(measureVisualEm(text));
      const tokenFloor = measureLongestUnbreakableEm(text);
      if (tokenFloor > maxUnbreakableEm) {
        maxUnbreakableEm = tokenFloor;
      }
    }

    const sortedCellEms = (cellEms.length > 0 ? cellEms : [headerEm])
      .slice()
      .sort((a, b) => a - b);

    const maxCellEm = sortedCellEms[sortedCellEms.length - 1] ?? headerEm;
    const p85CellEm = percentile(sortedCellEms, 0.85);
    const maxEm = Math.max(headerEm, maxCellEm);

    let tier: SmartTableColumnTier;
    let width: number;
    let nowrap = false;
    let compactNaturalPx = 0;

    if (p85CellEm <= 6 && maxEm <= 8) {
      tier = 'compact';
      const requiredEm = Math.max(headerEm, maxCellEm, maxUnbreakableEm);
      compactNaturalPx = Math.ceil(requiredEm * EM_PX + CELL_HORIZONTAL_PADDING_PX);
      width = clamp(compactNaturalPx, COMPACT_MIN_PX, COMPACT_MAX_PX);
      nowrap = !hasExplicitLineBreak && compactNaturalPx <= width;
    } else if (p85CellEm > 18 || maxEm > 24) {
      tier = 'prose';
      if (p85CellEm > 18) {
        const estimated = Math.round(240 + Math.sqrt(p85CellEm) * 11);
        width = clamp(estimated, PROSE_TARGET_MIN_PX, PROSE_TARGET_MAX_PX);
      } else {
        const estimated = Math.round(220 + Math.sqrt(maxEm) * 10);
        width = clamp(estimated, PROSE_FLOOR_PX, PROSE_TARGET_MAX_PX);
      }
      nowrap = false;
    } else {
      tier = 'medium';
      const targetEm = Math.max(
        headerEm,
        p85CellEm * 1.05,
        maxCellEm * 0.85,
        maxUnbreakableEm
      );
      const estimated = Math.ceil(targetEm * EM_PX + CELL_HORIZONTAL_PADDING_PX);
      width = clamp(estimated, MEDIUM_MIN_PX, MEDIUM_MAX_PX);
      nowrap = false;
    }

    columns.push({
      index: c,
      tier,
      width,
      nowrap,
    });
    colMetrics.push({
      headerEm,
      maxEm,
      p85Em: p85CellEm,
      naturalPx: compactNaturalPx,
      hasExplicitLineBreak,
    });
  }

  let naturalTotal = 0;
  for (let i = 0; i < columns.length; i++) {
    naturalTotal += columns[i].width;
  }

  if (naturalTotal <= safeAvailable) {
    const slack = safeAvailable - naturalTotal;
    if (slack > 0) {
      const weights = columns.map((col) => {
        if (fixedActionCols.has(col.index)) return 0;
        const tierFactor =
          col.tier === 'prose' ? 1.5 : col.tier === 'medium' ? 1.15 : 0.75;
        return Math.max(1, col.width * tierFactor);
      });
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
        if (remainder > 0) {
          columns[widestIdx].width += remainder;
        }
      }
    }

    const totalWidth = columns.reduce((sum, col) => sum + col.width, 0);
    return {
      columns,
      totalWidth,
      availableWidth: safeAvailable,
      overflows: false,
    };
  }

  const minViableWidths = columns.map((col, i) => {
    if (fixedActionCols.has(col.index)) {
      return col.width;
    }
    const m = colMetrics[i];
    if (col.tier === 'compact') {
      const compactMin = clamp(
        Math.ceil(Math.max(m.headerEm, m.maxEm) * EM_PX + CELL_HORIZONTAL_PADDING_PX),
        COMPACT_MIN_PX,
        COMPACT_MAX_PX
      );
      return Math.min(col.width, compactMin);
    }
    if (col.tier === 'medium') {
      return Math.max(
        96,
        Math.min(
          col.width,
          Math.ceil(
            Math.max(m.headerEm, m.p85Em * 0.78) * EM_PX + CELL_HORIZONTAL_PADDING_PX
          )
        )
      );
    }
    return Math.min(col.width, 200);
  });

  const minViableSum = minViableWidths.reduce((sum, w) => sum + w, 0);

  if (minViableSum <= safeAvailable) {
    let remainingExcess = naturalTotal - safeAvailable;

    while (remainingExcess > 0) {
      const weightedSlacks = columns.map((col, i) => {
        const avail = Math.max(0, col.width - minViableWidths[i]);
        if (avail <= 0) return 0;
        return avail * (col.tier === 'prose' ? 1.25 : 1.0);
      });
      const totalWeighted = weightedSlacks.reduce((sum, w) => sum + w, 0);
      if (totalWeighted <= 0) break;

      let reducedThisPass = 0;
      for (let i = 0; i < columns.length && remainingExcess > 0; i++) {
        const avail = columns[i].width - minViableWidths[i];
        if (avail <= 0 || weightedSlacks[i] <= 0) continue;
        const share = Math.floor((remainingExcess * weightedSlacks[i]) / totalWeighted);
        const cut = Math.min(avail, share);
        if (cut > 0) {
          columns[i].width -= cut;
          reducedThisPass += cut;
        }
      }

      remainingExcess -= reducedThisPass;

      if (reducedThisPass === 0 && remainingExcess > 0) {
        const order = columns
          .map((col, i) => ({
            i,
            avail: col.width - minViableWidths[i],
            weight:
              (col.width - minViableWidths[i]) * (col.tier === 'prose' ? 1.25 : 1.0),
          }))
          .filter((item) => item.avail > 0)
          .sort((a, b) => b.weight - a.weight);

        if (order.length === 0) break;
        for (let k = 0; k < order.length && remainingExcess > 0; k++) {
          columns[order[k].i].width -= 1;
          remainingExcess -= 1;
        }
      }
    }

    for (let i = 0; i < columns.length; i++) {
      if (columns[i].tier === 'compact' && !fixedActionCols.has(columns[i].index)) {
        columns[i].nowrap =
          !colMetrics[i].hasExplicitLineBreak &&
          colMetrics[i].naturalPx <= columns[i].width;
      }
    }

    const totalWidth = columns.reduce((sum, col) => sum + col.width, 0);
    return {
      columns,
      totalWidth,
      availableWidth: safeAvailable,
      overflows: false,
    };
  }

  return {
    columns,
    totalWidth: naturalTotal,
    availableWidth: safeAvailable,
    overflows: true,
  };
}

/**
 * Injects or updates `<colgroup data-smart-colgroup="true">` on `tableEl`,
 * sets `tableEl.dataset.smartCols = 'true'`, and marks compact single-phrase
 * columns safely via `data-smart-col-tier` and `.is-smart-nowrap`.
 */
export function applySmartTableColumnWidths(
  tableEl: HTMLTableElement,
  availableWidth: number
): SmartTableLayoutResult {
  const result = computeSmartTableColumnWidths(tableEl, availableWidth);
  if (result.columns.length === 0) {
    return result;
  }

  let colgroupEl: HTMLTableColElement | null = null;
  for (let i = 0; i < tableEl.children.length; i++) {
    const child = tableEl.children[i];
    if (
      child.tagName === 'COLGROUP' &&
      (child as HTMLElement).dataset.smartColgroup === 'true'
    ) {
      colgroupEl = child as HTMLTableColElement;
      break;
    }
  }

  if (!colgroupEl) {
    colgroupEl = document.createElement('colgroup');
    colgroupEl.dataset.smartColgroup = 'true';
    tableEl.insertBefore(colgroupEl, tableEl.firstChild);
  }

  const fragment = document.createDocumentFragment();
  for (let i = 0; i < result.columns.length; i++) {
    const spec = result.columns[i];
    const colEl = document.createElement('col');
    colEl.style.width = `${spec.width}px`;
    colEl.dataset.smartTier = spec.tier;
    fragment.appendChild(colEl);
  }
  colgroupEl.replaceChildren(fragment);

  tableEl.dataset.smartCols = 'true';
  tableEl.style.width = result.overflows ? `${result.totalWidth}px` : '100%';

  // Annotate header and body cells for safe compact nowrap styling
  const rows = tableEl.rows;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (row.classList.contains('beread-lp-table-col-controls-row')) {
      continue;
    }
    const cells = getRowCells(row);
    for (let c = 0; c < cells.length && c < result.columns.length; c++) {
      const cell = cells[c];
      const spec = result.columns[c];
      cell.dataset.smartColTier = spec.tier;
      cell.classList.toggle('is-smart-nowrap', spec.nowrap);
      if (spec.nowrap) {
        cell.dataset.smartNowrap = 'true';
      } else {
        delete cell.dataset.smartNowrap;
      }
    }
  }

  return result;
}

/**
 * Attaches smart column layout and interactive bottom hover horizontal
 * scrollbar behavior to a Read Mode (`.beread-table-frame`) or Live Preview
 * (`.beread-lp-table-frame`) table frame. Returns a clean `dispose()` callback.
 */
export function attachSmartTableFrame(
  frameEl: HTMLElement,
  options?: AttachSmartTableFrameOptions
): () => void {
  const scrollEl =
    frameEl.querySelector<HTMLElement>(
      ':scope > .beread-table-wrap, :scope > .beread-lp-table-scroll'
    ) ??
    frameEl.querySelector<HTMLElement>(
      '.beread-table-wrap, .beread-lp-table-scroll'
    );
  const tableEl = scrollEl?.querySelector<HTMLTableElement>('table') ?? null;

  if (!scrollEl || !tableEl) {
    return () => {};
  }

  const xbarEl =
    frameEl.querySelector<HTMLElement>(':scope > .beread-table-xbar') ??
    frameEl.querySelector<HTMLElement>('.beread-table-xbar');
  const trackEl =
    xbarEl?.querySelector<HTMLElement>('.beread-table-xbar-track') ?? null;
  const thumbEl =
    xbarEl?.querySelector<HTMLElement>('.beread-table-xbar-thumb') ?? null;

  let disposed = false;
  let scrollHideTimer: ReturnType<typeof setTimeout> | null = null;
  let isDragging = false;
  let dragStartX = 0;
  let dragStartScrollLeft = 0;
  let activePointerId: number | null = null;
  let lastAppliedWidth = -1;

  const resolveAvailableWidth = (): number => {
    if (options?.getAvailableWidth) {
      const provided = options.getAvailableWidth();
      if (Number.isFinite(provided) && provided > 0) {
        return Math.round(provided);
      }
    }
    const measured =
      scrollEl.clientWidth ||
      frameEl.clientWidth ||
      Math.round(scrollEl.getBoundingClientRect().width) ||
      Math.round(frameEl.getBoundingClientRect().width);
    return measured > 0 ? Math.round(measured) : DEFAULT_AVAILABLE_WIDTH;
  };

  let lastLayout = applySmartTableColumnWidths(tableEl, resolveAvailableWidth());
  lastAppliedWidth = lastLayout.availableWidth;

  const getScrollMetrics = () => {
    const domClientW = scrollEl.clientWidth;
    const domScrollW = scrollEl.scrollWidth;

    let clientW: number;
    let scrollW: number;

    if (domClientW > 0 && domScrollW > 0) {
      clientW = domClientW;
      scrollW = domScrollW;
    } else {
      clientW = domClientW > 0 ? domClientW : lastLayout.availableWidth;
      scrollW = domScrollW > 0 ? domScrollW : lastLayout.totalWidth;
    }

    const maxScroll = Math.max(0, scrollW - clientW);
    return { clientW, scrollW, maxScroll };
  };

  const getTrackWidth = (clientW: number): number => {
    if (!trackEl) return Math.max(120, clientW - 20);
    const w =
      trackEl.clientWidth || Math.round(trackEl.getBoundingClientRect().width);
    return w > 0 ? w : Math.max(120, clientW - 20);
  };

  const getThumbWidth = (): number => {
    if (!thumbEl) return MIN_THUMB_WIDTH_PX;
    if (thumbEl.offsetWidth > 0) return thumbEl.offsetWidth;
    const parsed = parseFloat(thumbEl.style.width);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : MIN_THUMB_WIDTH_PX;
  };

  const updateScrollbarGeometry = (): void => {
    if (disposed) return;

    const { clientW, scrollW, maxScroll } = getScrollMetrics();
    const hasOverflow = maxScroll > 1;
    const clampedScrollLeft = clamp(scrollEl.scrollLeft, 0, maxScroll);
    const canLeft = hasOverflow && clampedScrollLeft > 2;
    const canRight = hasOverflow && clampedScrollLeft < maxScroll - 2;

    frameEl.dataset.overflow = String(hasOverflow);
    frameEl.dataset.canScrollLeft = String(canLeft);
    frameEl.dataset.canScrollRight = String(canRight);
    frameEl.classList.toggle('can-scroll-left', canLeft);
    frameEl.classList.toggle('can-scroll-right', canRight);

    if (!xbarEl || !trackEl || !thumbEl) {
      return;
    }

    if (!hasOverflow) {
      thumbEl.style.width = '100%';
      thumbEl.style.transform = 'translate3d(0, 0, 0)';
      xbarEl.setAttribute('aria-valuenow', '0');
      return;
    }

    const trackW = getTrackWidth(clientW);
    const ratio = scrollW > 0 ? clientW / scrollW : 1;
    const thumbW = clamp(
      Math.round(trackW * ratio),
      Math.min(MIN_THUMB_WIDTH_PX, trackW),
      trackW
    );
    const maxThumbX = Math.max(0, trackW - thumbW);
    const progress = maxScroll > 0 ? clampedScrollLeft / maxScroll : 0;
    const thumbX = Math.round(progress * maxThumbX);

    thumbEl.style.width = `${thumbW}px`;
    thumbEl.style.transform = `translate3d(${thumbX}px, 0, 0)`;
    xbarEl.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
  };

  const recomputeAndSync = (force = false): void => {
    if (disposed) return;
    const nextWidth = resolveAvailableWidth();
    if (force || Math.abs(nextWidth - lastAppliedWidth) >= 1) {
      lastLayout = applySmartTableColumnWidths(tableEl, nextWidth);
      lastAppliedWidth = lastLayout.availableWidth;
    }
    updateScrollbarGeometry();
  };

  const onScroll = (): void => {
    if (disposed) return;
    frameEl.classList.add('is-scrolling-x');
    updateScrollbarGeometry();

    if (scrollHideTimer !== null) {
      clearTimeout(scrollHideTimer);
    }
    scrollHideTimer = setTimeout(() => {
      scrollHideTimer = null;
      if (!disposed) {
        frameEl.classList.remove('is-scrolling-x');
      }
    }, SCROLL_HOLD_DURATION_MS);
  };

  const preventSelectionSteal = (e: MouseEvent): void => {
    e.preventDefault();
  };

  const onThumbPointerDown = (e: PointerEvent): void => {
    if (disposed || e.button !== 0 || !thumbEl) return;
    e.preventDefault();
    e.stopPropagation();

    isDragging = true;
    dragStartX = e.clientX;
    dragStartScrollLeft = scrollEl.scrollLeft;
    activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
    frameEl.classList.add('is-dragging-xbar');

    if (
      activePointerId !== null &&
      typeof thumbEl.setPointerCapture === 'function'
    ) {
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

    const { clientW, maxScroll } = getScrollMetrics();
    if (maxScroll <= 0) return;

    const trackW = getTrackWidth(clientW);
    const thumbW = getThumbWidth();
    const maxThumbX = Math.max(1, trackW - thumbW);

    const deltaX = e.clientX - dragStartX;
    const scrollDelta = (deltaX / maxThumbX) * maxScroll;
    scrollEl.scrollLeft = clamp(
      dragStartScrollLeft + scrollDelta,
      0,
      maxScroll
    );
    updateScrollbarGeometry();
  };

  const endThumbDrag = (e?: PointerEvent): void => {
    if (!isDragging) return;
    isDragging = false;
    frameEl.classList.remove('is-dragging-xbar');

    const pointerId = e?.pointerId ?? activePointerId;
    activePointerId = null;

    if (
      thumbEl &&
      pointerId !== null &&
      typeof thumbEl.releasePointerCapture === 'function'
    ) {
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

    const { clientW, maxScroll } = getScrollMetrics();
    if (maxScroll <= 0) return;

    const rect = trackEl.getBoundingClientRect();
    const trackW = rect.width > 0 ? rect.width : getTrackWidth(clientW);
    const thumbW = getThumbWidth();
    const maxThumbX = Math.max(1, trackW - thumbW);

    const clickX = e.clientX - rect.left - thumbW / 2;
    const ratio = clamp(clickX / maxThumbX, 0, 1);
    const targetLeft = Math.round(ratio * maxScroll);

    if (typeof scrollEl.scrollTo === 'function') {
      try {
        scrollEl.scrollTo({ left: targetLeft, behavior: 'smooth' });
      } catch {
        scrollEl.scrollLeft = targetLeft;
      }
    } else {
      scrollEl.scrollLeft = targetLeft;
    }
    updateScrollbarGeometry();
  };

  scrollEl.addEventListener('scroll', onScroll, { passive: true });
  xbarEl?.addEventListener('mousedown', preventSelectionSteal);
  thumbEl?.addEventListener('pointerdown', onThumbPointerDown);
  thumbEl?.addEventListener('pointermove', onThumbPointerMove);
  thumbEl?.addEventListener('pointerup', endThumbDrag);
  thumbEl?.addEventListener('pointercancel', endThumbDrag);
  trackEl?.addEventListener('pointerdown', onTrackPointerDown);

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      recomputeAndSync(false);
    });
    resizeObserver.observe(scrollEl);
    if (frameEl !== scrollEl) {
      resizeObserver.observe(frameEl);
    }
  }

  updateScrollbarGeometry();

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

    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
  };
}
