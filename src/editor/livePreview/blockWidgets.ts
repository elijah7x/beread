import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { redo, undo } from '@codemirror/commands';
import {
  EditorSelection,
  EditorState,
  Facet,
  StateEffect,
  StateField,
  Transaction,
  type ChangeDesc,
  type Extension,
  type Range,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { extractFrontmatterKeys } from '../frontmatter';
import { SUPPORTED_HLJS_LANGUAGES } from '../hljs';
import {
  formatDataviewCardHtml,
  formatDiffCodeBlockHtml,
  type DataviewBlockKind,
} from '../markdownRenderer';
import { isSafeMarkdownUrl } from '../sanitization';
import { MATH_FENCE_LANGS } from '../syntaxSpecs';
import { resolveVaultWikilinkAsset } from '../navigationAndAssets';
import {
  LruCache,
  classifyMediaKind,
  createMediaCardDom,
  parseMediaEmbedMeta,
  peekCachedKatex,
  peekCachedMermaid,
  renderKatexToHtml,
  renderMermaidToSvg,
  stripMediaUrlHash,
  type RichMediaColorMode,
} from '../richMedia';
import {
  findWikilinksInLine,
  resolveWikilinkTarget,
} from '../../utils/markdownLink';
import { isRecoveredCompositionEnd } from '../../utils/compositionRecovery';
import { copyTextToClipboard } from '../../utils/clipboard';
import { saveUnsavedBackup } from '../../services/bridge';
import { useVaultStore } from '../../stores/vaultStore';
import { attachSmartTableFrame } from '../../utils/smartTableLayout';
import {
  attachNormalizedContentEditableCaret,
  type NormalizedContentEditableCaretController,
} from '../../utils/normalizedCaret';
import { segmentMarkdownDocument } from '../../html_blocks/detector';
import { HtmlBlockElement } from '../../html_blocks/HtmlBlockElement';
import { estimateHtmlBlockHeight } from '../../html_blocks/htmlHeightEstimate';
import { getResolvedLocale, t, type ResolvedLocale } from '../../i18n';
import type { HtmlBlockSlice, SurgicalPatchRequest, TreeNode } from '../../types';
import {
  cycleColumnAlignment,
  deleteTableColumn,
  deleteTableRow,
  insertTableColumn,
  insertTableRow,
  parseGfmTable,
  patchGfmTableCell,
  serializeGfmTable,
  updateTableCell,
  type ParsedGfmTable,
} from './tableParser';
import { charOffsetToByteOffset } from './utf8Range';

export interface BlockWidgetsConfig {
  getFilePath: () => string;
  getVaultPath: () => string;
  getColorMode: () => 'light' | 'dark';
  bridgeCss: string;
  resolveAssetUrl: (rawSrc: string) => string;
  resolveWikilinkAsset?: (target: string) => string;
  readBinaryBase64?: (
    targetOrPath: string
  ) => Promise<{ base64: string; mime: string } | null>;
  onCommitHtmlBlockPatch: (
    patch: SurgicalPatchRequest,
    label: string
  ) => Promise<void>;
  onAskAiForHtmlBlock: (
    slice: HtmlBlockSlice,
    focusedNodeText?: string | null
  ) => void;
  onOpenLink: (href: string) => void;
}

/**
 * Toggles a block key in `rawOverrideKeys` so the user can inspect or edit
 * raw source for any frontmatter, table, or diagram block and switch back.
 */
export const toggleRawBlockEffect = StateEffect.define<string>();

/**
 * Forces a full block rescan when a previous IME composition deferred scanning.
 */
export const forceRescanBlocksEffect = StateEffect.define<null>();

/**
 * Tracks whether the user is actively holding a primary pointer button down
 * inside the editor prose, so block widgets freeze layout transitions until
 * pointer release.
 */
export const setPointerSelectingEffect = StateEffect.define<boolean>();

export const pointerSelectingField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    let next = value;
    let hasExplicitEffect = false;
    for (const effect of tr.effects) {
      if (effect.is(setPointerSelectingEffect)) {
        next = effect.value;
        hasExplicitEffect = true;
      }
    }
    if (hasExplicitEffect) return next;
    if (tr.docChanged) return false;
    if (tr.selection) {
      const userEvent = tr.annotation(Transaction.userEvent) ?? '';
      if (userEvent === 'select' || userEvent.startsWith('select.keyboard')) {
        return false;
      }
    }
    return next;
  },
});

export const INTERACTIVE_POINTER_SELECTOR =
  'button, input, textarea, select, option, [data-lp-link="true"], .beread-lp-link, .beread-lp-wikilink, .beread-lp-embed-card, .beread-embed-card, .beread-lp-rich-fence, [data-wikilink-raw], .beread-lp-hr-widget, .beread-lp-callout-header, .beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-lp-code-header, .beread-lp-raw-bar, .beread-lp-diagram, .cm-lp-media-card, .beread-lp-media-card, video, audio, iframe';

// ---------------------------------------------------------------------------
// Shared DOM, selection, and O(L) inline scanning helpers (reused by inlineDecorations)
// ---------------------------------------------------------------------------

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
  attrs?: Record<string, string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
  }
  return node;
}

export function stopMouseDown(e: MouseEvent): void {
  e.preventDefault();
  e.stopPropagation();
}

export function createActionButton(
  className: string,
  text: string,
  onClick: (e: MouseEvent) => void,
  opts?: {
    title?: string;
    ariaLabel?: string;
    ariaPressed?: string;
    disabled?: boolean;
    preventMouseDown?: boolean;
    stopMouseDown?: boolean;
    attrs?: Record<string, string>;
  }
): HTMLButtonElement {
  const btn = el('button', className, text, opts?.attrs);
  btn.type = 'button';
  if (opts?.title) btn.title = opts.title;
  if (opts?.ariaLabel) btn.setAttribute('aria-label', opts.ariaLabel);
  if (opts?.ariaPressed) btn.setAttribute('aria-pressed', opts.ariaPressed);
  if (opts?.disabled) btn.disabled = true;
  if (opts?.stopMouseDown) {
    btn.addEventListener('mousedown', stopMouseDown);
  } else if (opts?.preventMouseDown) {
    btn.addEventListener('mousedown', (e) => e.preventDefault());
  }
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick(e);
  });
  return btn;
}

export function clampPos(pos: number, max: number): number {
  return Math.max(0, Math.min(max, pos));
}

export function resolveDomPos(
  view: EditorView,
  dom: HTMLElement,
  fallback: number
): number {
  const docLen = view.state.doc.length;
  try {
    const pos = view.posAtDOM(dom);
    if (pos >= 0 && pos <= docLen) return pos;
  } catch {
    // Fallback when widget is detached
  }
  return clampPos(fallback, docLen);
}

export function selectionOverlaps(
  selection: EditorSelection,
  from: number,
  to: number
): boolean {
  for (const range of selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

export function hasOddLeadingBackslashes(src: string, idx: number): boolean {
  let count = 0;
  for (let p = idx - 1; p >= 0 && src.charCodeAt(p) === 92 /* \ */; p--) {
    count += 1;
  }
  return (count & 1) === 1;
}

export function trimTrailingBareUrlPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if ('.,;:!?\'"'.includes(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')') {
      let opens = 0;
      let closes = 0;
      for (let k = 0; k < end; k++) {
        if (raw[k] === '(') opens += 1;
        else if (raw[k] === ')') closes += 1;
      }
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

/**
 * O(L) exact backtick run closer: lazily indexes all backtick runs in `text`
 * by exact run length so unclosed backticks never cause O(L^2) rescans.
 */
export function createBacktickCloseFinder(
  text: string
): (startIndex: number, tickLen: number) => number {
  let runsByLen: Map<number, number[]> | null = null;
  let cursors: Map<number, number> | null = null;

  const ensureIndex = () => {
    if (runsByLen !== null) return;
    runsByLen = new Map();
    cursors = new Map();
    const len = text.length;
    let i = 0;
    while (i < len) {
      if (text.charCodeAt(i) === 96 /* ` */) {
        let end = i + 1;
        while (end < len && text.charCodeAt(end) === 96) end += 1;
        const runLen = end - i;
        let bucket = runsByLen.get(runLen);
        if (!bucket) {
          bucket = [];
          runsByLen.set(runLen, bucket);
        }
        bucket.push(i);
        i = end;
      } else {
        i += 1;
      }
    }
  };

  return (startIndex: number, tickLen: number): number => {
    ensureIndex();
    const bucket = runsByLen!.get(tickLen);
    if (!bucket || bucket.length === 0) return -1;
    let idx = cursors!.get(tickLen) ?? 0;
    // Binary search if caller jumps backward (e.g., nested recursive scans),
    // otherwise advance monotonically in amortized O(1).
    if (idx > 0 && bucket[idx - 1] >= startIndex) {
      let lo = 0;
      let hi = idx;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (bucket[mid] < startIndex) lo = mid + 1;
        else hi = mid;
      }
      idx = lo;
    } else {
      while (idx < bucket.length && bucket[idx] < startIndex) idx += 1;
    }
    cursors!.set(tickLen, idx);
    return idx < bucket.length ? bucket[idx] : -1;
  };
}

export function findBalancedParenEnd(
  text: string,
  openIdx: number,
  allowAngleDest = false,
  parenCache?: Map<number, number>
): number {
  if (parenCache) {
    const cached = parenCache.get(openIdx);
    if (cached !== undefined) return cached;
  }
  const stack: number[] = [openIdx];
  let quote: number | null = null;
  let inAngle = false;
  let sawAngleSpecial = false;
  for (let j = openIdx + 1; j < text.length; j++) {
    const c = text.charCodeAt(j);
    if (c === 92 /* \ */ && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (inAngle) {
      if (c === 62 /* > */) inAngle = false;
      continue;
    }
    if (quote !== null) {
      if (c === quote) quote = null;
      continue;
    }
    if (allowAngleDest && (c === 60 || c === 34 || c === 39)) {
      sawAngleSpecial = true;
    }
    if (
      allowAngleDest &&
      c === 60 /* < */ &&
      stack.length === 1 &&
      text.slice(openIdx + 1, j).trim().length === 0
    ) {
      inAngle = true;
      continue;
    }
    if (
      (c === 34 /* " */ || c === 39 /* ' */) &&
      (!allowAngleDest ||
        j === openIdx + 1 ||
        text.charCodeAt(j - 1) === 32 ||
        text.charCodeAt(j - 1) === 9)
    ) {
      quote = c;
      continue;
    }
    if (c === 40 /* ( */) {
      stack.push(j);
    } else if (c === 41 /* ) */) {
      const matchedOpen = stack.pop()!;
      if (parenCache && !sawAngleSpecial) {
        parenCache.set(matchedOpen, j);
      }
      if (stack.length === 0) return j;
    }
  }
  if (parenCache && !sawAngleSpecial && quote === null && !inAngle) {
    for (let k = 0; k < stack.length; k++) {
      parenCache.set(stack[k], -1);
    }
  } else if (parenCache) {
    parenCache.set(openIdx, -1);
  }
  return -1;
}

export function dispatchEffectsWithScrollAnchor(
  view: EditorView,
  effects: readonly StateEffect<unknown>[],
  isDestroyed: () => boolean
): void {
  const head = view.state.selection.main.head;
  const beforeTop = view.coordsAtPos(head)?.top ?? null;
  const scrollDOM = view.scrollDOM;
  const beforeScrollTop = scrollDOM.scrollTop;

  view.dispatch({ effects });

  if (beforeTop !== null) {
    let targetTop = beforeTop;
    let expectedScrollTop = beforeScrollTop;
    const anchorScroll = () => {
      if (isDestroyed() || view.state.selection.main.head !== head) return;
      const curScrollTop = scrollDOM.scrollTop;
      const hasBounds = scrollDOM.scrollHeight > 0 || scrollDOM.clientHeight > 0;
      const maxScroll = Math.max(0, scrollDOM.scrollHeight - scrollDOM.clientHeight);
      if (curScrollTop < 0 || (hasBounds && curScrollTop > maxScroll + 1)) return;
      if (Math.abs(curScrollTop - expectedScrollTop) > 1) return;
      const afterTop = view.coordsAtPos(head)?.top ?? null;
      if (afterTop !== null) {
        const delta = afterTop - targetTop;
        if (Math.abs(delta) > 0.5) {
          const nextScrollTop = hasBounds
            ? Math.max(0, Math.min(maxScroll, curScrollTop + delta))
            : Math.max(0, curScrollTop + delta);
          if (Math.abs(nextScrollTop - curScrollTop) > 0.5) {
            scrollDOM.scrollTop = nextScrollTop;
          }
          expectedScrollTop = scrollDOM.scrollTop;
          const rechecked = view.coordsAtPos(head)?.top ?? null;
          if (rechecked !== null) targetTop = rechecked;
        }
      }
    };
    anchorScroll();
    if (typeof requestAnimationFrame === 'function') {
      let rafId: number | null = null;
      let cancelled = false;
      let listenersAttached = false;
      const detach = () => {
        if (!listenersAttached) return;
        listenersAttached = false;
        scrollDOM?.removeEventListener?.('wheel', cancel);
        scrollDOM?.removeEventListener?.('touchmove', cancel);
      };
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        detach();
        if (rafId !== null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
          rafId = null;
        }
      };
      if (scrollDOM?.addEventListener) {
        listenersAttached = true;
        scrollDOM.addEventListener('wheel', cancel, { passive: true });
        scrollDOM.addEventListener('touchmove', cancel, { passive: true });
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        detach();
        if (cancelled) return;
        anchorScroll();
      });
    }
  }
}

export function attachPointerFreezeListeners(
  view: EditorView,
  handlers: {
    onStart: () => void;
    onEnd: () => void;
    isDestroyed: () => boolean;
  }
): () => void {
  const handleMouseDown = (event: MouseEvent) => {
    if (event.button !== 0 || handlers.isDestroyed()) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(INTERACTIVE_POINTER_SELECTOR)) return;
    handlers.onStart();
  };

  view.dom.addEventListener('mousedown', handleMouseDown, true);
  const endEvents = ['mouseup', 'pointercancel', 'dragend', 'blur'] as const;
  for (const ev of endEvents) window.addEventListener(ev, handlers.onEnd);

  return () => {
    view.dom.removeEventListener('mousedown', handleMouseDown, true);
    for (const ev of endEvents) window.removeEventListener(ev, handlers.onEnd);
  };
}

const IME_POST_COMPOSITION_GUARD_MS = 100;

function isImeConfirmEvent(e: KeyboardEvent, lastCompositionEndTs: number): boolean {
  return (
    e.isComposing ||
    e.keyCode === 229 ||
    (lastCompositionEndTs > 0 &&
      Date.now() - lastCompositionEndTs < IME_POST_COMPOSITION_GUARD_MS)
  );
}

const toggleCodeWrapEffect = StateEffect.define<string>();

// ---------------------------------------------------------------------------
// Measured widget height cache & per-EditorView ResizeObserver
// ---------------------------------------------------------------------------

const measuredWidgetHeights = new LruCache<string, number>(512);

function cacheMeasuredWidgetHeight(cacheKey: string, height: number): void {
  if (Number.isFinite(height) && height > 0) {
    measuredWidgetHeights.set(cacheKey, height);
  }
}

function getCachedWidgetHeight(cacheKey: string, fallback: number): number {
  return measuredWidgetHeights.get(cacheKey) ?? fallback;
}

/**
 * Gives a widget its last height until its content is there. Otherwise the editor measures it
 * empty each time it is created again, and the lines around it jump.
 */
function holdMeasuredHeight(dom: HTMLElement, cacheKey: string): boolean {
  const height = measuredWidgetHeights.get(cacheKey);
  if (height !== undefined) {
    dom.style.minHeight = `${height}px`;
    return true;
  }
  return false;
}

const WIDGET_MEASURE_WHEEL_QUIET_MS = 160;

interface WidgetResizeTracker {
  observer: ResizeObserver | null;
  lastHeights: WeakMap<Element, number>;
  destroyed: boolean;
  lastWheelAt: number;
  measureRafId: number | null;
  measureTimerId: ReturnType<typeof setTimeout> | null;
  pendingMeasure: boolean;
  handleWheel: () => void;
  wheelTarget: HTMLElement | null;
}

const widgetResizeTrackers = new WeakMap<EditorView, WidgetResizeTracker>();
const observedElementViews = new WeakMap<Element, EditorView>();
const observedElementCacheKeys = new WeakMap<Element, string>();

function getResizeEntryHeight(entry: ResizeObserverEntry): number {
  return entry.borderBoxSize?.length
    ? entry.borderBoxSize[0].blockSize
    : entry.contentRect.height;
}

function getWheelQuietRemaining(tracker: WidgetResizeTracker): number {
  if (!Number.isFinite(tracker.lastWheelAt)) return 0;
  const elapsed = Date.now() - tracker.lastWheelAt;
  if (elapsed < 0) return WIDGET_MEASURE_WHEEL_QUIET_MS;
  return Math.max(0, WIDGET_MEASURE_WHEEL_QUIET_MS - elapsed);
}

function flushWidgetMeasure(view: EditorView, tracker: WidgetResizeTracker): void {
  if (tracker.destroyed || !tracker.pendingMeasure) return;
  if (Boolean((view as unknown as { destroyed?: boolean }).destroyed)) {
    tracker.pendingMeasure = false;
    return;
  }
  const remaining = getWheelQuietRemaining(tracker);
  if (remaining > 0) {
    if (tracker.measureTimerId === null) {
      tracker.measureTimerId = setTimeout(() => {
        tracker.measureTimerId = null;
        flushWidgetMeasure(view, tracker);
      }, remaining);
    }
    return;
  }
  tracker.pendingMeasure = false;
  view.requestMeasure();
}

export function scheduleWidgetMeasure(view: EditorView): void {
  if (Boolean((view as unknown as { destroyed?: boolean }).destroyed)) return;
  const tracker = ensureWidgetResizeTracker(view);
  if (!tracker || tracker.destroyed) {
    view.requestMeasure();
    return;
  }
  tracker.pendingMeasure = true;
  if (tracker.measureTimerId !== null || tracker.measureRafId !== null) return;

  const remaining = getWheelQuietRemaining(tracker);
  if (remaining > 0) {
    tracker.measureTimerId = setTimeout(() => {
      tracker.measureTimerId = null;
      flushWidgetMeasure(view, tracker);
    }, remaining);
    return;
  }

  if (typeof requestAnimationFrame === 'function') {
    tracker.measureRafId = requestAnimationFrame(() => {
      tracker.measureRafId = null;
      flushWidgetMeasure(view, tracker);
    });
  } else {
    flushWidgetMeasure(view, tracker);
  }
}

function ensureWidgetResizeTracker(view: EditorView): WidgetResizeTracker | null {
  const existing = widgetResizeTrackers.get(view);
  if (existing && !existing.destroyed) return existing;

  const handleWheel = () => {
    tracker.lastWheelAt = Date.now();
  };

  const scrollDOM = view.scrollDOM ?? null;
  const tracker: WidgetResizeTracker = {
    observer:
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            if (tracker.destroyed) return;
            let heightChanged = false;
            for (const entry of entries) {
              const isPending = (entry.target as HTMLElement).dataset?.heightPending === 'true';
              const nextHeight = getResizeEntryHeight(entry);
              if (nextHeight > 0 && !isPending) {
                const cacheKey = observedElementCacheKeys.get(entry.target);
                if (cacheKey) cacheMeasuredWidgetHeight(cacheKey, nextHeight);
              }
              const prevHeight = tracker.lastHeights.get(entry.target);
              if (prevHeight === undefined) {
                tracker.lastHeights.set(entry.target, nextHeight);
                if (!isPending) heightChanged = true;
              } else if (Math.abs(nextHeight - prevHeight) > 1) {
                tracker.lastHeights.set(entry.target, nextHeight);
                heightChanged = true;
              }
            }
            if (heightChanged) scheduleWidgetMeasure(view);
          })
        : null,
    lastHeights: new WeakMap<Element, number>(),
    destroyed: false,
    lastWheelAt: -Infinity,
    measureRafId: null,
    measureTimerId: null,
    pendingMeasure: false,
    handleWheel,
    wheelTarget: scrollDOM,
  };
  if (scrollDOM?.addEventListener) {
    scrollDOM.addEventListener('wheel', handleWheel, { passive: true });
  }
  widgetResizeTrackers.set(view, tracker);
  return tracker;
}

function destroyWidgetResizeTracker(view: EditorView): void {
  const tracker = widgetResizeTrackers.get(view);
  if (!tracker) return;
  tracker.destroyed = true;
  tracker.pendingMeasure = false;
  if (tracker.measureTimerId !== null) {
    clearTimeout(tracker.measureTimerId);
    tracker.measureTimerId = null;
  }
  if (tracker.measureRafId !== null) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(tracker.measureRafId);
    }
    tracker.measureRafId = null;
  }
  if (tracker.wheelTarget) {
    tracker.wheelTarget.removeEventListener('wheel', tracker.handleWheel);
    tracker.wheelTarget = null;
  }
  tracker.observer?.disconnect();
  widgetResizeTrackers.delete(view);
}

function observeWidgetResize(
  dom: HTMLElement,
  view: EditorView,
  cacheKey?: string,
  holdHeight = false
): void {
  if (cacheKey) {
    if (holdHeight) holdMeasuredHeight(dom, cacheKey);
    observedElementCacheKeys.set(dom, cacheKey);
  }
  const tracker = ensureWidgetResizeTracker(view);
  if (!tracker?.observer) return;
  observedElementViews.set(dom, view);
  tracker.observer.observe(dom);
}

function unobserveWidgetResize(dom: HTMLElement): void {
  observedElementCacheKeys.delete(dom);
  const view = observedElementViews.get(dom);
  if (!view) return;
  observedElementViews.delete(dom);
  const tracker = widgetResizeTrackers.get(view);
  if (tracker && !tracker.destroyed) {
    tracker.observer?.unobserve(dom);
    tracker.lastHeights.delete(dom);
  }
}

// ---------------------------------------------------------------------------
// Structural block descriptors (cached in StateField, rescanned on docChanged)
// ---------------------------------------------------------------------------

interface FrontmatterBlockDescriptor {
  kind: 'frontmatter';
  key: string;
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  rawText: string;
  yamlBody: string;
  closingDelimiter: string;
}

interface HtmlBlockDescriptor {
  kind: 'html';
  key: string;
  from: number;
  to: number;
  slice: HtmlBlockSlice;
}

interface TableBlockDescriptor {
  kind: 'table';
  key: string;
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  rawText: string;
  table: ParsedGfmTable;
}

interface CodeBlockDescriptor {
  kind: 'code';
  key: string;
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  openLineFrom: number;
  openLineTo: number;
  openIndent: string;
  fenceStr: string;
  lang: string;
  infoRest: string;
  codeBody: string;
  richKind?: 'diff' | 'dataview' | 'dataviewjs';
}

interface DiagramBlockDescriptor {
  kind: 'diagram';
  diagramKind: 'mermaid' | 'math';
  key: string;
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  code: string;
  rawLabel: string;
}

interface MediaBlockDescriptor {
  kind: 'media';
  mediaKind: 'video' | 'audio' | 'pdf';
  key: string;
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  rawText: string;
  src: string;
  altOrAlias: string;
  heading: string;
  isWikilink: boolean;
}

export type BlockDescriptor =
  | FrontmatterBlockDescriptor
  | HtmlBlockDescriptor
  | TableBlockDescriptor
  | CodeBlockDescriptor
  | DiagramBlockDescriptor
  | MediaBlockDescriptor;

interface BlockWidgetsFieldState {
  blocks: BlockDescriptor[];
  rawOverrideKeys: ReadonlySet<string>;
  noWrapCodeKeys: ReadonlySet<string>;
  activeSelectionMask: string;
  colorMode: RichMediaColorMode;
  locale: ResolvedLocale;
  decorations: DecorationSet;
  needsRescan: boolean;
}

export const blockWidgetsBlocksFacet = Facet.define<
  readonly BlockDescriptor[],
  readonly BlockDescriptor[]
>({
  combine: (values) => values[0] ?? [],
});

export const blockWidgetsInstalledFacet = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean),
});

const blockWidgetsNeedsRescanFacet = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean),
});

/**
 * Returns whether the block widgets field has a deferred rescan pending
 * (for example, after a structural CJK IME composition).
 */
export function hasPendingBlockRescan(state: EditorState): boolean {
  return state.facet(blockWidgetsNeedsRescanFacet);
}

function findLiveBlockAtDom<K extends BlockDescriptor['kind']>(
  view: EditorView,
  dom: HTMLElement,
  kind?: K
): Extract<BlockDescriptor, { kind: K }> | null {
  let pos: number;
  try {
    pos = view.posAtDOM(dom);
  } catch {
    return null;
  }
  const blocks = view.state.facet(blockWidgetsBlocksFacet);
  let containing: BlockDescriptor | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (kind !== undefined && b.kind !== kind) continue;
    if (b.from === pos) return b as Extract<BlockDescriptor, { kind: K }>;
    if (pos >= b.from && pos <= b.to && containing === null) containing = b;
  }
  return containing as Extract<BlockDescriptor, { kind: K }> | null;
}

function exitBlockToEditor(
  view: EditorView,
  from: number,
  to: number,
  direction: 'before' | 'after' | 'escape'
): void {
  const doc = view.state.doc;
  const docLen = doc.length;
  const clampedFrom = clampPos(from, docLen);
  const clampedTo = Math.max(clampedFrom, clampPos(to, docLen));
  const targetPos =
    direction === 'before'
      ? clampedFrom > 0
        ? doc.lineAt(clampedFrom - 1).to
        : 0
      : clampedTo < docLen
        ? doc.lineAt(Math.min(docLen, clampedTo + 1)).from
        : docLen;
  view.dispatch({
    selection: EditorSelection.cursor(targetPos),
    scrollIntoView: true,
  });
  view.focus();
}

// ---------------------------------------------------------------------------
// Fast O(lines) single-pass line scanner (no backtracking regexes)
// ---------------------------------------------------------------------------

const HTML_BLOCK_OPEN_TAGS = new Set([
  'div', 'section', 'article', 'table', 'figure', 'details',
  'svg', 'aside', 'header', 'footer', 'nav', 'style',
]);

function countLeadingSpaces(text: string): number {
  let i = 0;
  while (i < text.length && text.charCodeAt(i) === 32 /* ' ' */) i += 1;
  return i;
}

function isSpacesOrTabsFrom(text: string, start: number): boolean {
  for (let i = start; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch !== 32 && ch !== 9 && ch !== 13) return false;
  }
  return true;
}

function isFrontmatterOpenLine(text: string): boolean {
  const start = text.length > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  return (
    text.length - start >= 3 &&
    text.charCodeAt(start) === 45 &&
    text.charCodeAt(start + 1) === 45 &&
    text.charCodeAt(start + 2) === 45 &&
    isSpacesOrTabsFrom(text, start + 3)
  );
}

function matchFrontmatterCloseLine(text: string): string | null {
  if (text.length < 3 || !isSpacesOrTabsFrom(text, 3)) return null;
  const c0 = text.charCodeAt(0);
  if (c0 === text.charCodeAt(1) && c0 === text.charCodeAt(2)) {
    if (c0 === 45) return '---';
    if (c0 === 46) return '...';
  }
  return null;
}

interface ParsedFenceOpen {
  indent: string;
  char: '`' | '~';
  fenceStr: string;
  info: string;
  lang: string;
  infoRest: string;
}

function parseFenceOpenFast(text: string): ParsedFenceOpen | null {
  const indentLen = countLeadingSpaces(text);
  if (indentLen > 3 || indentLen + 3 > text.length) return null;
  const firstCode = text.charCodeAt(indentLen);
  if (firstCode !== 96 /* ` */ && firstCode !== 126 /* ~ */) return null;
  let end = indentLen;
  while (end < text.length && text.charCodeAt(end) === firstCode) end += 1;
  if (end - indentLen < 3) return null;
  const char = firstCode === 96 ? '`' : '~';
  const info = text.slice(end).trim();
  if (char === '`' && info.indexOf('`') !== -1) return null;

  let lang = info;
  let infoRest = '';
  for (let i = 0; i < info.length; i++) {
    const ch = info.charCodeAt(i);
    if (ch === 32 || ch === 9) {
      lang = info.slice(0, i);
      infoRest = info.slice(i + 1).trim();
      break;
    }
  }
  return {
    indent: text.slice(0, indentLen),
    char,
    fenceStr: text.slice(indentLen, end),
    info,
    lang,
    infoRest,
  };
}

function isFenceCloseFast(
  text: string,
  fenceChar: '`' | '~',
  minLen: number
): boolean {
  const indentLen = countLeadingSpaces(text);
  if (indentLen > 3 || indentLen + minLen > text.length) return false;
  const targetCode = fenceChar === '`' ? 96 : 126;
  let end = indentLen;
  while (end < text.length && text.charCodeAt(end) === targetCode) end += 1;
  return end - indentLen >= minLen && isSpacesOrTabsFrom(text, end);
}

function isHtmlRenderInfo(info: string): boolean {
  return /^html[ \t]+render(?:[ \t]|$)/i.test(info);
}

function looksLikeTopLevelHtmlTag(text: string, allowClosing = true): boolean {
  const indentLen = countLeadingSpaces(text);
  if (indentLen > 3 || indentLen + 2 >= text.length || text.charCodeAt(indentLen) !== 60) {
    return false;
  }
  let nameStart = indentLen + 1;
  if (allowClosing && text.charCodeAt(nameStart) === 47 /* / */) {
    nameStart += 1;
    if (nameStart >= text.length) return false;
  }
  let end = nameStart;
  while (end < text.length) {
    const ch = text.charCodeAt(end);
    if (
      !(
        (ch >= 65 && ch <= 90) ||
        (ch >= 97 && ch <= 122) ||
        (ch >= 48 && ch <= 57) ||
        ch === 45 ||
        ch === 58
      )
    ) {
      break;
    }
    end += 1;
  }
  if (end === nameStart) return false;
  if (end < text.length) {
    const nextCh = text.charCodeAt(end);
    if (nextCh !== 32 && nextCh !== 9 && nextCh !== 47 && nextCh !== 62) {
      return false;
    }
  }
  return HTML_BLOCK_OPEN_TAGS.has(text.slice(nameStart, end).toLowerCase());
}

/**
 * O(line.length) check for whether a line could be a GFM table delimiter row
 * (e.g. `| --- | :---: | ---: |`).
 */
function isTableDelimiterLineFast(text: string): boolean {
  let hasPipe = false;
  let hasDash = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 124 /* | */) hasPipe = true;
    else if (ch === 45 /* - */) hasDash = true;
    else if (ch !== 32 && ch !== 9 && ch !== 58 && ch !== 13) return false;
  }
  return hasPipe && hasDash;
}

function hasUnescapedPipe(text: string): boolean {
  if (text.indexOf('|') === -1) return false;
  const findCloseTick = text.indexOf('`') !== -1 ? createBacktickCloseFinder(text) : null;
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 96 /* ` */ && findCloseTick && !hasOddLeadingBackslashes(text, i)) {
      let run = 0;
      while (i + run < text.length && text.charCodeAt(i + run) === 96) run += 1;
      const closeIdx = findCloseTick(i + run, run);
      i = closeIdx !== -1 ? closeIdx + run : i + run;
      continue;
    }
    if (ch === 124 /* | */ && !hasOddLeadingBackslashes(text, i)) return true;
    i += 1;
  }
  return false;
}

function isAtxHeadingLine(text: string, indentLen: number): boolean {
  if (indentLen > 3 || indentLen >= text.length) return false;
  let i = indentLen;
  while (i < text.length && i < indentLen + 6 && text.charCodeAt(i) === 35 /* # */) {
    i += 1;
  }
  if (i === indentLen) return false;
  if (i === text.length) return true;
  const after = text.charCodeAt(i);
  return after === 32 || after === 9 || after === 13;
}

function isListItemLine(text: string, indentLen: number): boolean {
  if (indentLen > 3 || indentLen >= text.length) return false;
  const ch = text.charCodeAt(indentLen);
  if (ch === 45 /* - */ || ch === 42 /* * */ || ch === 43 /* + */) {
    if (indentLen + 1 === text.length) return true;
    const next = text.charCodeAt(indentLen + 1);
    return next === 32 || next === 9 || next === 13;
  }
  if (ch >= 48 && ch <= 57) {
    let i = indentLen;
    while (
      i < text.length &&
      i < indentLen + 9 &&
      text.charCodeAt(i) >= 48 &&
      text.charCodeAt(i) <= 57
    ) {
      i += 1;
    }
    if (i < text.length && (text.charCodeAt(i) === 46 || text.charCodeAt(i) === 41)) {
      if (i + 1 === text.length) return true;
      const next = text.charCodeAt(i + 1);
      return next === 32 || next === 9 || next === 13;
    }
  }
  return false;
}

function isBlockquoteLine(text: string, indentLen: number): boolean {
  return indentLen <= 3 && indentLen < text.length && text.charCodeAt(indentLen) === 62 /* > */;
}

function isDisplayMathDelimiterLine(text: string): boolean {
  return text.trim() === '$$';
}

function isGfmTableRowLine(text: string): boolean {
  if (text.trim().length === 0 || !hasUnescapedPipe(text)) return false;
  const indentLen = countLeadingSpaces(text);
  return !(
    isAtxHeadingLine(text, indentLen) ||
    isListItemLine(text, indentLen) ||
    isBlockquoteLine(text, indentLen) ||
    parseFenceOpenFast(text) !== null ||
    isDisplayMathDelimiterLine(text) ||
    looksLikeTopLevelHtmlTag(text, false)
  );
}

function extractSingleLineDisplayMath(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 5 || !trimmed.startsWith('$$') || !trimmed.endsWith('$$')) {
    return null;
  }
  const inner = trimmed.slice(2, -2).trim();
  return inner.length > 0 && !inner.includes('$$') ? inner : null;
}

interface ParsedStandaloneMediaLine {
  mediaKind: 'video' | 'audio' | 'pdf';
  src: string;
  altOrAlias: string;
  heading: string;
  isWikilink: boolean;
}

function parseStandaloneMediaLine(text: string): ParsedStandaloneMediaLine | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('![')) return null;

  if (trimmed.startsWith('![[') && trimmed.endsWith(']]')) {
    const links = findWikilinksInLine(trimmed);
    if (links.length !== 1) return null;
    const wl = links[0];
    if (!wl.isEmbed || wl.from !== 0 || wl.to !== trimmed.length || !wl.target) return null;
    const kind = classifyMediaKind(wl.target);
    if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') return null;
    return {
      mediaKind: kind,
      src: wl.target,
      altOrAlias: wl.alias,
      heading: wl.heading,
      isWikilink: true,
    };
  }

  if (!trimmed.endsWith(')')) return null;
  const parsed = parseBracketedMarkdownLink(trimmed, 1, true);
  if (!parsed || parsed.closeParen !== trimmed.length - 1) return null;
  const target = parseMarkdownLinkTarget(parsed.rawTarget, true);
  if (!target?.href) return null;
  const kind = classifyMediaKind(target.href);
  if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') return null;
  return {
    mediaKind: kind,
    src: target.href,
    altOrAlias: parsed.label,
    heading: '',
    isWikilink: false,
  };
}

function resolveFencedHtmlBlockRange(
  doc: Text,
  slice: HtmlBlockSlice
): { from: number; to: number } {
  const totalLines = doc.lines;
  let openLineNum = Math.max(1, Math.min(totalLines, slice.startLine));
  let closeLineNum = Math.max(openLineNum, Math.min(totalLines, slice.endLine));

  const tryExpandClose = (fence: ParsedFenceOpen, candidateLine: number) => {
    if (
      candidateLine <= totalLines &&
      isFenceCloseFast(doc.line(candidateLine).text, fence.char, fence.fenceStr.length)
    ) {
      closeLineNum = candidateLine;
    }
  };

  if (slice.startLine > 1) {
    const prevFence = parseFenceOpenFast(doc.line(slice.startLine - 1).text);
    if (prevFence && isHtmlRenderInfo(prevFence.info)) {
      openLineNum = slice.startLine - 1;
      tryExpandClose(prevFence, slice.endLine + 1);
      return { from: doc.line(openLineNum).from, to: doc.line(closeLineNum).to };
    }
  }

  const openFence = parseFenceOpenFast(doc.line(openLineNum).text);
  if (openFence && isHtmlRenderInfo(openFence.info)) {
    tryExpandClose(openFence, openLineNum + 1);
  }
  return { from: doc.line(openLineNum).from, to: doc.line(closeLineNum).to };
}

function rangesOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  return aFrom <= bTo && aTo >= bFrom;
}

const scanDocumentBlocksCache = new WeakMap<Text, BlockDescriptor[]>();

function scanNonHtmlBlocks(doc: Text): {
  nonHtmlBlocks: BlockDescriptor[];
  hasPotentialHtmlBlock: boolean;
} {
  const totalLines = doc.lines;
  if (totalLines === 0 || doc.length === 0) {
    return { nonHtmlBlocks: [], hasPotentialHtmlBlock: false };
  }

  const nonHtmlBlocks: BlockDescriptor[] = [];
  let hasPotentialHtmlBlock = false;
  let lineNum = 1;

  // 1. Leading YAML frontmatter at line 1
  if (totalLines >= 2 && isFrontmatterOpenLine(doc.line(1).text)) {
    for (let j = 2; j <= totalLines; j++) {
      const closeDelim = matchFrontmatterCloseLine(doc.line(j).text);
      if (closeDelim !== null) {
        const startLineObj = doc.line(1);
        const endLineObj = doc.line(j);
        const yamlBody =
          j > 2 ? doc.sliceString(doc.line(2).from, doc.line(j - 1).to) : '';
        nonHtmlBlocks.push({
          kind: 'frontmatter',
          key: 'frontmatter:1',
          from: startLineObj.from,
          to: endLineObj.to,
          startLine: 1,
          endLine: j,
          rawText: doc.sliceString(startLineObj.from, endLineObj.to),
          yamlBody,
          closingDelimiter: closeDelim,
        });
        lineNum = j + 1;
        break;
      }
    }
  }

  // 2. Single-pass scan for fences, $$ math, tables, media embeds, and HTML hints
  while (lineNum <= totalLines) {
    const line = doc.line(lineNum);
    const text = line.text;

    const fence = parseFenceOpenFast(text);
    if (fence) {
      let closeLineNum = totalLines;
      let hasClosingFence = false;
      for (let j = lineNum + 1; j <= totalLines; j++) {
        if (isFenceCloseFast(doc.line(j).text, fence.char, fence.fenceStr.length)) {
          closeLineNum = j;
          hasClosingFence = true;
          break;
        }
      }

      if (isHtmlRenderInfo(fence.info)) {
        hasPotentialHtmlBlock = true;
        lineNum = closeLineNum + 1;
        continue;
      }

      const endLineObj = doc.line(closeLineNum);
      const bodyStartLine = lineNum + 1;
      const bodyEndLine = hasClosingFence ? closeLineNum - 1 : closeLineNum;
      const codeBody =
        bodyStartLine <= bodyEndLine
          ? doc.sliceString(doc.line(bodyStartLine).from, doc.line(bodyEndLine).to)
          : '';
      const langLower = fence.lang.toLowerCase();

      if (langLower === 'mermaid') {
        nonHtmlBlocks.push({
          kind: 'diagram',
          diagramKind: 'mermaid',
          key: `mermaid:${lineNum}`,
          from: line.from,
          to: endLineObj.to,
          startLine: lineNum,
          endLine: closeLineNum,
          code: codeBody,
          rawLabel: 'Mermaid 源码',
        });
      } else if (MATH_FENCE_LANGS.has(langLower)) {
        nonHtmlBlocks.push({
          kind: 'diagram',
          diagramKind: 'math',
          key: `math-fence:${lineNum}`,
          from: line.from,
          to: endLineObj.to,
          startLine: lineNum,
          endLine: closeLineNum,
          code: codeBody.trim(),
          rawLabel: '公式源码',
        });
      } else {
        const richKind: 'diff' | 'dataview' | 'dataviewjs' | undefined =
          langLower === 'diff' || langLower === 'patch'
            ? 'diff'
            : langLower === 'dataview'
              ? 'dataview'
              : langLower === 'dataviewjs'
                ? 'dataviewjs'
                : undefined;
        nonHtmlBlocks.push({
          kind: 'code',
          key: `code:${lineNum}`,
          from: line.from,
          to: endLineObj.to,
          startLine: lineNum,
          endLine: closeLineNum,
          openLineFrom: line.from,
          openLineTo: line.to,
          openIndent: fence.indent,
          fenceStr: fence.fenceStr,
          lang: fence.lang,
          infoRest: fence.infoRest,
          codeBody,
          ...(richKind ? { richKind } : {}),
        });
      }
      lineNum = closeLineNum + 1;
      continue;
    }

    if (!hasPotentialHtmlBlock && looksLikeTopLevelHtmlTag(text, false)) {
      hasPotentialHtmlBlock = true;
    }

    // Display math $$...$$ (multi-line or single-line)
    if (isDisplayMathDelimiterLine(text)) {
      let closeLineNum = -1;
      for (let j = lineNum + 1; j <= totalLines; j++) {
        if (isDisplayMathDelimiterLine(doc.line(j).text)) {
          closeLineNum = j;
          break;
        }
      }
      if (closeLineNum !== -1) {
        const endLineObj = doc.line(closeLineNum);
        const mathBody =
          closeLineNum > lineNum + 1
            ? doc.sliceString(doc.line(lineNum + 1).from, doc.line(closeLineNum - 1).to)
            : '';
        nonHtmlBlocks.push({
          kind: 'diagram',
          diagramKind: 'math',
          key: `math:${lineNum}`,
          from: line.from,
          to: endLineObj.to,
          startLine: lineNum,
          endLine: closeLineNum,
          code: mathBody.trim(),
          rawLabel: '公式源码',
        });
        lineNum = closeLineNum + 1;
        continue;
      }
    } else if (text.indexOf('$$') !== -1) {
      const singleMath = extractSingleLineDisplayMath(text);
      if (singleMath !== null) {
        nonHtmlBlocks.push({
          kind: 'diagram',
          diagramKind: 'math',
          key: `math:${lineNum}`,
          from: line.from,
          to: line.to,
          startLine: lineNum,
          endLine: lineNum,
          code: singleMath,
          rawLabel: '公式源码',
        });
        lineNum += 1;
        continue;
      }
    }

    // GFM pipe table
    if (
      lineNum + 1 <= totalLines &&
      isGfmTableRowLine(text) &&
      isTableDelimiterLineFast(doc.line(lineNum + 1).text)
    ) {
      let tableEndLine = lineNum + 1;
      while (tableEndLine + 1 <= totalLines && isGfmTableRowLine(doc.line(tableEndLine + 1).text)) {
        tableEndLine += 1;
      }
      const endLineObj = doc.line(tableEndLine);
      const rawText = doc.sliceString(line.from, endLineObj.to);
      const parsed = parseGfmTable(rawText);
      if (parsed) {
        nonHtmlBlocks.push({
          kind: 'table',
          key: `table:${lineNum}`,
          from: line.from,
          to: endLineObj.to,
          startLine: lineNum,
          endLine: tableEndLine,
          rawText,
          table: parsed,
        });
        lineNum = tableEndLine + 1;
        continue;
      }
    }

    // Standalone multimedia embed line (video / audio / pdf)
    if (text.indexOf('![') !== -1) {
      const mediaLine = parseStandaloneMediaLine(text);
      if (mediaLine) {
        nonHtmlBlocks.push({
          kind: 'media',
          mediaKind: mediaLine.mediaKind,
          key: `media:${lineNum}`,
          from: line.from,
          to: line.to,
          startLine: lineNum,
          endLine: lineNum,
          rawText: text,
          src: mediaLine.src,
          altOrAlias: mediaLine.altOrAlias,
          heading: mediaLine.heading,
          isWikilink: mediaLine.isWikilink,
        });
        lineNum += 1;
        continue;
      }
    }

    lineNum += 1;
  }

  return { nonHtmlBlocks, hasPotentialHtmlBlock };
}

function mergeNonHtmlAndHtmlBlocks(
  nonHtmlBlocks: readonly BlockDescriptor[],
  htmlBlocks: readonly HtmlBlockDescriptor[]
): BlockDescriptor[] {
  if (htmlBlocks.length === 0) return nonHtmlBlocks as BlockDescriptor[];
  const merged: BlockDescriptor[] = [];
  for (const block of nonHtmlBlocks) {
    if (!htmlBlocks.some((h) => rangesOverlap(block.from, block.to, h.from, h.to))) {
      merged.push(block);
    }
  }
  merged.push(...htmlBlocks);
  merged.sort((a, b) => a.from - b.from || a.to - b.to);
  return merged;
}

function scanDocumentBlocksUncached(doc: Text): BlockDescriptor[] {
  if (doc.lines === 0 || doc.length === 0) return [];
  const { nonHtmlBlocks, hasPotentialHtmlBlock } = scanNonHtmlBlocks(doc);
  if (!hasPotentialHtmlBlock) return nonHtmlBlocks;

  const source = doc.toString();
  const segments = segmentMarkdownDocument(source);
  const htmlBlocks: HtmlBlockDescriptor[] = [];
  const sourceLen = source.length;
  let cursorChar = 0;
  let cursorByte = 0;

  const mapByteOffsetToChar = (targetByte: number): number => {
    if (targetByte <= 0 || sourceLen === 0) return 0;
    if (targetByte < cursorByte) {
      cursorChar = 0;
      cursorByte = 0;
    }
    while (cursorChar < sourceLen) {
      if (cursorByte >= targetByte) return cursorChar;
      const code = source.charCodeAt(cursorChar);
      let charBytes = 3;
      let codeUnits = 1;
      if (code < 0x80) {
        charBytes = 1;
      } else if (code < 0x800) {
        charBytes = 2;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        cursorChar + 1 < sourceLen &&
        source.charCodeAt(cursorChar + 1) >= 0xdc00 &&
        source.charCodeAt(cursorChar + 1) <= 0xdfff
      ) {
        charBytes = 4;
        codeUnits = 2;
      }
      if (cursorByte + charBytes > targetByte) return cursorChar;
      cursorByte += charBytes;
      cursorChar += codeUnits;
    }
    return sourceLen;
  };

  for (const seg of segments) {
    if (seg.kind !== 'html') continue;
    const { slice } = seg;
    const range = slice.isFencedRender
      ? resolveFencedHtmlBlockRange(doc, slice)
      : (() => {
          const from = clampPos(mapByteOffsetToChar(slice.fileStartByte), doc.length);
          const to = Math.max(from, clampPos(mapByteOffsetToChar(slice.fileEndByte), doc.length));
          return { from, to };
        })();
    if (range.to > range.from) {
      htmlBlocks.push({
        kind: 'html',
        key: `html:${slice.blockId}:${slice.startLine}`,
        from: range.from,
        to: range.to,
        slice,
      });
    }
  }
  return mergeNonHtmlAndHtmlBlocks(nonHtmlBlocks, htmlBlocks);
}

export function scanDocumentBlocks(doc: Text): BlockDescriptor[] {
  const cached = scanDocumentBlocksCache.get(doc);
  if (cached) return cached;
  const result = scanDocumentBlocksUncached(doc);
  scanDocumentBlocksCache.set(doc, result);
  return result;
}

function computeSelectionOverlapMask(
  blocks: readonly BlockDescriptor[],
  selection: EditorSelection
): string {
  let mask = '';
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (
      (b.kind === 'frontmatter' ||
        b.kind === 'diagram' ||
        b.kind === 'media' ||
        (b.kind === 'code' && b.richKind !== undefined)) &&
      selectionOverlaps(selection, b.from, b.to)
    ) {
      mask += `${b.key}|`;
    }
  }
  return mask;
}

function getDocLineEnding(state: EditorState): '\n' | '\r\n' {
  return state.lineBreak === '\r\n' ? '\r\n' : '\n';
}

// ---------------------------------------------------------------------------
// Widget 0: RawPreviewBarWidget (shown above raw lines when in rawOverrideKeys)
// ---------------------------------------------------------------------------

class RawPreviewBarWidget extends WidgetType {
  private readonly locale: ResolvedLocale = getResolvedLocale();

  constructor(
    private readonly blockKey: string,
    private readonly label: string,
    private readonly from: number,
    private readonly to: number
  ) {
    super();
  }

  get estimatedHeight(): number {
    return 48;
  }

  eq(other: RawPreviewBarWidget): boolean {
    return this.label === other.label && this.locale === other.locale;
  }

  toDOM(view: EditorView): HTMLElement {
    const bar = el('div', 'beread-lp-raw-bar');
    const inner = el('div', 'beread-lp-raw-bar-inner');
    const title = el('span', 'beread-lp-raw-bar-label', this.label);

    const btn = createActionButton(
      'beread-lp-raw-preview-btn',
      t('预览', 'Preview'),
      () => {
        const docLen = view.state.doc.length;
        let domPos: number | null = null;
        try {
          const pos = view.posAtDOM(bar);
          if (pos >= 0 && pos <= docLen) domPos = pos;
        } catch {
          // Fallback when bar is detached
        }
        let liveFrom = clampPos(this.from, docLen);
        let liveTo = Math.max(liveFrom, clampPos(this.to, docLen));
        let liveKey = this.blockKey;
        if (domPos !== null) {
          const blocks = view.state.facet(blockWidgetsBlocksFacet);
          let matched: BlockDescriptor | null = null;
          for (const b of blocks) {
            if (b.kind !== 'frontmatter' && b.kind !== 'table' && b.kind !== 'diagram') continue;
            if (b.from === domPos) {
              matched = b;
              break;
            }
            if (domPos >= b.from && domPos <= b.to && matched === null) matched = b;
          }
          if (matched) {
            liveFrom = clampPos(matched.from, docLen);
            liveTo = Math.max(liveFrom, clampPos(matched.to, docLen));
            liveKey = matched.key;
          } else {
            liveFrom = domPos;
            liveTo = Math.max(liveFrom, clampPos(domPos + Math.max(0, this.to - this.from), docLen));
          }
        }
        const needsCursorExit = selectionOverlaps(view.state.selection, liveFrom, liveTo);
        if (needsCursorExit) {
          const exitPos = liveTo < docLen ? liveTo + 1 : liveFrom > 0 ? liveFrom - 1 : liveTo;
          view.dispatch({
            selection: EditorSelection.cursor(exitPos),
            effects: toggleRawBlockEffect.of(liveKey),
          });
        } else {
          view.dispatch({ effects: toggleRawBlockEffect.of(liveKey) });
        }
      },
      { preventMouseDown: true }
    );

    inner.append(title, btn);
    bar.appendChild(inner);
    return bar;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 1: CollapsedFrontmatterPillWidget (Scheme A 1-line YAML pill)
// ---------------------------------------------------------------------------

function formatFrontmatterPillSummary(keys: readonly string[]): string {
  if (keys.length === 0) return t('空', 'Empty');
  return keys.length <= 3
    ? keys.join(', ')
    : t('{keys} 等 {count} 项', '{keys} ({count} properties)', {
        keys: keys.slice(0, 3).join(', '),
        count: keys.length,
      });
}

class CollapsedFrontmatterPillWidget extends WidgetType {
  private readonly locale: ResolvedLocale = getResolvedLocale();

  constructor(
    private readonly summaryText: string,
    private readonly targetCursorPos: number
  ) {
    super();
  }

  get estimatedHeight(): number {
    return 30;
  }

  eq(other: CollapsedFrontmatterPillWidget): boolean {
    return (
      this.summaryText === other.summaryText &&
      this.targetCursorPos === other.targetCursorPos &&
      this.locale === other.locale
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('div', 'beread-lp-fm-pill-wrap');
    const pill = el('div', 'beread-lp-fm-pill', undefined, {
      role: 'button',
      'aria-label': t('展开 YAML 元数据', 'Expand YAML Frontmatter'),
    });
    pill.tabIndex = 0;
    pill.append(
      el('span', 'beread-lp-fm-pill-badge', 'YAML'),
      el('span', 'beread-lp-fm-pill-summary', this.summaryText)
    );

    const expandToRaw = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({
        selection: EditorSelection.cursor(clampPos(this.targetCursorPos, view.state.doc.length)),
        scrollIntoView: true,
      });
      view.focus();
    };
    pill.addEventListener('mousedown', expandToRaw);
    pill.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (pill.isConnected) expandToRaw(event);
    });
    pill.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') expandToRaw(event);
    });

    wrap.appendChild(pill);
    observeWidgetResize(wrap, view);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 2: HtmlBlockWidget (React <HtmlBlockElement> with Shadow DOM reuse)
// ---------------------------------------------------------------------------

function hashStringFnv1a(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch ^ (i & 0xff)), 0x01000193);
  }
  return `${text.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

interface HtmlBlockDomState {
  root: Root;
  view: EditorView;
  config: BlockWidgetsConfig;
  slice: HtmlBlockSlice;
  renderedFileStartByte: number;
  blockFrom: number;
  blockTo: number;
}

const htmlBlockDomStates = new WeakMap<HTMLElement, HtmlBlockDomState>();

function mergeLiveHtmlSlice(
  base: HtmlBlockSlice,
  live: HtmlBlockDescriptor | null
): HtmlBlockSlice {
  return live
    ? {
        ...base,
        fileStartByte: live.slice.fileStartByte,
        fileEndByte: live.slice.fileEndByte,
        startLine: live.slice.startLine,
        endLine: live.slice.endLine,
      }
    : base;
}

class HtmlBlockWidget extends WidgetType {
  private readonly filePath: string;
  private readonly colorMode: RichMediaColorMode;
  private readonly contentHash: string;
  private readonly fallbackHeight: number;

  constructor(
    private slice: HtmlBlockSlice,
    private readonly config: BlockWidgetsConfig,
    private blockFrom = 0,
    private blockTo = 0
  ) {
    super();
    this.filePath = config.getFilePath();
    this.colorMode = config.getColorMode();
    this.contentHash = hashStringFnv1a(slice.rawHtml);
    this.fallbackHeight = estimateHtmlBlockHeight(slice.rawHtml);
  }

  private get heightCacheKey(): string {
    return `html:${this.filePath}:${this.contentHash}`;
  }

  get estimatedHeight(): number {
    return getCachedWidgetHeight(this.heightCacheKey, this.fallbackHeight);
  }

  eq(other: HtmlBlockWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.colorMode === other.colorMode &&
      this.config.bridgeCss === other.config.bridgeCss &&
      this.config.resolveAssetUrl === other.config.resolveAssetUrl &&
      Boolean(this.slice.isFencedRender) === Boolean(other.slice.isFencedRender) &&
      this.contentHash === other.contentHash &&
      this.slice.rawHtml === other.slice.rawHtml
    );
  }

  private renderIntoRoot(state: HtmlBlockDomState, wrapper: HTMLElement): void {
    const liveAtRender = findLiveBlockAtDom(state.view, wrapper, 'html');
    const effectiveSlice = mergeLiveHtmlSlice(state.slice, liveAtRender);
    state.slice = effectiveSlice;
    state.renderedFileStartByte = effectiveSlice.fileStartByte;
    if (liveAtRender) {
      state.blockFrom = liveAtRender.from;
      state.blockTo = liveAtRender.to;
    }

    const block = React.createElement(HtmlBlockElement, {
      slice: effectiveSlice,
      filePath: this.filePath,
      bridgeCss: state.config.bridgeCss,
      editable: true,
      resolveAssetUrl: state.config.resolveAssetUrl,
      onCommitTextEdit: (patch: SurgicalPatchRequest, label: string) => {
        const liveBlock = findLiveBlockAtDom(state.view, wrapper, 'html');
        const delta =
          (liveBlock ? liveBlock.slice.fileStartByte : state.slice.fileStartByte) -
          state.renderedFileStartByte;
        const adjustedPatch: SurgicalPatchRequest =
          delta === 0
            ? patch
            : {
                ...patch,
                startByte: Math.max(0, patch.startByte + delta),
                endByte: Math.max(0, patch.endByte + delta),
              };
        return state.config.onCommitHtmlBlockPatch(adjustedPatch, label);
      },
      onAskAiForBlock: (sliceFromChild: HtmlBlockSlice, focusedNodeText?: string | null) => {
        const liveBlock = findLiveBlockAtDom(state.view, wrapper, 'html');
        state.config.onAskAiForHtmlBlock(
          mergeLiveHtmlSlice(sliceFromChild, liveBlock),
          focusedNodeText
        );
      },
      onExitBlock: (direction: 'before' | 'after' | 'escape') => {
        const liveBlock = findLiveBlockAtDom(state.view, wrapper, 'html');
        exitBlockToEditor(
          state.view,
          liveBlock ? liveBlock.from : state.blockFrom,
          liveBlock ? liveBlock.to : state.blockTo,
          direction
        );
      },
      onOpenLink: state.config.onOpenLink,
      onContentMounted: () => {
        const cacheKey = this.heightCacheKey;
        const heldHeight = parseFloat(wrapper.style.minHeight) || 0;
        wrapper.style.minHeight = '';
        delete wrapper.dataset.heightPending;
        if (!wrapper.isConnected) return;
        const rectHeight = wrapper.getBoundingClientRect().height;
        if (rectHeight > 0) {
          const prevCached = measuredWidgetHeights.get(cacheKey);
          cacheMeasuredWidgetHeight(cacheKey, rectHeight);
          const baseline = prevCached ?? heldHeight;
          if (Math.abs(rectHeight - baseline) > 1) {
            scheduleWidgetMeasure(state.view);
          }
        }
      },
    });
    state.root.render(block);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = el('div', 'beread-lp-html-block');
    wrapper.dataset.blockId = this.slice.blockId;
    if (!holdMeasuredHeight(wrapper, this.heightCacheKey)) {
      wrapper.style.minHeight = `${this.estimatedHeight}px`;
    }
    wrapper.dataset.heightPending = 'true';

    const state: HtmlBlockDomState = {
      root: createRoot(wrapper),
      view,
      config: this.config,
      slice: this.slice,
      renderedFileStartByte: this.slice.fileStartByte,
      blockFrom: this.blockFrom,
      blockTo: this.blockTo,
    };
    htmlBlockDomStates.set(wrapper, state);
    this.renderIntoRoot(state, wrapper);
    observeWidgetResize(wrapper, view, this.heightCacheKey);
    return wrapper;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = htmlBlockDomStates.get(dom);
    if (!state || state.slice.blockId !== this.slice.blockId) return false;
    state.view = view;
    state.config = this.config;
    state.slice = this.slice;
    state.blockFrom = this.blockFrom;
    state.blockTo = this.blockTo;
    dom.dataset.blockId = this.slice.blockId;
    observedElementCacheKeys.set(dom, this.heightCacheKey);
    this.renderIntoRoot(state, dom);
    return true;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
    const state = htmlBlockDomStates.get(dom);
    if (state) {
      htmlBlockDomStates.delete(dom);
      const { root } = state;
      queueMicrotask(() => root.unmount());
    }
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 3: TableBlockWidget (interactive GFM pipe table)
// ---------------------------------------------------------------------------

interface TableWidgetController {
  block: TableBlockDescriptor;
  locale: ResolvedLocale;
  frameEl: HTMLDivElement;
  scrollEl: HTMLDivElement;
  tableEl: HTMLTableElement;
  view: EditorView;
  onOpenLink: (href: string) => void;
  resolveAssetUrl: (src: string) => string;
  pendingFocus: { row: number; col: number } | null;
  /** True while a cell commit is dispatching, so its own change is not taken for an external one. */
  committing: boolean;
  disposeSmartTable: (() => void) | null;
  caretController: NormalizedContentEditableCaretController;
  disposeMouseDownGuard: () => void;
  lastSmartTableWidth: number;
  destroyed: boolean;
  reattachSmartTable: (availableWidth?: number) => void;
  scheduleMeasureSmartTable: (currentView: EditorView) => void;
  renderTable: (view: EditorView) => void;
}

const viewTableContentWidths = new WeakMap<EditorView, number>();

function measureViewContentInnerWidth(view: EditorView): number {
  const contentEl = view.contentDOM;
  const rawWidth =
    contentEl.clientWidth || Math.round(contentEl.getBoundingClientRect().width);
  if (rawWidth <= 0) return 0;
  if (typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(contentEl);
    const inner = Math.round(
      rawWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)
    );
    if (inner > 0) return inner;
  }
  return Math.round(rawWidth);
}

function measureTableFrameWidth(
  view: EditorView,
  frameEl: HTMLElement,
  scrollEl: HTMLElement
): number {
  const localWidth =
    scrollEl.clientWidth ||
    frameEl.clientWidth ||
    Math.round(scrollEl.getBoundingClientRect().width) ||
    Math.round(frameEl.getBoundingClientRect().width);
  return localWidth > 0 ? Math.round(localWidth) : measureViewContentInnerWidth(view);
}

function collapseSelectionToEnd(target: HTMLElement): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(target);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function isCaretAtCellVerticalBoundary(
  cellEl: HTMLElement,
  edge: 'top' | 'bottom'
): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0) return true;
  if (!sel.isCollapsed) return false;
  const range = sel.getRangeAt(0);
  if (!cellEl.contains(range.startContainer)) return true;

  const cellRect = cellEl.getBoundingClientRect();
  if (cellRect.height <= 0) {
    if (!cellEl.querySelector('br, div, p')) return true;
    try {
      const probe = document.createRange();
      if (edge === 'top') {
        probe.setStart(cellEl, 0);
        probe.setEnd(range.startContainer, range.startOffset);
      } else {
        probe.setStart(range.endContainer, range.endOffset);
        probe.setEnd(cellEl, cellEl.childNodes.length);
      }
      return probe.cloneContents().querySelector('br, div, p') === null;
    } catch {
      return true;
    }
  }
  const rects = range.getClientRects();
  const caretRect = rects.length > 0 ? rects[0] : range.getBoundingClientRect();
  if (!caretRect || (caretRect.height <= 0 && caretRect.top === 0)) return true;

  let padTop = 0;
  let padBottom = 0;
  if (typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(cellEl);
    padTop = parseFloat(cs.paddingTop) || 0;
    padBottom = parseFloat(cs.paddingBottom) || 0;
  }
  const tolerance = Math.max(8, caretRect.height * 0.65);
  return edge === 'top'
    ? caretRect.top <= cellRect.top + padTop + tolerance
    : caretRect.bottom >= cellRect.bottom - padBottom - tolerance;
}

interface TableCellMeta {
  rowIdx: number;
  colIdx: number;
  cancelled: boolean;
  renderedText: string | undefined;
  /** Cell value the current edit started from; detects external changes to the same cell. */
  entryValue?: string;
}

interface TableCellDraft {
  rowIdx: number;
  colIdx: number;
  text: string;
  /** Cell value the draft started from. */
  entryValue: string;
}

/** Column of `next` that holds column `col` of `prev`, or null when it was removed or is ambiguous. */
function mapTableColumn(prev: string[], next: string[], col: number): number | null {
  const name = prev[col];
  if (prev.length === next.length && next[col] === name) return col;
  const matches = next.flatMap((header, c) => (header === name ? [c] : []));
  if (matches.length === 1 && prev.filter((header) => header === name).length === 1) return matches[0];
  // Renamed in place.
  return matches.length === 0 && prev.length === next.length && !prev.includes(next[col]) ? col : null;
}

/** Cell that holds the draft after the table changed, or null when it cannot be told for certain. */
function locateDraftCell(
  prev: ParsedGfmTable,
  next: ParsedGfmTable,
  { rowIdx, colIdx }: TableCellDraft
): { row: number; col: number } | null {
  const colMap = prev.headers.map((_, c) => mapTableColumn(prev.headers, next.headers, c));
  const col = colMap[colIdx] ?? null;
  if (col === null) return null;
  if (rowIdx === -1) return { row: -1, col };

  // Compare rows over the columns both tables share.
  const shared = colMap.flatMap((nextCol, prevCol) => (nextCol === null ? [] : [{ prevCol, nextCol }]));
  const prevRows = prev.rows.map((row) => shared.map((c) => row[c.prevCol] ?? ''));
  const nextRows = next.rows.map((row) => shared.map((c) => row[c.nextCol] ?? ''));
  const prevKeys = prevRows.map((row) => JSON.stringify(row));
  const nextKeys = nextRows.map((row) => JSON.stringify(row));
  const key = prevKeys[rowIdx];
  if (key === undefined) return null;
  const indexesOf = (keys: string[], k: string) => keys.flatMap((other, r) => (other === k ? [r] : []));

  const nextSame = indexesOf(nextKeys, key);
  if (nextSame.length > 0) {
    // Identical rows are only told apart by their order, which needs all of them to be still there.
    const prevSame = indexesOf(prevKeys, key);
    return prevSame.length === nextSame.length ? { row: nextSame[prevSame.indexOf(rowIdx)], col } : null;
  }

  // The row itself was changed: look for it among rows that are not an unchanged row of the old table.
  const unmatched = (keys: string[], others: string[]) => {
    const left = new Map<string, number>();
    for (const k of others) left.set(k, (left.get(k) ?? 0) + 1);
    return keys.flatMap((k, r) => {
      const n = left.get(k) ?? 0;
      if (n > 0) left.set(k, n - 1);
      return n > 0 ? [] : [r];
    });
  };
  const prevLeft = unmatched(prevKeys, nextKeys);
  const nextLeft = unmatched(nextKeys, prevKeys);
  if (prevLeft.length > nextLeft.length) return null;
  const score = (p: number, n: number) =>
    prevRows[p].filter((cell, c) => cell !== '' && cell === nextRows[n][c]).length;
  const scores = nextLeft.map((n) => score(rowIdx, n));
  const best = Math.max(...scores);
  if (best === 0 || scores.filter((value) => value === best).length !== 1) return null;
  const row = nextLeft[scores.indexOf(best)];
  return prevLeft.some((p) => p !== rowIdx && score(p, row) >= best) ? null : { row, col };
}

/** Saves a draft that has no cell to return to as a full copy of the document, and tells the user. */
async function preserveOrphanedDraft(path: string, content: string, text: string): Promise<void> {
  let backupPath: string | null = null;
  try {
    backupPath = await saveUnsavedBackup(path, content);
  } catch {
    // Reported below together with the full text.
  }
  useVaultStore.getState().notifyStatus(
    backupPath
      ? t(
          '表格编辑冲突：原单元格已被外部修改，您输入的“{text}”已备份到 {file}',
          'Table edit conflict: the cell was changed externally. Your text "{text}" was backed up to {file}',
          {
            text: text.length > 60 ? `${text.slice(0, 60)}…` : text,
            file: `.beread/snapshots/${backupPath.split('/').pop() ?? ''}`,
          }
        )
      : t(
          '表格编辑冲突：原单元格已被外部修改，且备份失败，您输入的是：{text}',
          'Table edit conflict: the cell was changed externally and the backup failed. Your text: {text}',
          { text }
        )
  );
}

const tableControllers = new WeakMap<HTMLElement, TableWidgetController>();
const tableCellMeta = new WeakMap<HTMLElement, TableCellMeta>();

function getAlignmentMeta(align: string | null): { icon: string; title: string } {
  switch (align) {
    case 'left':
      return { icon: '⇤', title: t('左对齐（点击切换）', 'Align Left (Click to cycle)') };
    case 'center':
      return { icon: '↔', title: t('居中对齐（点击切换）', 'Align Center (Click to cycle)') };
    case 'right':
      return { icon: '⇥', title: t('右对齐（点击切换）', 'Align Right (Click to cycle)') };
    default:
      return { icon: '≡', title: t('默认对齐（点击切换）', 'Default Alignment (Click to cycle)') };
  }
}

function insertPlainTextAtSelection(text: string): void {
  if (typeof document === 'undefined') return;
  try {
    if (document.execCommand('insertText', false, text)) return;
  } catch {
    // Fall through to Range insertion
  }
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isAsciiPunctuation(code: number): boolean {
  return (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

function unescapeMarkdownPunctuation(text: string): string {
  if (!text.includes('\\')) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (
      text.charCodeAt(i) === 92 /* \ */ &&
      i + 1 < text.length &&
      isAsciiPunctuation(text.charCodeAt(i + 1))
    ) {
      out += text[i + 1];
      i += 1;
    } else {
      out += text[i];
    }
  }
  return out;
}

function precomputeBracketCloseMap(text: string): Map<number, number> {
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let j = 0; j < text.length; j++) {
    const c = text.charCodeAt(j);
    if (c === 92 /* \ */ && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (c === 91 /* [ */) {
      stack.push(j);
    } else if (c === 93 /* ] */ && stack.length > 0) {
      map.set(stack.pop()!, j);
    }
  }
  return map;
}

function findBalancedBracketEnd(
  text: string,
  openIdx: number,
  bracketMap?: Map<number, number>
): number {
  if (bracketMap) return bracketMap.get(openIdx) ?? -1;
  let depth = 1;
  for (let j = openIdx + 1; j < text.length; j++) {
    const c = text.charCodeAt(j);
    if (c === 92 /* \ */ && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (c === 91) depth += 1;
    else if (c === 93 && --depth === 0) return j;
  }
  return -1;
}

export function parseBracketedMarkdownLink(
  text: string,
  openBracketIdx: number,
  allowAngleDest = false,
  bracketMap?: Map<number, number>,
  parenCache?: Map<number, number>
): { label: string; rawTarget: string; closeParen: number } | null {
  const closeBracket = findBalancedBracketEnd(text, openBracketIdx, bracketMap);
  if (closeBracket === -1 || text.charCodeAt(closeBracket + 1) !== 40 /* ( */) {
    return null;
  }
  const closeParen = findBalancedParenEnd(text, closeBracket + 1, allowAngleDest, parenCache);
  if (closeParen === -1) return null;
  return {
    label: text.slice(openBracketIdx + 1, closeBracket),
    rawTarget: text.slice(closeBracket + 2, closeParen),
    closeParen,
  };
}

function parseMarkdownTitleToken(raw: string, allowParenTitle = true): string | null {
  if (raw.length < 2) return null;
  const first = raw.charCodeAt(0);
  const last = raw.charCodeAt(raw.length - 1);
  if (
    (first === 34 && last === 34) ||
    (first === 39 && last === 39) ||
    (allowParenTitle && first === 40 && last === 41)
  ) {
    return unescapeMarkdownPunctuation(raw.slice(1, -1));
  }
  return null;
}

export function parseMarkdownLinkTarget(
  rawTarget: string
): { href: string; title?: string };
export function parseMarkdownLinkTarget(
  rawTarget: string,
  strict: true
): { href: string; title?: string } | null;
export function parseMarkdownLinkTarget(
  rawTarget: string,
  strict = false
): { href: string; title?: string } | null {
  const trimmed = rawTarget.trim();
  if (!trimmed) return strict ? null : { href: '' };

  const cleanHref = (raw: string) => (strict ? raw : unescapeMarkdownPunctuation(raw));

  // Angle-bracketed destination: <dest> optional-title
  if (trimmed.startsWith('<')) {
    let endAngle = -1;
    for (let j = 1; j < trimmed.length; j++) {
      const c = trimmed.charCodeAt(j);
      if (!strict && c === 92 && j + 1 < trimmed.length) {
        j += 1;
        continue;
      }
      if (c === 62 /* > */) {
        endAngle = j;
        break;
      }
    }
    if (endAngle === -1) {
      if (strict) return null;
    } else {
      const href = cleanHref(trimmed.slice(1, endAngle).trim());
      const rest = trimmed.slice(endAngle + 1).trim();
      if (strict && !href) return null;
      if (!rest) return { href };
      const title = parseMarkdownTitleToken(rest, !strict);
      return title !== null ? { href, title } : strict ? null : { href };
    }
  }

  // Unbracketed destination followed by optional whitespace + title
  let splitIdx = -1;
  let parenDepth = 0;
  for (let j = 0; j < trimmed.length; j++) {
    const c = trimmed.charCodeAt(j);
    if (c === 92 && j + 1 < trimmed.length) {
      j += 1;
      continue;
    }
    if (strict) {
      if (c === 40) {
        parenDepth += 1;
        continue;
      }
      if (c === 41) {
        if (parenDepth === 0) return null;
        parenDepth -= 1;
        continue;
      }
    }
    if (
      parenDepth === 0 &&
      (strict ? c === 32 || c === 9 : c === 32 || c === 9 || c === 10 || c === 13)
    ) {
      splitIdx = j;
      break;
    }
  }
  if (strict && parenDepth !== 0) return null;

  if (splitIdx !== -1) {
    const head = trimmed.slice(0, splitIdx).trim();
    const rest = trimmed.slice(splitIdx).trim();
    if (strict && !head) return null;
    const title = parseMarkdownTitleToken(rest, !strict);
    if (title !== null) return { href: cleanHref(head), title };
    if (strict) return null;
  }

  return { href: cleanHref(trimmed) };
}

function findInlineDelimClose(
  text: string,
  startIndex: number,
  delim: string,
  requireWordBoundary: boolean,
  findCodeClose: (start: number, tickLen: number) => number
): number {
  const delimLen = delim.length;
  const delimChar = delim.charCodeAt(0);
  let i = startIndex;
  while (i + delimLen <= text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 92 && i + 1 < text.length && isAsciiPunctuation(text.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    if (ch === 96 /* ` */) {
      let run = 0;
      while (i + run < text.length && text.charCodeAt(i + run) === 96) run += 1;
      const closeIdx = findCodeClose(i + run, run);
      i = closeIdx !== -1 ? closeIdx + run : i + run;
      continue;
    }
    if (text.startsWith(delim, i)) {
      if (delimLen === 2 && i + 2 < text.length && text.charCodeAt(i + 2) === delimChar) {
        i += 1;
        continue;
      }
      if (delimLen === 1 && i + 1 < text.length && text.charCodeAt(i + 1) === delimChar) {
        i += 2;
        continue;
      }
      if (
        requireWordBoundary &&
        i + delimLen < text.length &&
        isWordCharCode(text.charCodeAt(i + delimLen))
      ) {
        i += delimLen;
        continue;
      }
      if (i > startIndex) return i;
    }
    i += 1;
  }
  return -1;
}

function createTableLinkElement(
  href: string,
  title: string | undefined,
  onOpenLink: ((href: string) => void) | undefined
): HTMLAnchorElement {
  const safe = Boolean(href && isSafeMarkdownUrl(href, false));
  const a = el(
    'a',
    'beread-lp-table-link',
    undefined,
    safe ? { href, 'data-lp-link': 'true', 'data-lp-href': href } : undefined
  );
  if (title) a.title = title;
  a.addEventListener('mousedown', (e) => {
    if (e.metaKey || e.ctrlKey) stopMouseDown(e);
  });
  a.addEventListener('click', (e) => {
    e.preventDefault();
    if ((e.metaKey || e.ctrlKey) && onOpenLink && safe) {
      e.stopPropagation();
      onOpenLink(href);
    }
  });
  return a;
}

const TABLE_BR_RE = /<br\s*\/?>/iy;
const TABLE_AUTOLINK_RE =
  /<((?:https?:\/\/|mailto:|file:\/\/\/|file:\/\/localhost\/)[^\s<>]+)>/iy;
const TABLE_BARE_URL_RE =
  /https?:\/\/[^\s<>[\]"`\u3000\uff08\uff09\u3010\u3011\u300a\u300b\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]+/iy;

const TABLE_INLINE_DELIMS: ReadonlyArray<{
  delim: string;
  tag: 'strong' | 'del' | 'mark' | 'em';
  wordBoundary: boolean;
}> = [
  { delim: '**', tag: 'strong', wordBoundary: false },
  { delim: '__', tag: 'strong', wordBoundary: true },
  { delim: '~~', tag: 'del', wordBoundary: false },
  { delim: '==', tag: 'mark', wordBoundary: false },
  { delim: '*', tag: 'em', wordBoundary: false },
  { delim: '_', tag: 'em', wordBoundary: true },
];

function appendTableInlineMarkdownNodes(
  parent: Node,
  text: string,
  onOpenLink: ((href: string) => void) | undefined,
  resolveAssetUrl: ((src: string) => string) | undefined,
  depth: number,
  onImageLoad?: () => void
): void {
  if (depth > 8) {
    parent.appendChild(document.createTextNode(text));
    return;
  }

  let buf = '';
  const flush = () => {
    if (buf.length > 0) {
      parent.appendChild(document.createTextNode(buf));
      buf = '';
    }
  };

  // Lazy O(L) indices prevent O(L^2) rescanning on unclosed backticks/brackets/parens/emphasis
  const findCodeClose = createBacktickCloseFinder(text);
  let bracketMap: Map<number, number> | null = null;
  let parenCache: Map<number, number> | null = null;
  const unclosedDelims = new Set<string>();
  const getLinkCaches = () => {
    if (!bracketMap) bracketMap = precomputeBracketCloseMap(text);
    if (!parenCache) parenCache = new Map();
    return { bracketMap, parenCache };
  };

  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text.charCodeAt(i);

    // 0. Backslash-escaped ASCII punctuation
    if (ch === 92 && i + 1 < len && isAsciiPunctuation(text.charCodeAt(i + 1))) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // 1. <br> and angle-bracket autolinks (sticky regexes avoid O(L^2) slicing)
    if (ch === 60 /* < */) {
      TABLE_BR_RE.lastIndex = i;
      const brMatch = TABLE_BR_RE.exec(text);
      if (brMatch) {
        flush();
        parent.appendChild(document.createElement('br'));
        i += brMatch[0].length;
        continue;
      }
      TABLE_AUTOLINK_RE.lastIndex = i;
      const autoMatch = TABLE_AUTOLINK_RE.exec(text);
      if (autoMatch) {
        flush();
        const a = createTableLinkElement(autoMatch[1], undefined, onOpenLink);
        a.textContent = autoMatch[1];
        parent.appendChild(a);
        i += autoMatch[0].length;
        continue;
      }
    }

    // 2. Inline code `...`
    if (ch === 96 /* ` */) {
      let tickLen = 0;
      while (i + tickLen < len && text.charCodeAt(i + tickLen) === 96) tickLen += 1;
      const closeIdx = findCodeClose(i + tickLen, tickLen);
      if (closeIdx !== -1) {
        flush();
        let codeText = text.slice(i + tickLen, closeIdx);
        if (
          codeText.length >= 2 &&
          codeText.startsWith(' ') &&
          codeText.endsWith(' ') &&
          codeText.trim().length > 0
        ) {
          codeText = codeText.slice(1, -1);
        }
        parent.appendChild(el('code', undefined, codeText));
        i = closeIdx + tickLen;
        continue;
      }
      buf += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // 3a. Image ![alt](src "title")
    if (ch === 33 /* ! */ && i + 1 < len && text.charCodeAt(i + 1) === 91 /* [ */) {
      const caches = getLinkCaches();
      const parsed = parseBracketedMarkdownLink(
        text,
        i + 1,
        false,
        caches.bracketMap,
        caches.parenCache
      );
      if (parsed) {
        const alt = unescapeMarkdownPunctuation(parsed.label);
        const { href: rawSrc, title } = parseMarkdownLinkTarget(parsed.rawTarget);
        if (rawSrc && isSafeMarkdownUrl(rawSrc, true)) {
          flush();
          const img = el('img', 'beread-lp-table-img');
          img.src = resolveAssetUrl ? resolveAssetUrl(rawSrc) : rawSrc;
          img.alt = alt;
          if (title) img.title = title;
          img.loading = 'lazy';
          if (onImageLoad) img.addEventListener('load', onImageLoad, { once: true });
          parent.appendChild(img);
        } else {
          buf += alt;
        }
        i = parsed.closeParen + 1;
        continue;
      }
    }

    // 3b. Link [label](href "title")
    if (ch === 91 /* [ */) {
      const caches = getLinkCaches();
      const parsed = parseBracketedMarkdownLink(
        text,
        i,
        false,
        caches.bracketMap,
        caches.parenCache
      );
      if (parsed) {
        const { href, title } = parseMarkdownLinkTarget(parsed.rawTarget);
        flush();
        const a = createTableLinkElement(href, title, onOpenLink);
        if (parsed.label.length > 0) {
          appendTableInlineMarkdownNodes(
            a,
            parsed.label,
            onOpenLink,
            resolveAssetUrl,
            depth + 1,
            onImageLoad
          );
        } else {
          a.textContent = href;
        }
        parent.appendChild(a);
        i = parsed.closeParen + 1;
        continue;
      }
    }

    // 3c. Bare http(s):// URL
    if (
      (ch === 104 || ch === 72) &&
      (i === 0 || !isWordCharCode(text.charCodeAt(i - 1)))
    ) {
      TABLE_BARE_URL_RE.lastIndex = i;
      const urlMatch = TABLE_BARE_URL_RE.exec(text);
      if (urlMatch) {
        const cleanedUrl = trimTrailingBareUrlPunctuation(urlMatch[0]);
        if (/^https?:\/\/\S+/i.test(cleanedUrl)) {
          flush();
          const a = createTableLinkElement(cleanedUrl, undefined, onOpenLink);
          a.textContent = cleanedUrl;
          parent.appendChild(a);
          i += cleanedUrl.length;
          continue;
        }
      }
    }

    // 4. Table-driven emphasis / strike / highlight delimiters
    if (ch === 42 || ch === 95 || ch === 126 || ch === 61) {
      const rule = TABLE_INLINE_DELIMS.find((r) => text.startsWith(r.delim, i));
      if (
        rule &&
        !unclosedDelims.has(rule.delim) &&
        !(rule.wordBoundary && i > 0 && isWordCharCode(text.charCodeAt(i - 1)))
      ) {
        const closeIdx = findInlineDelimClose(
          text,
          i + rule.delim.length,
          rule.delim,
          rule.wordBoundary,
          findCodeClose
        );
        if (closeIdx === -1) {
          unclosedDelims.add(rule.delim);
        } else {
          const inner = text.slice(i + rule.delim.length, closeIdx);
          if (inner.trim().length > 0) {
            flush();
            const node = document.createElement(rule.tag);
            appendTableInlineMarkdownNodes(
              node,
              inner,
              onOpenLink,
              resolveAssetUrl,
              depth + 1,
              onImageLoad
            );
            parent.appendChild(node);
            i = closeIdx + rule.delim.length;
            continue;
          }
        }
      }
    }

    buf += text[i];
    i += 1;
  }

  flush();
}

function renderTableCellDom(
  cellEl: HTMLElement,
  meta: TableCellMeta | undefined,
  raw: string,
  onOpenLink: ((href: string) => void) | undefined,
  resolveAssetUrl: ((src: string) => string) | undefined,
  onImageLoad: () => void
): void {
  const frag = document.createDocumentFragment();
  if (raw.length > 0) {
    appendTableInlineMarkdownNodes(frag, raw, onOpenLink, resolveAssetUrl, 0, onImageLoad);
  }
  cellEl.replaceChildren(frag);
  cellEl.dataset.rendered = 'true';
  cellEl.dataset.rawValue = raw;
  if (meta) meta.renderedText = undefined;
  delete cellEl.dataset.renderedText;
  cellEl.dataset.renderedHasElements = cellEl.children.length > 0 ? 'true' : 'false';
}

export function extractTableCellMarkdown(cellEl: HTMLElement): string {
  const parts: string[] = [];
  const isBlockEl = (node: Node | undefined): boolean => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = (node as HTMLElement).tagName.toUpperCase();
    return tag === 'DIV' || tag === 'P';
  };

  const walkChildren = (parent: Node, stripTrailingBr: boolean) => {
    const children = Array.from(parent.childNodes);
    let limit = children.length;
    if (
      stripTrailingBr &&
      limit > 0 &&
      children[limit - 1].nodeType === Node.ELEMENT_NODE &&
      (children[limit - 1] as HTMLElement).tagName.toUpperCase() === 'BR'
    ) {
      limit -= 1;
    }

    for (let i = 0; i < limit; i++) {
      const child = children[i];
      if (i > 0 && (isBlockEl(child) || isBlockEl(children[i - 1]))) {
        parts.push('<br>');
      }
      if (child.nodeType === Node.TEXT_NODE) {
        const normalized = (child.nodeValue ?? '')
          .replace(/\u00a0/g, ' ')
          .replace(/\r?\n/g, '<br>');
        if (normalized.length > 0) parts.push(normalized);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const elNode = child as HTMLElement;
      const tag = elNode.tagName.toUpperCase();
      if (tag === 'BR') parts.push('<br>');
      else walkChildren(elNode, tag === 'DIV' || tag === 'P');
    }
  };

  walkChildren(cellEl, true);
  return parts.join('');
}

function placeCaretAtPoint(
  cellEl: HTMLElement,
  clientX: number,
  clientY: number
): boolean {
  const sel = window.getSelection();
  if (!sel) return false;

  let targetRange: globalThis.Range | null = null;
  const docAny = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => globalThis.Range | null;
    caretPositionFromPoint?: (
      x: number,
      y: number
    ) => { offsetNode: Node; offset: number } | null;
  };

  if (typeof docAny.caretRangeFromPoint === 'function') {
    const r = docAny.caretRangeFromPoint(clientX, clientY);
    if (r && cellEl.contains(r.startContainer)) targetRange = r;
  }
  if (!targetRange && typeof docAny.caretPositionFromPoint === 'function') {
    const pos = docAny.caretPositionFromPoint(clientX, clientY);
    if (pos && cellEl.contains(pos.offsetNode)) {
      const r = document.createRange();
      r.setStart(pos.offsetNode, pos.offset);
      r.collapse(true);
      targetRange = r;
    }
  }
  if (!targetRange && cellEl.firstChild?.nodeType === Node.TEXT_NODE) {
    const textLen = cellEl.firstChild.nodeValue?.length ?? 0;
    const rect = cellEl.getBoundingClientRect();
    if (rect.width > 0 && textLen > 0) {
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const r = document.createRange();
      r.setStart(cellEl.firstChild, Math.round(ratio * textLen));
      r.collapse(true);
      targetRange = r;
    }
  }
  if (!targetRange) return false;
  sel.removeAllRanges();
  sel.addRange(targetRange);
  return true;
}

class TableBlockWidget extends WidgetType {
  private readonly locale: ResolvedLocale = getResolvedLocale();

  constructor(
    private readonly block: TableBlockDescriptor,
    private readonly filePath: string,
    private readonly onOpenLink: (href: string) => void,
    private readonly resolveAssetUrl: (src: string) => string
  ) {
    super();
  }

  private get heightCacheKey(): string {
    return `table:${this.filePath}:${this.block.key}`;
  }

  get estimatedHeight(): number {
    const fallback = Math.min(1200, 46 + (1 + this.block.table.rows.length) * 37);
    return getCachedWidgetHeight(this.heightCacheKey, fallback);
  }

  eq(other: TableBlockWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.locale === other.locale &&
      this.block.rawText === other.block.rawText &&
      this.onOpenLink === other.onOpenLink &&
      this.resolveAssetUrl === other.resolveAssetUrl
    );
  }

  private static resolveTableRange(
    view: EditorView,
    wrap: HTMLElement | null,
    block: TableBlockDescriptor
  ): { from: number; to: number } {
    const docLen = view.state.doc.length;
    if (wrap) {
      const liveBlock = findLiveBlockAtDom(view, wrap, 'table');
      if (liveBlock) {
        const liveFrom = clampPos(liveBlock.from, docLen);
        const liveTo = Math.max(liveFrom, clampPos(liveBlock.to, docLen));
        if (view.state.doc.sliceString(liveFrom, liveTo) === block.rawText) {
          return { from: liveFrom, to: liveTo };
        }
      }
      try {
        const pos = view.posAtDOM(wrap);
        const mappedTo = pos + block.rawText.length;
        if (
          pos >= 0 &&
          mappedTo <= docLen &&
          view.state.doc.sliceString(pos, mappedTo) === block.rawText
        ) {
          return { from: pos, to: mappedTo };
        }
      } catch {
        // Fallback to clamped descriptor range
      }
    }
    const clampedFrom = clampPos(block.from, docLen);
    return { from: clampedFrom, to: Math.max(clampedFrom, clampPos(block.to, docLen)) };
  }

  private static commitTable(
    view: EditorView,
    block: TableBlockDescriptor,
    nextTable: ParsedGfmTable,
    wrap: HTMLElement | null = null
  ): void {
    const hasLiteralCr = block.rawText.includes('\r');
    const lineEnding: '\n' | '\r\n' =
      hasLiteralCr ? '\r\n' : getDocLineEnding(view.state);
    const nextRaw = serializeGfmTable(nextTable, lineEnding);
    const { from, to } = TableBlockWidget.resolveTableRange(view, wrap, block);
    if (view.state.doc.sliceString(from, to, hasLiteralCr ? '\n' : lineEnding) === nextRaw) {
      return;
    }
    view.dispatch({ changes: { from, to, insert: nextRaw } });
  }

  private static focusCell(
    tableEl: HTMLTableElement,
    row: number,
    col: number
  ): boolean {
    const cell = tableEl.querySelector<HTMLElement>(
      `[data-row="${row}"][data-col="${col}"][contenteditable="true"]`
    );
    if (!cell) return false;
    cell.focus();
    collapseSelectionToEnd(cell);
    const wrap = tableEl.closest<HTMLElement>('.beread-lp-table-wrap');
    if (wrap) tableControllers.get(wrap)?.caretController.sync(true);
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('div', 'beread-lp-table-wrap');
    wrap.dataset.blockKey = this.block.key;

    const toolbar = el('div', 'beread-lp-table-toolbar');
    toolbar.append(
      createActionButton('beread-lp-table-btn', t('+ 行', '+ Row'), () => {
        const ctrl = tableControllers.get(wrap);
        if (!ctrl) return;
        ctrl.pendingFocus = { row: ctrl.block.table.rows.length, col: 0 };
        TableBlockWidget.commitTable(ctrl.view, ctrl.block, insertTableRow(ctrl.block.table), wrap);
      }),
      createActionButton('beread-lp-table-btn', t('+ 列', '+ Column'), () => {
        const ctrl = tableControllers.get(wrap);
        if (!ctrl) return;
        ctrl.pendingFocus = { row: -1, col: ctrl.block.table.headers.length };
        TableBlockWidget.commitTable(ctrl.view, ctrl.block, insertTableColumn(ctrl.block.table), wrap);
      }),
      createActionButton('beread-lp-table-btn beread-lp-table-source-btn', t('源码', 'Source'), () => {
        const liveBlock = findLiveBlockAtDom(view, wrap, 'table');
        const ctrl = tableControllers.get(wrap);
        view.dispatch({
          effects: toggleRawBlockEffect.of(
            liveBlock ? liveBlock.key : ctrl ? ctrl.block.key : this.block.key
          ),
        });
      })
    );

    const tableEl = el('table', 'beread-lp-table');
    const frameEl = el('div', 'beread-lp-table-frame');
    frameEl.dataset.overflow = 'false';
    frameEl.dataset.canScrollLeft = 'false';
    frameEl.dataset.canScrollRight = 'false';

    const scrollEl = el('div', 'beread-lp-table-scroll');
    scrollEl.appendChild(tableEl);

    const xbarEl = el('div', 'beread-table-xbar', undefined, { 'aria-hidden': 'true' });
    const xbarTrackEl = el('div', 'beread-table-xbar-track');
    xbarTrackEl.appendChild(el('div', 'beread-table-xbar-thumb'));
    xbarEl.appendChild(xbarTrackEl);
    frameEl.append(scrollEl, xbarEl);

    const caretController = attachNormalizedContentEditableCaret(frameEl, {
      resolveEditable: (target) => {
        const elTarget =
          target instanceof Element
            ? target
            : target instanceof Node
              ? target.parentElement
              : null;
        return (
          elTarget?.closest<HTMLElement>(
            '[data-lp-table-cell="true"][contenteditable="true"]'
          ) ?? null
        );
      },
      getClipBoundary: () => scrollEl,
    });

    const handleNonCellMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (
        targetEl &&
        (targetEl.closest('[data-lp-table-cell="true"]') ||
          targetEl.closest('button, input, select, textarea') ||
          targetEl.closest('.beread-table-xbar'))
      ) {
        return;
      }
      e.preventDefault();
    };
    wrap.addEventListener('mousedown', handleNonCellMouseDown);
    // WebKit keeps the cell focused when a table button is clicked: commit it before the table is rewritten.
    wrap.addEventListener(
      'click',
      (e) => {
        const active = document.activeElement;
        if (
          e.target instanceof Element &&
          e.target.closest('button') &&
          active instanceof HTMLElement &&
          active.matches('[data-lp-table-cell]') &&
          tableEl.contains(active)
        ) {
          active.blur();
        }
      },
      true
    );

    const controller: TableWidgetController = {
      block: this.block,
      locale: this.locale,
      frameEl,
      scrollEl,
      tableEl,
      view,
      onOpenLink: this.onOpenLink,
      resolveAssetUrl: this.resolveAssetUrl,
      pendingFocus: null,
      committing: false,
      disposeSmartTable: null,
      caretController,
      disposeMouseDownGuard: () => {
        wrap.removeEventListener('mousedown', handleNonCellMouseDown);
      },
      lastSmartTableWidth: 0,
      destroyed: false,
      reattachSmartTable: (availableWidth?: number) => {
        if (controller.destroyed) return;
        controller.disposeSmartTable?.();
        controller.disposeSmartTable = null;
        const providedWidth =
          availableWidth && availableWidth > 0
            ? Math.round(availableWidth)
            : (viewTableContentWidths.get(controller.view) ?? 0);
        controller.lastSmartTableWidth = providedWidth;
        controller.disposeSmartTable = attachSmartTableFrame(
          frameEl,
          providedWidth > 0
            ? {
                getAvailableWidth: () => {
                  const liveW = scrollEl.clientWidth || frameEl.clientWidth;
                  return liveW > 0
                    ? Math.round(liveW)
                    : (viewTableContentWidths.get(controller.view) ?? providedWidth);
                },
              }
            : undefined
        );
      },
      scheduleMeasureSmartTable: (currentView: EditorView) => {
        currentView.requestMeasure({
          key: frameEl,
          read(v) {
            if (controller.destroyed) return 0;
            const width = measureTableFrameWidth(v, frameEl, scrollEl);
            if (width > 0) viewTableContentWidths.set(v, width);
            return width;
          },
          write(measuredWidth) {
            if (controller.destroyed || !frameEl.isConnected) return;
            if (
              measuredWidth > 0 &&
              Math.abs(measuredWidth - controller.lastSmartTableWidth) >= 1
            ) {
              controller.reattachSmartTable(measuredWidth);
            }
          },
        });
      },
      renderTable: (currentView: EditorView) => {
        controller.view = currentView;
        const { table } = controller.block;
        const colCount = table.headers.length;
        const rowCount = table.rows.length;
        const thead = document.createElement('thead');

        // Column controls row
        const ctrlTr = el('tr', 'beread-lp-table-col-controls-row');
        for (let c = 0; c < colCount; c++) {
          const ctrlTh = el('th', 'beread-lp-table-col-ctrl');
          const align = c < table.alignments.length ? table.alignments[c] : null;
          const alignMeta = getAlignmentMeta(align);
          ctrlTh.append(
            createActionButton(
              'beread-lp-table-align-btn',
              alignMeta.icon,
              () =>
                TableBlockWidget.commitTable(
                  controller.view,
                  controller.block,
                  cycleColumnAlignment(controller.block.table, c),
                  wrap
                ),
              { title: alignMeta.title, ariaLabel: alignMeta.title }
            ),
            createActionButton(
              'beread-lp-table-del-col-btn',
              '×',
              () => {
                if (controller.block.table.headers.length <= 1) return;
                TableBlockWidget.commitTable(
                  controller.view,
                  controller.block,
                  deleteTableColumn(controller.block.table, c),
                  wrap
                );
              },
              {
                title: t('删除列', 'Delete Column'),
                ariaLabel: t('删除列', 'Delete Column'),
                disabled: colCount <= 1,
              }
            )
          );
          ctrlTr.appendChild(ctrlTh);
        }
        ctrlTr.appendChild(el('th', 'beread-lp-table-row-action-head'));
        thead.appendChild(ctrlTr);

        const initCell = (
          cellEl: HTMLTableCellElement,
          rowIdx: number,
          colIdx: number,
          initialValue: string
        ) => {
          cellEl.setAttribute('contenteditable', 'true');
          cellEl.dataset.lpTableCell = 'true';
          cellEl.dataset.row = String(rowIdx);
          cellEl.dataset.col = String(colIdx);
          const meta: TableCellMeta = {
            rowIdx,
            colIdx,
            cancelled: false,
            renderedText: undefined,
          };
          tableCellMeta.set(cellEl, meta);
          renderCell(cellEl, meta, initialValue);
          const align = colIdx < table.alignments.length ? table.alignments[colIdx] : null;
          if (align) cellEl.style.textAlign = align;
        };

        // Header row
        const headerTr = el('tr', 'beread-lp-table-header-row');
        for (let c = 0; c < colCount; c++) {
          const th = el('th', 'beread-lp-table-th');
          initCell(th, -1, c, table.headers[c] ?? '');
          headerTr.appendChild(th);
        }
        headerTr.appendChild(el('th', 'beread-lp-table-row-action-head'));
        thead.appendChild(headerTr);

        // Body rows
        const tbody = document.createElement('tbody');
        for (let r = 0; r < rowCount; r++) {
          const tr = document.createElement('tr');
          tr.dataset.row = String(r);
          const row = table.rows[r];
          for (let c = 0; c < colCount; c++) {
            const td = el('td', 'beread-lp-table-td');
            initCell(td, r, c, row[c] ?? '');
            tr.appendChild(td);
          }
          const actionTd = el('td', 'beread-lp-table-row-actions');
          actionTd.appendChild(
            createActionButton(
              'beread-lp-table-del-row-btn',
              '×',
              () =>
                TableBlockWidget.commitTable(
                  controller.view,
                  controller.block,
                  deleteTableRow(controller.block.table, r),
                  wrap
                ),
              { title: t('删除行', 'Delete Row'), ariaLabel: t('删除行', 'Delete Row') }
            )
          );
          tr.appendChild(actionTd);
          tbody.appendChild(tr);
        }

        tableEl.replaceChildren(thead, tbody);
        const knownWidth =
          scrollEl.clientWidth ||
          frameEl.clientWidth ||
          viewTableContentWidths.get(currentView) ||
          0;
        controller.reattachSmartTable(knownWidth > 0 ? knownWidth : undefined);
        controller.scheduleMeasureSmartTable(currentView);

        if (controller.pendingFocus) {
          const { row, col } = controller.pendingFocus;
          controller.pendingFocus = null;
          queueMicrotask(() => TableBlockWidget.focusCell(tableEl, row, col));
        }
      },
    };

    const renderCell = (
      cellEl: HTMLTableCellElement,
      meta: TableCellMeta,
      rawValue: string
    ) => {
      renderTableCellDom(
        cellEl,
        meta,
        rawValue,
        controller.onOpenLink,
        controller.resolveAssetUrl,
        () => controller.view.requestMeasure()
      );
    };

    const getCurrentValue = (meta: TableCellMeta): string => {
      const t = controller.block.table;
      return meta.rowIdx === -1
        ? (t.headers[meta.colIdx] ?? '')
        : (t.rows[meta.rowIdx]?.[meta.colIdx] ?? '');
    };

    const readCellValue = (cellEl: HTMLTableCellElement, meta: TableCellMeta): string => {
      const extracted = extractTableCellMarkdown(cellEl);
      if (cellEl.dataset.rendered === 'true') {
        if (
          meta.renderedText !== undefined &&
          meta.renderedText === extracted &&
          (cellEl.dataset.renderedHasElements !== 'true' || cellEl.children.length > 0)
        ) {
          return getCurrentValue(meta);
        }
        if (
          meta.renderedText === undefined &&
          cellEl.dataset.renderedHasElements === 'true' &&
          cellEl.children.length > 0
        ) {
          return getCurrentValue(meta);
        }
      }
      return extracted;
    };

    /** Value to commit for a cell, taking external changes made during the edit into account. */
    const resolveEditedValue = (cellEl: HTMLTableCellElement, meta: TableCellMeta): string => {
      const edited = readCellValue(cellEl, meta);
      const current = getCurrentValue(meta);
      if (meta.entryValue === undefined || current === meta.entryValue || edited === current) return edited;
      if (edited === meta.entryValue) return current;
      useVaultStore.getState().notifyStatus(
        t(
          '单元格编辑冲突：该单元格刚被外部修改，已保留您的版本；撤销可恢复外部版本',
          'Cell edit conflict: this cell was also changed externally. Kept your version; undo restores the external one'
        )
      );
      return edited;
    };

    const commitCell = (
      cellEl: HTMLTableCellElement,
      meta: TableCellMeta
    ): ParsedGfmTable => {
      const currentView = controller.view;
      const nextVal = resolveEditedValue(cellEl, meta);
      const curVal = getCurrentValue(meta);
      let resultTable = controller.block.table;
      if (nextVal !== curVal) {
        const updated = updateTableCell(
          controller.block.table,
          meta.rowIdx,
          meta.colIdx,
          nextVal
        );
        const { from, to } = TableBlockWidget.resolveTableRange(
          currentView,
          wrap,
          controller.block
        );
        const currentRaw = currentView.state.doc.sliceString(from, to);
        const cellPatch = patchGfmTableCell(currentRaw, meta.rowIdx, meta.colIdx, nextVal);
        controller.committing = true;
        try {
          if (cellPatch) {
            const patchFrom = from + cellPatch.from;
            const patchTo = from + cellPatch.to;
            if (currentView.state.doc.sliceString(patchFrom, patchTo) !== cellPatch.insert) {
              currentView.dispatch({
                changes: { from: patchFrom, to: patchTo, insert: cellPatch.insert },
              });
            }
          } else {
            TableBlockWidget.commitTable(currentView, controller.block, updated, wrap);
          }
        } finally {
          controller.committing = false;
        }
        resultTable = updated;
      }
      if (document.activeElement !== cellEl) {
        meta.entryValue = undefined;
        renderCell(cellEl, meta, nextVal);
      } else {
        meta.entryValue = nextVal;
      }
      return resultTable;
    };

    const moveToCellOrAppendRow = (
      cellEl: HTMLTableCellElement,
      meta: TableCellMeta,
      targetRow: number,
      targetCol: number
    ) => {
      const curRows = controller.block.table.rows.length;
      if (targetRow >= curRows) {
        const updated = insertTableRow(
          updateTableCell(
            controller.block.table,
            meta.rowIdx,
            meta.colIdx,
            resolveEditedValue(cellEl, meta)
          )
        );
        controller.pendingFocus = { row: curRows, col: targetCol };
        TableBlockWidget.commitTable(controller.view, controller.block, updated, wrap);
        return;
      }
      if (targetRow >= -1) {
        controller.pendingFocus = { row: targetRow, col: targetCol };
        commitCell(cellEl, meta);
        if (controller.pendingFocus) {
          const { row, col } = controller.pendingFocus;
          controller.pendingFocus = null;
          TableBlockWidget.focusCell(controller.tableEl, row, col);
        }
      }
    };

    const locateCell = (
      target: EventTarget | null
    ): { cellEl: HTMLTableCellElement; meta: TableCellMeta } | null => {
      const node =
        target instanceof HTMLElement
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      const cellEl = node?.closest<HTMLTableCellElement>('[data-lp-table-cell]') ?? null;
      if (!cellEl || !tableEl.contains(cellEl)) return null;
      const meta = tableCellMeta.get(cellEl);
      return meta ? { cellEl, meta } : null;
    };

    let lastMouseDown: {
      cellEl: HTMLTableCellElement;
      clientX: number;
      clientY: number;
      time: number;
    } | null = null;

    tableEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const hit = locateCell(e.target);
      lastMouseDown = hit
        ? { cellEl: hit.cellEl, clientX: e.clientX, clientY: e.clientY, time: Date.now() }
        : null;
    });

    tableEl.addEventListener('focusin', (e) => {
      const hit = locateCell(e.target);
      if (!hit) return;
      const { cellEl, meta } = hit;
      meta.cancelled = false;
      meta.entryValue = getCurrentValue(meta);
      const clickInfo =
        lastMouseDown?.cellEl === cellEl && Date.now() - lastMouseDown.time < 500
          ? lastMouseDown
          : null;
      lastMouseDown = null;

      if (cellEl.dataset.rendered === 'true') {
        if (meta.renderedText === undefined) {
          meta.renderedText = extractTableCellMarkdown(cellEl);
          cellEl.dataset.renderedText = meta.renderedText;
        }
        cellEl.dataset.rendered = 'false';
        const rawValue = getCurrentValue(meta);
        if (
          cellEl.dataset.renderedHasElements === 'true' ||
          (cellEl.textContent ?? '') !== rawValue
        ) {
          cellEl.textContent = rawValue;
          if (clickInfo) {
            placeCaretAtPoint(cellEl, clickInfo.clientX, clickInfo.clientY);
            queueMicrotask(() => {
              if (document.activeElement !== cellEl) return;
              const sel = window.getSelection();
              const inside =
                sel &&
                sel.rangeCount > 0 &&
                cellEl.contains(sel.anchorNode) &&
                cellEl.contains(sel.focusNode);
              if (!inside || sel?.isCollapsed) {
                placeCaretAtPoint(cellEl, clickInfo.clientX, clickInfo.clientY);
              }
              caretController.sync(true);
            });
          }
          caretController.sync(true);
        }
      }
    });

    tableEl.addEventListener('focusout', (e) => {
      const hit = locateCell(e.target);
      if (!hit) return;
      const { cellEl, meta } = hit;
      if (e.relatedTarget instanceof Node && cellEl.contains(e.relatedTarget)) return;
      if (meta.cancelled) {
        meta.cancelled = false;
        return;
      }
      commitCell(cellEl, meta);
    });

    tableEl.addEventListener('paste', (e) => {
      if (!locateCell(e.target)) return;
      e.preventDefault();
      insertPlainTextAtSelection(
        (e.clipboardData?.getData('text/plain') ?? '').replace(/\r?\n/g, ' ')
      );
    });

    let isTableComposing = false;
    let lastTableCompositionEndTs = 0;
    tableEl.addEventListener('compositionstart', () => {
      isTableComposing = true;
    });
    tableEl.addEventListener('compositionend', (e) => {
      isTableComposing = false;
      lastTableCompositionEndTs = isRecoveredCompositionEnd(e) ? 0 : Date.now();
    });

    const exitTable = (direction: 'before' | 'after') => {
      const { from, to } = TableBlockWidget.resolveTableRange(
        controller.view,
        wrap,
        controller.block
      );
      exitBlockToEditor(controller.view, from, to, direction);
    };

    tableEl.addEventListener('keydown', (e) => {
      if (isTableComposing || e.isComposing || e.keyCode === 229) return;
      const hit = locateCell(e.target);
      if (!hit) return;
      const { cellEl, meta } = hit;
      const { rowIdx, colIdx } = meta;
      const isMod = e.metaKey || e.ctrlKey;
      const lowerKey = e.key.toLowerCase();

      if (isMod && !e.altKey && (lowerKey === 'z' || lowerKey === 'y')) {
        e.preventDefault();
        e.stopPropagation();
        commitCell(cellEl, meta);
        if (lowerKey === 'y' || (lowerKey === 'z' && e.shiftKey)) redo(controller.view);
        else undo(controller.view);
        if (cellEl.isConnected && document.activeElement === cellEl) {
          const syncedVal = getCurrentValue(meta);
          cellEl.dataset.rendered = 'false';
          cellEl.dataset.rawValue = syncedVal;
          meta.entryValue = syncedVal;
          if ((cellEl.textContent ?? '') !== syncedVal) {
            cellEl.textContent = syncedVal;
            collapseSelectionToEnd(cellEl);
            caretController.sync(true);
          }
        }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        meta.cancelled = true;
        renderCell(cellEl, meta, getCurrentValue(meta));
        exitTable('after');
        return;
      }

      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !isMod) {
        if (e.key === 'ArrowUp' && rowIdx === -1 && isCaretAtCellVerticalBoundary(cellEl, 'top')) {
          e.preventDefault();
          e.stopPropagation();
          commitCell(cellEl, meta);
          exitTable('before');
          return;
        }
        if (
          e.key === 'ArrowDown' &&
          rowIdx === controller.block.table.rows.length - 1 &&
          isCaretAtCellVerticalBoundary(cellEl, 'bottom')
        ) {
          e.preventDefault();
          e.stopPropagation();
          commitCell(cellEl, meta);
          exitTable('after');
          return;
        }
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        const curCols = controller.block.table.headers.length;
        let targetRow = rowIdx;
        let targetCol = e.shiftKey ? colIdx - 1 : colIdx + 1;
        if (targetCol >= curCols) {
          targetCol = 0;
          targetRow += 1;
        } else if (targetCol < 0) {
          targetCol = curCols - 1;
          targetRow -= 1;
        }
        moveToCellOrAppendRow(cellEl, meta, targetRow, targetCol);
        return;
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (isImeConfirmEvent(e, lastTableCompositionEndTs)) return;
        moveToCellOrAppendRow(cellEl, meta, rowIdx + 1, colIdx);
      }
    });

    wrap.append(toolbar, frameEl);
    tableControllers.set(wrap, controller);
    controller.renderTable(view);
    observeWidgetResize(wrap, view, this.heightCacheKey);
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const ctrl = tableControllers.get(dom);
    if (!ctrl || ctrl.locale !== this.locale) return false;
    const prevBlock = ctrl.block;
    const prev = prevBlock.table;
    const next = this.block.table;
    const sameShape =
      prev.headers.length === next.headers.length &&
      prev.rows.length === next.rows.length &&
      prev.alignments.length === next.alignments.length &&
      prev.alignments.every((a, i) => a === next.alignments[i]);

    ctrl.block = this.block;
    ctrl.view = view;
    ctrl.onOpenLink = this.onOpenLink;
    ctrl.resolveAssetUrl = this.resolveAssetUrl;
    dom.dataset.blockKey = this.block.key;
    observedElementCacheKeys.set(dom, this.heightCacheKey);

    const active = document.activeElement;
    const activeCell =
      active instanceof HTMLTableCellElement && ctrl.tableEl.contains(active) ? active : null;
    const activeMeta = activeCell ? tableCellMeta.get(activeCell) : undefined;
    const activeText = activeCell ? extractTableCellMarkdown(activeCell) : '';
    const isActiveEdited = activeMeta?.entryValue !== undefined && activeText !== activeMeta.entryValue;
    const draft: TableCellDraft | null =
      activeMeta?.entryValue !== undefined && isActiveEdited && !ctrl.pendingFocus && !ctrl.committing
        ? {
            rowIdx: activeMeta.rowIdx,
            colIdx: activeMeta.colIdx,
            text: activeText,
            entryValue: activeMeta.entryValue,
          }
        : null;
    const target = draft ? locateDraftCell(prev, next, draft) : null;
    const draftStays =
      !draft || (target !== null && target.row === draft.rowIdx && target.col === draft.colIdx);

    if (sameShape && draftStays) {
      if (activeCell && activeMeta && !isActiveEdited && activeMeta.entryValue !== undefined) {
        const { rowIdx, colIdx } = activeMeta;
        const latest = rowIdx === -1 ? next.headers[colIdx] : next.rows[rowIdx]?.[colIdx];
        if (latest !== undefined && latest !== activeText) {
          // Focused but untouched: follow the external change instead of reverting it on blur.
          activeCell.textContent = latest;
          activeCell.dataset.rawValue = latest;
          activeMeta.entryValue = latest;
          collapseSelectionToEnd(activeCell);
        }
      }
      ctrl.tableEl.querySelectorAll<HTMLElement>('[data-lp-table-cell]').forEach((cell) => {
        if (cell === active) return;
        const meta = tableCellMeta.get(cell);
        const r = meta ? meta.rowIdx : Number(cell.dataset.row);
        const c = meta ? meta.colIdx : Number(cell.dataset.col);
        const expected = r === -1 ? (next.headers[c] ?? '') : (next.rows[r]?.[c] ?? '');
        if (cell.dataset.rawValue !== expected || cell.dataset.rendered !== 'true') {
          renderTableCellDom(cell, meta, expected, this.onOpenLink, this.resolveAssetUrl, () =>
            view.requestMeasure()
          );
        }
      });
      if (ctrl.pendingFocus) {
        const { row, col } = ctrl.pendingFocus;
        ctrl.pendingFocus = null;
        TableBlockWidget.focusCell(ctrl.tableEl, row, col);
      }
      return true;
    }

    // The old cell is about to be removed; it must not commit against the new table.
    if (activeMeta) activeMeta.cancelled = true;
    ctrl.renderTable(view);
    if (draft) {
      const path = this.filePath || useVaultStore.getState().activePath || '';
      const recovery = this.buildDraftRecovery(view, prevBlock, draft);
      queueMicrotask(() => {
        if (
          target &&
          !ctrl.destroyed &&
          ctrl.block.table === next &&
          TableBlockWidget.focusCell(ctrl.tableEl, target.row, target.col) &&
          document.activeElement instanceof HTMLElement
        ) {
          const cell = document.activeElement;
          cell.textContent = draft.text;
          // Keep the original starting value, so a change to this very cell is still reported.
          const meta = tableCellMeta.get(cell);
          if (meta) meta.entryValue = draft.entryValue;
          collapseSelectionToEnd(cell);
          ctrl.caretController.sync(true);
          return;
        }
        void preserveOrphanedDraft(path, recovery, draft.text);
      });
    }
    return true;
  }

  /** Current document with this table as it was before the external change, plus the draft. */
  private buildDraftRecovery(view: EditorView, prevBlock: TableBlockDescriptor, draft: TableCellDraft): string {
    const raw = prevBlock.rawText;
    const { doc } = view.state;
    const sep = raw.includes('\r') ? '\n' : getDocLineEnding(view.state);
    const patch = patchGfmTableCell(raw, draft.rowIdx, draft.colIdx, draft.text);
    const table = patch
      ? raw.slice(0, patch.from) + patch.insert + raw.slice(patch.to)
      : serializeGfmTable(updateTableCell(prevBlock.table, draft.rowIdx, draft.colIdx, draft.text));
    return (
      doc.sliceString(0, this.block.from, sep) +
      (sep === '\r\n' ? table.replace(/\r?\n/g, sep) : table) +
      doc.sliceString(this.block.to, doc.length, sep)
    );
  }

  destroy(dom: HTMLElement): void {
    const ctrl = tableControllers.get(dom);
    if (ctrl) {
      ctrl.destroyed = true;
      ctrl.disposeMouseDownGuard();
      ctrl.caretController.destroy();
      ctrl.disposeSmartTable?.();
      ctrl.disposeSmartTable = null;
      tableControllers.delete(dom);
    }
    unobserveWidgetResize(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 4a: CodeHeaderWidget (standard fenced code blocks)
// ---------------------------------------------------------------------------

let cachedHljsLanguages: string[] | null = null;
function getCommonCodeLanguages(): string[] {
  if (!cachedHljsLanguages) {
    cachedHljsLanguages = SUPPORTED_HLJS_LANGUAGES.slice().sort((a, b) => a.localeCompare(b));
  }
  return cachedHljsLanguages;
}

const widgetCopyTimers = new WeakMap<HTMLElement, number>();

function clearWidgetCopyTimer(ownerDom: HTMLElement): void {
  const timerId = widgetCopyTimers.get(ownerDom);
  if (timerId !== undefined) {
    window.clearTimeout(timerId);
    widgetCopyTimers.delete(ownerDom);
  }
}

function copyWithButtonFeedback(
  ownerDom: HTMLElement,
  copyBtn: HTMLElement,
  text: string
): void {
  void copyTextToClipboard(text).then((copied) => {
    if (!copied || !copyBtn.isConnected) return;
    copyBtn.textContent = t('已复制', 'Copied');
    copyBtn.classList.add('is-copied');
    clearWidgetCopyTimer(ownerDom);
    widgetCopyTimers.set(
      ownerDom,
      window.setTimeout(() => {
        copyBtn.textContent = t('复制', 'Copy');
        copyBtn.classList.remove('is-copied');
        widgetCopyTimers.delete(ownerDom);
      }, 1500)
    );
  });
}

function focusBlockSourceOnClick(
  e: MouseEvent,
  container: HTMLElement,
  view: EditorView,
  block: { from: number; to: number; startLine: number; endLine: number }
): void {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (sel && !sel.isCollapsed && container.contains(sel.anchorNode)) return;
  e.preventDefault();
  e.stopPropagation();
  const doc = view.state.doc;
  const startLineNum = Math.max(1, Math.min(doc.lines, block.startLine));
  const endLineNum = Math.max(startLineNum, Math.min(doc.lines, block.endLine));
  const targetLine = doc.line(endLineNum > startLineNum ? startLineNum + 1 : startLineNum);
  const cursorPos = clampPos(Math.max(block.from, Math.min(block.to, targetLine.from)), doc.length);
  view.dispatch({ selection: EditorSelection.cursor(cursorPos), scrollIntoView: false });
  view.focus();
}

function extractLiveCodeBody(
  view: EditorView,
  header: HTMLElement,
  fallbackBlock: CodeBlockDescriptor
): string {
  const liveBlock = findLiveBlockAtDom(view, header, 'code');
  if (liveBlock) return liveBlock.codeBody;
  const doc = view.state.doc;
  const openLine = doc.lineAt(resolveDomPos(view, header, fallbackBlock.openLineFrom));
  const parsed = parseFenceOpenFast(openLine.text);
  if (!parsed) return fallbackBlock.codeBody;
  let closeLineNum = doc.lines;
  let hasClose = false;
  for (let ln = openLine.number + 1; ln <= doc.lines; ln++) {
    if (isFenceCloseFast(doc.line(ln).text, parsed.char, parsed.fenceStr.length)) {
      closeLineNum = ln;
      hasClose = true;
      break;
    }
  }
  const bodyStartLine = openLine.number + 1;
  const bodyEndLine = hasClose ? closeLineNum - 1 : closeLineNum;
  return bodyStartLine <= bodyEndLine
    ? doc.sliceString(doc.line(bodyStartLine).from, doc.line(bodyEndLine).to)
    : '';
}

class CodeHeaderWidget extends WidgetType {
  private readonly locale: ResolvedLocale = getResolvedLocale();

  constructor(
    private readonly block: CodeBlockDescriptor,
    private readonly noWrap: boolean
  ) {
    super();
  }

  get estimatedHeight(): number {
    return 45;
  }

  eq(other: CodeHeaderWidget): boolean {
    return (
      this.locale === other.locale &&
      this.block.openIndent === other.block.openIndent &&
      this.block.fenceStr === other.block.fenceStr &&
      this.block.lang === other.block.lang &&
      this.block.infoRest === other.block.infoRest &&
      this.noWrap === other.noWrap
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const header = el('div', 'beread-lp-code-header' + (this.noWrap ? ' is-no-wrap' : ''));
    header.dataset.blockKey = this.block.key;

    const langSelect = el('select', 'beread-lp-code-lang-select', undefined, {
      'aria-label': t('代码语言', 'Code Language'),
    });
    const currentLang = this.block.lang;
    const currentLower = currentLang.toLowerCase();
    const commonLangs = getCommonCodeLanguages();
    const matchedCommonLang =
      currentLang === ''
        ? ''
        : commonLangs.find((l) => l.toLowerCase() === currentLower) ?? null;

    const makeOpt = (val: string, label: string, selected = false) => {
      const opt = el('option', undefined, label);
      opt.value = val;
      if (selected) opt.selected = true;
      return opt;
    };
    const displayValue = currentLang === '' ? '' : (matchedCommonLang ?? currentLang);
    const plainTextLabel = t('纯文本', 'Plain Text');
    langSelect.appendChild(makeOpt(displayValue, displayValue || plainTextLabel, true));

    let optionsPopulated = false;
    const ensureAllOptionsPopulated = () => {
      if (optionsPopulated) return;
      optionsPopulated = true;
      const selectedValue = langSelect.value;
      const selectedLower = selectedValue.toLowerCase();
      const fragment = document.createDocumentFragment();
      fragment.appendChild(makeOpt('', t('纯文本', 'Plain Text'), selectedValue === ''));

      let hasCurrentInList = selectedValue === '';
      let resolvedValue = selectedValue;
      for (const lang of commonLangs) {
        const isMatch = lang.toLowerCase() === selectedLower;
        if (isMatch) {
          hasCurrentInList = true;
          resolvedValue = lang;
        }
        fragment.appendChild(makeOpt(lang, lang, isMatch));
      }
      if (!hasCurrentInList && selectedValue.length > 0) {
        fragment.insertBefore(
          makeOpt(selectedValue, selectedValue, true),
          fragment.children[1] ?? null
        );
      }
      langSelect.replaceChildren(fragment);
      langSelect.value = resolvedValue;
    };
    langSelect.addEventListener('mousedown', ensureAllOptionsPopulated);
    langSelect.addEventListener('focus', ensureAllOptionsPopulated);

    langSelect.addEventListener('change', () => {
      const openLine = view.state.doc.lineAt(
        resolveDomPos(view, header, this.block.openLineFrom)
      );
      const parsed = parseFenceOpenFast(openLine.text);
      if (!parsed) return;
      const suffix = parsed.infoRest ? ` ${parsed.infoRest}` : '';
      const nextLineText = `${parsed.indent}${parsed.fenceStr}${langSelect.value}${suffix}`;
      if (nextLineText !== openLine.text) {
        view.dispatch({ changes: { from: openLine.from, to: openLine.to, insert: nextLineText } });
      }
    });

    const actions = el('div', 'beread-lp-code-actions');
    const wrapBtn = createActionButton(
      'beread-lp-code-btn beread-lp-code-wrap-btn' + (this.noWrap ? ' is-active' : ''),
      this.noWrap ? t('不换行', 'No Wrap') : t('换行', 'Wrap'),
      () => {
        const liveBlock = findLiveBlockAtDom(view, header, 'code');
        view.dispatch({
          effects: toggleCodeWrapEffect.of(liveBlock ? liveBlock.key : this.block.key),
        });
      },
      {
        title: this.noWrap
          ? t('切换为自动换行', 'Switch to Line Wrap')
          : t('切换为水平滚动', 'Switch to Horizontal Scroll'),
        ariaPressed: this.noWrap ? 'true' : 'false',
      }
    );
    const copyBtn = createActionButton(
      'beread-lp-code-btn beread-lp-code-copy-btn',
      t('复制', 'Copy'),
      () => {
        copyWithButtonFeedback(header, copyBtn, extractLiveCodeBody(view, header, this.block));
      }
    );
    actions.append(wrapBtn, copyBtn);

    const bar = el('div', 'beread-lp-code-header-bar');
    bar.append(langSelect, actions);
    header.appendChild(bar);
    return header;
  }

  destroy(dom: HTMLElement): void {
    clearWidgetCopyTimer(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 4b: DiagramBlockWidget (Mermaid & KaTeX display math)
// ---------------------------------------------------------------------------

interface DiagramDomState {
  wrap: HTMLElement;
  block: DiagramBlockDescriptor;
  view: EditorView;
  diagramKind: 'mermaid' | 'math';
  code: string;
  colorMode: RichMediaColorMode;
  locale: ResolvedLocale;
  blockKey: string;
  bodyEl: HTMLDivElement;
  renderSeq: number;
  destroyed: boolean;
}

const diagramDomStates = new WeakMap<HTMLElement, DiagramDomState>();

class DiagramBlockWidget extends WidgetType {
  private readonly contentHash: string;
  private readonly locale: ResolvedLocale = getResolvedLocale();

  constructor(
    private readonly block: DiagramBlockDescriptor,
    private readonly colorMode: RichMediaColorMode,
    private readonly filePath = ''
  ) {
    super();
    this.contentHash = hashStringFnv1a(block.code);
  }

  private get heightCacheKey(): string {
    return `diagram:${this.filePath}:${this.block.diagramKind}:${this.contentHash}`;
  }

  get estimatedHeight(): number {
    return getCachedWidgetHeight(this.heightCacheKey, 180);
  }

  eq(other: DiagramBlockWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.locale === other.locale &&
      this.block.diagramKind === other.block.diagramKind &&
      this.block.code === other.block.code &&
      this.block.rawLabel === other.block.rawLabel &&
      this.colorMode === other.colorMode
    );
  }

  private static peekCachedHtml(
    diagramKind: 'mermaid' | 'math',
    code: string,
    colorMode: RichMediaColorMode
  ): string | null {
    if (code.trim().length === 0) return null;
    if (diagramKind === 'mermaid') {
      const cached = peekCachedMermaid(code, colorMode);
      return cached && cached.svg && !cached.error ? cached.svg : null;
    }
    const cached = peekCachedKatex(code, true);
    return cached && cached.html && !cached.error ? cached.html : null;
  }

  private static renderContent(state: DiagramDomState, isInitialMount = false): boolean {
    const seq = ++state.renderSeq;
    const { diagramKind, code, colorMode, bodyEl } = state;

    if (code.trim().length === 0) {
      state.wrap.style.minHeight = '';
      delete state.wrap.dataset.heightPending;
      bodyEl.classList.remove('is-error', 'is-loading');
      bodyEl.replaceChildren(
        el(
          'div',
          'beread-lp-diagram-empty',
          diagramKind === 'mermaid'
            ? t('空 Mermaid 图表', 'Empty Mermaid diagram')
            : t('空数学公式', 'Empty math formula')
        )
      );
      return true;
    }

    const cachedHtml = DiagramBlockWidget.peekCachedHtml(diagramKind, code, colorMode);
    if (cachedHtml !== null) {
      state.wrap.style.minHeight = '';
      delete state.wrap.dataset.heightPending;
      bodyEl.classList.remove('is-loading', 'is-error');
      bodyEl.innerHTML = cachedHtml;
      return true;
    }

    if (isInitialMount) {
      bodyEl.replaceChildren(
        el(
          'div',
          'beread-lp-diagram-loading',
          diagramKind === 'mermaid'
            ? t('正在渲染图表…', 'Rendering diagram…')
            : t('正在渲染公式…', 'Rendering formula…')
        )
      );
    }
    bodyEl.classList.add('is-loading');
    bodyEl.classList.remove('is-error');

    const show = (html: string | null | undefined, error?: string | null) => {
      if (state.destroyed || state.renderSeq !== seq) return;
      bodyEl.classList.remove('is-loading');
      if (html && !error) {
        bodyEl.innerHTML = html;
      } else {
        bodyEl.classList.add('is-error');
        const errDetail = error ?? t('未知错误', 'Unknown error');
        const errMsg =
          diagramKind === 'mermaid'
            ? t('Mermaid 渲染失败：{error}', 'Failed to render Mermaid diagram: {error}', {
                error: errDetail,
              })
            : t('公式渲染失败：{error}', 'Failed to render math formula: {error}', {
                error: errDetail,
              });
        bodyEl.replaceChildren(
          el('div', 'beread-lp-diagram-error-msg', errMsg),
          el('pre', 'beread-lp-diagram-error-src', code)
        );
      }
      state.wrap.style.minHeight = '';
      delete state.wrap.dataset.heightPending;
    };

    if (diagramKind === 'mermaid') {
      void renderMermaidToSvg(code, colorMode).then((r) => show(r.svg, r.error));
    } else {
      void renderKatexToHtml(code, true).then((r) => show(r.html, r.error));
    }
    return false;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('div', `beread-lp-diagram beread-lp-diagram-${this.block.diagramKind}`);
    wrap.dataset.blockKey = this.block.key;

    const toolbar = el('div', 'beread-lp-diagram-toolbar');
    const editBtn = createActionButton('beread-lp-diagram-btn', t('编辑源码', 'Edit Source'), () => {
      const liveBlock = findLiveBlockAtDom(view, wrap, 'diagram');
      const st = diagramDomStates.get(wrap);
      view.dispatch({
        effects: toggleRawBlockEffect.of(
          liveBlock ? liveBlock.key : st ? st.blockKey : this.block.key
        ),
      });
    });
    const copyBtn = createActionButton('beread-lp-diagram-btn', t('复制', 'Copy'), () => {
      const liveBlock = findLiveBlockAtDom(view, wrap, 'diagram');
      const st = diagramDomStates.get(wrap);
      copyWithButtonFeedback(
        wrap,
        copyBtn,
        liveBlock ? liveBlock.code : st ? st.code : this.block.code
      );
    });
    toolbar.append(editBtn, copyBtn);

    const bodyEl = el('div', 'beread-lp-diagram-body');
    bodyEl.style.cursor = 'pointer';

    const state: DiagramDomState = {
      wrap,
      block: this.block,
      view,
      diagramKind: this.block.diagramKind,
      code: this.block.code,
      colorMode: this.colorMode,
      locale: this.locale,
      blockKey: this.block.key,
      bodyEl,
      renderSeq: 0,
      destroyed: false,
    };
    diagramDomStates.set(wrap, state);
    const renderedSync = DiagramBlockWidget.renderContent(state, true);

    bodyEl.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest('button, .beread-lp-diagram-toolbar, a')) {
        return;
      }
      focusBlockSourceOnClick(
        e,
        bodyEl,
        state.view,
        findLiveBlockAtDom(state.view, wrap, 'diagram') ?? state.block
      );
    });

    const card = el('div', 'beread-lp-diagram-card');
    card.append(toolbar, bodyEl);
    wrap.appendChild(card);
    if (!renderedSync && !holdMeasuredHeight(wrap, this.heightCacheKey)) {
      wrap.style.minHeight = `${this.estimatedHeight}px`;
      wrap.dataset.heightPending = 'true';
    }
    observeWidgetResize(wrap, view, this.heightCacheKey);
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = diagramDomStates.get(dom);
    if (!state || state.blockKey !== this.block.key || state.locale !== this.locale) return false;
    const needsRender =
      state.diagramKind !== this.block.diagramKind ||
      state.code !== this.block.code ||
      state.colorMode !== this.colorMode;

    state.block = this.block;
    state.view = view;
    state.diagramKind = this.block.diagramKind;
    state.code = this.block.code;
    state.colorMode = this.colorMode;
    state.blockKey = this.block.key;
    dom.dataset.blockKey = this.block.key;
    dom.className = `beread-lp-diagram beread-lp-diagram-${this.block.diagramKind}`;
    observedElementCacheKeys.set(dom, this.heightCacheKey);

    if (needsRender) DiagramBlockWidget.renderContent(state);
    return true;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
    clearWidgetCopyTimer(dom);
    const state = diagramDomStates.get(dom);
    if (state) {
      state.destroyed = true;
      diagramDomStates.delete(dom);
    }
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 4c: RichFenceBlockWidget (E5 diff/patch & E7 dataview/dataviewjs)
// ---------------------------------------------------------------------------

interface RichFenceDomState {
  block: CodeBlockDescriptor;
  view: EditorView;
  locale: ResolvedLocale;
}

const richFenceDomStates = new WeakMap<HTMLElement, RichFenceDomState>();

function localizeRichFenceDom(root: HTMLElement): void {
  const copyLabel = t('复制', 'Copy');
  const copyAria = t('复制代码', 'Copy Code');
  for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-beread-copy-code="true"]')) {
    if (!btn.classList.contains('is-copied')) btn.textContent = copyLabel;
    btn.setAttribute('aria-label', copyAria);
  }
  const dvTitle = t('Dataview 静态语义视图', 'Dataview Static Query View');
  for (const titleEl of root.querySelectorAll<HTMLElement>('.beread-dv-title')) {
    titleEl.textContent = dvTitle;
  }
}

class RichFenceBlockWidget extends WidgetType {
  private readonly contentHash: string;
  private readonly locale: ResolvedLocale = getResolvedLocale();

  constructor(
    private readonly block: CodeBlockDescriptor,
    private readonly filePath = ''
  ) {
    super();
    this.contentHash = hashStringFnv1a(block.codeBody);
  }

  private get heightCacheKey(): string {
    return `rich-fence:${this.filePath}:${this.block.richKind ?? 'code'}:${this.contentHash}`;
  }

  get estimatedHeight(): number {
    const body = this.block.codeBody;
    const lineCount = body.length === 0 ? 0 : body.split('\n').length;
    const fallback = Math.min(900, Math.max(96, 52 + lineCount * 22));
    return getCachedWidgetHeight(this.heightCacheKey, fallback);
  }

  eq(other: RichFenceBlockWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.locale === other.locale &&
      this.block.richKind === other.block.richKind &&
      this.block.lang === other.block.lang &&
      this.block.codeBody === other.block.codeBody
    );
  }

  private static classFor(richKind?: CodeBlockDescriptor['richKind']): string {
    return richKind === 'diff'
      ? 'beread-lp-rich-fence beread-lp-diff-widget'
      : 'beread-lp-rich-fence beread-lp-dataview-widget';
  }

  private static renderInnerHtml(block: CodeBlockDescriptor): string {
    if (block.richKind === 'diff') {
      return formatDiffCodeBlockHtml(block.codeBody, { lang: block.lang || 'diff' });
    }
    const dvKind: DataviewBlockKind =
      block.richKind === 'dataviewjs' ? 'dataviewjs' : 'dataview';
    return formatDataviewCardHtml(block.codeBody, dvKind);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('div', RichFenceBlockWidget.classFor(this.block.richKind));
    wrap.dataset.blockKey = this.block.key;
    wrap.dataset.richKind = this.block.richKind ?? '';
    wrap.innerHTML = RichFenceBlockWidget.renderInnerHtml(this.block);
    if (this.locale !== 'zh-CN') localizeRichFenceDom(wrap);

    const state: RichFenceDomState = { block: this.block, view, locale: this.locale };
    richFenceDomStates.set(wrap, state);

    wrap.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const copyBtn = target?.closest<HTMLButtonElement>('[data-beread-copy-code="true"]');
      if (copyBtn) {
        e.preventDefault();
        e.stopPropagation();
        const liveBlock = findLiveBlockAtDom(state.view, wrap, 'code') ?? state.block;
        copyWithButtonFeedback(wrap, copyBtn, liveBlock.codeBody);
        return;
      }
      if (target?.closest('button, a')) return;
      focusBlockSourceOnClick(
        e,
        wrap,
        state.view,
        findLiveBlockAtDom(state.view, wrap, 'code') ?? state.block
      );
    });

    observeWidgetResize(wrap, view, this.heightCacheKey);
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = richFenceDomStates.get(dom);
    if (!state) return false;
    const needsRender =
      state.block.richKind !== this.block.richKind ||
      state.block.lang !== this.block.lang ||
      state.block.codeBody !== this.block.codeBody;
    const localeChanged = state.locale !== this.locale;
    state.block = this.block;
    state.view = view;
    state.locale = this.locale;
    dom.dataset.blockKey = this.block.key;
    dom.dataset.richKind = this.block.richKind ?? '';
    dom.className = RichFenceBlockWidget.classFor(this.block.richKind);
    observedElementCacheKeys.set(dom, this.heightCacheKey);
    if (needsRender) {
      dom.innerHTML = RichFenceBlockWidget.renderInnerHtml(this.block);
      if (this.locale !== 'zh-CN') localizeRichFenceDom(dom);
    } else if (localeChanged) {
      localizeRichFenceDom(dom);
    }
    return true;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
    clearWidgetCopyTimer(dom);
    richFenceDomStates.delete(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 7: MediaBlockWidget (standalone video / audio / pdf live cards)
// ---------------------------------------------------------------------------

interface MediaDomState {
  block: MediaBlockDescriptor;
  view: EditorView;
  resolvedUrl: string;
  locale: ResolvedLocale;
  destroyCard: () => void;
}

const mediaDomStates = new WeakMap<HTMLElement, MediaDomState>();

export interface MediaSourceResolverConfig {
  resolveAssetUrl?: (rawSrc: string) => string;
  resolveWikilinkAsset?: (target: string) => string;
  getFilePath?: () => string;
  getVaultPath?: () => string;
}

const mediaWikilinkTreeCache = new WeakMap<TreeNode[], Map<string, string | null>>();

function resolveWikilinkMediaPathMemoized(
  tree: TreeNode[],
  cleanTarget: string,
  filePath: string,
  vaultPath: string
): string | null {
  let cache = mediaWikilinkTreeCache.get(tree);
  if (!cache) {
    cache = new Map();
    mediaWikilinkTreeCache.set(tree, cache);
  }
  const cacheKey = `${vaultPath}\0${filePath}\0${cleanTarget}`;
  const hit = cache.get(cacheKey);
  if (hit !== undefined) return hit;
  const resolved = resolveWikilinkTarget(cleanTarget, '', tree, filePath, vaultPath);
  const path = resolved.exists && resolved.path ? resolved.path : null;
  cache.set(cacheKey, path);
  return path;
}

export function resolveLivePreviewMediaSource(
  rawSrc: string,
  isWikilink: boolean,
  config: MediaSourceResolverConfig
): { resolvedUrl: string; binaryTarget: string } {
  const cleanTarget = stripMediaUrlHash(rawSrc).trim();
  if (!cleanTarget) return { resolvedUrl: '', binaryTarget: '' };
  if (isWikilink) {
    if (config.resolveWikilinkAsset) {
      return {
        resolvedUrl: config.resolveWikilinkAsset(cleanTarget),
        binaryTarget: cleanTarget,
      };
    }
    const vaultState = useVaultStore.getState();
    const filePath = config.getFilePath ? config.getFilePath() : (vaultState.activePath ?? '');
    const vaultPath = config.getVaultPath ? config.getVaultPath() : vaultState.vaultPath;
    if (!config.resolveAssetUrl) {
      return {
        resolvedUrl: resolveVaultWikilinkAsset(cleanTarget, vaultState.tree, filePath, vaultPath),
        binaryTarget: cleanTarget,
      };
    }
    if (vaultState.tree.length > 0) {
      const resolvedPath = resolveWikilinkMediaPathMemoized(
        vaultState.tree,
        cleanTarget,
        filePath,
        vaultPath
      );
      if (resolvedPath) {
        return {
          resolvedUrl: config.resolveAssetUrl(resolvedPath),
          binaryTarget: resolvedPath,
        };
      }
    }
  }
  return {
    resolvedUrl: config.resolveAssetUrl ? config.resolveAssetUrl(cleanTarget) : cleanTarget,
    binaryTarget: cleanTarget,
  };
}

function syncMediaCardEditButtonLocale(root: HTMLElement): void {
  const editLabel = t('编辑源码', 'Edit Source');
  const btn = root.querySelector<HTMLButtonElement>('.cm-lp-media-edit-btn');
  if (btn) {
    btn.textContent = editLabel;
    btn.title = editLabel;
    btn.setAttribute('aria-label', editLabel);
  }
}

class MediaBlockWidget extends WidgetType {
  private readonly filePath: string;
  private readonly heightCacheKey: string;
  private readonly locale: ResolvedLocale = getResolvedLocale();
  private resolvedSourceCache: { resolvedUrl: string; binaryTarget: string } | null = null;

  constructor(
    private readonly block: MediaBlockDescriptor,
    private readonly config: BlockWidgetsConfig
  ) {
    super();
    this.filePath = config.getFilePath();
    this.heightCacheKey = `media:${this.filePath}:${block.mediaKind}:${block.rawText}`;
  }

  private resolveSource(): { resolvedUrl: string; binaryTarget: string } {
    if (!this.resolvedSourceCache) {
      this.resolvedSourceCache = resolveLivePreviewMediaSource(
        this.block.src,
        this.block.isWikilink,
        this.config
      );
    }
    return this.resolvedSourceCache;
  }

  get estimatedHeight(): number {
    const fallback =
      this.block.mediaKind === 'audio' ? 96 : this.block.mediaKind === 'pdf' ? 576 : 320;
    return getCachedWidgetHeight(this.heightCacheKey, fallback);
  }

  eq(other: MediaBlockWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.locale === other.locale &&
      this.block.mediaKind === other.block.mediaKind &&
      this.block.rawText === other.block.rawText &&
      this.config.resolveAssetUrl === other.config.resolveAssetUrl &&
      this.config.resolveWikilinkAsset === other.config.resolveWikilinkAsset
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const { resolvedUrl, binaryTarget } = this.resolveSource();
    const meta = parseMediaEmbedMeta(
      this.block.src,
      this.block.altOrAlias,
      this.block.heading
    );
    const wrap = el('div', 'cm-lp-media-block-wrap');
    wrap.dataset.blockKey = this.block.key;
    wrap.dataset.mediaKind = this.block.mediaKind;

    const state: MediaDomState = {
      block: this.block,
      view,
      resolvedUrl,
      locale: this.locale,
      destroyCard: () => {},
    };
    mediaDomStates.set(wrap, state);

    const { card, destroy } = createMediaCardDom({
      variant: 'block',
      mediaKind: this.block.mediaKind,
      rawSrc: this.block.src,
      resolvedUrl,
      binaryTarget,
      meta,
      readBinaryBase64: this.config.readBinaryBase64,
      onEditSource: () => {
        const live = findLiveBlockAtDom(state.view, wrap, 'media') ?? state.block;
        state.view.dispatch({
          selection: EditorSelection.cursor(live.from),
          scrollIntoView: true,
        });
        state.view.focus();
      },
    });
    syncMediaCardEditButtonLocale(card);
    state.destroyCard = destroy;
    wrap.appendChild(card);
    observeWidgetResize(wrap, view, this.heightCacheKey);
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = mediaDomStates.get(dom);
    if (
      !state ||
      state.block.rawText !== this.block.rawText ||
      state.block.mediaKind !== this.block.mediaKind ||
      state.resolvedUrl !== this.resolveSource().resolvedUrl
    ) {
      return false;
    }
    if (state.locale !== this.locale) {
      state.locale = this.locale;
      syncMediaCardEditButtonLocale(dom);
    }
    state.block = this.block;
    state.view = view;
    dom.dataset.blockKey = this.block.key;
    observedElementCacheKeys.set(dom, this.heightCacheKey);
    return true;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
    const state = mediaDomStates.get(dom);
    if (state) {
      state.destroyCard();
      mediaDomStates.delete(dom);
    }
  }

  ignoreEvent(event: Event): boolean {
    return !(event.target as HTMLElement | null)?.closest('.cm-lp-media-edit-btn');
  }
}

// ---------------------------------------------------------------------------
// Decoration builder & StateField factory
// ---------------------------------------------------------------------------

const noWrapCodeLineDeco = Decoration.line({ class: 'is-no-wrap' });
const fmRawLineDeco = Decoration.line({ class: 'beread-lp-fm-raw-line' });
const fmRawLineFirstDeco = Decoration.line({ class: 'beread-lp-fm-raw-line is-first' });
const fmRawLineLastDeco = Decoration.line({ class: 'beread-lp-fm-raw-line is-last' });
const fmRawLineSingleDeco = Decoration.line({ class: 'beread-lp-fm-raw-line is-first is-last' });

function buildBlockDecorations(
  doc: Text,
  blocks: readonly BlockDescriptor[],
  rawOverrideKeys: ReadonlySet<string>,
  noWrapCodeKeys: ReadonlySet<string>,
  selection: EditorSelection,
  config: BlockWidgetsConfig
): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const colorMode = config.getColorMode();
  const filePath = config.getFilePath();

  const pushRawBar = (key: string, label: string, from: number, to: number) => {
    ranges.push(
      Decoration.widget({
        widget: new RawPreviewBarWidget(key, label, from, to),
        block: true,
        side: -1,
      }).range(from)
    );
  };
  const pushBlockReplace = (widget: WidgetType, from: number, to: number) => {
    ranges.push(Decoration.replace({ widget, block: true }).range(from, to));
  };

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    switch (block.kind) {
      case 'frontmatter': {
        if (selectionOverlaps(selection, block.from, block.to)) {
          const endLine = Math.min(doc.lines, block.endLine);
          for (let ln = block.startLine; ln <= endLine; ln++) {
            const isFirst = ln === block.startLine;
            const isLast = ln === endLine;
            const deco =
              isFirst && isLast
                ? fmRawLineSingleDeco
                : isFirst
                  ? fmRawLineFirstDeco
                  : isLast
                    ? fmRawLineLastDeco
                    : fmRawLineDeco;
            ranges.push(deco.range(doc.line(ln).from));
          }
        } else {
          const targetCursorPos =
            block.startLine + 1 <= doc.lines
              ? doc.line(block.startLine + 1).from
              : block.from;
          pushBlockReplace(
            new CollapsedFrontmatterPillWidget(
              formatFrontmatterPillSummary(extractFrontmatterKeys(block.yamlBody)),
              targetCursorPos
            ),
            block.from,
            block.to
          );
        }
        break;
      }
      case 'html': {
        pushBlockReplace(
          new HtmlBlockWidget(block.slice, config, block.from, block.to),
          block.from,
          block.to
        );
        break;
      }
      case 'table': {
        if (rawOverrideKeys.has(block.key)) {
          pushRawBar(block.key, t('表格源码', 'Table Source'), block.from, block.to);
        } else {
          pushBlockReplace(
            new TableBlockWidget(block, filePath, config.onOpenLink, config.resolveAssetUrl),
            block.from,
            block.to
          );
        }
        break;
      }
      case 'code': {
        if (block.richKind !== undefined && !selectionOverlaps(selection, block.from, block.to)) {
          pushBlockReplace(new RichFenceBlockWidget(block, filePath), block.from, block.to);
          break;
        }
        const noWrap = noWrapCodeKeys.has(block.key);
        ranges.push(
          Decoration.widget({
            widget: new CodeHeaderWidget(block, noWrap),
            block: true,
            side: -1,
          }).range(block.from)
        );
        if (noWrap) {
          const endLine = Math.min(doc.lines, block.endLine);
          for (let ln = block.startLine; ln <= endLine; ln++) {
            ranges.push(noWrapCodeLineDeco.range(doc.line(ln).from));
          }
        }
        break;
      }
      case 'diagram': {
        if (rawOverrideKeys.has(block.key)) {
          const diagramRawLabel =
            block.rawLabel === 'Mermaid 源码'
              ? t('Mermaid 源码', 'Mermaid Source')
              : block.rawLabel === '公式源码'
                ? t('公式源码', 'Math Source')
                : block.rawLabel;
          pushRawBar(block.key, diagramRawLabel, block.from, block.to);
        } else if (!selectionOverlaps(selection, block.from, block.to)) {
          pushBlockReplace(new DiagramBlockWidget(block, colorMode, filePath), block.from, block.to);
        }
        break;
      }
      case 'media': {
        if (!selectionOverlaps(selection, block.from, block.to)) {
          pushBlockReplace(new MediaBlockWidget(block, config), block.from, block.to);
        }
        break;
      }
    }
  }

  return Decoration.set(ranges, true);
}

const SAFE_FAST_PATH_MAX_TOUCHED_LINES = 64;
const FRONTMATTER_FAST_PATH_LINE_LIMIT = 200;

function startsFenceDelimiter(lineText: string): boolean {
  const indent = countLeadingSpaces(lineText);
  if (indent > 3 || indent + 3 > lineText.length) return false;
  const ch = lineText.charCodeAt(indent);
  return (
    (ch === 96 || ch === 126) &&
    lineText.charCodeAt(indent + 1) === ch &&
    lineText.charCodeAt(indent + 2) === ch
  );
}

function isFrontmatterDelimiterLine(lineText: string, lineNumber: number): boolean {
  if (lineNumber > FRONTMATTER_FAST_PATH_LINE_LIMIT) return false;
  return lineNumber === 1
    ? isFrontmatterOpenLine(lineText)
    : matchFrontmatterCloseLine(lineText) !== null;
}

function hasProseStructuralBlockTrigger(lineText: string, lineNumber: number): boolean {
  return (
    startsFenceDelimiter(lineText) ||
    lineText.indexOf('$$') !== -1 ||
    lineText.indexOf('![') !== -1 ||
    looksLikeTopLevelHtmlTag(lineText) ||
    hasUnescapedPipe(lineText) ||
    isFrontmatterDelimiterLine(lineText, lineNumber)
  );
}

function touchesHtmlTrailingBlankLine(
  oldDoc: Text,
  b: HtmlBlockDescriptor,
  startLineA: number,
  endLineA: number
): boolean {
  if (b.to >= oldDoc.length) return false;
  const afterLine = oldDoc.lineAt(b.to).number + 1;
  return (
    afterLine <= oldDoc.lines &&
    startLineA <= afterLine &&
    endLineA >= afterLine &&
    oldDoc.line(afterLine).text.trim().length === 0
  );
}

function anyLineInRange(
  doc: Text,
  startLine: number,
  endLine: number,
  predicate: (text: string, ln: number) => boolean
): boolean {
  for (let ln = startLine; ln <= endLine; ln++) {
    if (predicate(doc.line(ln).text, ln)) return true;
  }
  return false;
}

function isSafePlainTextEdit(
  blocks: readonly BlockDescriptor[],
  tr: Transaction
): boolean {
  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;
  const hasUnclosedFrontmatterCandidate =
    blocks[0]?.kind !== 'frontmatter' &&
    ((oldDoc.lines >= 1 && isFrontmatterOpenLine(oldDoc.line(1).text)) ||
      (newDoc.lines >= 1 && isFrontmatterOpenLine(newDoc.line(1).text)));
  let safe = true;

  tr.changes.iterChanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    const startLineA = oldDoc.lineAt(fromA).number;
    const endLineA = oldDoc.lineAt(toA).number;
    const startLineB = newDoc.lineAt(fromB).number;
    const endLineB = newDoc.lineAt(toB).number;

    if (
      endLineA - startLineA > SAFE_FAST_PATH_MAX_TOUCHED_LINES ||
      endLineB - startLineB > SAFE_FAST_PATH_MAX_TOUCHED_LINES
    ) {
      safe = false;
      return;
    }

    let insideCodeBlock = false;
    for (const b of blocks) {
      if (fromA <= b.to && toA >= b.from) {
        if (b.kind === 'code' && b.endLine > b.startLine) {
          const closeLineA = oldDoc.line(b.endLine);
          const fenceChar: '`' | '~' = b.fenceStr.charCodeAt(0) === 126 ? '~' : '`';
          if (
            isFenceCloseFast(closeLineA.text, fenceChar, b.fenceStr.length) &&
            fromA > b.openLineTo &&
            toA < closeLineA.from
          ) {
            insideCodeBlock = true;
            continue;
          }
        }
        safe = false;
        return;
      }
      if (b.kind === 'html' && touchesHtmlTrailingBlankLine(oldDoc, b, startLineA, endLineA)) {
        safe = false;
        return;
      }
    }

    const linePred = insideCodeBlock
      ? (text: string) => startsFenceDelimiter(text)
      : (text: string, ln: number) =>
          hasProseStructuralBlockTrigger(text, ln) ||
          (hasUnclosedFrontmatterCandidate && ln > 1 && matchFrontmatterCloseLine(text) !== null);

    if (
      anyLineInRange(oldDoc, startLineA, endLineA, linePred) ||
      anyLineInRange(newDoc, startLineB, endLineB, linePred)
    ) {
      safe = false;
    }
  });

  return safe;
}

function updateBlockKeyForStartLine(block: BlockDescriptor, startLine: number): string {
  switch (block.kind) {
    case 'frontmatter':
      return 'frontmatter:1';
    case 'html':
      return `html:${block.slice.blockId}:${startLine}`;
    case 'table':
      return `table:${startLine}`;
    case 'code':
      return `code:${startLine}`;
    case 'diagram':
      return block.diagramKind === 'mermaid'
        ? `mermaid:${startLine}`
        : block.key.startsWith('math-fence:')
          ? `math-fence:${startLine}`
          : `math:${startLine}`;
    case 'media':
      return `media:${startLine}`;
  }
}

function canReuseHtmlBlocks(
  prevBlocks: readonly BlockDescriptor[],
  tr: Transaction
): boolean {
  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;
  let reusable = true;

  tr.changes.iterChanges((fromA, toA, fromB, toB) => {
    if (!reusable) return;
    const startLineA = oldDoc.lineAt(fromA).number;
    const endLineA = oldDoc.lineAt(toA).number;
    const startLineB = newDoc.lineAt(fromB).number;
    const endLineB = newDoc.lineAt(toB).number;

    if (
      endLineA - startLineA > SAFE_FAST_PATH_MAX_TOUCHED_LINES ||
      endLineB - startLineB > SAFE_FAST_PATH_MAX_TOUCHED_LINES
    ) {
      reusable = false;
      return;
    }

    for (const b of prevBlocks) {
      if (b.kind === 'html') {
        if (
          (fromA <= b.to && toA >= b.from) ||
          touchesHtmlTrailingBlankLine(oldDoc, b, startLineA, endLineA)
        ) {
          reusable = false;
          return;
        }
      } else if (b.kind === 'frontmatter' && fromA <= b.to && toA >= b.from) {
        reusable = false;
        return;
      }
    }

    const htmlLineHazard = (text: string, ln: number) =>
      ln === 1 ||
      startsFenceDelimiter(text) ||
      text.indexOf('<') !== -1 ||
      isFrontmatterDelimiterLine(text, ln);

    if (
      anyLineInRange(oldDoc, startLineA, endLineA, htmlLineHazard) ||
      anyLineInRange(newDoc, startLineB, endLineB, htmlLineHazard)
    ) {
      reusable = false;
    }
  });

  return reusable;
}

function scanDocumentBlocksIncremental(
  prevBlocks: readonly BlockDescriptor[],
  tr: Transaction
): BlockDescriptor[] {
  if (!canReuseHtmlBlocks(prevBlocks, tr)) return scanDocumentBlocks(tr.state.doc);
  const { nonHtmlBlocks } = scanNonHtmlBlocks(tr.state.doc);
  const prevHtmlBlocks = prevBlocks.filter((b): b is HtmlBlockDescriptor => b.kind === 'html');
  if (prevHtmlBlocks.length === 0) return nonHtmlBlocks;
  const mappedHtmlBlocks = shiftBlocksFrom(
    prevHtmlBlocks,
    0,
    tr.changes,
    tr.startState.doc,
    tr.state.doc
  ) as HtmlBlockDescriptor[];
  return mergeNonHtmlAndHtmlBlocks(nonHtmlBlocks, mappedHtmlBlocks);
}

function remapBlockKeySet(
  keys: ReadonlySet<string>,
  prevBlocks: readonly BlockDescriptor[],
  nextBlocks: readonly BlockDescriptor[],
  changes: ChangeDesc,
  oldDoc: Text,
  newDoc: Text
): ReadonlySet<string> {
  if (keys.size === 0) return keys;
  const prevByKey = new Map(prevBlocks.map((b) => [b.key, b]));
  let changed = false;
  const remapped = new Set<string>();

  for (const oldKey of keys) {
    const oldBlock = prevByKey.get(oldKey);
    let nextKey = oldKey;

    if (oldBlock) {
      const mappedFrom = changes.mapPos(oldBlock.from, 1);
      const mappedFromLeft = changes.mapPos(oldBlock.from, -1);
      const mappedTo = Math.max(mappedFrom, changes.mapPos(oldBlock.to, -1));

      let matched: BlockDescriptor | null = null;
      for (const candidate of nextBlocks) {
        if (candidate.kind !== oldBlock.kind) continue;
        if (
          candidate.kind === 'diagram' &&
          oldBlock.kind === 'diagram' &&
          candidate.diagramKind !== oldBlock.diagramKind
        ) {
          continue;
        }
        if (candidate.from === mappedFrom || candidate.from === mappedFromLeft) {
          matched = candidate;
          break;
        }
        if (rangesOverlap(candidate.from, candidate.to, mappedFrom, mappedTo) && matched === null) {
          matched = candidate;
        }
      }

      nextKey = matched
        ? matched.key
        : updateBlockKeyForStartLine(
            oldBlock,
            newDoc.lineAt(clampPos(mappedFrom, newDoc.length)).number
          );
    } else {
      const colonIdx = oldKey.lastIndexOf(':');
      if (colonIdx > 0) {
        const oldLineNum = Number(oldKey.slice(colonIdx + 1));
        if (Number.isInteger(oldLineNum) && oldLineNum >= 1 && oldLineNum <= oldDoc.lines) {
          const mappedPos = changes.mapPos(oldDoc.line(oldLineNum).from, 1);
          nextKey = `${oldKey.slice(0, colonIdx)}:${newDoc.lineAt(clampPos(mappedPos, newDoc.length)).number}`;
        }
      }
    }

    if (nextKey !== oldKey) changed = true;
    remapped.add(nextKey);
  }

  return changed ? remapped : keys;
}

function didNoWrapCodeLineCountChange(
  prevBlocks: readonly BlockDescriptor[],
  nextBlocks: readonly BlockDescriptor[],
  noWrapCodeKeys: ReadonlySet<string>
): boolean {
  if (noWrapCodeKeys.size === 0 || prevBlocks.length !== nextBlocks.length) return false;
  for (let i = 0; i < prevBlocks.length; i++) {
    const prev = prevBlocks[i];
    const next = nextBlocks[i];
    if (
      prev.kind === 'code' &&
      next.kind === 'code' &&
      noWrapCodeKeys.has(next.key) &&
      next.endLine - next.startLine !== prev.endLine - prev.startLine
    ) {
      return true;
    }
  }
  return false;
}

function shiftBlocksFrom(
  blocks: readonly BlockDescriptor[],
  startIndex: number,
  changes: ChangeDesc,
  oldDoc: Text,
  newDoc: Text,
  out?: BlockDescriptor[]
): BlockDescriptor[] {
  if (startIndex >= blocks.length) return out ?? (blocks as BlockDescriptor[]);

  let hasHtmlBlocks = false;
  for (let i = startIndex; i < blocks.length; i++) {
    if (blocks[i].kind === 'html') {
      hasHtmlBlocks = true;
      break;
    }
  }

  const utf8SliceLen = (doc: Text, from: number, to: number) => {
    if (to <= from) return 0;
    const s = doc.sliceString(from, to);
    return charOffsetToByteOffset(s, s.length);
  };

  const changedRanges: Array<{
    fromA: number;
    toA: number;
    fromB: number;
    toB: number;
    byteDelta: number;
  }> = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    const byteDelta = hasHtmlBlocks
      ? utf8SliceLen(newDoc, fromB, toB) - utf8SliceLen(oldDoc, fromA, toA)
      : 0;
    changedRanges.push({ fromA, toA, fromB, toB, byteDelta });
  });

  const mapped: BlockDescriptor[] = out ?? new Array(blocks.length);
  if (!out) {
    for (let i = 0; i < startIndex; i++) mapped[i] = blocks[i];
  }

  for (let i = startIndex; i < blocks.length; i++) {
    const block = blocks[i];
    const from = changes.mapPos(block.from, 1);
    const to = Math.max(from, changes.mapPos(block.to, -1));

    if (block.kind === 'html') {
      let byteDelta = 0;
      for (const ch of changedRanges) {
        if (ch.fromA >= block.from && ch.fromB >= from) break;
        if (ch.toA <= block.from && ch.toB <= from) {
          byteDelta += ch.byteDelta;
        } else {
          byteDelta +=
            utf8SliceLen(newDoc, ch.fromB, Math.min(ch.toB, from)) -
            utf8SliceLen(oldDoc, ch.fromA, Math.min(ch.toA, block.from));
        }
      }

      const lineDelta =
        newDoc.lineAt(from).number -
        oldDoc.lineAt(Math.min(block.from, oldDoc.length)).number;

      if (from === block.from && to === block.to && byteDelta === 0 && lineDelta === 0) {
        mapped[i] = block;
        continue;
      }

      const nextSliceStart = Math.max(1, block.slice.startLine + lineDelta);
      const fileStartByte = Math.max(0, block.slice.fileStartByte + byteDelta);
      mapped[i] = {
        ...block,
        key: lineDelta === 0 ? block.key : updateBlockKeyForStartLine(block, nextSliceStart),
        from,
        to,
        slice: {
          ...block.slice,
          fileStartByte,
          fileEndByte: Math.max(fileStartByte, block.slice.fileEndByte + byteDelta),
          startLine: nextSliceStart,
          endLine: Math.max(nextSliceStart, block.slice.endLine + lineDelta),
        },
      };
      continue;
    }

    const startLine = newDoc.lineAt(from).number;
    const endLine = newDoc.lineAt(to).number;

    if (block.kind === 'code') {
      let bodyTouched = false;
      for (const ch of changedRanges) {
        if (ch.fromA > block.to) break;
        if (ch.toA >= block.from) {
          bodyTouched = true;
          break;
        }
      }
      if (
        !bodyTouched &&
        from === block.from &&
        to === block.to &&
        startLine === block.startLine &&
        endLine === block.endLine
      ) {
        mapped[i] = block;
        continue;
      }

      const openLineFrom = changes.mapPos(block.openLineFrom, 1);
      const openLineTo = Math.max(openLineFrom, changes.mapPos(block.openLineTo, -1));
      let codeBody = block.codeBody;
      if (bodyTouched) {
        const fenceChar: '`' | '~' = block.fenceStr.charCodeAt(0) === 126 ? '~' : '`';
        const hasClose =
          endLine > startLine &&
          isFenceCloseFast(newDoc.line(endLine).text, fenceChar, block.fenceStr.length);
        const bodyStartLine = startLine + 1;
        const bodyEndLine = hasClose ? endLine - 1 : endLine;
        codeBody =
          bodyStartLine <= bodyEndLine
            ? newDoc.sliceString(newDoc.line(bodyStartLine).from, newDoc.line(bodyEndLine).to)
            : '';
      }

      mapped[i] = {
        ...block,
        key: startLine === block.startLine ? block.key : updateBlockKeyForStartLine(block, startLine),
        from,
        to,
        startLine,
        endLine,
        openLineFrom,
        openLineTo,
        codeBody,
      };
      continue;
    }

    if (
      from === block.from &&
      to === block.to &&
      startLine === block.startLine &&
      endLine === block.endLine
    ) {
      mapped[i] = block;
      continue;
    }
    mapped[i] = {
      ...block,
      key: startLine === block.startLine ? block.key : updateBlockKeyForStartLine(block, startLine),
      from,
      to,
      startLine,
      endLine,
    };
  }
  return mapped;
}

/**
 * Fast in-place patch path for edits confined to a single existing `table` or
 * `frontmatter` descriptor. Re-parses only the targeted block and shifts
 * subsequent block offsets via `tr.changes`, returning `null` on any
 * structural ambiguity so callers fall back cleanly to `scanDocumentBlocks`.
 */
export function tryPatchSingleBlockInPlace(
  blocks: readonly BlockDescriptor[],
  tr: Transaction
): BlockDescriptor[] | null {
  if (blocks.length === 0 || !tr.docChanged) return null;

  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;
  let targetIdx = -1;
  let valid = true;
  const changedRanges: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = [];

  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!valid) return;
    if (targetIdx === -1) {
      let lo = 0;
      let hi = blocks.length - 1;
      let candidate = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (blocks[mid].from <= fromA) {
          candidate = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (candidate === -1 || (blocks[candidate].kind !== 'table' && blocks[candidate].kind !== 'frontmatter')) {
        valid = false;
        return;
      }
      targetIdx = candidate;
    }

    const target = blocks[targetIdx];
    if (
      fromA < target.from ||
      toA > target.to ||
      (fromA === target.from && toA === target.from) ||
      (fromA === target.to && toA === target.to)
    ) {
      valid = false;
      return;
    }
    changedRanges.push({ fromA, toA, fromB, toB });
  });

  if (!valid || changedRanges.length === 0 || targetIdx === -1) return null;
  const target = blocks[targetIdx];
  if (target.kind !== 'table' && target.kind !== 'frontmatter') return null;

  if (
    (targetIdx > 0 && blocks[targetIdx - 1].to >= target.from) ||
    (targetIdx + 1 < blocks.length && blocks[targetIdx + 1].from <= target.to)
  ) {
    return null;
  }

  const newFrom = tr.changes.mapPos(target.from, -1);
  const newTo = tr.changes.mapPos(target.to, 1);
  if (newTo <= newFrom || newFrom < 0 || newTo > newDoc.length) return null;

  const startLineObj = newDoc.lineAt(newFrom);
  const endLineObj = newDoc.lineAt(newTo);
  if (newFrom !== startLineObj.from || newTo !== endLineObj.to) return null;

  const newStartLine = startLineObj.number;
  const newEndLine = endLineObj.number;
  let patchedBlock: FrontmatterBlockDescriptor | TableBlockDescriptor;

  if (target.kind === 'frontmatter') {
    if (newStartLine !== 1 || newEndLine < 2 || !isFrontmatterOpenLine(startLineObj.text)) {
      return null;
    }
    const closeDelim = matchFrontmatterCloseLine(endLineObj.text);
    if (closeDelim === null) return null;

    for (const ch of changedRanges) {
      const editStartLn = newDoc.lineAt(ch.fromB).number;
      const editEndLn = newDoc.lineAt(ch.toB).number;
      if (
        anyLineInRange(
          newDoc,
          editStartLn,
          editEndLn,
          (lineText, ln) =>
            lineText.trim().length === 0 ||
            startsFenceDelimiter(lineText) ||
            looksLikeTopLevelHtmlTag(lineText) ||
            (ln > 1 && ln < newEndLine && matchFrontmatterCloseLine(lineText) !== null)
        )
      ) {
        return null;
      }
    }

    patchedBlock = {
      kind: 'frontmatter',
      key: 'frontmatter:1',
      from: newFrom,
      to: newTo,
      startLine: 1,
      endLine: newEndLine,
      rawText: newDoc.sliceString(newFrom, newTo),
      yamlBody:
        newEndLine > 2 ? newDoc.sliceString(newDoc.line(2).from, newDoc.line(newEndLine - 1).to) : '',
      closingDelimiter: closeDelim,
    };
  } else {
    if (
      newStartLine !== target.startLine ||
      newEndLine < newStartLine + 1 ||
      !isGfmTableRowLine(startLineObj.text) ||
      !isTableDelimiterLineFast(newDoc.line(newStartLine + 1).text)
    ) {
      return null;
    }
    if (
      anyLineInRange(
        newDoc,
        newStartLine,
        newEndLine,
        (lineText, ln) =>
          lineText.trim().length === 0 ||
          startsFenceDelimiter(lineText) ||
          parseFenceOpenFast(lineText) !== null ||
          looksLikeTopLevelHtmlTag(lineText) ||
          isDisplayMathDelimiterLine(lineText) ||
          (ln >= newStartLine + 2 && !isGfmTableRowLine(lineText))
      )
    ) {
      return null;
    }

    const rawText = newDoc.sliceString(newFrom, newTo);
    const parsed = parseGfmTable(rawText);
    if (!parsed) return null;
    patchedBlock = {
      kind: 'table',
      key: `table:${newStartLine}`,
      from: newFrom,
      to: newTo,
      startLine: newStartLine,
      endLine: newEndLine,
      rawText,
      table: parsed,
    };
  }

  const nextBlocks: BlockDescriptor[] = new Array(blocks.length);
  for (let i = 0; i < targetIdx; i++) nextBlocks[i] = blocks[i];
  nextBlocks[targetIdx] = patchedBlock;
  return shiftBlocksFrom(blocks, targetIdx + 1, tr.changes, oldDoc, newDoc, nextBlocks);
}

function toggleKeySet(base: ReadonlySet<string>, toggled: readonly string[]): ReadonlySet<string> {
  if (toggled.length === 0) return base;
  const copy = new Set(base);
  for (const k of toggled) {
    if (copy.has(k)) copy.delete(k);
    else copy.add(k);
  }
  return copy;
}

export function createBlockWidgetsExtension(config: BlockWidgetsConfig): Extension {
  const activeViews = new Set<EditorView>();
  const isAnyViewComposing = (): boolean => {
    for (const v of activeViews) {
      if (v.composing) return true;
    }
    return false;
  };

  const blockWidgetsField = StateField.define<BlockWidgetsFieldState>({
    create(state) {
      const blocks = scanDocumentBlocks(state.doc);
      const empty = new Set<string>();
      const colorMode = config.getColorMode();
      return {
        blocks,
        rawOverrideKeys: empty,
        noWrapCodeKeys: empty,
        activeSelectionMask: computeSelectionOverlapMask(blocks, state.selection),
        colorMode,
        locale: getResolvedLocale(),
        decorations: buildBlockDecorations(state.doc, blocks, empty, empty, state.selection, config),
        needsRescan: false,
      };
    },

    update(value, tr) {
      const nextColorMode = config.getColorMode();
      const nextLocale = getResolvedLocale();
      const themeChanged = nextColorMode !== value.colorMode || nextLocale !== value.locale;
      const toggledRawKeys: string[] = [];
      const toggledNoWrapKeys: string[] = [];
      let forceRescan = false;

      for (const effect of tr.effects) {
        if (effect.is(toggleRawBlockEffect)) toggledRawKeys.push(effect.value);
        else if (effect.is(toggleCodeWrapEffect)) toggledNoWrapKeys.push(effect.value);
        else if (effect.is(forceRescanBlocksEffect)) forceRescan = true;
      }
      const overridesChanged = toggledRawKeys.length > 0;
      const noWrapChanged = toggledNoWrapKeys.length > 0;

      const buildNext = (
        blocks: BlockDescriptor[],
        rawKeys: ReadonlySet<string>,
        noWrapKeys: ReadonlySet<string>,
        needsRescan: boolean,
        mappedDecos?: DecorationSet,
        preservedSelectionMask?: string
      ): BlockWidgetsFieldState => {
        const activeSelectionMask =
          preservedSelectionMask ?? computeSelectionOverlapMask(blocks, tr.state.selection);
        return {
          blocks,
          rawOverrideKeys: rawKeys,
          noWrapCodeKeys: noWrapKeys,
          activeSelectionMask,
          colorMode: nextColorMode,
          locale: nextLocale,
          decorations:
            mappedDecos ??
            buildBlockDecorations(
              tr.state.doc,
              blocks,
              rawKeys,
              noWrapKeys,
              tr.state.selection,
              config
            ),
          needsRescan,
        };
      };

      const viewComposing = isAnyViewComposing();
      const isComposeEvent =
        (tr.annotation(Transaction.userEvent) ?? '').endsWith('.compose') ||
        tr.isUserEvent('input.compose');
      const isComposing = viewComposing || (!forceRescan && isComposeEvent);

      if (tr.docChanged) {
        const remapAndToggle = (nextBlocks: BlockDescriptor[]) => ({
          rawKeys: toggleKeySet(
            remapBlockKeySet(
              value.rawOverrideKeys,
              value.blocks,
              nextBlocks,
              tr.changes,
              tr.startState.doc,
              tr.state.doc
            ),
            toggledRawKeys
          ),
          noWrapKeys: toggleKeySet(
            remapBlockKeySet(
              value.noWrapCodeKeys,
              value.blocks,
              nextBlocks,
              tr.changes,
              tr.startState.doc,
              tr.state.doc
            ),
            toggledNoWrapKeys
          ),
        });

        // 1. IME composition fast path: never rebuild widgets while composing
        if (isComposing) {
          const mappedBlocks = shiftBlocksFrom(
            value.blocks,
            0,
            tr.changes,
            tr.startState.doc,
            tr.state.doc
          );
          const { rawKeys, noWrapKeys } = remapAndToggle(mappedBlocks);
          const noWrapLineCountChanged = didNoWrapCodeLineCountChange(
            value.blocks,
            mappedBlocks,
            noWrapKeys
          );
          const layoutPending =
            overridesChanged || noWrapChanged || noWrapLineCountChanged || themeChanged;
          const nextNeedsRescan =
            value.needsRescan || layoutPending || !isSafePlainTextEdit(value.blocks, tr);

          // If view.composing is active, never rebuild widgets (would destroy IME composition).
          if (viewComposing || !layoutPending) {
            return buildNext(
              mappedBlocks,
              rawKeys,
              noWrapKeys,
              nextNeedsRescan,
              value.decorations.map(tr.changes),
              value.activeSelectionMask
            );
          }
          return buildNext(mappedBlocks, rawKeys, noWrapKeys, nextNeedsRescan);
        }

        // 2. Safe plain-text edit fast path: O(blocks) offset map, zero full-doc scan
        if (!forceRescan && !value.needsRescan && isSafePlainTextEdit(value.blocks, tr)) {
          const mappedBlocks = shiftBlocksFrom(
            value.blocks,
            0,
            tr.changes,
            tr.startState.doc,
            tr.state.doc
          );
          const { rawKeys, noWrapKeys } = remapAndToggle(mappedBlocks);
          const nextSelectionMask = computeSelectionOverlapMask(mappedBlocks, tr.state.selection);
          const noWrapLineCountChanged = didNoWrapCodeLineCountChange(
            value.blocks,
            mappedBlocks,
            noWrapKeys
          );
          const reuseDecos =
            !overridesChanged &&
            !noWrapChanged &&
            !noWrapLineCountChanged &&
            !themeChanged &&
            nextSelectionMask === value.activeSelectionMask;
          return buildNext(
            mappedBlocks,
            rawKeys,
            noWrapKeys,
            false,
            reuseDecos ? value.decorations.map(tr.changes) : undefined,
            nextSelectionMask
          );
        }

        // 2b. Single-block in-place patch fast path for table / frontmatter edits
        if (!forceRescan && !value.needsRescan) {
          const patchedBlocks = tryPatchSingleBlockInPlace(value.blocks, tr);
          if (patchedBlocks !== null) {
            const { rawKeys, noWrapKeys } = remapAndToggle(patchedBlocks);
            return buildNext(patchedBlocks, rawKeys, noWrapKeys, false);
          }
        }

        // 3. Structural edit or deferred rescan
        const blocks =
          !forceRescan && !value.needsRescan
            ? scanDocumentBlocksIncremental(value.blocks, tr)
            : scanDocumentBlocks(tr.state.doc);
        const { rawKeys, noWrapKeys } = remapAndToggle(blocks);
        return buildNext(blocks, rawKeys, noWrapKeys, false);
      }

      const rawOverrideKeys = toggleKeySet(value.rawOverrideKeys, toggledRawKeys);
      const noWrapCodeKeys = toggleKeySet(value.noWrapCodeKeys, toggledNoWrapKeys);

      // Never rebuild block widgets during active IME composition on selection/effect updates
      if (viewComposing) {
        const nextSelectionMask = computeSelectionOverlapMask(value.blocks, tr.state.selection);
        const needsRescan =
          value.needsRescan ||
          overridesChanged ||
          noWrapChanged ||
          themeChanged ||
          nextSelectionMask !== value.activeSelectionMask;
        if (!overridesChanged && !noWrapChanged && needsRescan === value.needsRescan) {
          return value;
        }
        return buildNext(
          value.blocks,
          rawOverrideKeys,
          noWrapCodeKeys,
          needsRescan,
          value.decorations,
          value.activeSelectionMask
        );
      }

      // Deferred rescan requested after IME composition ended
      if (forceRescan && value.needsRescan) {
        return buildNext(scanDocumentBlocks(tr.state.doc), rawOverrideKeys, noWrapCodeKeys, false);
      }

      const isPointerSelecting = tr.state.field(pointerSelectingField, false) ?? false;
      if (
        isPointerSelecting &&
        !overridesChanged &&
        !noWrapChanged &&
        !forceRescan &&
        !themeChanged
      ) {
        return value;
      }

      const nextSelectionMask = computeSelectionOverlapMask(value.blocks, tr.state.selection);
      if (
        !overridesChanged &&
        !noWrapChanged &&
        !themeChanged &&
        nextSelectionMask === value.activeSelectionMask
      ) {
        return value;
      }

      return buildNext(
        value.blocks,
        rawOverrideKeys,
        noWrapCodeKeys,
        value.needsRescan,
        undefined,
        nextSelectionMask
      );
    },

    provide(field) {
      return [
        EditorView.decorations.from(field, (val) => val.decorations),
        blockWidgetsBlocksFacet.from(field, (val) => val.blocks),
        blockWidgetsNeedsRescanFacet.from(field, (val) => val.needsRescan),
        blockWidgetsInstalledFacet.of(true),
      ];
    },
  });

  const blockLifecyclePlugin = ViewPlugin.fromClass(
    class {
      private pointerDown = false;
      private destroyed = false;
      private wasComposing = false;
      private compositionFlushRaf: number | null = null;
      private readonly detachPointerListeners: () => void;
      private readonly handleCompositionEnd: () => void;

      constructor(private readonly view: EditorView) {
        activeViews.add(view);
        ensureWidgetResizeTracker(view);
        view.requestMeasure({
          read(v) {
            const width = measureViewContentInnerWidth(v);
            if (width > 0) viewTableContentWidths.set(v, width);
            return width;
          },
        });

        this.handleCompositionEnd = () => {
          const flush = () => {
            this.compositionFlushRaf = null;
            if (!this.destroyed && !this.view.composing && hasPendingBlockRescan(this.view.state)) {
              this.view.dispatch({ effects: forceRescanBlocksEffect.of(null) });
            }
          };
          if (this.compositionFlushRaf !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this.compositionFlushRaf);
          }
          if (typeof requestAnimationFrame === 'function') {
            this.compositionFlushRaf = requestAnimationFrame(flush);
          } else {
            queueMicrotask(flush);
          }
        };
        view.contentDOM.addEventListener('compositionend', this.handleCompositionEnd);

        this.detachPointerListeners = attachPointerFreezeListeners(view, {
          onStart: () => {
            this.pointerDown = true;
            if (!view.state.field(pointerSelectingField, false)) {
              view.dispatch({ effects: setPointerSelectingEffect.of(true) });
            }
          },
          onEnd: () => {
            const wasActive = view.state.field(pointerSelectingField, false) ?? false;
            if (!this.pointerDown && !wasActive) return;
            this.pointerDown = false;
            if (this.destroyed || !wasActive) return;
            dispatchEffectsWithScrollAnchor(
              view,
              [setPointerSelectingEffect.of(false)],
              () => this.destroyed
            );
          },
          isDestroyed: () => this.destroyed,
        });
      }

      update(update: ViewUpdate) {
        const composing = update.view.composing;
        if (this.wasComposing && !composing && hasPendingBlockRescan(update.state)) {
          this.handleCompositionEnd();
        }
        this.wasComposing = composing;
      }

      destroy() {
        this.destroyed = true;
        this.pointerDown = false;
        activeViews.delete(this.view);
        if (this.compositionFlushRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this.compositionFlushRaf);
          this.compositionFlushRaf = null;
        }
        this.view.contentDOM.removeEventListener('compositionend', this.handleCompositionEnd);
        this.detachPointerListeners();
        viewTableContentWidths.delete(this.view);
        destroyWidgetResizeTracker(this.view);
      }
    }
  );

  return [pointerSelectingField, blockWidgetsField, blockLifecyclePlugin];
}
