import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Text,
  Transaction,
  type ChangeSet,
  type Extension,
  type Range,
  type TransactionSpec,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  RectangleMarker,
  ViewPlugin,
  drawSelection,
  getDrawSelectionConfig,
  keymap,
  layer,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import '../styles/livePreview.css';
import shadowBridgeCss from '../styles/shadowBridge.css?raw';
import {
  createInlineLivePreviewExtension,
  forceRefreshInlineEffect,
  type LivePreviewImageHit,
  type LivePreviewLinkHit,
  type LivePreviewWikilinkHit,
} from '../editor/livePreview/inlineDecorations';
import {
  blockWidgetsBlocksFacet,
  createBlockWidgetsExtension,
  forceRescanBlocksEffect,
  hasPendingBlockRescan,
} from '../editor/livePreview/blockWidgets';
import {
  createLivePreviewKeymap,
  htmlToCleanMarkdown,
  isLikelyUrl,
} from '../editor/livePreview/commands';
import {
  BubbleToolbar,
  ImagePopover,
  LinkPopover,
  SlashMenu,
  WikilinkSuggestMenu,
  filterSlashItems,
  type WikilinkSuggestItem,
} from '../editor/livePreview/overlays';
import { OutlineToc } from './OutlineToc';
import { OverlayScrollbar } from './OverlayScrollbar';
import {
  InPageFindBar,
  findTextMatches,
  type TextMatchSpan,
} from './InPageFindBar';
import {
  isTauriRuntime,
  readVaultBinaryBase64,
  resolveLocalAssetUrl,
  savePastedMediaToVault,
  type PastedMediaKind,
} from '../services/bridge';
import {
  collectVaultMarkdownCandidates,
  createHeadingSlugger,
  decodeFileUrlToPosixPath,
  isMarkdownFilePath,
  isSafeLocalFileUrl,
  resolveRelativeMarkdownLink,
  resolveWikilinkTarget,
  slugifyHeading,
  stripInlineMarkdownForSlug,
  type ParsedWikilink,
} from '../utils/markdownLink';
import {
  extractDocumentOutline,
  type OutlineHeadingItem,
} from '../utils/outlineParser';
import { notifyAiTypingActivity } from '../utils/aiTypingActivity';
import {
  consumeModeSwitchViewportAnchor,
  getTabEditorViewState,
  markViewportPaneInteracted,
  registerActiveViewportSampler,
  registerBeforeEntryRenameHook,
  registerEntryPathChangedHook,
  setTabEditorViewState,
  useVaultStore,
} from '../stores/vaultStore';
import { useAgentStore } from '../stores/agentStore';
import { utf8ByteLength } from '../html_blocks/offsetMapper';
import type { HtmlBlockSlice, SurgicalPatchRequest } from '../types';

const HTML_BLOCK_EXCERPT_LIMIT = 8000;

function formatHtmlBlockExcerpt(rawHtml: string): string {
  if (rawHtml.length <= HTML_BLOCK_EXCERPT_LIMIT) {
    return rawHtml;
  }
  return `${rawHtml.slice(0, HTML_BLOCK_EXCERPT_LIMIT)}\n<!-- ... truncated ... -->`;
}

export interface LivePreviewEditorProps {
  colorMode: 'light' | 'dark';
  beforeModeChangeRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  onOpenAiSidebar?: () => void;
}

interface SlashMenuState {
  slashFrom: number;
  slashTo: number;
  query: string;
  anchorRect: DOMRect;
}

interface WikilinkMenuState {
  from: number;
  to: number;
  query: string;
  anchorRect: DOMRect;
  items: WikilinkSuggestItem[];
}

interface LinkPopoverState {
  from: number;
  to: number;
  label: string;
  href: string;
  rect: DOMRect;
}

interface ImagePopoverState {
  from: number;
  to: number;
  alt: string;
  src: string;
  resolvedSrc: string;
  rect: DOMRect;
}

interface FindHighlightPayload {
  matches: TextMatchSpan[];
  activeIndex: number;
}

const setLineFlashEffect = StateEffect.define<number | null>();

const lineFlashField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    let next = decos.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setLineFlashEffect)) {
        if (effect.value === null) {
          next = Decoration.none;
        } else {
          const clamped = Math.max(1, Math.min(tr.state.doc.lines, effect.value));
          const line = tr.state.doc.line(clamped);
          next = Decoration.set([
            Decoration.line({ class: 'beread-line-flash' }).range(line.from),
          ]);
        }
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const setFindHighlightEffect = StateEffect.define<FindHighlightPayload | null>();

const FIND_MATCH_MARK = Decoration.mark({
  class: 'beread-reading-find-mark',
});
const FIND_ACTIVE_MATCH_MARK = Decoration.mark({
  class: 'beread-reading-find-mark is-current',
});

const findHighlightStateField = StateField.define<FindHighlightPayload | null>({
  create() {
    return null;
  },
  update(value, tr) {
    let next = value;
    let hasEffect = false;
    for (const effect of tr.effects) {
      if (effect.is(setFindHighlightEffect)) {
        next = effect.value;
        hasEffect = true;
      }
    }
    if (!hasEffect && tr.docChanged) {
      // Wait for React's findMatches recomputation to dispatch fresh offsets
      next = null;
    }
    return next;
  },
});

function buildVisibleFindDecorations(
  view: EditorView,
  payload: FindHighlightPayload | null
): DecorationSet {
  if (!payload || payload.matches.length === 0) {
    return Decoration.none;
  }
  const visibleRanges = view.visibleRanges;
  if (visibleRanges.length === 0) {
    return Decoration.none;
  }
  const docLen = view.state.doc.length;
  const { matches, activeIndex } = payload;
  const ranges: Range<Decoration>[] = [];

  for (let r = 0; r < visibleRanges.length; r += 1) {
    const visFrom = visibleRanges[r].from;
    const visTo = visibleRanges[r].to;
    let lo = 0;
    let hi = matches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (matches[mid].to <= visFrom) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    for (let i = lo; i < matches.length; i += 1) {
      const m = matches[i];
      if (m.from >= visTo) break;
      if (m.from >= 0 && m.to <= docLen && m.from < m.to) {
        ranges.push(
          (i === activeIndex ? FIND_ACTIVE_MATCH_MARK : FIND_MATCH_MARK).range(
            m.from,
            m.to
          )
        );
      }
    }
  }

  return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
}

const findHighlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildVisibleFindDecorations(
        view,
        view.state.field(findHighlightStateField, false) ?? null
      );
    }

    update(update: ViewUpdate) {
      const hasFindEffect = update.transactions.some((tr) =>
        tr.effects.some((e) => e.is(setFindHighlightEffect))
      );
      if (hasFindEffect) {
        this.decorations = buildVisibleFindDecorations(
          update.view,
          update.state.field(findHighlightStateField, false) ?? null
        );
        return;
      }
      if (update.docChanged) {
        this.decorations = this.decorations.map(update.changes);
        return;
      }
      if (update.viewportChanged) {
        this.decorations = buildVisibleFindDecorations(
          update.view,
          update.state.field(findHighlightStateField, false) ?? null
        );
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

const findHighlightExtension: Extension = [
  findHighlightStateField,
  findHighlightPlugin,
];

const WIKILINK_SUGGEST_LIMIT = 12;
const LINE_FLASH_DURATION_MS = 1600;
const ACTIVE_LINE_THROTTLE_MS = 110;

function buildWikilinkSuggestItems(
  view: EditorView,
  query: string
): WikilinkSuggestItem[] {
  const state = useVaultStore.getState();
  const hashIdx = query.indexOf('#');

  if (hashIdx === -1) {
    const q = query.trim().toLowerCase();
    const candidates = collectVaultMarkdownCandidates(
      state.tree,
      state.vaultPath
    );
    const filtered = q
      ? candidates.filter(
          (cand) =>
            cand.displayTitle.toLowerCase().includes(q) ||
            cand.relPath.toLowerCase().includes(q)
        )
      : candidates;

    return filtered.slice(0, WIKILINK_SUGGEST_LIMIT).map((cand) => {
      const lastSlash = cand.relPath.lastIndexOf('/');
      const folder = lastSlash > 0 ? cand.relPath.slice(0, lastSlash) : undefined;
      return {
        id: `note:${cand.path}`,
        title: cand.displayTitle,
        subtitle: folder,
        insertText: `[[${cand.name}]]`,
      };
    });
  }

  const targetPart = query.slice(0, hashIdx).trim();
  const headingQuery = query.slice(hashIdx + 1).trim().toLowerCase();

  let headings: OutlineHeadingItem[] = [];
  if (!targetPart) {
    headings = extractDocumentOutline(view.state.doc.toString());
  } else {
    const resolved = resolveWikilinkTarget(
      targetPart,
      '',
      state.tree,
      state.activePath ?? '',
      state.vaultPath
    );
    if (resolved.exists && resolved.path) {
      if (resolved.path === state.activePath) {
        headings = extractDocumentOutline(view.state.doc.toString());
      } else {
        const tab = state.tabDocs[resolved.path];
        if (tab?.loaded) {
          headings = extractDocumentOutline(tab.content);
        }
      }
    }
  }

  const filteredHeadings = headingQuery
    ? headings.filter((h) => h.text.toLowerCase().includes(headingQuery))
    : headings;

  return filteredHeadings.slice(0, WIKILINK_SUGGEST_LIMIT).map((h) => ({
    id: `heading:${targetPart}:${h.line}:${h.id}`,
    title: h.text,
    subtitle: `#H${h.level}`,
    insertText: `[[${targetPart}#${h.text}]]`,
  }));
}

const STORE_SYNC_DEBOUNCE_MS = 150;
const SURGICAL_SAVE_DEBOUNCE_MS = 280;
const SURGICAL_SAVE_MAX_WAIT_MS = 1500;
const FIND_RECOMPUTE_DEBOUNCE_THRESHOLD = 20_000;
const FIND_RECOMPUTE_DEBOUNCE_MS = 100;

export const normalizedCursorLayer: Extension = layer({
  above: true,
  class: 'cm-cursorLayer',
  mount(dom, view) {
    dom.classList.add('beread-cm-normalized-cursor-layer');
    dom.style.animationDuration = `${getDrawSelectionConfig(view.state).cursorBlinkRate}ms`;
  },
  update(update, dom) {
    if (update.transactions.some((tr) => Boolean(tr.selection))) {
      dom.style.animationName =
        dom.style.animationName === 'cm-blink' ? 'cm-blink2' : 'cm-blink';
    }
    const nextRate = getDrawSelectionConfig(update.state).cursorBlinkRate;
    const prevRate = getDrawSelectionConfig(update.startState).cursorBlinkRate;
    const confChange = nextRate !== prevRate;
    if (confChange) {
      dom.style.animationDuration = `${nextRate}ms`;
    }
    return (
      update.docChanged ||
      update.selectionSet ||
      update.geometryChanged ||
      update.viewportChanged ||
      confChange
    );
  },
  markers(view) {
    const { state } = view;
    const conf = getDrawSelectionConfig(state);
    const markers: RectangleMarker[] = [];

    for (const r of state.selection.ranges) {
      const prim = r === state.selection.main;
      if (!r.empty && !conf.drawRangeCursor) {
        continue;
      }
      const className = prim
        ? 'cm-cursor cm-cursor-primary'
        : 'cm-cursor cm-cursor-secondary';
      const cursor = r.empty ? r : EditorSelection.cursor(r.head, r.assoc);
      const pieces = RectangleMarker.forRange(view, className, cursor);
      if (pieces.length === 0) {
        continue;
      }

      let fontSize = 15;
      try {
        const domAt = view.domAtPos(cursor.head);
        const node = domAt.node;
        let lineEl: Element | null = null;
        if (node instanceof Element) {
          lineEl = node.closest('.cm-line');
          if (!lineEl && domAt.offset < node.childNodes.length) {
            const child = node.childNodes[domAt.offset];
            if (child instanceof Element) {
              lineEl =
                child.closest('.cm-line') ?? child.querySelector('.cm-line');
            }
          }
        } else {
          lineEl = node.parentElement?.closest('.cm-line') ?? null;
        }
        if (lineEl && typeof getComputedStyle === 'function') {
          fontSize = parseFloat(getComputedStyle(lineEl).fontSize) || 15;
        }
      } catch {
        fontSize = 15;
      }

      const targetHeight = Math.round(fontSize * 1.28);
      for (const piece of pieces) {
        markers.push(
          new RectangleMarker(
            className,
            piece.left,
            Math.round(piece.top + piece.height / 2 - targetHeight / 2),
            piece.width,
            targetHeight
          )
        );
      }
    }

    return markers;
  },
});

export const FRONTMATTER_HEAD_RE =
  /^(?:\uFEFF)?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const NON_TRIVIAL_HTML_RE =
  /<(?:h[1-6]|strong|b|em|i|del|s|strike|code|pre|a|ul|ol|li|table|thead|tbody|tr|th|td|blockquote|img|hr|mark)\b/i;

export type LineEnding = '\r\n' | '\n' | '\r';

export function extractLineEndings(text: string): {
  endings: LineEnding[];
  defaultEnding: '\r\n' | '\n';
  isUniformLf: boolean;
} {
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
  const defaultEnding: '\r\n' | '\n' =
    crlfCount > 0 && crlfCount >= lfCount ? '\r\n' : '\n';
  const isUniformLf = crlfCount === 0 && crCount === 0;
  return { endings, defaultEnding, isUniformLf };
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
    if (inserted.lines > 1) {
      affectsLines = true;
      return;
    }
    if (fromA < toA) {
      const startLine = prevDoc.lineAt(fromA).number;
      const endLine = prevDoc.lineAt(toA).number;
      if (endLine > startLine) {
        affectsLines = true;
      }
    }
  });
  if (!affectsLines) {
    return prevEndings as LineEnding[];
  }

  const nextEndings: LineEnding[] = [];
  let cursor = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const startLine = prevDoc.lineAt(fromA).number;
    const endLine = prevDoc.lineAt(toA).number;
    const removeStart = Math.max(
      cursor,
      Math.min(prevEndings.length, startLine - 1)
    );
    const removeEnd = Math.max(
      removeStart,
      Math.min(prevEndings.length, endLine - 1)
    );
    for (let i = cursor; i < removeStart; i += 1) {
      nextEndings.push(prevEndings[i]);
    }
    const insertedBreaks = inserted.lines - 1;
    for (let i = 0; i < insertedBreaks; i += 1) {
      nextEndings.push(defaultEnding);
    }
    cursor = removeEnd;
  });
  for (let i = cursor; i < prevEndings.length; i += 1) {
    nextEndings.push(prevEndings[i]);
  }
  return nextEndings;
}

export function serializeDocWithLineEndings(
  doc: Text,
  endings: readonly LineEnding[],
  defaultEnding: '\r\n' | '\n',
  isUniformLf?: boolean
): string {
  if (isUniformLf === true || doc.lines <= 1) {
    return doc.toString();
  }
  const parts: string[] = [];
  for (let ln = 1; ln <= doc.lines; ln += 1) {
    parts.push(doc.line(ln).text);
    if (ln < doc.lines) {
      parts.push(endings[ln - 1] ?? defaultEnding);
    }
  }
  return parts.join('');
}

function createBaseLivePreviewTheme(isDark: boolean) {
  return EditorView.theme(
    {
      '&': {
        height: '100%',
        backgroundColor: 'transparent',
      },
      '.cm-scroller': {
        height: '100%',
        overflowY: 'auto',
        overflowX: 'hidden',
      },
      '&.cm-focused': {
        outline: 'none',
      },
    },
    { dark: isDark }
  );
}

const LIGHT_LP_THEME = createBaseLivePreviewTheme(false);
const DARK_LP_THEME = createBaseLivePreviewTheme(true);

function computeMinimalChange(
  oldText: string,
  newText: string
): { from: number; to: number; insert: string } | null {
  if (oldText === newText) return null;

  const oldLen = oldText.length;
  const newLen = newText.length;
  const minLen = Math.min(oldLen, newLen);

  let prefixLen = 0;
  while (
    prefixLen < minLen &&
    oldText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)
  ) {
    prefixLen += 1;
  }
  if (prefixLen > 0) {
    const prevCode = oldText.charCodeAt(prefixLen - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      prefixLen -= 1;
    }
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    oldText.charCodeAt(oldLen - 1 - suffixLen) ===
      newText.charCodeAt(newLen - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }
  if (suffixLen > 0) {
    const firstSuffixCode = oldText.charCodeAt(oldLen - suffixLen);
    if (firstSuffixCode >= 0xdc00 && firstSuffixCode <= 0xdfff) {
      suffixLen -= 1;
    }
  }

  return {
    from: prefixLen,
    to: oldLen - suffixLen,
    insert: newText.slice(prefixLen, newLen - suffixLen),
  };
}

function findBodyStartAfterFrontmatter(doc: Text): number {
  if (doc.lines < 2) return 0;
  const firstLine = doc.line(1).text;
  if (!/^(?:\uFEFF)?---[ \t]*$/.test(firstLine)) return 0;
  const limit = Math.min(doc.lines, 200);
  let closeLine = -1;
  for (let ln = 2; ln <= limit; ln++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(ln).text)) {
      closeLine = ln;
      break;
    }
  }
  if (closeLine === -1 || closeLine >= doc.lines) {
    return 0;
  }
  for (let ln = closeLine + 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (line.text.trim().length > 0) {
      return line.from;
    }
  }
  return doc.line(closeLine + 1).from;
}

function isPosInsideExcludedBlock(state: EditorState, pos: number): boolean {
  const blocks = state.facet(blockWidgetsBlocksFacet);
  if (blocks.length === 0) {
    return false;
  }
  let lo = 0;
  let hi = blocks.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid].from <= pos) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidateIdx === -1) {
    return false;
  }
  const block = blocks[candidateIdx];
  if (pos > block.to) {
    return false;
  }
  return (
    block.kind === 'code' ||
    block.kind === 'diagram' ||
    block.kind === 'html' ||
    block.kind === 'frontmatter'
  );
}

function isFocusInsideWidget(view: EditorView): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === view.contentDOM) return false;
  if (
    active.closest(
      '.beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-lp-popover, .beread-lp-code-header, .beread-find-bar, .beread-outline-rail'
    )
  ) {
    return true;
  }
  const tag = active.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return false;
}

function isEventInsideInteractiveWidget(
  event: Event,
  view: EditorView
): boolean {
  const target = event.target as HTMLElement | null;
  if (!target || target === view.contentDOM) return false;
  if (
    target.closest(
      'input, textarea, select, .beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-lp-popover'
    )
  ) {
    return true;
  }
  return false;
}

function rectFromCoords(
  coords: { left: number; right: number; top: number; bottom: number }
): DOMRect {
  const width = Math.max(1, coords.right - coords.left);
  const height = Math.max(1, coords.bottom - coords.top);
  if (typeof DOMRect !== 'undefined') {
    return new DOMRect(coords.left, coords.top, width, height);
  }
  return {
    x: coords.left,
    y: coords.top,
    left: coords.left,
    top: coords.top,
    right: coords.right,
    bottom: coords.bottom,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function getSelectionAnchorRect(
  view: EditorView,
  from: number,
  to: number
): DOMRect {
  const startCoords = view.coordsAtPos(from);
  const endCoords = to > from ? view.coordsAtPos(to) : startCoords;
  if (startCoords && endCoords) {
    const left = Math.min(startCoords.left, endCoords.left);
    const right = Math.max(startCoords.right, endCoords.right);
    const top = Math.min(startCoords.top, endCoords.top);
    const bottom = Math.max(startCoords.bottom, endCoords.bottom);
    return rectFromCoords({ left, right, top, bottom });
  }
  if (startCoords) {
    return rectFromCoords(startCoords);
  }
  if (endCoords) {
    return rectFromCoords(endCoords);
  }
  if (typeof window !== 'undefined') {
    const domSel = window.getSelection();
    if (domSel && domSel.rangeCount > 0) {
      const rangeRect = domSel.getRangeAt(0).getBoundingClientRect();
      if (rangeRect.width > 0 || rangeRect.height > 0) {
        return rangeRect;
      }
    }
  }
  return view.dom.getBoundingClientRect();
}

function getHostTopClipOffset(
  host: HTMLElement | null,
  scrollDOM: HTMLElement | null
): number {
  if (!host || !scrollDOM) return 0;
  const hostRect = host.getBoundingClientRect();
  const scrollerRect = scrollDOM.getBoundingClientRect();
  if (hostRect.height <= 0 || scrollerRect.height <= 0) {
    return 0;
  }
  return Math.max(0, hostRect.top - scrollerRect.top);
}

function isAnchorVisibleInView(
  view: EditorView,
  from: number,
  to: number,
  rect: DOMRect
): boolean {
  const scrollerRect = view.scrollDOM.getBoundingClientRect();
  if (scrollerRect.width <= 0 || scrollerRect.height <= 0) {
    return true;
  }
  if (!view.coordsAtPos(from) && (to === from || !view.coordsAtPos(to))) {
    return false;
  }
  const hostRect = view.dom.parentElement?.getBoundingClientRect();
  const hasHostRect =
    hostRect !== undefined && hostRect.width > 0 && hostRect.height > 0;
  const visibleTop = hasHostRect
    ? Math.max(scrollerRect.top, hostRect.top)
    : scrollerRect.top;
  const visibleBottom = hasHostRect
    ? Math.min(scrollerRect.bottom, hostRect.bottom)
    : scrollerRect.bottom;
  const visibleLeft = hasHostRect
    ? Math.max(scrollerRect.left, hostRect.left)
    : scrollerRect.left;
  const visibleRight = hasHostRect
    ? Math.min(scrollerRect.right, hostRect.right)
    : scrollerRect.right;
  if (visibleTop >= visibleBottom || visibleLeft >= visibleRight) {
    return false;
  }
  return (
    rect.bottom > visibleTop &&
    rect.top < visibleBottom &&
    rect.right > visibleLeft &&
    rect.left < visibleRight
  );
}

export function detectMarkdownLinkAtPos(
  doc: Text,
  from: number,
  to: number
): { from: number; to: number; label: string; href: string } | null {
  const line = doc.lineAt(from);
  if (doc.lineAt(to).number !== line.number) return null;
  const text = line.text;
  const len = text.length;

  for (let i = 0; i < len; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text[i] !== '[') continue;

    // Exclude image syntax `![...](...)`
    if (i > 0 && text[i - 1] === '!') {
      let backslashes = 0;
      let k = i - 2;
      while (k >= 0 && text[k] === '\\') {
        backslashes += 1;
        k -= 1;
      }
      if (backslashes % 2 === 0) continue;
    }
    // Exclude wikilinks `[[...]]`
    if (i + 1 < len && text[i + 1] === '[') continue;

    let closeBracket = -1;
    let bracketDepth = 1;
    for (let j = i + 1; j < len; j += 1) {
      if (text[j] === '\\' && j + 1 < len) {
        j += 1;
        continue;
      }
      if (text[j] === '[') {
        bracketDepth += 1;
      } else if (text[j] === ']') {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          closeBracket = j;
          break;
        }
      }
    }
    if (
      closeBracket === -1 ||
      closeBracket + 1 >= len ||
      text[closeBracket + 1] !== '('
    ) {
      continue;
    }

    const openParen = closeBracket + 1;
    let closeParen = -1;
    let parenDepth = 1;
    let inAngle = false;
    let quote: '"' | "'" | null = null;
    for (let j = openParen + 1; j < len; j += 1) {
      const ch = text[j];
      if (ch === '\\' && j + 1 < len) {
        j += 1;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
      } else if (inAngle) {
        if (ch === '>') inAngle = false;
      } else if (ch === '<' && text.slice(openParen + 1, j).trim() === '') {
        inAngle = true;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        parenDepth -= 1;
        if (parenDepth === 0) {
          closeParen = j;
          break;
        }
      }
    }
    if (closeParen === -1) continue;

    const rawInner = text.slice(openParen + 1, closeParen).trim();
    if (!rawInner) continue;

    let href = '';
    if (rawInner.startsWith('<')) {
      const endAngle = rawInner.indexOf('>');
      if (endAngle === -1) continue;
      href = rawInner.slice(1, endAngle).trim();
    } else {
      const wsIdx = rawInner.search(/\s/);
      if (wsIdx === -1) {
        href = rawInner;
      } else {
        const candidateUrl = rawInner.slice(0, wsIdx);
        const rest = rawInner.slice(wsIdx).trim();
        if (/^(?:"[^"]*"|'[^']*')$/.test(rest)) {
          href = candidateUrl;
        } else {
          continue;
        }
      }
    }
    if (!href) continue;

    const mFrom = line.from + i;
    const mTo = line.from + closeParen + 1;
    if (from >= mFrom && to <= mTo) {
      return {
        from: mFrom,
        to: mTo,
        label: text.slice(i + 1, closeBracket),
        href,
      };
    }
    i = closeParen;
  }
  return null;
}

const ANCHOR_SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const ANCHOR_NON_SETEXT_LINE_RE =
  /^(?: {4,}|\t| {0,3}>| {0,3}(?:[-+*]|\d+[.)])[ \t]+| {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$)/;

function extractHeadingAnchorLine(doc: Text, rawFragment: string): number | null {
  let targetSlug = rawFragment.replace(/^#/, '').trim();
  if (!targetSlug) return null;
  try {
    targetSlug = decodeURIComponent(targetSlug);
  } catch {
    // Keep raw fragment if malformed percent-encoding
  }
  const normalizedTarget = targetSlug.toLowerCase();
  const slugifiedTarget = slugifyHeading(targetSlug);
  const slugger = createHeadingSlugger();

  let inFenceChar: '`' | '~' | null = null;
  let inFenceLen = 0;
  let startLine = 1;

  if (doc.lines >= 2 && /^(?:\uFEFF)?---[ \t]*$/.test(doc.line(1).text)) {
    const limit = Math.min(doc.lines, 200);
    for (let ln = 2; ln <= limit; ln++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(ln).text)) {
        startLine = ln + 1;
        break;
      }
    }
  }

  for (let ln = startLine; ln <= doc.lines; ln++) {
    const text = doc.line(ln).text;
    const trimmedStart = text.replace(/^ {0,3}/, '');
    if (inFenceChar === null) {
      const first = trimmedStart[0];
      if (first === '`' || first === '~') {
        let count = 0;
        while (count < trimmedStart.length && trimmedStart[count] === first) {
          count += 1;
        }
        if (count >= 3 && (first !== '`' || !trimmedStart.slice(count).includes('`'))) {
          inFenceChar = first;
          inFenceLen = count;
          continue;
        }
      }
    } else {
      let count = 0;
      while (count < trimmedStart.length && trimmedStart[count] === inFenceChar) {
        count += 1;
      }
      if (count >= inFenceLen && /^[ \t]*$/.test(trimmedStart.slice(count))) {
        inFenceChar = null;
        inFenceLen = 0;
      }
      continue;
    }

    const headingMatch = text.match(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/);
    if (headingMatch) {
      const cleanText = stripInlineMarkdownForSlug(headingMatch[1]);
      if (cleanText) {
        const slug = slugger(cleanText);
        if (
          slug === normalizedTarget ||
          (slugifiedTarget !== '' && slug === slugifiedTarget)
        ) {
          return ln;
        }
      }
      continue;
    }

    if (
      ln < doc.lines &&
      text.trim().length > 0 &&
      !ANCHOR_NON_SETEXT_LINE_RE.test(text) &&
      ANCHOR_SETEXT_UNDERLINE_RE.test(doc.line(ln + 1).text)
    ) {
      const cleanText = stripInlineMarkdownForSlug(text);
      if (cleanText) {
        const slug = slugger(cleanText);
        if (
          slug === normalizedTarget ||
          (slugifiedTarget !== '' && slug === slugifiedTarget)
        ) {
          return ln;
        }
      }
      ln += 1;
    }
  }
  return null;
}

const BLOCK_LEVEL_SLASH_IDS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'code',
  'quote',
  'hr',
  'callout',
  'math',
  'mermaid',
  'task',
  'bullet',
  'ordered',
]);

function isBlockLevelSlashInsert(insert: string, itemId?: string): boolean {
  if (itemId) {
    return BLOCK_LEVEL_SLASH_IDS.has(itemId);
  }
  return (
    /^#{1,6}[ \t]/.test(insert) ||
    insert.startsWith('| ') ||
    insert.startsWith('```') ||
    insert.startsWith('> ') ||
    insert.startsWith('---\n') ||
    insert.startsWith('$$') ||
    /^(?:[-*+] |\d+\. )/.test(insert)
  );
}

function isGfmTableDelimiterLine(
  lineText: string,
  prevLineText: string
): boolean {
  const trimmed = lineText.trim();
  if (!trimmed || !trimmed.includes('-') || !trimmed.includes('|')) {
    return false;
  }
  if (!prevLineText.includes('|')) {
    return false;
  }
  let inner = trimmed;
  if (inner.startsWith('|')) inner = inner.slice(1);
  if (inner.endsWith('|')) inner = inner.slice(0, -1);
  const cells = inner.split('|');
  if (cells.length === 0) return false;
  for (let i = 0; i < cells.length; i += 1) {
    if (!/^:?-+:?$/.test(cells[i].trim())) {
      return false;
    }
  }
  return true;
}

function collectProtectedFindLineRanges(
  doc: Text
): Array<{ from: number; to: number }> {
  const protectedRanges: Array<{ from: number; to: number }> = [];
  let startLine = 1;

  if (doc.lines >= 2 && /^(?:\uFEFF)?---[ \t]*$/.test(doc.line(1).text)) {
    const limit = Math.min(doc.lines, 200);
    for (let ln = 2; ln <= limit; ln += 1) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(ln).text)) {
        const openLine = doc.line(1);
        const closeLine = doc.line(ln);
        protectedRanges.push({ from: openLine.from, to: openLine.to });
        protectedRanges.push({ from: closeLine.from, to: closeLine.to });
        startLine = ln + 1;
        break;
      }
    }
  }

  let inFenceChar: '`' | '~' | null = null;
  let inFenceLen = 0;

  for (let ln = startLine; ln <= doc.lines; ln += 1) {
    const line = doc.line(ln);
    const trimmedStart = line.text.replace(/^ {0,3}/, '');
    if (inFenceChar === null) {
      const first = trimmedStart[0];
      if (first === '`' || first === '~') {
        let count = 0;
        while (count < trimmedStart.length && trimmedStart[count] === first) {
          count += 1;
        }
        if (
          count >= 3 &&
          (first !== '`' || !trimmedStart.slice(count).includes('`'))
        ) {
          inFenceChar = first;
          inFenceLen = count;
          continue;
        }
      }
    } else {
      let count = 0;
      while (
        count < trimmedStart.length &&
        trimmedStart[count] === inFenceChar
      ) {
        count += 1;
      }
      if (count >= inFenceLen && /^[ \t]*$/.test(trimmedStart.slice(count))) {
        inFenceChar = null;
        inFenceLen = 0;
      }
      continue;
    }

    if (
      ln >= 2 &&
      isGfmTableDelimiterLine(line.text, doc.line(ln - 1).text)
    ) {
      protectedRanges.push({ from: line.from, to: line.to });
    }
  }

  return protectedRanges;
}

function filterSafeFindMatches(
  doc: Text,
  matches: TextMatchSpan[]
): TextMatchSpan[] {
  if (matches.length === 0) return matches;
  const protectedRanges = collectProtectedFindLineRanges(doc);
  if (protectedRanges.length === 0) return matches;

  const filtered: TextMatchSpan[] = [];
  let pIdx = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    while (
      pIdx < protectedRanges.length &&
      protectedRanges[pIdx].to <= m.from
    ) {
      pIdx += 1;
    }
    if (
      pIdx < protectedRanges.length &&
      m.from < protectedRanges[pIdx].to &&
      m.to > protectedRanges[pIdx].from
    ) {
      continue;
    }
    filtered.push(m);
  }
  return filtered;
}

const SUPPORTED_MEDIA_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|heic|heif|ico|mp4|mov|webm|m4v|ogv|mp3|wav|m4a|ogg|flac|aac|pdf)$/i;

function isSupportedMediaFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  if (
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime === 'application/pdf'
  ) {
    return true;
  }
  return Boolean(file.name && SUPPORTED_MEDIA_EXT_RE.test(file.name));
}

function getMediaAltFromFile(file: File, kind?: PastedMediaKind): string {
  const name = file.name?.trim();
  const fallback =
    kind === 'pdf'
      ? 'document'
      : kind === 'video'
        ? 'video'
        : kind === 'audio'
          ? 'audio'
          : 'image';
  if (!name) return fallback;
  const stem = name.replace(/\.[^.]+$/, '').trim();
  return stem || fallback;
}

async function flushSurgicalSave(targetPath?: string): Promise<boolean> {
  const state = useVaultStore.getState() as ReturnType<
    typeof useVaultStore.getState
  > & {
    saveDocumentSurgical?: (path?: string) => Promise<boolean>;
    saveActiveDocumentSurgical?: () => Promise<boolean>;
  };
  const resolvedPath = targetPath ?? state.activePath;
  if (!resolvedPath) {
    return true;
  }
  const isTargetDirty =
    state.activePath === resolvedPath
      ? state.isDirty
      : Boolean(state.tabDocs[resolvedPath]?.isDirty);
  if (!isTargetDirty) {
    return true;
  }
  if (typeof state.saveDocumentSurgical === 'function') {
    return state.saveDocumentSurgical(resolvedPath);
  }
  if (
    state.activePath === resolvedPath &&
    typeof state.saveActiveDocumentSurgical === 'function'
  ) {
    return state.saveActiveDocumentSurgical();
  }
  if (state.activePath === resolvedPath) {
    await state.saveActiveDocument();
  }
  return true;
}

const OUTLINE_DEBOUNCE_MS = 300;
const SCROLL_BUBBLE_SETTLE_MS = 120;

function isSameRect(a: DOMRect | null, b: DOMRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

interface CursorLineChannel {
  line: number;
  listeners: Set<(line: number) => void>;
  emit: (line: number) => void;
  subscribe: (listener: (line: number) => void) => () => void;
}

function createCursorLineChannel(initialLine = 1): CursorLineChannel {
  const listeners = new Set<(line: number) => void>();
  const channel: CursorLineChannel = {
    line: initialLine,
    listeners,
    emit(nextLine: number) {
      if (channel.line === nextLine) return;
      channel.line = nextLine;
      for (const listener of listeners) {
        listener(nextLine);
      }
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

interface LivePreviewOutlineHostProps {
  activePath: string | null;
  cursorLineChannel: CursorLineChannel;
  onSelectHeading: (item: OutlineHeadingItem) => void;
}

const LivePreviewOutlineHost = React.memo<LivePreviewOutlineHostProps>(
  ({ activePath, cursorLineChannel, onSelectHeading }) => {
    const storeContent = useVaultStore((s) => s.content);
    const [debouncedContent, setDebouncedContent] = useState(storeContent);
    const [activeLine, setActiveLine] = useState(() => cursorLineChannel.line);
    const lastPathRef = useRef(activePath);

    useEffect(() => {
      setActiveLine(cursorLineChannel.line);
      return cursorLineChannel.subscribe(setActiveLine);
    }, [cursorLineChannel]);

    useEffect(() => {
      if (lastPathRef.current !== activePath) {
        lastPathRef.current = activePath;
        setDebouncedContent(storeContent);
        return;
      }
      const timer = setTimeout(() => {
        setDebouncedContent(storeContent);
      }, OUTLINE_DEBOUNCE_MS);
      return () => clearTimeout(timer);
    }, [activePath, storeContent]);

    return (
      <OutlineToc
        content={debouncedContent}
        activeLine={activeLine}
        hidden={!activePath}
        onSelectHeading={onSelectHeading}
      />
    );
  }
);
LivePreviewOutlineHost.displayName = 'LivePreviewOutlineHost';

const LivePreviewEditorInner: React.FC<LivePreviewEditorProps> = ({
  colorMode,
  beforeModeChangeRef,
  onOpenAiSidebar,
}) => {
  const activePath = useVaultStore((s) => s.activePath);
  const pageWidth = useVaultStore((s) => s.pageWidth);
  const pendingScrollTarget = useVaultStore((s) => s.pendingScrollTarget);
  const inPageFind = useVaultStore((s) => s.inPageFind);
  const openFolderPicker = useVaultStore((s) => s.openFolderPicker);
  const createNote = useVaultStore((s) => s.createNote);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const mountedPathRef = useRef<string | null>(null);
  const themeCompartmentRef = useRef(new Compartment());

  const colorModeRef = useRef<'light' | 'dark'>(colorMode);
  const onOpenAiSidebarRef = useRef(onOpenAiSidebar);
  const syncingFromStoreRef = useRef(false);
  const lastEmittedContentRef = useRef<string | null>(null);
  const lineEndingsRef = useRef<LineEnding[]>([]);
  const defaultLineEndingRef = useRef<'\r\n' | '\n'>('\n');
  const isUniformLfRef = useRef(true);
  const hasUnsyncedDocRef = useRef(false);
  const storeSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveMaxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lineFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeCursorLineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const cursorLineChannelRef = useRef<CursorLineChannel | null>(null);
  if (!cursorLineChannelRef.current) {
    cursorLineChannelRef.current = createCursorLineChannel(1);
  }
  const cursorLineChannel = cursorLineChannelRef.current;
  const overlayRafRef = useRef<number | null>(null);
  const compositionEndRafRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);
  const isPointerDownRef = useRef(false);
  const isScrollingRef = useRef(false);
  const scrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isDocEmpty, setIsDocEmpty] = useState(
    () => useVaultStore.getState().content.length === 0
  );
  const isDocEmptyRef = useRef(isDocEmpty);

  const [bubbleRect, setBubbleRect] = useState<DOMRect | null>(null);
  const [slashMenu, setSlashMenu] = useState<SlashMenuState | null>(null);
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [wikilinkMenu, setWikilinkMenu] = useState<WikilinkMenuState | null>(
    null
  );
  const [wikilinkSelectedIndex, setWikilinkSelectedIndex] = useState(0);
  const [linkPopover, setLinkPopover] = useState<LinkPopoverState | null>(null);
  const [imagePopover, setImagePopover] = useState<ImagePopoverState | null>(
    null
  );

  const [findQuery, setFindQuery] = useState(
    () => useVaultStore.getState().inPageFind.seedQuery || ''
  );
  const [findReplaceText, setFindReplaceText] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findActiveIndex, setFindActiveIndex] = useState(0);
  const [findDocVersion, setFindDocVersion] = useState(0);

  const bubbleRectRef = useRef<DOMRect | null>(null);
  const slashMenuRef = useRef<SlashMenuState | null>(null);
  const slashSelectedIndexRef = useRef(0);
  const dismissedSlashFromRef = useRef<number | null>(null);
  const slashCommittedInClickRef = useRef(false);
  const wikilinkMenuRef = useRef<WikilinkMenuState | null>(null);
  const wikilinkSelectedIndexRef = useRef(0);
  const dismissedWikilinkFromRef = useRef<number | null>(null);
  const linkPopoverRef = useRef<LinkPopoverState | null>(null);
  const imagePopoverRef = useRef<ImagePopoverState | null>(null);
  const activeCursorLineRef = useRef(1);
  const inPageFindOpenRef = useRef(inPageFind.open);
  const lastFindOpenSeqRef = useRef(inPageFind.openSeq);
  const shouldScrollFindMatchRef = useRef(false);
  const findRecomputeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  const clearFindRecomputeTimer = useCallback(() => {
    if (findRecomputeTimerRef.current !== null) {
      clearTimeout(findRecomputeTimerRef.current);
      findRecomputeTimerRef.current = null;
    }
  }, []);

  const scheduleFindDocVersionBump = useCallback(
    (docLength: number) => {
      clearFindRecomputeTimer();
      if (docLength <= FIND_RECOMPUTE_DEBOUNCE_THRESHOLD) {
        setFindDocVersion((v) => v + 1);
        return;
      }
      findRecomputeTimerRef.current = setTimeout(() => {
        findRecomputeTimerRef.current = null;
        if (inPageFindOpenRef.current) {
          setFindDocVersion((v) => v + 1);
        }
      }, FIND_RECOMPUTE_DEBOUNCE_MS);
    },
    [clearFindRecomputeTimer]
  );

  useEffect(() => {
    colorModeRef.current = colorMode;
  }, [colorMode]);

  useEffect(() => {
    onOpenAiSidebarRef.current = onOpenAiSidebar;
  }, [onOpenAiSidebar]);

  useEffect(() => {
    inPageFindOpenRef.current = inPageFind.open;
    if (!inPageFind.open) {
      clearFindRecomputeTimer();
    }
  }, [inPageFind.open, clearFindRecomputeTimer]);

  useEffect(() => {
    bubbleRectRef.current = bubbleRect;
  }, [bubbleRect]);

  useEffect(() => {
    slashMenuRef.current = slashMenu;
  }, [slashMenu]);

  useEffect(() => {
    slashSelectedIndexRef.current = slashSelectedIndex;
  }, [slashSelectedIndex]);

  useEffect(() => {
    wikilinkMenuRef.current = wikilinkMenu;
  }, [wikilinkMenu]);

  useEffect(() => {
    wikilinkSelectedIndexRef.current = wikilinkSelectedIndex;
  }, [wikilinkSelectedIndex]);

  useEffect(() => {
    linkPopoverRef.current = linkPopover;
  }, [linkPopover]);

  useEffect(() => {
    imagePopoverRef.current = imagePopover;
  }, [imagePopover]);

  const clearStoreSyncTimer = useCallback(() => {
    if (storeSyncTimerRef.current !== null) {
      clearTimeout(storeSyncTimerRef.current);
      storeSyncTimerRef.current = null;
    }
  }, []);

  const clearSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (saveMaxWaitTimerRef.current !== null) {
      clearTimeout(saveMaxWaitTimerRef.current);
      saveMaxWaitTimerRef.current = null;
    }
  }, []);

  const cancelOverlayRaf = useCallback(() => {
    if (overlayRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(overlayRafRef.current);
      }
      overlayRafRef.current = null;
    }
  }, []);

  const cancelCompositionEndRaf = useCallback(() => {
    if (compositionEndRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(compositionEndRafRef.current);
      }
      compositionEndRafRef.current = null;
    }
  }, []);

  const clearBubbleRect = useCallback(() => {
    if (bubbleRectRef.current !== null) {
      bubbleRectRef.current = null;
      setBubbleRect(null);
    }
  }, []);

  const flushEditorToStoreRef = useRef<
    (targetPath: string, scheduleSave?: boolean) => boolean
  >(() => false);

  const ensureSaveMaxWaitTimer = useCallback((targetPath: string) => {
    if (saveMaxWaitTimerRef.current !== null) return;
    saveMaxWaitTimerRef.current = setTimeout(() => {
      saveMaxWaitTimerRef.current = null;
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (hasUnsyncedDocRef.current) {
        flushEditorToStoreRef.current(targetPath, false);
      }
      void flushSurgicalSave(targetPath);
    }, SURGICAL_SAVE_MAX_WAIT_MS);
  }, []);

  const scheduleDebouncedSave = useCallback(
    (targetPath: string) => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (saveMaxWaitTimerRef.current !== null) {
          clearTimeout(saveMaxWaitTimerRef.current);
          saveMaxWaitTimerRef.current = null;
        }
        void flushSurgicalSave(targetPath);
      }, SURGICAL_SAVE_DEBOUNCE_MS);
      ensureSaveMaxWaitTimer(targetPath);
    },
    [ensureSaveMaxWaitTimer]
  );

  const blurActiveEmbeddedWidget = useCallback(() => {
    if (typeof document === 'undefined') return;
    const host = hostRef.current;
    const activeEl = document.activeElement;
    if (
      !host ||
      !(activeEl instanceof HTMLElement) ||
      !host.contains(activeEl)
    ) {
      return;
    }
    if (
      activeEl.closest(
        '.beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block'
      )
    ) {
      const shadowActive = activeEl.shadowRoot?.activeElement;
      if (shadowActive instanceof HTMLElement) {
        shadowActive.blur();
      }
      activeEl.blur();
    }
  }, []);

  const flushEditorToStore = useCallback(
    (targetPath: string, scheduleSave = true): boolean => {
      clearStoreSyncTimer();
      const view = viewRef.current;
      if (!view || !hasUnsyncedDocRef.current) {
        return false;
      }
      hasUnsyncedDocRef.current = false;
      const nextDoc = serializeDocWithLineEndings(
        view.state.doc,
        lineEndingsRef.current,
        defaultLineEndingRef.current,
        isUniformLfRef.current
      );
      lastEmittedContentRef.current = nextDoc;

      const store = useVaultStore.getState();
      if (store.activePath === targetPath) {
        store.updateContentFromEditor(nextDoc);
      } else if (typeof store.updateTabContent === 'function') {
        store.updateTabContent(targetPath, nextDoc);
      }

      if (scheduleSave) {
        scheduleDebouncedSave(targetPath);
      }
      return true;
    },
    [clearStoreSyncTimer, scheduleDebouncedSave]
  );
  flushEditorToStoreRef.current = flushEditorToStore;

  const scheduleStoreSync = useCallback(
    (targetPath: string) => {
      clearStoreSyncTimer();
      ensureSaveMaxWaitTimer(targetPath);
      storeSyncTimerRef.current = setTimeout(() => {
        storeSyncTimerRef.current = null;
        flushEditorToStore(targetPath, true);
      }, STORE_SYNC_DEBOUNCE_MS);
    },
    [clearStoreSyncTimer, ensureSaveMaxWaitTimer, flushEditorToStore]
  );

  const syncExternalContentIntoView = useCallback(
    (view: EditorView, externalContent: string) => {
      clearStoreSyncTimer();
      hasUnsyncedDocRef.current = false;

      const extracted = extractLineEndings(externalContent);
      lineEndingsRef.current = extracted.endings;
      defaultLineEndingRef.current = extracted.defaultEnding;
      isUniformLfRef.current = extracted.isUniformLf;
      lastEmittedContentRef.current = externalContent;

      const normalizedNext = externalContent.replace(/\r\n?/g, '\n');
      const currentDoc = view.state.doc.toString();
      const change = computeMinimalChange(currentDoc, normalizedNext);
      if (change) {
        const prevScrollTop = view.scrollDOM.scrollTop;
        syncingFromStoreRef.current = true;
        try {
          view.dispatch({
            changes: change,
            annotations: Transaction.addToHistory.of(false),
          });
          view.scrollDOM.scrollTop = prevScrollTop;
        } finally {
          syncingFromStoreRef.current = false;
        }
      }

      const nextEmpty = view.state.doc.length === 0;
      if (nextEmpty !== isDocEmptyRef.current) {
        isDocEmptyRef.current = nextEmpty;
        setIsDocEmpty(nextEmpty);
      }
    },
    [clearStoreSyncTimer]
  );

  const flushPendingSave = useCallback(async (): Promise<boolean> => {
    blurActiveEmbeddedWidget();
    const targetPath = mountedPathRef.current ?? useVaultStore.getState().activePath;
    clearSaveTimer();
    if (targetPath && hasUnsyncedDocRef.current) {
      flushEditorToStore(targetPath, false);
    }
    return flushSurgicalSave(targetPath ?? undefined);
  }, [blurActiveEmbeddedWidget, clearSaveTimer, flushEditorToStore]);

  useEffect(() => {
    if (!beforeModeChangeRef) return;
    beforeModeChangeRef.current = flushPendingSave;
    return () => {
      if (beforeModeChangeRef.current === flushPendingSave) {
        beforeModeChangeRef.current = null;
      }
    };
  }, [beforeModeChangeRef, flushPendingSave]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const flushNow = (blurWidget: boolean) => {
      const targetPath =
        mountedPathRef.current ?? useVaultStore.getState().activePath;
      if (!targetPath) return;
      if (blurWidget) {
        blurActiveEmbeddedWidget();
      }
      clearSaveTimer();
      if (hasUnsyncedDocRef.current) {
        flushEditorToStore(targetPath, false);
      }
      void flushSurgicalSave(targetPath);
    };
    const handleWindowBlur = () => flushNow(false);
    const handleVisibilityChange = () => {
      if (document.hidden) {
        flushNow(true);
      }
    };
    const handlePageHide = () => flushNow(true);
    const handleBeforeUnload = () => flushNow(true);

    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [blurActiveEmbeddedWidget, clearSaveTimer, flushEditorToStore]);

  useEffect(() => {
    const register = useVaultStore.getState().registerPreAiFlush;
    if (typeof register !== 'function') return;
    return register('live-preview-editor', async () => {
      blurActiveEmbeddedWidget();
      const targetPath = mountedPathRef.current ?? useVaultStore.getState().activePath;
      clearSaveTimer();
      if (targetPath && hasUnsyncedDocRef.current) {
        flushEditorToStore(targetPath, false);
      }
      await flushSurgicalSave(targetPath ?? undefined);
    });
  }, [blurActiveEmbeddedWidget, clearSaveTimer, flushEditorToStore]);

  useEffect(() => {
    const register = useVaultStore.getState().registerBeforeFlushHook;
    if (typeof register !== 'function') return;
    return register((requestedPath) => {
      const targetPath =
        mountedPathRef.current ?? useVaultStore.getState().activePath;
      if (!targetPath) return;
      if (requestedPath && requestedPath !== targetPath) return;
      blurActiveEmbeddedWidget();
      clearSaveTimer();
      if (hasUnsyncedDocRef.current) {
        flushEditorToStore(targetPath, false);
      }
    });
  }, [blurActiveEmbeddedWidget, clearSaveTimer, flushEditorToStore]);

  useEffect(() => {
    const unregisterBeforeRename = registerBeforeEntryRenameHook((matchesPath) => {
      const targetPath = mountedPathRef.current;
      if (!targetPath || !matchesPath(targetPath)) {
        return;
      }
      blurActiveEmbeddedWidget();
      clearStoreSyncTimer();
      clearSaveTimer();
      if (hasUnsyncedDocRef.current) {
        flushEditorToStore(targetPath, false);
      }
    });

    const unregisterPathChanged = registerEntryPathChangedHook((fromPath, toPath) => {
      const currentMounted = mountedPathRef.current;
      if (!currentMounted) return;
      if (currentMounted === fromPath) {
        mountedPathRef.current = toPath;
      } else if (currentMounted.startsWith(`${fromPath}/`)) {
        mountedPathRef.current = `${toPath}${currentMounted.slice(fromPath.length)}`;
      }
    });

    return () => {
      unregisterBeforeRename();
      unregisterPathChanged();
    };
  }, [
    blurActiveEmbeddedWidget,
    clearSaveTimer,
    clearStoreSyncTimer,
    flushEditorToStore,
  ]);

  const closeSlashMenu = useCallback((markDismissed = false) => {
    if (markDismissed && slashMenuRef.current) {
      dismissedSlashFromRef.current = slashMenuRef.current.slashFrom;
    } else if (!markDismissed) {
      dismissedSlashFromRef.current = null;
    }
    slashMenuRef.current = null;
    setSlashMenu(null);
    setSlashSelectedIndex(0);
    slashSelectedIndexRef.current = 0;
  }, []);

  const handleSlashMenuClose = useCallback(() => {
    const committed = slashCommittedInClickRef.current;
    slashCommittedInClickRef.current = false;
    closeSlashMenu(!committed);
  }, [closeSlashMenu]);

  const closeWikilinkMenu = useCallback((markDismissed = false) => {
    if (markDismissed && wikilinkMenuRef.current) {
      dismissedWikilinkFromRef.current = wikilinkMenuRef.current.from;
    }
    wikilinkMenuRef.current = null;
    setWikilinkMenu(null);
    setWikilinkSelectedIndex(0);
    wikilinkSelectedIndexRef.current = 0;
  }, []);

  const clearLineFlashTimer = useCallback(() => {
    if (lineFlashTimerRef.current !== null) {
      clearTimeout(lineFlashTimerRef.current);
      lineFlashTimerRef.current = null;
    }
  }, []);

  const clearActiveCursorLineTimer = useCallback(() => {
    if (activeCursorLineTimerRef.current !== null) {
      clearTimeout(activeCursorLineTimerRef.current);
      activeCursorLineTimerRef.current = null;
    }
  }, []);

  const scheduleActiveCursorLine = useCallback(
    (lineNumber: number) => {
      if (lineNumber === activeCursorLineRef.current) return;
      activeCursorLineRef.current = lineNumber;
      if (activeCursorLineTimerRef.current !== null) {
        clearTimeout(activeCursorLineTimerRef.current);
      }
      activeCursorLineTimerRef.current = setTimeout(() => {
        activeCursorLineTimerRef.current = null;
        cursorLineChannel.emit(activeCursorLineRef.current);
      }, ACTIVE_LINE_THROTTLE_MS);
    },
    [cursorLineChannel]
  );

  const applyWikilinkSuggestion = useCallback(
    (view: EditorView, index: number): boolean => {
      const current = wikilinkMenuRef.current;
      if (!current || current.items.length === 0) return false;
      const safeIdx =
        ((index % current.items.length) + current.items.length) %
        current.items.length;
      const item = current.items[safeIdx];
      if (!item) return false;

      const doc = view.state.doc;
      const from = Math.max(0, Math.min(doc.length, current.from));
      let to = Math.max(from, Math.min(doc.length, current.to));
      if (to + 2 <= doc.length && doc.sliceString(to, to + 2) === ']]') {
        to += 2;
      }

      view.dispatch({
        changes: { from, to, insert: item.insertText },
        selection: EditorSelection.cursor(from + item.insertText.length),
        scrollIntoView: true,
        userEvent: 'input.complete',
      });
      closeWikilinkMenu();
      view.focus();
      return true;
    },
    [closeWikilinkMenu]
  );

  const handleNavigateWikilink = useCallback(
    async (wikilink: ParsedWikilink, options?: { newTab?: boolean }) => {
      const state = useVaultStore.getState();
      const resolved = resolveWikilinkTarget(
        wikilink.target,
        wikilink.heading,
        state.tree,
        state.activePath ?? '',
        state.vaultPath
      );

      if (resolved.exists && resolved.path) {
        const targetOpts: { headingSlug?: string; newTab?: boolean } = {};
        if (resolved.headingSlug) {
          targetOpts.headingSlug = resolved.headingSlug;
        }
        if (options?.newTab) {
          targetOpts.newTab = true;
        }
        await state.openFileAtTarget(
          resolved.path,
          Object.keys(targetOpts).length > 0 ? targetOpts : undefined
        );
        return;
      }

      if (!resolved.exists && resolved.suggestedCreateRelPath) {
        if (options?.newTab) {
          await state.createNote(resolved.suggestedCreateRelPath, { newTab: true });
        } else {
          await state.createNote(resolved.suggestedCreateRelPath);
        }
        if (wikilink.heading) {
          useVaultStore
            .getState()
            .notifyStatus(`已新建笔记：${resolved.suggestedCreateRelPath}`);
        }
      }
    },
    []
  );

  const jumpToLineInView = useCallback(
    (lineNumber: number) => {
      const view = viewRef.current;
      if (!view) return;
      const clampedLine = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
      const line = view.state.doc.line(clampedLine);
      const clipTop = getHostTopClipOffset(hostRef.current, view.scrollDOM);
      view.dispatch({
        selection: EditorSelection.cursor(line.to),
        effects: EditorView.scrollIntoView(line.from, {
          y: 'start',
          yMargin: clipTop > 0 ? 18 : 72,
        }),
      });
      clearActiveCursorLineTimer();
      activeCursorLineRef.current = clampedLine;
      cursorLineChannel.emit(clampedLine);
      view.focus();
    },
    [clearActiveCursorLineTimer, cursorLineChannel]
  );

  const handleOpenLink = useCallback(
    (rawHref: string, options?: { newTab?: boolean }) => {
      const trimmed = rawHref.trim();
      if (!trimmed) return;

      if (trimmed.startsWith('#')) {
        const view = viewRef.current;
        if (!view) return;
        const targetLine = extractHeadingAnchorLine(view.state.doc, trimmed);
        if (targetLine !== null) {
          const line = view.state.doc.line(targetLine);
          const clipTop = getHostTopClipOffset(hostRef.current, view.scrollDOM);
          view.dispatch({
            selection: EditorSelection.cursor(line.to),
            effects: EditorView.scrollIntoView(line.from, {
              y: 'start',
              yMargin: clipTop > 0 ? 18 : 72,
            }),
          });
          view.focus();
        }
        return;
      }

      if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
        if (isTauriRuntime()) {
          void import('@tauri-apps/plugin-opener')
            .then(({ openUrl }) => openUrl(trimmed))
            .catch(() => {
              if (typeof window !== 'undefined') {
                window.open(trimmed, '_blank', 'noopener,noreferrer');
              }
            });
        } else if (typeof window !== 'undefined') {
          window.open(trimmed, '_blank', 'noopener,noreferrer');
        }
        return;
      }

      if (isSafeLocalFileUrl(trimmed)) {
        const decodedPath = decodeFileUrlToPosixPath(trimmed);
        if (!decodedPath) return;
        const { selectFile, openFileAtTarget, revealInFinder, notifyStatus } =
          useVaultStore.getState();
        if (isMarkdownFilePath(decodedPath)) {
          const hashIdx = trimmed.indexOf('#');
          const rawHash = hashIdx !== -1 ? trimmed.slice(hashIdx + 1) : '';
          let decodedHash = rawHash;
          try {
            decodedHash = decodeURIComponent(rawHash);
          } catch {
            decodedHash = rawHash;
          }
          const headingSlug = decodedHash ? slugifyHeading(decodedHash) : '';
          if (headingSlug) {
            void openFileAtTarget(decodedPath, {
              headingSlug,
              ...(options?.newTab ? { newTab: true } : {}),
            });
          } else if (options?.newTab) {
            void selectFile(decodedPath, { newTab: true });
          } else {
            void selectFile(decodedPath);
          }
        } else {
          const fileName = decodedPath.split('/').pop() ?? decodedPath;
          void revealInFinder(decodedPath).catch(() => {
            notifyStatus(`无法在 Finder 中定位：${fileName}`);
          });
        }
        return;
      }

      const { activePath: currentFile, vaultPath, selectFile, openFileAtTarget } =
        useVaultStore.getState();
      if (
        !currentFile ||
        trimmed.startsWith('//') ||
        /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)
      ) {
        return;
      }

      const pathOnly = trimmed.split('#')[0].split('?')[0];
      if (!/\.(md|markdown|mdx)$/i.test(pathOnly)) {
        return;
      }

      const resolved = resolveRelativeMarkdownLink(
        trimmed,
        currentFile,
        vaultPath
      );
      if (resolved) {
        const hashIdx = trimmed.indexOf('#');
        const rawHash = hashIdx !== -1 ? trimmed.slice(hashIdx + 1) : '';
        let decodedHash = rawHash;
        try {
          decodedHash = decodeURIComponent(rawHash);
        } catch {
          decodedHash = rawHash;
        }
        const headingSlug = decodedHash ? slugifyHeading(decodedHash) : '';
        if (headingSlug) {
          void openFileAtTarget(resolved, {
            headingSlug,
            ...(options?.newTab ? { newTab: true } : {}),
          });
        } else if (options?.newTab) {
          void selectFile(resolved, { newTab: true });
        } else {
          void selectFile(resolved);
        }
      }
    },
    []
  );

  const handleSendSelectionToAi = useCallback((view: EditorView) => {
    const currentPath = useVaultStore.getState().activePath;
    if (!currentPath) return;

    const { from, to } = view.state.selection.main;
    const doc = view.state.doc;
    let selectedText = '';
    let startLine: number;
    let endLine: number;

    if (from < to) {
      selectedText = doc.sliceString(from, to).trim();
      startLine = doc.lineAt(from).number;
      const endPos = to > from && doc.lineAt(to).from === to ? to - 1 : to;
      endLine = doc.lineAt(endPos).number;
    } else {
      const line = doc.lineAt(from);
      selectedText = line.text.trim();
      startLine = line.number;
      endLine = line.number;
    }

    if (!selectedText) return;

    const fileName = currentPath.split('/').pop() ?? currentPath;
    const cursorLine = doc.lineAt(view.state.selection.main.head).number;
    useAgentStore.getState().addContextChip({
      id: `selection:${currentPath}:${startLine}-${endLine}:${Date.now()}`,
      kind: 'selection',
      label:
        startLine === endLine
          ? `${fileName} L${startLine}`
          : `${fileName} L${startLine}-${endLine}`,
      path: currentPath,
      startLine,
      endLine,
      cursorLine,
      excerpt: selectedText.slice(0, 800),
    });

    if (onOpenAiSidebarRef.current) {
      onOpenAiSidebarRef.current();
    } else {
      useAgentStore.getState().openAssistant();
    }
  }, []);

  const handleAskAiForHtmlBlock = useCallback(
    (slice: HtmlBlockSlice, focusedNodeText?: string | null) => {
      const currentPath = useVaultStore.getState().activePath;
      if (!currentPath) return;

      const fileName = currentPath.split('/').pop() ?? currentPath;
      useAgentStore.getState().addContextChip({
        id: `html_block:${currentPath}:${slice.startLine}-${slice.endLine}:${slice.blockId}`,
        kind: 'html_block',
        label: `${fileName} L${slice.startLine}-${slice.endLine}`,
        path: currentPath,
        startLine: slice.startLine,
        endLine: slice.endLine,
        excerpt: formatHtmlBlockExcerpt(slice.rawHtml),
        rawHtmlByteLen: utf8ByteLength(slice.rawHtml),
        ...(focusedNodeText ? { focusedNodeText } : {}),
      });

      if (onOpenAiSidebarRef.current) {
        onOpenAiSidebarRef.current();
      } else {
        useAgentStore.getState().openAssistant();
      }
    },
    []
  );

  const handleOpenLinkPopoverFromSelection = useCallback((view: EditorView) => {
    const { from, to } = view.state.selection.main;
    const existing = detectMarkdownLinkAtPos(view.state.doc, from, to);
    const rect = getSelectionAnchorRect(view, from, to);

    clearBubbleRect();
    setImagePopover(null);
    imagePopoverRef.current = null;
    closeSlashMenu();
    closeWikilinkMenu();

    if (existing) {
      const next: LinkPopoverState = {
        from: existing.from,
        to: existing.to,
        label: existing.label,
        href: existing.href,
        rect,
      };
      linkPopoverRef.current = next;
      setLinkPopover(next);
      return;
    }

    const selected = view.state.doc.sliceString(from, to);
    const next: LinkPopoverState = isLikelyUrl(selected)
      ? { from, to, label: '', href: selected.trim(), rect }
      : { from, to, label: selected, href: '', rect };
    linkPopoverRef.current = next;
    setLinkPopover(next);
  }, [clearBubbleRect, closeSlashMenu, closeWikilinkMenu]);

  const handleCommitHtmlBlockPatch = useCallback(
    async (patch: SurgicalPatchRequest, label: string): Promise<void> => {
      const targetPath =
        mountedPathRef.current ?? useVaultStore.getState().activePath;
      clearStoreSyncTimer();
      clearSaveTimer();

      if (targetPath && hasUnsyncedDocRef.current) {
        flushEditorToStore(targetPath, false);
      }

      if (targetPath) {
        const stateBeforePatch = useVaultStore.getState();
        const isTargetDirty =
          stateBeforePatch.activePath === targetPath
            ? stateBeforePatch.isDirty
            : Boolean(stateBeforePatch.tabDocs[targetPath]?.isDirty);
        if (isTargetDirty) {
          const ok = await flushSurgicalSave(targetPath);
          if (!ok) {
            throw new Error('PENDING_SAVE_FAILED');
          }
        }
      }

      await useVaultStore.getState().applyHtmlBlockPatch(patch, label);

      const updatedState = useVaultStore.getState();
      const updatedContent =
        targetPath && updatedState.activePath !== targetPath
          ? updatedState.tabDocs[targetPath]?.content
          : updatedState.content;
      const view = viewRef.current;
      if (!view || typeof updatedContent !== 'string') return;
      if (targetPath && mountedPathRef.current !== targetPath) return;

      syncExternalContentIntoView(view, updatedContent);
    },
    [
      clearSaveTimer,
      clearStoreSyncTimer,
      flushEditorToStore,
      syncExternalContentIntoView,
    ]
  );

  const syncOverlaysFromView = useCallback(
    (view: EditorView) => {
      if (view.composing || isComposingRef.current) {
        cancelOverlayRaf();
        return;
      }

      const sel = view.state.selection.main;

      // 1. Collapsed selection: fast path for ordinary typing without '/' or '[['
      if (sel.empty) {
        const line = view.state.doc.lineAt(sel.head);
        const col = sel.head - line.from;
        const hasSlashBeforeCursor =
          col > 0 && line.text.lastIndexOf('/', col - 1) !== -1;
        const hasWikilinkBeforeCursor =
          col >= 2 && line.text.lastIndexOf('[[', col - 2) !== -1;
        if (!hasSlashBeforeCursor && !hasWikilinkBeforeCursor) {
          dismissedSlashFromRef.current = null;
          dismissedWikilinkFromRef.current = null;
          if (
            !bubbleRectRef.current &&
            !slashMenuRef.current &&
            !wikilinkMenuRef.current
          ) {
            if (overlayRafRef.current !== null) {
              cancelOverlayRaf();
            }
            return;
          }
          cancelOverlayRaf();
          if (slashMenuRef.current) {
            closeSlashMenu();
          }
          if (wikilinkMenuRef.current) {
            closeWikilinkMenu();
          }
          clearBubbleRect();
          return;
        }
        const beforeCursor = line.text.slice(0, col);

        if (
          !linkPopoverRef.current &&
          !imagePopoverRef.current &&
          !isFocusInsideWidget(view)
        ) {
          // 1a. Wikilink `[[` autocomplete
          if (hasWikilinkBeforeCursor) {
            const wikilinkMatch = beforeCursor.match(/\[\[([^\[\]|\r\n]*)$/);
            const isEscapedWikilink =
              wikilinkMatch !== null &&
              wikilinkMatch.index !== undefined &&
              wikilinkMatch.index > 0 &&
              beforeCursor.charCodeAt(wikilinkMatch.index - 1) === 0x5c;
            if (wikilinkMatch && !isEscapedWikilink) {
              const query = wikilinkMatch[1] ?? '';
              const wlFrom = sel.head - wikilinkMatch[0].length;
              const wlTo = sel.head;

              if (
                dismissedWikilinkFromRef.current !== wlFrom &&
                !isPosInsideExcludedBlock(view.state, sel.head)
              ) {
                cancelOverlayRaf();
                const applyWikilink = () => {
                  overlayRafRef.current = null;
                  if (viewRef.current !== view) return;
                  if (view.composing || isComposingRef.current) return;
                  const curSel = view.state.selection.main;
                  if (!curSel.empty || curSel.head !== wlTo) return;
                  const anchorRect = getSelectionAnchorRect(view, wlFrom, wlTo);
                  if (!isAnchorVisibleInView(view, wlFrom, wlTo, anchorRect)) {
                    if (wikilinkMenuRef.current) {
                      closeWikilinkMenu();
                    }
                    clearBubbleRect();
                    return;
                  }
                  const items = buildWikilinkSuggestItems(view, query);
                  const prev = wikilinkMenuRef.current;
                  const queryChanged = !prev || prev.query !== query;
                  const nextMenu: WikilinkMenuState = {
                    from: wlFrom,
                    to: wlTo,
                    query,
                    anchorRect,
                    items,
                  };
                  wikilinkMenuRef.current = nextMenu;
                  setWikilinkMenu(nextMenu);
                  if (queryChanged) {
                    wikilinkSelectedIndexRef.current = 0;
                    setWikilinkSelectedIndex(0);
                  }
                  if (slashMenuRef.current) {
                    closeSlashMenu();
                  }
                  clearBubbleRect();
                };
                if (typeof requestAnimationFrame === 'function') {
                  overlayRafRef.current = requestAnimationFrame(applyWikilink);
                } else {
                  applyWikilink();
                }
                return;
              }
            } else {
              dismissedWikilinkFromRef.current = null;
              if (wikilinkMenuRef.current) {
                closeWikilinkMenu();
              }
            }
          } else {
            dismissedWikilinkFromRef.current = null;
            if (wikilinkMenuRef.current) {
              closeWikilinkMenu();
            }
          }

          // 1b. Slash command menu
          if (hasSlashBeforeCursor) {
            const slashMatch = beforeCursor.match(/(?:^|[ \t])(\/([^\s/]*))$/);
            if (slashMatch) {
              const slashToken = slashMatch[1];
              const query = slashMatch[2] ?? '';
              const slashFrom = sel.head - slashToken.length;
              const slashTo = sel.head;

              if (
                dismissedSlashFromRef.current !== slashFrom &&
                !isPosInsideExcludedBlock(view.state, sel.head)
              ) {
                cancelOverlayRaf();
                const applySlash = () => {
                  overlayRafRef.current = null;
                  if (viewRef.current !== view) return;
                  if (view.composing || isComposingRef.current) return;
                  const curSel = view.state.selection.main;
                  if (!curSel.empty || curSel.head !== slashTo) return;
                  const anchorRect = getSelectionAnchorRect(
                    view,
                    slashFrom,
                    slashTo
                  );
                  if (
                    !isAnchorVisibleInView(view, slashFrom, slashTo, anchorRect)
                  ) {
                    if (slashMenuRef.current) {
                      closeSlashMenu();
                    }
                    clearBubbleRect();
                    return;
                  }
                  const prev = slashMenuRef.current;
                  const queryChanged = !prev || prev.query !== query;
                  const nextSlash: SlashMenuState = {
                    slashFrom,
                    slashTo,
                    query,
                    anchorRect,
                  };
                  slashMenuRef.current = nextSlash;
                  setSlashMenu(nextSlash);
                  if (queryChanged) {
                    slashSelectedIndexRef.current = 0;
                    setSlashSelectedIndex(0);
                  }
                  clearBubbleRect();
                };
                if (typeof requestAnimationFrame === 'function') {
                  overlayRafRef.current = requestAnimationFrame(applySlash);
                } else {
                  applySlash();
                }
                return;
              }
            } else {
              dismissedSlashFromRef.current = null;
            }
          } else {
            dismissedSlashFromRef.current = null;
          }
        }

        cancelOverlayRaf();
        if (slashMenuRef.current) {
          closeSlashMenu();
        }
        if (wikilinkMenuRef.current) {
          closeWikilinkMenu();
        }
        clearBubbleRect();
        return;
      }

      // 2. Non-empty selection -> BubbleToolbar (measured in rAF)
      if (slashMenuRef.current) {
        closeSlashMenu();
      }
      if (wikilinkMenuRef.current) {
        closeWikilinkMenu();
      }

      if (
        !view.hasFocus ||
        isPointerDownRef.current ||
        isScrollingRef.current ||
        linkPopoverRef.current ||
        imagePopoverRef.current ||
        isFocusInsideWidget(view)
      ) {
        cancelOverlayRaf();
        clearBubbleRect();
        return;
      }

      cancelOverlayRaf();
      const selFrom = sel.from;
      const selTo = sel.to;
      const applyBubble = () => {
        overlayRafRef.current = null;
        if (viewRef.current !== view) return;
        if (view.composing || isComposingRef.current) return;
        if (!view.hasFocus || isPointerDownRef.current || isScrollingRef.current) {
          clearBubbleRect();
          return;
        }
        const curSel = view.state.selection.main;
        if (curSel.empty || curSel.from !== selFrom || curSel.to !== selTo) {
          return;
        }
        const rect = getSelectionAnchorRect(view, selFrom, selTo);
        if (!isAnchorVisibleInView(view, selFrom, selTo, rect)) {
          clearBubbleRect();
          return;
        }
        if (!isSameRect(bubbleRectRef.current, rect)) {
          bubbleRectRef.current = rect;
          setBubbleRect(rect);
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        overlayRafRef.current = requestAnimationFrame(applyBubble);
      } else {
        applyBubble();
      }
    },
    [cancelOverlayRaf, clearBubbleRect, closeSlashMenu, closeWikilinkMenu]
  );

  const insertUploadedMedia = useCallback(
    async (view: EditorView, files: File[], insertAt?: number) => {
      const { activePath: currentFile, vaultPath } = useVaultStore.getState();
      if (!currentFile || files.length === 0) return;

      const snippets: string[] = [];
      for (const file of files) {
        try {
          const saved = await savePastedMediaToVault(
            currentFile,
            vaultPath,
            file,
            file.name
          );
          const alt = getMediaAltFromFile(file, saved.mediaKind);
          snippets.push(`![${alt}](${saved.relMarkdownPath})`);
        } catch (err) {
          const reason =
            err instanceof Error
              ? err.message
              : typeof err === 'object' &&
                  err !== null &&
                  'message' in err &&
                  typeof (err as { message?: unknown }).message === 'string'
                ? (err as { message: string }).message
                : String(err);
          useVaultStore
            .getState()
            .notifyStatus(
              `导入媒体失败（${file.name?.trim() || '附件'}）：${reason}`
            );
        }
      }

      if (snippets.length === 0) return;
      if (viewRef.current !== view) return;

      const insertText = snippets.join('\n');
      const docLen = view.state.doc.length;
      const range =
        insertAt !== undefined
          ? {
              from: Math.max(0, Math.min(docLen, insertAt)),
              to: Math.max(0, Math.min(docLen, insertAt)),
            }
          : view.state.selection.main;

      view.dispatch({
        changes: { from: range.from, to: range.to, insert: insertText },
        selection: EditorSelection.cursor(range.from + insertText.length),
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
      view.focus();
    },
    []
  );

  const focusInsertedBlockWidget = useCallback(
    (_kind: 'table', nearPos?: number) => {
      const runFocus = () => {
        const host = hostRef.current;
        const view = viewRef.current;
        if (!host || !view) return;
        const tables = Array.from(
          host.querySelectorAll<HTMLElement>('.beread-lp-table-wrap')
        );
        if (tables.length === 0) return;
        let targetTable = tables[tables.length - 1];
        if (nearPos !== undefined && tables.length > 1) {
          let bestDist = Infinity;
          for (const tbl of tables) {
            try {
              const p = view.posAtDOM(tbl);
              const dist = Math.abs(p - nearPos);
              if (dist < bestDist) {
                bestDist = dist;
                targetTable = tbl;
              }
            } catch {
              // Ignore unmapped DOM nodes
            }
          }
        }
        const firstCell = targetTable.querySelector<HTMLElement>(
          '.beread-lp-table [contenteditable="true"]'
        );
        firstCell?.focus();
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(runFocus);
      } else {
        runFocus();
      }
    },
    []
  );

  const createSlashCommitView = useCallback(
    (
      view: EditorView,
      slashFrom: number,
      itemId?: string,
      onCommitted?: () => void
    ): EditorView => {
      const wrappedDispatch = (...args: unknown[]) => {
        onCommitted?.();
        if (
          args.length !== 1 ||
          !args[0] ||
          typeof args[0] !== 'object' ||
          args[0] instanceof Transaction
        ) {
          return (view.dispatch as (...a: unknown[]) => void)(...args);
        }

        const spec = args[0] as TransactionSpec;
        let nextSpec: TransactionSpec = spec;
        let focusKind: 'table' | null = itemId === 'table' ? 'table' : null;
        let focusPos = slashFrom;

        const rawChanges = spec.changes;
        if (
          rawChanges &&
          !Array.isArray(rawChanges) &&
          typeof rawChanges === 'object' &&
          'from' in rawChanges &&
          typeof rawChanges.from === 'number' &&
          'insert' in rawChanges &&
          typeof rawChanges.insert === 'string'
        ) {
          const insertStr = rawChanges.insert;
          if (!focusKind) {
            if (insertStr.includes('\n| ---') && insertStr.includes('|')) {
              focusKind = 'table';
            }
          }
          if (
            rawChanges.from === slashFrom &&
            isBlockLevelSlashInsert(insertStr, itemId) &&
            !insertStr.startsWith('\n')
          ) {
            const line = view.state.doc.lineAt(slashFrom);
            const textBeforeSlash = view.state.doc.sliceString(
              line.from,
              slashFrom
            );
            if (textBeforeSlash.trim().length > 0) {
              const shiftedSelection =
                spec.selection instanceof EditorSelection
                  ? EditorSelection.create(
                      spec.selection.ranges.map((r) =>
                        EditorSelection.range(r.anchor + 1, r.head + 1)
                      ),
                      spec.selection.mainIndex
                    )
                  : spec.selection &&
                      typeof spec.selection === 'object' &&
                      'anchor' in spec.selection
                    ? {
                        anchor: spec.selection.anchor + 1,
                        ...(spec.selection.head !== undefined
                          ? { head: spec.selection.head + 1 }
                          : {}),
                      }
                    : spec.selection;
              nextSpec = {
                ...spec,
                changes: {
                  ...rawChanges,
                  insert: `\n${insertStr}`,
                },
                ...(shiftedSelection !== undefined
                  ? { selection: shiftedSelection }
                  : {}),
              };
              focusPos = slashFrom + 1;
            }
          }
        }

        view.dispatch(nextSpec);
        if (focusKind) {
          focusInsertedBlockWidget(focusKind, focusPos);
        }
      };

      return new Proxy(view, {
        get(target, prop) {
          if (prop === 'dispatch') {
            return wrappedDispatch;
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
    [focusInsertedBlockWidget]
  );

  // Create/destroy CM6 instance per activePath
  useEffect(() => {
    const host = hostRef.current;
    if (!activePath || !host) return;

    const initialContent = useVaultStore.getState().content;
    const mountedPath = activePath;
    mountedPathRef.current = mountedPath;
    const extracted = extractLineEndings(initialContent);
    lineEndingsRef.current = extracted.endings;
    defaultLineEndingRef.current = extracted.defaultEnding;
    isUniformLfRef.current = extracted.isUniformLf;
    hasUnsyncedDocRef.current = false;
    lastEmittedContentRef.current = initialContent;
    const initialEmpty = initialContent.length === 0;
    isDocEmptyRef.current = initialEmpty;
    setIsDocEmpty(initialEmpty);
    bubbleRectRef.current = null;
    setBubbleRect(null);
    setSlashMenu(null);
    slashMenuRef.current = null;
    dismissedSlashFromRef.current = null;
    setWikilinkMenu(null);
    wikilinkMenuRef.current = null;
    wikilinkSelectedIndexRef.current = 0;
    setWikilinkSelectedIndex(0);
    dismissedWikilinkFromRef.current = null;
    clearActiveCursorLineTimer();
    clearLineFlashTimer();
    activeCursorLineRef.current = 1;
    cursorLineChannel.emit(1);
    setLinkPopover(null);
    linkPopoverRef.current = null;
    setImagePopover(null);
    imagePopoverRef.current = null;

    const resolveAssetUrl = (rawSrc: string): string => {
      const state = useVaultStore.getState();
      return resolveLocalAssetUrl(
        rawSrc,
        state.activePath ?? '',
        state.vaultPath
      );
    };

    const resolveWikilinkAsset = (target: string): string => {
      const cleaned = target.trim();
      if (!cleaned) return '';
      if (/^(https?:\/\/|data:|blob:|asset:|tauri:)/i.test(cleaned)) {
        return cleaned;
      }
      const state = useVaultStore.getState();
      const active = state.activePath ?? '';
      const resolved = resolveWikilinkTarget(
        cleaned,
        '',
        state.tree,
        active,
        state.vaultPath
      );
      if (resolved.exists && resolved.path) {
        return resolveLocalAssetUrl(resolved.path, active, state.vaultPath);
      }
      const normalizedTarget = cleaned.replace(/^\.\//, '').replace(/^\/+/, '');
      const fallbackSrc =
        normalizedTarget.startsWith('assets/') ||
        cleaned.startsWith('/') ||
        cleaned.startsWith('../')
          ? cleaned
          : state.vaultPath
            ? `${state.vaultPath.replace(/\/+$/, '')}/assets/${normalizedTarget}`
            : `assets/${normalizedTarget}`;
      return resolveLocalAssetUrl(fallbackSrc, active, state.vaultPath);
    };

    const readBinaryBase64 = async (
      targetOrPath: string
    ): Promise<{ base64: string; mime: string } | null> => {
      const b64 = await readVaultBinaryBase64(targetOrPath);
      return b64 ? { base64: b64, mime: 'application/pdf' } : null;
    };

    const slashKeymapExtension = Prec.highest(
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            blurActiveEmbeddedWidget();
            if (hasUnsyncedDocRef.current) {
              flushEditorToStore(mountedPathRef.current ?? mountedPath, false);
            }
            return false;
          },
        },
        {
          key: 'ArrowDown',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            const wl = wikilinkMenuRef.current;
            if (wl) {
              if (wl.items.length === 0) return true;
              const next = (wikilinkSelectedIndexRef.current + 1) % wl.items.length;
              wikilinkSelectedIndexRef.current = next;
              setWikilinkSelectedIndex(next);
              return true;
            }
            const current = slashMenuRef.current;
            if (!current) return false;
            const items = filterSlashItems(current.query);
            if (items.length === 0) return true;
            const next = (slashSelectedIndexRef.current + 1) % items.length;
            slashSelectedIndexRef.current = next;
            setSlashSelectedIndex(next);
            return true;
          },
        },
        {
          key: 'ArrowUp',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            const wl = wikilinkMenuRef.current;
            if (wl) {
              if (wl.items.length === 0) return true;
              const next =
                (wikilinkSelectedIndexRef.current - 1 + wl.items.length) %
                wl.items.length;
              wikilinkSelectedIndexRef.current = next;
              setWikilinkSelectedIndex(next);
              return true;
            }
            const current = slashMenuRef.current;
            if (!current) return false;
            const items = filterSlashItems(current.query);
            if (items.length === 0) return true;
            const next =
              (slashSelectedIndexRef.current - 1 + items.length) % items.length;
            slashSelectedIndexRef.current = next;
            setSlashSelectedIndex(next);
            return true;
          },
        },
        {
          key: 'Enter',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            const wl = wikilinkMenuRef.current;
            if (wl) {
              if (wl.items.length === 0) {
                closeWikilinkMenu(true);
                return false;
              }
              return applyWikilinkSuggestion(
                view,
                wikilinkSelectedIndexRef.current
              );
            }
            const current = slashMenuRef.current;
            if (!current) return false;
            const items = filterSlashItems(current.query);
            if (items.length === 0) {
              closeSlashMenu(true);
              return false;
            }
            const idx =
              ((slashSelectedIndexRef.current % items.length) + items.length) %
              items.length;
            const chosen = items[idx];
            if (!chosen) return false;
            const commitView = createSlashCommitView(
              view,
              current.slashFrom,
              chosen.id
            );
            chosen.apply(commitView, current.slashFrom, current.slashTo);
            closeSlashMenu(false);
            return true;
          },
        },
        {
          key: 'Tab',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            const wl = wikilinkMenuRef.current;
            if (!wl || wl.items.length === 0) return false;
            return applyWikilinkSuggestion(
              view,
              wikilinkSelectedIndexRef.current
            );
          },
        },
        {
          key: 'Escape',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            if (wikilinkMenuRef.current) {
              closeWikilinkMenu(true);
              return true;
            }
            if (slashMenuRef.current) {
              closeSlashMenu(true);
              return true;
            }
            if (useVaultStore.getState().inPageFind.open) {
              useVaultStore.getState().closeInPageFind();
              return true;
            }
            return false;
          },
        },
      ])
    );

    const domEventHandlers = EditorView.domEventHandlers({
      mousedown: (event) => {
        if (event.button !== 1) return false;
        const target =
          event.target instanceof Element
            ? event.target
            : event.target instanceof Node
              ? event.target.parentElement
              : null;
        if (target?.closest('.beread-lp-wikilink, [data-lp-link="true"]')) {
          event.preventDefault();
          return true;
        }
        return false;
      },
      auxclick: (event) => {
        if (event.button !== 1) return false;
        const target =
          event.target instanceof Element
            ? event.target
            : event.target instanceof Node
              ? event.target.parentElement
              : null;
        if (!target) return false;

        const wikiEl = target.closest<HTMLElement>('.beread-lp-wikilink');
        if (wikiEl) {
          event.preventDefault();
          clearBubbleRect();
          closeSlashMenu();
          closeWikilinkMenu();
          setLinkPopover(null);
          linkPopoverRef.current = null;
          setImagePopover(null);
          imagePopoverRef.current = null;
          const raw = wikiEl.getAttribute('data-wikilink-raw') ?? '';
          const wikiTarget = wikiEl.getAttribute('data-wikilink-target') ?? '';
          const heading = wikiEl.getAttribute('data-wikilink-heading') ?? '';
          const displayText = wikiEl.textContent ?? wikiTarget;
          void handleNavigateWikilink(
            {
              raw,
              target: wikiTarget,
              heading,
              alias: '',
              displayText,
              isEmbed: wikiEl.classList.contains('is-embed'),
            },
            { newTab: true }
          );
          return true;
        }

        const linkEl = target.closest<HTMLElement>('[data-lp-link="true"]');
        const href = linkEl?.getAttribute('data-lp-href') ?? '';
        if (linkEl && href) {
          event.preventDefault();
          handleOpenLink(href, { newTab: true });
          return true;
        }
        return false;
      },
      keydown: (event, view) => {
        if (
          view.composing ||
          isComposingRef.current ||
          event.isComposing ||
          event.keyCode === 229
        ) {
          return true;
        }
        return false;
      },
      compositionstart: () => {
        cancelCompositionEndRaf();
        isComposingRef.current = true;
        notifyAiTypingActivity();
        cancelOverlayRaf();
        clearBubbleRect();
        return false;
      },
      compositionupdate: () => {
        notifyAiTypingActivity();
        return false;
      },
      compositionend: (_event, view) => {
        isComposingRef.current = false;
        cancelCompositionEndRaf();
        const runPostComposition = () => {
          compositionEndRafRef.current = null;
          if (viewRef.current !== view || view.composing || isComposingRef.current) {
            return;
          }
          if (hasUnsyncedDocRef.current) {
            scheduleStoreSync(mountedPathRef.current ?? mountedPath);
          }
          if (inPageFindOpenRef.current) {
            scheduleFindDocVersionBump(view.state.doc.length);
          }
          const effects: StateEffect<unknown>[] = [
            forceRefreshInlineEffect.of(null),
          ];
          if (hasPendingBlockRescan(view.state)) {
            effects.push(forceRescanBlocksEffect.of(null));
          }
          view.dispatch({ effects });
          syncOverlaysFromView(view);
        };
        if (typeof requestAnimationFrame === 'function') {
          compositionEndRafRef.current = requestAnimationFrame(runPostComposition);
        } else {
          runPostComposition();
        }
        return false;
      },
      blur: () => {
        const targetPath = mountedPathRef.current ?? mountedPath;
        clearSaveTimer();
        if (hasUnsyncedDocRef.current) {
          flushEditorToStore(targetPath, false);
        }
        void flushSurgicalSave(targetPath);
        return false;
      },
      focusout: (event, view) => {
        const nextFocused = event.relatedTarget as Node | null;
        if (nextFocused && view.dom.contains(nextFocused)) {
          return false;
        }
        const targetPath = mountedPathRef.current ?? mountedPath;
        clearSaveTimer();
        if (hasUnsyncedDocRef.current) {
          flushEditorToStore(targetPath, false);
        }
        void flushSurgicalSave(targetPath);
        return false;
      },
      paste: (event, view) => {
        if (isEventInsideInteractiveWidget(event, view)) return false;
        const dt = event.clipboardData;
        if (!dt) return false;

        // 1. Pasted media files (images, video, audio, PDF)
        const mediaFiles: File[] = [];
        if (dt.files && dt.files.length > 0) {
          for (const file of Array.from(dt.files)) {
            if (isSupportedMediaFile(file)) {
              mediaFiles.push(file);
            }
          }
        }
        if (mediaFiles.length === 0 && dt.items) {
          for (const item of Array.from(dt.items)) {
            if (item.kind === 'file') {
              const file = item.getAsFile();
              if (file && isSupportedMediaFile(file)) {
                mediaFiles.push(file);
              }
            }
          }
        }
        if (mediaFiles.length > 0) {
          event.preventDefault();
          void insertUploadedMedia(view, mediaFiles);
          return true;
        }

        // 2. URL over non-empty selection -> [selected](url)
        const plainText = dt.getData('text/plain');
        const sel = view.state.selection.main;
        if (!sel.empty && plainText && isLikelyUrl(plainText)) {
          const selected = view.state.doc.sliceString(sel.from, sel.to);
          const url = plainText.trim();
          const insert = `[${selected}](${url})`;
          event.preventDefault();
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert },
            selection: EditorSelection.cursor(sel.from + insert.length),
            scrollIntoView: true,
            userEvent: 'input.paste',
          });
          return true;
        }

        // 3. Rich HTML -> clean Markdown when non-trivial
        const htmlText = dt.getData('text/html');
        if (htmlText && NON_TRIVIAL_HTML_RE.test(htmlText)) {
          const cleanMd = htmlToCleanMarkdown(htmlText);
          if (cleanMd) {
            event.preventDefault();
            view.dispatch({
              changes: { from: sel.from, to: sel.to, insert: cleanMd },
              selection: EditorSelection.cursor(sel.from + cleanMd.length),
              scrollIntoView: true,
              userEvent: 'input.paste',
            });
            return true;
          }
        }

        return false;
      },
      dragover: (event) => {
        if (event.dataTransfer?.types?.includes('Files')) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          return true;
        }
        return false;
      },
      drop: (event, view) => {
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return false;
        const mediaFiles = Array.from(files).filter(isSupportedMediaFile);
        if (mediaFiles.length === 0) return false;

        event.preventDefault();
        const dropPos =
          view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
          view.state.selection.main.head;
        void insertUploadedMedia(view, mediaFiles, dropPos);
        return true;
      },
    });

    const inlineLivePreviewConfig = {
      resolveAssetUrl,
      resolveWikilinkAsset,
      readBinaryBase64,
      onLinkClick: (hit: LivePreviewLinkHit, event: MouseEvent) => {
        if (event.metaKey || event.ctrlKey) {
          handleOpenLink(
            hit.href,
            event.shiftKey ? { newTab: true } : undefined
          );
          return;
        }
        clearBubbleRect();
        closeSlashMenu();
        closeWikilinkMenu();
        setImagePopover(null);
        imagePopoverRef.current = null;
        const next: LinkPopoverState = {
          from: hit.from,
          to: hit.to,
          label: hit.label,
          href: hit.href,
          rect: hit.rect,
        };
        linkPopoverRef.current = next;
        setLinkPopover(next);
      },
      onImageClick: (hit: LivePreviewImageHit) => {
        clearBubbleRect();
        closeSlashMenu();
        closeWikilinkMenu();
        setLinkPopover(null);
        linkPopoverRef.current = null;
        const next: ImagePopoverState = {
          from: hit.from,
          to: hit.to,
          alt: hit.alt,
          src: hit.src,
          resolvedSrc: hit.resolvedSrc,
          rect: hit.rect,
        };
        imagePopoverRef.current = next;
        setImagePopover(next);
      },
      onWikilinkClick: (hit: LivePreviewWikilinkHit, event: MouseEvent) => {
        clearBubbleRect();
        closeSlashMenu();
        closeWikilinkMenu();
        setLinkPopover(null);
        linkPopoverRef.current = null;
        setImagePopover(null);
        imagePopoverRef.current = null;
        void handleNavigateWikilink(
          hit.wikilink,
          event.metaKey || event.ctrlKey ? { newTab: true } : undefined
        );
      },
      getColorMode: () => colorModeRef.current,
    };

    const blockWidgetsConfig = {
      getFilePath: () => useVaultStore.getState().activePath ?? '',
      getVaultPath: () => useVaultStore.getState().vaultPath,
      getColorMode: () => colorModeRef.current,
      bridgeCss: shadowBridgeCss,
      resolveAssetUrl,
      resolveWikilinkAsset,
      readBinaryBase64,
      onCommitHtmlBlockPatch: handleCommitHtmlBlockPatch,
      onAskAiForHtmlBlock: handleAskAiForHtmlBlock,
      onOpenLink: handleOpenLink,
    };

    let restoringViewState = false;

    const initialDoc = Text.of(initialContent.split(/\r\n?|\n/));
    const initialBodyPos = findBodyStartAfterFrontmatter(initialDoc);

    const state = EditorState.create({
      doc: initialDoc,
      ...(initialBodyPos > 0
        ? { selection: EditorSelection.cursor(initialBodyPos) }
        : {}),
      extensions: [
        drawSelection(),
        normalizedCursorLayer,
        history(),
        EditorView.lineWrapping,
        EditorView.scrollMargins.of((view) => {
          const clipTop = getHostTopClipOffset(hostRef.current, view.scrollDOM);
          return clipTop > 0 ? { top: clipTop + 8 } : null;
        }),
        markdown({ base: markdownLanguage }),
        themeCompartmentRef.current.of(
          colorModeRef.current === 'dark' ? DARK_LP_THEME : LIGHT_LP_THEME
        ),
        EditorView.contentAttributes.of({
          spellcheck: 'false',
          autocorrect: 'off',
          autocapitalize: 'off',
        }),
        createInlineLivePreviewExtension(inlineLivePreviewConfig),
        lineFlashField,
        findHighlightExtension,
        createBlockWidgetsExtension(blockWidgetsConfig),
        Prec.highest(domEventHandlers),
        slashKeymapExtension,
        createLivePreviewKeymap({
          onOpenLinkPopover: handleOpenLinkPopoverFromSelection,
          onSendToAi: handleSendSelectionToAi,
        }),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            if (linkPopoverRef.current !== null) {
              linkPopoverRef.current = null;
              setLinkPopover(null);
            }
            if (imagePopoverRef.current !== null) {
              imagePopoverRef.current = null;
              setImagePopover(null);
            }
            const nextEmpty = update.state.doc.length === 0;
            if (nextEmpty !== isDocEmptyRef.current) {
              isDocEmptyRef.current = nextEmpty;
              setIsDocEmpty(nextEmpty);
            }

            if (!syncingFromStoreRef.current) {
              notifyAiTypingActivity();
              if (
                !isUniformLfRef.current ||
                defaultLineEndingRef.current !== '\n'
              ) {
                const nextEndings = applyChangesToLineEndings(
                  lineEndingsRef.current,
                  update.startState.doc,
                  update.changes,
                  defaultLineEndingRef.current
                );
                lineEndingsRef.current = nextEndings;
                if (
                  defaultLineEndingRef.current === '\n' &&
                  nextEndings.every((e) => e === '\n')
                ) {
                  isUniformLfRef.current = true;
                }
              }
              hasUnsyncedDocRef.current = true;

              if (update.view.composing || isComposingRef.current) {
                return;
              }

              scheduleStoreSync(mountedPathRef.current ?? mountedPath);
            }

            if (inPageFindOpenRef.current) {
              const isReplace = update.transactions.some((tr) =>
                tr.isUserEvent('input.replace')
              );
              if (isReplace) {
                clearFindRecomputeTimer();
                setFindDocVersion((v) => v + 1);
              } else {
                scheduleFindDocVersionBump(update.state.doc.length);
              }
            }
          }

          if (
            update.selectionSet &&
            !update.view.composing &&
            !isComposingRef.current
          ) {
            const mainSel = update.state.selection.main;
            const headLine = update.state.doc.lineAt(mainSel.head).number;
            scheduleActiveCursorLine(headLine);
            if (!restoringViewState) {
              setTabEditorViewState(mountedPathRef.current ?? mountedPath, {
                scrollTop: update.view.scrollDOM.scrollTop,
                selectionAnchor: mainSel.anchor,
                selectionHead: mainSel.head,
              });
            }
          }

          const hasForceRefresh = update.transactions.some((tr) =>
            tr.effects.some((e) => e.is(forceRefreshInlineEffect))
          );
          if (
            update.docChanged ||
            update.selectionSet ||
            update.focusChanged ||
            update.viewportChanged ||
            update.geometryChanged ||
            hasForceRefresh
          ) {
            syncOverlaysFromView(update.view);
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;

    const clampRatio = (value: number) =>
      Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

    const getScrollerTopInset = (scrollDOM: HTMLElement): number => {
      if (typeof getComputedStyle === 'function') {
        const parsed = Number.parseFloat(getComputedStyle(scrollDOM).paddingTop);
        if (Number.isFinite(parsed) && parsed > 0) {
          return parsed;
        }
      }
      return 60;
    };

    const getDocOffsetFromScrollerTop = (
      targetView: EditorView,
      topInset: number
    ): number => {
      const scrollerRect = targetView.scrollDOM.getBoundingClientRect();
      const contentRect = targetView.contentDOM.getBoundingClientRect();
      const hasLayout =
        targetView.scrollDOM.clientHeight > 0 ||
        scrollerRect.height > 0 ||
        contentRect.height > 0;
      if (hasLayout && Number.isFinite(targetView.documentTop)) {
        return (
          targetView.documentTop -
          scrollerRect.top +
          targetView.scrollDOM.scrollTop
        );
      }
      return topInset;
    };

    let lastProgrammaticScrollTop = -1;

    const unregisterViewportSampler = registerActiveViewportSampler(() => {
      if (viewRef.current !== view) return null;
      const currentPath = mountedPathRef.current ?? mountedPath;
      if (!currentPath) return null;
      if (view.scrollDOM.scrollTop <= 2) {
        return {
          path: currentPath,
          line: 1,
          intraBlockRatio: 0,
          atTop: true,
        };
      }
      const topInset = getScrollerTopInset(view.scrollDOM);
      const docOffset = getDocOffsetFromScrollerTop(view, topInset);
      const targetDocY = Math.max(
        0,
        view.scrollDOM.scrollTop + topInset - docOffset
      );
      const block = view.lineBlockAtHeight(targetDocY);
      const blockStartLine = view.state.doc.lineAt(block.from).number;
      const blockEndLine = Math.max(
        blockStartLine,
        view.state.doc.lineAt(block.to).number
      );
      const lineCount = Math.max(1, blockEndLine - blockStartLine + 1);
      const blockRatio = clampRatio(
        (targetDocY - block.top) / Math.max(1, block.height)
      );
      const scaledOffset = Math.min(
        lineCount - 1e-6,
        Math.max(0, blockRatio * lineCount)
      );
      const wholeOffset =
        blockRatio >= 1 ? lineCount - 1 : Math.floor(scaledOffset);
      const line = Math.min(blockEndLine, blockStartLine + wholeOffset);
      const intraBlockRatio =
        blockRatio >= 1 ? 1 : clampRatio(scaledOffset - wholeOffset);
      return {
        path: currentPath,
        line,
        intraBlockRatio,
        atTop: false,
      };
    }, 'live-preview');

    let restoreScrollRafId: number | null = null;
    const initialPendingTarget = useVaultStore.getState().pendingScrollTarget;
    const hasPendingForMounted =
      initialPendingTarget !== null &&
      initialPendingTarget.path === mountedPath;
    const modeAnchor = consumeModeSwitchViewportAnchor(mountedPath);
    const savedViewState = !hasPendingForMounted
      ? getTabEditorViewState(mountedPath)
      : undefined;
    if (!hasPendingForMounted && modeAnchor) {
      if (savedViewState) {
        const docLen = view.state.doc.length;
        const anchor = Math.max(
          0,
          Math.min(docLen, savedViewState.selectionAnchor)
        );
        const head = Math.max(0, Math.min(docLen, savedViewState.selectionHead));
        if (anchor !== 0 || head !== 0) {
          restoringViewState = true;
          try {
            view.dispatch({
              selection: EditorSelection.single(anchor, head),
              annotations: Transaction.addToHistory.of(false),
            });
          } finally {
            restoringViewState = false;
          }
        }
      }

      const applyModeAnchorScroll = (): number => {
        try {
          if (modeAnchor.atTop) {
            view.scrollDOM.scrollTop = 0;
            lastProgrammaticScrollTop = 0;
            return 0;
          }
          const clampedLine = Math.max(
            1,
            Math.min(view.state.doc.lines, Math.floor(modeAnchor.line))
          );
          const lineInfo = view.state.doc.line(clampedLine);
          const block = view.lineBlockAt(lineInfo.from);
          const blockStartLine = view.state.doc.lineAt(block.from).number;
          const blockEndLine = Math.max(
            blockStartLine,
            view.state.doc.lineAt(block.to).number
          );
          const lineCount = Math.max(1, blockEndLine - blockStartLine + 1);
          const effectiveBlockRatio = clampRatio(
            (clampedLine -
              blockStartLine +
              clampRatio(modeAnchor.intraBlockRatio)) /
              lineCount
          );
          const desiredDocY = block.top + effectiveBlockRatio * block.height;
          const topInset = getScrollerTopInset(view.scrollDOM);
          const docOffset = getDocOffsetFromScrollerTop(view, topInset);
          const nextScrollTop = Math.max(
            0,
            Math.round(desiredDocY + docOffset - topInset)
          );
          view.scrollDOM.scrollTop = nextScrollTop;
          lastProgrammaticScrollTop = view.scrollDOM.scrollTop;
          return view.scrollDOM.scrollTop;
        } catch {
          view.scrollDOM.scrollTop = 0;
          lastProgrammaticScrollTop = 0;
          return 0;
        }
      };

      const initialScrollTop = applyModeAnchorScroll();
      const mainSel = view.state.selection.main;
      setTabEditorViewState(mountedPath, {
        scrollTop: initialScrollTop,
        selectionAnchor: mainSel.anchor,
        selectionHead: mainSel.head,
      });
      const anchoredLine = modeAnchor.atTop
        ? 1
        : Math.max(
            1,
            Math.min(view.state.doc.lines, Math.floor(modeAnchor.line))
          );
      activeCursorLineRef.current = anchoredLine;
      cursorLineChannel.emit(anchoredLine);
      if (typeof requestAnimationFrame === 'function') {
        restoreScrollRafId = requestAnimationFrame(() => {
          restoreScrollRafId = null;
          if (viewRef.current !== view) return;
          const livePending = useVaultStore.getState().pendingScrollTarget;
          if (livePending && livePending.path === mountedPath) return;
          const refinedScrollTop = applyModeAnchorScroll();
          const currentSel = view.state.selection.main;
          setTabEditorViewState(mountedPathRef.current ?? mountedPath, {
            scrollTop: refinedScrollTop,
            selectionAnchor: currentSel.anchor,
            selectionHead: currentSel.head,
          });
        });
      }
    } else if (savedViewState) {
      const docLen = view.state.doc.length;
      const anchor = Math.max(
        0,
        Math.min(docLen, savedViewState.selectionAnchor)
      );
      const head = Math.max(0, Math.min(docLen, savedViewState.selectionHead));
      const targetScrollTop = Math.max(0, savedViewState.scrollTop);
      restoringViewState = true;
      try {
        if (anchor !== 0 || head !== 0) {
          view.dispatch({
            selection: EditorSelection.single(anchor, head),
            annotations: Transaction.addToHistory.of(false),
          });
        }
        view.scrollDOM.scrollTop = targetScrollTop;
      } finally {
        restoringViewState = false;
      }
      const restoredLine = view.state.doc.lineAt(head).number;
      activeCursorLineRef.current = restoredLine;
      cursorLineChannel.emit(restoredLine);
      if (typeof requestAnimationFrame === 'function') {
        restoreScrollRafId = requestAnimationFrame(() => {
          restoreScrollRafId = null;
          if (viewRef.current !== view) return;
          const livePending = useVaultStore.getState().pendingScrollTarget;
          if (livePending && livePending.path === mountedPath) return;
          view.scrollDOM.scrollTop = targetScrollTop;
        });
      }
    }

    if (inPageFindOpenRef.current) {
      clearFindRecomputeTimer();
      setFindDocVersion((v) => v + 1);
    }

    let scrollRafId: number | null = null;
    const handleScroll = () => {
      isScrollingRef.current = true;
      if (bubbleRectRef.current !== null) {
        clearBubbleRect();
      }
      if (scrollSettleTimerRef.current !== null) {
        clearTimeout(scrollSettleTimerRef.current);
      }
      scrollSettleTimerRef.current = setTimeout(() => {
        scrollSettleTimerRef.current = null;
        isScrollingRef.current = false;
        if (viewRef.current === view) {
          syncOverlaysFromView(view);
        }
      }, SCROLL_BUBBLE_SETTLE_MS);

      if (linkPopoverRef.current !== null) {
        linkPopoverRef.current = null;
        setLinkPopover(null);
      }
      if (imagePopoverRef.current !== null) {
        imagePopoverRef.current = null;
        setImagePopover(null);
      }
      if (scrollRafId !== null) return;
      const runScrollSync = () => {
        scrollRafId = null;
        if (viewRef.current !== view) return;
        const mainSel = view.state.selection.main;
        setTabEditorViewState(mountedPathRef.current ?? mountedPath, {
          scrollTop: view.scrollDOM.scrollTop,
          selectionAnchor: mainSel.anchor,
          selectionHead: mainSel.head,
        });
        if (slashMenuRef.current || wikilinkMenuRef.current) {
          syncOverlaysFromView(view);
        }
        if (Math.abs(view.scrollDOM.scrollTop - lastProgrammaticScrollTop) > 1) {
          lastProgrammaticScrollTop = -1;
          markViewportPaneInteracted('live-preview');
        }
        try {
          const topInset = getScrollerTopInset(view.scrollDOM);
          const docOffset = getDocOffsetFromScrollerTop(view, topInset);
          const topBlock = view.lineBlockAtHeight(
            Math.max(0, view.scrollDOM.scrollTop + topInset + 12 - docOffset)
          );
          const topLine = view.state.doc.lineAt(topBlock.from).number;
          scheduleActiveCursorLine(topLine);
        } catch {
          // Ignore measurement errors during layout transitions
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        scrollRafId = requestAnimationFrame(runScrollSync);
      } else {
        runScrollSync();
      }
    };
    view.scrollDOM.addEventListener('scroll', handleScroll, { passive: true });

    const handlePointerDown = (event: MouseEvent) => {
      markViewportPaneInteracted('live-preview');
      if (event.button !== 0) return;
      isPointerDownRef.current = true;
    };
    const handlePointerEnd = () => {
      if (!isPointerDownRef.current) return;
      isPointerDownRef.current = false;
      if (viewRef.current === view) {
        syncOverlaysFromView(view);
      }
    };
    view.dom.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('mouseup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
    window.addEventListener('dragend', handlePointerEnd);
    window.addEventListener('blur', handlePointerEnd);

    let rootTokenMeasureRafId: number | null = null;
    let rootTokenObserver: MutationObserver | null = null;
    if (
      typeof MutationObserver !== 'undefined' &&
      typeof document !== 'undefined' &&
      document.documentElement
    ) {
      rootTokenObserver = new MutationObserver(() => {
        if (rootTokenMeasureRafId !== null) return;
        const flushMeasure = () => {
          rootTokenMeasureRafId = null;
          if (viewRef.current === view) {
            view.requestMeasure();
          }
        };
        if (typeof requestAnimationFrame === 'function') {
          rootTokenMeasureRafId = requestAnimationFrame(flushMeasure);
        } else {
          flushMeasure();
        }
      });
      rootTokenObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [
          'style',
          'data-page-width',
          'data-color-mode',
          'data-theme',
        ],
      });
    }

    const unsubscribeStore = useVaultStore.subscribe((nextState, prevState) => {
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
        prevState.externalConflict !== null &&
        nextState.externalConflict === null &&
        !nextState.isDirty;
      if (hasUnsyncedDocRef.current && !explicitConflictReload) {
        const currentSerialized = serializeDocWithLineEndings(
          currentView.state.doc,
          lineEndingsRef.current,
          defaultLineEndingRef.current,
          isUniformLfRef.current
        );
        if (
          currentSerialized !== lastEmittedContentRef.current &&
          nextState.content !== currentSerialized
        ) {
          const prevBaseContent = lastEmittedContentRef.current;
          flushEditorToStore(currentTargetPath, false);
          if (prevBaseContent !== null && nextState.content !== prevBaseContent) {
            useVaultStore.setState((state) => {
              if (state.activePath !== currentTargetPath) return {};
              const restoredSaved = state.isDirty
                ? state.savedContent
                : prevBaseContent;
              const restoredDirty = currentSerialized !== restoredSaved;
              const nextConflict = restoredDirty
                ? { diskContent: nextState.content }
                : null;
              const activeTab = state.tabDocs[currentTargetPath];
              return {
                content: currentSerialized,
                savedContent: restoredSaved,
                lastDiskContent: nextState.content,
                isDirty: restoredDirty,
                externalConflict: nextConflict,
                tabDocs: activeTab
                  ? {
                      ...state.tabDocs,
                      [currentTargetPath]: {
                        ...activeTab,
                        content: currentSerialized,
                        savedContent: restoredSaved,
                        lastDiskContent: nextState.content,
                        isDirty: restoredDirty,
                        externalConflict: nextConflict,
                      },
                    }
                  : state.tabDocs,
              };
            });
          }
          return;
        }
      }
      syncExternalContentIntoView(currentView, nextState.content);
    });

    return () => {
      unregisterViewportSampler();
      isPointerDownRef.current = false;
      isScrollingRef.current = false;
      if (scrollSettleTimerRef.current !== null) {
        clearTimeout(scrollSettleTimerRef.current);
        scrollSettleTimerRef.current = null;
      }
      if (restoreScrollRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(restoreScrollRafId);
        }
        restoreScrollRafId = null;
      }
      view.dom.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('mouseup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
      window.removeEventListener('dragend', handlePointerEnd);
      window.removeEventListener('blur', handlePointerEnd);
      if (rootTokenObserver) {
        rootTokenObserver.disconnect();
        rootTokenObserver = null;
      }
      if (rootTokenMeasureRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rootTokenMeasureRafId);
        }
        rootTokenMeasureRafId = null;
      }
      view.scrollDOM.removeEventListener('scroll', handleScroll);
      if (scrollRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(scrollRafId);
        }
        scrollRafId = null;
      }
      unsubscribeStore();
      clearStoreSyncTimer();
      clearSaveTimer();
      clearLineFlashTimer();
      clearActiveCursorLineTimer();
      clearFindRecomputeTimer();
      cancelOverlayRaf();
      cancelCompositionEndRaf();

      const effectivePath = mountedPathRef.current ?? mountedPath;
      const finalSel = view.state.selection.main;
      setTabEditorViewState(effectivePath, {
        scrollTop: view.scrollDOM.scrollTop,
        selectionAnchor: finalSel.anchor,
        selectionHead: finalSel.head,
      });

      blurActiveEmbeddedWidget();
      if (hasUnsyncedDocRef.current) {
        flushEditorToStore(effectivePath, false);
      }

      const storeState = useVaultStore.getState();
      const isMountedDirty =
        storeState.activePath === effectivePath
          ? storeState.isDirty
          : Boolean(storeState.tabDocs[effectivePath]?.isDirty);
      if (isMountedDirty) {
        void flushSurgicalSave(effectivePath);
      }

      view.destroy();
      viewRef.current = null;
      mountedPathRef.current = null;
      lastEmittedContentRef.current = null;
      hasUnsyncedDocRef.current = false;
    };
  }, [
    activePath,
    applyWikilinkSuggestion,
    blurActiveEmbeddedWidget,
    cancelCompositionEndRaf,
    cancelOverlayRaf,
    clearActiveCursorLineTimer,
    clearBubbleRect,
    clearFindRecomputeTimer,
    clearLineFlashTimer,
    clearSaveTimer,
    clearStoreSyncTimer,
    closeSlashMenu,
    closeWikilinkMenu,
    createSlashCommitView,
    cursorLineChannel,
    flushEditorToStore,
    handleAskAiForHtmlBlock,
    handleCommitHtmlBlockPatch,
    handleNavigateWikilink,
    handleOpenLink,
    handleOpenLinkPopoverFromSelection,
    handleSendSelectionToAi,
    insertUploadedMedia,
    scheduleActiveCursorLine,
    scheduleFindDocVersionBump,
    scheduleStoreSync,
    syncExternalContentIntoView,
    syncOverlaysFromView,
  ]);

  // Reconfigure CM6 theme on colorMode changes and re-measure layout geometry
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        colorMode === 'dark' ? DARK_LP_THEME : LIGHT_LP_THEME
      ),
    });
    view.requestMeasure();
  }, [colorMode]);

  // Re-measure CM6 layout when pageWidth changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.requestMeasure();
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(() => {
        if (viewRef.current === view) {
          view.requestMeasure();
        }
      });
      return () => {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
      };
    }
    return undefined;
  }, [pageWidth]);

  // Handle pending scroll target (from search, wikilink navigation, backlinks, etc.)
  useEffect(() => {
    const target = pendingScrollTarget;
    const view = viewRef.current;
    if (!target || !activePath || target.path !== activePath || !view) {
      return;
    }

    const doc = view.state.doc;
    let targetLine: number | null = null;
    if (target.line !== undefined) {
      targetLine = Math.max(1, Math.min(doc.lines, target.line));
    } else if (target.headingSlug) {
      targetLine = extractHeadingAnchorLine(doc, `#${target.headingSlug}`);
    }

    if (targetLine !== null) {
      const line = doc.line(targetLine);
      let selection = EditorSelection.cursor(line.from);
      if (target.highlightQuery) {
        const q = target.highlightQuery;
        const idx = line.text.toLowerCase().indexOf(q.toLowerCase());
        if (idx >= 0) {
          selection = EditorSelection.range(
            line.from + idx,
            line.from + idx + q.length
          );
        }
      }

      view.dispatch({
        selection,
        effects: [
          EditorView.scrollIntoView(line.from, { y: 'center' }),
          setLineFlashEffect.of(targetLine),
        ],
      });

      clearActiveCursorLineTimer();
      activeCursorLineRef.current = targetLine;
      cursorLineChannel.emit(targetLine);

      clearLineFlashTimer();
      lineFlashTimerRef.current = setTimeout(() => {
        lineFlashTimerRef.current = null;
        if (viewRef.current === view) {
          view.dispatch({ effects: setLineFlashEffect.of(null) });
        }
      }, LINE_FLASH_DURATION_MS);
    }

    useVaultStore.getState().clearPendingScrollTarget(target.seq);
  }, [
    pendingScrollTarget,
    activePath,
    clearActiveCursorLineTimer,
    clearLineFlashTimer,
    cursorLineChannel,
  ]);

  // Sync in-page find seedQuery when openSeq increments
  useEffect(() => {
    if (inPageFind.open && inPageFind.openSeq !== lastFindOpenSeqRef.current) {
      lastFindOpenSeqRef.current = inPageFind.openSeq;
      if (inPageFind.seedQuery) {
        setFindQuery(inPageFind.seedQuery);
        setFindActiveIndex(0);
      }
      shouldScrollFindMatchRef.current = true;
    }
  }, [inPageFind.open, inPageFind.openSeq, inPageFind.seedQuery]);

  const findMatches = useMemo<TextMatchSpan[]>(() => {
    if (!inPageFind.open || !findQuery || !activePath) {
      return [];
    }
    const view = viewRef.current;
    if (!view) return [];
    return filterSafeFindMatches(
      view.state.doc,
      findTextMatches(
        view.state.doc.toString(),
        findQuery,
        findCaseSensitive
      )
    );
  }, [inPageFind.open, findQuery, findCaseSensitive, activePath, findDocVersion]);

  const effectiveFindMatchIndex =
    findMatches.length === 0
      ? -1
      : Math.max(0, Math.min(findActiveIndex, findMatches.length - 1));

  // Sync CM6 find match highlight decorations & scroll active match into view
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;

    if (!inPageFind.open || findMatches.length === 0) {
      shouldScrollFindMatchRef.current = false;
      const existing = view.state.field(findHighlightStateField, false);
      if (existing && existing.matches.length > 0) {
        view.dispatch({ effects: setFindHighlightEffect.of(null) });
      }
      return;
    }

    const activeMatch =
      effectiveFindMatchIndex >= 0
        ? findMatches[effectiveFindMatchIndex]
        : undefined;
    const effects: StateEffect<unknown>[] = [
      setFindHighlightEffect.of({
        matches: findMatches,
        activeIndex: effectiveFindMatchIndex,
      }),
    ];

    if (shouldScrollFindMatchRef.current && activeMatch) {
      shouldScrollFindMatchRef.current = false;
      effects.push(EditorView.scrollIntoView(activeMatch.from, { y: 'center' }));
    }

    view.dispatch({ effects });
  }, [inPageFind.open, findMatches, effectiveFindMatchIndex]);

  const handleFindQueryChange = useCallback((q: string) => {
    setFindQuery(q);
    setFindActiveIndex(0);
    shouldScrollFindMatchRef.current = true;
  }, []);

  const handleFindToggleCaseSensitive = useCallback(() => {
    setFindCaseSensitive((prev) => !prev);
    setFindActiveIndex(0);
    shouldScrollFindMatchRef.current = true;
  }, []);

  const handleFindNext = useCallback(() => {
    if (findMatches.length === 0) return;
    const nextIdx =
      effectiveFindMatchIndex < 0
        ? 0
        : (effectiveFindMatchIndex + 1) % findMatches.length;
    if (nextIdx === effectiveFindMatchIndex) {
      const match = findMatches[nextIdx];
      if (match && viewRef.current) {
        viewRef.current.dispatch({
          effects: EditorView.scrollIntoView(match.from, { y: 'center' }),
        });
      }
      return;
    }
    setFindActiveIndex(nextIdx);
    shouldScrollFindMatchRef.current = true;
  }, [findMatches, effectiveFindMatchIndex]);

  const handleFindPrev = useCallback(() => {
    if (findMatches.length === 0) return;
    const prevIdx =
      effectiveFindMatchIndex < 0
        ? findMatches.length - 1
        : (effectiveFindMatchIndex - 1 + findMatches.length) % findMatches.length;
    if (prevIdx === effectiveFindMatchIndex) {
      const match = findMatches[prevIdx];
      if (match && viewRef.current) {
        viewRef.current.dispatch({
          effects: EditorView.scrollIntoView(match.from, { y: 'center' }),
        });
      }
      return;
    }
    setFindActiveIndex(prevIdx);
    shouldScrollFindMatchRef.current = true;
  }, [findMatches, effectiveFindMatchIndex]);

  const handleFindReplaceCurrent = useCallback(() => {
    const view = viewRef.current;
    if (!view || !findQuery) return;

    const docStr = view.state.doc.toString();
    let activeMatches = findMatches;
    let targetIdx = effectiveFindMatchIndex;
    let match =
      targetIdx >= 0 && targetIdx < activeMatches.length
        ? activeMatches[targetIdx]
        : undefined;

    const matchSlice =
      match && match.from >= 0 && match.to <= docStr.length && match.from < match.to
        ? docStr.slice(match.from, match.to)
        : null;
    const sliceMatchesQuery =
      matchSlice !== null &&
      (findCaseSensitive
        ? matchSlice === findQuery
        : matchSlice.toLowerCase() === findQuery.toLowerCase());

    if (findRecomputeTimerRef.current !== null || !sliceMatchesQuery) {
      clearFindRecomputeTimer();
      activeMatches = filterSafeFindMatches(
        view.state.doc,
        findTextMatches(docStr, findQuery, findCaseSensitive)
      );
      if (activeMatches.length === 0) {
        setFindDocVersion((v) => v + 1);
        setFindActiveIndex(0);
        return;
      }
      targetIdx =
        targetIdx >= 0 ? Math.min(targetIdx, activeMatches.length - 1) : 0;
      match = activeMatches[targetIdx];
    }

    if (!match) return;
    const docLen = view.state.doc.length;
    if (match.from < 0 || match.to > docLen || match.from >= match.to) return;

    const nextSearchStart = match.from + findReplaceText.length;
    view.dispatch({
      changes: { from: match.from, to: match.to, insert: findReplaceText },
      selection: EditorSelection.cursor(nextSearchStart),
      scrollIntoView: true,
      userEvent: 'input.replace',
    });

    const nextMatches = filterSafeFindMatches(
      view.state.doc,
      findTextMatches(
        view.state.doc.toString(),
        findQuery,
        findCaseSensitive
      )
    );
    if (nextMatches.length > 0) {
      const afterIdx = nextMatches.findIndex((m) => m.from >= nextSearchStart);
      setFindActiveIndex(afterIdx >= 0 ? afterIdx : 0);
      shouldScrollFindMatchRef.current = true;
    } else {
      setFindActiveIndex(0);
    }
  }, [
    findMatches,
    effectiveFindMatchIndex,
    findReplaceText,
    findQuery,
    findCaseSensitive,
    clearFindRecomputeTimer,
  ]);

  const handleFindReplaceAll = useCallback(() => {
    const view = viewRef.current;
    if (!view || !findQuery) return;
    const allMatches = filterSafeFindMatches(
      view.state.doc,
      findTextMatches(
        view.state.doc.toString(),
        findQuery,
        findCaseSensitive,
        Number.POSITIVE_INFINITY
      )
    );
    if (allMatches.length === 0) return;
    const docLen = view.state.doc.length;
    const changes = allMatches
      .filter((m) => m.from >= 0 && m.to <= docLen && m.from < m.to)
      .map((m) => ({ from: m.from, to: m.to, insert: findReplaceText }));
    if (changes.length === 0) return;

    view.dispatch({
      changes,
      userEvent: 'input.replace',
    });
    setFindActiveIndex(0);

    const currentPath =
      mountedPathRef.current ?? useVaultStore.getState().activePath;
    if (currentPath) {
      flushEditorToStore(currentPath, true);
    }
  }, [findQuery, findCaseSensitive, findReplaceText, flushEditorToStore]);

  const handleFindClose = useCallback(() => {
    useVaultStore.getState().closeInPageFind();
    viewRef.current?.focus();
  }, []);

  const handleCreateNewNote = useCallback(() => {
    const tree = useVaultStore.getState().tree;
    const existing = new Set(tree.map((n) => n.name.toLowerCase()));
    let noteName = 'Untitled.md';
    if (existing.has('untitled.md')) {
      for (let i = 2; i < 1000; i++) {
        const candidate = `Untitled ${i}.md`;
        if (!existing.has(candidate.toLowerCase())) {
          noteName = candidate;
          break;
        }
      }
    }
    void createNote(noteName);
  }, [createNote]);

  const handleShellMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (
      target.closest(
        'button, input, textarea, select, a, .cm-content, .beread-lp-bubble, .beread-lp-slash-menu, .beread-lp-wikilink-menu, .beread-lp-popover, .beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-outline-rail, .beread-vbar, .beread-find-bar'
      )
    ) {
      return;
    }
    const view = viewRef.current;
    if (!view) return;
    const contentRect = view.contentDOM.getBoundingClientRect();
    let pos: number | null = null;
    if (contentRect.width > 0 && contentRect.height > 0) {
      const clampedX =
        contentRect.width <= 8
          ? contentRect.left + contentRect.width / 2
          : e.clientX <= contentRect.left
            ? contentRect.left + 4
            : e.clientX >= contentRect.right
              ? contentRect.right - 4
              : Math.max(
                  contentRect.left + 4,
                  Math.min(contentRect.right - 4, e.clientX)
                );
      pos = view.posAtCoords({ x: clampedX, y: e.clientY });
    }
    const prevScrollTop = view.scrollDOM.scrollTop;
    if (pos !== null) {
      e.preventDefault();
      view.dispatch({
        selection: { anchor: pos },
        scrollIntoView: false,
      });
    }
    if (!view.hasFocus) {
      view.contentDOM.focus({ preventScroll: true });
      if (view.scrollDOM.scrollTop !== prevScrollTop) {
        view.scrollDOM.scrollTop = prevScrollTop;
      }
    }
  }, []);

  const handleLinkApply = useCallback((label: string, href: string) => {
    const view = viewRef.current;
    const active = linkPopoverRef.current;
    if (!view || !active) return;

    const docLen = view.state.doc.length;
    const from = Math.max(0, Math.min(docLen, active.from));
    const to = Math.max(from, Math.min(docLen, active.to));
    const insert = href ? `[${label || href}](${href})` : label;

    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    });
    linkPopoverRef.current = null;
    setLinkPopover(null);
    view.focus();
  }, []);

  const handleLinkUnlink = useCallback(() => {
    const view = viewRef.current;
    const active = linkPopoverRef.current;
    if (!view || !active) return;

    const docLen = view.state.doc.length;
    const from = Math.max(0, Math.min(docLen, active.from));
    const to = Math.max(from, Math.min(docLen, active.to));
    const insert = active.label;

    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    });
    linkPopoverRef.current = null;
    setLinkPopover(null);
    view.focus();
  }, []);

  const handleLinkClose = useCallback(() => {
    linkPopoverRef.current = null;
    setLinkPopover(null);
    viewRef.current?.focus();
  }, []);

  const handleImageApply = useCallback((alt: string, src: string) => {
    const view = viewRef.current;
    const active = imagePopoverRef.current;
    if (!view || !active) return;

    const docLen = view.state.doc.length;
    const from = Math.max(0, Math.min(docLen, active.from));
    const to = Math.max(from, Math.min(docLen, active.to));
    const existingRaw = view.state.doc.sliceString(from, to);
    let insert = '';
    if (src) {
      if (existingRaw.startsWith('![[') && existingRaw.endsWith(']]')) {
        const inner = existingRaw.slice(3, -2);
        const dimMatch = inner.match(/\|(\d+(?:x\d+)?)$/i);
        const dimSuffix = dimMatch ? `|${dimMatch[1]}` : '';
        const trimmedAlt = alt.trim();
        const altPart =
          trimmedAlt && trimmedAlt !== src ? `|${trimmedAlt}` : '';
        insert = `![[${src}${altPart}${dimSuffix}]]`;
      } else {
        insert = `![${alt}](${src})`;
      }
    }

    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    });
    imagePopoverRef.current = null;
    setImagePopover(null);
    view.focus();
  }, []);

  const handleImageDelete = useCallback(() => {
    const view = viewRef.current;
    const active = imagePopoverRef.current;
    if (!view || !active) return;

    const docLen = view.state.doc.length;
    const from = Math.max(0, Math.min(docLen, active.from));
    const to = Math.max(from, Math.min(docLen, active.to));

    view.dispatch({
      changes: { from, to, insert: '' },
      selection: EditorSelection.cursor(from),
      scrollIntoView: true,
      userEvent: 'delete',
    });
    imagePopoverRef.current = null;
    setImagePopover(null);
    view.focus();
  }, []);

  const handleImageClose = useCallback(() => {
    imagePopoverRef.current = null;
    setImagePopover(null);
    viewRef.current?.focus();
  }, []);

  const handleSelectOutlineHeading = useCallback(
    (item: OutlineHeadingItem) => {
      jumpToLineInView(item.line);
    },
    [jumpToLineInView]
  );

  if (!activePath) {
    return (
      <div className="beread-empty-state">
        <span>选择一篇 Markdown 文档开始编辑</span>
        <div className="beread-empty-state-actions">
          <button
            type="button"
            className="beread-open-folder-btn"
            onClick={() => {
              void openFolderPicker();
            }}
          >
            打开文件夹
          </button>
          <button
            type="button"
            className="beread-open-folder-btn"
            onClick={handleCreateNewNote}
          >
            新建笔记
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="beread-live-preview-shell"
      onMouseDown={handleShellMouseDown}
    >
      {isDocEmpty && (
        <button
          type="button"
          className="beread-lp-empty-placeholder"
          onClick={() => viewRef.current?.focus()}
        >
          输入内容，或按 / 插入块...
        </button>
      )}

      <div
        className="beread-live-preview-host"
        ref={hostRef}
      />

      <OverlayScrollbar
        getScrollElement={() =>
          viewRef.current?.scrollDOM ??
          hostRef.current?.querySelector<HTMLElement>('.cm-scroller') ??
          null
        }
      />

      <LivePreviewOutlineHost
        activePath={activePath}
        cursorLineChannel={cursorLineChannel}
        onSelectHeading={handleSelectOutlineHeading}
      />

      <InPageFindBar
        open={inPageFind.open}
        showReplace={inPageFind.showReplace}
        seedQuery={inPageFind.seedQuery}
        openSeq={inPageFind.openSeq}
        canReplace={true}
        matchCount={findMatches.length}
        activeMatchIndex={effectiveFindMatchIndex}
        query={findQuery}
        replaceText={findReplaceText}
        caseSensitive={findCaseSensitive}
        onQueryChange={handleFindQueryChange}
        onReplaceTextChange={setFindReplaceText}
        onToggleCaseSensitive={handleFindToggleCaseSensitive}
        onToggleReplace={() => {
          useVaultStore
            .getState()
            .setInPageFindReplace(!inPageFind.showReplace);
        }}
        onFindNext={handleFindNext}
        onFindPrev={handleFindPrev}
        onReplaceCurrent={handleFindReplaceCurrent}
        onReplaceAll={handleFindReplaceAll}
        onClose={handleFindClose}
      />

      {bubbleRect &&
        !slashMenu &&
        !wikilinkMenu &&
        !linkPopover &&
        !imagePopover && (
          <BubbleToolbar
            view={viewRef.current}
            rect={bubbleRect}
            onClose={() => setBubbleRect(null)}
            onOpenLinkPopover={() => {
              if (viewRef.current) {
                handleOpenLinkPopoverFromSelection(viewRef.current);
              }
            }}
            onSendToAi={() => {
              if (viewRef.current) {
                handleSendSelectionToAi(viewRef.current);
              }
            }}
          />
        )}

      {slashMenu && viewRef.current && (
        <SlashMenu
          view={createSlashCommitView(
            viewRef.current,
            slashMenu.slashFrom,
            undefined,
            () => {
              slashCommittedInClickRef.current = true;
            }
          )}
          anchorRect={slashMenu.anchorRect}
          query={slashMenu.query}
          slashFrom={slashMenu.slashFrom}
          slashTo={slashMenu.slashTo}
          selectedIndex={slashSelectedIndex}
          onSelectIndex={(idx) => {
            slashSelectedIndexRef.current = idx;
            setSlashSelectedIndex(idx);
          }}
          onClose={handleSlashMenuClose}
        />
      )}

      {wikilinkMenu && (
        <WikilinkSuggestMenu
          items={wikilinkMenu.items}
          selectedIndex={wikilinkSelectedIndex}
          anchorRect={wikilinkMenu.anchorRect}
          onHover={(idx) => {
            wikilinkSelectedIndexRef.current = idx;
            setWikilinkSelectedIndex(idx);
          }}
          onSelect={(idx) => {
            if (viewRef.current) {
              applyWikilinkSuggestion(viewRef.current, idx);
            }
          }}
          onClose={() => closeWikilinkMenu(true)}
        />
      )}

      {linkPopover && (
        <LinkPopover
          anchorRect={linkPopover.rect}
          initialLabel={linkPopover.label}
          initialHref={linkPopover.href}
          onApply={handleLinkApply}
          onUnlink={handleLinkUnlink}
          onOpen={(href) => {
            handleOpenLink(href);
            linkPopoverRef.current = null;
            setLinkPopover(null);
          }}
          onClose={handleLinkClose}
        />
      )}

      {imagePopover && (
        <ImagePopover
          anchorRect={imagePopover.rect}
          initialAlt={imagePopover.alt}
          initialSrc={imagePopover.src}
          resolvedSrc={imagePopover.resolvedSrc}
          onApply={handleImageApply}
          onDelete={handleImageDelete}
          onClose={handleImageClose}
        />
      )}
    </div>
  );
};

export const LivePreviewEditor = React.memo(LivePreviewEditorInner);
LivePreviewEditor.displayName = 'LivePreviewEditor';

export default LivePreviewEditor;
