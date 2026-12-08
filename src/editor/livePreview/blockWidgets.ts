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
} from '@codemirror/view';
import { extractFrontmatterKeys } from '../frontmatter';
import { SUPPORTED_HLJS_LANGUAGES } from '../hljs';
import {
  formatDataviewCardHtml,
  formatDiffCodeBlockHtml,
  type DataviewBlockKind,
} from '../markdownRenderer';
import {
  appendPdfPageHash,
  classifyMediaKind,
  parseMediaEmbedMeta,
  renderKatexToHtml,
  renderMermaidToSvg,
  stripMediaUrlHash,
  type RichMediaColorMode,
} from '../richMedia';
import {
  findWikilinksInLine,
  resolveWikilinkTarget,
} from '../../utils/markdownLink';
import { useVaultStore } from '../../stores/vaultStore';
import { attachSmartTableFrame } from '../../utils/smartTableLayout';
import { segmentMarkdownDocument } from '../../html_blocks/detector';
import { HtmlBlockElement } from '../../html_blocks/HtmlBlockElement';
import type { HtmlBlockSlice, SurgicalPatchRequest } from '../../types';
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
  type TableAlignment,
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

export type BlockWidgetConfig = BlockWidgetsConfig;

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
  create() {
    return false;
  },
  update(value, tr) {
    let next = value;
    let hasExplicitEffect = false;
    for (const effect of tr.effects) {
      if (effect.is(setPointerSelectingEffect)) {
        next = effect.value;
        hasExplicitEffect = true;
      }
    }
    if (hasExplicitEffect) {
      return next;
    }
    if (tr.docChanged) {
      return false;
    }
    if (tr.selection) {
      const userEvent = tr.annotation(Transaction.userEvent) ?? '';
      if (
        userEvent === 'select' ||
        userEvent.startsWith('select.keyboard')
      ) {
        return false;
      }
    }
    return next;
  },
});

const IME_POST_COMPOSITION_GUARD_MS = 100;

function isImeConfirmEvent(
  e: KeyboardEvent,
  lastCompositionEndTs: number
): boolean {
  return (
    e.isComposing ||
    e.keyCode === 229 ||
    (lastCompositionEndTs > 0 &&
      Date.now() - lastCompositionEndTs < IME_POST_COMPOSITION_GUARD_MS)
  );
}

/**
 * Internal effect to toggle `.is-no-wrap` on a fenced code block.
 */
const toggleCodeWrapEffect = StateEffect.define<string>();

// ---------------------------------------------------------------------------
// Measured widget height cache & per-EditorView ResizeObserver
// ---------------------------------------------------------------------------

const MEASURED_WIDGET_HEIGHT_CACHE_MAX = 512;
const measuredWidgetHeights = new Map<string, number>();

function cacheMeasuredWidgetHeight(cacheKey: string, height: number): void {
  if (!Number.isFinite(height) || height <= 0) {
    return;
  }
  const rounded = Math.round(height);
  if (measuredWidgetHeights.has(cacheKey)) {
    measuredWidgetHeights.delete(cacheKey);
  }
  measuredWidgetHeights.set(cacheKey, rounded);
  if (measuredWidgetHeights.size > MEASURED_WIDGET_HEIGHT_CACHE_MAX) {
    const oldest = measuredWidgetHeights.keys().next().value;
    if (oldest !== undefined) {
      measuredWidgetHeights.delete(oldest);
    }
  }
}

function getCachedWidgetHeight(cacheKey: string, fallback: number): number {
  return measuredWidgetHeights.get(cacheKey) ?? fallback;
}

interface WidgetResizeTracker {
  observer: ResizeObserver;
  rafId: number | null;
  lastHeights: WeakMap<Element, number>;
  destroyed: boolean;
}

const widgetResizeTrackers = new WeakMap<EditorView, WidgetResizeTracker>();
const observedElementViews = new WeakMap<Element, EditorView>();
const observedElementCacheKeys = new WeakMap<Element, string>();

function getResizeEntryHeight(entry: ResizeObserverEntry): number {
  if (entry.borderBoxSize && entry.borderBoxSize.length > 0) {
    return entry.borderBoxSize[0].blockSize;
  }
  return entry.contentRect.height;
}

function ensureWidgetResizeTracker(
  view: EditorView
): WidgetResizeTracker | null {
  if (typeof ResizeObserver === 'undefined') {
    return null;
  }
  const existing = widgetResizeTrackers.get(view);
  if (existing && !existing.destroyed) {
    return existing;
  }
  const tracker: WidgetResizeTracker = {
    observer: new ResizeObserver((entries) => {
      if (tracker.destroyed) {
        return;
      }
      let heightChanged = false;
      for (const entry of entries) {
        const nextHeight = getResizeEntryHeight(entry);
        if (nextHeight > 0) {
          const cacheKey = observedElementCacheKeys.get(entry.target);
          if (cacheKey) {
            cacheMeasuredWidgetHeight(cacheKey, nextHeight);
          }
        }
        const prevHeight = tracker.lastHeights.get(entry.target);
        if (prevHeight === undefined || Math.abs(nextHeight - prevHeight) > 0.5) {
          tracker.lastHeights.set(entry.target, nextHeight);
          heightChanged = true;
        }
      }
      if (heightChanged && tracker.rafId === null) {
        if (typeof requestAnimationFrame !== 'undefined') {
          tracker.rafId = requestAnimationFrame(() => {
            tracker.rafId = null;
            if (!tracker.destroyed) {
              view.requestMeasure();
            }
          });
        } else {
          view.requestMeasure();
        }
      }
    }),
    rafId: null,
    lastHeights: new WeakMap<Element, number>(),
    destroyed: false,
  };
  widgetResizeTrackers.set(view, tracker);
  return tracker;
}

function destroyWidgetResizeTracker(view: EditorView): void {
  const tracker = widgetResizeTrackers.get(view);
  if (!tracker) {
    return;
  }
  tracker.destroyed = true;
  if (tracker.rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
    cancelAnimationFrame(tracker.rafId);
    tracker.rafId = null;
  }
  tracker.observer.disconnect();
  widgetResizeTrackers.delete(view);
}

function observeWidgetResize(
  el: HTMLElement,
  view: EditorView,
  cacheKey?: string
): void {
  if (cacheKey) {
    observedElementCacheKeys.set(el, cacheKey);
  }
  const tracker = ensureWidgetResizeTracker(view);
  if (!tracker) {
    return;
  }
  observedElementViews.set(el, view);
  tracker.observer.observe(el);
}

function unobserveWidgetResize(el: HTMLElement): void {
  observedElementCacheKeys.delete(el);
  const view = observedElementViews.get(el);
  if (!view) {
    return;
  }
  observedElementViews.delete(el);
  const tracker = widgetResizeTrackers.get(view);
  if (tracker && !tracker.destroyed) {
    tracker.observer.unobserve(el);
    tracker.lastHeights.delete(el);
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
    if (kind !== undefined && b.kind !== kind) {
      continue;
    }
    if (b.from === pos) {
      return b as Extract<BlockDescriptor, { kind: K }>;
    }
    if (pos >= b.from && pos <= b.to && containing === null) {
      containing = b;
    }
  }
  return containing as Extract<BlockDescriptor, { kind: K }> | null;
}

// ---------------------------------------------------------------------------
// Fast O(lines) single-pass line scanner (no backtracking regexes)
// ---------------------------------------------------------------------------

const HTML_BLOCK_OPEN_TAGS = new Set([
  'div',
  'section',
  'article',
  'table',
  'figure',
  'details',
  'svg',
  'aside',
  'header',
  'footer',
  'nav',
  'style',
]);

function countLeadingSpaces(text: string): number {
  let i = 0;
  while (i < text.length && text.charCodeAt(i) === 32 /* ' ' */) {
    i += 1;
  }
  return i;
}

function isSpacesOrTabsFrom(text: string, start: number): boolean {
  for (let i = start; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch !== 32 && ch !== 9) {
      return false;
    }
  }
  return true;
}

function isFrontmatterOpenLine(text: string): boolean {
  let start = 0;
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) {
    start = 1;
  }
  if (text.length - start < 3) {
    return false;
  }
  if (
    text.charCodeAt(start) !== 45 ||
    text.charCodeAt(start + 1) !== 45 ||
    text.charCodeAt(start + 2) !== 45
  ) {
    return false;
  }
  return isSpacesOrTabsFrom(text, start + 3);
}

function matchFrontmatterCloseLine(text: string): string | null {
  if (text.length < 3) {
    return null;
  }
  const c0 = text.charCodeAt(0);
  const c1 = text.charCodeAt(1);
  const c2 = text.charCodeAt(2);
  if (c0 === 45 && c1 === 45 && c2 === 45 && isSpacesOrTabsFrom(text, 3)) {
    return '---';
  }
  if (c0 === 46 && c1 === 46 && c2 === 46 && isSpacesOrTabsFrom(text, 3)) {
    return '...';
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
  if (indentLen > 3 || indentLen + 3 > text.length) {
    return null;
  }
  const firstCode = text.charCodeAt(indentLen);
  if (firstCode !== 96 /* ` */ && firstCode !== 126 /* ~ */) {
    return null;
  }
  let end = indentLen;
  while (end < text.length && text.charCodeAt(end) === firstCode) {
    end += 1;
  }
  const fenceLen = end - indentLen;
  if (fenceLen < 3) {
    return null;
  }
  const char = firstCode === 96 ? '`' : '~';
  const info = text.slice(end).trim();
  if (char === '`' && info.indexOf('`') !== -1) {
    return null;
  }

  let lang = '';
  let infoRest = '';
  if (info.length > 0) {
    let wsIdx = -1;
    for (let i = 0; i < info.length; i++) {
      const ch = info.charCodeAt(i);
      if (ch === 32 || ch === 9) {
        wsIdx = i;
        break;
      }
    }
    if (wsIdx === -1) {
      lang = info;
    } else {
      lang = info.slice(0, wsIdx);
      infoRest = info.slice(wsIdx + 1).trim();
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
  if (indentLen > 3 || indentLen + minLen > text.length) {
    return false;
  }
  const targetCode = fenceChar === '`' ? 96 : 126;
  let end = indentLen;
  while (end < text.length && text.charCodeAt(end) === targetCode) {
    end += 1;
  }
  if (end - indentLen < minLen) {
    return false;
  }
  return isSpacesOrTabsFrom(text, end);
}

function isHtmlRenderInfo(info: string): boolean {
  if (info.length < 11) {
    return false;
  }
  const lower = info.toLowerCase();
  if (!lower.startsWith('html')) {
    return false;
  }
  let idx = 4;
  if (idx >= lower.length || (lower.charCodeAt(idx) !== 32 && lower.charCodeAt(idx) !== 9)) {
    return false;
  }
  while (idx < lower.length && (lower.charCodeAt(idx) === 32 || lower.charCodeAt(idx) === 9)) {
    idx += 1;
  }
  if (!lower.startsWith('render', idx)) {
    return false;
  }
  const after = idx + 6;
  return (
    after === lower.length ||
    lower.charCodeAt(after) === 32 ||
    lower.charCodeAt(after) === 9
  );
}

function looksLikeTopLevelHtmlOpen(text: string): boolean {
  const indentLen = countLeadingSpaces(text);
  if (indentLen > 3 || indentLen + 2 >= text.length) {
    return false;
  }
  if (text.charCodeAt(indentLen) !== 60 /* < */) {
    return false;
  }
  let end = indentLen + 1;
  while (end < text.length) {
    const ch = text.charCodeAt(end);
    const isAlphaNum =
      (ch >= 65 && ch <= 90) ||
      (ch >= 97 && ch <= 122) ||
      (ch >= 48 && ch <= 57) ||
      ch === 45 ||
      ch === 58;
    if (!isAlphaNum) {
      break;
    }
    end += 1;
  }
  if (end === indentLen + 1) {
    return false;
  }
  if (end < text.length) {
    const nextCh = text.charCodeAt(end);
    if (
      nextCh !== 32 &&
      nextCh !== 9 &&
      nextCh !== 47 /* / */ &&
      nextCh !== 62 /* > */
    ) {
      return false;
    }
  }
  const tagName = text.slice(indentLen + 1, end).toLowerCase();
  return HTML_BLOCK_OPEN_TAGS.has(tagName);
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
    if (ch === 124 /* | */) {
      hasPipe = true;
    } else if (ch === 45 /* - */) {
      hasDash = true;
    } else if (ch !== 32 && ch !== 9 && ch !== 58 /* : */) {
      return false;
    }
  }
  return hasPipe && hasDash;
}

function isDisplayMathDelimiterLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '$$';
}

function extractSingleLineDisplayMath(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 5 || !trimmed.startsWith('$$') || !trimmed.endsWith('$$')) {
    return null;
  }
  const inner = trimmed.slice(2, -2).trim();
  if (inner.length === 0 || inner.includes('$$')) {
    return null;
  }
  return inner;
}

interface ParsedStandaloneMediaLine {
  mediaKind: 'video' | 'audio' | 'pdf';
  src: string;
  altOrAlias: string;
  heading: string;
  isWikilink: boolean;
}

function parseStandaloneMarkdownMediaEmbed(
  trimmed: string
): { alt: string; src: string } | null {
  if (!trimmed.startsWith('![') || !trimmed.endsWith(')')) {
    return null;
  }
  // Find closing `]` respecting backslash escapes and balanced nested brackets.
  let idx = 2;
  let bracketDepth = 0;
  let closeBracket = -1;
  while (idx < trimmed.length) {
    const ch = trimmed.charCodeAt(idx);
    if (ch === 0x5c /* \ */) {
      idx += 2;
      continue;
    }
    if (ch === 0x5b /* [ */) {
      bracketDepth += 1;
    } else if (ch === 0x5d /* ] */) {
      if (bracketDepth === 0) {
        closeBracket = idx;
        break;
      }
      bracketDepth -= 1;
    }
    idx += 1;
  }
  if (
    closeBracket === -1 ||
    closeBracket + 1 >= trimmed.length ||
    trimmed.charCodeAt(closeBracket + 1) !== 0x28 /* ( */
  ) {
    return null;
  }

  const alt = trimmed.slice(2, closeBracket);
  const inner = trimmed.slice(closeBracket + 2, trimmed.length - 1).trim();
  if (!inner) {
    return null;
  }

  // Destination in angle brackets: `![alt](<path with spaces.mp4> "title")`
  if (inner.startsWith('<')) {
    const endAngle = inner.indexOf('>');
    if (endAngle === -1) {
      return null;
    }
    const src = inner.slice(1, endAngle).trim();
    const rest = inner.slice(endAngle + 1).trim();
    if (!src) return null;
    if (
      rest &&
      !(
        (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) ||
        (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2)
      )
    ) {
      return null;
    }
    return { alt, src };
  }

  // Standard destination with optional balanced parens and optional quoted title
  let pos = 0;
  let parenDepth = 0;
  while (pos < inner.length) {
    const ch = inner.charCodeAt(pos);
    if (ch === 0x5c /* \ */) {
      pos += 2;
      continue;
    }
    if (ch === 0x28 /* ( */) {
      parenDepth += 1;
    } else if (ch === 0x29 /* ) */) {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
    } else if ((ch === 0x20 || ch === 0x09) && parenDepth === 0) {
      break;
    }
    pos += 1;
  }
  if (parenDepth !== 0) {
    return null;
  }
  const src = inner.slice(0, pos).trim();
  const rest = inner.slice(pos).trim();
  if (!src) {
    return null;
  }
  if (
    rest &&
    !(
      (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) ||
      (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2)
    )
  ) {
    return null;
  }
  return { alt, src };
}

function parseStandaloneMediaLine(text: string): ParsedStandaloneMediaLine | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('![')) {
    return null;
  }

  if (trimmed.startsWith('![[') && trimmed.endsWith(']]')) {
    const links = findWikilinksInLine(trimmed);
    if (links.length !== 1) {
      return null;
    }
    const wl = links[0];
    if (!wl.isEmbed || wl.from !== 0 || wl.to !== trimmed.length || !wl.target) {
      return null;
    }
    const kind = classifyMediaKind(wl.target);
    if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') {
      return null;
    }
    return {
      mediaKind: kind,
      src: wl.target,
      altOrAlias: wl.alias,
      heading: wl.heading,
      isWikilink: true,
    };
  }

  const parsedMd = parseStandaloneMarkdownMediaEmbed(trimmed);
  if (!parsedMd) {
    return null;
  }
  const kind = classifyMediaKind(parsedMd.src);
  if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') {
    return null;
  }
  return {
    mediaKind: kind,
    src: parsedMd.src,
    altOrAlias: parsedMd.alt,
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

  if (slice.startLine > 1) {
    const prevLine = doc.line(slice.startLine - 1);
    const prevFence = parseFenceOpenFast(prevLine.text);
    if (prevFence && isHtmlRenderInfo(prevFence.info)) {
      openLineNum = slice.startLine - 1;
      if (slice.endLine + 1 <= totalLines) {
        const nextLine = doc.line(slice.endLine + 1);
        if (isFenceCloseFast(nextLine.text, prevFence.char, prevFence.fenceStr.length)) {
          closeLineNum = slice.endLine + 1;
        }
      }
      return {
        from: doc.line(openLineNum).from,
        to: doc.line(closeLineNum).to,
      };
    }
  }

  // Empty `html render` fence: startLine points at the opening fence line itself
  const openLine = doc.line(openLineNum);
  const openFence = parseFenceOpenFast(openLine.text);
  if (openFence && isHtmlRenderInfo(openFence.info)) {
    if (openLineNum + 1 <= totalLines) {
      const nextLine = doc.line(openLineNum + 1);
      if (isFenceCloseFast(nextLine.text, openFence.char, openFence.fenceStr.length)) {
        closeLineNum = openLineNum + 1;
      }
    }
  }

  return {
    from: doc.line(openLineNum).from,
    to: doc.line(closeLineNum).to,
  };
}

function rangesOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  return aFrom <= bTo && aTo >= bFrom;
}

export function scanDocumentBlocks(doc: Text): BlockDescriptor[] {
  const totalLines = doc.lines;
  if (totalLines === 0 || doc.length === 0) {
    return [];
  }

  const nonHtmlBlocks: BlockDescriptor[] = [];
  let hasPotentialHtmlBlock = false;
  let lineNum = 1;

  // 1. Check leading YAML frontmatter at line 1
  if (totalLines >= 2 && isFrontmatterOpenLine(doc.line(1).text)) {
    for (let j = 2; j <= totalLines; j++) {
      const closeDelim = matchFrontmatterCloseLine(doc.line(j).text);
      if (closeDelim !== null) {
        const startLineObj = doc.line(1);
        const endLineObj = doc.line(j);
        const rawText = doc.sliceString(startLineObj.from, endLineObj.to);
        const bodyFrom =
          j > 2 ? doc.line(2).from : startLineObj.to;
        const bodyTo =
          j > 2 ? doc.line(j - 1).to : startLineObj.to;
        const yamlBody = j > 2 ? doc.sliceString(bodyFrom, bodyTo) : '';

        nonHtmlBlocks.push({
          kind: 'frontmatter',
          key: 'frontmatter:1',
          from: startLineObj.from,
          to: endLineObj.to,
          startLine: 1,
          endLine: j,
          rawText,
          yamlBody,
          closingDelimiter: closeDelim,
        });
        lineNum = j + 1;
        break;
      }
    }
  }

  // 2. Single-pass scan for fences (code/mermaid/math/html render), $$ math, tables, and HTML hints
  while (lineNum <= totalLines) {
    const line = doc.line(lineNum);
    const text = line.text;

    // 2a. Fenced code block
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
      } else if (
        langLower === 'math' ||
        langLower === 'latex' ||
        langLower === 'tex' ||
        langLower === 'katex'
      ) {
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

    // 2b. Potential top-level HTML block hint (avoids full HTML segmentation when absent)
    if (!hasPotentialHtmlBlock && looksLikeTopLevelHtmlOpen(text)) {
      hasPotentialHtmlBlock = true;
    }

    // 2c. Display math $$...$$ (multi-line or single-line)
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
            ? doc.sliceString(
                doc.line(lineNum + 1).from,
                doc.line(closeLineNum - 1).to
              )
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

    // 2d. GFM pipe table (fast check: current line has '|' and next line is delimiter row)
    if (
      lineNum + 1 <= totalLines &&
      text.indexOf('|') !== -1 &&
      isTableDelimiterLineFast(doc.line(lineNum + 1).text)
    ) {
      let tableEndLine = lineNum + 1;
      while (tableEndLine + 1 <= totalLines) {
        const nextText = doc.line(tableEndLine + 1).text;
        if (
          nextText.trim().length === 0 ||
          nextText.indexOf('|') === -1 ||
          parseFenceOpenFast(nextText) !== null ||
          isDisplayMathDelimiterLine(nextText)
        ) {
          break;
        }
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

    // 2e. Standalone multimedia embed line (video / audio / pdf)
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

  // 3. If HTML block hints were seen, run authoritative detector and merge
  if (!hasPotentialHtmlBlock) {
    return nonHtmlBlocks;
  }

  const source = doc.toString();
  const segments = segmentMarkdownDocument(source);
  const htmlBlocks: HtmlBlockDescriptor[] = [];

  // Single linear byte-to-char pass over `source` (O(N) total across all HTML blocks)
  const sourceLen = source.length;
  let cursorChar = 0;
  let cursorByte = 0;
  const mapByteOffsetToChar = (targetByte: number): number => {
    if (targetByte <= 0 || sourceLen === 0) {
      return 0;
    }
    if (targetByte < cursorByte) {
      cursorChar = 0;
      cursorByte = 0;
    }
    while (cursorChar < sourceLen) {
      if (cursorByte >= targetByte) {
        return cursorChar;
      }
      const code = source.charCodeAt(cursorChar);
      let charBytes: number;
      let codeUnits: number;
      if (code < 0x80) {
        charBytes = 1;
        codeUnits = 1;
      } else if (code < 0x800) {
        charBytes = 2;
        codeUnits = 1;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        cursorChar + 1 < sourceLen &&
        source.charCodeAt(cursorChar + 1) >= 0xdc00 &&
        source.charCodeAt(cursorChar + 1) <= 0xdfff
      ) {
        charBytes = 4;
        codeUnits = 2;
      } else {
        charBytes = 3;
        codeUnits = 1;
      }
      if (cursorByte + charBytes > targetByte) {
        return cursorChar;
      }
      cursorByte += charBytes;
      cursorChar += codeUnits;
    }
    return sourceLen;
  };

  for (const seg of segments) {
    if (seg.kind !== 'html') {
      continue;
    }
    const { slice } = seg;
    let from: number;
    let to: number;
    if (slice.isFencedRender) {
      const range = resolveFencedHtmlBlockRange(doc, slice);
      from = range.from;
      to = range.to;
    } else {
      from = Math.max(
        0,
        Math.min(doc.length, mapByteOffsetToChar(slice.fileStartByte))
      );
      to = Math.max(
        from,
        Math.min(doc.length, mapByteOffsetToChar(slice.fileEndByte))
      );
    }
    if (to <= from) {
      continue;
    }
    htmlBlocks.push({
      kind: 'html',
      key: `html:${slice.blockId}:${slice.startLine}`,
      from,
      to,
      slice,
    });
  }

  if (htmlBlocks.length === 0) {
    return nonHtmlBlocks;
  }

  // Filter out any non-HTML block that overlaps an authoritative HTML block
  const merged: BlockDescriptor[] = [];
  for (const block of nonHtmlBlocks) {
    let overlapsHtml = false;
    for (const html of htmlBlocks) {
      if (rangesOverlap(block.from, block.to, html.from, html.to)) {
        overlapsHtml = true;
        break;
      }
    }
    if (!overlapsHtml) {
      merged.push(block);
    }
  }
  for (const html of htmlBlocks) {
    merged.push(html);
  }
  merged.sort((a, b) => a.from - b.from || a.to - b.to);
  return merged;
}

// ---------------------------------------------------------------------------
// Selection & Clipboard helpers
// ---------------------------------------------------------------------------

function selectionOverlaps(
  selection: EditorSelection,
  from: number,
  to: number
): boolean {
  for (const range of selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

function computeSelectionOverlapMask(
  blocks: readonly BlockDescriptor[],
  selection: EditorSelection
): string {
  let mask = '';
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (
      block.kind !== 'frontmatter' &&
      block.kind !== 'diagram' &&
      block.kind !== 'media' &&
      !(block.kind === 'code' && block.richKind !== undefined)
    ) {
      continue;
    }
    if (selectionOverlaps(selection, block.from, block.to)) {
      mask += `${block.key}|`;
    }
  }
  return mask;
}

function getDocLineEnding(state: EditorState): '\n' | '\r\n' {
  return state.lineBreak === '\r\n' ? '\r\n' : '\n';
}

function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => {
      fallbackCopyText(text);
    });
  }
  fallbackCopyText(text);
  return Promise.resolve();
}

function fallbackCopyText(text: string): void {
  if (typeof document === 'undefined') {
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    document.execCommand('copy');
  } catch {
    // Ignore clipboard fallback errors in restricted environments
  } finally {
    textarea.remove();
  }
}

// ---------------------------------------------------------------------------
// Widget 0: RawPreviewBarWidget (shown above raw lines when in rawOverrideKeys)
// ---------------------------------------------------------------------------

class RawPreviewBarWidget extends WidgetType {
  private readonly blockKey: string;
  private readonly label: string;
  private readonly from: number;
  private readonly to: number;

  constructor(blockKey: string, label: string, from: number, to: number) {
    super();
    this.blockKey = blockKey;
    this.label = label;
    this.from = from;
    this.to = to;
  }

  eq(other: RawPreviewBarWidget): boolean {
    return this.label === other.label;
  }

  toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'beread-lp-raw-bar';

    const inner = document.createElement('div');
    inner.className = 'beread-lp-raw-bar-inner';

    const title = document.createElement('span');
    title.className = 'beread-lp-raw-bar-label';
    title.textContent = this.label;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'beread-lp-raw-preview-btn';
    btn.textContent = '预览';
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const docLen = view.state.doc.length;
      let domPos: number | null = null;
      try {
        const pos = view.posAtDOM(bar);
        if (pos >= 0 && pos <= docLen) {
          domPos = pos;
        }
      } catch {
        // Fallback when bar is detached
      }
      let liveFrom = Math.max(0, Math.min(docLen, this.from));
      let liveTo = Math.max(liveFrom, Math.min(docLen, this.to));
      let liveKey = this.blockKey;
      if (domPos !== null) {
        const blocks = view.state.facet(blockWidgetsBlocksFacet);
        let matched: BlockDescriptor | null = null;
        for (let i = 0; i < blocks.length; i++) {
          const b = blocks[i];
          if (
            b.kind !== 'frontmatter' &&
            b.kind !== 'table' &&
            b.kind !== 'diagram'
          ) {
            continue;
          }
          if (b.from === domPos) {
            matched = b;
            break;
          }
          if (domPos >= b.from && domPos <= b.to && matched === null) {
            matched = b;
          }
        }
        if (matched) {
          liveFrom = Math.max(0, Math.min(docLen, matched.from));
          liveTo = Math.max(liveFrom, Math.min(docLen, matched.to));
          liveKey = matched.key;
        } else {
          const span = Math.max(0, this.to - this.from);
          liveFrom = domPos;
          liveTo = Math.max(liveFrom, Math.min(docLen, domPos + span));
        }
      }
      const needsCursorExit = selectionOverlaps(
        view.state.selection,
        liveFrom,
        liveTo
      );
      if (needsCursorExit) {
        const exitPos =
          liveTo < docLen
            ? liveTo + 1
            : liveFrom > 0
              ? liveFrom - 1
              : liveTo;
        view.dispatch({
          selection: EditorSelection.cursor(exitPos),
          effects: toggleRawBlockEffect.of(liveKey),
        });
      } else {
        view.dispatch({
          effects: toggleRawBlockEffect.of(liveKey),
        });
      }
    });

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

/**
 * Computes the exact character range to delete when removing a leading YAML
 * frontmatter block cleanly without disturbing any remaining document bytes:
 * - Preserves a leading UTF-8 BOM (`\uFEFF`) at `blockFrom`.
 * - Removes from that start through `blockTo`, plus the closing delimiter's
 *   line break (`\r\n` or `\n`, if present), plus at most ONE immediately
 *   following separator blank line (`\r\n` or `\n`, if present).
 */
export function computeFrontmatterRemovalRange(
  docText: string,
  blockFrom: number,
  blockTo: number
): { from: number; to: number } {
  const len = docText.length;
  let from = Math.max(0, Math.min(len, blockFrom));
  let to = Math.max(from, Math.min(len, blockTo));

  if (from < to && docText.charCodeAt(from) === 0xfeff) {
    from += 1;
  }

  let consumedClosingBreak = false;
  if (to < len) {
    if (
      docText.charCodeAt(to) === 13 /* \r */ &&
      to + 1 < len &&
      docText.charCodeAt(to + 1) === 10 /* \n */
    ) {
      to += 2;
      consumedClosingBreak = true;
    } else if (docText.charCodeAt(to) === 10 /* \n */) {
      to += 1;
      consumedClosingBreak = true;
    }
  }

  if (consumedClosingBreak && to < len) {
    if (
      docText.charCodeAt(to) === 13 /* \r */ &&
      to + 1 < len &&
      docText.charCodeAt(to + 1) === 10 /* \n */
    ) {
      to += 2;
    } else if (docText.charCodeAt(to) === 10 /* \n */) {
      to += 1;
    }
  }

  return { from, to };
}

function formatFrontmatterPillSummary(keys: readonly string[]): string {
  if (keys.length === 0) {
    return '空';
  }
  if (keys.length <= 3) {
    return keys.join(', ');
  }
  return `${keys.slice(0, 3).join(', ')} 等 ${keys.length} 项`;
}

class CollapsedFrontmatterPillWidget extends WidgetType {
  private readonly summaryText: string;
  private readonly targetCursorPos: number;

  constructor(summaryText: string, targetCursorPos: number) {
    super();
    this.summaryText = summaryText;
    this.targetCursorPos = targetCursorPos;
  }

  get estimatedHeight(): number {
    return 30;
  }

  eq(other: CollapsedFrontmatterPillWidget): boolean {
    return (
      this.summaryText === other.summaryText &&
      this.targetCursorPos === other.targetCursorPos
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const pill = document.createElement('div');
    pill.className = 'beread-lp-fm-pill';
    pill.setAttribute('role', 'button');
    pill.tabIndex = 0;
    pill.setAttribute('aria-label', '展开 YAML 元数据');

    const badge = document.createElement('span');
    badge.className = 'beread-lp-fm-pill-badge';
    badge.textContent = 'YAML';

    const summary = document.createElement('span');
    summary.className = 'beread-lp-fm-pill-summary';
    summary.textContent = this.summaryText;

    pill.append(badge, summary);

    const expandToRaw = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      const clampedPos = Math.max(
        0,
        Math.min(view.state.doc.length, this.targetCursorPos)
      );
      view.dispatch({
        selection: EditorSelection.cursor(clampedPos),
        scrollIntoView: true,
      });
      view.focus();
    };

    pill.addEventListener('mousedown', expandToRaw);
    pill.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (pill.isConnected) {
        expandToRaw(event);
      }
    });
    pill.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        expandToRaw(event);
      }
    });

    observeWidgetResize(pill, view);
    return pill;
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

const htmlBlockRoots = new WeakMap<HTMLElement, Root>();

class HtmlBlockWidget extends WidgetType {
  private readonly slice: HtmlBlockSlice;
  private readonly blockFrom: number;
  private readonly blockTo: number;
  private readonly filePath: string;
  private readonly config: BlockWidgetsConfig;

  constructor(
    slice: HtmlBlockSlice,
    config: BlockWidgetsConfig,
    blockFrom = 0,
    blockTo = 0
  ) {
    super();
    this.slice = slice;
    this.blockFrom = blockFrom;
    this.blockTo = blockTo;
    this.filePath = config.getFilePath();
    this.config = config;
  }

  private get heightCacheKey(): string {
    return `html:${this.filePath}:${this.slice.blockId}`;
  }

  get estimatedHeight(): number {
    return getCachedWidgetHeight(this.heightCacheKey, 180);
  }

  eq(other: HtmlBlockWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.config.bridgeCss === other.config.bridgeCss &&
      this.config.resolveAssetUrl === other.config.resolveAssetUrl &&
      this.slice.blockId === other.slice.blockId &&
      this.slice.rawHtml === other.slice.rawHtml &&
      this.slice.fileStartByte === other.slice.fileStartByte &&
      this.slice.fileEndByte === other.slice.fileEndByte &&
      this.slice.startLine === other.slice.startLine &&
      this.slice.endLine === other.slice.endLine &&
      this.slice.isFencedRender === other.slice.isFencedRender
    );
  }

  private renderIntoRoot(
    root: Root,
    view: EditorView,
    wrapper: HTMLElement
  ): void {
    const handleExitBlock = (direction: 'before' | 'after' | 'escape') => {
      const liveBlock = findLiveBlockAtDom(view, wrapper, 'html');
      const doc = view.state.doc;
      const docLen = doc.length;
      const from = Math.max(
        0,
        Math.min(docLen, liveBlock ? liveBlock.from : this.blockFrom)
      );
      const to = Math.max(
        from,
        Math.min(docLen, liveBlock ? liveBlock.to : this.blockTo)
      );
      let targetPos: number;
      if (direction === 'before') {
        targetPos = from > 0 ? doc.lineAt(from - 1).to : 0;
      } else {
        targetPos =
          to < docLen ? doc.lineAt(Math.min(docLen, to + 1)).from : docLen;
      }
      view.dispatch({
        selection: EditorSelection.cursor(targetPos),
        scrollIntoView: true,
      });
      view.focus();
    };

    root.render(
      React.createElement(HtmlBlockElement, {
        slice: this.slice,
        filePath: this.filePath,
        bridgeCss: this.config.bridgeCss,
        editable: true,
        resolveAssetUrl: this.config.resolveAssetUrl,
        onCommitTextEdit: this.config.onCommitHtmlBlockPatch,
        onAskAiForBlock: this.config.onAskAiForHtmlBlock,
        onOpenLink: this.config.onOpenLink,
        onExitBlock: handleExitBlock,
      })
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'beread-lp-html-block';
    wrapper.dataset.blockId = this.slice.blockId;

    const root = createRoot(wrapper);
    htmlBlockRoots.set(wrapper, root);
    this.renderIntoRoot(root, view, wrapper);
    observeWidgetResize(wrapper, view, this.heightCacheKey);
    return wrapper;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const root = htmlBlockRoots.get(dom);
    if (!root) {
      return false;
    }
    dom.dataset.blockId = this.slice.blockId;
    observedElementCacheKeys.set(dom, this.heightCacheKey);
    this.renderIntoRoot(root, view, dom);
    return true;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
    const root = htmlBlockRoots.get(dom);
    if (root) {
      htmlBlockRoots.delete(dom);
      queueMicrotask(() => {
        root.unmount();
      });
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
  frameEl: HTMLDivElement;
  tableEl: HTMLTableElement;
  view: EditorView;
  onOpenLink: (href: string) => void;
  resolveAssetUrl: (src: string) => string;
  pendingFocus: { row: number; col: number } | null;
  disposeSmartTable: (() => void) | null;
  reattachSmartTable: () => void;
  renderTable: (view: EditorView) => void;
}

function isCaretAtCellVerticalBoundary(
  cellEl: HTMLElement,
  edge: 'top' | 'bottom'
): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0) {
    return true;
  }
  if (!sel.isCollapsed) {
    return false;
  }
  const range = sel.getRangeAt(0);
  if (!cellEl.contains(range.startContainer)) {
    return true;
  }
  const cellRect = cellEl.getBoundingClientRect();
  if (cellRect.height <= 0) {
    if (!cellEl.querySelector('br, div, p')) {
      return true;
    }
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
  const caretRect =
    rects.length > 0 ? rects[0] : range.getBoundingClientRect();
  if (!caretRect || (caretRect.height <= 0 && caretRect.top === 0)) {
    return true;
  }
  let padTop = 0;
  let padBottom = 0;
  if (typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(cellEl);
    padTop = parseFloat(cs.paddingTop) || 0;
    padBottom = parseFloat(cs.paddingBottom) || 0;
  }
  const tolerance = Math.max(8, caretRect.height * 0.65);
  if (edge === 'top') {
    return caretRect.top <= cellRect.top + padTop + tolerance;
  }
  return caretRect.bottom >= cellRect.bottom - padBottom - tolerance;
}

interface TableCellMeta {
  rowIdx: number;
  colIdx: number;
  cancelled: boolean;
  renderedText: string | undefined;
}

const tableControllers = new WeakMap<HTMLElement, TableWidgetController>();
const tableCellMeta = new WeakMap<HTMLElement, TableCellMeta>();

function alignmentIcon(alignment: TableAlignment): string {
  switch (alignment) {
    case 'left':
      return '⇤';
    case 'center':
      return '↔';
    case 'right':
      return '⇥';
    default:
      return '≡';
  }
}

function alignmentTitle(alignment: TableAlignment): string {
  switch (alignment) {
    case 'left':
      return '左对齐（点击切换）';
    case 'center':
      return '居中对齐（点击切换）';
    case 'right':
      return '右对齐（点击切换）';
    default:
      return '默认对齐（点击切换）';
  }
}

function insertPlainTextAtSelection(text: string): void {
  if (typeof document === 'undefined') {
    return;
  }
  try {
    if (document.execCommand('insertText', false, text)) {
      return;
    }
  } catch {
    // Fall through to Range insertion
  }
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) {
    return;
  }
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
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

function isUnsafeTableLinkHref(href: string): boolean {
  return /^\s*(?:javascript|vbscript|data):/i.test(href);
}

function findInlineCodeClose(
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
        return i;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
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
  if (!text.includes('\\')) {
    return text;
  }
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

function findBalancedBracketEnd(text: string, openIdx: number): number {
  let depth = 1;
  for (let j = openIdx + 1; j < text.length; j++) {
    const c = text.charCodeAt(j);
    if (c === 92 /* \ */ && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (c === 91 /* [ */) {
      depth += 1;
    } else if (c === 93 /* ] */) {
      depth -= 1;
      if (depth === 0) {
        return j;
      }
    }
  }
  return -1;
}

function findBalancedParenEnd(text: string, openIdx: number): number {
  let depth = 1;
  let quote: number | null = null;
  for (let j = openIdx + 1; j < text.length; j++) {
    const c = text.charCodeAt(j);
    if (c === 92 /* \ */ && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (quote !== null) {
      if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === 34 /* " */ || c === 39 /* ' */) {
      quote = c;
      continue;
    }
    if (c === 40 /* ( */) {
      depth += 1;
    } else if (c === 41 /* ) */) {
      depth -= 1;
      if (depth === 0) {
        return j;
      }
    }
  }
  return -1;
}

function parseMarkdownTitleToken(raw: string): string | null {
  if (raw.length < 2) {
    return null;
  }
  const first = raw.charCodeAt(0);
  const last = raw.charCodeAt(raw.length - 1);
  if (
    (first === 34 /* " */ && last === 34) ||
    (first === 39 /* ' */ && last === 39) ||
    (first === 40 /* ( */ && last === 41 /* ) */)
  ) {
    return unescapeMarkdownPunctuation(raw.slice(1, -1));
  }
  return null;
}

function parseMarkdownLinkTarget(
  rawTarget: string
): { href: string; title?: string } {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return { href: '' };
  }

  // Angle-bracketed destination: <dest> optional-title
  if (trimmed.startsWith('<')) {
    let endAngle = -1;
    for (let j = 1; j < trimmed.length; j++) {
      const c = trimmed.charCodeAt(j);
      if (c === 92 /* \ */ && j + 1 < trimmed.length) {
        j += 1;
        continue;
      }
      if (c === 62 /* > */) {
        endAngle = j;
        break;
      }
    }
    if (endAngle !== -1) {
      const href = unescapeMarkdownPunctuation(trimmed.slice(1, endAngle).trim());
      const rest = trimmed.slice(endAngle + 1).trim();
      if (!rest) {
        return { href };
      }
      const title = parseMarkdownTitleToken(rest);
      if (title !== null) {
        return { href, title };
      }
      return { href };
    }
  }

  // Unbracketed destination followed by optional whitespace + title
  let splitIdx = -1;
  for (let j = 0; j < trimmed.length; j++) {
    const c = trimmed.charCodeAt(j);
    if (c === 92 /* \ */ && j + 1 < trimmed.length) {
      j += 1;
      continue;
    }
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      splitIdx = j;
      break;
    }
  }

  if (splitIdx !== -1) {
    const head = trimmed.slice(0, splitIdx);
    const rest = trimmed.slice(splitIdx).trim();
    const title = parseMarkdownTitleToken(rest);
    if (title !== null) {
      return {
        href: unescapeMarkdownPunctuation(head),
        title,
      };
    }
  }

  return { href: unescapeMarkdownPunctuation(trimmed) };
}

function findInlineDelimClose(
  text: string,
  startIndex: number,
  delim: string,
  requireWordBoundary: boolean
): number {
  const delimLen = delim.length;
  const delimChar = delim.charCodeAt(0);
  let i = startIndex;
  while (i + delimLen <= text.length) {
    const ch = text.charCodeAt(i);
    if (
      ch === 92 /* \ */ &&
      i + 1 < text.length &&
      isAsciiPunctuation(text.charCodeAt(i + 1))
    ) {
      i += 2;
      continue;
    }
    // Skip inline code spans so delimiters inside code don't prematurely close
    if (ch === 96 /* ` */) {
      let run = 0;
      while (i + run < text.length && text.charCodeAt(i + run) === 96) {
        run += 1;
      }
      const closeIdx = findInlineCodeClose(text, i + run, run);
      if (closeIdx !== -1) {
        i = closeIdx + run;
        continue;
      }
      i += run;
      continue;
    }

    if (text.startsWith(delim, i)) {
      // For `**` inside `***bold italic***`, close on the trailing `**`
      if (
        delimLen === 2 &&
        i + 2 < text.length &&
        text.charCodeAt(i + 2) === delimChar
      ) {
        i += 1;
        continue;
      }
      // For single `*` / `_`, don't match a doubled delimiter `**` / `__`
      if (
        delimLen === 1 &&
        i + 1 < text.length &&
        text.charCodeAt(i + 1) === delimChar
      ) {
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
      if (i > startIndex) {
        return i;
      }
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
  const a = document.createElement('a');
  a.className = 'beread-lp-table-link';
  if (href && !isUnsafeTableLinkHref(href)) {
    a.setAttribute('href', href);
    a.setAttribute('data-lp-link', 'true');
    a.setAttribute('data-lp-href', href);
  }
  if (title) {
    a.title = title;
  }
  a.addEventListener('mousedown', (e) => {
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
  a.addEventListener('click', (e) => {
    e.preventDefault();
    if (
      (e.metaKey || e.ctrlKey) &&
      onOpenLink &&
      href &&
      !isUnsafeTableLinkHref(href)
    ) {
      e.stopPropagation();
      onOpenLink(href);
    }
  });
  return a;
}

const TABLE_AUTOLINK_RE =
  /^<((?:https?:\/\/|mailto:|file:\/\/\/|file:\/\/localhost\/)[^\s<>]+)>/i;
const TABLE_BARE_URL_RE =
  /^https?:\/\/[^\s<>[\]"`\u3000\uff08\uff09\u3010\u3011\u300a\u300b\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]+/i;

function trimTableBareUrlPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (
      ch === '.' ||
      ch === ',' ||
      ch === ';' ||
      ch === ':' ||
      ch === '!' ||
      ch === '?' ||
      ch === "'" ||
      ch === '"'
    ) {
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

  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text.charCodeAt(i);

    // 0. Backslash-escaped ASCII punctuation (e.g. \*literal\*, \[text\])
    if (
      ch === 92 /* \ */ &&
      i + 1 < len &&
      isAsciiPunctuation(text.charCodeAt(i + 1))
    ) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // 1. <br>, <br/>, <br /> and angle-bracket autolinks <https://...> / <mailto:...> / <file:///...>
    if (ch === 60 /* < */) {
      const brMatch = /^<br\s*\/?>/i.exec(text.slice(i, i + 12));
      if (brMatch) {
        flush();
        parent.appendChild(document.createElement('br'));
        i += brMatch[0].length;
        continue;
      }
      const autoMatch = TABLE_AUTOLINK_RE.exec(text.slice(i));
      if (autoMatch) {
        const href = autoMatch[1];
        flush();
        const a = createTableLinkElement(href, undefined, onOpenLink);
        a.textContent = href;
        parent.appendChild(a);
        i += autoMatch[0].length;
        continue;
      }
    }

    // 2. Inline code `...`
    if (ch === 96 /* ` */) {
      let tickLen = 0;
      while (i + tickLen < len && text.charCodeAt(i + tickLen) === 96) {
        tickLen += 1;
      }
      const closeIdx = findInlineCodeClose(text, i + tickLen, tickLen);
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
        const codeEl = document.createElement('code');
        codeEl.textContent = codeText;
        parent.appendChild(codeEl);
        i = closeIdx + tickLen;
        continue;
      }
      buf += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // 3a. Image ![alt](src "optional title")
    if (ch === 33 /* ! */ && i + 1 < len && text.charCodeAt(i + 1) === 91 /* [ */) {
      const closeBracket = findBalancedBracketEnd(text, i + 1);
      if (closeBracket !== -1 && text.charCodeAt(closeBracket + 1) === 40 /* ( */) {
        const closeParen = findBalancedParenEnd(text, closeBracket + 1);
        if (closeParen !== -1) {
          const alt = unescapeMarkdownPunctuation(text.slice(i + 2, closeBracket));
          const { href: rawSrc, title } = parseMarkdownLinkTarget(
            text.slice(closeBracket + 2, closeParen)
          );
          if (rawSrc && !isUnsafeTableLinkHref(rawSrc)) {
            flush();
            const img = document.createElement('img');
            img.className = 'beread-lp-table-img';
            img.src = resolveAssetUrl ? resolveAssetUrl(rawSrc) : rawSrc;
            img.alt = alt;
            if (title) {
              img.title = title;
            }
            img.loading = 'lazy';
            if (onImageLoad) {
              img.addEventListener('load', onImageLoad, { once: true });
            }
            parent.appendChild(img);
          } else {
            buf += alt;
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 3b. Link [label](href "optional title")
    if (ch === 91 /* [ */) {
      const closeBracket = findBalancedBracketEnd(text, i);
      if (closeBracket !== -1 && text.charCodeAt(closeBracket + 1) === 40 /* ( */) {
        const closeParen = findBalancedParenEnd(text, closeBracket + 1);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const { href, title } = parseMarkdownLinkTarget(
            text.slice(closeBracket + 2, closeParen)
          );
          flush();
          const a = createTableLinkElement(href, title, onOpenLink);
          if (label.length > 0) {
            appendTableInlineMarkdownNodes(
              a,
              label,
              onOpenLink,
              resolveAssetUrl,
              depth + 1,
              onImageLoad
            );
          } else {
            a.textContent = href;
          }
          parent.appendChild(a);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 3c. Bare http(s):// URL in table cell
    if (
      (ch === 104 /* h */ || ch === 72 /* H */) &&
      (i === 0 || !isWordCharCode(text.charCodeAt(i - 1)))
    ) {
      const urlMatch = TABLE_BARE_URL_RE.exec(text.slice(i));
      if (urlMatch) {
        const cleanedUrl = trimTableBareUrlPunctuation(urlMatch[0]);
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

    // 4. **bold**, __bold__, ~~strike~~, ==highlight==, *italic*, _italic_
    if (
      ch === 42 /* * */ ||
      ch === 95 /* _ */ ||
      ch === 126 /* ~ */ ||
      ch === 61 /* = */
    ) {
      let delim = '';
      let tagName = '';
      let wordBoundary = false;

      if (text.startsWith('**', i)) {
        delim = '**';
        tagName = 'strong';
      } else if (text.startsWith('__', i)) {
        delim = '__';
        tagName = 'strong';
        wordBoundary = true;
      } else if (text.startsWith('~~', i)) {
        delim = '~~';
        tagName = 'del';
      } else if (text.startsWith('==', i)) {
        delim = '==';
        tagName = 'mark';
      } else if (ch === 42 /* * */) {
        delim = '*';
        tagName = 'em';
      } else if (ch === 95 /* _ */) {
        delim = '_';
        tagName = 'em';
        wordBoundary = true;
      }

      if (delim) {
        const prevWord =
          wordBoundary && i > 0 && isWordCharCode(text.charCodeAt(i - 1));
        if (!prevWord) {
          const closeIdx = findInlineDelimClose(
            text,
            i + delim.length,
            delim,
            wordBoundary
          );
          if (closeIdx !== -1) {
            const inner = text.slice(i + delim.length, closeIdx);
            if (inner.trim().length > 0) {
              flush();
              const el = document.createElement(tagName);
              appendTableInlineMarkdownNodes(
                el,
                inner,
                onOpenLink,
                resolveAssetUrl,
                depth + 1,
                onImageLoad
              );
              parent.appendChild(el);
              i = closeIdx + delim.length;
              continue;
            }
          }
        }
      }
    }

    buf += text[i];
    i += 1;
  }

  flush();
}

function renderTableCellInlineMarkdown(
  cellEl: HTMLElement,
  raw: string,
  onOpenLink?: (href: string) => void,
  resolveAssetUrl?: (src: string) => string,
  onImageLoad?: () => void
): void {
  const frag = document.createDocumentFragment();
  if (raw.length > 0) {
    appendTableInlineMarkdownNodes(
      frag,
      raw,
      onOpenLink,
      resolveAssetUrl,
      0,
      onImageLoad
    );
  }
  cellEl.replaceChildren(frag);
}

export function extractTableCellMarkdown(cellEl: HTMLElement): string {
  const parts: string[] = [];

  const isBlockEl = (node: Node | undefined): boolean => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) {
      return false;
    }
    const tag = (node as HTMLElement).tagName.toUpperCase();
    return tag === 'DIV' || tag === 'P';
  };

  const appendText = (text: string) => {
    const normalized = text.replace(/\u00a0/g, ' ').replace(/\r?\n/g, '<br>');
    if (normalized.length > 0) {
      parts.push(normalized);
    }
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
        appendText(child.nodeValue ?? '');
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      const el = child as HTMLElement;
      const tag = el.tagName.toUpperCase();

      if (tag === 'BR') {
        parts.push('<br>');
        continue;
      }

      if (tag === 'DIV' || tag === 'P') {
        walkChildren(el, true);
        continue;
      }

      walkChildren(el, false);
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
  if (!sel) {
    return false;
  }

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
    if (r && cellEl.contains(r.startContainer)) {
      targetRange = r;
    }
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

  if (!targetRange) {
    const textNode = cellEl.firstChild;
    if (textNode && textNode.nodeType === Node.TEXT_NODE) {
      const textLen = textNode.nodeValue?.length ?? 0;
      const rect = cellEl.getBoundingClientRect();
      if (rect.width > 0 && textLen > 0) {
        const ratio = Math.max(
          0,
          Math.min(1, (clientX - rect.left) / rect.width)
        );
        const offset = Math.round(ratio * textLen);
        const r = document.createRange();
        r.setStart(textNode, offset);
        r.collapse(true);
        targetRange = r;
      }
    }
  }

  if (!targetRange) {
    return false;
  }

  sel.removeAllRanges();
  sel.addRange(targetRange);
  return true;
}

class TableBlockWidget extends WidgetType {
  private readonly block: TableBlockDescriptor;
  private readonly onOpenLink: (href: string) => void;
  private readonly resolveAssetUrl: (src: string) => string;

  constructor(
    block: TableBlockDescriptor,
    onOpenLink: (href: string) => void,
    resolveAssetUrl: (src: string) => string
  ) {
    super();
    this.block = block;
    this.onOpenLink = onOpenLink;
    this.resolveAssetUrl = resolveAssetUrl;
  }

  private get heightCacheKey(): string {
    return `table:${this.block.key}`;
  }

  get estimatedHeight(): number {
    return getCachedWidgetHeight(this.heightCacheKey, 160);
  }

  eq(other: TableBlockWidget): boolean {
    return (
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
        const liveFrom = Math.max(0, Math.min(docLen, liveBlock.from));
        const liveTo = Math.max(liveFrom, Math.min(docLen, liveBlock.to));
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
        // Fallback to clamped descriptor range if DOM is not mounted in view
      }
    }
    const clampedFrom = Math.max(0, Math.min(docLen, block.from));
    const clampedTo = Math.max(clampedFrom, Math.min(docLen, block.to));
    return { from: clampedFrom, to: clampedTo };
  }

  private static commitTable(
    view: EditorView,
    block: TableBlockDescriptor,
    nextTable: ParsedGfmTable,
    wrap: HTMLElement | null = null
  ): void {
    const lineEnding = getDocLineEnding(view.state);
    const nextRaw = serializeGfmTable(nextTable, lineEnding);
    const { from, to } = TableBlockWidget.resolveTableRange(view, wrap, block);
    const current = view.state.doc.sliceString(from, to);
    if (current === nextRaw) {
      return;
    }
    view.dispatch({
      changes: { from, to, insert: nextRaw },
    });
  }

  private static focusCell(
    tableEl: HTMLTableElement,
    row: number,
    col: number
  ): boolean {
    const cell = tableEl.querySelector<HTMLElement>(
      `[data-row="${row}"][data-col="${col}"][contenteditable="true"]`
    );
    if (!cell) {
      return false;
    }
    cell.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(cell);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'beread-lp-table-wrap';
    wrap.dataset.blockKey = this.block.key;

    // Top-right hover toolbar
    const toolbar = document.createElement('div');
    toolbar.className = 'beread-lp-table-toolbar';

    const addRowBtn = document.createElement('button');
    addRowBtn.type = 'button';
    addRowBtn.className = 'beread-lp-table-btn';
    addRowBtn.textContent = '+ 行';
    addRowBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ctrl = tableControllers.get(wrap);
      if (!ctrl) return;
      const nextRowIdx = ctrl.block.table.rows.length;
      ctrl.pendingFocus = { row: nextRowIdx, col: 0 };
      TableBlockWidget.commitTable(
        view,
        ctrl.block,
        insertTableRow(ctrl.block.table),
        wrap
      );
    });

    const addColBtn = document.createElement('button');
    addColBtn.type = 'button';
    addColBtn.className = 'beread-lp-table-btn';
    addColBtn.textContent = '+ 列';
    addColBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ctrl = tableControllers.get(wrap);
      if (!ctrl) return;
      const nextColIdx = ctrl.block.table.headers.length;
      ctrl.pendingFocus = { row: -1, col: nextColIdx };
      TableBlockWidget.commitTable(
        view,
        ctrl.block,
        insertTableColumn(ctrl.block.table),
        wrap
      );
    });

    const sourceBtn = document.createElement('button');
    sourceBtn.type = 'button';
    sourceBtn.className = 'beread-lp-table-btn beread-lp-table-source-btn';
    sourceBtn.textContent = '源码';
    sourceBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const liveBlock = findLiveBlockAtDom(view, wrap, 'table');
      const ctrl = tableControllers.get(wrap);
      view.dispatch({
        effects: toggleRawBlockEffect.of(
          liveBlock ? liveBlock.key : ctrl ? ctrl.block.key : this.block.key
        ),
      });
    });

    toolbar.append(addRowBtn, addColBtn, sourceBtn);

    const tableEl = document.createElement('table');
    tableEl.className = 'beread-lp-table';

    const frameEl = document.createElement('div');
    frameEl.className = 'beread-lp-table-frame';
    frameEl.dataset.overflow = 'false';
    frameEl.dataset.canScrollLeft = 'false';
    frameEl.dataset.canScrollRight = 'false';

    const scrollEl = document.createElement('div');
    scrollEl.className = 'beread-lp-table-scroll';
    scrollEl.appendChild(tableEl);

    const xbarEl = document.createElement('div');
    xbarEl.className = 'beread-table-xbar';
    xbarEl.setAttribute('aria-hidden', 'true');

    const xbarTrackEl = document.createElement('div');
    xbarTrackEl.className = 'beread-table-xbar-track';

    const xbarThumbEl = document.createElement('div');
    xbarThumbEl.className = 'beread-table-xbar-thumb';

    xbarTrackEl.appendChild(xbarThumbEl);
    xbarEl.appendChild(xbarTrackEl);
    frameEl.append(scrollEl, xbarEl);

    const controller: TableWidgetController = {
      block: this.block,
      frameEl,
      tableEl,
      view,
      onOpenLink: this.onOpenLink,
      resolveAssetUrl: this.resolveAssetUrl,
      pendingFocus: null,
      disposeSmartTable: null,
      reattachSmartTable: () => {
        if (controller.disposeSmartTable) {
          controller.disposeSmartTable();
          controller.disposeSmartTable = null;
        }
        controller.disposeSmartTable = attachSmartTableFrame(frameEl);
      },
      renderTable: (currentView: EditorView) => {
        controller.view = currentView;
        const { table } = controller.block;
        const colCount = table.headers.length;
        const rowCount = table.rows.length;

        const thead = document.createElement('thead');

        // Column controls row (alignment cycle + delete column)
        const ctrlTr = document.createElement('tr');
        ctrlTr.className = 'beread-lp-table-col-controls-row';
        for (let c = 0; c < colCount; c++) {
          const ctrlTh = document.createElement('th');
          ctrlTh.className = 'beread-lp-table-col-ctrl';

          const align = c < table.alignments.length ? table.alignments[c] : null;
          const alignBtn = document.createElement('button');
          alignBtn.type = 'button';
          alignBtn.className = 'beread-lp-table-align-btn';
          alignBtn.textContent = alignmentIcon(align);
          alignBtn.title = alignmentTitle(align);
          alignBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            TableBlockWidget.commitTable(
              controller.view,
              controller.block,
              cycleColumnAlignment(controller.block.table, c),
              wrap
            );
          });

          const delColBtn = document.createElement('button');
          delColBtn.type = 'button';
          delColBtn.className = 'beread-lp-table-del-col-btn';
          delColBtn.textContent = '×';
          delColBtn.title = '删除列';
          delColBtn.disabled = colCount <= 1;
          delColBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (controller.block.table.headers.length <= 1) return;
            TableBlockWidget.commitTable(
              controller.view,
              controller.block,
              deleteTableColumn(controller.block.table, c),
              wrap
            );
          });

          ctrlTh.append(alignBtn, delColBtn);
          ctrlTr.appendChild(ctrlTh);
        }
        const cornerCtrlTh = document.createElement('th');
        cornerCtrlTh.className = 'beread-lp-table-row-action-head';
        ctrlTr.appendChild(cornerCtrlTh);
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

          const align =
            colIdx < table.alignments.length ? table.alignments[colIdx] : null;
          if (align) {
            cellEl.style.textAlign = align;
          }
        };

        // Header row
        const headerTr = document.createElement('tr');
        headerTr.className = 'beread-lp-table-header-row';
        for (let c = 0; c < colCount; c++) {
          const th = document.createElement('th');
          th.className = 'beread-lp-table-th';
          initCell(th, -1, c, table.headers[c] ?? '');
          headerTr.appendChild(th);
        }
        const cornerHeadTh = document.createElement('th');
        cornerHeadTh.className = 'beread-lp-table-row-action-head';
        headerTr.appendChild(cornerHeadTh);
        thead.appendChild(headerTr);

        // Body rows
        const tbody = document.createElement('tbody');
        for (let r = 0; r < rowCount; r++) {
          const tr = document.createElement('tr');
          tr.dataset.row = String(r);
          const row = table.rows[r];
          for (let c = 0; c < colCount; c++) {
            const td = document.createElement('td');
            td.className = 'beread-lp-table-td';
            initCell(td, r, c, row[c] ?? '');
            tr.appendChild(td);
          }

          const actionTd = document.createElement('td');
          actionTd.className = 'beread-lp-table-row-actions';
          const delRowBtn = document.createElement('button');
          delRowBtn.type = 'button';
          delRowBtn.className = 'beread-lp-table-del-row-btn';
          delRowBtn.textContent = '×';
          delRowBtn.title = '删除行';
          delRowBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            TableBlockWidget.commitTable(
              controller.view,
              controller.block,
              deleteTableRow(controller.block.table, r),
              wrap
            );
          });
          actionTd.appendChild(delRowBtn);
          tr.appendChild(actionTd);
          tbody.appendChild(tr);
        }

        tableEl.replaceChildren(thead, tbody);
        controller.reattachSmartTable();

        if (controller.pendingFocus) {
          const { row, col } = controller.pendingFocus;
          controller.pendingFocus = null;
          queueMicrotask(() => {
            TableBlockWidget.focusCell(tableEl, row, col);
          });
        }
      },
    };

    const renderCell = (
      cellEl: HTMLTableCellElement,
      meta: TableCellMeta,
      rawValue: string
    ) => {
      renderTableCellInlineMarkdown(
        cellEl,
        rawValue,
        controller.onOpenLink,
        controller.resolveAssetUrl,
        () => controller.view.requestMeasure()
      );
      cellEl.dataset.rendered = 'true';
      cellEl.dataset.rawValue = rawValue;
      meta.renderedText = undefined;
      delete cellEl.dataset.renderedText;
      cellEl.dataset.renderedHasElements =
        cellEl.children.length > 0 ? 'true' : 'false';
    };

    const getCurrentValue = (meta: TableCellMeta): string => {
      const t = controller.block.table;
      if (meta.rowIdx === -1) {
        return t.headers[meta.colIdx] ?? '';
      }
      return t.rows[meta.rowIdx]?.[meta.colIdx] ?? '';
    };

    const readCellValue = (
      cellEl: HTMLTableCellElement,
      meta: TableCellMeta
    ): string => {
      const extracted = extractTableCellMarkdown(cellEl);
      if (cellEl.dataset.rendered === 'true') {
        if (
          meta.renderedText !== undefined &&
          meta.renderedText === extracted &&
          (cellEl.dataset.renderedHasElements !== 'true' ||
            cellEl.children.length > 0)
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

    const commitCell = (
      cellEl: HTMLTableCellElement,
      meta: TableCellMeta
    ): ParsedGfmTable => {
      const currentView = controller.view;
      const nextVal = readCellValue(cellEl, meta);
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
        const cellPatch = patchGfmTableCell(
          currentRaw,
          meta.rowIdx,
          meta.colIdx,
          nextVal
        );
        if (cellPatch) {
          const patchFrom = from + cellPatch.from;
          const patchTo = from + cellPatch.to;
          if (
            currentView.state.doc.sliceString(patchFrom, patchTo) !==
            cellPatch.insert
          ) {
            currentView.dispatch({
              changes: {
                from: patchFrom,
                to: patchTo,
                insert: cellPatch.insert,
              },
            });
          }
        } else {
          TableBlockWidget.commitTable(
            currentView,
            controller.block,
            updated,
            wrap
          );
        }
        resultTable = updated;
      }
      if (document.activeElement !== cellEl) {
        renderCell(cellEl, meta, nextVal);
      }
      return resultTable;
    };

    const locateCell = (
      target: EventTarget | null
    ): { cellEl: HTMLTableCellElement; meta: TableCellMeta } | null => {
      const el =
        target instanceof HTMLElement
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (!el) {
        return null;
      }
      const cellEl = el.closest<HTMLTableCellElement>('[data-lp-table-cell]');
      if (!cellEl || !tableEl.contains(cellEl)) {
        return null;
      }
      const meta = tableCellMeta.get(cellEl);
      if (!meta) {
        return null;
      }
      return { cellEl, meta };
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
      if (!hit) {
        lastMouseDown = null;
        return;
      }
      lastMouseDown = {
        cellEl: hit.cellEl,
        clientX: e.clientX,
        clientY: e.clientY,
        time: Date.now(),
      };
    });

    // Delegated listeners attached once on tableEl instead of per cell
    tableEl.addEventListener('focusin', (e) => {
      const hit = locateCell(e.target);
      if (!hit) return;
      const { cellEl, meta } = hit;
      meta.cancelled = false;
      const clickInfo =
        lastMouseDown &&
        lastMouseDown.cellEl === cellEl &&
        Date.now() - lastMouseDown.time < 500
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
            });
          }
        }
      }
    });

    tableEl.addEventListener('focusout', (e) => {
      const hit = locateCell(e.target);
      if (!hit) return;
      const { cellEl, meta } = hit;
      if (e.relatedTarget instanceof Node && cellEl.contains(e.relatedTarget)) {
        return;
      }
      if (meta.cancelled) {
        meta.cancelled = false;
        return;
      }
      commitCell(cellEl, meta);
    });

    tableEl.addEventListener('paste', (e) => {
      const hit = locateCell(e.target);
      if (!hit) return;
      e.preventDefault();
      const plain = e.clipboardData?.getData('text/plain') ?? '';
      insertPlainTextAtSelection(plain.replace(/\r?\n/g, ' '));
    });

    let isTableComposing = false;
    let lastTableCompositionEndTs = 0;
    tableEl.addEventListener('compositionstart', () => {
      isTableComposing = true;
    });
    tableEl.addEventListener('compositionend', () => {
      isTableComposing = false;
      lastTableCompositionEndTs = Date.now();
    });

    const exitTableToEditor = (direction: 'before' | 'after') => {
      const currentView = controller.view;
      const { from, to } = TableBlockWidget.resolveTableRange(
        currentView,
        wrap,
        controller.block
      );
      const doc = currentView.state.doc;
      let targetPos: number;
      if (direction === 'before') {
        targetPos = from > 0 ? doc.lineAt(from - 1).to : 0;
      } else {
        targetPos =
          to < doc.length
            ? doc.lineAt(Math.min(doc.length, to + 1)).from
            : doc.length;
      }
      currentView.dispatch({
        selection: EditorSelection.cursor(targetPos),
        scrollIntoView: true,
      });
      currentView.focus();
    };

    tableEl.addEventListener('keydown', (e) => {
      if (isTableComposing || e.isComposing || e.keyCode === 229) {
        return;
      }
      const hit = locateCell(e.target);
      if (!hit) return;
      const { cellEl, meta } = hit;
      const { rowIdx, colIdx } = meta;

      const isMod = e.metaKey || e.ctrlKey;
      const lowerKey = e.key.toLowerCase();
      if (isMod && !e.altKey && (lowerKey === 'z' || lowerKey === 'y')) {
        const isRedo = lowerKey === 'y' || (lowerKey === 'z' && e.shiftKey);
        e.preventDefault();
        e.stopPropagation();
        commitCell(cellEl, meta);
        if (isRedo) {
          redo(controller.view);
        } else {
          undo(controller.view);
        }
        if (cellEl.isConnected && document.activeElement === cellEl) {
          const syncedVal = getCurrentValue(meta);
          cellEl.dataset.rendered = 'false';
          cellEl.dataset.rawValue = syncedVal;
          if ((cellEl.textContent ?? '') !== syncedVal) {
            cellEl.textContent = syncedVal;
            const sel = window.getSelection();
            if (sel) {
              const range = document.createRange();
              range.selectNodeContents(cellEl);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          }
        }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        meta.cancelled = true;
        const curVal = getCurrentValue(meta);
        renderCell(cellEl, meta, curVal);
        exitTableToEditor('after');
        return;
      }

      if (
        (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
        !e.shiftKey &&
        !e.altKey &&
        !isMod
      ) {
        if (
          e.key === 'ArrowUp' &&
          rowIdx === -1 &&
          isCaretAtCellVerticalBoundary(cellEl, 'top')
        ) {
          e.preventDefault();
          e.stopPropagation();
          commitCell(cellEl, meta);
          exitTableToEditor('before');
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
          exitTableToEditor('after');
          return;
        }
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        const curCols = controller.block.table.headers.length;
        const curRows = controller.block.table.rows.length;
        let targetRow = rowIdx;
        let targetCol = e.shiftKey ? colIdx - 1 : colIdx + 1;

        if (targetCol >= curCols) {
          targetCol = 0;
          targetRow += 1;
        } else if (targetCol < 0) {
          targetCol = curCols - 1;
          targetRow -= 1;
        }

        if (targetRow >= curRows) {
          // Append a new row when tabbing past the last cell
          const updated = insertTableRow(
            updateTableCell(
              controller.block.table,
              rowIdx,
              colIdx,
              readCellValue(cellEl, meta)
            )
          );
          controller.pendingFocus = { row: curRows, col: 0 };
          TableBlockWidget.commitTable(
            controller.view,
            controller.block,
            updated,
            wrap
          );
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
        return;
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        if (isImeConfirmEvent(e, lastTableCompositionEndTs)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const curRows = controller.block.table.rows.length;
        const targetRow = rowIdx + 1;
        if (targetRow >= curRows) {
          const updated = insertTableRow(
            updateTableCell(
              controller.block.table,
              rowIdx,
              colIdx,
              readCellValue(cellEl, meta)
            )
          );
          controller.pendingFocus = { row: curRows, col: colIdx };
          TableBlockWidget.commitTable(
            controller.view,
            controller.block,
            updated,
            wrap
          );
          return;
        }
        controller.pendingFocus = { row: targetRow, col: colIdx };
        commitCell(cellEl, meta);
        if (controller.pendingFocus) {
          const { row, col } = controller.pendingFocus;
          controller.pendingFocus = null;
          TableBlockWidget.focusCell(controller.tableEl, row, col);
        }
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
    if (!ctrl) {
      return false;
    }
    const prev = ctrl.block.table;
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

    if (sameShape) {
      const active = document.activeElement;
      const cells = ctrl.tableEl.querySelectorAll<HTMLElement>(
        '[data-lp-table-cell]'
      );
      let anyCellUpdated = false;
      cells.forEach((cell) => {
        if (cell === active) {
          return;
        }
        const meta = tableCellMeta.get(cell);
        const r = meta ? meta.rowIdx : Number(cell.dataset.row);
        const c = meta ? meta.colIdx : Number(cell.dataset.col);
        const expected =
          r === -1 ? (next.headers[c] ?? '') : (next.rows[r]?.[c] ?? '');
        if (
          cell.dataset.rawValue !== expected ||
          cell.dataset.rendered !== 'true'
        ) {
          renderTableCellInlineMarkdown(
            cell,
            expected,
            this.onOpenLink,
            this.resolveAssetUrl,
            () => view.requestMeasure()
          );
          cell.dataset.rendered = 'true';
          cell.dataset.rawValue = expected;
          if (meta) {
            meta.renderedText = undefined;
          }
          delete cell.dataset.renderedText;
          cell.dataset.renderedHasElements =
            cell.children.length > 0 ? 'true' : 'false';
          anyCellUpdated = true;
        }
      });
      if (anyCellUpdated) {
        ctrl.reattachSmartTable();
      }
      if (ctrl.pendingFocus) {
        const { row, col } = ctrl.pendingFocus;
        ctrl.pendingFocus = null;
        TableBlockWidget.focusCell(ctrl.tableEl, row, col);
      }
      return true;
    }

    ctrl.renderTable(view);
    return true;
  }

  destroy(dom: HTMLElement): void {
    const ctrl = tableControllers.get(dom);
    if (ctrl) {
      if (ctrl.disposeSmartTable) {
        ctrl.disposeSmartTable();
        ctrl.disposeSmartTable = null;
      }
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
    const langs = SUPPORTED_HLJS_LANGUAGES.slice();
    langs.sort((a, b) => a.localeCompare(b));
    cachedHljsLanguages = langs;
  }
  return cachedHljsLanguages;
}

const codeHeaderCleanupTimers = new WeakMap<HTMLElement, number>();

function extractLiveCodeBody(
  view: EditorView,
  header: HTMLElement,
  fallbackBlock: CodeBlockDescriptor
): string {
  const liveBlock = findLiveBlockAtDom(view, header, 'code');
  if (liveBlock) {
    return liveBlock.codeBody;
  }
  const doc = view.state.doc;
  const docLen = doc.length;
  let openPos = Math.max(0, Math.min(docLen, fallbackBlock.openLineFrom));
  try {
    const domPos = view.posAtDOM(header);
    if (domPos >= 0 && domPos <= docLen) {
      openPos = domPos;
    }
  } catch {
    // Fallback to clamped openLineFrom if header is detached
  }
  const openLine = doc.lineAt(openPos);
  const parsed = parseFenceOpenFast(openLine.text);
  if (!parsed) {
    return fallbackBlock.codeBody;
  }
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
  private readonly block: CodeBlockDescriptor;
  private readonly noWrap: boolean;

  constructor(block: CodeBlockDescriptor, noWrap: boolean) {
    super();
    this.block = block;
    this.noWrap = noWrap;
  }

  get estimatedHeight(): number {
    return 34;
  }

  eq(other: CodeHeaderWidget): boolean {
    return (
      this.block.openIndent === other.block.openIndent &&
      this.block.fenceStr === other.block.fenceStr &&
      this.block.lang === other.block.lang &&
      this.block.infoRest === other.block.infoRest &&
      this.noWrap === other.noWrap
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const header = document.createElement('div');
    header.className =
      'beread-lp-code-header' + (this.noWrap ? ' is-no-wrap' : '');
    header.dataset.blockKey = this.block.key;

    // Language selector (populate only the current option initially; expand the
    // full language list lazily on focus/mousedown to reduce DOM nodes).
    const langSelect = document.createElement('select');
    langSelect.className = 'beread-lp-code-lang-select';
    langSelect.setAttribute('aria-label', '代码语言');

    const currentLang = this.block.lang;
    const currentLower = currentLang.toLowerCase();
    const commonLangs = getCommonCodeLanguages();
    const matchedCommonLang =
      currentLang === ''
        ? ''
        : commonLangs.find((lang) => lang.toLowerCase() === currentLower) ?? null;

    const initialOpt = document.createElement('option');
    if (currentLang === '') {
      initialOpt.value = '';
      initialOpt.textContent = '纯文本';
    } else {
      const displayValue = matchedCommonLang ?? currentLang;
      initialOpt.value = displayValue;
      initialOpt.textContent = displayValue;
    }
    initialOpt.selected = true;
    langSelect.appendChild(initialOpt);

    let optionsPopulated = false;
    const ensureAllOptionsPopulated = () => {
      if (optionsPopulated) {
        return;
      }
      optionsPopulated = true;
      const selectedValue = langSelect.value;
      const selectedLower = selectedValue.toLowerCase();
      const fragment = document.createDocumentFragment();

      const emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = '纯文本';
      if (selectedValue === '') {
        emptyOpt.selected = true;
      }
      fragment.appendChild(emptyOpt);

      let hasCurrentInList = selectedValue === '';
      let resolvedValue = selectedValue;

      for (const lang of commonLangs) {
        const opt = document.createElement('option');
        opt.value = lang;
        opt.textContent = lang;
        if (lang.toLowerCase() === selectedLower) {
          hasCurrentInList = true;
          resolvedValue = lang;
          opt.selected = true;
        }
        fragment.appendChild(opt);
      }

      if (!hasCurrentInList && selectedValue.length > 0) {
        const customOpt = document.createElement('option');
        customOpt.value = selectedValue;
        customOpt.textContent = selectedValue;
        customOpt.selected = true;
        fragment.insertBefore(customOpt, fragment.children[1] ?? null);
      }

      langSelect.replaceChildren(fragment);
      langSelect.value = resolvedValue;
    };

    langSelect.addEventListener('mousedown', ensureAllOptionsPopulated);
    langSelect.addEventListener('focus', ensureAllOptionsPopulated);

    langSelect.addEventListener('change', () => {
      const nextLang = langSelect.value;
      const docLen = view.state.doc.length;
      let openPos = Math.max(0, Math.min(docLen, this.block.openLineFrom));
      try {
        const domPos = view.posAtDOM(header);
        if (domPos >= 0 && domPos <= docLen) {
          openPos = domPos;
        }
      } catch {
        // Fallback to clamped openLineFrom if header is detached
      }
      const openLine = view.state.doc.lineAt(openPos);
      const parsed = parseFenceOpenFast(openLine.text);
      if (!parsed) {
        return;
      }
      const suffix = parsed.infoRest ? ` ${parsed.infoRest}` : '';
      const nextLineText = `${parsed.indent}${parsed.fenceStr}${nextLang}${suffix}`;
      if (nextLineText === openLine.text) {
        return;
      }
      view.dispatch({
        changes: {
          from: openLine.from,
          to: openLine.to,
          insert: nextLineText,
        },
      });
    });

    // Right-side actions
    const actions = document.createElement('div');
    actions.className = 'beread-lp-code-actions';

    const wrapBtn = document.createElement('button');
    wrapBtn.type = 'button';
    wrapBtn.className =
      'beread-lp-code-btn beread-lp-code-wrap-btn' +
      (this.noWrap ? ' is-active' : '');
    wrapBtn.textContent = this.noWrap ? '不换行' : '换行';
    wrapBtn.title = this.noWrap ? '切换为自动换行' : '切换为水平滚动';
    wrapBtn.setAttribute('aria-pressed', this.noWrap ? 'true' : 'false');
    wrapBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const liveBlock = findLiveBlockAtDom(view, header, 'code');
      view.dispatch({
        effects: toggleCodeWrapEffect.of(liveBlock ? liveBlock.key : this.block.key),
      });
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'beread-lp-code-btn beread-lp-code-copy-btn';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const liveBody = extractLiveCodeBody(view, header, this.block);
      void copyTextToClipboard(liveBody).then(() => {
        copyBtn.textContent = '已复制';
        copyBtn.classList.add('is-copied');
        const prevTimer = codeHeaderCleanupTimers.get(header);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
        }
        const timerId = window.setTimeout(() => {
          copyBtn.textContent = '复制';
          copyBtn.classList.remove('is-copied');
          codeHeaderCleanupTimers.delete(header);
        }, 1500);
        codeHeaderCleanupTimers.set(header, timerId);
      });
    });

    actions.append(wrapBtn, copyBtn);
    const bar = document.createElement('div');
    bar.className = 'beread-lp-code-header-bar';
    bar.append(langSelect, actions);
    header.appendChild(bar);
    return header;
  }

  destroy(dom: HTMLElement): void {
    const timerId = codeHeaderCleanupTimers.get(dom);
    if (timerId !== undefined) {
      window.clearTimeout(timerId);
      codeHeaderCleanupTimers.delete(dom);
    }
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Widget 4b: DiagramBlockWidget (Mermaid & KaTeX display math)
// ---------------------------------------------------------------------------

interface DiagramDomState {
  block: DiagramBlockDescriptor;
  view: EditorView;
  diagramKind: 'mermaid' | 'math';
  code: string;
  colorMode: RichMediaColorMode;
  blockKey: string;
  bodyEl: HTMLDivElement;
  copyTimer: number | null;
  renderSeq: number;
  destroyed: boolean;
}

const diagramDomStates = new WeakMap<HTMLElement, DiagramDomState>();

class DiagramBlockWidget extends WidgetType {
  private readonly block: DiagramBlockDescriptor;
  private readonly colorMode: RichMediaColorMode;

  constructor(block: DiagramBlockDescriptor, colorMode: RichMediaColorMode) {
    super();
    this.block = block;
    this.colorMode = colorMode;
  }

  private get heightCacheKey(): string {
    return `diagram:${this.block.diagramKind}:${this.block.key}`;
  }

  get estimatedHeight(): number {
    return getCachedWidgetHeight(this.heightCacheKey, 180);
  }

  eq(other: DiagramBlockWidget): boolean {
    return (
      this.block.diagramKind === other.block.diagramKind &&
      this.block.code === other.block.code &&
      this.block.rawLabel === other.block.rawLabel &&
      this.colorMode === other.colorMode
    );
  }

  private static renderContent(state: DiagramDomState): void {
    const seq = ++state.renderSeq;
    const { diagramKind, code, colorMode, bodyEl } = state;

    if (code.trim().length === 0) {
      bodyEl.classList.remove('is-error', 'is-loading');
      const empty = document.createElement('div');
      empty.className = 'beread-lp-diagram-empty';
      empty.textContent =
        diagramKind === 'mermaid' ? '空 Mermaid 图表' : '空数学公式';
      bodyEl.replaceChildren(empty);
      return;
    }

    bodyEl.classList.add('is-loading');
    bodyEl.classList.remove('is-error');

    if (diagramKind === 'mermaid') {
      void renderMermaidToSvg(code, colorMode).then((result) => {
        if (state.destroyed || state.renderSeq !== seq) {
          return;
        }
        bodyEl.classList.remove('is-loading');
        if (result.error || !result.svg) {
          bodyEl.classList.add('is-error');
          const msg = document.createElement('div');
          msg.className = 'beread-lp-diagram-error-msg';
          msg.textContent = `Mermaid 渲染失败：${result.error ?? '未知错误'}`;
          const pre = document.createElement('pre');
          pre.className = 'beread-lp-diagram-error-src';
          pre.textContent = code;
          bodyEl.replaceChildren(msg, pre);
        } else {
          bodyEl.classList.remove('is-error');
          bodyEl.innerHTML = result.svg;
        }
      });
    } else {
      void renderKatexToHtml(code, true).then((result) => {
        if (state.destroyed || state.renderSeq !== seq) {
          return;
        }
        bodyEl.classList.remove('is-loading');
        if (result.error || !result.html) {
          bodyEl.classList.add('is-error');
          const msg = document.createElement('div');
          msg.className = 'beread-lp-diagram-error-msg';
          msg.textContent = `公式渲染失败：${result.error ?? '未知错误'}`;
          const pre = document.createElement('pre');
          pre.className = 'beread-lp-diagram-error-src';
          pre.textContent = code;
          bodyEl.replaceChildren(msg, pre);
        } else {
          bodyEl.classList.remove('is-error');
          bodyEl.innerHTML = result.html;
        }
      });
    }
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = `beread-lp-diagram beread-lp-diagram-${this.block.diagramKind}`;
    wrap.dataset.blockKey = this.block.key;

    const toolbar = document.createElement('div');
    toolbar.className = 'beread-lp-diagram-toolbar';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'beread-lp-diagram-btn';
    editBtn.textContent = '编辑源码';
    editBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const liveBlock = findLiveBlockAtDom(view, wrap, 'diagram');
      const st = diagramDomStates.get(wrap);
      view.dispatch({
        effects: toggleRawBlockEffect.of(
          liveBlock ? liveBlock.key : st ? st.blockKey : this.block.key
        ),
      });
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'beread-lp-diagram-btn';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const liveBlock = findLiveBlockAtDom(view, wrap, 'diagram');
      const st = diagramDomStates.get(wrap);
      const src = liveBlock ? liveBlock.code : st ? st.code : this.block.code;
      void copyTextToClipboard(src).then(() => {
        copyBtn.textContent = '已复制';
        copyBtn.classList.add('is-copied');
        if (st) {
          if (st.copyTimer !== null) {
            window.clearTimeout(st.copyTimer);
          }
          st.copyTimer = window.setTimeout(() => {
            copyBtn.textContent = '复制';
            copyBtn.classList.remove('is-copied');
            st.copyTimer = null;
          }, 1500);
        }
      });
    });

    toolbar.append(editBtn, copyBtn);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'beread-lp-diagram-body';
    bodyEl.style.cursor = 'pointer';

    const loadingEl = document.createElement('div');
    loadingEl.className = 'beread-lp-diagram-loading';
    loadingEl.textContent =
      this.block.diagramKind === 'mermaid' ? '正在渲染图表…' : '正在渲染公式…';
    bodyEl.appendChild(loadingEl);

    const state: DiagramDomState = {
      block: this.block,
      view,
      diagramKind: this.block.diagramKind,
      code: this.block.code,
      colorMode: this.colorMode,
      blockKey: this.block.key,
      bodyEl,
      copyTimer: null,
      renderSeq: 0,
      destroyed: false,
    };
    diagramDomStates.set(wrap, state);
    DiagramBlockWidget.renderContent(state);

    bodyEl.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, .beread-lp-diagram-toolbar, a')) {
        return;
      }
      const sel = typeof window !== 'undefined' ? window.getSelection() : null;
      if (sel && !sel.isCollapsed && bodyEl.contains(sel.anchorNode)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const currentView = state.view;
      const liveBlock =
        findLiveBlockAtDom(currentView, wrap, 'diagram') ?? state.block;
      const doc = currentView.state.doc;
      const startLineNum = Math.max(1, Math.min(doc.lines, liveBlock.startLine));
      const endLineNum = Math.max(
        startLineNum,
        Math.min(doc.lines, liveBlock.endLine)
      );
      const targetLineNum =
        endLineNum > startLineNum ? startLineNum + 1 : startLineNum;
      const targetLine = doc.line(targetLineNum);
      const cursorPos = Math.max(
        0,
        Math.min(doc.length, Math.max(liveBlock.from, Math.min(liveBlock.to, targetLine.from)))
      );
      currentView.dispatch({
        selection: EditorSelection.cursor(cursorPos),
        scrollIntoView: false,
      });
      currentView.focus();
    });

    const card = document.createElement('div');
    card.className = 'beread-lp-diagram-card';
    card.append(toolbar, bodyEl);
    wrap.appendChild(card);
    observeWidgetResize(wrap, view, this.heightCacheKey);
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = diagramDomStates.get(dom);
    if (!state) {
      return false;
    }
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

    if (needsRender) {
      DiagramBlockWidget.renderContent(state);
    }
    return true;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
    const state = diagramDomStates.get(dom);
    if (state) {
      state.destroyed = true;
      if (state.copyTimer !== null) {
        window.clearTimeout(state.copyTimer);
        state.copyTimer = null;
      }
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
  copyTimer: number | null;
}

const richFenceDomStates = new WeakMap<HTMLElement, RichFenceDomState>();

class RichFenceBlockWidget extends WidgetType {
  private readonly block: CodeBlockDescriptor;

  constructor(block: CodeBlockDescriptor) {
    super();
    this.block = block;
  }

  private get heightCacheKey(): string {
    return `rich-fence:${this.block.richKind ?? 'code'}:${this.block.key}`;
  }

  get estimatedHeight(): number {
    return getCachedWidgetHeight(this.heightCacheKey, 140);
  }

  eq(other: RichFenceBlockWidget): boolean {
    return (
      this.block.richKind === other.block.richKind &&
      this.block.lang === other.block.lang &&
      this.block.codeBody === other.block.codeBody
    );
  }

  private static renderInnerHtml(block: CodeBlockDescriptor): string {
    if (block.richKind === 'diff') {
      return formatDiffCodeBlockHtml(block.codeBody, {
        lang: block.lang || 'diff',
      });
    }
    const dvKind: DataviewBlockKind =
      block.richKind === 'dataviewjs' ? 'dataviewjs' : 'dataview';
    return formatDataviewCardHtml(block.codeBody, dvKind);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className =
      this.block.richKind === 'diff'
        ? 'beread-lp-rich-fence beread-lp-diff-widget'
        : 'beread-lp-rich-fence beread-lp-dataview-widget';
    wrap.dataset.blockKey = this.block.key;
    wrap.dataset.richKind = this.block.richKind ?? '';
    wrap.innerHTML = RichFenceBlockWidget.renderInnerHtml(this.block);

    const state: RichFenceDomState = {
      block: this.block,
      view,
      copyTimer: null,
    };
    richFenceDomStates.set(wrap, state);

    wrap.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const copyBtn = target?.closest<HTMLButtonElement>(
        '[data-beread-copy-code="true"]'
      );
      if (copyBtn) {
        e.preventDefault();
        e.stopPropagation();
        const liveBlock =
          findLiveBlockAtDom(state.view, wrap, 'code') ?? state.block;
        void copyTextToClipboard(liveBlock.codeBody).then(() => {
          copyBtn.textContent = '已复制';
          copyBtn.classList.add('is-copied');
          if (state.copyTimer !== null) {
            window.clearTimeout(state.copyTimer);
          }
          state.copyTimer = window.setTimeout(() => {
            copyBtn.textContent = '复制';
            copyBtn.classList.remove('is-copied');
            state.copyTimer = null;
          }, 1500);
        });
        return;
      }
      if (target?.closest('button, a')) {
        return;
      }
      const sel = typeof window !== 'undefined' ? window.getSelection() : null;
      if (sel && !sel.isCollapsed && wrap.contains(sel.anchorNode)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const currentView = state.view;
      const liveBlock =
        findLiveBlockAtDom(currentView, wrap, 'code') ?? state.block;
      const doc = currentView.state.doc;
      const startLineNum = Math.max(1, Math.min(doc.lines, liveBlock.startLine));
      const endLineNum = Math.max(
        startLineNum,
        Math.min(doc.lines, liveBlock.endLine)
      );
      const targetLineNum =
        endLineNum > startLineNum ? startLineNum + 1 : startLineNum;
      const targetLine = doc.line(targetLineNum);
      const cursorPos = Math.max(
        0,
        Math.min(
          doc.length,
          Math.max(liveBlock.from, Math.min(liveBlock.to, targetLine.from))
        )
      );
      currentView.dispatch({
        selection: EditorSelection.cursor(cursorPos),
        scrollIntoView: false,
      });
      currentView.focus();
    });

    observeWidgetResize(wrap, view, this.heightCacheKey);
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = richFenceDomStates.get(dom);
    if (!state) {
      return false;
    }
    const needsRender =
      state.block.richKind !== this.block.richKind ||
      state.block.lang !== this.block.lang ||
      state.block.codeBody !== this.block.codeBody;
    state.block = this.block;
    state.view = view;
    dom.dataset.blockKey = this.block.key;
    dom.dataset.richKind = this.block.richKind ?? '';
    dom.className =
      this.block.richKind === 'diff'
        ? 'beread-lp-rich-fence beread-lp-diff-widget'
        : 'beread-lp-rich-fence beread-lp-dataview-widget';
    observedElementCacheKeys.set(dom, this.heightCacheKey);
    if (needsRender) {
      dom.innerHTML = RichFenceBlockWidget.renderInnerHtml(this.block);
    }
    return true;
  }

  destroy(dom: HTMLElement): void {
    unobserveWidgetResize(dom);
    const state = richFenceDomStates.get(dom);
    if (state) {
      if (state.copyTimer !== null) {
        window.clearTimeout(state.copyTimer);
        state.copyTimer = null;
      }
      richFenceDomStates.delete(dom);
    }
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
  blobUrls: string[];
  destroyed: boolean;
  fallbackAttempted: boolean;
}

const mediaDomStates = new WeakMap<HTMLElement, MediaDomState>();

function resolveBlockMediaSource(
  rawSrc: string,
  isWikilink: boolean,
  config: BlockWidgetsConfig
): { resolvedUrl: string; binaryTarget: string } {
  const cleanTarget = stripMediaUrlHash(rawSrc).trim();
  if (!cleanTarget) {
    return { resolvedUrl: '', binaryTarget: '' };
  }
  if (isWikilink) {
    if (config.resolveWikilinkAsset) {
      return {
        resolvedUrl: config.resolveWikilinkAsset(cleanTarget),
        binaryTarget: cleanTarget,
      };
    }
    const vaultState = useVaultStore.getState();
    if (vaultState.tree.length > 0) {
      const resolved = resolveWikilinkTarget(
        cleanTarget,
        '',
        vaultState.tree,
        config.getFilePath(),
        config.getVaultPath()
      );
      if (resolved.exists && resolved.path) {
        return {
          resolvedUrl: config.resolveAssetUrl(resolved.path),
          binaryTarget: resolved.path,
        };
      }
    }
    return {
      resolvedUrl: config.resolveAssetUrl(cleanTarget),
      binaryTarget: cleanTarget,
    };
  }
  return {
    resolvedUrl: config.resolveAssetUrl(cleanTarget),
    binaryTarget: cleanTarget,
  };
}

function decodeBase64ToBlobUrl(base64: string, mime: string): string | null {
  if (
    !base64 ||
    typeof atob !== 'function' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return null;
  }
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], {
      type: mime || 'application/octet-stream',
    });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

class MediaBlockWidget extends WidgetType {
  private readonly block: MediaBlockDescriptor;
  private readonly config: BlockWidgetsConfig;
  private readonly resolvedUrl: string;
  private readonly binaryTarget: string;
  private readonly heightCacheKey: string;

  constructor(block: MediaBlockDescriptor, config: BlockWidgetsConfig) {
    super();
    this.block = block;
    this.config = config;
    const resolved = resolveBlockMediaSource(block.src, block.isWikilink, config);
    this.resolvedUrl = resolved.resolvedUrl;
    this.binaryTarget = resolved.binaryTarget;
    this.heightCacheKey = `media:${block.mediaKind}:${block.rawText}`;
  }

  get estimatedHeight(): number {
    const fallback =
      this.block.mediaKind === 'audio'
        ? 96
        : this.block.mediaKind === 'pdf'
          ? 576
          : 320;
    return getCachedWidgetHeight(this.heightCacheKey, fallback);
  }

  eq(other: MediaBlockWidget): boolean {
    return (
      this.block.mediaKind === other.block.mediaKind &&
      this.block.rawText === other.block.rawText &&
      this.resolvedUrl === other.resolvedUrl
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const meta = parseMediaEmbedMeta(
      this.block.src,
      this.block.altOrAlias,
      this.block.heading
    );

    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-media-block-wrap';
    wrap.dataset.blockKey = this.block.key;
    wrap.dataset.mediaKind = this.block.mediaKind;

    const card = document.createElement('figure');
    card.className = `cm-lp-media-card beread-lp-media-card is-${this.block.mediaKind}`;
    card.dataset.mediaKind = this.block.mediaKind;
    card.dataset.mediaTarget = this.block.src;
    if (meta.page !== undefined) {
      card.dataset.mediaPage = String(meta.page);
    }

    const state: MediaDomState = {
      block: this.block,
      view,
      resolvedUrl: this.resolvedUrl,
      blobUrls: [],
      destroyed: false,
      fallbackAttempted: false,
    };
    mediaDomStates.set(wrap, state);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-lp-media-edit-btn';
    editBtn.textContent = '编辑源码';
    editBtn.title = '编辑源码';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    editBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const live =
        findLiveBlockAtDom(state.view, wrap, 'media') ?? state.block;
      state.view.dispatch({
        selection: EditorSelection.cursor(live.from),
        scrollIntoView: true,
      });
      state.view.focus();
    });
    card.appendChild(editBtn);

    const triggerBlobFallback = (
      defaultMime: string,
      applyUrl: (blobUrl: string) => void
    ) => {
      if (
        state.fallbackAttempted ||
        state.destroyed ||
        !this.config.readBinaryBase64 ||
        !this.binaryTarget
      ) {
        return;
      }
      state.fallbackAttempted = true;
      void this.config
        .readBinaryBase64(this.binaryTarget)
        .then((res) => {
          if (state.destroyed || !res || !res.base64) {
            return;
          }
          const blobUrl = decodeBase64ToBlobUrl(
            res.base64,
            res.mime || defaultMime
          );
          if (!blobUrl) {
            return;
          }
          if (state.destroyed) {
            if (
              typeof URL !== 'undefined' &&
              typeof URL.revokeObjectURL === 'function'
            ) {
              URL.revokeObjectURL(blobUrl);
            }
            return;
          }
          state.blobUrls.push(blobUrl);
          applyUrl(blobUrl);
        })
        .catch(() => {
          // Ignore binary fallback errors; keep native fallback UI
        });
    };

    const titleText = meta.caption || meta.filename || this.block.src;

    if (this.block.mediaKind === 'video') {
      const video = document.createElement('video');
      video.className = 'beread-media-video';
      video.controls = true;
      video.preload = 'metadata';
      video.setAttribute('playsinline', '');
      if (this.resolvedUrl) {
        video.src = this.resolvedUrl;
      }
      if (meta.width) {
        video.style.width = `${meta.width}px`;
        video.style.maxWidth = '100%';
      }
      if (meta.height) {
        video.style.height = `${meta.height}px`;
      }
      video.addEventListener('error', () => {
        triggerBlobFallback('video/mp4', (blobUrl) => {
          video.src = blobUrl;
        });
      });
      if (!this.resolvedUrl) {
        triggerBlobFallback('video/mp4', (blobUrl) => {
          video.src = blobUrl;
        });
      }
      card.appendChild(video);

      if (meta.caption) {
        const captionEl = document.createElement('figcaption');
        captionEl.className = 'beread-media-caption';
        captionEl.textContent = meta.caption;
        card.appendChild(captionEl);
      }
    } else if (this.block.mediaKind === 'audio') {
      if (meta.width) {
        card.style.maxWidth = `${meta.width}px`;
      }
      const header = document.createElement('div');
      header.className = 'beread-media-header';
      const badge = document.createElement('span');
      badge.className = 'beread-media-badge';
      badge.textContent = 'AUDIO';
      const titleEl = document.createElement('span');
      titleEl.className = 'beread-media-title';
      titleEl.textContent = titleText;
      header.appendChild(badge);
      header.appendChild(titleEl);
      card.appendChild(header);

      const audio = document.createElement('audio');
      audio.className = 'beread-media-audio';
      audio.controls = true;
      audio.preload = 'metadata';
      if (this.resolvedUrl) {
        audio.src = this.resolvedUrl;
      }
      audio.addEventListener('error', () => {
        triggerBlobFallback('audio/mpeg', (blobUrl) => {
          audio.src = blobUrl;
        });
      });
      if (!this.resolvedUrl) {
        triggerBlobFallback('audio/mpeg', (blobUrl) => {
          audio.src = blobUrl;
        });
      }
      card.appendChild(audio);
    } else {
      // PDF live card
      if (meta.width) {
        card.style.maxWidth = `${meta.width}px`;
      }
      const header = document.createElement('div');
      header.className = 'beread-media-header';
      const badge = document.createElement('span');
      badge.className = 'beread-media-badge';
      badge.textContent = 'PDF';
      const titleEl = document.createElement('span');
      titleEl.className = 'beread-media-title';
      titleEl.textContent = titleText;
      header.appendChild(badge);
      header.appendChild(titleEl);
      if (meta.page !== undefined) {
        const pageBadge = document.createElement('span');
        pageBadge.className = 'beread-media-page-badge';
        pageBadge.textContent = `P.${meta.page}`;
        header.appendChild(pageBadge);
      }
      card.appendChild(header);

      const frameHeight = meta.height ?? 520;
      const iframe = document.createElement('iframe');
      iframe.className = 'beread-media-pdf-frame';
      iframe.title = titleText;
      iframe.height = String(frameHeight);
      iframe.style.height = `${frameHeight}px`;
      iframe.loading = 'lazy';

      const applyPdfBlob = (blobUrl: string) => {
        iframe.src = appendPdfPageHash(blobUrl, meta.page);
      };

      const shouldPreferBlobForPdf =
        Boolean(this.config.readBinaryBase64) &&
        (!this.resolvedUrl ||
          /^(?:asset|tauri):\/\//i.test(this.resolvedUrl));

      if (shouldPreferBlobForPdf) {
        if (this.resolvedUrl) {
          iframe.src = appendPdfPageHash(this.resolvedUrl, meta.page);
        }
        triggerBlobFallback('application/pdf', applyPdfBlob);
      } else if (this.resolvedUrl) {
        iframe.src = appendPdfPageHash(this.resolvedUrl, meta.page);
        iframe.addEventListener('error', () => {
          triggerBlobFallback('application/pdf', applyPdfBlob);
        });
      }

      card.appendChild(iframe);
    }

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
      state.resolvedUrl !== this.resolvedUrl
    ) {
      return false;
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
      state.destroyed = true;
      if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        for (const url of state.blobUrls) {
          URL.revokeObjectURL(url);
        }
      }
      state.blobUrls.length = 0;
      mediaDomStates.delete(dom);
    }
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target as HTMLElement | null;
    if (target?.closest('.cm-lp-media-edit-btn')) {
      return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Decoration builder & StateField factory
// ---------------------------------------------------------------------------

const noWrapCodeLineDeco = Decoration.line({ class: 'is-no-wrap' });
const fmRawLineDeco = Decoration.line({ class: 'beread-lp-fm-raw-line' });
const fmRawLineFirstDeco = Decoration.line({
  class: 'beread-lp-fm-raw-line is-first',
});
const fmRawLineLastDeco = Decoration.line({
  class: 'beread-lp-fm-raw-line is-last',
});
const fmRawLineSingleDeco = Decoration.line({
  class: 'beread-lp-fm-raw-line is-first is-last',
});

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

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];

    switch (block.kind) {
      case 'frontmatter': {
        if (selectionOverlaps(selection, block.from, block.to)) {
          const endLine = Math.min(doc.lines, block.endLine);
          for (let ln = block.startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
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
            ranges.push(deco.range(line.from));
          }
        } else {
          const keys = extractFrontmatterKeys(block.yamlBody);
          const summaryText = formatFrontmatterPillSummary(keys);
          const targetCursorPos =
            block.startLine + 1 <= doc.lines
              ? doc.line(block.startLine + 1).from
              : block.from;
          ranges.push(
            Decoration.replace({
              widget: new CollapsedFrontmatterPillWidget(
                summaryText,
                targetCursorPos
              ),
              block: true,
            }).range(block.from, block.to)
          );
        }
        break;
      }

      case 'html': {
        ranges.push(
          Decoration.replace({
            widget: new HtmlBlockWidget(
              block.slice,
              config,
              block.from,
              block.to
            ),
            block: true,
          }).range(block.from, block.to)
        );
        break;
      }

      case 'table': {
        if (rawOverrideKeys.has(block.key)) {
          ranges.push(
            Decoration.widget({
              widget: new RawPreviewBarWidget(
                block.key,
                '表格源码',
                block.from,
                block.to
              ),
              block: true,
              side: -1,
            }).range(block.from)
          );
        } else {
          ranges.push(
            Decoration.replace({
              widget: new TableBlockWidget(
                block,
                config.onOpenLink,
                config.resolveAssetUrl
              ),
              block: true,
            }).range(block.from, block.to)
          );
        }
        break;
      }

      case 'code': {
        if (
          block.richKind !== undefined &&
          !selectionOverlaps(selection, block.from, block.to)
        ) {
          ranges.push(
            Decoration.replace({
              widget: new RichFenceBlockWidget(block),
              block: true,
            }).range(block.from, block.to)
          );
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
          ranges.push(
            Decoration.widget({
              widget: new RawPreviewBarWidget(
                block.key,
                block.rawLabel,
                block.from,
                block.to
              ),
              block: true,
              side: -1,
            }).range(block.from)
          );
        } else if (!selectionOverlaps(selection, block.from, block.to)) {
          ranges.push(
            Decoration.replace({
              widget: new DiagramBlockWidget(block, colorMode),
              block: true,
            }).range(block.from, block.to)
          );
        }
        break;
      }

      case 'media': {
        if (!selectionOverlaps(selection, block.from, block.to)) {
          ranges.push(
            Decoration.replace({
              widget: new MediaBlockWidget(block, config),
              block: true,
            }).range(block.from, block.to)
          );
        }
        break;
      }
    }
  }

  return Decoration.set(ranges, true);
}

const SAFE_FAST_PATH_MAX_TOUCHED_LINES = 8;
const FRONTMATTER_FAST_PATH_LINE_LIMIT = 200;

function startsFenceDelimiter(lineText: string): boolean {
  const indent = countLeadingSpaces(lineText);
  if (indent > 3 || indent + 3 > lineText.length) {
    return false;
  }
  const ch = lineText.charCodeAt(indent);
  if (ch !== 96 /* ` */ && ch !== 126 /* ~ */) {
    return false;
  }
  return (
    lineText.charCodeAt(indent + 1) === ch &&
    lineText.charCodeAt(indent + 2) === ch
  );
}

function looksLikeTopLevelHtmlTag(text: string): boolean {
  const indentLen = countLeadingSpaces(text);
  if (indentLen > 3 || indentLen + 2 >= text.length) {
    return false;
  }
  if (text.charCodeAt(indentLen) !== 60 /* < */) {
    return false;
  }
  let nameStart = indentLen + 1;
  if (text.charCodeAt(nameStart) === 47 /* / */) {
    nameStart += 1;
    if (nameStart >= text.length) {
      return false;
    }
  }
  let end = nameStart;
  while (end < text.length) {
    const ch = text.charCodeAt(end);
    const isAlphaNum =
      (ch >= 65 && ch <= 90) ||
      (ch >= 97 && ch <= 122) ||
      (ch >= 48 && ch <= 57) ||
      ch === 45 ||
      ch === 58;
    if (!isAlphaNum) {
      break;
    }
    end += 1;
  }
  if (end === nameStart) {
    return false;
  }
  if (end < text.length) {
    const nextCh = text.charCodeAt(end);
    if (
      nextCh !== 32 &&
      nextCh !== 9 &&
      nextCh !== 47 /* / */ &&
      nextCh !== 62 /* > */
    ) {
      return false;
    }
  }
  const tagName = text.slice(nameStart, end).toLowerCase();
  return HTML_BLOCK_OPEN_TAGS.has(tagName);
}

function looksLikeTableLine(lineText: string): boolean {
  const firstPipe = lineText.indexOf('|');
  if (firstPipe === -1) {
    return false;
  }
  if (isTableDelimiterLineFast(lineText)) {
    return true;
  }
  if (lineText.indexOf('|', firstPipe + 1) !== -1) {
    return true;
  }
  const trimmed = lineText.trim();
  return trimmed.startsWith('|') || trimmed.endsWith('|');
}

function isFrontmatterDelimiterLine(
  lineText: string,
  lineNumber: number
): boolean {
  if (lineNumber > FRONTMATTER_FAST_PATH_LINE_LIMIT) {
    return false;
  }
  if (lineNumber === 1) {
    return isFrontmatterOpenLine(lineText);
  }
  return matchFrontmatterCloseLine(lineText) !== null;
}

function hasProseStructuralBlockTrigger(
  lineText: string,
  lineNumber: number
): boolean {
  return (
    startsFenceDelimiter(lineText) ||
    lineText.indexOf('$$') !== -1 ||
    lineText.indexOf('![') !== -1 ||
    looksLikeTopLevelHtmlTag(lineText) ||
    looksLikeTableLine(lineText) ||
    isFrontmatterDelimiterLine(lineText, lineNumber)
  );
}

function isSafePlainTextEdit(
  blocks: readonly BlockDescriptor[],
  tr: Transaction
): boolean {
  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;
  let safe = true;

  tr.changes.iterChanges((fromA, toA, fromB, toB) => {
    if (!safe) {
      return;
    }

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

    // (a) Must not intersect [b.from - 1, b.to + 1] of any existing block,
    // except edits strictly inside the body lines of a closed 'code' block
    // (after openLineTo and before the closing fence line).
    let insideCodeBlock = false;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (fromA <= b.to + 1 && toA >= b.from - 1) {
        if (b.kind === 'code' && b.endLine > b.startLine) {
          const closeLineA = oldDoc.line(b.endLine);
          const fenceChar: '`' | '~' =
            b.fenceStr.charCodeAt(0) === 126 ? '~' : '`';
          const hasClosingFence = isFenceCloseFast(
            closeLineA.text,
            fenceChar,
            b.fenceStr.length
          );
          if (
            hasClosingFence &&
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
    }

    if (insideCodeBlock) {
      for (let ln = startLineA; ln <= endLineA; ln++) {
        if (startsFenceDelimiter(oldDoc.line(ln).text)) {
          safe = false;
          return;
        }
      }
      for (let ln = startLineB; ln <= endLineB; ln++) {
        if (startsFenceDelimiter(newDoc.line(ln).text)) {
          safe = false;
          return;
        }
      }
      return;
    }

    for (let ln = startLineA; ln <= endLineA; ln++) {
      if (hasProseStructuralBlockTrigger(oldDoc.line(ln).text, ln)) {
        safe = false;
        return;
      }
    }

    for (let ln = startLineB; ln <= endLineB; ln++) {
      if (hasProseStructuralBlockTrigger(newDoc.line(ln).text, ln)) {
        safe = false;
        return;
      }
    }
  });

  return safe;
}

function didNoWrapCodeLineCountChange(
  prevBlocks: readonly BlockDescriptor[],
  nextBlocks: readonly BlockDescriptor[],
  noWrapCodeKeys: ReadonlySet<string>
): boolean {
  if (noWrapCodeKeys.size === 0 || prevBlocks.length !== nextBlocks.length) {
    return false;
  }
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

function mapBlocksThroughChanges(
  blocks: readonly BlockDescriptor[],
  changes: ChangeDesc,
  oldDoc: Text,
  newDoc: Text
): BlockDescriptor[] {
  if (blocks.length === 0) {
    return blocks as BlockDescriptor[];
  }

  let hasHtmlBlocks = false;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].kind === 'html') {
      hasHtmlBlocks = true;
      break;
    }
  }

  const changedRanges: Array<{
    fromA: number;
    toA: number;
    fromB: number;
    toB: number;
    byteDelta: number;
  }> = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    let byteDelta = 0;
    if (hasHtmlBlocks) {
      if (toA > fromA) {
        const oldSlice = oldDoc.sliceString(fromA, toA);
        byteDelta -= charOffsetToByteOffset(oldSlice, oldSlice.length);
      }
      if (toB > fromB) {
        const newSlice = newDoc.sliceString(fromB, toB);
        byteDelta += charOffsetToByteOffset(newSlice, newSlice.length);
      }
    }
    changedRanges.push({ fromA, toA, fromB, toB, byteDelta });
  });

  const mapped: BlockDescriptor[] = new Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const from = changes.mapPos(block.from, 1);
    const to = Math.max(from, changes.mapPos(block.to, -1));

    if (block.kind === 'html') {
      let byteDelta = 0;
      for (let r = 0; r < changedRanges.length; r++) {
        const ch = changedRanges[r];
        if (ch.fromA >= block.from && ch.fromB >= from) {
          break;
        }
        if (ch.toA <= block.from && ch.toB <= from) {
          byteDelta += ch.byteDelta;
        } else {
          const oldEnd = Math.min(ch.toA, block.from);
          const newEnd = Math.min(ch.toB, from);
          if (oldEnd > ch.fromA) {
            const oldSlice = oldDoc.sliceString(ch.fromA, oldEnd);
            byteDelta -= charOffsetToByteOffset(oldSlice, oldSlice.length);
          }
          if (newEnd > ch.fromB) {
            const newSlice = newDoc.sliceString(ch.fromB, newEnd);
            byteDelta += charOffsetToByteOffset(newSlice, newSlice.length);
          }
        }
      }

      if (from === block.from && to === block.to && byteDelta === 0) {
        mapped[i] = block;
        continue;
      }

      const oldStartLine = oldDoc.lineAt(
        Math.min(block.from, oldDoc.length)
      ).number;
      const newStartLine = newDoc.lineAt(from).number;
      const lineDelta = newStartLine - oldStartLine;
      const fileStartByte = Math.max(0, block.slice.fileStartByte + byteDelta);
      const fileEndByte = Math.max(
        fileStartByte,
        block.slice.fileEndByte + byteDelta
      );

      mapped[i] = {
        ...block,
        from,
        to,
        slice: {
          ...block.slice,
          fileStartByte,
          fileEndByte,
          startLine: Math.max(1, block.slice.startLine + lineDelta),
          endLine: Math.max(1, block.slice.endLine + lineDelta),
        },
      };
      continue;
    }

    if (block.kind === 'code') {
      let bodyTouched = false;
      for (let r = 0; r < changedRanges.length; r++) {
        const ch = changedRanges[r];
        if (ch.fromA > block.to) {
          break;
        }
        if (ch.toA >= block.from) {
          bodyTouched = true;
          break;
        }
      }

      if (!bodyTouched && from === block.from && to === block.to) {
        mapped[i] = block;
        continue;
      }

      const startLine = newDoc.lineAt(from).number;
      const endLine = newDoc.lineAt(to).number;
      const openLineFrom = changes.mapPos(block.openLineFrom, 1);
      const openLineTo = Math.max(
        openLineFrom,
        changes.mapPos(block.openLineTo, -1)
      );

      let codeBody = block.codeBody;
      if (bodyTouched) {
        const bodyStartLine = startLine + 1;
        const fenceChar: '`' | '~' =
          block.fenceStr.charCodeAt(0) === 126 ? '~' : '`';
        const hasClose =
          endLine > startLine &&
          isFenceCloseFast(
            newDoc.line(endLine).text,
            fenceChar,
            block.fenceStr.length
          );
        const bodyEndLine = hasClose ? endLine - 1 : endLine;
        codeBody =
          bodyStartLine <= bodyEndLine
            ? newDoc.sliceString(
                newDoc.line(bodyStartLine).from,
                newDoc.line(bodyEndLine).to
              )
            : '';
      }

      mapped[i] = {
        ...block,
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

    if (from === block.from && to === block.to) {
      mapped[i] = block;
      continue;
    }

    const startLine = newDoc.lineAt(from).number;
    const endLine = newDoc.lineAt(to).number;

    mapped[i] = {
      ...block,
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
  if (blocks.length === 0 || !tr.docChanged) {
    return null;
  }

  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;

  let targetIdx = -1;
  let valid = true;
  let hasChangedRange = false;
  const changedRanges: Array<{
    fromA: number;
    toA: number;
    fromB: number;
    toB: number;
  }> = [];

  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!valid) {
      return;
    }
    hasChangedRange = true;

    if (targetIdx === -1) {
      // Binary search for the last block with block.from <= fromA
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
      if (candidate === -1) {
        valid = false;
        return;
      }
      const b = blocks[candidate];
      if (b.kind !== 'table' && b.kind !== 'frontmatter') {
        valid = false;
        return;
      }
      targetIdx = candidate;
    }

    const target = blocks[targetIdx];
    // Must lie within [target.from, target.to] and not be a pure insertion
    // directly at the outer boundary (which could push/extend the block).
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

  if (!valid || !hasChangedRange || targetIdx === -1) {
    return null;
  }

  const target = blocks[targetIdx];
  if (target.kind !== 'table' && target.kind !== 'frontmatter') {
    return null;
  }

  // Ensure no adjacent block touches or overlaps the target block
  if (targetIdx > 0 && blocks[targetIdx - 1].to >= target.from) {
    return null;
  }
  if (targetIdx + 1 < blocks.length && blocks[targetIdx + 1].from <= target.to) {
    return null;
  }

  const newFrom = tr.changes.mapPos(target.from, -1);
  const newTo = tr.changes.mapPos(target.to, 1);
  if (newTo <= newFrom || newFrom < 0 || newTo > newDoc.length) {
    return null;
  }

  const startLineObj = newDoc.lineAt(newFrom);
  const endLineObj = newDoc.lineAt(newTo);
  if (newFrom !== startLineObj.from || newTo !== endLineObj.to) {
    return null;
  }

  const newStartLine = startLineObj.number;
  const newEndLine = endLineObj.number;
  let patchedBlock: FrontmatterBlockDescriptor | TableBlockDescriptor;

  if (target.kind === 'frontmatter') {
    if (newStartLine !== 1 || newEndLine < 2) {
      return null;
    }
    if (!isFrontmatterOpenLine(startLineObj.text)) {
      return null;
    }
    const closeDelim = matchFrontmatterCloseLine(endLineObj.text);
    if (closeDelim === null) {
      return null;
    }

    // Verify edited lines do not introduce blank lines, fence/HTML boundaries,
    // or an early closing delimiter (`---` / `...`) inside the YAML body.
    for (let r = 0; r < changedRanges.length; r++) {
      const ch = changedRanges[r];
      const editStartLn = newDoc.lineAt(ch.fromB).number;
      const editEndLn = newDoc.lineAt(ch.toB).number;
      for (let ln = editStartLn; ln <= editEndLn; ln++) {
        const lineText = newDoc.line(ln).text;
        if (lineText.trim().length === 0) {
          return null;
        }
        if (
          startsFenceDelimiter(lineText) ||
          looksLikeTopLevelHtmlTag(lineText)
        ) {
          return null;
        }
        if (
          ln > 1 &&
          ln < newEndLine &&
          matchFrontmatterCloseLine(lineText) !== null
        ) {
          return null;
        }
      }
    }

    const rawText = newDoc.sliceString(newFrom, newTo);
    const bodyFrom = newEndLine > 2 ? newDoc.line(2).from : startLineObj.to;
    const bodyTo =
      newEndLine > 2 ? newDoc.line(newEndLine - 1).to : startLineObj.to;
    const yamlBody = newEndLine > 2 ? newDoc.sliceString(bodyFrom, bodyTo) : '';

    patchedBlock = {
      kind: 'frontmatter',
      key: 'frontmatter:1',
      from: newFrom,
      to: newTo,
      startLine: 1,
      endLine: newEndLine,
      rawText,
      yamlBody,
      closingDelimiter: closeDelim,
    };
  } else {
    if (newStartLine !== target.startLine || newEndLine < newStartLine + 1) {
      return null;
    }
    const headerText = startLineObj.text;
    if (headerText.indexOf('|') === -1) {
      return null;
    }
    const delimText = newDoc.line(newStartLine + 1).text;
    if (!isTableDelimiterLineFast(delimText)) {
      return null;
    }

    for (let ln = newStartLine; ln <= newEndLine; ln++) {
      const lineText = newDoc.line(ln).text;
      if (lineText.trim().length === 0) {
        return null;
      }
      if (
        startsFenceDelimiter(lineText) ||
        parseFenceOpenFast(lineText) !== null ||
        looksLikeTopLevelHtmlTag(lineText) ||
        isDisplayMathDelimiterLine(lineText)
      ) {
        return null;
      }
      if (ln >= newStartLine + 2 && lineText.indexOf('|') === -1) {
        return null;
      }
    }

    const rawText = newDoc.sliceString(newFrom, newTo);
    const parsed = parseGfmTable(rawText);
    if (!parsed) {
      return null;
    }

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

  const lineDelta = newEndLine - target.endLine;
  let hasSubsequentHtml = false;
  for (let i = targetIdx + 1; i < blocks.length; i++) {
    if (blocks[i].kind === 'html') {
      hasSubsequentHtml = true;
      break;
    }
  }

  let byteDelta = 0;
  if (hasSubsequentHtml) {
    for (let r = 0; r < changedRanges.length; r++) {
      const ch = changedRanges[r];
      if (ch.toA > ch.fromA) {
        const oldSlice = oldDoc.sliceString(ch.fromA, ch.toA);
        byteDelta -= charOffsetToByteOffset(oldSlice, oldSlice.length);
      }
      if (ch.toB > ch.fromB) {
        const newSlice = newDoc.sliceString(ch.fromB, ch.toB);
        byteDelta += charOffsetToByteOffset(newSlice, newSlice.length);
      }
    }
  }

  const nextBlocks: BlockDescriptor[] = new Array(blocks.length);
  for (let i = 0; i < targetIdx; i++) {
    nextBlocks[i] = blocks[i];
  }
  nextBlocks[targetIdx] = patchedBlock;

  for (let i = targetIdx + 1; i < blocks.length; i++) {
    const block = blocks[i];
    const from = tr.changes.mapPos(block.from, 1);
    const to = Math.max(from, tr.changes.mapPos(block.to, -1));

    if (block.kind === 'html') {
      if (
        from === block.from &&
        to === block.to &&
        lineDelta === 0 &&
        byteDelta === 0
      ) {
        nextBlocks[i] = block;
        continue;
      }
      const nextSliceStart = Math.max(1, block.slice.startLine + lineDelta);
      const nextSliceEnd = Math.max(
        nextSliceStart,
        block.slice.endLine + lineDelta
      );
      const fileStartByte = Math.max(0, block.slice.fileStartByte + byteDelta);
      const fileEndByte = Math.max(
        fileStartByte,
        block.slice.fileEndByte + byteDelta
      );
      nextBlocks[i] = {
        ...block,
        key:
          lineDelta === 0
            ? block.key
            : `html:${block.slice.blockId}:${nextSliceStart}`,
        from,
        to,
        slice: {
          ...block.slice,
          fileStartByte,
          fileEndByte,
          startLine: nextSliceStart,
          endLine: nextSliceEnd,
        },
      };
      continue;
    }

    if (block.kind === 'code') {
      if (from === block.from && to === block.to && lineDelta === 0) {
        nextBlocks[i] = block;
        continue;
      }
      const startLine = block.startLine + lineDelta;
      const endLine = block.endLine + lineDelta;
      const openLineFrom = tr.changes.mapPos(block.openLineFrom, 1);
      const openLineTo = Math.max(
        openLineFrom,
        tr.changes.mapPos(block.openLineTo, -1)
      );
      nextBlocks[i] = {
        ...block,
        key: lineDelta === 0 ? block.key : `code:${startLine}`,
        from,
        to,
        startLine,
        endLine,
        openLineFrom,
        openLineTo,
      };
      continue;
    }

    if (from === block.from && to === block.to && lineDelta === 0) {
      nextBlocks[i] = block;
      continue;
    }

    const startLine = block.startLine + lineDelta;
    const endLine = block.endLine + lineDelta;
    let key = block.key;
    if (lineDelta !== 0) {
      if (block.kind === 'table') {
        key = `table:${startLine}`;
      } else if (block.kind === 'diagram') {
        key =
          block.diagramKind === 'mermaid'
            ? `mermaid:${startLine}`
            : block.key.startsWith('math-fence:')
              ? `math-fence:${startLine}`
              : `math:${startLine}`;
      } else if (block.kind === 'media') {
        key = `media:${startLine}`;
      }
    }

    nextBlocks[i] = {
      ...block,
      key,
      from,
      to,
      startLine,
      endLine,
    };
  }

  return nextBlocks;
}

export function createBlockWidgetsExtension(
  config: BlockWidgetsConfig
): Extension {
  const blockWidgetsField = StateField.define<BlockWidgetsFieldState>({
    create(state) {
      const blocks = scanDocumentBlocks(state.doc);
      const rawOverrideKeys: ReadonlySet<string> = new Set();
      const noWrapCodeKeys: ReadonlySet<string> = new Set();
      const activeSelectionMask = computeSelectionOverlapMask(
        blocks,
        state.selection
      );
      const decorations = buildBlockDecorations(
        state.doc,
        blocks,
        rawOverrideKeys,
        noWrapCodeKeys,
        state.selection,
        config
      );
      return {
        blocks,
        rawOverrideKeys,
        noWrapCodeKeys,
        activeSelectionMask,
        decorations,
        needsRescan: false,
      };
    },

    update(value, tr) {
      let rawOverrideKeys = value.rawOverrideKeys;
      let noWrapCodeKeys = value.noWrapCodeKeys;
      let overridesChanged = false;
      let noWrapChanged = false;
      let forceRescan = false;

      for (const effect of tr.effects) {
        if (effect.is(toggleRawBlockEffect)) {
          const next = new Set(rawOverrideKeys);
          if (next.has(effect.value)) {
            next.delete(effect.value);
          } else {
            next.add(effect.value);
          }
          rawOverrideKeys = next;
          overridesChanged = true;
        } else if (effect.is(toggleCodeWrapEffect)) {
          const next = new Set(noWrapCodeKeys);
          if (next.has(effect.value)) {
            next.delete(effect.value);
          } else {
            next.add(effect.value);
          }
          noWrapCodeKeys = next;
          noWrapChanged = true;
        } else if (effect.is(forceRescanBlocksEffect)) {
          forceRescan = true;
        }
      }

      if (tr.docChanged) {
        // 1. CJK IME composition fast path: map existing blocks & decorations in O(blocks)
        const isComposeEvent =
          (tr.annotation(Transaction.userEvent) ?? '').endsWith('.compose') ||
          tr.isUserEvent('input.compose');
        if (!forceRescan && isComposeEvent) {
          const nextNeedsRescan = isSafePlainTextEdit(value.blocks, tr)
            ? value.needsRescan
            : true;
          const mappedBlocks = mapBlocksThroughChanges(
            value.blocks,
            tr.changes,
            tr.startState.doc,
            tr.state.doc
          );
          const noWrapLineCountChanged = didNoWrapCodeLineCountChange(
            value.blocks,
            mappedBlocks,
            noWrapCodeKeys
          );
          if (!overridesChanged && !noWrapChanged && !noWrapLineCountChanged) {
            return {
              blocks: mappedBlocks,
              rawOverrideKeys,
              noWrapCodeKeys,
              activeSelectionMask: value.activeSelectionMask,
              decorations: value.decorations.map(tr.changes),
              needsRescan: nextNeedsRescan,
            };
          }
          const nextSelectionMask = computeSelectionOverlapMask(
            mappedBlocks,
            tr.state.selection
          );
          const decorations = buildBlockDecorations(
            tr.state.doc,
            mappedBlocks,
            rawOverrideKeys,
            noWrapCodeKeys,
            tr.state.selection,
            config
          );
          return {
            blocks: mappedBlocks,
            rawOverrideKeys,
            noWrapCodeKeys,
            activeSelectionMask: nextSelectionMask,
            decorations,
            needsRescan: nextNeedsRescan,
          };
        }

        // 2. Safe plain-text edit fast path: O(blocks) offset map, zero full-doc scan
        if (
          !forceRescan &&
          !value.needsRescan &&
          isSafePlainTextEdit(value.blocks, tr)
        ) {
          const mappedBlocks = mapBlocksThroughChanges(
            value.blocks,
            tr.changes,
            tr.startState.doc,
            tr.state.doc
          );
          const nextSelectionMask = computeSelectionOverlapMask(
            mappedBlocks,
            tr.state.selection
          );
          const noWrapLineCountChanged = didNoWrapCodeLineCountChange(
            value.blocks,
            mappedBlocks,
            noWrapCodeKeys
          );
          if (
            !overridesChanged &&
            !noWrapChanged &&
            !noWrapLineCountChanged &&
            nextSelectionMask === value.activeSelectionMask
          ) {
            return {
              blocks: mappedBlocks,
              rawOverrideKeys,
              noWrapCodeKeys,
              activeSelectionMask: nextSelectionMask,
              decorations: value.decorations.map(tr.changes),
              needsRescan: false,
            };
          }
          const decorations = buildBlockDecorations(
            tr.state.doc,
            mappedBlocks,
            rawOverrideKeys,
            noWrapCodeKeys,
            tr.state.selection,
            config
          );
          return {
            blocks: mappedBlocks,
            rawOverrideKeys,
            noWrapCodeKeys,
            activeSelectionMask: nextSelectionMask,
            decorations,
            needsRescan: false,
          };
        }

        // 2b. Single-block in-place patch fast path for table / frontmatter edits
        if (!forceRescan && !value.needsRescan) {
          const patchedBlocks = tryPatchSingleBlockInPlace(value.blocks, tr);
          if (patchedBlocks !== null) {
            const nextSelectionMask = computeSelectionOverlapMask(
              patchedBlocks,
              tr.state.selection
            );
            const decorations = buildBlockDecorations(
              tr.state.doc,
              patchedBlocks,
              rawOverrideKeys,
              noWrapCodeKeys,
              tr.state.selection,
              config
            );
            return {
              blocks: patchedBlocks,
              rawOverrideKeys,
              noWrapCodeKeys,
              activeSelectionMask: nextSelectionMask,
              decorations,
              needsRescan: false,
            };
          }
        }

        // 3. Structural edit or deferred rescan
        const blocks = scanDocumentBlocks(tr.state.doc);
        const nextSelectionMask = computeSelectionOverlapMask(
          blocks,
          tr.state.selection
        );
        const decorations = buildBlockDecorations(
          tr.state.doc,
          blocks,
          rawOverrideKeys,
          noWrapCodeKeys,
          tr.state.selection,
          config
        );
        return {
          blocks,
          rawOverrideKeys,
          noWrapCodeKeys,
          activeSelectionMask: nextSelectionMask,
          decorations,
          needsRescan: false,
        };
      }

      // Deferred rescan requested after IME composition ended
      if (forceRescan && value.needsRescan) {
        const blocks = scanDocumentBlocks(tr.state.doc);
        const nextSelectionMask = computeSelectionOverlapMask(
          blocks,
          tr.state.selection
        );
        const decorations = buildBlockDecorations(
          tr.state.doc,
          blocks,
          rawOverrideKeys,
          noWrapCodeKeys,
          tr.state.selection,
          config
        );
        return {
          blocks,
          rawOverrideKeys,
          noWrapCodeKeys,
          activeSelectionMask: nextSelectionMask,
          decorations,
          needsRescan: false,
        };
      }

      const isPointerSelecting =
        tr.state.field(pointerSelectingField, false) ?? false;
      if (
        isPointerSelecting &&
        !overridesChanged &&
        !noWrapChanged &&
        !forceRescan
      ) {
        return value;
      }

      const nextSelectionMask = computeSelectionOverlapMask(
        value.blocks,
        tr.state.selection
      );

      if (
        !overridesChanged &&
        !noWrapChanged &&
        nextSelectionMask === value.activeSelectionMask
      ) {
        return value;
      }

      const decorations = buildBlockDecorations(
        tr.state.doc,
        value.blocks,
        rawOverrideKeys,
        noWrapCodeKeys,
        tr.state.selection,
        config
      );

      return {
        blocks: value.blocks,
        rawOverrideKeys,
        noWrapCodeKeys,
        activeSelectionMask: nextSelectionMask,
        decorations,
        needsRescan: value.needsRescan,
      };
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

  const BLOCK_INTERACTIVE_POINTER_SELECTOR =
    'button, input, textarea, select, option, [data-lp-link="true"], .beread-lp-link, .beread-lp-wikilink, .beread-lp-embed-card, .beread-embed-card, .beread-lp-rich-fence, [data-wikilink-raw], .beread-lp-hr-widget, .beread-lp-callout-header, .beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-lp-code-header, .beread-lp-raw-bar, .beread-lp-diagram, .cm-lp-media-card, .beread-lp-media-card, video, audio, iframe';

  const pointerSelectingPlugin = ViewPlugin.define((view) => {
    let pointerDown = false;
    let destroyed = false;

    const handleMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || destroyed) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest(BLOCK_INTERACTIVE_POINTER_SELECTOR)) {
        return;
      }
      pointerDown = true;
      if (!view.state.field(pointerSelectingField, false)) {
        view.dispatch({
          effects: setPointerSelectingEffect.of(true),
        });
      }
    };

    const handlePointerEnd = () => {
      const wasActive = view.state.field(pointerSelectingField, false) ?? false;
      if (!pointerDown && !wasActive) return;
      pointerDown = false;
      if (destroyed || !wasActive) return;

      const head = view.state.selection.main.head;
      const beforeTop = view.coordsAtPos(head)?.top ?? null;
      const beforeScrollTop = view.scrollDOM.scrollTop;

      view.dispatch({
        effects: setPointerSelectingEffect.of(false),
      });

      if (beforeTop !== null) {
        let targetTop = beforeTop;
        let expectedScrollTop = beforeScrollTop;
        const anchorScroll = () => {
          if (destroyed) return;
          if (view.state.selection.main.head !== head) return;
          if (Math.abs(view.scrollDOM.scrollTop - expectedScrollTop) > 1) {
            return;
          }
          const afterTop = view.coordsAtPos(head)?.top ?? null;
          if (afterTop !== null) {
            const delta = afterTop - targetTop;
            if (Math.abs(delta) > 0.5) {
              view.scrollDOM.scrollTop += delta;
              expectedScrollTop = view.scrollDOM.scrollTop;
              const rechecked = view.coordsAtPos(head)?.top ?? null;
              if (rechecked !== null) {
                targetTop = rechecked;
              }
            }
          }
        };
        anchorScroll();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(anchorScroll);
        }
      }
    };

    view.dom.addEventListener('mousedown', handleMouseDown, true);
    window.addEventListener('mouseup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
    window.addEventListener('dragend', handlePointerEnd);
    window.addEventListener('blur', handlePointerEnd);

    return {
      destroy() {
        destroyed = true;
        pointerDown = false;
        view.dom.removeEventListener('mousedown', handleMouseDown, true);
        window.removeEventListener('mouseup', handlePointerEnd);
        window.removeEventListener('pointercancel', handlePointerEnd);
        window.removeEventListener('dragend', handlePointerEnd);
        window.removeEventListener('blur', handlePointerEnd);
      },
    };
  });

  const widgetResizePlugin = ViewPlugin.define((view) => {
    ensureWidgetResizeTracker(view);
    return {
      destroy() {
        destroyWidgetResizeTracker(view);
      },
    };
  });

  return [
    pointerSelectingField,
    blockWidgetsField,
    pointerSelectingPlugin,
    widgetResizePlugin,
  ];
}
