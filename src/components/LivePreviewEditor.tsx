import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  Text,
  Transaction,
  type Extension,
  type TransactionSpec,
} from '@codemirror/state';
import {
  EditorView,
  RectangleMarker,
  drawSelection,
  getDrawSelectionConfig,
  keymap,
  layer,
} from '@codemirror/view';
import { defaultKeymap, history } from '@codemirror/commands';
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
import { createLivePreviewKeymap, htmlToCleanMarkdown, isLikelyUrl } from '../editor/livePreview/commands';
import {
  BubbleToolbar,
  ImagePopover,
  LinkPopover,
  SlashMenu,
  WikilinkSuggestMenu,
  filterSlashItems,
  type WikilinkSuggestItem,
} from '../editor/livePreview/overlays';
import { FRONTMATTER_RE } from '../editor/frontmatter';
import { OverlayScrollbar } from './OverlayScrollbar';
import { InPageFindBar, findTextMatches, type TextMatchSpan } from './InPageFindBar';
import {
  isTauriRuntime,
  readVaultBinaryBase64,
  resolveLocalAssetUrl,
  savePastedMediaToVault,
  type PastedMediaKind,
} from '../services/bridge';
import {
  collectVaultMarkdownCandidates,
  decodeFileUrlToPosixPath,
  isMarkdownFilePath,
  isSafeLocalFileUrl,
  resolveRelativeMarkdownLink,
  resolveWikilinkTarget,
  type ParsedWikilink,
} from '../utils/markdownLink';
import {
  buildHtmlBlockChip,
  decodeHashHeadingSlug,
  resolveVaultWikilinkAsset,
} from '../editor/navigationAndAssets';
import { extractDocumentOutline, type OutlineHeadingItem } from '../utils/outlineParser';
import { notifyAiTypingActivity } from '../utils/aiTypingActivity';
import {
  consumeModeSwitchViewportAnchor,
  getTabEditorViewState,
  markViewportPaneInteracted,
  registerBeforeEntryRenameHook,
  registerEntryPathChangedHook,
  setTabEditorViewState,
  useVaultStore,
} from '../stores/vaultStore';
import { useAgentStore } from '../stores/agentStore';
import {
  EditorOutlineHost,
  FIND_DEBOUNCE_MIN_CHARS,
  attachScrollerMetricsObservers,
  buildCoreEditorShortcutBindings,
  convertLfPatchToDiskPatch,
  createCursorLineChannel,
  createFindHighlightExtension,
  createHistoryBeforeInputGuard,
  createLineEndingsExtension,
  createScrollerMetricsCache,
  deriveMimeTypeFromPath,
  findHeadingAnchorLine,
  findHighlightStateField,
  flushSurgicalSave,
  getHostTopClipOffset,
  getLineEndingsState,
  lineFlashField,
  registerEditorViewportSampler,
  resolveEditorShortcuts,
  restoreModeSwitchViewportAnchor,
  sendSelectionToAi,
  setFindHighlightEffect,
  setLineFlashEffect,
  useEditorSyncAndSave,
  type CursorLineChannel,
  type ScrollerMetricsCache,
} from '../editor/cmShared';
import { getSuppressedLivePreviewFormattingKeys } from '../utils/shortcuts';
import type {
  HtmlBlockSlice,
  ShortcutOverrides,
  SurgicalPatchRequest,
} from '../types';

export {
  applyChangesToLineEndings,
  extractLineEndings,
  serializeDocWithLineEndings,
  type LineEnding,
} from '../editor/cmShared';

const WIKILINK_SUGGEST_LIMIT = 12;
const LINE_FLASH_DURATION_MS = 1600;
const ACTIVE_LINE_THROTTLE_MS = 110;
const FIND_RECOMPUTE_DEBOUNCE_MS = 100;
const SCROLL_BUBBLE_SETTLE_MS = 120;
const OVERLAY_MEASURE_KEY = {};
const PERSIST_VIEW_STATE_MEASURE_KEY = {};
const findHighlightExtension: Extension = createFindHighlightExtension(1000);

const NON_TRIVIAL_HTML_RE =
  /<(?:h[1-6]|strong|b|em|i|del|s|strike|code|pre|a|ul|ol|li|table|thead|tbody|tr|th|td|blockquote|img|hr|mark)\b/i;
const SUPPORTED_MEDIA_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|heic|heif|ico|mp4|mov|webm|m4v|ogv|mp3|wav|m4a|ogg|flac|aac|pdf)$/i;
const HTML_PROTECTED_TAG_RE =
  /<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->|<\/?[A-Za-z](?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const YAML_KEY_PREFIX_RE = /^[ \t]*[A-Za-z0-9_.-]+[ \t]*:/;
const BLOCK_LEVEL_SLASH_IDS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'code', 'quote', 'hr',
  'callout', 'math', 'mermaid', 'task', 'bullet', 'ordered',
]);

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

function buildWikilinkSuggestItems(view: EditorView, query: string): WikilinkSuggestItem[] {
  const state = useVaultStore.getState();
  const hashIdx = query.indexOf('#');

  if (hashIdx === -1) {
    const q = query.trim().toLowerCase();
    const candidates = collectVaultMarkdownCandidates(state.tree, state.vaultPath);
    const filtered = q
      ? candidates.filter((c) => c.displayTitle.toLowerCase().includes(q) || c.relPath.toLowerCase().includes(q))
      : candidates;
    return filtered.slice(0, WIKILINK_SUGGEST_LIMIT).map((cand) => {
      const lastSlash = cand.relPath.lastIndexOf('/');
      return {
        id: `note:${cand.path}`,
        title: cand.displayTitle,
        subtitle: lastSlash > 0 ? cand.relPath.slice(0, lastSlash) : undefined,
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
    const resolved = resolveWikilinkTarget(targetPart, '', state.tree, state.activePath ?? '', state.vaultPath);
    if (resolved.exists && resolved.path) {
      if (resolved.path === state.activePath) {
        headings = extractDocumentOutline(view.state.doc.toString());
      } else {
        const tab = state.tabDocs[resolved.path];
        if (tab?.loaded) headings = extractDocumentOutline(tab.content);
      }
    }
  }
  const filteredHeadings = headingQuery ? headings.filter((h) => h.text.toLowerCase().includes(headingQuery)) : headings;
  return filteredHeadings.slice(0, WIKILINK_SUGGEST_LIMIT).map((h) => ({
    id: `heading:${targetPart}:${h.line}:${h.id}`,
    title: h.text,
    subtitle: `#H${h.level}`,
    insertText: `[[${targetPart}#${h.text}]]`,
  }));
}

export const normalizedCursorLayer: Extension = layer({
  above: true,
  class: 'cm-cursorLayer',
  mount(dom, view) {
    dom.classList.add('beread-cm-normalized-cursor-layer');
    dom.style.animationDuration = `${getDrawSelectionConfig(view.state).cursorBlinkRate}ms`;
  },
  update(update, dom) {
    if (update.transactions.some((tr) => Boolean(tr.selection))) {
      dom.style.animationName = dom.style.animationName === 'cm-blink' ? 'cm-blink2' : 'cm-blink';
    }
    const nextRate = getDrawSelectionConfig(update.state).cursorBlinkRate;
    const confChange = nextRate !== getDrawSelectionConfig(update.startState).cursorBlinkRate;
    if (confChange) dom.style.animationDuration = `${nextRate}ms`;
    return update.docChanged || update.selectionSet || update.geometryChanged || update.viewportChanged || confChange;
  },
  markers(view) {
    const { state } = view;
    const conf = getDrawSelectionConfig(state);
    const markers: RectangleMarker[] = [];

    for (const r of state.selection.ranges) {
      if (!r.empty && !conf.drawRangeCursor) continue;
      const className = r === state.selection.main ? 'cm-cursor cm-cursor-primary' : 'cm-cursor cm-cursor-secondary';
      const cursor = r.empty ? r : EditorSelection.cursor(r.head, r.assoc);
      const pieces = RectangleMarker.forRange(view, className, cursor);
      if (pieces.length === 0) continue;

      let fontSize = 15;
      try {
        const domAt = view.domAtPos(cursor.head);
        const node = domAt.node;
        let lineEl: Element | null = null;
        if (node instanceof Element) {
          lineEl = node.closest('.cm-line');
          if (!lineEl && domAt.offset < node.childNodes.length) {
            const child = node.childNodes[domAt.offset];
            if (child instanceof Element) lineEl = child.closest('.cm-line') ?? child.querySelector('.cm-line');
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
          new RectangleMarker(className, piece.left, Math.round(piece.top + piece.height / 2 - targetHeight / 2), piece.width, targetHeight)
        );
      }
    }
    return markers;
  },
});

const createBaseLivePreviewTheme = (isDark: boolean) =>
  EditorView.theme(
    {
      '&': { height: '100%', backgroundColor: 'transparent' },
      '.cm-scroller': { height: '100%', overflowY: 'auto', overflowX: 'hidden' },
      '&.cm-focused': { outline: 'none' },
    },
    { dark: isDark }
  );

const LIGHT_LP_THEME = createBaseLivePreviewTheme(false);
const DARK_LP_THEME = createBaseLivePreviewTheme(true);

function findBodyStartAfterFrontmatter(doc: Text): number {
  if (doc.lines < 2) return 0;
  const firstLine = doc.line(1).text;
  if (!firstLine.startsWith('---') && !firstLine.startsWith('\uFEFF---')) return 0;
  const headText = doc.sliceString(0, doc.line(Math.min(doc.lines, 200)).to);
  const match = FRONTMATTER_RE.exec(headText);
  if (!match) return 0;
  const matchedEnd = match[0].length;
  const closeLine = doc.lineAt(match[0].endsWith('\n') ? matchedEnd - 1 : matchedEnd).number;
  if (closeLine >= doc.lines) return 0;
  for (let ln = closeLine + 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (line.text.trim().length > 0) return line.from;
  }
  return doc.line(closeLine + 1).from;
}

function isPosInsideExcludedBlock(state: EditorState, pos: number): boolean {
  const blocks = state.facet(blockWidgetsBlocksFacet);
  if (blocks.length === 0) return false;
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
  if (candidateIdx === -1) return false;
  const block = blocks[candidateIdx];
  return pos <= block.to && (block.kind === 'code' || block.kind === 'diagram' || block.kind === 'html' || block.kind === 'frontmatter');
}

function isFocusInsideWidget(view: EditorView): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === view.contentDOM) return false;
  if (active.closest('.beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-lp-popover, .beread-lp-code-header, .beread-find-bar, .beread-outline-rail')) {
    return true;
  }
  return active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT';
}

function isEventInsideInteractiveWidget(event: Event, view: EditorView): boolean {
  const target = event.target as HTMLElement | null;
  return Boolean(
    target &&
      target !== view.contentDOM &&
      target.closest('input, textarea, select, .beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-lp-popover')
  );
}

function rectFromCoords(coords: { left: number; right: number; top: number; bottom: number }): DOMRect {
  const width = Math.max(1, coords.right - coords.left);
  const height = Math.max(1, coords.bottom - coords.top);
  if (typeof DOMRect !== 'undefined') return new DOMRect(coords.left, coords.top, width, height);
  return { x: coords.left, y: coords.top, left: coords.left, top: coords.top, right: coords.right, bottom: coords.bottom, width, height, toJSON: () => ({}) } as DOMRect;
}

function measureSelectionAnchor(view: EditorView, from: number, to: number): { rect: DOMRect; visible: boolean } {
  const startCoords = view.coordsAtPos(from);
  const endCoords = to > from ? view.coordsAtPos(to) : startCoords;
  const hasCoords = Boolean(startCoords || endCoords);

  let rect: DOMRect;
  if (startCoords && endCoords) {
    rect = rectFromCoords({
      left: Math.min(startCoords.left, endCoords.left),
      right: Math.max(startCoords.right, endCoords.right),
      top: Math.min(startCoords.top, endCoords.top),
      bottom: Math.max(startCoords.bottom, endCoords.bottom),
    });
  } else if (startCoords || endCoords) {
    rect = rectFromCoords((startCoords ?? endCoords)!);
  } else {
    const domSel = typeof window !== 'undefined' ? window.getSelection() : null;
    const rangeRect = domSel && domSel.rangeCount > 0 ? domSel.getRangeAt(0).getBoundingClientRect() : null;
    rect = rangeRect && (rangeRect.width > 0 || rangeRect.height > 0) ? rangeRect : view.dom.getBoundingClientRect();
  }

  const scrollerRect = view.scrollDOM.getBoundingClientRect();
  if (scrollerRect.width <= 0 || scrollerRect.height <= 0) return { rect, visible: true };
  if (!hasCoords) return { rect, visible: false };
  const hostRect = view.dom.parentElement?.getBoundingClientRect();
  const hasHostRect = hostRect !== undefined && hostRect.width > 0 && hostRect.height > 0;
  const visibleTop = hasHostRect ? Math.max(scrollerRect.top, hostRect.top) : scrollerRect.top;
  const visibleBottom = hasHostRect ? Math.min(scrollerRect.bottom, hostRect.bottom) : scrollerRect.bottom;
  const visibleLeft = hasHostRect ? Math.max(scrollerRect.left, hostRect.left) : scrollerRect.left;
  const visibleRight = hasHostRect ? Math.min(scrollerRect.right, hostRect.right) : scrollerRect.right;
  if (visibleTop >= visibleBottom || visibleLeft >= visibleRight) return { rect, visible: false };
  return {
    rect,
    visible: rect.bottom > visibleTop && rect.top < visibleBottom && rect.right > visibleLeft && rect.left < visibleRight,
  };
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
    if (text[i] === '\\') { i += 1; continue; }
    if (text[i] !== '[') continue;
    // Exclude image syntax `![...](...)`
    if (i > 0 && text[i - 1] === '!') {
      let backslashes = 0;
      for (let k = i - 2; k >= 0 && text[k] === '\\'; k -= 1) backslashes += 1;
      if (backslashes % 2 === 0) continue;
    }
    // Exclude wikilinks `[[...]]`
    if (i + 1 < len && text[i + 1] === '[') continue;

    let closeBracket = -1;
    let bracketDepth = 1;
    for (let j = i + 1; j < len; j += 1) {
      if (text[j] === '\\' && j + 1 < len) { j += 1; continue; }
      if (text[j] === '[') bracketDepth += 1;
      else if (text[j] === ']' && --bracketDepth === 0) { closeBracket = j; break; }
    }
    if (closeBracket === -1 || closeBracket + 1 >= len || text[closeBracket + 1] !== '(') continue;

    const openParen = closeBracket + 1;
    let closeParen = -1;
    let parenDepth = 1;
    let inAngle = false;
    let quote: '"' | "'" | null = null;
    for (let j = openParen + 1; j < len; j += 1) {
      const ch = text[j];
      if (ch === '\\' && j + 1 < len) { j += 1; continue; }
      if (quote) { if (ch === quote) quote = null; }
      else if (inAngle) { if (ch === '>') inAngle = false; }
      else if (ch === '<' && text.slice(openParen + 1, j).trim() === '') inAngle = true;
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')' && --parenDepth === 0) { closeParen = j; break; }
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
      } else if (/^(?:"[^"]*"|'[^']*')$/.test(rawInner.slice(wsIdx).trim())) {
        href = rawInner.slice(0, wsIdx);
      } else {
        continue;
      }
    }
    if (!href) continue;

    const mFrom = line.from + i;
    const mTo = line.from + closeParen + 1;
    if (from >= mFrom && to <= mTo) {
      return { from: mFrom, to: mTo, label: text.slice(i + 1, closeBracket), href };
    }
    i = closeParen;
  }
  return null;
}

function isBlockLevelSlashInsert(insert: string, itemId?: string): boolean {
  if (itemId) return BLOCK_LEVEL_SLASH_IDS.has(itemId);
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

function collectFrontmatterProtectedRanges(
  doc: Text,
  startLine: number,
  endLine: number,
  out: Array<{ from: number; to: number }>
): void {
  if (startLine >= 1 && startLine <= doc.lines) {
    const openLine = doc.line(startLine);
    out.push({ from: openLine.from, to: openLine.to });
  }
  // Protect YAML key names and colons inside frontmatter while leaving values searchable/replaceable
  for (let ln = startLine + 1; ln < endLine && ln <= doc.lines; ln += 1) {
    const line = doc.line(ln);
    const keyMatch = YAML_KEY_PREFIX_RE.exec(line.text);
    if (keyMatch) {
      out.push({ from: line.from, to: line.from + keyMatch[0].length });
    }
  }
  if (endLine > startLine && endLine <= doc.lines) {
    const closeLine = doc.line(endLine);
    out.push({ from: closeLine.from, to: closeLine.to });
  }
}

function collectProtectedFindRanges(state: EditorState): Array<{ from: number; to: number }> {
  const blocks = state.facet(blockWidgetsBlocksFacet);
  const doc = state.doc;
  const protectedRanges: Array<{ from: number; to: number }> = [];
  let hasFrontmatterBlock = false;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block.kind === 'frontmatter') {
      hasFrontmatterBlock = true;
      collectFrontmatterProtectedRanges(doc, block.startLine, block.endLine, protectedRanges);
    } else if (block.kind === 'table') {
      const delimLineNum = block.startLine + 1;
      if (delimLineNum >= 1 && delimLineNum <= doc.lines) {
        const delimLine = doc.line(delimLineNum);
        protectedRanges.push({ from: delimLine.from, to: delimLine.to });
      }
    } else if (block.kind === 'html') {
      const raw = doc.sliceString(block.from, block.to);
      HTML_PROTECTED_TAG_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = HTML_PROTECTED_TAG_RE.exec(raw)) !== null) {
        protectedRanges.push({ from: block.from + m.index, to: block.from + m.index + m[0].length });
      }
    }
  }

  // Fallback frontmatter protection when block rescan has not run yet
  if (!hasFrontmatterBlock && doc.lines >= 2) {
    const firstLine = doc.line(1).text;
    if (firstLine.startsWith('---') || firstLine.startsWith('\uFEFF---')) {
      const headText = doc.sliceString(0, doc.line(Math.min(doc.lines, 200)).to);
      const fmMatch = FRONTMATTER_RE.exec(headText);
      if (fmMatch) {
        const endOffset = fmMatch[0].endsWith('\n') ? fmMatch[0].length - 1 : fmMatch[0].length;
        collectFrontmatterProtectedRanges(doc, 1, doc.lineAt(endOffset).number, protectedRanges);
      }
    }
  }

  if (protectedRanges.length <= 1) return protectedRanges;
  protectedRanges.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: Array<{ from: number; to: number }> = [protectedRanges[0]];
  for (let i = 1; i < protectedRanges.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = protectedRanges[i];
    if (curr.from <= prev.to) prev.to = Math.max(prev.to, curr.to);
    else merged.push(curr);
  }
  return merged;
}

function filterSafeFindMatches(state: EditorState, matches: TextMatchSpan[]): TextMatchSpan[] {
  if (matches.length === 0) return matches;
  const protectedRanges = collectProtectedFindRanges(state);
  if (protectedRanges.length === 0) return matches;

  const filtered: TextMatchSpan[] = [];
  let pIdx = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    while (pIdx < protectedRanges.length && protectedRanges[pIdx].to <= m.from) pIdx += 1;
    if (pIdx < protectedRanges.length && m.from < protectedRanges[pIdx].to && m.to > protectedRanges[pIdx].from) {
      continue;
    }
    filtered.push(m);
  }
  return filtered;
}

function isSupportedMediaFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  return (
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime === 'application/pdf' ||
    Boolean(file.name && SUPPORTED_MEDIA_EXT_RE.test(file.name))
  );
}

function getMediaAltFromFile(file: File, kind?: PastedMediaKind): string {
  const fallback = kind === 'pdf' ? 'document' : kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'image';
  const name = file.name?.trim();
  if (!name) return fallback;
  return name.replace(/\.[^.]+$/, '').trim() || fallback;
}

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
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const mountedPathRef = useRef<string | null>(null);
  const themeCompartmentRef = useRef(new Compartment());
  const shortcutKeymapCompartmentRef = useRef(new Compartment());

  const colorModeRef = useRef<'light' | 'dark'>(colorMode);
  const onOpenAiSidebarRef = useRef(onOpenAiSidebar);
  const scrollerMetricsCacheRef = useRef<ScrollerMetricsCache | null>(null);
  const lastProgrammaticScrollTopRef = useRef(-1);
  const lineFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeCursorLineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorLineChannelRef = useRef<CursorLineChannel | null>(null);
  if (!cursorLineChannelRef.current) cursorLineChannelRef.current = createCursorLineChannel(1);
  const cursorLineChannel = cursorLineChannelRef.current;

  const overlayMeasureGenRef = useRef(0);
  const compositionEndRafRef = useRef<number | null>(null);
  const focusWidgetRafRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);
  const isPointerDownRef = useRef(false);
  const isScrollingRef = useRef(false);
  const scrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isDocEmpty, setIsDocEmpty] = useState(() => useVaultStore.getState().content.length === 0);
  const isDocEmptyRef = useRef(isDocEmpty);

  const [bubbleRect, setBubbleRect] = useState<DOMRect | null>(null);
  const [slashMenu, setSlashMenu] = useState<SlashMenuState | null>(null);
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [wikilinkMenu, setWikilinkMenu] = useState<WikilinkMenuState | null>(null);
  const [wikilinkSelectedIndex, setWikilinkSelectedIndex] = useState(0);
  const [linkPopover, setLinkPopover] = useState<LinkPopoverState | null>(null);
  const [imagePopover, setImagePopover] = useState<ImagePopoverState | null>(null);

  const [findQuery, setFindQuery] = useState(() => useVaultStore.getState().inPageFind.seedQuery || '');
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
  const findRecomputeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  colorModeRef.current = colorMode;
  onOpenAiSidebarRef.current = onOpenAiSidebar;
  inPageFindOpenRef.current = inPageFind.open;
  bubbleRectRef.current = bubbleRect;
  slashMenuRef.current = slashMenu;
  slashSelectedIndexRef.current = slashSelectedIndex;
  wikilinkMenuRef.current = wikilinkMenu;
  wikilinkSelectedIndexRef.current = wikilinkSelectedIndex;
  linkPopoverRef.current = linkPopover;
  imagePopoverRef.current = imagePopover;

  const clearTimer = (ref: React.MutableRefObject<ReturnType<typeof setTimeout> | null>) => {
    if (ref.current !== null) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  };
  const cancelRafRef = (ref: React.MutableRefObject<number | null>) => {
    if (ref.current !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ref.current);
      ref.current = null;
    }
  };

  const clearFindRecomputeTimer = useCallback(() => clearTimer(findRecomputeTimerRef), []);
  const clearLineFlashTimer = useCallback(() => clearTimer(lineFlashTimerRef), []);
  const clearActiveCursorLineTimer = useCallback(() => clearTimer(activeCursorLineTimerRef), []);
  const cancelOverlayRaf = useCallback(() => { overlayMeasureGenRef.current += 1; }, []);
  const cancelCompositionEndRaf = useCallback(() => cancelRafRef(compositionEndRafRef), []);
  const cancelFocusWidgetRaf = useCallback(() => cancelRafRef(focusWidgetRafRef), []);

  // Ensure all timers and rAFs are cleaned up even when unmounting with activePath === null
  useEffect(() => () => {
    clearFindRecomputeTimer();
    clearLineFlashTimer();
    clearActiveCursorLineTimer();
    clearTimer(scrollSettleTimerRef);
    cancelOverlayRaf();
    cancelCompositionEndRaf();
    cancelFocusWidgetRaf();
  }, [clearFindRecomputeTimer, clearLineFlashTimer, clearActiveCursorLineTimer, cancelOverlayRaf, cancelCompositionEndRaf, cancelFocusWidgetRaf]);

  const scheduleFindDocVersionBump = useCallback(
    (docLength: number) => {
      clearFindRecomputeTimer();
      if (docLength <= FIND_DEBOUNCE_MIN_CHARS) {
        setFindDocVersion((v) => v + 1);
        return;
      }
      findRecomputeTimerRef.current = setTimeout(() => {
        findRecomputeTimerRef.current = null;
        if (inPageFindOpenRef.current) setFindDocVersion((v) => v + 1);
      }, FIND_RECOMPUTE_DEBOUNCE_MS);
    },
    [clearFindRecomputeTimer]
  );

  useEffect(() => {
    if (!inPageFind.open) clearFindRecomputeTimer();
  }, [inPageFind.open, clearFindRecomputeTimer]);

  const clearBubbleRect = useCallback(() => {
    if (bubbleRectRef.current !== null) {
      bubbleRectRef.current = null;
      setBubbleRect(null);
    }
  }, []);

  const closeLinkPopoverState = useCallback(() => {
    if (linkPopoverRef.current !== null) {
      linkPopoverRef.current = null;
      setLinkPopover(null);
    }
  }, []);

  const closeImagePopoverState = useCallback(() => {
    if (imagePopoverRef.current !== null) {
      imagePopoverRef.current = null;
      setImagePopover(null);
    }
  }, []);

  const closeSlashMenu = useCallback((markDismissed = false) => {
    if (markDismissed && slashMenuRef.current) dismissedSlashFromRef.current = slashMenuRef.current.slashFrom;
    else if (!markDismissed) dismissedSlashFromRef.current = null;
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
    if (markDismissed && wikilinkMenuRef.current) dismissedWikilinkFromRef.current = wikilinkMenuRef.current.from;
    wikilinkMenuRef.current = null;
    setWikilinkMenu(null);
    setWikilinkSelectedIndex(0);
    wikilinkSelectedIndexRef.current = 0;
  }, []);

  const closeAllOverlays = useCallback(() => {
    clearBubbleRect();
    closeSlashMenu();
    closeWikilinkMenu();
    closeLinkPopoverState();
    closeImagePopoverState();
  }, [clearBubbleRect, closeSlashMenu, closeWikilinkMenu, closeLinkPopoverState, closeImagePopoverState]);

  const blurActiveEmbeddedWidget = useCallback(() => {
    if (typeof document === 'undefined') return;
    const host = hostRef.current;
    const activeEl = document.activeElement;
    if (!host || !(activeEl instanceof HTMLElement) || !host.contains(activeEl)) return;
    if (activeEl.closest('.beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block')) {
      const shadowActive = activeEl.shadowRoot?.activeElement;
      if (shadowActive instanceof HTMLElement) shadowActive.blur();
      activeEl.blur();
    }
  }, []);

  const {
    syncingFromStoreRef,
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
  } = useEditorSyncAndSave({
    viewRef,
    mountedPathRef,
    scrollerMetricsCacheRef,
    lastProgrammaticScrollTopRef,
    preAiFlushId: 'live-preview-editor',
    blurActiveWidget: blurActiveEmbeddedWidget,
    blurWidgetOnWindowHide: true,
    onExternalContentSynced: (view) => {
      const nextEmpty = view.state.doc.length === 0;
      if (nextEmpty !== isDocEmptyRef.current) {
        isDocEmptyRef.current = nextEmpty;
        setIsDocEmpty(nextEmpty);
      }
    },
  });

  useEffect(() => {
    if (!beforeModeChangeRef) return;
    const flushBeforeModeChange = () => flushAndSaveNow({ blurWidget: true });
    beforeModeChangeRef.current = flushBeforeModeChange;
    return () => {
      if (beforeModeChangeRef.current === flushBeforeModeChange) beforeModeChangeRef.current = null;
    };
  }, [beforeModeChangeRef, flushAndSaveNow]);

  useEffect(() => {
    const unregisterBeforeRename = registerBeforeEntryRenameHook((matchesPath) => {
      const targetPath = mountedPathRef.current;
      if (targetPath && matchesPath(targetPath)) {
        void flushAndSaveNow({ targetPath, blurWidget: true, save: false });
      }
    });
    const unregisterPathChanged = registerEntryPathChangedHook((fromPath, toPath) => {
      const currentMounted = mountedPathRef.current;
      if (!currentMounted) return;
      if (currentMounted === fromPath) mountedPathRef.current = toPath;
      else if (currentMounted.startsWith(`${fromPath}/`)) mountedPathRef.current = `${toPath}${currentMounted.slice(fromPath.length)}`;
    });
    return () => {
      unregisterBeforeRename();
      unregisterPathChanged();
    };
  }, [flushAndSaveNow]);

  const scheduleActiveCursorLine = useCallback(
    (lineNumber: number) => {
      if (lineNumber === activeCursorLineRef.current) return;
      activeCursorLineRef.current = lineNumber;
      if (activeCursorLineTimerRef.current !== null) return;
      cursorLineChannel.emit(lineNumber);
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
      if (!current) return false;
      const doc = view.state.doc;
      const sel = view.state.selection.main;
      const liveLine = sel.empty ? doc.lineAt(sel.head) : null;
      const liveMatch =
        liveLine && current.from >= liveLine.from && sel.head >= current.from
          ? liveLine.text.slice(0, sel.head - liveLine.from).match(/\[\[([^\[\]|\r\n]*)$/)
          : null;
      if (!liveLine || !liveMatch || sel.head - liveMatch[0].length !== current.from) {
        closeWikilinkMenu(true);
        return false;
      }
      const liveQuery = liveMatch[1] ?? '';
      const items = liveQuery === current.query ? current.items : buildWikilinkSuggestItems(view, liveQuery);
      if (items.length === 0) {
        closeWikilinkMenu(true);
        return false;
      }
      const effectiveIndex = liveQuery === current.query ? index : 0;
      const item = items[((effectiveIndex % items.length) + items.length) % items.length];
      if (!item) return false;
      const from = Math.max(0, Math.min(doc.length, current.from));
      let to = Math.max(from, Math.min(doc.length, sel.head));
      if (to + 2 <= doc.length && doc.sliceString(to, to + 2) === ']]') to += 2;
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

  const handleNavigateWikilink = useCallback(async (wikilink: ParsedWikilink, options?: { newTab?: boolean }) => {
    const state = useVaultStore.getState();
    const resolved = resolveWikilinkTarget(wikilink.target, wikilink.heading, state.tree, state.activePath ?? '', state.vaultPath);
    if (resolved.exists && resolved.path) {
      const targetOpts: { headingSlug?: string; newTab?: boolean } = {};
      if (resolved.headingSlug) targetOpts.headingSlug = resolved.headingSlug;
      if (options?.newTab) targetOpts.newTab = true;
      await state.openFileAtTarget(resolved.path, Object.keys(targetOpts).length > 0 ? targetOpts : undefined);
      return;
    }
    if (!resolved.exists && resolved.suggestedCreateRelPath) {
      await (options?.newTab ? state.createNote(resolved.suggestedCreateRelPath, { newTab: true }) : state.createNote(resolved.suggestedCreateRelPath));
      if (wikilink.heading) useVaultStore.getState().notifyStatus(`已新建笔记：${resolved.suggestedCreateRelPath}`);
    }
  }, []);

  const jumpToLineInView = useCallback(
    (lineNumber: number) => {
      const view = viewRef.current;
      if (!view) return;
      const clampedLine = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
      const line = view.state.doc.line(clampedLine);
      const clipTop = getHostTopClipOffset(hostRef.current, view.scrollDOM);
      view.dispatch({
        selection: EditorSelection.cursor(line.to),
        effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: clipTop > 0 ? 18 : 72 }),
      });
      clearActiveCursorLineTimer();
      activeCursorLineRef.current = clampedLine;
      cursorLineChannel.emit(clampedLine);
      view.focus();
    },
    [clearActiveCursorLineTimer, cursorLineChannel]
  );

  const handleOpenLink = useCallback((rawHref: string, options?: { newTab?: boolean }) => {
    const trimmed = rawHref.trim();
    if (!trimmed) return;

    const openMarkdownTarget = (targetPath: string, hrefWithHash: string) => {
      const { selectFile, openFileAtTarget } = useVaultStore.getState();
      const headingSlug = decodeHashHeadingSlug(hrefWithHash);
      if (headingSlug) {
        void openFileAtTarget(targetPath, { headingSlug, ...(options?.newTab ? { newTab: true } : {}) });
      } else if (options?.newTab) {
        void selectFile(targetPath, { newTab: true });
      } else {
        void selectFile(targetPath);
      }
    };

    if (trimmed.startsWith('#')) {
      const view = viewRef.current;
      if (!view) return;
      const targetLine = findHeadingAnchorLine(view.state.doc.toString(), trimmed);
      if (targetLine !== null) {
        const line = view.state.doc.line(targetLine);
        const clipTop = getHostTopClipOffset(hostRef.current, view.scrollDOM);
        view.dispatch({
          selection: EditorSelection.cursor(line.to),
          effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: clipTop > 0 ? 18 : 72 }),
        });
        view.focus();
      }
      return;
    }

    if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
      const fallbackOpen = () => { if (typeof window !== 'undefined') window.open(trimmed, '_blank', 'noopener,noreferrer'); };
      if (isTauriRuntime()) void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(trimmed)).catch(fallbackOpen);
      else fallbackOpen();
      return;
    }

    if (isSafeLocalFileUrl(trimmed)) {
      const decodedPath = decodeFileUrlToPosixPath(trimmed);
      if (!decodedPath) return;
      if (isMarkdownFilePath(decodedPath)) {
        openMarkdownTarget(decodedPath, trimmed);
      } else {
        const { revealInFinder, notifyStatus } = useVaultStore.getState();
        const fileName = decodedPath.split('/').pop() ?? decodedPath;
        void revealInFinder(decodedPath).catch(() => notifyStatus(`无法在 Finder 中定位：${fileName}`));
      }
      return;
    }

    const { activePath: currentFile, vaultPath } = useVaultStore.getState();
    if (!currentFile || trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)) return;
    if (!/\.(md|markdown|mdx)$/i.test(trimmed.split('#')[0].split('?')[0])) return;
    const resolved = resolveRelativeMarkdownLink(trimmed, currentFile, vaultPath);
    if (resolved) openMarkdownTarget(resolved, trimmed);
  }, []);

  const handleSendSelectionToAi = useCallback((view: EditorView) => {
    sendSelectionToAi(view, onOpenAiSidebarRef.current);
  }, []);

  const handleAskAiForHtmlBlock = useCallback((slice: HtmlBlockSlice, focusedNodeText?: string | null) => {
    const currentPath = useVaultStore.getState().activePath;
    if (!currentPath) return;
    useAgentStore.getState().addContextChip(
      buildHtmlBlockChip(currentPath, slice, focusedNodeText)
    );
    if (onOpenAiSidebarRef.current) onOpenAiSidebarRef.current();
    else useAgentStore.getState().openAssistant();
  }, []);

  const handleOpenLinkPopoverFromSelection = useCallback(
    (view: EditorView) => {
      const { from, to } = view.state.selection.main;
      const existing = detectMarkdownLinkAtPos(view.state.doc, from, to);
      const rect = measureSelectionAnchor(view, from, to).rect;
      closeAllOverlays();
      const selected = existing ? '' : view.state.doc.sliceString(from, to);
      const next: LinkPopoverState = existing
        ? { ...existing, rect }
        : isLikelyUrl(selected)
          ? { from, to, label: '', href: selected.trim(), rect }
          : { from, to, label: selected, href: '', rect };
      linkPopoverRef.current = next;
      setLinkPopover(next);
    },
    [closeAllOverlays]
  );

  const buildShortcutKeymapExtensions = useCallback(
    (overrides: ShortcutOverrides | undefined): Extension => {
      const resolved = resolveEditorShortcuts(overrides);
      const suppressedFormattingKeys =
        getSuppressedLivePreviewFormattingKeys(overrides);
      const highPriorityBindings = buildCoreEditorShortcutBindings(resolved, () => {
        void flushAndSaveNow({
          targetPath: mountedPathRef.current,
          blurWidget: true,
          save: false,
        });
      });

      const extensions: Extension[] = [
        createHistoryBeforeInputGuard(resolved.undoBinding, resolved.redoBinding),
      ];
      if (highPriorityBindings.length > 0) {
        extensions.push(Prec.highest(keymap.of(highPriorityBindings)));
      }
      extensions.push(
        createLivePreviewKeymap(
          {
            onOpenLinkPopover: handleOpenLinkPopoverFromSelection,
            onSendToAi: handleSendSelectionToAi,
            sendToAiKey: resolved.sendToAiKey,
            suppressedFormattingKeys,
          },
          resolved.sendToAiKey
        )
      );
      return extensions;
    },
    [
      flushAndSaveNow,
      handleOpenLinkPopoverFromSelection,
      handleSendSelectionToAi,
    ]
  );

  const handleCommitHtmlBlockPatch = useCallback(
    async (patch: SurgicalPatchRequest, label: string): Promise<void> => {
      const targetPath = mountedPathRef.current ?? useVaultStore.getState().activePath;
      void flushAndSaveNow({ targetPath, save: false });
      const viewBeforeAwait = viewRef.current;
      const diskPatch = viewBeforeAwait
        ? convertLfPatchToDiskPatch(viewBeforeAwait.state.doc, getLineEndingsState(viewBeforeAwait.state), patch)
        : patch;

      if (targetPath) {
        const stateBeforePatch = useVaultStore.getState();
        const isTargetDirty =
          stateBeforePatch.activePath === targetPath
            ? stateBeforePatch.isDirty
            : Boolean(stateBeforePatch.tabDocs[targetPath]?.isDirty);
        if (isTargetDirty && !(await flushSurgicalSave(targetPath))) {
          throw new Error('PENDING_SAVE_FAILED');
        }
      }

      await useVaultStore.getState().applyHtmlBlockPatch(diskPatch, label);
      const updatedState = useVaultStore.getState();
      const updatedContent =
        targetPath && updatedState.activePath !== targetPath ? updatedState.tabDocs[targetPath]?.content : updatedState.content;
      const view = viewRef.current;
      if (!view || typeof updatedContent !== 'string' || (targetPath && mountedPathRef.current !== targetPath)) return;
      syncExternalContentIntoView(view, updatedContent);
    },
    [flushAndSaveNow, syncExternalContentIntoView]
  );

  const syncOverlaysFromView = useCallback(
    (view: EditorView) => {
      if (view.composing || isComposingRef.current) {
        cancelOverlayRaf();
        return;
      }

      const scheduleMeasuredOverlay = <T,>(read: (v: EditorView) => T | null, write: (res: T, v: EditorView) => void) => {
        cancelOverlayRaf();
        const measureGen = overlayMeasureGenRef.current;
        view.requestMeasure({
          key: OVERLAY_MEASURE_KEY,
          read(v) {
            if (measureGen !== overlayMeasureGenRef.current || viewRef.current !== v || v.composing || isComposingRef.current) {
              return null;
            }
            return read(v);
          },
          write(result, v) {
            if (!result || measureGen !== overlayMeasureGenRef.current || viewRef.current !== v) return;
            write(result, v);
          },
        });
      };

      const sel = view.state.selection.main;
      if (sel.empty) {
        const line = view.state.doc.lineAt(sel.head);
        const col = sel.head - line.from;
        const hasSlashBeforeCursor = col > 0 && line.text.lastIndexOf('/', col - 1) !== -1;
        const hasWikilinkBeforeCursor = col >= 2 && line.text.lastIndexOf('[[', col - 2) !== -1;

        if (!hasSlashBeforeCursor && !hasWikilinkBeforeCursor) {
          dismissedSlashFromRef.current = null;
          dismissedWikilinkFromRef.current = null;
          cancelOverlayRaf();
          if (slashMenuRef.current) closeSlashMenu();
          if (wikilinkMenuRef.current) closeWikilinkMenu();
          clearBubbleRect();
          return;
        }

        if (isScrollingRef.current) {
          cancelOverlayRaf();
          if (slashMenuRef.current) closeSlashMenu();
          if (wikilinkMenuRef.current) closeWikilinkMenu();
          clearBubbleRect();
          return;
        }

        const beforeCursor = line.text.slice(0, col);
        if (!linkPopoverRef.current && !imagePopoverRef.current && !isFocusInsideWidget(view)) {
          // 1a. Wikilink `[[` autocomplete
          if (hasWikilinkBeforeCursor) {
            const wikilinkMatch = beforeCursor.match(/\[\[([^\[\]|\r\n]*)$/);
            const isEscaped =
              wikilinkMatch !== null &&
              wikilinkMatch.index !== undefined &&
              wikilinkMatch.index > 0 &&
              beforeCursor.charCodeAt(wikilinkMatch.index - 1) === 0x5c;
            if (wikilinkMatch && !isEscaped) {
              const query = wikilinkMatch[1] ?? '';
              const wlFrom = sel.head - wikilinkMatch[0].length;
              const wlTo = sel.head;
              if (dismissedWikilinkFromRef.current !== wlFrom && !isPosInsideExcludedBlock(view.state, sel.head)) {
                if (wikilinkMenuRef.current && wikilinkMenuRef.current.from === wlFrom) {
                  const queryChanged = wikilinkMenuRef.current.query !== query;
                  const nextSyncMenu: WikilinkMenuState = {
                    ...wikilinkMenuRef.current,
                    to: wlTo,
                    query,
                    items: queryChanged ? buildWikilinkSuggestItems(view, query) : wikilinkMenuRef.current.items,
                  };
                  wikilinkMenuRef.current = nextSyncMenu;
                  setWikilinkMenu(nextSyncMenu);
                  if (queryChanged) { wikilinkSelectedIndexRef.current = 0; setWikilinkSelectedIndex(0); }
                }
                scheduleMeasuredOverlay(
                  (v) => {
                    const cur = v.state.selection.main;
                    return cur.empty && cur.head === wlTo ? measureSelectionAnchor(v, wlFrom, wlTo) : null;
                  },
                  (measured, v) => {
                    if (!measured.visible) {
                      if (wikilinkMenuRef.current) closeWikilinkMenu();
                      clearBubbleRect();
                      return;
                    }
                    const queryChanged = !wikilinkMenuRef.current || wikilinkMenuRef.current.query !== query;
                    const nextMenu: WikilinkMenuState = { from: wlFrom, to: wlTo, query, anchorRect: measured.rect, items: buildWikilinkSuggestItems(v, query) };
                    wikilinkMenuRef.current = nextMenu;
                    setWikilinkMenu(nextMenu);
                    if (queryChanged) { wikilinkSelectedIndexRef.current = 0; setWikilinkSelectedIndex(0); }
                    if (slashMenuRef.current) closeSlashMenu();
                    clearBubbleRect();
                  }
                );
                return;
              }
            } else {
              dismissedWikilinkFromRef.current = null;
              if (wikilinkMenuRef.current) closeWikilinkMenu();
            }
          } else {
            dismissedWikilinkFromRef.current = null;
            if (wikilinkMenuRef.current) closeWikilinkMenu();
          }

          // 1b. Slash command menu
          if (hasSlashBeforeCursor) {
            const slashMatch = beforeCursor.match(/(?:^|[ \t])(\/([^\s/]*))$/);
            if (slashMatch) {
              const query = slashMatch[2] ?? '';
              const slashFrom = sel.head - slashMatch[1].length;
              const slashTo = sel.head;
              if (dismissedSlashFromRef.current !== slashFrom && !isPosInsideExcludedBlock(view.state, sel.head)) {
                if (slashMenuRef.current && slashMenuRef.current.slashFrom === slashFrom) {
                  const queryChanged = slashMenuRef.current.query !== query;
                  const nextSyncSlash: SlashMenuState = {
                    ...slashMenuRef.current,
                    slashTo,
                    query,
                  };
                  slashMenuRef.current = nextSyncSlash;
                  setSlashMenu(nextSyncSlash);
                  if (queryChanged) { slashSelectedIndexRef.current = 0; setSlashSelectedIndex(0); }
                }
                scheduleMeasuredOverlay(
                  (v) => {
                    const cur = v.state.selection.main;
                    return cur.empty && cur.head === slashTo ? measureSelectionAnchor(v, slashFrom, slashTo) : null;
                  },
                  (measured) => {
                    if (!measured.visible) {
                      if (slashMenuRef.current) closeSlashMenu();
                      clearBubbleRect();
                      return;
                    }
                    const queryChanged = !slashMenuRef.current || slashMenuRef.current.query !== query;
                    const nextSlash: SlashMenuState = { slashFrom, slashTo, query, anchorRect: measured.rect };
                    slashMenuRef.current = nextSlash;
                    setSlashMenu(nextSlash);
                    if (queryChanged) { slashSelectedIndexRef.current = 0; setSlashSelectedIndex(0); }
                    clearBubbleRect();
                  }
                );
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
        if (slashMenuRef.current) closeSlashMenu();
        if (wikilinkMenuRef.current) closeWikilinkMenu();
        clearBubbleRect();
        return;
      }

      // 2. Non-empty selection -> BubbleToolbar
      if (slashMenuRef.current) closeSlashMenu();
      if (wikilinkMenuRef.current) closeWikilinkMenu();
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

      const selFrom = sel.from;
      const selTo = sel.to;
      scheduleMeasuredOverlay(
        (v) => {
          if (!v.hasFocus || isPointerDownRef.current || isScrollingRef.current) return { hide: true as const };
          const curSel = v.state.selection.main;
          if (curSel.empty || curSel.from !== selFrom || curSel.to !== selTo) return null;
          return { hide: false as const, measured: measureSelectionAnchor(v, selFrom, selTo) };
        },
        (result) => {
          if (result.hide || !result.measured.visible) {
            clearBubbleRect();
            return;
          }
          if (!isSameRect(bubbleRectRef.current, result.measured.rect)) {
            bubbleRectRef.current = result.measured.rect;
            setBubbleRect(result.measured.rect);
          }
        }
      );
    },
    [cancelOverlayRaf, clearBubbleRect, closeSlashMenu, closeWikilinkMenu]
  );

  const insertUploadedMedia = useCallback(async (view: EditorView, files: File[], insertAt?: number) => {
    const { activePath: currentFile, vaultPath } = useVaultStore.getState();
    if (!currentFile || files.length === 0) return;

    const snippets: string[] = [];
    for (const file of files) {
      try {
        const saved = await savePastedMediaToVault(currentFile, vaultPath, file, file.name);
        snippets.push(`![${getMediaAltFromFile(file, saved.mediaKind)}](${saved.relMarkdownPath})`);
      } catch (err) {
        const reason =
          err instanceof Error
            ? err.message
            : typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
              ? (err as { message: string }).message
              : String(err);
        useVaultStore.getState().notifyStatus(`导入媒体失败（${file.name?.trim() || '附件'}）：${reason}`);
      }
    }

    if (snippets.length === 0 || viewRef.current !== view || mountedPathRef.current !== currentFile) return;
    const insertText = snippets.join('\n');
    const docLen = view.state.doc.length;
    const range =
      insertAt !== undefined
        ? { from: Math.max(0, Math.min(docLen, insertAt)), to: Math.max(0, Math.min(docLen, insertAt)) }
        : view.state.selection.main;
    view.dispatch({
      changes: { from: range.from, to: range.to, insert: insertText },
      selection: EditorSelection.cursor(range.from + insertText.length),
      scrollIntoView: true,
      userEvent: 'input.paste',
    });
    view.focus();
  }, []);

  const focusInsertedBlockWidget = useCallback(
    (_kind: 'table', nearPos?: number) => {
      cancelFocusWidgetRaf();
      const runFocus = () => {
        focusWidgetRafRef.current = null;
        const host = hostRef.current;
        const view = viewRef.current;
        if (!host || !view) return;
        const tables = Array.from(host.querySelectorAll<HTMLElement>('.beread-lp-table-wrap'));
        if (tables.length === 0) return;
        let targetTable = tables[tables.length - 1];
        if (nearPos !== undefined && tables.length > 1) {
          let bestDist = Infinity;
          for (const tbl of tables) {
            try {
              const dist = Math.abs(view.posAtDOM(tbl) - nearPos);
              if (dist < bestDist) { bestDist = dist; targetTable = tbl; }
            } catch {
              // Ignore unmapped DOM nodes
            }
          }
        }
        targetTable.querySelector<HTMLElement>('.beread-lp-table [contenteditable="true"]')?.focus();
      };
      if (typeof requestAnimationFrame === 'function') focusWidgetRafRef.current = requestAnimationFrame(runFocus);
      else runFocus();
    },
    [cancelFocusWidgetRaf]
  );

  const createSlashCommitView = useCallback(
    (view: EditorView, slashFrom: number, itemId?: string, onCommitted?: () => void): EditorView => {
      const wrappedDispatch = (...args: unknown[]) => {
        onCommitted?.();
        if (args.length !== 1 || !args[0] || typeof args[0] !== 'object' || args[0] instanceof Transaction) {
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
          if (!focusKind && insertStr.includes('\n| ---') && insertStr.includes('|')) focusKind = 'table';
          if (rawChanges.from === slashFrom && isBlockLevelSlashInsert(insertStr, itemId) && !insertStr.startsWith('\n')) {
            const line = view.state.doc.lineAt(slashFrom);
            if (view.state.doc.sliceString(line.from, slashFrom).trim().length > 0) {
              const shiftedSelection =
                spec.selection instanceof EditorSelection
                  ? EditorSelection.create(spec.selection.ranges.map((r) => EditorSelection.range(r.anchor + 1, r.head + 1)), spec.selection.mainIndex)
                  : spec.selection && typeof spec.selection === 'object' && 'anchor' in spec.selection
                    ? { anchor: spec.selection.anchor + 1, ...(spec.selection.head !== undefined ? { head: spec.selection.head + 1 } : {}) }
                    : spec.selection;
              nextSpec = {
                ...spec,
                changes: { ...rawChanges, insert: `\n${insertStr}` },
                ...(shiftedSelection !== undefined ? { selection: shiftedSelection } : {}),
              };
              focusPos = slashFrom + 1;
            }
          }
        }
        view.dispatch(nextSpec);
        if (focusKind) focusInsertedBlockWidget(focusKind, focusPos);
      };
      return new Proxy(view, {
        get(target, prop) {
          if (prop === 'dispatch') return wrappedDispatch;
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
    resetDocSyncState(initialContent);
    lastProgrammaticScrollTopRef.current = -1;
    isComposingRef.current = false;
    slashCommittedInClickRef.current = false;
    const initialEmpty = initialContent.length === 0;
    isDocEmptyRef.current = initialEmpty;
    setIsDocEmpty(initialEmpty);
    closeAllOverlays();
    dismissedSlashFromRef.current = null;
    dismissedWikilinkFromRef.current = null;
    clearActiveCursorLineTimer();
    clearLineFlashTimer();
    activeCursorLineRef.current = 1;
    cursorLineChannel.emit(1);

    const resolveAssetUrl = (rawSrc: string): string => {
      const state = useVaultStore.getState();
      return resolveLocalAssetUrl(rawSrc, state.activePath ?? '', state.vaultPath);
    };

    const resolveWikilinkAsset = (target: string): string => {
      const state = useVaultStore.getState();
      return resolveVaultWikilinkAsset(target, state.tree, state.activePath ?? '', state.vaultPath);
    };

    const readBinaryBase64 = async (targetOrPath: string): Promise<{ base64: string; mime: string } | null> => {
      const b64 = await readVaultBinaryBase64(targetOrPath);
      return b64 ? { base64: b64, mime: deriveMimeTypeFromPath(targetOrPath) } : null;
    };

    const stepOverlayMenu = (view: EditorView, delta: 1 | -1): boolean => {
      if (view.composing || isComposingRef.current) return false;
      const wl = wikilinkMenuRef.current;
      if (wl) {
        if (wl.items.length === 0) return true;
        const next = (wikilinkSelectedIndexRef.current + delta + wl.items.length) % wl.items.length;
        wikilinkSelectedIndexRef.current = next;
        setWikilinkSelectedIndex(next);
        return true;
      }
      const current = slashMenuRef.current;
      if (!current) return false;
      const items = filterSlashItems(current.query);
      if (items.length === 0) return true;
      const next = (slashSelectedIndexRef.current + delta + items.length) % items.length;
      slashSelectedIndexRef.current = next;
      setSlashSelectedIndex(next);
      return true;
    };

    const slashKeymapExtension = Prec.highest(
      keymap.of([
        { key: 'ArrowDown', run: (view) => stepOverlayMenu(view, 1) },
        { key: 'ArrowUp', run: (view) => stepOverlayMenu(view, -1) },
        {
          key: 'Enter',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            const wl = wikilinkMenuRef.current;
            if (wl) {
              if (wl.items.length === 0) { closeWikilinkMenu(true); return false; }
              return applyWikilinkSuggestion(view, wikilinkSelectedIndexRef.current);
            }
            const current = slashMenuRef.current;
            if (!current) return false;
            const sel = view.state.selection.main;
            const liveLine = sel.empty ? view.state.doc.lineAt(sel.head) : null;
            const liveSlashMatch =
              liveLine && current.slashFrom >= liveLine.from && sel.head >= current.slashFrom
                ? liveLine.text.slice(0, sel.head - liveLine.from).match(/(?:^|[ \t])(\/([^\s/]*))$/)
                : null;
            if (!liveLine || !liveSlashMatch || sel.head - liveSlashMatch[1].length !== current.slashFrom) {
              closeSlashMenu(true);
              return false;
            }
            const liveQuery = liveSlashMatch[2] ?? '';
            const items = filterSlashItems(liveQuery);
            if (items.length === 0) { closeSlashMenu(true); return false; }
            const effectiveIdx = liveQuery === current.query ? slashSelectedIndexRef.current : 0;
            const chosen = items[((effectiveIdx % items.length) + items.length) % items.length];
            if (!chosen) return false;
            chosen.apply(createSlashCommitView(view, current.slashFrom, chosen.id), current.slashFrom, sel.head);
            closeSlashMenu(false);
            return true;
          },
        },
        {
          key: 'Tab',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            const wl = wikilinkMenuRef.current;
            return Boolean(wl && wl.items.length > 0 && applyWikilinkSuggestion(view, wikilinkSelectedIndexRef.current));
          },
        },
        {
          key: 'Escape',
          run: (view) => {
            if (view.composing || isComposingRef.current) return false;
            if (wikilinkMenuRef.current) { closeWikilinkMenu(true); return true; }
            if (slashMenuRef.current) { closeSlashMenu(true); return true; }
            if (useVaultStore.getState().inPageFind.open) { useVaultStore.getState().closeInPageFind(); return true; }
            return false;
          },
        },
      ])
    );

    const resolveEventElement = (target: EventTarget | null): Element | null =>
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

    const domEventHandlers = EditorView.domEventHandlers({
      mousedown: (event) => {
        if (event.button !== 1) return false;
        if (resolveEventElement(event.target)?.closest('.beread-lp-wikilink, [data-lp-link="true"]')) {
          event.preventDefault();
          return true;
        }
        return false;
      },
      auxclick: (event) => {
        if (event.button !== 1) return false;
        const target = resolveEventElement(event.target);
        if (!target) return false;
        const wikiEl = target.closest<HTMLElement>('.beread-lp-wikilink');
        if (wikiEl) {
          event.preventDefault();
          closeAllOverlays();
          const wikiTarget = wikiEl.getAttribute('data-wikilink-target') ?? '';
          void handleNavigateWikilink(
            {
              raw: wikiEl.getAttribute('data-wikilink-raw') ?? '',
              target: wikiTarget,
              heading: wikiEl.getAttribute('data-wikilink-heading') ?? '',
              alias: '',
              displayText: wikiEl.textContent ?? wikiTarget,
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
      keydown: (event, view) => Boolean(view.composing || isComposingRef.current || event.isComposing || event.keyCode === 229),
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
          if (viewRef.current !== view || view.composing || isComposingRef.current) return;
          if (hasUnsyncedDocRef.current) scheduleStoreSync(mountedPathRef.current ?? mountedPath);
          if (inPageFindOpenRef.current) scheduleFindDocVersionBump(view.state.doc.length);
          const effects: StateEffect<unknown>[] = [forceRefreshInlineEffect.of(null)];
          if (hasPendingBlockRescan(view.state)) effects.push(forceRescanBlocksEffect.of(null));
          view.dispatch({ effects });
          syncOverlaysFromView(view);
        };
        if (typeof requestAnimationFrame === 'function') compositionEndRafRef.current = requestAnimationFrame(runPostComposition);
        else runPostComposition();
        return false;
      },
      blur: () => {
        void flushAndSaveNow({ targetPath: mountedPathRef.current ?? mountedPath });
        return false;
      },
      focusout: (event, view) => {
        const nextFocused = event.relatedTarget as Node | null;
        if (nextFocused && view.dom.contains(nextFocused)) return false;
        void flushAndSaveNow({ targetPath: mountedPathRef.current ?? mountedPath });
        return false;
      },
      paste: (event, view) => {
        if (isEventInsideInteractiveWidget(event, view)) return false;
        const dt = event.clipboardData;
        if (!dt) return false;

        const mediaFiles: File[] = [];
        if (dt.files?.length) {
          for (const file of Array.from(dt.files)) {
            if (isSupportedMediaFile(file)) mediaFiles.push(file);
          }
        }
        if (mediaFiles.length === 0 && dt.items) {
          for (const item of Array.from(dt.items)) {
            if (item.kind === 'file') {
              const file = item.getAsFile();
              if (file && isSupportedMediaFile(file)) mediaFiles.push(file);
            }
          }
        }
        if (mediaFiles.length > 0) {
          event.preventDefault();
          void insertUploadedMedia(view, mediaFiles);
          return true;
        }

        const plainText = dt.getData('text/plain');
        const sel = view.state.selection.main;
        if (!sel.empty && plainText && isLikelyUrl(plainText)) {
          const insert = `[${view.state.doc.sliceString(sel.from, sel.to)}](${plainText.trim()})`;
          event.preventDefault();
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert },
            selection: EditorSelection.cursor(sel.from + insert.length),
            scrollIntoView: true,
            userEvent: 'input.paste',
          });
          return true;
        }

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
        if (!files?.length) return false;
        const mediaFiles = Array.from(files).filter(isSupportedMediaFile);
        if (mediaFiles.length === 0) return false;
        event.preventDefault();
        const dropPos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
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
          handleOpenLink(hit.href, event.shiftKey ? { newTab: true } : undefined);
          return;
        }
        closeAllOverlays();
        const next: LinkPopoverState = { from: hit.from, to: hit.to, label: hit.label, href: hit.href, rect: hit.rect };
        linkPopoverRef.current = next;
        setLinkPopover(next);
      },
      onImageClick: (hit: LivePreviewImageHit) => {
        closeAllOverlays();
        const next: ImagePopoverState = { from: hit.from, to: hit.to, alt: hit.alt, src: hit.src, resolvedSrc: hit.resolvedSrc, rect: hit.rect };
        imagePopoverRef.current = next;
        setImagePopover(next);
      },
      onWikilinkClick: (hit: LivePreviewWikilinkHit, event: MouseEvent) => {
        closeAllOverlays();
        void handleNavigateWikilink(hit.wikilink, event.metaKey || event.ctrlKey ? { newTab: true } : undefined);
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
      ...(initialBodyPos > 0 ? { selection: EditorSelection.cursor(initialBodyPos) } : {}),
      extensions: [
        drawSelection(),
        normalizedCursorLayer,
        history(),
        createLineEndingsExtension(initialContent),
        EditorView.lineWrapping,
        EditorView.scrollMargins.of((view) => {
          const clipTop = getHostTopClipOffset(hostRef.current, view.scrollDOM);
          return clipTop > 0 ? { top: clipTop + 8 } : null;
        }),
        markdown({
          base: markdownLanguage,
          addKeymap: false,
          extensions: [{ remove: ['SetextHeading'] }],
        }),
        themeCompartmentRef.current.of(colorModeRef.current === 'dark' ? DARK_LP_THEME : LIGHT_LP_THEME),
        EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
        createInlineLivePreviewExtension(inlineLivePreviewConfig),
        lineFlashField,
        findHighlightExtension,
        createBlockWidgetsExtension(blockWidgetsConfig),
        Prec.highest(domEventHandlers),
        slashKeymapExtension,
        shortcutKeymapCompartmentRef.current.of(
          buildShortcutKeymapExtensions(useVaultStore.getState().shortcutOverrides)
        ),
        keymap.of([...defaultKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            closeLinkPopoverState();
            closeImagePopoverState();
            const nextEmpty = update.state.doc.length === 0;
            if (nextEmpty !== isDocEmptyRef.current) {
              isDocEmptyRef.current = nextEmpty;
              setIsDocEmpty(nextEmpty);
            }
            if (!syncingFromStoreRef.current) {
              notifyAiTypingActivity();
              const currentTargetPath = mountedPathRef.current ?? mountedPath;
              markLocalEdit(currentTargetPath);
              if (update.view.composing || isComposingRef.current) return;
              scheduleStoreSync(currentTargetPath);
            }
            if (inPageFindOpenRef.current) {
              if (update.transactions.some((tr) => tr.isUserEvent('input.replace'))) {
                clearFindRecomputeTimer();
                setFindDocVersion((v) => v + 1);
              } else {
                scheduleFindDocVersionBump(update.state.doc.length);
              }
            }
          }

          if (update.selectionSet && !update.view.composing && !isComposingRef.current) {
            const mainSel = update.state.selection.main;
            scheduleActiveCursorLine(update.state.doc.lineAt(mainSel.head).number);
            if (!restoringViewState) {
              const targetPath = mountedPathRef.current ?? mountedPath;
              const { anchor, head } = mainSel;
              update.view.requestMeasure({
                key: PERSIST_VIEW_STATE_MEASURE_KEY,
                read: (v) => v.scrollDOM.scrollTop,
                write: (scrollTop) => setTabEditorViewState(targetPath, { scrollTop, selectionAnchor: anchor, selectionHead: head }),
              });
            }
          }

          const hasForceRefresh = update.transactions.some((tr) => tr.effects.some((e) => e.is(forceRefreshInlineEffect)));
          if ((update.docChanged || update.selectionSet) && isScrollingRef.current) {
            isScrollingRef.current = false;
            clearTimer(scrollSettleTimerRef);
          }
          if (update.docChanged || update.selectionSet || update.focusChanged || update.viewportChanged || update.geometryChanged || hasForceRefresh) {
            syncOverlaysFromView(update.view);
          }
        }),
      ],
    });

    resetDocSyncState(initialContent, state);
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    const metricsCache = createScrollerMetricsCache(60);
    scrollerMetricsCacheRef.current = metricsCache;
    const detachMetricsObservers = attachScrollerMetricsObservers(host, metricsCache, { view, viewRef });
    const unregisterViewportSampler = registerEditorViewportSampler({
      pane: 'live-preview',
      view,
      viewRef,
      mountedPathRef,
      fallbackPath: mountedPath,
      metricsCache,
    });

    const restoreSavedSelection = (saved: { selectionAnchor: number; selectionHead: number }): number => {
      const docLen = view.state.doc.length;
      const anchor = Math.max(0, Math.min(docLen, saved.selectionAnchor));
      const head = Math.max(0, Math.min(docLen, saved.selectionHead));
      if (anchor !== 0 || head !== 0) {
        view.dispatch({
          selection: EditorSelection.single(anchor, head),
          annotations: Transaction.addToHistory.of(false),
        });
      }
      return head;
    };

    let cancelRestoreScroll: (() => void) | null = null;
    const initialPendingTarget = useVaultStore.getState().pendingScrollTarget;
    const hasPendingForMounted = initialPendingTarget !== null && initialPendingTarget.path === mountedPath;
    const modeAnchor = consumeModeSwitchViewportAnchor(mountedPath);
    const savedViewState = !hasPendingForMounted ? getTabEditorViewState(mountedPath) : undefined;

    if (!hasPendingForMounted && modeAnchor) {
      if (savedViewState) {
        restoringViewState = true;
        try { restoreSavedSelection(savedViewState); } finally { restoringViewState = false; }
      }
      cancelRestoreScroll = restoreModeSwitchViewportAnchor({
        view,
        viewRef,
        mountedPath,
        mountedPathRef,
        modeAnchor,
        metricsCache,
        lastProgrammaticScrollTopRef,
        onAnchoredLine: (line) => {
          clearActiveCursorLineTimer();
          activeCursorLineRef.current = line;
          cursorLineChannel.emit(line);
        },
      });
    } else if (savedViewState) {
      const targetScrollTop = Math.max(0, savedViewState.scrollTop);
      let head = 0;
      restoringViewState = true;
      try {
        head = restoreSavedSelection(savedViewState);
        view.scrollDOM.scrollTop = targetScrollTop;
      } finally {
        restoringViewState = false;
      }
      const restoredLine = view.state.doc.lineAt(head).number;
      clearActiveCursorLineTimer();
      activeCursorLineRef.current = restoredLine;
      cursorLineChannel.emit(restoredLine);
      if (typeof requestAnimationFrame === 'function') {
        const appliedScrollTop = view.scrollDOM.scrollTop;
        let userScrolled = false;
        let restoreScrollRafId: number | null = null;
        const detachRestoreListeners = () => {
          view.scrollDOM.removeEventListener('wheel', handleRestoreWheel);
          view.scrollDOM.removeEventListener('scroll', handleRestoreScroll);
        };
        const cancelPendingRestore = () => {
          detachRestoreListeners();
          if (restoreScrollRafId !== null) {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(restoreScrollRafId);
            restoreScrollRafId = null;
          }
        };
        const handleRestoreWheel = () => {
          userScrolled = true;
          cancelPendingRestore();
        };
        const handleRestoreScroll = () => {
          const cur = view.scrollDOM.scrollTop;
          if (Math.abs(cur - appliedScrollTop) > 1 && Math.abs(cur - targetScrollTop) > 1) {
            userScrolled = true;
            cancelPendingRestore();
          }
        };
        view.scrollDOM.addEventListener('wheel', handleRestoreWheel, { passive: true });
        view.scrollDOM.addEventListener('scroll', handleRestoreScroll, { passive: true });
        restoreScrollRafId = requestAnimationFrame(() => {
          restoreScrollRafId = null;
          detachRestoreListeners();
          if (userScrolled || viewRef.current !== view) return;
          const livePending = useVaultStore.getState().pendingScrollTarget;
          if (livePending && livePending.path === mountedPath) return;
          const cur = view.scrollDOM.scrollTop;
          if (Math.abs(cur - appliedScrollTop) > 1 && Math.abs(cur - targetScrollTop) > 1) return;
          view.scrollDOM.scrollTop = targetScrollTop;
        });
        cancelRestoreScroll = cancelPendingRestore;
      }
    }

    if (inPageFindOpenRef.current) {
      clearFindRecomputeTimer();
      setFindDocVersion((v) => v + 1);
    }

    let scrollRafId: number | null = null;
    const handleScroll = () => {
      isScrollingRef.current = true;
      clearBubbleRect();
      clearTimer(scrollSettleTimerRef);
      scrollSettleTimerRef.current = setTimeout(() => {
        scrollSettleTimerRef.current = null;
        isScrollingRef.current = false;
        if (viewRef.current === view) syncOverlaysFromView(view);
      }, SCROLL_BUBBLE_SETTLE_MS);
      closeLinkPopoverState();
      closeImagePopoverState();
      if (slashMenuRef.current) closeSlashMenu();
      if (wikilinkMenuRef.current) closeWikilinkMenu();
      if (scrollRafId !== null) return;
      const runScrollSync = () => {
        scrollRafId = null;
        if (viewRef.current !== view) return;
        const scrollTop = view.scrollDOM.scrollTop;
        const mainSel = view.state.selection.main;
        setTabEditorViewState(mountedPathRef.current ?? mountedPath, {
          scrollTop,
          selectionAnchor: mainSel.anchor,
          selectionHead: mainSel.head,
        });
        if (Math.abs(scrollTop - lastProgrammaticScrollTopRef.current) > 1) {
          lastProgrammaticScrollTopRef.current = -1;
          markViewportPaneInteracted('live-preview');
        }
        try {
          const { topInset, docOffset } = metricsCache.get(view);
          const topBlock = view.lineBlockAtHeight(Math.max(0, scrollTop + topInset + 12 - docOffset));
          scheduleActiveCursorLine(view.state.doc.lineAt(topBlock.from).number);
        } catch {
          // Ignore measurement errors during layout transitions
        }
      };
      if (typeof requestAnimationFrame === 'function') scrollRafId = requestAnimationFrame(runScrollSync);
      else runScrollSync();
    };
    view.scrollDOM.addEventListener('scroll', handleScroll, { passive: true });

    const handlePointerDown = (event: MouseEvent) => {
      markViewportPaneInteracted('live-preview');
      if (event.button === 0) isPointerDownRef.current = true;
    };
    const handlePointerEnd = () => {
      if (!isPointerDownRef.current) return;
      isPointerDownRef.current = false;
      if (viewRef.current === view) syncOverlaysFromView(view);
    };
    const endEvents = ['mouseup', 'pointercancel', 'dragend', 'blur'] as const;
    view.dom.addEventListener('mousedown', handlePointerDown, true);
    for (const ev of endEvents) window.addEventListener(ev, handlePointerEnd);

    const unsubscribeStore = subscribeExternalStoreContent(mountedPath);

    return () => {
      unregisterViewportSampler();
      detachMetricsObservers();
      if (scrollerMetricsCacheRef.current === metricsCache) scrollerMetricsCacheRef.current = null;
      isPointerDownRef.current = false;
      isScrollingRef.current = false;
      isComposingRef.current = false;
      slashCommittedInClickRef.current = false;
      clearTimer(scrollSettleTimerRef);
      cancelRestoreScroll?.();
      cancelRestoreScroll = null;
      view.dom.removeEventListener('mousedown', handlePointerDown, true);
      for (const ev of endEvents) window.removeEventListener(ev, handlePointerEnd);
      view.scrollDOM.removeEventListener('scroll', handleScroll);
      if (scrollRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRafId);
        scrollRafId = null;
      }
      unsubscribeStore();
      clearStoreSyncTimer();
      clearSaveTimers();
      clearLineFlashTimer();
      clearActiveCursorLineTimer();
      clearFindRecomputeTimer();
      cancelOverlayRaf();
      cancelCompositionEndRaf();
      cancelFocusWidgetRaf();

      const effectivePath = mountedPathRef.current ?? mountedPath;
      const finalSel = view.state.selection.main;
      setTabEditorViewState(effectivePath, {
        scrollTop: view.scrollDOM.scrollTop,
        selectionAnchor: finalSel.anchor,
        selectionHead: finalSel.head,
      });
      void flushAndSaveNow({ targetPath: effectivePath, blurWidget: true, fallbackToActivePath: false });
      view.destroy();
      viewRef.current = null;
      mountedPathRef.current = null;
      clearDocSyncState();
    };
  }, [
    activePath,
    applyWikilinkSuggestion,
    buildShortcutKeymapExtensions,
    cancelCompositionEndRaf,
    cancelFocusWidgetRaf,
    cancelOverlayRaf,
    clearActiveCursorLineTimer,
    clearBubbleRect,
    clearDocSyncState,
    clearFindRecomputeTimer,
    clearLineFlashTimer,
    clearSaveTimers,
    clearStoreSyncTimer,
    closeAllOverlays,
    closeImagePopoverState,
    closeLinkPopoverState,
    closeSlashMenu,
    closeWikilinkMenu,
    createSlashCommitView,
    cursorLineChannel,
    flushAndSaveNow,
    handleAskAiForHtmlBlock,
    handleCommitHtmlBlockPatch,
    handleNavigateWikilink,
    handleOpenLink,
    handleOpenLinkPopoverFromSelection,
    handleSendSelectionToAi,
    insertUploadedMedia,
    markLocalEdit,
    resetDocSyncState,
    scheduleActiveCursorLine,
    scheduleFindDocVersionBump,
    scheduleStoreSync,
    subscribeExternalStoreContent,
    syncOverlaysFromView,
    syncingFromStoreRef,
    hasUnsyncedDocRef,
  ]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    scrollerMetricsCacheRef.current?.invalidate();
    view.dispatch({ effects: themeCompartmentRef.current.reconfigure(colorMode === 'dark' ? DARK_LP_THEME : LIGHT_LP_THEME) });
    view.requestMeasure();
  }, [colorMode]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: shortcutKeymapCompartmentRef.current.reconfigure(
        buildShortcutKeymapExtensions(shortcutOverrides)
      ),
    });
  }, [shortcutOverrides, buildShortcutKeymapExtensions]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    scrollerMetricsCacheRef.current?.invalidate();
    view.requestMeasure();
    if (typeof requestAnimationFrame !== 'function') return undefined;
    const rafId = requestAnimationFrame(() => {
      if (viewRef.current === view) view.requestMeasure();
    });
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    };
  }, [pageWidth]);

  useEffect(() => {
    const target = pendingScrollTarget;
    const view = viewRef.current;
    if (!target || !activePath || target.path !== activePath || !view) return;

    const doc = view.state.doc;
    let targetLine: number | null = null;
    if (target.line !== undefined) targetLine = Math.max(1, Math.min(doc.lines, target.line));
    else if (target.headingSlug) targetLine = findHeadingAnchorLine(doc.toString(), `#${target.headingSlug}`);

    if (targetLine !== null) {
      const line = doc.line(targetLine);
      let selection = EditorSelection.cursor(line.from);
      if (target.highlightQuery) {
        const idx = line.text.toLowerCase().indexOf(target.highlightQuery.toLowerCase());
        if (idx >= 0) selection = EditorSelection.range(line.from + idx, line.from + idx + target.highlightQuery.length);
      }
      view.dispatch({
        selection,
        effects: [EditorView.scrollIntoView(line.from, { y: 'center' }), setLineFlashEffect.of(targetLine)],
      });
      clearActiveCursorLineTimer();
      activeCursorLineRef.current = targetLine;
      cursorLineChannel.emit(targetLine);
      clearLineFlashTimer();
      lineFlashTimerRef.current = setTimeout(() => {
        lineFlashTimerRef.current = null;
        if (viewRef.current === view) view.dispatch({ effects: setLineFlashEffect.of(null) });
      }, LINE_FLASH_DURATION_MS);
    }
    useVaultStore.getState().clearPendingScrollTarget(target.seq);
  }, [pendingScrollTarget, activePath, clearActiveCursorLineTimer, clearLineFlashTimer, cursorLineChannel]);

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
    if (!inPageFind.open || !findQuery || !activePath || !viewRef.current) return [];
    const view = viewRef.current;
    return filterSafeFindMatches(view.state, findTextMatches(view.state.doc.toString(), findQuery, findCaseSensitive));
  }, [inPageFind.open, findQuery, findCaseSensitive, activePath, findDocVersion]);

  const effectiveFindMatchIndex =
    findMatches.length === 0 ? -1 : Math.max(0, Math.min(findActiveIndex, findMatches.length - 1));

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!inPageFind.open || findMatches.length === 0) {
      shouldScrollFindMatchRef.current = false;
      const existing = view.state.field(findHighlightStateField, false);
      if (existing && existing.ranges.length > 0) view.dispatch({ effects: setFindHighlightEffect.of(null) });
      return;
    }
    const activeMatch = effectiveFindMatchIndex >= 0 ? findMatches[effectiveFindMatchIndex] : undefined;
    const effects: StateEffect<unknown>[] = [setFindHighlightEffect.of({ ranges: findMatches, activeIndex: effectiveFindMatchIndex })];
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

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (findMatches.length === 0) return;
      const nextIdx =
        effectiveFindMatchIndex < 0
          ? delta > 0
            ? 0
            : findMatches.length - 1
          : (effectiveFindMatchIndex + delta + findMatches.length) % findMatches.length;
      if (nextIdx === effectiveFindMatchIndex) {
        const match = findMatches[nextIdx];
        if (match && viewRef.current) {
          viewRef.current.dispatch({ effects: EditorView.scrollIntoView(match.from, { y: 'center' }) });
        }
        return;
      }
      setFindActiveIndex(nextIdx);
      shouldScrollFindMatchRef.current = true;
    },
    [findMatches, effectiveFindMatchIndex]
  );

  const handleFindNext = useCallback(() => stepFindMatch(1), [stepFindMatch]);
  const handleFindPrev = useCallback(() => stepFindMatch(-1), [stepFindMatch]);

  const handleFindReplaceCurrent = useCallback(() => {
    const view = viewRef.current;
    if (!view || !findQuery) return;
    const docStr = view.state.doc.toString();
    let activeMatches = findMatches;
    let targetIdx = effectiveFindMatchIndex;
    let match = targetIdx >= 0 && targetIdx < activeMatches.length ? activeMatches[targetIdx] : undefined;
    const matchSlice = match && match.from >= 0 && match.to <= docStr.length && match.from < match.to ? docStr.slice(match.from, match.to) : null;
    const sliceMatchesQuery =
      matchSlice !== null && (findCaseSensitive ? matchSlice === findQuery : matchSlice.toLowerCase() === findQuery.toLowerCase());

    if (findRecomputeTimerRef.current !== null || !sliceMatchesQuery) {
      clearFindRecomputeTimer();
      activeMatches = filterSafeFindMatches(view.state, findTextMatches(docStr, findQuery, findCaseSensitive));
      if (activeMatches.length === 0) {
        setFindDocVersion((v) => v + 1);
        setFindActiveIndex(0);
        return;
      }
      targetIdx = targetIdx >= 0 ? Math.min(targetIdx, activeMatches.length - 1) : 0;
      match = activeMatches[targetIdx];
    }

    if (!match || match.from < 0 || match.to > view.state.doc.length || match.from >= match.to) return;
    const nextSearchStart = match.from + findReplaceText.length;
    view.dispatch({
      changes: { from: match.from, to: match.to, insert: findReplaceText },
      selection: EditorSelection.cursor(nextSearchStart),
      scrollIntoView: true,
      userEvent: 'input.replace',
    });

    const nextMatches = filterSafeFindMatches(view.state, findTextMatches(view.state.doc.toString(), findQuery, findCaseSensitive));
    if (nextMatches.length > 0) {
      const afterIdx = nextMatches.findIndex((m) => m.from >= nextSearchStart);
      setFindActiveIndex(afterIdx >= 0 ? afterIdx : 0);
      shouldScrollFindMatchRef.current = true;
    } else {
      setFindActiveIndex(0);
    }
  }, [findMatches, effectiveFindMatchIndex, findReplaceText, findQuery, findCaseSensitive, clearFindRecomputeTimer]);

  const handleFindReplaceAll = useCallback(() => {
    const view = viewRef.current;
    if (!view || !findQuery) return;
    const allMatches = filterSafeFindMatches(
      view.state,
      findTextMatches(view.state.doc.toString(), findQuery, findCaseSensitive, Number.POSITIVE_INFINITY)
    );
    const docLen = view.state.doc.length;
    const changes = allMatches
      .filter((m) => m.from >= 0 && m.to <= docLen && m.from < m.to)
      .map((m) => ({ from: m.from, to: m.to, insert: findReplaceText }));
    if (changes.length === 0) return;

    view.dispatch({ changes, userEvent: 'input.replace' });
    setFindActiveIndex(0);
    const currentPath = mountedPathRef.current ?? useVaultStore.getState().activePath;
    if (currentPath) flushEditorToStore(currentPath, true);
  }, [findQuery, findCaseSensitive, findReplaceText, flushEditorToStore]);

  const handleFindClose = useCallback(() => {
    useVaultStore.getState().closeInPageFind();
    viewRef.current?.focus();
  }, []);

  const handleCreateNewNote = useCallback(() => {
    const existing = new Set(useVaultStore.getState().tree.map((n) => n.name.toLowerCase()));
    let noteName = 'Untitled.md';
    if (existing.has('untitled.md')) {
      for (let i = 2; i < 1000; i++) {
        const candidate = `Untitled ${i}.md`;
        if (!existing.has(candidate.toLowerCase())) { noteName = candidate; break; }
      }
    }
    void createNote(noteName);
  }, [createNote]);

  const handleShellMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      !target ||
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
          : Math.max(contentRect.left + 4, Math.min(contentRect.right - 4, e.clientX));
      pos = view.posAtCoords({ x: clampedX, y: e.clientY });
    }
    const prevScrollTop = view.scrollDOM.scrollTop;
    if (pos !== null) {
      e.preventDefault();
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: false });
    }
    if (!view.hasFocus) {
      view.contentDOM.focus({ preventScroll: true });
      if (view.scrollDOM.scrollTop !== prevScrollTop) view.scrollDOM.scrollTop = prevScrollTop;
    }
  }, []);

  const replacePopoverRange = useCallback(
    (range: { from: number; to: number }, insert: string, userEvent: 'input' | 'delete', closeFn: () => void) => {
      const view = viewRef.current;
      if (!view) return;
      const docLen = view.state.doc.length;
      const from = Math.max(0, Math.min(docLen, range.from));
      const to = Math.max(from, Math.min(docLen, range.to));
      view.dispatch({
        changes: { from, to, insert },
        selection: EditorSelection.cursor(from + insert.length),
        scrollIntoView: true,
        userEvent,
      });
      closeFn();
      view.focus();
    },
    []
  );

  const handleLinkApply = useCallback(
    (label: string, href: string) => {
      const active = linkPopoverRef.current;
      if (!active) return;
      replacePopoverRange(active, href ? `[${label || href}](${href})` : label, 'input', closeLinkPopoverState);
    },
    [replacePopoverRange, closeLinkPopoverState]
  );

  const handleLinkUnlink = useCallback(() => {
    const active = linkPopoverRef.current;
    if (active) replacePopoverRange(active, active.label, 'input', closeLinkPopoverState);
  }, [replacePopoverRange, closeLinkPopoverState]);

  const handleLinkClose = useCallback(() => {
    closeLinkPopoverState();
    viewRef.current?.focus();
  }, [closeLinkPopoverState]);

  const handleImageApply = useCallback(
    (alt: string, src: string) => {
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
          const dimMatch = existingRaw.slice(3, -2).match(/\|(\d+(?:x\d+)?)$/i);
          const trimmedAlt = alt.trim();
          const altPart = trimmedAlt && trimmedAlt !== src ? `|${trimmedAlt}` : '';
          insert = `![[${src}${altPart}${dimMatch ? `|${dimMatch[1]}` : ''}]]`;
        } else {
          insert = `![${alt}](${src})`;
        }
      }
      replacePopoverRange({ from, to }, insert, 'input', closeImagePopoverState);
    },
    [replacePopoverRange, closeImagePopoverState]
  );

  const handleImageDelete = useCallback(() => {
    const active = imagePopoverRef.current;
    if (active) replacePopoverRange(active, '', 'delete', closeImagePopoverState);
  }, [replacePopoverRange, closeImagePopoverState]);

  const handleImageClose = useCallback(() => {
    closeImagePopoverState();
    viewRef.current?.focus();
  }, [closeImagePopoverState]);

  const handleSelectOutlineHeading = useCallback((item: OutlineHeadingItem) => jumpToLineInView(item.line), [jumpToLineInView]);

  const getScrollElement = useCallback(
    () => viewRef.current?.scrollDOM ?? hostRef.current?.querySelector<HTMLElement>('.cm-scroller') ?? null,
    []
  );

  if (!activePath) {
    return (
      <div className="beread-empty-state">
        <span>选择一篇 Markdown 文档开始编辑</span>
        <div className="beread-empty-state-actions">
          <button type="button" className="beread-open-folder-btn" onClick={() => { void openFolderPicker(); }}>
            打开文件夹
          </button>
          <button type="button" className="beread-open-folder-btn" onClick={handleCreateNewNote}>
            新建笔记
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="beread-live-preview-shell" onMouseDown={handleShellMouseDown}>
      {isDocEmpty && (
        <button type="button" className="beread-lp-empty-placeholder" onClick={() => viewRef.current?.focus()}>
          输入内容，或按 / 插入块...
        </button>
      )}

      <div className="beread-live-preview-host" ref={hostRef} />

      <OverlayScrollbar getScrollElement={getScrollElement} />

      <EditorOutlineHost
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
        onToggleReplace={() => useVaultStore.getState().setInPageFindReplace(!inPageFind.showReplace)}
        onFindNext={handleFindNext}
        onFindPrev={handleFindPrev}
        onReplaceCurrent={handleFindReplaceCurrent}
        onReplaceAll={handleFindReplaceAll}
        onClose={handleFindClose}
      />

      {bubbleRect && !slashMenu && !wikilinkMenu && !linkPopover && !imagePopover && (
        <BubbleToolbar
          view={viewRef.current}
          rect={bubbleRect}
          onClose={() => setBubbleRect(null)}
          onOpenLinkPopover={() => { if (viewRef.current) handleOpenLinkPopoverFromSelection(viewRef.current); }}
          onSendToAi={() => { if (viewRef.current) handleSendSelectionToAi(viewRef.current); }}
        />
      )}

      {slashMenu && viewRef.current && (
        <SlashMenu
          view={createSlashCommitView(viewRef.current, slashMenu.slashFrom, undefined, () => {
            slashCommittedInClickRef.current = true;
          })}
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
          onSelect={(idx) => { if (viewRef.current) applyWikilinkSuggestion(viewRef.current, idx); }}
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
            closeLinkPopoverState();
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
