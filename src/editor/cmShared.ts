import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  invertedEffects,
  redo as cmRedo,
  undo as cmUndo,
} from '@codemirror/commands';
import {
  Facet,
  Prec,
  StateEffect,
  StateField,
  Transaction,
  type ChangeSet,
  type EditorState,
  type Extension,
  type Range,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type KeyBinding,
  type ViewUpdate,
} from '@codemirror/view';
import { utf8ByteLength } from '../html_blocks/offsetMapper';
import { OutlineToc } from '../components/OutlineToc';
import { useAgentStore } from '../stores/agentStore';
import {
  registerActiveViewportSampler,
  setTabEditorViewState,
  useVaultStore,
  type ModeSwitchViewportAnchor,
} from '../stores/vaultStore';
import { slugifyHeading } from '../utils/markdownLink';
import { extractDocumentOutline, type OutlineHeadingItem } from '../utils/outlineParser';
import { resolveShortcut, toCodeMirrorKey } from '../utils/shortcuts';
import type { ShortcutOverrides, SurgicalPatchRequest } from '../types';

// ---------------------------------------------------------------------------
// 1. Minimal text diff (surrogate-pair safe)
// ---------------------------------------------------------------------------

export interface MinimalTextChange {
  from: number;
  to: number;
  insert: string;
}

export function computeMinimalChange(oldText: string, newText: string): MinimalTextChange | null {
  if (oldText === newText) return null;

  const oldLen = oldText.length;
  const newLen = newText.length;
  const minLen = Math.min(oldLen, newLen);

  let prefixLen = 0;
  while (prefixLen < minLen && oldText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }
  if (prefixLen > 0) {
    const prevCode = oldText.charCodeAt(prefixLen - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) prefixLen -= 1;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    oldText.charCodeAt(oldLen - 1 - suffixLen) === newText.charCodeAt(newLen - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }
  if (suffixLen > 0) {
    const firstSuffixCode = oldText.charCodeAt(oldLen - suffixLen);
    if (firstSuffixCode >= 0xdc00 && firstSuffixCode <= 0xdfff) suffixLen -= 1;
  }

  return {
    from: prefixLen,
    to: oldLen - suffixLen,
    insert: newText.slice(prefixLen, newLen - suffixLen),
  };
}

// ---------------------------------------------------------------------------
// 2. Per-line terminator tracking, normalization, restoration & undo history
// ---------------------------------------------------------------------------

export type LineEnding = '\r\n' | '\n' | '\r';

export interface ExtractedLineEndings {
  endings: LineEnding[];
  defaultEnding: '\r\n' | '\n';
  isUniformLf: boolean;
}

export interface LineEndingsState {
  readonly endings: readonly LineEnding[];
  readonly defaultEnding: '\r\n' | '\n';
  readonly isUniformLf: boolean;
  readonly seq: number;
}

export function normalizeLineEndingsToLf(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

export function extractLineEndings(text: string): ExtractedLineEndings {
  const endings: LineEnding[] = [];
  let crlfCount = 0;
  let crCount = 0;
  let lfCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        endings.push('\r\n');
        crlfCount += 1;
        i += 1;
      } else {
        endings.push('\r');
        crCount += 1;
      }
    } else if (ch === 10) {
      endings.push('\n');
      lfCount += 1;
    }
  }
  return {
    endings,
    defaultEnding: crlfCount > 0 && crlfCount >= lfCount ? '\r\n' : '\n',
    isUniformLf: crlfCount === 0 && crCount === 0,
  };
}

export function applyChangesToLineEndings(
  prevEndings: readonly LineEnding[],
  prevDoc: Text,
  changes: ChangeSet,
  defaultEnding: '\r\n' | '\n'
): LineEnding[] {
  let affectsLines = false;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (affectsLines) return;
    if (inserted.lines > 1 || (fromA < toA && prevDoc.lineAt(toA).number > prevDoc.lineAt(fromA).number)) {
      affectsLines = true;
    }
  });
  if (!affectsLines) return prevEndings as LineEnding[];

  const nextEndings: LineEnding[] = [];
  let cursor = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const startLineObj = prevDoc.lineAt(fromA);
    const startLine = startLineObj.number;
    const endLine = prevDoc.lineAt(toA).number;
    const isEndOfLineInsert =
      fromA === toA &&
      inserted.lines > 1 &&
      startLine <= prevEndings.length &&
      fromA === startLineObj.to &&
      startLineObj.text.length > 0;
    const removeStart = Math.max(cursor, Math.min(prevEndings.length, isEndOfLineInsert ? startLine : startLine - 1));
    const removeEnd = Math.max(removeStart, Math.min(prevEndings.length, isEndOfLineInsert ? startLine : endLine - 1));
    for (let i = cursor; i < removeStart; i += 1) nextEndings.push(prevEndings[i]);
    for (let i = 0; i < inserted.lines - 1; i += 1) nextEndings.push(defaultEnding);
    cursor = removeEnd;
  });
  for (let i = cursor; i < prevEndings.length; i += 1) nextEndings.push(prevEndings[i]);
  return nextEndings;
}

export function serializeDocWithLineEndings(
  doc: Text,
  endings: readonly LineEnding[],
  defaultEnding: '\r\n' | '\n',
  isUniformLf?: boolean
): string {
  if (isUniformLf === true || doc.lines <= 1) return doc.toString();
  const parts: string[] = [];
  for (let ln = 1; ln <= doc.lines; ln += 1) {
    parts.push(doc.line(ln).text);
    if (ln < doc.lines) parts.push(endings[ln - 1] ?? defaultEnding);
  }
  return parts.join('');
}

let lineEndingsSeqCounter = 1;
const nextLineEndingsSeq = (): number => ++lineEndingsSeqCounter;

interface RestoreLineEndingsPayload {
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly state: LineEndingsState;
}

export const setLineEndingsEffect = StateEffect.define<ExtractedLineEndings>();
const restoreLineEndingsEffect = StateEffect.define<RestoreLineEndingsPayload>();

const initialLineEndingsFacet = Facet.define<ExtractedLineEndings, ExtractedLineEndings | null>({
  combine: (values) => (values.length > 0 ? values[values.length - 1] : null),
});

export const lineEndingsField = StateField.define<LineEndingsState>({
  create(state) {
    const initial = state.facet(initialLineEndingsFacet);
    return initial
      ? { endings: initial.endings, defaultEnding: initial.defaultEnding, isUniformLf: initial.isUniformLf, seq: nextLineEndingsSeq() }
      : { endings: [], defaultEnding: '\n', isUniformLf: true, seq: nextLineEndingsSeq() };
  },
  update(value, tr) {
    let explicitSet: ExtractedLineEndings | null = null;
    let restores: RestoreLineEndingsPayload[] | null = null;

    for (let i = 0; i < tr.effects.length; i += 1) {
      const effect = tr.effects[i];
      if (effect.is(setLineEndingsEffect)) explicitSet = effect.value;
      else if (effect.is(restoreLineEndingsEffect)) (restores ??= []).push(effect.value);
    }

    if (explicitSet !== null) {
      return {
        endings: explicitSet.endings,
        defaultEnding: explicitSet.defaultEnding,
        isUniformLf: explicitSet.isUniformLf,
        seq: nextLineEndingsSeq(),
      };
    }

    if (restores !== null) {
      let curSeq = value.seq;
      let resolved: LineEndingsState | null = null;
      const used = new Set<number>();
      for (let step = 0; step < restores.length; step += 1) {
        const matchedIdx = restores.findIndex((r, idx) => !used.has(idx) && r.fromSeq === curSeq);
        if (matchedIdx === -1) break;
        used.add(matchedIdx);
        resolved = restores[matchedIdx].state;
        curSeq = restores[matchedIdx].toSeq;
      }
      const expectedBreakCount = Math.max(0, tr.state.doc.lines - 1);
      if (resolved !== null && (resolved.isUniformLf || resolved.endings.length === expectedBreakCount)) {
        return resolved;
      }
    }

    if (!tr.docChanged || (value.isUniformLf && value.defaultEnding === '\n')) return value;

    const nextEndings = applyChangesToLineEndings(value.endings, tr.startState.doc, tr.changes, value.defaultEnding);
    if (nextEndings === value.endings) return value;

    return {
      endings: nextEndings,
      defaultEnding: value.defaultEnding,
      isUniformLf: value.defaultEnding === '\n' && nextEndings.every((e) => e === '\n'),
      seq: nextLineEndingsSeq(),
    };
  },
});

const lineEndingsHistoryInverter = invertedEffects.of((tr) => {
  if (tr.annotation(Transaction.addToHistory) === false) return [];
  const prev = tr.startState.field(lineEndingsField, false);
  const next = tr.state.field(lineEndingsField, false);
  if (!prev || !next || prev === next || prev.seq === next.seq) return [];
  return [restoreLineEndingsEffect.of({ fromSeq: next.seq, toSeq: prev.seq, state: prev })];
});

export function createLineEndingsExtension(initialText: string): Extension {
  return [initialLineEndingsFacet.of(extractLineEndings(initialText)), lineEndingsField, lineEndingsHistoryInverter];
}

const FALLBACK_UNIFORM_LF_STATE: LineEndingsState = { endings: [], defaultEnding: '\n', isUniformLf: true, seq: 0 };

export function getLineEndingsState(state: EditorState): LineEndingsState {
  return state.field(lineEndingsField, false) ?? FALLBACK_UNIFORM_LF_STATE;
}

export interface SerializedDocCache {
  doc: Text;
  lineEndings: LineEndingsState;
  text: string;
}

export function serializeStateWithLineEndings(
  state: EditorState,
  cache?: { current: SerializedDocCache | null }
): string {
  const doc = state.doc;
  const lineEndings = getLineEndingsState(state);
  if (cache?.current && cache.current.doc === doc && cache.current.lineEndings === lineEndings) {
    return cache.current.text;
  }
  const text = serializeDocWithLineEndings(doc, lineEndings.endings, lineEndings.defaultEnding, lineEndings.isUniformLf);
  if (cache) cache.current = { doc, lineEndings, text };
  return text;
}

// ---------------------------------------------------------------------------
// 3. Convert LF-normalized HTML block patches to on-disk byte offsets/endings
// ---------------------------------------------------------------------------

export function convertLfPatchToDiskPatch(
  doc: Text,
  lineEndings: Pick<LineEndingsState, 'endings' | 'defaultEnding' | 'isUniformLf'>,
  patch: SurgicalPatchRequest
): SurgicalPatchRequest {
  if (lineEndings.isUniformLf && lineEndings.defaultEnding === '\n') {
    return patch.newUtf8.includes('\r') ? { ...patch, newUtf8: patch.newUtf8.replace(/\r\n?/g, '\n') } : patch;
  }

  let lfCursor = 0;
  let diskCursor = 0;
  let diskStartByte: number | null = null;
  let diskEndByte: number | null = null;
  let startLine = 1;

  for (let ln = 1; ln <= doc.lines; ln += 1) {
    const lineBytes = utf8ByteLength(doc.line(ln).text);
    const lfLineEnd = lfCursor + lineBytes;

    if (diskStartByte === null && patch.startByte <= lfLineEnd) {
      diskStartByte = diskCursor + Math.max(0, patch.startByte - lfCursor);
      startLine = ln;
    }
    if (diskEndByte === null && patch.endByte <= lfLineEnd) {
      diskEndByte = diskCursor + Math.max(0, patch.endByte - lfCursor);
      break;
    }

    lfCursor = lfLineEnd;
    diskCursor += lineBytes;

    if (ln < doc.lines) {
      const ending = lineEndings.endings[ln - 1] ?? lineEndings.defaultEnding;
      lfCursor += 1;
      diskCursor += ending.length;

      if (diskStartByte === null && patch.startByte === lfCursor) {
        diskStartByte = diskCursor;
        startLine = ln + 1;
      }
      if (diskEndByte === null && patch.endByte === lfCursor) {
        diskEndByte = diskCursor;
        break;
      }
    }
  }

  if (diskStartByte === null) diskStartByte = diskCursor + (patch.startByte - lfCursor);
  if (diskEndByte === null) diskEndByte = diskCursor + (patch.endByte - lfCursor);

  let diskExpectedOldUtf8 = patch.expectedOldUtf8;
  if (diskExpectedOldUtf8.includes('\n') && !diskExpectedOldUtf8.includes('\r')) {
    const parts = diskExpectedOldUtf8.split('\n');
    const rebuilt: string[] = [parts[0]];
    for (let i = 1; i < parts.length; i += 1) {
      const ending = lineEndings.endings[startLine + i - 2] ?? lineEndings.defaultEnding;
      rebuilt.push(ending, parts[i]);
    }
    diskExpectedOldUtf8 = rebuilt.join('');
  }

  let diskNewUtf8 = patch.newUtf8;
  if (diskNewUtf8.includes('\n') || diskNewUtf8.includes('\r')) {
    const localEnding =
      lineEndings.endings[startLine - 1] ??
      (startLine > 1 ? lineEndings.endings[startLine - 2] : undefined) ??
      lineEndings.defaultEnding;
    diskNewUtf8 = diskNewUtf8.replace(/\r\n|\r|\n/g, localEnding);
  }

  return { ...patch, startByte: diskStartByte, endByte: diskEndByte, expectedOldUtf8: diskExpectedOldUtf8, newUtf8: diskNewUtf8 };
}

// ---------------------------------------------------------------------------
// 4. Scroller layout metrics cache & host clip helper
// ---------------------------------------------------------------------------

export function getHostTopClipOffset(host: HTMLElement | null, scrollDOM: HTMLElement | null): number {
  if (!host || !scrollDOM) return 0;
  const hostRect = host.getBoundingClientRect();
  const scrollerRect = scrollDOM.getBoundingClientRect();
  return hostRect.height <= 0 || scrollerRect.height <= 0 ? 0 : Math.max(0, hostRect.top - scrollerRect.top);
}

export interface ScrollerMetrics {
  topInset: number;
  docOffset: number;
  hasLayout: boolean;
}

export interface ScrollerMetricsCache {
  get: (view: EditorView) => ScrollerMetrics;
  invalidate: () => void;
}

export function createScrollerMetricsCache(fallbackTopInset = 60): ScrollerMetricsCache {
  let cached: ScrollerMetrics | null = null;
  const measure = (view: EditorView): ScrollerMetrics => {
    let topInset = fallbackTopInset;
    if (typeof getComputedStyle === 'function') {
      const parsed = Number.parseFloat(getComputedStyle(view.scrollDOM).paddingTop);
      if (Number.isFinite(parsed) && parsed > 0) topInset = parsed;
    }
    const scrollerRect = view.scrollDOM.getBoundingClientRect();
    const contentRect = view.contentDOM.getBoundingClientRect();
    const hasLayout = view.scrollDOM.clientHeight > 0 || scrollerRect.height > 0 || contentRect.height > 0;
    const docOffset =
      hasLayout && Number.isFinite(view.documentTop)
        ? view.documentTop - scrollerRect.top + view.scrollDOM.scrollTop
        : topInset;
    return { topInset, docOffset, hasLayout };
  };
  return {
    get: (view) => (cached ??= measure(view)),
    invalidate: () => {
      cached = null;
    },
  };
}

// ---------------------------------------------------------------------------
// 5. External reload scroll anchor capture & restoration
// ---------------------------------------------------------------------------

export interface ExternalReloadScrollAnchor {
  atTop: boolean;
  pos: number;
  offsetInBlock: number;
  rawScrollTop: number;
  hasLayout: boolean;
}

const EXTERNAL_RELOAD_SCROLL_MEASURE_KEY = {};

function isEditorViewDestroyed(view: EditorView, wasConnected: boolean): boolean {
  return Boolean((view as unknown as { destroyed?: boolean }).destroyed) || (wasConnected && view.dom?.isConnected === false);
}

export function captureScrollAnchor(view: EditorView, metrics: ScrollerMetrics): ExternalReloadScrollAnchor {
  const rawScrollTop = view.scrollDOM.scrollTop;
  if (rawScrollTop <= 0) {
    return { atTop: true, pos: 0, offsetInBlock: 0, rawScrollTop: 0, hasLayout: metrics.hasLayout };
  }
  if (!metrics.hasLayout) {
    return { atTop: false, pos: 0, offsetInBlock: 0, rawScrollTop, hasLayout: false };
  }
  try {
    const targetDocY = Math.max(0, rawScrollTop + metrics.topInset - metrics.docOffset);
    const block = view.lineBlockAtHeight(targetDocY);
    return { atTop: false, pos: block.from, offsetInBlock: Math.max(0, targetDocY - block.top), rawScrollTop, hasLayout: true };
  } catch {
    return { atTop: false, pos: 0, offsetInBlock: 0, rawScrollTop, hasLayout: false };
  }
}

export function scheduleRestoreScrollAnchor(
  view: EditorView,
  anchor: ExternalReloadScrollAnchor,
  mappedPos: number,
  getMetrics: () => ScrollerMetrics,
  onScrollApplied?: (scrollTop: number) => void
): () => void {
  let cancelled = false;
  const wasConnected = view.dom?.isConnected === true;
  let cleanupListeners = () => {};
  const cancel = () => {
    cancelled = true;
    cleanupListeners();
  };

  if (!anchor.hasLayout) {
    if (!isEditorViewDestroyed(view, wasConnected)) {
      view.scrollDOM.scrollTop = anchor.atTop ? 0 : anchor.rawScrollTop;
      onScrollApplied?.(view.scrollDOM.scrollTop);
    }
    return cancel;
  }

  const scrollDOM = view.scrollDOM;
  const appliedScrollTop = scrollDOM.scrollTop;
  let userScrolled = false;
  let listenersAttached = false;

  function markUserScrolled() {
    userScrolled = true;
    cleanupListeners();
  }

  cleanupListeners = () => {
    if (!listenersAttached) return;
    listenersAttached = false;
    scrollDOM?.removeEventListener?.('wheel', markUserScrolled);
    scrollDOM?.removeEventListener?.('touchmove', markUserScrolled);
  };

  if (scrollDOM?.addEventListener) {
    listenersAttached = true;
    scrollDOM.addEventListener('wheel', markUserScrolled, { passive: true, once: true });
    scrollDOM.addEventListener('touchmove', markUserScrolled, { passive: true, once: true });
  }

  view.requestMeasure<number | null>({
    key: EXTERNAL_RELOAD_SCROLL_MEASURE_KEY,
    read(v) {
      if (cancelled || userScrolled || isEditorViewDestroyed(v, wasConnected)) {
        cleanupListeners();
        return null;
      }
      if (anchor.atTop) return 0;
      try {
        const block = v.lineBlockAt(Math.max(0, Math.min(v.state.doc.length, mappedPos)));
        const desiredDocY = Math.max(0, block.top + Math.min(anchor.offsetInBlock, Math.max(0, block.height)));
        const metrics = getMetrics();
        return Math.max(0, Math.round(desiredDocY + metrics.docOffset - metrics.topInset));
      } catch {
        return anchor.rawScrollTop;
      }
    },
    write(nextScrollTop, v) {
      cleanupListeners();
      if (nextScrollTop === null || cancelled || isEditorViewDestroyed(v, wasConnected)) return;
      if (userScrolled || Math.abs(v.scrollDOM.scrollTop - appliedScrollTop) > 2) return;
      if (Math.abs(v.scrollDOM.scrollTop - nextScrollTop) > 0.5) v.scrollDOM.scrollTop = nextScrollTop;
      onScrollApplied?.(v.scrollDOM.scrollTop);
    },
  });

  return cancel;
}

// ---------------------------------------------------------------------------
// 6. MIME type derivation from file path / extension
// ---------------------------------------------------------------------------

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', tif: 'image/tiff', tiff: 'image/tiff',
  heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', m4v: 'video/mp4',
  mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
  ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
  opus: 'audio/opus', weba: 'audio/webm',
};

export function deriveMimeTypeFromPath(pathOrTarget: string): string {
  const clean = pathOrTarget.split(/[?#]/)[0].trim();
  const lastSlash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const fileName = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === fileName.length - 1) return 'application/octet-stream';
  return EXTENSION_MIME_MAP[fileName.slice(lastDot + 1).toLowerCase()] ?? 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// 7. Visible-range (+ margin) In-Page Find highlight extension
// ---------------------------------------------------------------------------

export interface FindHighlightRange {
  from: number;
  to: number;
}

export interface FindHighlightPayload {
  ranges: readonly FindHighlightRange[];
  activeIndex: number;
}

export const setFindHighlightEffect = StateEffect.define<FindHighlightPayload | null>();
const FIND_MATCH_MARK = Decoration.mark({ class: 'beread-reading-find-mark' });
const FIND_ACTIVE_MATCH_MARK = Decoration.mark({ class: 'beread-reading-find-mark is-current' });

export const findHighlightStateField = StateField.define<FindHighlightPayload | null>({
  create: () => null,
  update(value, tr) {
    let next = value;
    let hasEffect = false;
    for (let i = 0; i < tr.effects.length; i += 1) {
      const effect = tr.effects[i];
      if (effect.is(setFindHighlightEffect)) {
        next = effect.value;
        hasEffect = true;
      }
    }
    return !hasEffect && tr.docChanged ? null : next;
  },
});

export function buildVisibleFindDecorations(
  view: EditorView,
  payload: FindHighlightPayload | null,
  marginChars = 1000
): DecorationSet {
  if (!payload || payload.ranges.length === 0 || view.visibleRanges.length === 0) return Decoration.none;
  const docLen = view.state.doc.length;
  const { ranges: matches, activeIndex } = payload;
  const decos: Range<Decoration>[] = [];
  let lastDecoratedIdx = -1;

  for (let r = 0; r < view.visibleRanges.length; r += 1) {
    const visFrom = Math.max(0, view.visibleRanges[r].from - marginChars);
    const visTo = Math.min(docLen, view.visibleRanges[r].to + marginChars);
    let lo = lastDecoratedIdx + 1;
    let hi = matches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (matches[mid].to <= visFrom) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < matches.length; i += 1) {
      const m = matches[i];
      if (m.from >= visTo) break;
      if (m.from >= 0 && m.to <= docLen && m.from < m.to) {
        decos.push((i === activeIndex ? FIND_ACTIVE_MATCH_MARK : FIND_MATCH_MARK).range(m.from, m.to));
        lastDecoratedIdx = i;
      }
    }
  }
  return decos.length > 0 ? Decoration.set(decos, true) : Decoration.none;
}

export function createFindHighlightExtension(marginChars = 1000): Extension {
  const buildFor = (view: EditorView, state: EditorState) =>
    buildVisibleFindDecorations(view, state.field(findHighlightStateField, false) ?? null, marginChars);
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildFor(view, view.state);
      }
      update(update: ViewUpdate) {
        if (update.transactions.some((tr) => tr.effects.some((e) => e.is(setFindHighlightEffect)))) {
          this.decorations = buildFor(update.view, update.state);
        } else if (update.docChanged) {
          this.decorations = this.decorations.map(update.changes);
        } else if (update.viewportChanged) {
          this.decorations = buildFor(update.view, update.state);
        }
      }
    },
    { decorations: (v) => v.decorations }
  );
  return [findHighlightStateField, plugin];
}

// ---------------------------------------------------------------------------
// 8. Line flash decoration StateField
// ---------------------------------------------------------------------------

export const setLineFlashEffect = StateEffect.define<number | null>();

export const lineFlashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let next = decos.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setLineFlashEffect)) {
        const lineNum = effect.value;
        if (lineNum == null || !Number.isFinite(lineNum)) {
          next = Decoration.none;
        } else {
          const line = tr.state.doc.line(Math.max(1, Math.min(tr.state.doc.lines, Math.floor(lineNum))));
          next = Decoration.set([Decoration.line({ class: 'beread-line-flash' }).range(line.from)]);
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ---------------------------------------------------------------------------
// 9. Send selection / active line to AI assistant (Mod-l)
// ---------------------------------------------------------------------------

export function sendSelectionToAi(view: EditorView, onOpenAiSidebar?: () => void): boolean {
  const currentPath = useVaultStore.getState().activePath;
  if (!currentPath) return false;

  const { from, to, head } = view.state.selection.main;
  const doc = view.state.doc;
  let selectedText = '';
  let startLine: number;
  let endLine: number;

  if (from < to) {
    selectedText = doc.sliceString(from, to).trim();
    startLine = doc.lineAt(from).number;
    const endPos = doc.lineAt(to).from === to ? to - 1 : to;
    endLine = doc.lineAt(endPos).number;
  } else {
    const line = doc.lineAt(from);
    selectedText = line.text.trim();
    startLine = line.number;
    endLine = line.number;
  }
  if (!selectedText) return false;

  const fileName = currentPath.split('/').pop() ?? currentPath;
  useAgentStore.getState().addContextChip({
    id: `selection:${currentPath}:${startLine}-${endLine}:${Date.now()}`,
    kind: 'selection',
    label: startLine === endLine ? `${fileName} L${startLine}` : `${fileName} L${startLine}-${endLine}`,
    path: currentPath,
    startLine,
    endLine,
    cursorLine: doc.lineAt(head).number,
    excerpt: selectedText.slice(0, 800),
  });
  if (onOpenAiSidebar) onOpenAiSidebar();
  else useAgentStore.getState().openAssistant();
  return true;
}

export const sendSelectionToAiKeymap: KeyBinding = {
  key: 'Mod-l',
  run: (view: EditorView) => sendSelectionToAi(view),
};

export interface ResolvedEditorShortcuts {
  saveKey: string | null;
  undoBinding: string | null;
  redoBinding: string | null;
  undoKey: string | null;
  redoKey: string | null;
  sendToAiKey: string | null;
}

export function resolveEditorShortcuts(
  overrides: ShortcutOverrides | undefined
): ResolvedEditorShortcuts {
  const undoBinding = resolveShortcut('undo', overrides);
  const redoBinding = resolveShortcut('redo', overrides);
  return {
    saveKey: toCodeMirrorKey(resolveShortcut('saveDocument', overrides)),
    undoBinding,
    redoBinding,
    undoKey: toCodeMirrorKey(undoBinding),
    redoKey: toCodeMirrorKey(redoBinding),
    sendToAiKey: toCodeMirrorKey(resolveShortcut('sendSelectionToAi', overrides)),
  };
}

export function createHistoryBeforeInputGuard(
  undoBinding: string | null,
  redoBinding: string | null
): Extension {
  return Prec.highest(
    EditorView.domEventHandlers({
      beforeinput(e) {
        if (e.inputType === 'historyUndo' && undoBinding !== 'Mod+KeyZ') {
          e.preventDefault();
          return true;
        }
        if (e.inputType === 'historyRedo' && redoBinding !== 'Mod+Shift+KeyZ') {
          e.preventDefault();
          return true;
        }
        return false;
      },
    })
  );
}

export function buildCoreEditorShortcutBindings(
  resolved: ResolvedEditorShortcuts,
  onFlushForSave: () => void,
  options?: { includeSendToAi?: boolean; onOpenAiSidebar?: () => void }
): KeyBinding[] {
  const bindings: KeyBinding[] = [];
  if (resolved.saveKey) {
    bindings.push({
      key: resolved.saveKey,
      run: () => {
        onFlushForSave();
        return false;
      },
    });
  }
  if (resolved.undoKey) {
    bindings.push({
      key: resolved.undoKey,
      run: cmUndo,
      preventDefault: true,
    });
  }
  if (resolved.redoKey) {
    bindings.push({
      key: resolved.redoKey,
      run: cmRedo,
      preventDefault: true,
    });
  }
  if (options?.includeSendToAi && resolved.sendToAiKey) {
    bindings.push({
      key: resolved.sendToAiKey,
      run: (view: EditorView) => sendSelectionToAi(view, options.onOpenAiSidebar),
    });
  }
  return bindings;
}

// ---------------------------------------------------------------------------
// 10. Cursor-line channel & shared outline host
// ---------------------------------------------------------------------------

export interface CursorLineChannel {
  line: number;
  emit: (line: number) => void;
  subscribe: (listener: (line: number) => void) => () => void;
}

export function createCursorLineChannel(initialLine = 1): CursorLineChannel {
  const listeners = new Set<(line: number) => void>();
  const channel: CursorLineChannel = {
    line: initialLine,
    emit(nextLine: number) {
      if (channel.line === nextLine) return;
      channel.line = nextLine;
      for (const listener of listeners) listener(nextLine);
    },
    subscribe(listener: (line: number) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return channel;
}

/** Find results in longer notes wait for a pause in typing. */
export const FIND_DEBOUNCE_MIN_CHARS = 20_000;

export interface EditorOutlineHostProps {
  activePath: string | null;
  cursorLineChannel: CursorLineChannel;
  onSelectHeading: (item: OutlineHeadingItem) => void;
}

export const EditorOutlineHost = React.memo<EditorOutlineHostProps>(
  ({ activePath, cursorLineChannel, onSelectHeading }) => {
    const content = useVaultStore((s) => s.content);
    const [activeLine, setActiveLine] = useState(() => cursorLineChannel.line);

    useEffect(() => {
      setActiveLine(cursorLineChannel.line);
      return cursorLineChannel.subscribe(setActiveLine);
    }, [cursorLineChannel]);

    return React.createElement(OutlineToc, { content, activeLine, hidden: !activePath, onSelectHeading });
  }
);
EditorOutlineHost.displayName = 'EditorOutlineHost';

// ---------------------------------------------------------------------------
// 11. Heading anchor line resolution via outlineParser
// ---------------------------------------------------------------------------

export function findHeadingAnchorLine(docText: string, rawFragment: string): number | null {
  let targetSlug = rawFragment.replace(/^#/, '').trim();
  if (!targetSlug) return null;
  try {
    targetSlug = decodeURIComponent(targetSlug);
  } catch {
    // Keep raw fragment if malformed percent-encoding
  }
  const normalizedTarget = targetSlug.toLowerCase();
  const slugifiedTarget = slugifyHeading(targetSlug);
  const matched = extractDocumentOutline(docText).find(
    (h) => h.id === normalizedTarget || (slugifiedTarget !== '' && h.id === slugifiedTarget)
  );
  return matched ? matched.line : null;
}

// ---------------------------------------------------------------------------
// 12. Scroller metrics observers, viewport sampler & mode-switch anchor restore
// ---------------------------------------------------------------------------

const clampUnitRatio = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0);

function getBlockLineSpan(doc: Text, block: { from: number; to: number }) {
  const startLine = doc.lineAt(block.from).number;
  const endLine = Math.max(startLine, doc.lineAt(block.to).number);
  return { startLine, endLine, lineCount: Math.max(1, endLine - startLine + 1) };
}

export function attachScrollerMetricsObservers(
  host: HTMLElement,
  metricsCache: ScrollerMetricsCache,
  remeasureTarget?: { view: EditorView; viewRef: { current: EditorView | null } }
): () => void {
  const invalidateMetrics = () => metricsCache.invalidate();
  let hostResizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    hostResizeObserver = new ResizeObserver(invalidateMetrics);
    hostResizeObserver.observe(host);
  }
  if (typeof window !== 'undefined') window.addEventListener('resize', invalidateMetrics);

  let rootTokenMeasureRafId: number | null = null;
  let rootTokenObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
    rootTokenObserver = new MutationObserver(() => {
      metricsCache.invalidate();
      if (!remeasureTarget || rootTokenMeasureRafId !== null) return;
      const flushMeasure = () => {
        rootTokenMeasureRafId = null;
        if (remeasureTarget.viewRef.current === remeasureTarget.view) remeasureTarget.view.requestMeasure();
      };
      if (typeof requestAnimationFrame === 'function') rootTokenMeasureRafId = requestAnimationFrame(flushMeasure);
      else flushMeasure();
    });
    rootTokenObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'data-page-width', 'data-color-mode', 'data-theme'],
    });
  }

  return () => {
    hostResizeObserver?.disconnect();
    hostResizeObserver = null;
    rootTokenObserver?.disconnect();
    rootTokenObserver = null;
    if (rootTokenMeasureRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rootTokenMeasureRafId);
      rootTokenMeasureRafId = null;
    }
    if (typeof window !== 'undefined') window.removeEventListener('resize', invalidateMetrics);
  };
}

export function registerEditorViewportSampler(options: {
  pane: 'source' | 'live-preview';
  view: EditorView;
  viewRef: { current: EditorView | null };
  mountedPathRef: { current: string | null };
  fallbackPath: string;
  metricsCache: ScrollerMetricsCache;
}): () => void {
  const { pane, view, viewRef, mountedPathRef, fallbackPath, metricsCache } = options;
  return registerActiveViewportSampler(() => {
    if (viewRef.current !== view) return null;
    const currentPath = mountedPathRef.current ?? fallbackPath;
    if (!currentPath) return null;
    const scrollTop = view.scrollDOM.scrollTop;
    if (scrollTop <= 2) return { path: currentPath, line: 1, intraBlockRatio: 0, atTop: true };

    const { topInset, docOffset } = metricsCache.get(view);
    const targetDocY = Math.max(0, scrollTop + topInset - docOffset);
    const block = view.lineBlockAtHeight(targetDocY);
    const { startLine, endLine, lineCount } = getBlockLineSpan(view.state.doc, block);
    const blockRatio = clampUnitRatio((targetDocY - block.top) / Math.max(1, block.height));
    const scaledOffset = Math.min(lineCount - 1e-6, Math.max(0, blockRatio * lineCount));
    const wholeOffset = blockRatio >= 1 ? lineCount - 1 : Math.floor(scaledOffset);
    return {
      path: currentPath,
      line: Math.min(endLine, startLine + wholeOffset),
      intraBlockRatio: blockRatio >= 1 ? 1 : clampUnitRatio(scaledOffset - wholeOffset),
      atTop: false,
    };
  }, pane);
}

export function applyModeAnchorScroll(
  view: EditorView,
  modeAnchor: ModeSwitchViewportAnchor,
  metricsCache: ScrollerMetricsCache,
  lastProgrammaticScrollTopRef: { current: number }
): number {
  try {
    if (modeAnchor.atTop) {
      view.scrollDOM.scrollTop = 0;
      lastProgrammaticScrollTopRef.current = 0;
      return 0;
    }
    const clampedLine = Math.max(1, Math.min(view.state.doc.lines, Math.floor(modeAnchor.line)));
    const block = view.lineBlockAt(view.state.doc.line(clampedLine).from);
    const { startLine, lineCount } = getBlockLineSpan(view.state.doc, block);
    const effectiveBlockRatio = clampUnitRatio(
      (clampedLine - startLine + clampUnitRatio(modeAnchor.intraBlockRatio)) / lineCount
    );
    const { topInset, docOffset } = metricsCache.get(view);
    view.scrollDOM.scrollTop = Math.max(0, Math.round(block.top + effectiveBlockRatio * block.height + docOffset - topInset));
    lastProgrammaticScrollTopRef.current = view.scrollDOM.scrollTop;
    return view.scrollDOM.scrollTop;
  } catch {
    view.scrollDOM.scrollTop = 0;
    lastProgrammaticScrollTopRef.current = 0;
    return 0;
  }
}

export interface ScheduleTrailingScrollRestoreOptions {
  view: EditorView;
  viewRef: { current: EditorView | null };
  mountedPath: string;
  expectedScrollTop: number;
  apply: () => void;
}

export function scheduleTrailingScrollRestore(
  options: ScheduleTrailingScrollRestoreOptions
): () => void {
  const { view, viewRef, mountedPath, expectedScrollTop, apply } = options;
  if (typeof requestAnimationFrame !== 'function') return () => {};

  const scrollDOM = view.scrollDOM;
  let cancelled = false;
  let rafId: number | null = null;
  let listenersAttached = false;

  const detachListeners = () => {
    if (!listenersAttached) return;
    listenersAttached = false;
    scrollDOM?.removeEventListener?.('wheel', cancel);
    scrollDOM?.removeEventListener?.('touchmove', cancel);
    scrollDOM?.removeEventListener?.('pointerdown', cancel);
    scrollDOM?.removeEventListener?.('scroll', handleScroll);
  };

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    detachListeners();
    if (rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function handleScroll() {
    if (Math.abs(scrollDOM.scrollTop - expectedScrollTop) > 1) {
      cancel();
    }
  }

  if (scrollDOM?.addEventListener) {
    listenersAttached = true;
    scrollDOM.addEventListener('wheel', cancel, { passive: true });
    scrollDOM.addEventListener('touchmove', cancel, { passive: true });
    scrollDOM.addEventListener('pointerdown', cancel, { passive: true });
    scrollDOM.addEventListener('scroll', handleScroll, { passive: true });
  }

  rafId = requestAnimationFrame(() => {
    rafId = null;
    detachListeners();
    if (cancelled || viewRef.current !== view) return;
    const livePending = useVaultStore.getState().pendingScrollTarget;
    if (livePending && livePending.path === mountedPath) return;
    if (Math.abs(scrollDOM.scrollTop - expectedScrollTop) > 1) return;
    apply();
  });

  return cancel;
}

export function restoreModeSwitchViewportAnchor(options: {
  view: EditorView;
  viewRef: { current: EditorView | null };
  mountedPath: string;
  mountedPathRef: { current: string | null };
  modeAnchor: ModeSwitchViewportAnchor;
  metricsCache: ScrollerMetricsCache;
  lastProgrammaticScrollTopRef: { current: number };
  onAnchoredLine: (line: number) => void;
}): () => void {
  const { view, viewRef, mountedPath, mountedPathRef, modeAnchor, metricsCache, lastProgrammaticScrollTopRef, onAnchoredLine } = options;
  const saveAnchorState = (path: string, scrollTop: number) => {
    const sel = view.state.selection.main;
    setTabEditorViewState(path, { scrollTop, selectionAnchor: sel.anchor, selectionHead: sel.head });
  };

  const initialScrollTop = applyModeAnchorScroll(view, modeAnchor, metricsCache, lastProgrammaticScrollTopRef);
  saveAnchorState(mountedPath, initialScrollTop);
  onAnchoredLine(modeAnchor.atTop ? 1 : Math.max(1, Math.min(view.state.doc.lines, Math.floor(modeAnchor.line))));

  return scheduleTrailingScrollRestore({
    view,
    viewRef,
    mountedPath,
    expectedScrollTop: initialScrollTop,
    apply: () => {
      saveAnchorState(
        mountedPathRef.current ?? mountedPath,
        applyModeAnchorScroll(view, modeAnchor, metricsCache, lastProgrammaticScrollTopRef)
      );
    },
  });
}

// ---------------------------------------------------------------------------
// 13. Surgical save flush, debounced store sync, external reload & lifecycle
// ---------------------------------------------------------------------------

export const EDITOR_STORE_SYNC_DEBOUNCE_MS = 150;
export const EDITOR_SAVE_DEBOUNCE_MS = 280;
export const EDITOR_SAVE_MAX_WAIT_MS = 1500;

function clearTimeoutRef(ref: { current: ReturnType<typeof setTimeout> | null }): void {
  if (ref.current !== null) {
    clearTimeout(ref.current);
    ref.current = null;
  }
}

export async function flushSurgicalSave(targetPath?: string | null): Promise<boolean> {
  const state = useVaultStore.getState() as ReturnType<typeof useVaultStore.getState> & {
    saveDocumentSurgical?: (path?: string) => Promise<boolean>;
    saveActiveDocumentSurgical?: () => Promise<boolean>;
  };
  const resolvedPath = targetPath ?? state.activePath;
  if (!resolvedPath) return true;
  const isTargetDirty =
    state.activePath === resolvedPath ? state.isDirty : Boolean(state.tabDocs[resolvedPath]?.isDirty);
  if (!isTargetDirty) return true;
  if (typeof state.saveDocumentSurgical === 'function') return state.saveDocumentSurgical(resolvedPath);
  if (state.activePath === resolvedPath && typeof state.saveActiveDocumentSurgical === 'function') {
    return state.saveActiveDocumentSurgical();
  }
  if (state.activePath === resolvedPath) await state.saveActiveDocument();
  return true;
}

function recordExternalEditConflict(
  targetPath: string,
  localContent: string,
  diskContent: string,
  restoredSaved: string,
  restoredSha: string,
  activeOnly = false
): void {
  const restoredDirty = localContent !== restoredSaved;
  const nextConflict = restoredDirty ? { diskContent } : null;
  useVaultStore.setState((state) => {
    const activeTab = state.tabDocs[targetPath];
    const nextTabDocs = activeTab
      ? {
          ...state.tabDocs,
          [targetPath]: {
            ...activeTab,
            content: localContent,
            savedContent: restoredSaved,
            lastDiskContent: diskContent,
            sha256: restoredSha,
            isDirty: restoredDirty,
            externalConflict: nextConflict,
          },
        }
      : state.tabDocs;
    if (state.activePath === targetPath) {
      return {
        content: localContent,
        savedContent: restoredSaved,
        lastDiskContent: diskContent,
        sha256: restoredSha,
        isDirty: restoredDirty,
        externalConflict: nextConflict,
        statusMessage: restoredDirty ? 'External change conflicts with unsaved edits' : state.statusMessage,
        tabDocs: nextTabDocs,
      };
    }
    return activeOnly || !activeTab ? {} : { tabDocs: nextTabDocs };
  });
}

export interface FlushAndSaveOptions {
  targetPath?: string | null;
  blurWidget?: boolean;
  save?: boolean;
  fallbackToActivePath?: boolean;
}

export interface UseEditorSyncAndSaveOptions {
  viewRef: { current: EditorView | null };
  mountedPathRef: { current: string | null };
  scrollerMetricsCacheRef: { current: ScrollerMetricsCache | null };
  lastProgrammaticScrollTopRef: { current: number };
  preAiFlushId: string;
  blurActiveWidget?: () => void;
  blurWidgetOnWindowHide?: boolean;
  verifySerializedOnPreAi?: boolean;
  onExternalContentSynced?: (view: EditorView, changed: boolean) => void;
}

export function useEditorSyncAndSave(options: UseEditorSyncAndSaveOptions) {
  const {
    viewRef,
    mountedPathRef,
    scrollerMetricsCacheRef,
    lastProgrammaticScrollTopRef,
    preAiFlushId,
    blurActiveWidget,
    blurWidgetOnWindowHide = false,
    verifySerializedOnPreAi = false,
    onExternalContentSynced,
  } = options;

  const blurActiveWidgetRef = useRef(blurActiveWidget);
  blurActiveWidgetRef.current = blurActiveWidget;
  const onExternalContentSyncedRef = useRef(onExternalContentSynced);
  onExternalContentSyncedRef.current = onExternalContentSynced;

  const syncingFromStoreRef = useRef(false);
  const lastEmittedContentRef = useRef<string | null>(null);
  const serializedDocCacheRef = useRef<SerializedDocCache | null>(null);
  const editBaselineRef = useRef<{ sha256: string; savedContent: string } | null>(null);
  const hasUnsyncedDocRef = useRef(false);
  const storeSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveMaxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollRestoreCancelRef = useRef<(() => void) | null>(null);

  const cancelPendingScrollRestore = useCallback(() => {
    pendingScrollRestoreCancelRef.current?.();
    pendingScrollRestoreCancelRef.current = null;
  }, []);

  const clearStoreSyncTimer = useCallback(() => clearTimeoutRef(storeSyncTimerRef), []);
  const clearSaveTimers = useCallback(() => {
    clearTimeoutRef(saveTimerRef);
    clearTimeoutRef(saveMaxWaitTimerRef);
  }, []);

  const flushEditorToStoreRef = useRef<(targetPath?: string | null, scheduleSave?: boolean) => boolean>(() => false);

  const ensureSaveMaxWaitTimer = useCallback(
    (targetPath?: string | null) => {
      if (saveMaxWaitTimerRef.current !== null) return;
      saveMaxWaitTimerRef.current = setTimeout(() => {
        saveMaxWaitTimerRef.current = null;
        clearTimeoutRef(saveTimerRef);
        const effectivePath = targetPath ?? mountedPathRef.current;
        if (hasUnsyncedDocRef.current && effectivePath) flushEditorToStoreRef.current(effectivePath, false);
        void flushSurgicalSave(effectivePath);
      }, EDITOR_SAVE_MAX_WAIT_MS);
    },
    [mountedPathRef]
  );

  const scheduleDebouncedSave = useCallback(
    (targetPath?: string | null) => {
      clearTimeoutRef(saveTimerRef);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        clearTimeoutRef(saveMaxWaitTimerRef);
        void flushSurgicalSave(targetPath ?? mountedPathRef.current);
      }, EDITOR_SAVE_DEBOUNCE_MS);
      ensureSaveMaxWaitTimer(targetPath);
    },
    [ensureSaveMaxWaitTimer, mountedPathRef]
  );

  const flushEditorToStore = useCallback(
    (targetPath?: string | null, scheduleSave = true): boolean => {
      clearStoreSyncTimer();
      const view = viewRef.current;
      const effectivePath = targetPath ?? mountedPathRef.current;
      if (!view || !hasUnsyncedDocRef.current || !effectivePath) return false;
      hasUnsyncedDocRef.current = false;
      const baseline = editBaselineRef.current;
      editBaselineRef.current = null;

      const nextDoc = serializeStateWithLineEndings(view.state, serializedDocCacheRef);
      const store = useVaultStore.getState();
      const liveTab = store.activePath === effectivePath ? store : store.tabDocs[effectivePath];
      const isOwnPriorSave =
        lastEmittedContentRef.current !== null && liveTab?.lastDiskContent === lastEmittedContentRef.current;
      const shaChanged = Boolean(baseline?.sha256 && liveTab?.sha256 && liveTab.sha256 !== baseline.sha256);
      const savedChanged = baseline !== null && liveTab !== undefined && liveTab.savedContent !== baseline.savedContent;

      if (baseline !== null && !isOwnPriorSave && (shaChanged || savedChanged) && liveTab?.lastDiskContent !== nextDoc) {
        clearSaveTimers();
        lastEmittedContentRef.current = nextDoc;
        recordExternalEditConflict(
          effectivePath,
          nextDoc,
          liveTab?.lastDiskContent ?? store.lastDiskContent,
          baseline.savedContent,
          baseline.sha256,
          false
        );
        return true;
      }

      const liveContent = store.activePath === effectivePath ? store.content : store.tabDocs[effectivePath]?.content;
      if (nextDoc === lastEmittedContentRef.current && liveContent === nextDoc) return false;

      const accepted =
        store.activePath === effectivePath
          ? store.updateContentFromEditor(nextDoc)
          : store.updateTabContent?.(effectivePath, nextDoc);
      if (accepted === false) {
        // Rejected while the vault is switching: stay unsynced and retry, in case the switch fails.
        hasUnsyncedDocRef.current = true;
        editBaselineRef.current = baseline;
        storeSyncTimerRef.current = setTimeout(() => {
          storeSyncTimerRef.current = null;
          flushEditorToStoreRef.current(null, true);
        }, EDITOR_STORE_SYNC_DEBOUNCE_MS);
        return false;
      }
      lastEmittedContentRef.current = nextDoc;

      if (scheduleSave) scheduleDebouncedSave(effectivePath);
      return true;
    },
    [clearSaveTimers, clearStoreSyncTimer, mountedPathRef, scheduleDebouncedSave, viewRef]
  );
  flushEditorToStoreRef.current = flushEditorToStore;

  const scheduleStoreSync = useCallback(
    (targetPath?: string | null) => {
      clearStoreSyncTimer();
      ensureSaveMaxWaitTimer(targetPath);
      storeSyncTimerRef.current = setTimeout(() => {
        storeSyncTimerRef.current = null;
        flushEditorToStore(targetPath, true);
      }, EDITOR_STORE_SYNC_DEBOUNCE_MS);
    },
    [clearStoreSyncTimer, ensureSaveMaxWaitTimer, flushEditorToStore]
  );

  const flushAndSaveNow = useCallback(
    (opts: FlushAndSaveOptions = {}): Promise<boolean> => {
      const { targetPath, blurWidget = false, save = true, fallbackToActivePath = true } = opts;
      if (blurWidget) blurActiveWidgetRef.current?.();
      const effectivePath =
        targetPath ?? mountedPathRef.current ?? (fallbackToActivePath ? useVaultStore.getState().activePath : null);
      clearStoreSyncTimer();
      clearSaveTimers();
      if (effectivePath && hasUnsyncedDocRef.current) flushEditorToStore(effectivePath, false);
      return !save || !effectivePath ? Promise.resolve(true) : flushSurgicalSave(effectivePath);
    },
    [clearSaveTimers, clearStoreSyncTimer, flushEditorToStore, mountedPathRef]
  );

  const markLocalEdit = useCallback((targetPath: string) => {
    if (!hasUnsyncedDocRef.current || editBaselineRef.current === null) {
      const storeNow = useVaultStore.getState();
      const tabNow = storeNow.activePath === targetPath ? storeNow : storeNow.tabDocs[targetPath];
      editBaselineRef.current = {
        sha256: tabNow?.sha256 ?? storeNow.sha256 ?? '',
        savedContent: tabNow?.savedContent ?? lastEmittedContentRef.current ?? storeNow.savedContent ?? '',
      };
    }
    hasUnsyncedDocRef.current = true;
  }, []);

  const syncExternalContentIntoView = useCallback(
    (view: EditorView, externalContent: string) => {
      clearStoreSyncTimer();
      hasUnsyncedDocRef.current = false;
      editBaselineRef.current = null;
      lastEmittedContentRef.current = externalContent;

      if (externalContent === serializeStateWithLineEndings(view.state, serializedDocCacheRef)) {
        onExternalContentSyncedRef.current?.(view, false);
        return;
      }

      const extracted = extractLineEndings(externalContent);
      const change = computeMinimalChange(view.state.doc.toString(), normalizeLineEndingsToLf(externalContent));

      if (change) {
        const metricsCache = scrollerMetricsCacheRef.current;
        const metrics = metricsCache
          ? metricsCache.get(view)
          : { topInset: 60, docOffset: 60, hasLayout: view.scrollDOM.clientHeight > 0 };
        const anchor = captureScrollAnchor(view, metrics);
        syncingFromStoreRef.current = true;
        try {
          const tr = view.state.update({
            changes: change,
            effects: setLineEndingsEffect.of(extracted),
            annotations: Transaction.addToHistory.of(false),
          });
          const mappedPos = tr.changes.mapPos(anchor.pos, 1);
          view.dispatch(tr);
          cancelPendingScrollRestore();
          pendingScrollRestoreCancelRef.current = scheduleRestoreScrollAnchor(
            view,
            anchor,
            mappedPos,
            () => (viewRef.current === view && scrollerMetricsCacheRef.current ? scrollerMetricsCacheRef.current.get(view) : metrics),
            (appliedScrollTop) => {
              if (viewRef.current === view) lastProgrammaticScrollTopRef.current = appliedScrollTop;
            }
          );
        } finally {
          syncingFromStoreRef.current = false;
        }
      } else {
        const curEndings = getLineEndingsState(view.state);
        const endingsChanged =
          curEndings.isUniformLf !== extracted.isUniformLf ||
          curEndings.defaultEnding !== extracted.defaultEnding ||
          (!extracted.isUniformLf &&
            (curEndings.endings.length !== extracted.endings.length ||
              curEndings.endings.some((e, i) => e !== extracted.endings[i])));
        if (endingsChanged) {
          syncingFromStoreRef.current = true;
          try {
            view.dispatch({ effects: setLineEndingsEffect.of(extracted), annotations: Transaction.addToHistory.of(false) });
          } finally {
            syncingFromStoreRef.current = false;
          }
        }
      }

      serializedDocCacheRef.current = {
        doc: view.state.doc,
        lineEndings: getLineEndingsState(view.state),
        text: externalContent,
      };
      onExternalContentSyncedRef.current?.(view, true);
    },
    [cancelPendingScrollRestore, clearStoreSyncTimer, lastProgrammaticScrollTopRef, scrollerMetricsCacheRef, viewRef]
  );

  const subscribeExternalStoreContent = useCallback(
    (mountedPath: string) =>
      useVaultStore.subscribe((nextState, prevState) => {
        const currentTargetPath = mountedPathRef.current ?? mountedPath;
        if (
          nextState.activePath !== currentTargetPath ||
          nextState.content === prevState.content ||
          nextState.content === lastEmittedContentRef.current
        ) {
          return;
        }
        const currentView = viewRef.current;
        if (!currentView) return;
        const explicitConflictReload =
          prevState.externalConflict !== null && nextState.externalConflict === null && !nextState.isDirty;
        if (hasUnsyncedDocRef.current && !explicitConflictReload) {
          const currentSerialized = serializeStateWithLineEndings(currentView.state, serializedDocCacheRef);
          if (currentSerialized !== lastEmittedContentRef.current && nextState.content !== currentSerialized) {
            const capturedBaseline = editBaselineRef.current;
            const restoredSaved =
              capturedBaseline?.savedContent ??
              (prevState.isDirty ? prevState.savedContent : lastEmittedContentRef.current) ??
              prevState.savedContent;
            const restoredSha = capturedBaseline?.sha256 ?? prevState.sha256;

            clearStoreSyncTimer();
            clearSaveTimers();
            hasUnsyncedDocRef.current = false;
            editBaselineRef.current = null;
            lastEmittedContentRef.current = currentSerialized;

            recordExternalEditConflict(currentTargetPath, currentSerialized, nextState.content, restoredSaved, restoredSha, true);
            return;
          }
        }
        syncExternalContentIntoView(currentView, nextState.content);
      }),
    [clearSaveTimers, clearStoreSyncTimer, mountedPathRef, syncExternalContentIntoView, viewRef]
  );

  const resetDocSyncState = useCallback(
    (initialContent: string, initialState?: EditorState) => {
      cancelPendingScrollRestore();
      hasUnsyncedDocRef.current = false;
      editBaselineRef.current = null;
      lastEmittedContentRef.current = initialContent;
      if (initialState) {
        serializedDocCacheRef.current = {
          doc: initialState.doc,
          lineEndings: getLineEndingsState(initialState),
          text: initialContent,
        };
      }
    },
    [cancelPendingScrollRestore]
  );

  const clearDocSyncState = useCallback(() => {
    cancelPendingScrollRestore();
    lastEmittedContentRef.current = null;
    serializedDocCacheRef.current = null;
    editBaselineRef.current = null;
    hasUnsyncedDocRef.current = false;
  }, [cancelPendingScrollRestore]);

  useEffect(() => cancelPendingScrollRestore, [cancelPendingScrollRestore]);

  // Window lifecycle hooks (blur, visibilitychange, pagehide, beforeunload)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onBlur = () => void flushAndSaveNow({ blurWidget: false });
    const onHide = () => void flushAndSaveNow({ blurWidget: blurWidgetOnWindowHide });
    const onVisChange = () => {
      if (document.hidden) onHide();
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisChange);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('beforeunload', onHide);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisChange);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('beforeunload', onHide);
    };
  }, [flushAndSaveNow, blurWidgetOnWindowHide]);

  // Pre-AI flush hook
  useEffect(() => {
    const register = useVaultStore.getState().registerPreAiFlush;
    if (typeof register !== 'function') return;
    return register(preAiFlushId, async () => {
      if (verifySerializedOnPreAi) {
        clearStoreSyncTimer();
        clearSaveTimers();
        const view = viewRef.current;
        const effectivePath = mountedPathRef.current;
        if (!view || !effectivePath) {
          hasUnsyncedDocRef.current = false;
          return;
        }
        if (hasUnsyncedDocRef.current) {
          flushEditorToStore(effectivePath, false);
        } else {
          const nextDoc = serializeStateWithLineEndings(view.state, serializedDocCacheRef);
          const store = useVaultStore.getState();
          const storeDoc = store.activePath === effectivePath ? store.content : store.tabDocs[effectivePath]?.content;
          if (nextDoc !== lastEmittedContentRef.current || storeDoc !== nextDoc) {
            lastEmittedContentRef.current = nextDoc;
            store.updateTabContent(effectivePath, nextDoc);
          }
        }
        await flushSurgicalSave(effectivePath);
        return;
      }
      await flushAndSaveNow({ blurWidget: blurWidgetOnWindowHide, save: true });
    });
  }, [preAiFlushId, verifySerializedOnPreAi, blurWidgetOnWindowHide, clearSaveTimers, clearStoreSyncTimer, flushEditorToStore, flushAndSaveNow, mountedPathRef, viewRef]);

  // Store before-flush hook
  useEffect(() => {
    const register = useVaultStore.getState().registerBeforeFlushHook;
    if (typeof register !== 'function') return;
    return register((requestedPath) => {
      const targetPath = mountedPathRef.current ?? useVaultStore.getState().activePath;
      if (!targetPath || (requestedPath && requestedPath !== targetPath)) return;
      void flushAndSaveNow({ targetPath, blurWidget: blurWidgetOnWindowHide, save: false });
    });
  }, [blurWidgetOnWindowHide, flushAndSaveNow, mountedPathRef]);

  return {
    syncingFromStoreRef,
    lastEmittedContentRef,
    serializedDocCacheRef,
    editBaselineRef,
    hasUnsyncedDocRef,
    clearStoreSyncTimer,
    clearSaveTimers,
    flushEditorToStore,
    scheduleStoreSync,
    flushAndSaveNow,
    markLocalEdit,
    syncExternalContentIntoView,
    subscribeExternalStoreContent,
    resetDocSyncState,
    clearDocSyncState,
  };
}
