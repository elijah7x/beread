import {
  EditorSelection,
  type EditorState,
  type Extension,
  type Range,
  StateEffect,
  StateField,
  type Text,
  type Transaction,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import DOMPurify from 'dompurify';
import hljs, {
  ensureHljsLanguage,
  isSupportedHljsLanguage,
  normalizeHljsLanguage,
} from '../hljs';
import {
  LruCache,
  classifyMediaKind,
  createMediaCardDom,
  parseMediaEmbedMeta,
  renderKatexToHtml,
  stripMediaUrlHash,
} from '../richMedia';
import {
  findWikilinksInLine,
  resolveWikilinkTarget,
  stripInlineMarkdownForSlug,
  type ParsedWikilink,
} from '../../utils/markdownLink';
import {
  flattenNestedNoteEmbeds,
  renderMarkdownProse,
  sliceEmbedHeadingSection,
} from '../markdownRenderer';
import { readDocument, resolveLocalAssetUrl } from '../../services/bridge';
import { useVaultStore } from '../../stores/vaultStore';
import {
  attachPointerFreezeListeners,
  blockWidgetsBlocksFacet,
  clampPos,
  createActionButton,
  createBacktickCloseFinder,
  dispatchEffectsWithScrollAnchor,
  el,
  findBalancedParenEnd,
  hasOddLeadingBackslashes,
  parseMarkdownLinkTarget,
  pointerSelectingField,
  resolveDomPos,
  resolveLivePreviewMediaSource,
  selectionOverlaps,
  setPointerSelectingEffect,
  stopMouseDown,
  trimTrailingBareUrlPunctuation,
  type BlockDescriptor,
} from './blockWidgets';

export const forceRefreshInlineEffect = StateEffect.define<null>();
const settleInlineSelectionEffect = StateEffect.define<null>();

export interface LivePreviewLinkHit {
  from: number;
  to: number;
  label: string;
  href: string;
  rect: DOMRect;
}

export interface LivePreviewImageHit {
  from: number;
  to: number;
  alt: string;
  src: string;
  resolvedSrc: string;
  rect: DOMRect;
}

export interface LivePreviewWikilinkHit {
  from: number;
  to: number;
  wikilink: ParsedWikilink;
  rect: DOMRect;
}

interface InlineLivePreviewConfig {
  resolveAssetUrl: (rawSrc: string) => string;
  resolveWikilinkAsset?: (target: string) => string;
  readBinaryBase64?: (
    targetOrPath: string
  ) => Promise<{ base64: string; mime: string } | null>;
  onLinkClick: (hit: LivePreviewLinkHit, event: MouseEvent) => void;
  onImageClick?: (hit: LivePreviewImageHit) => void;
  onWikilinkClick?: (hit: LivePreviewWikilinkHit, event: MouseEvent) => void;
  getColorMode: () => 'light' | 'dark';
}

type CalloutTone =
  | 'note'
  | 'info'
  | 'abstract'
  | 'tip'
  | 'success'
  | 'question'
  | 'warning'
  | 'important'
  | 'danger'
  | 'example'
  | 'quote';

type CalloutIconId =
  | 'note'
  | 'info'
  | 'todo'
  | 'abstract'
  | 'tip'
  | 'success'
  | 'question'
  | 'warning'
  | 'important'
  | 'caution'
  | 'failure'
  | 'danger'
  | 'bug'
  | 'example'
  | 'quote';

interface CalloutMeta {
  label: string;
  tone: CalloutTone;
  icon: CalloutIconId;
}

const svgIcon = (body: string, sw = '1.5'): string =>
  `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const CALLOUT_ICON_SVGS: Record<CalloutIconId, string> = {
  note: svgIcon('<path d="M11.5 2.5a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2.5 13.5l1.1-3.3 7.9-7.7Z"/>'),
  info: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M8 7.5v3.5"/><circle cx="8" cy="5.2" r="0.6" fill="currentColor" stroke="none"/>'),
  todo: svgIcon('<rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/><path d="M5.2 8.2 7.1 10.1 11 6"/>'),
  abstract: svgIcon('<rect x="2.5" y="2.25" width="11" height="11.5" rx="2"/><path d="M5.25 5.5h5.5M5.25 8h5.5M5.25 10.5h3.5"/>'),
  tip: svgIcon('<path d="M8 2.25a4 4 0 0 0-2.25 7.3V11a1 1 0 0 0 1 1h2.5a1 1 0 0 0 1-1V9.55A4 4 0 0 0 8 2.25Z"/><path d="M6.25 13.75h3.5"/>'),
  success: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M5.25 8.2 7.1 10.1 11 6"/>', '1.6'),
  question: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M6.2 6.2a1.85 1.85 0 0 1 3.55.7c0 1.25-1.75 1.5-1.75 2.5"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor" stroke="none"/>'),
  warning: svgIcon('<path d="M7.15 2.75a1 1 0 0 1 1.7 0l5.15 9a1 1 0 0 1-.85 1.5H2.85a1 1 0 0 1-.85-1.5l5.15-9Z"/><path d="M8 6.25v3.25"/><circle cx="8" cy="11.25" r="0.6" fill="currentColor" stroke="none"/>'),
  important: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M8 4.75v4"/><circle cx="8" cy="11.1" r="0.65" fill="currentColor" stroke="none"/>'),
  caution: svgIcon('<path d="M5.6 2.25h4.8L13.75 5.6v4.8L10.4 13.75H5.6L2.25 10.4V5.6L5.6 2.25Z"/><path d="M8 5.25v3.5"/><circle cx="8" cy="11" r="0.6" fill="currentColor" stroke="none"/>'),
  failure: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5"/>', '1.6'),
  danger: svgIcon('<path d="M9 1.75 3.75 9h4L7 14.25 12.25 7h-4L9 1.75Z"/>'),
  bug: svgIcon('<rect x="5" y="5" width="6" height="7.5" rx="3"/><path d="M6.25 5V3.75a1.75 1.75 0 0 1 3.5 0V5M2.5 8h2.5M11 8h2.5M3.25 5.5 5 6.5M12.75 5.5 11 6.5M3.25 11.25 5 10.25M12.75 11.25 11 10.25"/>', '1.45'),
  example: svgIcon('<path d="M3 4.5h10M3 8h10M3 11.5h6.5"/>'),
  quote: svgIcon('<path d="M6.5 6.5H3.75a1 1 0 0 0-1 1v2.25a1 1 0 0 0 1 1h1.75a1 1 0 0 0 1-1V6.5Zm0 0c0-1.65-.9-2.75-2.5-3.25M13.25 6.5H10.5a1 1 0 0 0-1 1v2.25a1 1 0 0 0 1 1h1.75a1 1 0 0 0 1-1V6.5Zm0 0c0-1.65-.9-2.75-2.5-3.25"/>'),
};

const CALLOUT_TYPES: Record<string, CalloutMeta> = {
  note: { label: 'Note', tone: 'note', icon: 'note' },
  info: { label: 'Info', tone: 'info', icon: 'info' },
  todo: { label: 'Todo', tone: 'info', icon: 'todo' },
  abstract: { label: 'Abstract', tone: 'abstract', icon: 'abstract' },
  summary: { label: 'Summary', tone: 'abstract', icon: 'abstract' },
  tldr: { label: 'TL;DR', tone: 'abstract', icon: 'abstract' },
  tip: { label: 'Tip', tone: 'tip', icon: 'tip' },
  hint: { label: 'Hint', tone: 'tip', icon: 'tip' },
  success: { label: 'Success', tone: 'success', icon: 'success' },
  check: { label: 'Check', tone: 'success', icon: 'success' },
  done: { label: 'Done', tone: 'success', icon: 'success' },
  question: { label: 'Question', tone: 'question', icon: 'question' },
  help: { label: 'Help', tone: 'question', icon: 'question' },
  faq: { label: 'FAQ', tone: 'question', icon: 'question' },
  warning: { label: 'Warning', tone: 'warning', icon: 'warning' },
  attention: { label: 'Attention', tone: 'warning', icon: 'warning' },
  important: { label: 'Important', tone: 'important', icon: 'important' },
  caution: { label: 'Caution', tone: 'danger', icon: 'caution' },
  fail: { label: 'Fail', tone: 'danger', icon: 'failure' },
  failure: { label: 'Failure', tone: 'danger', icon: 'failure' },
  missing: { label: 'Missing', tone: 'danger', icon: 'failure' },
  danger: { label: 'Danger', tone: 'danger', icon: 'danger' },
  error: { label: 'Error', tone: 'danger', icon: 'failure' },
  bug: { label: 'Bug', tone: 'danger', icon: 'bug' },
  example: { label: 'Example', tone: 'example', icon: 'example' },
  quote: { label: 'Quote', tone: 'quote', icon: 'quote' },
  cite: { label: 'Cite', tone: 'quote', icon: 'quote' },
};

const CALLOUT_TYPE_KEYS = Object.keys(CALLOUT_TYPES);

const HEADING_LINE_CLASSES: Record<string, string> = {
  ATXHeading1: 'beread-lp-h1',
  ATXHeading2: 'beread-lp-h2',
  ATXHeading3: 'beread-lp-h3',
  ATXHeading4: 'beread-lp-h4',
  ATXHeading5: 'beread-lp-h5',
  ATXHeading6: 'beread-lp-h6',
};

const BLOCK_WIDGET_FENCE_LANGS = new Set(['mermaid', 'math', 'latex', 'tex', 'katex']);
const RICH_WIDGET_FENCE_LANGS = new Set(['diff', 'patch', 'dataview', 'dataviewjs']);

const MAX_HLJS_CHARS = 50_000;
const LARGE_CODE_DEBOUNCE_CHARS = 2048;
const LARGE_CODE_DEBOUNCE_MS = 120;
const MAX_FRONTMATTER_SCAN_LINES = 200;
const MAX_CALLOUT_LOOKBACK_LINES = 500;

const CALLOUT_LINE_RE =
  /^([ \t]*>[ \t]*)(\[!([A-Za-z]+)\])([+-])?(?:[ \t]+(.*))?[ \t]*$/;
const QUOTE_PREFIX_RE = /^([ \t]*(?:>[ \t]?)+)/;
const TASK_LINE_RE =
  /^([ \t]*(?:>[ \t]*)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+)(\[([ xX])\])(?=[ \t]|$)/;
const TASK_REST_RE =
  /^([ \t]*)((?:[-*+]|(\d+[.)]))[ \t]+)(\[([ xX])\])(?=[ \t]|$)/;
const UNORDERED_BULLET_RE = /^([ \t]*)([-*+])([ \t]+)/;
const ORDERED_LIST_RE = /^([ \t]*)(\d+[.)])([ \t]+)/;
const HARD_LINE_BREAK_TAIL_RE = /(?: {2,}|(?:^|[^\\])(?:\\\\)*\\)$/;
const HORIZONTAL_RULE_RE =
  /^ {0,3}(?:(-[ \t]*){3,}|(\*[ \t]*){3,}|(_[ \t]*){3,})$/;
const SAFE_INLINE_HTML_RE =
  /<(?:(kbd|mark|u|sup|sub|abbr)(?:\s+[^>]*)?>.*?<\/\1>|br\s*\/?>)/gi;
const FOOTNOTE_REF_RE = /\[\^([^\]\s]+)\]/g;
const TAG_PRECEDING_RE = /^[\s([{*_=~>（【「『《〈，。；：！？、“‘]$/;
const TAG_BODY_RE = /([\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*)/yu;
const TAG_HAS_NON_DIGIT_RE = /[\p{L}_]/u;
const TAG_PRIORITY_RE = /^p[0-3]$/i;
const BARE_URL_RE =
  /https?:\/\/[^\s<>[\]"`\u3000\u3001\uff08\uff09\u3010\u3011\u300a\u300b\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]+/gi;
const LEADING_BARE_URL_RE =
  /^https?:\/\/[^\s<>[\]"`\u3000\u3001\uff08\uff09\u3010\u3011\u300a\u300b\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]+/i;
const ANGLE_AUTOLINK_RE =
  /<((?:https?:\/\/|mailto:|file:\/\/\/|file:\/\/localhost\/)[^\s<>]+|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)>/gi;
const LINK_REF_DEF_LINE_RE =
  /^[ ]{0,3}\[([^\]\r\n]+)\]:[ \t]*(?:<([^<>\r\n]+)>|([^\s<>]+))?/;
const LINK_REF_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const LINE_INLINE_FIELD_RE =
  /^([ \t]*)([^:\s[\]()<>`,.;!?，。；！？、"'=/\\][^:\n[\]()<>`,.;!?，。；！？、"'=/\\]{0,63}?)::[ \t]+(.*)$/;
const BRACKET_INLINE_FIELD_RE =
  /\[([^[\]\n:][^[\]\n]{0,63}?)::[ \t]*([^[\]\n]+?)\]/y;
const PAREN_INLINE_FIELD_RE =
  /\(([^()\n:][^()\n]{0,63}?)::[ \t]*([^()\n]+?)\)/y;
const FENCE_LINE_START_RE = /^ {0,3}(?:`{3,}|~{3,})/;
const FRONTMATTER_DELIM_RE = /^(?:\uFEFF)?(?:---|\.\.\.)[ \t]*$/;
const CALLOUT_HEADER_START_RE = /^[ \t]*>[ \t]*\[!/;
const OBS_COMMENT_FENCE_RE = /^ {0,3}%%/;

const LIST_INDENT_STEP_PX = 24;
const BULLET_HANG_PX = 23;
const CHECKBOX_HANG_PX = 23;
const QUOTE_BASE_INDENT_PX = 34;
const QUOTE_NESTED_STEP_PX = 26;
const CALLOUT_INDENT_PX = 26;
const BULLET_SYMBOLS = ['•', '◦', '▪'] as const;

function stripLeadingBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function lineTextWithoutBom(doc: Text, ln: number): string {
  const text = doc.line(ln).text;
  return ln === 1 && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isQuoteBodyPosInsideMarkdownList(
  tree: ReturnType<typeof syntaxTree>,
  lineFrom: number,
  prefixLen: number,
  bodyText: string
): boolean {
  const firstNonWs = bodyText.search(/\S/);
  const probePos = lineFrom + prefixLen + (firstNonWs >= 0 ? firstNonWs : 0);
  let cur: { name: string; parent: { name: string; parent: any } | null } | null =
    tree.resolveInner(probePos, 1);
  while (cur) {
    const name = cur.name;
    if (name === 'ListItem' || name === 'BulletList' || name === 'OrderedList') return true;
    if (name === 'Document') break;
    cur = cur.parent;
  }
  return false;
}

export function isCalloutLastLine(doc: Text, ln: number): boolean {
  if (ln >= doc.lines) return true;
  const nextText = doc.line(ln + 1).text;
  if (!QUOTE_PREFIX_RE.test(nextText)) return true;
  const m = nextText.match(CALLOUT_LINE_RE);
  return Boolean(m && CALLOUT_TYPES[m[3].toLowerCase()]);
}

export function isPlainQuoteFirstLine(
  doc: Text,
  ln: number,
  frontmatterEndLine = 0
): boolean {
  if (ln <= 1 || ln <= frontmatterEndLine + 1) return true;
  const prevText = lineTextWithoutBom(doc, ln - 1);
  if (!QUOTE_PREFIX_RE.test(prevText)) return true;
  const m = prevText.match(CALLOUT_LINE_RE);
  return Boolean(m && CALLOUT_TYPES[m[3].toLowerCase()]);
}

export const isPlainQuoteLastLine = isCalloutLastLine;

export function computeListIndentLevel(indent: string): number {
  let spaces = 0;
  for (let i = 0; i < indent.length; i++) {
    spaces += indent.charCodeAt(i) === 9 /* \t */ ? 4 : 1;
  }
  return Math.floor(spaces / 2);
}

function computeOrderedMarkerHangPx(olMarker: string): number {
  return Math.max(23, Math.max(1, olMarker.length - 1) * 9 + 14);
}

function isLineInsideBlockWidget(
  blocks: readonly BlockDescriptor[],
  lineFrom: number,
  lineTo: number
): boolean {
  if (blocks.length === 0) return false;
  let lo = 0;
  let hi = blocks.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid].from <= lineTo) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidateIdx !== -1 && blocks[candidateIdx].to >= lineFrom;
}

// ---------------------------------------------------------------------------
// Document link references StateField & cached decorations
// ---------------------------------------------------------------------------

function normalizeLinkRefLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function linesCouldAffectLinkRefs(doc: Text, startLine: number, endLine: number): boolean {
  if (startLine > 1) {
    const prevText = lineTextWithoutBom(doc, startLine - 1);
    if (prevText.includes(']:')) {
      const m = prevText.match(LINK_REF_DEF_LINE_RE);
      if (m && !(m[2] ?? m[3] ?? '').trim()) return true;
    }
  }
  for (let ln = startLine; ln <= endLine; ln++) {
    const text = lineTextWithoutBom(doc, ln);
    if (LINK_REF_FENCE_RE.test(text) || (text.includes(']:') && LINK_REF_DEF_LINE_RE.test(text))) {
      return true;
    }
  }
  return false;
}

function computeDocumentLinkReferences(
  doc: Text,
  frontmatterEndLine: number
): Map<string, string> {
  const refs = new Map<string, string>();
  let openFence: { char: string; len: number } | null = null;

  for (let ln = frontmatterEndLine + 1; ln <= doc.lines; ln++) {
    const text = lineTextWithoutBom(doc, ln);
    const fenceMatch = text.match(LINK_REF_FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!openFence) {
        openFence = { char: marker[0], len: marker.length };
      } else if (
        marker[0] === openFence.char &&
        marker.length >= openFence.len &&
        text.slice(fenceMatch[0].length).trim().length === 0
      ) {
        openFence = null;
      }
      continue;
    }
    if (openFence || !text.includes(']:')) continue;
    const defMatch = text.match(LINK_REF_DEF_LINE_RE);
    if (!defMatch) continue;
    const rawLabel = defMatch[1];
    if (!rawLabel || rawLabel.startsWith('^')) continue;

    let href = (defMatch[2] ?? defMatch[3] ?? '').trim();
    if (!href && ln < doc.lines) {
      const nextMatch = doc.line(ln + 1).text.trim().match(/^(?:<([^<>\r\n]+)>|([^\s<>]+))/);
      if (nextMatch) href = (nextMatch[1] ?? nextMatch[2] ?? '').trim();
    }
    if (!href || /^\s*(?:javascript|vbscript):/i.test(href)) continue;

    const key = normalizeLinkRefLabel(rawLabel);
    if (key && !refs.has(key)) refs.set(key, href);
  }
  return refs;
}

function findFrontmatterEndLineFromDoc(doc: Text): number {
  if (doc.lines < 2 || !/^(?:\uFEFF)?---[ \t]*$/.test(doc.line(1).text)) return 0;
  const limit = Math.min(doc.lines, MAX_FRONTMATTER_SCAN_LINES);
  for (let ln = 2; ln <= limit; ln++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(ln).text)) return ln;
  }
  return 0;
}

export const documentLinkRefsField = StateField.define<Map<string, string>>({
  create: (state) =>
    computeDocumentLinkReferences(state.doc, findFrontmatterEndLineFromDoc(state.doc)),
  update(value, tr) {
    if (!tr.docChanged) return value;
    const oldDoc = tr.startState.doc;
    const newDoc = tr.state.doc;
    const oldFmEnd = findFrontmatterEndLineFromDoc(oldDoc);
    const newFmEnd = findFrontmatterEndLineFromDoc(newDoc);
    if (oldFmEnd !== newFmEnd) return computeDocumentLinkReferences(newDoc, newFmEnd);
    let needsRecompute = false;
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      if (needsRecompute) return;
      if (
        linesCouldAffectLinkRefs(oldDoc, oldDoc.lineAt(fromA).number, oldDoc.lineAt(toA).number) ||
        linesCouldAffectLinkRefs(newDoc, newDoc.lineAt(fromB).number, newDoc.lineAt(toB).number)
      ) {
        needsRecompute = true;
      }
    });
    return needsRecompute ? computeDocumentLinkReferences(newDoc, newFmEnd) : value;
  },
});

const markDecorationCache = new Map<string, Decoration>();
const lineDecorationCache = new Map<string, Decoration>();
const EMPTY_REPLACE_DECO = Decoration.replace({});

function getCachedMarkDecoration(className: string): Decoration {
  let deco = markDecorationCache.get(className);
  if (!deco) {
    deco = Decoration.mark({ class: className });
    markDecorationCache.set(className, deco);
  }
  return deco;
}

function getCachedLineDecoration(className: string): Decoration {
  let deco = lineDecorationCache.get(className);
  if (!deco) {
    deco = Decoration.line({ class: className });
    lineDecorationCache.set(className, deco);
  }
  return deco;
}

function createLinkMark(href: string, label: string, kind?: string): Decoration {
  const attributes: Record<string, string> = {
    'data-lp-link': 'true',
    'data-lp-href': href,
    'data-lp-label': label,
  };
  if (kind) attributes['data-lp-link-kind'] = kind;
  return Decoration.mark({ class: 'beread-lp-link', attributes });
}

function selectionOverlapsRange(state: EditorState, from: number, to: number): boolean {
  return selectionOverlaps(state.selection, from, to);
}

function selectionStrictlyInside(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.empty ? r.from > from && r.from < to : r.from < to && r.to > from) return true;
  }
  return false;
}

function selectionTouchesPrefix(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.empty ? r.from >= from && r.from < to : r.from < to && r.to > from) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Inline caches (KaTeX, safe inline HTML, highlight.js spans, note embeds)
// ---------------------------------------------------------------------------

const SAFE_INLINE_HTML_PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'kbd', 'mark', 'u', 'sup', 'sub', 'abbr', 'br', 'b', 'i', 'em', 'strong', 'code', 'span',
  ],
  ALLOWED_ATTR: ['class', 'title', 'data-tooltip', 'aria-label', 'tabindex'],
};

const inlineKatexSyncCache = new LruCache<string, string>(400);
const inlineHtmlSanitizeCache = new LruCache<string, string>(256);

interface HljsTokenSpan {
  from: number;
  to: number;
  className: string;
}
const hljsSpanCache = new LruCache<string, HljsTokenSpan[]>(128);
const mediaNaturalSizeCache = new LruCache<string, { width: number; height: number }>(256);

function decodedEntityLength(str: string, start: number, end: number): number {
  let len = 0;
  for (let i = start; i < end; ) {
    if (str.charCodeAt(i) === 38 /* & */) {
      const semi = str.indexOf(';', i + 1);
      if (semi !== -1 && semi < end && semi - i <= 12) {
        const entity = str.slice(i + 1, semi);
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const cp = parseInt(entity.slice(2), 16);
          len += Number.isFinite(cp) && cp > 0xffff ? 2 : 1;
        } else if (entity.startsWith('#')) {
          const cp = parseInt(entity.slice(1), 10);
          len += Number.isFinite(cp) && cp > 0xffff ? 2 : 1;
        } else {
          len += 1;
        }
        i = semi + 1;
        continue;
      }
    }
    len += 1;
    i += 1;
  }
  return len;
}

function enhanceInlineAbbrHtml(rawHtml: string): string {
  if (!/<abbr\b/i.test(rawHtml)) return rawHtml;
  return rawHtml.replace(/<abbr\b([^>]*)>/gi, (full, attrsRaw: string) => {
    const titleMatch = attrsRaw.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!titleMatch) return full;
    const escapedTooltip = (titleMatch[1] ?? titleMatch[2] ?? '').replace(/"/g, '&quot;');
    let attrs = attrsRaw;

    const classMatch = attrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (classMatch) {
      const existing = (classMatch[1] ?? classMatch[2] ?? '').trim();
      const parts = existing ? existing.split(/\s+/) : [];
      if (!parts.includes('beread-abbr')) {
        parts.push('beread-abbr');
        attrs = attrs.replace(
          /\bclass\s*=\s*(?:"[^"]*"|'[^']*')/i,
          `class="${parts.join(' ').replace(/"/g, '&quot;')}"`
        );
      }
    } else {
      attrs += ' class="beread-abbr"';
    }

    if (!/\bdata-tooltip\s*=/i.test(attrs)) attrs += ` data-tooltip="${escapedTooltip}"`;
    if (!/\baria-label\s*=/i.test(attrs)) attrs += ` aria-label="${escapedTooltip}"`;
    if (!/\btabindex\s*=/i.test(attrs)) attrs += ' tabindex="0"';
    return `<abbr${attrs}>`;
  });
}

function sanitizeSafeInlineHtml(rawHtml: string): string {
  const cached = inlineHtmlSanitizeCache.get(rawHtml);
  if (cached !== undefined) return cached;
  const sanitized = DOMPurify.sanitize(
    enhanceInlineAbbrHtml(rawHtml),
    SAFE_INLINE_HTML_PURIFY_CONFIG
  );
  inlineHtmlSanitizeCache.set(rawHtml, sanitized);
  return sanitized;
}

function getHljsTokenSpans(code: string, language: string): HljsTokenSpan[] {
  const cacheKey = `${language}\0${code}`;
  const cached = hljsSpanCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const spans: HljsTokenSpan[] = [];
  try {
    const highlighted = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    const classStack: string[] = [];
    let pos = 0;
    let relOffset = 0;

    while (pos < highlighted.length && relOffset < code.length) {
      if (highlighted.charCodeAt(pos) === 60 /* < */) {
        const gt = highlighted.indexOf('>', pos + 1);
        if (gt === -1) break;
        const tag = highlighted.slice(pos + 1, gt);
        if (tag.startsWith('/')) {
          classStack.pop();
        } else {
          const clsMatch = tag.match(/class="([^"]+)"/);
          classStack.push(clsMatch ? clsMatch[1] : '');
        }
        pos = gt + 1;
      } else {
        const nextLt = highlighted.indexOf('<', pos);
        const end = nextLt === -1 ? highlighted.length : nextLt;
        const decodedLen = decodedEntityLength(highlighted, pos, end);
        let activeClass = '';
        for (let i = classStack.length - 1; i >= 0; i--) {
          if (classStack[i]) {
            activeClass = classStack[i];
            break;
          }
        }
        if (activeClass && decodedLen > 0) {
          const to = Math.min(code.length, relOffset + decodedLen);
          if (to > relOffset) spans.push({ from: relOffset, to, className: activeClass });
        }
        relOffset += decodedLen;
        pos = end;
      }
    }
  } catch {
    return spans;
  }

  hljsSpanCache.set(cacheKey, spans);
  return spans;
}

function collectHljsDecorations(
  code: string,
  language: string,
  baseOffset: number,
  maxOffset: number,
  visFrom: number,
  visTo: number,
  out: Range<Decoration>[],
  onMissingLanguage?: (lang: string) => void
): void {
  if (!code || code.length > MAX_HLJS_CHARS) return;
  const resolvedLang = hljs.getLanguage(language) ? language : normalizeHljsLanguage(language);
  if (!resolvedLang) return;
  if (!hljs.getLanguage(resolvedLang)) {
    if (isSupportedHljsLanguage(language)) onMissingLanguage?.(resolvedLang);
    return;
  }
  for (const span of getHljsTokenSpans(code, resolvedLang)) {
    const from = baseOffset + span.from;
    if (from >= maxOffset) break;
    const to = Math.min(maxOffset, baseOffset + span.to);
    if (to > from && to > visFrom && from < visTo) {
      out.push(getCachedMarkDecoration(span.className).range(from, to));
    }
  }
}

function isStructuralBoundaryLine(text: string): boolean {
  const clean = stripLeadingBom(text);
  return (
    FENCE_LINE_START_RE.test(clean) ||
    FRONTMATTER_DELIM_RE.test(clean) ||
    CALLOUT_HEADER_START_RE.test(clean) ||
    OBS_COMMENT_FENCE_RE.test(clean)
  );
}

function parseImageToken(raw: string): { alt: string; src: string } | null {
  if (!raw.startsWith('![') || !raw.endsWith(')')) return null;
  const closeBracket = raw.indexOf('](');
  if (closeBracket === -1) return null;
  const alt = raw.slice(2, closeBracket);
  const { href: src } = parseMarkdownLinkTarget(raw.slice(closeBracket + 2, -1));
  return src ? { alt, src } : null;
}

function pickClosestMatch(
  matches: ReadonlyArray<{ from: number; to: number }>,
  pos: number
): { from: number; to: number } | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  let best = matches[0];
  let bestDist = Infinity;
  for (const m of matches) {
    if (pos >= m.from && pos <= m.to) return m;
    const dist = Math.min(Math.abs(pos - m.from), Math.abs(pos - m.to));
    if (dist < bestDist) {
      best = m;
      bestDist = dist;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Inline Widgets
// ---------------------------------------------------------------------------

class MathInlineWidget extends WidgetType {
  constructor(private readonly tex: string) {
    super();
  }

  eq(other: MathInlineWidget): boolean {
    return other.tex === this.tex;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    const cached = inlineKatexSyncCache.get(this.tex);
    if (cached !== undefined) {
      span.className = 'beread-lp-math-inline beread-math-rendered';
      span.innerHTML = cached;
      return span;
    }

    span.className = 'beread-lp-math-inline beread-math-pending';
    span.textContent = this.tex;
    const tex = this.tex;

    void renderKatexToHtml(tex, false).then((result) => {
      if (result.html && !result.error) inlineKatexSyncCache.set(tex, result.html);
      if (!span.isConnected) return;
      span.classList.remove('beread-math-pending');
      if (result.error || !result.html) {
        span.classList.add('beread-math-error');
        span.textContent = `$${tex}$`;
        if (result.error) span.setAttribute('title', result.error);
      } else {
        span.classList.add('beread-math-rendered');
        span.innerHTML = result.html;
      }
      view.requestMeasure();
    });
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class InlineHtmlWidget extends WidgetType {
  constructor(private readonly rawHtml: string) {
    super();
  }

  eq(other: InlineHtmlWidget): boolean {
    return other.rawHtml === this.rawHtml;
  }

  toDOM(): HTMLElement {
    const span = el('span', 'beread-lp-inline-html');
    span.innerHTML = sanitizeSafeInlineHtml(this.rawHtml);
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const NOTE_EMBED_MAX_LINES = 8;
const NOTE_EMBED_MAX_CHARS = 480;
const NOTE_EMBED_CACHE_MAX = 64;

const noteEmbedContentCache = new Map<string, { revision: number; content: string }>();

function getFileRevisionForPath(
  vaultState: ReturnType<typeof useVaultStore.getState>,
  absolutePath: string | null
): number {
  return absolutePath ? (vaultState.fileRevisionByPath?.[absolutePath] ?? 0) : 0;
}

function getCachedNoteEmbedContent(path: string, revision: number): string | undefined {
  const entry = noteEmbedContentCache.get(path);
  if (!entry) return undefined;
  if (entry.revision !== revision) {
    noteEmbedContentCache.delete(path);
    return undefined;
  }
  return entry.content;
}

function cacheNoteEmbedContent(path: string, revision: number, content: string): void {
  noteEmbedContentCache.delete(path);
  noteEmbedContentCache.set(path, { revision, content });
  if (noteEmbedContentCache.size > NOTE_EMBED_CACHE_MAX) {
    const oldest = noteEmbedContentCache.keys().next().value;
    if (oldest !== undefined) noteEmbedContentCache.delete(oldest);
  }
}

function extractNoteEmbedTitle(parsed: ParsedWikilink): string {
  if (parsed.alias) return parsed.alias;
  if (parsed.target) {
    const normalized = parsed.target.replace(/\\/g, '/').replace(/\/+$/, '');
    const base = normalized.slice(normalized.lastIndexOf('/') + 1);
    return base.replace(/\.(?:md|markdown|mdx)$/i, '') || base;
  }
  return parsed.heading ? `#${parsed.heading}` : parsed.displayText;
}

function extractNoteEmbedExcerptMarkdown(
  rawContent: string,
  heading: string
): { markdown: string; missingHeading: boolean } {
  let body = rawContent
    .replace(/^\uFEFF/, '')
    .replace(/^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, '');

  let sectionText = body.replace(/\r\n?/g, '\n');
  const trimmedHeading = heading.trim();
  if (trimmedHeading.length > 0) {
    const sliced = sliceEmbedHeadingSection(sectionText, trimmedHeading);
    if (sliced === null) return { markdown: '', missingHeading: true };
    sectionText = sliced;
  }

  const sectionLines = flattenNestedNoteEmbeds(sectionText).split('\n');
  const outLines: string[] = [];
  let charCount = 0;
  let nonEmptyCount = 0;
  let truncated = false;

  for (const rawLine of sectionLines) {
    if (rawLine.trim().length === 0) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') outLines.push('');
      continue;
    }
    if (nonEmptyCount >= NOTE_EMBED_MAX_LINES || charCount >= NOTE_EMBED_MAX_CHARS) {
      truncated = true;
      break;
    }
    const remaining = NOTE_EMBED_MAX_CHARS - charCount;
    if (rawLine.length > remaining) {
      outLines.push(`${rawLine.slice(0, Math.max(24, remaining)).trimEnd()}…`);
      truncated = true;
      break;
    }
    outLines.push(rawLine);
    charCount += rawLine.length;
    nonEmptyCount += 1;
  }

  while (outLines.length > 0 && outLines[outLines.length - 1] === '') outLines.pop();
  if (truncated && outLines.length > 0 && !outLines[outLines.length - 1].endsWith('…')) {
    outLines[outLines.length - 1] += '…';
  }
  return { markdown: outLines.join('\n').trim(), missingHeading: false };
}

function resolveLiveWikilinkRange(
  view: EditorView,
  targetEl: HTMLElement,
  raw: string
): { from: number; to: number } | null {
  const doc = view.state.doc;
  try {
    const pos = clampPos(view.posAtDOM(targetEl), doc.length);
    const line = doc.lineAt(pos);
    const matches = findWikilinksInLine(line.text)
      .filter((wl) => wl.raw === raw)
      .map((wl) => ({ from: line.from + wl.from, to: line.from + wl.to }));
    const picked = pickClosestMatch(matches, pos);
    if (picked) return picked;
    if (pos + raw.length <= doc.length && doc.sliceString(pos, pos + raw.length) === raw) {
      return { from: pos, to: pos + raw.length };
    }
  } catch {
    // Ignore if widget is no longer attached
  }
  return null;
}

class WikilinkWidget extends WidgetType {
  constructor(
    private readonly wikilink: ParsedWikilink,
    private readonly onWikilinkClick?: (hit: LivePreviewWikilinkHit, event: MouseEvent) => void,
    private readonly isUnresolved = false
  ) {
    super();
  }

  eq(other: WikilinkWidget): boolean {
    return (
      other.wikilink.raw === this.wikilink.raw &&
      other.wikilink.displayText === this.wikilink.displayText &&
      other.wikilink.target === this.wikilink.target &&
      other.wikilink.heading === this.wikilink.heading &&
      other.wikilink.isEmbed === this.wikilink.isEmbed &&
      other.isUnresolved === this.isUnresolved
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const mediaKind = this.wikilink.target ? classifyMediaKind(this.wikilink.target) : null;
    const isMediaLink = mediaKind !== null;

    let cls = 'beread-lp-wikilink';
    if (this.wikilink.isEmbed) cls += ' is-embed';
    if (this.isUnresolved && !isMediaLink) cls += ' is-unresolved';
    if (isMediaLink) cls += ' is-media';

    const targetHint = `${this.wikilink.target}${this.wikilink.heading ? `#${this.wikilink.heading}` : ''}`;
    const attrs: Record<string, string> = {
      'data-wikilink-raw': this.wikilink.raw,
      title: isMediaLink
        ? `${targetHint}（点击编辑源码）`
        : targetHint
          ? `${targetHint}（Alt+点击编辑）`
          : 'Alt+点击编辑',
      ...(isMediaLink
        ? { 'data-media-kind': mediaKind, 'data-media-target': this.wikilink.target }
        : {
            role: 'link',
            'data-wikilink-target': this.wikilink.target,
            'data-wikilink-heading': this.wikilink.heading,
          }),
    };
    const span = el('span', cls, this.wikilink.displayText, attrs);

    let downPos: { x: number; y: number } | null = null;
    span.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      stopMouseDown(e);
      if (e.altKey || isMediaLink) {
        downPos = null;
        const range = resolveLiveWikilinkRange(view, span, this.wikilink.raw);
        if (range) {
          view.dispatch({
            selection: EditorSelection.cursor(
              Math.min(range.to, range.from + (this.wikilink.isEmbed ? 3 : 2))
            ),
            effects: forceRefreshInlineEffect.of(null),
          });
          view.focus();
        }
        return;
      }
      downPos = { x: e.clientX, y: e.clientY };
    });

    span.addEventListener('click', (e) => {
      if (e.button !== 0 || e.altKey || isMediaLink) return;
      const start = downPos;
      downPos = null;
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;
      stopMouseDown(e);
      const range = resolveLiveWikilinkRange(view, span, this.wikilink.raw);
      if (!range) return;
      this.onWikilinkClick?.(
        {
          from: range.from,
          to: range.to,
          wikilink: this.wikilink,
          rect: span.getBoundingClientRect(),
        },
        e
      );
    });
    return span;
  }

  ignoreEvent(event: Event): boolean {
    return (
      event instanceof MouseEvent &&
      (event.type === 'mousedown' || event.type === 'click') &&
      event.button === 0
    );
  }
}

class TagWidget extends WidgetType {
  constructor(
    private readonly tag: string,
    private readonly priority: string
  ) {
    super();
  }

  eq(other: TagWidget): boolean {
    return other.tag === this.tag && other.priority === this.priority;
  }

  toDOM(): HTMLElement {
    const span = el('span', 'beread-tag beread-lp-tag', undefined, {
      'data-tag': this.tag,
      'data-tag-priority': this.priority,
    });
    span.appendChild(el('span', 'beread-tag-hash', '#'));
    const segments = this.tag.split('/');
    for (let i = 0; i < segments.length; i++) {
      if (i > 0) span.appendChild(el('span', 'beread-tag-sep', '/'));
      span.appendChild(
        el('span', i < segments.length - 1 ? 'beread-tag-parent' : 'beread-tag-leaf', segments[i])
      );
    }
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class InlineFieldWidget extends WidgetType {
  constructor(
    private readonly key: string,
    private readonly value: string
  ) {
    super();
  }

  eq(other: InlineFieldWidget): boolean {
    return other.key === this.key && other.value === this.value;
  }

  toDOM(): HTMLElement {
    const wrap = el('span', 'beread-inline-field beread-lp-inline-field', undefined, {
      'data-field-key': this.key,
    });
    wrap.append(
      el('span', 'beread-inline-field-key', this.key),
      el('span', 'beread-inline-field-val', this.value)
    );
    return wrap;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const NOTE_EMBED_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.25h5.25L12.5 5.5v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z"/><path d="M9 2.25V5.75h3.5"/><path d="M5.5 8.5h5M5.5 11h3.5"/></svg>';

class NoteEmbedCardWidget extends WidgetType {
  constructor(
    private readonly wikilink: ParsedWikilink,
    private readonly resolvedPath: string | null,
    private readonly isResolved: boolean,
    private readonly fileRevision: number,
    private readonly onWikilinkClick?: (hit: LivePreviewWikilinkHit, event: MouseEvent) => void
  ) {
    super();
  }

  eq(other: NoteEmbedCardWidget): boolean {
    return (
      other.wikilink.raw === this.wikilink.raw &&
      other.wikilink.target === this.wikilink.target &&
      other.wikilink.heading === this.wikilink.heading &&
      other.wikilink.alias === this.wikilink.alias &&
      other.wikilink.displayText === this.wikilink.displayText &&
      other.resolvedPath === this.resolvedPath &&
      other.isResolved === this.isResolved &&
      other.fileRevision === this.fileRevision
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('div', 'beread-lp-embed-wrap');
    const card = el(
      'div',
      this.isResolved
        ? 'beread-embed-card beread-lp-embed-card'
        : 'beread-embed-card beread-lp-embed-card is-missing',
      undefined,
      {
        'data-embed-target': this.wikilink.target,
        'data-embed-heading': this.wikilink.heading,
        'data-embed-alias': this.wikilink.alias,
        'data-wikilink-raw': this.wikilink.raw,
        ...(this.resolvedPath ? { 'data-embed-path': this.resolvedPath } : {}),
      }
    );

    const header = el('div', 'beread-embed-header');
    const icon = el('span', 'beread-embed-icon', undefined, { 'aria-hidden': 'true' });
    icon.innerHTML = NOTE_EMBED_ICON_SVG;
    header.append(icon, el('span', 'beread-embed-title', extractNoteEmbedTitle(this.wikilink)));
    if (this.wikilink.heading && this.wikilink.target) {
      header.appendChild(el('span', 'beread-embed-heading', `#${this.wikilink.heading}`));
    }

    const openBtn = createActionButton(
      'beread-embed-open-btn',
      '打开笔记',
      (e) => {
        if (e.button !== 0) return;
        const range = resolveLiveWikilinkRange(view, wrap, this.wikilink.raw);
        this.onWikilinkClick?.(
          {
            from: range ? range.from : 0,
            to: range ? range.to : Math.min(view.state.doc.length, this.wikilink.raw.length),
            wikilink: this.wikilink,
            rect: card.getBoundingClientRect(),
          },
          e
        );
      },
      {
        attrs: {
          'data-wikilink-target': this.wikilink.target,
          'data-wikilink-heading': this.wikilink.heading,
        },
      }
    );
    openBtn.addEventListener('mousedown', (e) => {
      if (e.button === 0) stopMouseDown(e);
    });
    header.appendChild(openBtn);
    card.appendChild(header);

    const body = el('div', 'beread-embed-body');
    const renderExcerptContent = (rawContent: string, targetPath: string) => {
      const excerpt = extractNoteEmbedExcerptMarkdown(rawContent, this.wikilink.heading);
      if (excerpt.missingHeading) {
        card.classList.add('is-missing');
        body.replaceChildren(
          el('div', 'beread-embed-missing', `未找到章节「#${this.wikilink.heading}」`)
        );
        return;
      }
      card.classList.remove('is-missing');
      if (!excerpt.markdown) {
        body.innerHTML = '<p class="beread-embed-empty">空笔记</p>';
        return;
      }
      const { vaultPath: vPath, tree: vTree } = useVaultStore.getState();
      body.innerHTML = renderMarkdownProse(excerpt.markdown, {
        stripFrontmatter: true,
        resolveAssetUrl: (rawSrc: string) => resolveLocalAssetUrl(rawSrc, targetPath, vPath),
        resolveWikilinkAsset: (rawTarget: string) => {
          if (vTree.length > 0) {
            const resolvedAsset = resolveWikilinkTarget(rawTarget, '', vTree, targetPath, vPath);
            if (resolvedAsset.exists && resolvedAsset.path) {
              return resolveLocalAssetUrl(resolvedAsset.path, targetPath, vPath);
            }
          }
          return resolveLocalAssetUrl(rawTarget, targetPath, vPath);
        },
        isNoteResolved: (rawTarget: string) => {
          const trimmedTarget = rawTarget.trim();
          return (
            !trimmedTarget ||
            resolveWikilinkTarget(trimmedTarget, '', vTree, targetPath, vPath).exists
          );
        },
      });
    };

    if (!this.isResolved || !this.resolvedPath) {
      body.appendChild(
        el(
          'div',
          'beread-embed-missing',
          `未找到嵌入笔记「${this.wikilink.target || this.wikilink.displayText}」`
        )
      );
    } else {
      const vaultState = useVaultStore.getState();
      const targetPath = this.resolvedPath;
      const targetRevision = this.fileRevision;
      const immediateContent =
        targetPath === vaultState.activePath
          ? vaultState.content
          : vaultState.tabDocs[targetPath]?.loaded
            ? vaultState.tabDocs[targetPath].content
            : getCachedNoteEmbedContent(targetPath, targetRevision);

      if (immediateContent !== undefined) {
        renderExcerptContent(immediateContent, targetPath);
      } else {
        body.appendChild(el('div', 'beread-embed-loading', '正在加载嵌入预览…'));
        void readDocument(targetPath)
          .then((result) => {
            cacheNoteEmbedContent(targetPath, targetRevision, result.content);
            if (!card.isConnected) return;
            renderExcerptContent(result.content, targetPath);
            view.requestMeasure();
          })
          .catch(() => {
            if (!card.isConnected) return;
            card.classList.add('is-missing');
            body.replaceChildren(
              el(
                'div',
                'beread-embed-missing',
                `无法读取嵌入笔记「${extractNoteEmbedTitle(this.wikilink)}」`
              )
            );
            view.requestMeasure();
          });
      }
    }

    card.appendChild(body);
    card.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest('button, a')) return;
      stopMouseDown(e);
      const range = resolveLiveWikilinkRange(view, wrap, this.wikilink.raw);
      if (range) {
        view.dispatch({
          selection: EditorSelection.cursor(Math.min(range.to, range.from + 3)),
          effects: forceRefreshInlineEffect.of(null),
        });
        view.focus();
      }
    });

    wrap.appendChild(card);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    if (
      event instanceof MouseEvent &&
      (event.type === 'mousedown' || event.type === 'click') &&
      event.button === 0
    ) {
      return Boolean((event.target as HTMLElement | null)?.closest('.beread-lp-embed-card'));
    }
    return false;
  }
}

const DEFAULT_MEDIA_MAX_WIDTH_PX = 720;

function cacheMediaNaturalSize(url: string, width: number, height: number): void {
  if (url && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    mediaNaturalSizeCache.set(url, { width, height });
  }
}

function resolveLiveImageRange(
  view: EditorView,
  widgetRoot: HTMLElement,
  rawAlt: string,
  src: string,
  fallbackFrom: number,
  fallbackTo: number,
  wikilinkRaw?: string
): { from: number; to: number } {
  if (wikilinkRaw) {
    return resolveLiveWikilinkRange(view, widgetRoot, wikilinkRaw) ?? {
      from: fallbackFrom,
      to: fallbackTo,
    };
  }
  const doc = view.state.doc;
  try {
    const pos = clampPos(view.posAtDOM(widgetRoot), doc.length);
    const line = doc.lineAt(pos);
    const text = line.text;
    const matches: Array<{ from: number; to: number }> = [];
    const parenCache = new Map<number, number>();

    let searchFrom = 0;
    while (searchFrom < text.length) {
      const start = text.indexOf('![', searchFrom);
      if (start === -1) break;
      const closeBracket = text.indexOf('](', start + 2);
      if (closeBracket === -1) break;
      const endParen = findBalancedParenEnd(text, closeBracket + 1, true, parenCache);
      if (endParen !== -1) {
        const parsed = parseImageToken(text.slice(start, endParen + 1));
        if (parsed && parsed.alt === rawAlt && parsed.src === src) {
          matches.push({ from: line.from + start, to: line.from + endParen + 1 });
        }
        searchFrom = endParen + 1;
      } else {
        searchFrom = closeBracket + 2;
      }
    }
    const picked = pickClosestMatch(matches, pos);
    if (picked) return picked;
  } catch {
    // Fall back to stored offsets
  }
  return { from: fallbackFrom, to: fallbackTo };
}

class ImageInlineWidget extends WidgetType {
  private readonly rawAlt: string;

  constructor(
    private readonly from: number,
    private readonly to: number,
    private readonly alt: string,
    private readonly src: string,
    private readonly resolvedSrc: string,
    private readonly onImageClick?: (hit: LivePreviewImageHit) => void,
    private readonly widthPx?: number,
    private readonly wikilinkRaw?: string,
    rawAlt?: string,
    private readonly heightPx?: number
  ) {
    super();
    this.rawAlt = rawAlt ?? alt;
  }

  get estimatedHeight(): number {
    const wrapOverhead = 20;
    const natural = mediaNaturalSizeCache.get(this.resolvedSrc);
    if (natural && natural.width > 0 && natural.height > 0) {
      const displayWidth = Math.min(
        this.widthPx && this.widthPx > 0 ? this.widthPx : natural.width,
        DEFAULT_MEDIA_MAX_WIDTH_PX
      );
      const displayHeight =
        this.heightPx && this.heightPx > 0 && !(this.widthPx && this.widthPx > 0)
          ? this.heightPx
          : Math.round(displayWidth * (natural.height / natural.width));
      return Math.max(24, displayHeight) + wrapOverhead;
    }
    if (this.heightPx && this.heightPx > 0) {
      return Math.max(24, Math.round(this.heightPx)) + wrapOverhead;
    }
    if (this.widthPx && this.widthPx > 0) {
      return (
        Math.max(24, Math.round(Math.min(this.widthPx, DEFAULT_MEDIA_MAX_WIDTH_PX) * 0.625)) +
        wrapOverhead
      );
    }
    return -1;
  }

  eq(other: ImageInlineWidget): boolean {
    return (
      other.alt === this.alt &&
      other.rawAlt === this.rawAlt &&
      other.src === this.src &&
      other.resolvedSrc === this.resolvedSrc &&
      other.widthPx === this.widthPx &&
      other.heightPx === this.heightPx &&
      other.wikilinkRaw === this.wikilinkRaw
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('div', 'beread-lp-image-wrap');
    const card = el('span', 'beread-lp-image-card');

    const img = el('img', 'beread-lp-image');
    img.src = this.resolvedSrc;
    img.alt = this.alt;
    img.loading = 'lazy';
    img.draggable = false;
    if (this.widthPx && this.widthPx > 0) {
      img.style.width = `${this.widthPx}px`;
      img.style.maxWidth = '100%';
    }
    const recordNatural = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        cacheMediaNaturalSize(this.resolvedSrc, img.naturalWidth, img.naturalHeight);
      }
    };
    img.addEventListener('load', () => {
      recordNatural();
      view.requestMeasure();
    });
    if (img.complete) recordNatural();
    card.appendChild(img);

    const resolveRange = () =>
      resolveLiveImageRange(
        view,
        wrap,
        this.rawAlt,
        this.src,
        this.from,
        this.to,
        this.wikilinkRaw
      );

    const controls = el('span', 'beread-lp-image-controls');
    controls.appendChild(el('span', 'beread-lp-image-alt', this.alt || this.src));
    if (this.onImageClick) {
      controls.appendChild(
        createActionButton(
          'beread-lp-image-btn beread-lp-image-edit',
          '编辑',
          () => {
            const { from, to } = resolveRange();
            this.onImageClick?.({
              from,
              to,
              alt: this.alt,
              src: this.src,
              resolvedSrc: this.resolvedSrc,
              rect: card.getBoundingClientRect(),
            });
          },
          { ariaLabel: '编辑图片', stopMouseDown: true }
        )
      );
    }
    controls.appendChild(
      createActionButton(
        'beread-lp-image-btn beread-lp-image-delete',
        '删除',
        () => {
          const { from, to } = resolveRange();
          if (from >= 0 && to <= view.state.doc.length && from < to) {
            view.dispatch({ changes: { from, to, insert: '' } });
          }
        },
        { ariaLabel: '删除图片', stopMouseDown: true }
      )
    );

    card.appendChild(controls);
    wrap.appendChild(card);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return Boolean((event.target as HTMLElement | null)?.closest('button, .beread-lp-image-controls'));
  }
}

const mediaInlineCleanups = new WeakMap<HTMLElement, () => void>();

class MediaInlineWidget extends WidgetType {
  private readonly meta: ReturnType<typeof parseMediaEmbedMeta>;

  constructor(
    private readonly mediaKind: 'video' | 'audio' | 'pdf',
    private readonly from: number,
    private readonly rawSrc: string,
    private readonly altOrAlias: string,
    private readonly heading: string,
    private readonly resolvedUrl: string,
    private readonly binaryTarget: string,
    private readonly rawToken: string,
    private readonly readBinaryBase64?: (
      targetOrPath: string
    ) => Promise<{ base64: string; mime: string } | null>
  ) {
    super();
    this.meta = parseMediaEmbedMeta(this.rawSrc, this.altOrAlias, this.heading);
  }

  get estimatedHeight(): number {
    if (this.mediaKind === 'audio') return 96;
    if (this.mediaKind === 'pdf') return (this.meta.height ?? 520) + 48;
    const overhead = 12 + (this.meta.caption ? 28 : 0);
    if (this.meta.height && this.meta.height > 0) {
      return Math.max(48, Math.round(this.meta.height)) + overhead;
    }
    const natural = mediaNaturalSizeCache.get(this.resolvedUrl);
    if (natural && natural.width > 0 && natural.height > 0) {
      const displayW = Math.min(
        this.meta.width && this.meta.width > 0 ? this.meta.width : natural.width,
        DEFAULT_MEDIA_MAX_WIDTH_PX
      );
      return Math.max(48, Math.round(displayW * (natural.height / natural.width))) + overhead;
    }
    if (this.meta.width && this.meta.width > 0) {
      return (
        Math.max(48, Math.round(Math.min(this.meta.width, DEFAULT_MEDIA_MAX_WIDTH_PX) * (9 / 16))) +
        overhead
      );
    }
    return 320 + (this.meta.caption ? 28 : 0);
  }

  eq(other: MediaInlineWidget): boolean {
    return (
      other.mediaKind === this.mediaKind &&
      other.rawToken === this.rawToken &&
      other.resolvedUrl === this.resolvedUrl &&
      other.binaryTarget === this.binaryTarget
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('div', 'beread-lp-media-inline-wrap');
    const { card, destroy } = createMediaCardDom({
      variant: 'inline',
      mediaKind: this.mediaKind,
      rawSrc: this.rawSrc,
      resolvedUrl: this.resolvedUrl,
      binaryTarget: this.binaryTarget,
      meta: this.meta,
      readBinaryBase64: this.readBinaryBase64,
      onEditSource: () => {
        const pos = resolveDomPos(view, wrap, this.from);
        const line = view.state.doc.lineAt(pos);
        const tokenIdx = line.text.indexOf(this.rawToken);
        const targetFrom = tokenIdx !== -1 ? line.from + tokenIdx : pos;
        view.dispatch({
          selection: EditorSelection.cursor(targetFrom),
          effects: forceRefreshInlineEffect.of(null),
          scrollIntoView: true,
        });
        view.focus();
      },
      onVideoLoadedMetadata: (video) => {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          cacheMediaNaturalSize(this.resolvedUrl, video.videoWidth, video.videoHeight);
        }
        view.requestMeasure();
      },
    });
    mediaInlineCleanups.set(wrap, destroy);
    wrap.appendChild(card);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = mediaInlineCleanups.get(dom);
    if (cleanup) {
      cleanup();
      mediaInlineCleanups.delete(dom);
    }
  }

  ignoreEvent(event: Event): boolean {
    return !(event.target as HTMLElement | null)?.closest('.cm-lp-media-edit-btn');
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(
    private readonly from: number,
    private readonly to: number,
    private readonly checked: boolean
  ) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked;
  }

  toDOM(view: EditorView): HTMLElement {
    const input = el('input', 'beread-lp-checkbox', undefined, {
      'aria-label': this.checked ? '取消完成任务' : '完成任务',
    });
    input.type = 'checkbox';
    input.checked = this.checked;
    input.addEventListener('mousedown', stopMouseDown);
    input.addEventListener('click', (e) => {
      stopMouseDown(e);
      if (view.composing) return;
      let bracketFrom = this.from;
      let bracketTo = this.to;
      let currentChecked = this.checked;
      try {
        const pos = clampPos(view.posAtDOM(input), view.state.doc.length);
        const line = view.state.doc.lineAt(pos);
        const bomLen = line.number === 1 && line.text.charCodeAt(0) === 0xfeff ? 1 : 0;
        const taskMatch = (bomLen > 0 ? line.text.slice(bomLen) : line.text).match(TASK_LINE_RE);
        if (taskMatch) {
          bracketFrom = line.from + bomLen + taskMatch[1].length;
          bracketTo = bracketFrom + 3;
          currentChecked = taskMatch[3] === 'x' || taskMatch[3] === 'X';
        }
      } catch {
        // Fallback to stored offsets
      }
      if (bracketFrom >= 0 && bracketTo <= view.state.doc.length && bracketTo - bracketFrom === 3) {
        view.dispatch({
          changes: { from: bracketFrom, to: bracketTo, insert: currentChecked ? '[ ]' : '[x]' },
        });
      }
    });
    return input;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class BulletMarkerWidget extends WidgetType {
  constructor(private readonly depth = 0) {
    super();
  }

  eq(other: BulletMarkerWidget): boolean {
    return other.depth === this.depth;
  }

  toDOM(): HTMLElement {
    return el(
      'span',
      'beread-lp-bullet',
      BULLET_SYMBOLS[this.depth % BULLET_SYMBOLS.length],
      { 'aria-hidden': 'true' }
    );
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const CALLOUT_FOLD_CHEVRON_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5"/></svg>';

class CalloutHeaderWidget extends WidgetType {
  constructor(
    private readonly kind: string,
    private readonly tone: CalloutTone,
    private readonly icon: CalloutIconId,
    private readonly title: string,
    private readonly isDefaultTitle: boolean,
    private readonly typeFrom: number,
    private readonly typeTo: number,
    private readonly lineFrom: number,
    private readonly lineTo: number,
    private readonly foldMarker: '+' | '-' | '' = ''
  ) {
    super();
  }

  eq(other: CalloutHeaderWidget): boolean {
    return (
      other.kind === this.kind &&
      other.tone === this.tone &&
      other.icon === this.icon &&
      other.title === this.title &&
      other.isDefaultTitle === this.isDefaultTitle &&
      other.foldMarker === this.foldMarker
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const foldCls = this.foldMarker
      ? this.foldMarker === '-'
        ? ' is-foldable is-collapsed'
        : ' is-foldable is-expanded'
      : '';
    const wrap = el('span', `beread-lp-callout-header beread-lp-callout-tone-${this.tone}${foldCls}`);

    const resolveLiveBounds = () => {
      const doc = view.state.doc;
      try {
        const line = doc.lineAt(clampPos(view.posAtDOM(wrap), doc.length));
        const bomLen = line.number === 1 && line.text.charCodeAt(0) === 0xfeff ? 1 : 0;
        const calloutMatch = (bomLen > 0 ? line.text.slice(bomLen) : line.text).match(
          CALLOUT_LINE_RE
        );
        if (calloutMatch) {
          const typeFrom = line.from + bomLen + calloutMatch[1].length;
          const typeTo = typeFrom + calloutMatch[2].length;
          const liveFold: '+' | '-' | '' =
            calloutMatch[4] === '+' || calloutMatch[4] === '-' ? calloutMatch[4] : '';
          return {
            lineFrom: line.from,
            lineTo: line.to,
            typeFrom,
            typeTo,
            foldFrom: typeTo,
            foldTo: liveFold ? typeTo + 1 : typeTo,
            foldMarker: liveFold,
            matched: true,
          };
        }
        const fallbackTypeTo = Math.max(line.from, Math.min(this.typeTo, line.to));
        return {
          lineFrom: line.from,
          lineTo: line.to,
          typeFrom: Math.max(line.from, Math.min(this.typeFrom, line.to)),
          typeTo: fallbackTypeTo,
          foldFrom: fallbackTypeTo,
          foldTo: fallbackTypeTo,
          foldMarker: '' as const,
          matched: false,
        };
      } catch {
        return {
          lineFrom: this.lineFrom,
          lineTo: this.lineTo,
          typeFrom: this.typeFrom,
          typeTo: this.typeTo,
          foldFrom: this.typeTo,
          foldTo: this.foldMarker ? this.typeTo + 1 : this.typeTo,
          foldMarker: this.foldMarker,
          matched: true,
        };
      }
    };

    const iconEl = el('span', 'beread-lp-callout-icon', undefined, { 'aria-hidden': 'true' });
    iconEl.innerHTML = CALLOUT_ICON_SVGS[this.icon] ?? CALLOUT_ICON_SVGS.note;
    const titleEl = el(
      'span',
      this.isDefaultTitle ? 'beread-lp-callout-title is-default-title' : 'beread-lp-callout-title',
      this.title
    );
    wrap.append(iconEl, titleEl);

    wrap.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest('select, option, button')) return;
      stopMouseDown(e);

      const live = resolveLiveBounds();
      const docLen = view.state.doc.length;
      const clampedFrom = clampPos(live.lineFrom, docLen);
      const clampedTo = Math.max(clampedFrom, clampPos(live.lineTo, docLen));
      const clampedTypeTo = Math.max(clampedFrom, Math.min(live.typeTo, clampedTo));

      let targetPos = clampedTo;
      const wrapRect = wrap.getBoundingClientRect();
      const titleRect = titleEl.getBoundingClientRect();
      if (wrapRect.width > 0) {
        if (e.clientX <= wrapRect.left + 8) {
          targetPos = clampedFrom;
        } else if (titleRect.width > 0 && e.clientX >= titleRect.left && e.clientX <= titleRect.right) {
          const titleTextStart =
            clampedTypeTo < clampedTo &&
            view.state.doc.sliceString(clampedTypeTo, clampedTypeTo + 1) === ' '
              ? clampedTypeTo + 1
              : clampedTypeTo;
          const titleSpanLen = Math.max(0, clampedTo - titleTextStart);
          if (titleSpanLen > 0) {
            const ratio = Math.max(0, Math.min(1, (e.clientX - titleRect.left) / titleRect.width));
            targetPos = titleTextStart + Math.round(ratio * titleSpanLen);
          }
        } else if (titleRect.width > 0 && e.clientX < titleRect.left) {
          targetPos = clampedTypeTo;
        }
      }

      const anchorPos = e.shiftKey ? view.state.selection.main.anchor : targetPos;
      view.dispatch({
        selection: e.shiftKey
          ? EditorSelection.single(anchorPos, targetPos)
          : EditorSelection.cursor(targetPos),
        effects: forceRefreshInlineEffect.of(null),
      });
      view.focus();

      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      const handleMove = (moveEvent: MouseEvent) => {
        if (!dragging && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 3) {
          return;
        }
        dragging = true;
        const headPos = view.posAtCoords({ x: moveEvent.clientX, y: moveEvent.clientY }, false);
        if (headPos !== null) {
          view.dispatch({
            selection: EditorSelection.single(clampPos(anchorPos, view.state.doc.length), headPos),
          });
        }
      };
      const cleanupDrag = () => {
        window.removeEventListener('mousemove', handleMove);
        window.removeEventListener('mouseup', cleanupDrag);
        window.removeEventListener('blur', cleanupDrag);
      };
      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', cleanupDrag);
      window.addEventListener('blur', cleanupDrag);
    });

    if (this.foldMarker) {
      const foldBtn = createActionButton(
        'beread-lp-callout-fold-btn',
        '',
        () => {
          const live = resolveLiveBounds();
          if (
            live.matched &&
            live.foldMarker &&
            live.foldFrom >= 0 &&
            live.foldTo <= view.state.doc.length &&
            live.foldFrom < live.foldTo
          ) {
            view.dispatch({
              changes: {
                from: live.foldFrom,
                to: live.foldTo,
                insert: live.foldMarker === '-' ? '+' : '-',
              },
            });
          }
        },
        {
          ariaLabel: this.foldMarker === '+' ? '折叠提示框' : '展开提示框',
          stopMouseDown: true,
          attrs: {
            'aria-expanded': this.foldMarker === '+' ? 'true' : 'false',
            'data-callout-fold': this.foldMarker,
          },
        }
      );
      foldBtn.innerHTML = CALLOUT_FOLD_CHEVRON_SVG;
      wrap.appendChild(foldBtn);
    }

    const select = el('select', 'beread-lp-callout-select', undefined, {
      'aria-label': '切换提示框类型',
    });
    for (const key of CALLOUT_TYPE_KEYS) {
      const option = el('option', undefined, CALLOUT_TYPES[key].label);
      option.value = key;
      if (key === this.kind) option.selected = true;
      select.appendChild(option);
    }
    select.addEventListener('mousedown', (e) => e.stopPropagation());
    select.addEventListener('click', (e) => e.stopPropagation());
    select.addEventListener('change', (e) => {
      e.stopPropagation();
      const live = resolveLiveBounds();
      if (
        live.matched &&
        live.typeFrom >= 0 &&
        live.typeTo <= view.state.doc.length &&
        live.typeFrom < live.typeTo
      ) {
        view.dispatch({
          changes: {
            from: live.typeFrom,
            to: live.typeTo,
            insert: `[!${select.value.toUpperCase()}]`,
          },
        });
      }
    });
    wrap.appendChild(select);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    if (event instanceof MouseEvent) {
      if ((event.target as HTMLElement | null)?.closest('select, option, button')) return true;
      if (event.metaKey || event.ctrlKey || event.altKey) return false;
    }
    return true;
  }
}

class EmptyQuoteLineWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    return el('span', 'beread-lp-quote-empty-spacer', '\u200b', { 'aria-hidden': 'true' });
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class HorizontalRuleWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = el('span', 'beread-lp-hr-widget', undefined, { role: 'separator' });
    wrap.appendChild(el('span', 'beread-lp-hr-line'));
    wrap.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      stopMouseDown(e);
      try {
        const docLine = view.state.doc.lineAt(clampPos(view.posAtDOM(wrap), view.state.doc.length));
        view.dispatch({
          selection: EditorSelection.cursor(docLine.to),
          effects: forceRefreshInlineEffect.of(null),
        });
        view.focus();
      } catch {
        // Ignore if detached
      }
    });
    return wrap;
  }
}

// ---------------------------------------------------------------------------
// O(log K) per-line interval index & O(L) inline scanners
// ---------------------------------------------------------------------------

interface LineSpanIndex {
  add(lineNum: number, from: number, to: number): void;
  overlaps(lineNum: number, from: number, to: number): boolean;
  clearLine(lineNum: number): void;
}

function createLineSpanIndex(): LineSpanIndex {
  const byLine = new Map<number, Array<[number, number]>>();
  return {
    add(lineNum: number, from: number, to: number) {
      if (from >= to) return;
      let list = byLine.get(lineNum);
      if (!list) {
        byLine.set(lineNum, [[from, to]]);
        return;
      }
      const last = list[list.length - 1];
      if (from > last[1]) {
        list.push([from, to]);
        return;
      }
      if (from >= last[0]) {
        if (to > last[1]) last[1] = to;
        return;
      }
      // Maintain sorted disjoint intervals so overlaps() stays O(log K)
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid][1] < from) lo = mid + 1;
        else hi = mid;
      }
      let mFrom = from;
      let mTo = to;
      let endIdx = lo;
      while (endIdx < list.length && list[endIdx][0] <= mTo) {
        if (list[endIdx][0] < mFrom) mFrom = list[endIdx][0];
        if (list[endIdx][1] > mTo) mTo = list[endIdx][1];
        endIdx += 1;
      }
      list.splice(lo, endIdx - lo, [mFrom, mTo]);
    },
    overlaps(lineNum: number, from: number, to: number): boolean {
      const list = byLine.get(lineNum);
      if (!list || list.length === 0) return false;
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid][1] <= from) lo = mid + 1;
        else hi = mid;
      }
      return lo < list.length && list[lo][0] < to;
    },
    clearLine(lineNum: number) {
      byLine.delete(lineNum);
    },
  };
}

type AddReplaceFn = (lineNum: number, from: number, to: number, deco: Decoration) => boolean;

function scanAutolinksAndBareUrlsOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  linkSpans: LineSpanIndex,
  ranges: Range<Decoration>[],
  addReplace: AddReplaceFn
): void {
  if (LINK_REF_DEF_LINE_RE.test(lineText) && lineText.includes(']:')) return;

  if (lineText.includes('<')) {
    ANGLE_AUTOLINK_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ANGLE_AUTOLINK_RE.exec(lineText)) !== null) {
      const absFrom = lineFrom + match.index;
      const absTo = absFrom + match[0].length;
      if (excludedSpans.overlaps(lineNum, absFrom, absTo) || linkSpans.overlaps(lineNum, absFrom, absTo)) {
        continue;
      }
      const rawInner = match[1];
      const href = /^(?:https?:\/\/|mailto:|file:\/\/\/|file:\/\/localhost\/)/i.test(rawInner)
        ? rawInner
        : `mailto:${rawInner}`;
      linkSpans.add(lineNum, absFrom, absTo);
      excludedSpans.add(lineNum, absFrom, absTo);
      if (!selectionOverlapsRange(state, absFrom, absTo)) {
        addReplace(lineNum, absFrom, absFrom + 1, EMPTY_REPLACE_DECO);
        addReplace(lineNum, absTo - 1, absTo, EMPTY_REPLACE_DECO);
        ranges.push(createLinkMark(href, rawInner, 'autolink').range(absFrom + 1, absTo - 1));
      }
    }
  }

  if (lineText.includes('://')) {
    BARE_URL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BARE_URL_RE.exec(lineText)) !== null) {
      const startIdx = match.index;
      if (startIdx > 0 && /[A-Za-z0-9_]/.test(lineText[startIdx - 1])) continue;
      const cleaned = trimTrailingBareUrlPunctuation(match[0]);
      if (!/^https?:\/\/\S+/i.test(cleaned)) continue;
      const absFrom = lineFrom + startIdx;
      const absTo = absFrom + cleaned.length;
      if (excludedSpans.overlaps(lineNum, absFrom, absTo) || linkSpans.overlaps(lineNum, absFrom, absTo)) {
        continue;
      }
      linkSpans.add(lineNum, absFrom, absTo);
      excludedSpans.add(lineNum, absFrom, absTo);
      ranges.push(createLinkMark(cleaned, cleaned, 'bare-url').range(absFrom, absTo));
    }
  }
}

function scanReferenceLinksOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  docLinkRefs: Map<string, string>,
  excludedSpans: LineSpanIndex,
  linkSpans: LineSpanIndex,
  ranges: Range<Decoration>[],
  addReplace: AddReplaceFn
): void {
  if (docLinkRefs.size === 0 || !lineText.includes('[')) return;
  if (LINK_REF_DEF_LINE_RE.test(lineText) && lineText.includes(']:')) return;

  const len = lineText.length;
  for (let i = 0; i < len; ) {
    const start = lineText.indexOf('[', i);
    if (start === -1) break;
    if (
      hasOddLeadingBackslashes(lineText, start) ||
      (start > 0 && (lineText[start - 1] === '!' || lineText[start - 1] === '[')) ||
      (start + 1 < len && (lineText[start + 1] === '[' || lineText[start + 1] === '^'))
    ) {
      i = start + 1;
      continue;
    }
    const closeBracket = lineText.indexOf(']', start + 1);
    if (closeBracket === -1) break;
    if (closeBracket + 1 >= len || lineText[closeBracket + 1] !== '[') {
      // Every `[` in (start, closeBracket) hits this same non-`][` closeBracket; jump past it.
      i = closeBracket + 1;
      continue;
    }
    const refClose = lineText.indexOf(']', closeBracket + 2);
    if (refClose === -1) break;

    const label = lineText.slice(start + 1, closeBracket);
    const refRaw = lineText.slice(closeBracket + 2, refClose);
    const absFrom = lineFrom + start;
    const absTo = lineFrom + refClose + 1;
    i = refClose + 1;

    if (
      !label ||
      excludedSpans.overlaps(lineNum, absFrom, absTo) ||
      linkSpans.overlaps(lineNum, absFrom, absTo)
    ) {
      continue;
    }
    const refKey = normalizeLinkRefLabel(refRaw.trim().length > 0 ? refRaw : label);
    const resolvedHref = refKey ? docLinkRefs.get(refKey) : undefined;
    if (!resolvedHref) continue;

    linkSpans.add(lineNum, absFrom, absTo);
    excludedSpans.add(lineNum, lineFrom + closeBracket, absTo);
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      addReplace(lineNum, absFrom, absFrom + 1, EMPTY_REPLACE_DECO);
      addReplace(lineNum, lineFrom + closeBracket, absTo, EMPTY_REPLACE_DECO);
      ranges.push(
        createLinkMark(resolvedHref, label, 'reference').range(absFrom + 1, lineFrom + closeBracket)
      );
    }
  }
}

function resolveCalloutContextBeforeLine(
  state: EditorState,
  startLine: number,
  frontmatterEndLine: number
): { tone: CalloutTone; collapsed: boolean } | null {
  const doc = state.doc;
  const minLine = Math.max(frontmatterEndLine + 1, startLine - MAX_CALLOUT_LOOKBACK_LINES);
  for (let ln = startLine - 1; ln >= minLine; ln--) {
    const text = lineTextWithoutBom(doc, ln);
    if (!QUOTE_PREFIX_RE.test(text)) return null;
    const m = text.match(CALLOUT_LINE_RE);
    if (m) {
      const meta = CALLOUT_TYPES[m[3].toLowerCase()];
      if (meta) return { tone: meta.tone, collapsed: m[4] === '-' };
    }
  }
  return null;
}

function scanInlineMathOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  addReplace: AddReplaceFn
): void {
  const len = lineText.length;
  let noMoreDoubleDollar = false;

  for (let i = 0; i < len; i++) {
    const ch = lineText.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 1;
      continue;
    }
    if (ch !== 0x24 /* $ */) continue;
    if (i + 2 >= len) break;

    const afterOpen = lineText.charCodeAt(i + 1);
    if (afterOpen === 0x24 /* $ */) {
      if (i + 2 < len && lineText.charCodeAt(i + 2) === 0x24) {
        let runEnd = i + 2;
        while (runEnd < len && lineText.charCodeAt(runEnd) === 0x24) runEnd += 1;
        i = runEnd - 1;
        continue;
      }
      if (noMoreDoubleDollar) {
        i += 1;
        continue;
      }

      let end = -1;
      for (let j = i + 2; j < len - 1; j++) {
        const c = lineText.charCodeAt(j);
        if (c === 0x5c) {
          j += 1;
          continue;
        }
        if (
          c === 0x24 &&
          lineText.charCodeAt(j + 1) === 0x24 &&
          (j + 2 >= len || lineText.charCodeAt(j + 2) !== 0x24)
        ) {
          end = j;
          break;
        }
      }

      if (end === -1) {
        noMoreDoubleDollar = true;
      } else if (end > i + 2) {
        const tex = lineText.slice(i + 2, end).trim();
        if (tex.length > 0) {
          const absFrom = lineFrom + i;
          const absTo = lineFrom + end + 2;
          if (!excludedSpans.overlaps(lineNum, absFrom, absTo)) {
            excludedSpans.add(lineNum, absFrom, absTo);
            if (!selectionOverlapsRange(state, absFrom, absTo)) {
              addReplace(lineNum, absFrom, absTo, Decoration.replace({ widget: new MathInlineWidget(tex) }));
            }
          }
          i = end + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (afterOpen === 0x20 || afterOpen === 0x09) continue;

    let end = -1;
    let sawDollar = false;
    for (let j = i + 1; j < len; j++) {
      const c = lineText.charCodeAt(j);
      if (c === 0x5c) {
        j += 1;
        continue;
      }
      if (c === 0x24) {
        sawDollar = true;
        const beforeClose = lineText.charCodeAt(j - 1);
        const afterClose = j + 1 < len ? lineText.charCodeAt(j + 1) : 0;
        if (
          beforeClose === 0x20 ||
          beforeClose === 0x09 ||
          (afterClose >= 0x30 && afterClose <= 0x39)
        ) {
          break;
        }
        end = j;
        break;
      }
    }

    if (end === -1 && !sawDollar) break;

    if (end > i + 1) {
      const absFrom = lineFrom + i;
      const absTo = lineFrom + end + 1;
      if (!excludedSpans.overlaps(lineNum, absFrom, absTo)) {
        excludedSpans.add(lineNum, absFrom, absTo);
        if (!selectionOverlapsRange(state, absFrom, absTo)) {
          addReplace(
            lineNum,
            absFrom,
            absTo,
            Decoration.replace({ widget: new MathInlineWidget(lineText.slice(i + 1, end)) })
          );
        }
      }
      i = end;
    }
  }
}

function scanHighlightOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  ranges: Range<Decoration>[],
  addReplace: AddReplaceFn
): void {
  const len = lineText.length;
  for (let i = 0; i < len - 3; i++) {
    const ch = lineText.charCodeAt(i);
    if (ch === 0x5c) {
      i += 1;
      continue;
    }
    if (ch !== 0x3d || lineText.charCodeAt(i + 1) !== 0x3d) continue;

    const openAbsFrom = lineFrom + i;
    if (excludedSpans.overlaps(lineNum, openAbsFrom, openAbsFrom + 2)) continue;
    const afterOpen = lineText.charCodeAt(i + 2);
    if (afterOpen === 0x3d || afterOpen === 0x20 || afterOpen === 0x09) continue;

    let end = -1;
    for (let j = i + 2; j < len - 1; j++) {
      if (lineText.charCodeAt(j) === 0x5c) {
        j += 1;
        continue;
      }
      if (lineText.charCodeAt(j) === 0x3d && lineText.charCodeAt(j + 1) === 0x3d) {
        const beforeClose = lineText.charCodeAt(j - 1);
        const afterClose = j + 2 < len ? lineText.charCodeAt(j + 2) : 0;
        if (
          beforeClose !== 0x20 &&
          beforeClose !== 0x09 &&
          afterClose !== 0x3d &&
          !excludedSpans.overlaps(lineNum, lineFrom + j, lineFrom + j + 2)
        ) {
          end = j;
          break;
        }
      }
    }

    if (end === -1) break;
    if (end > i + 2) {
      const absFrom = lineFrom + i;
      const absTo = lineFrom + end + 2;
      ranges.push(getCachedMarkDecoration('beread-lp-mark').range(absFrom + 2, absTo - 2));
      if (!selectionOverlapsRange(state, absFrom, absTo)) {
        addReplace(lineNum, absFrom, absFrom + 2, EMPTY_REPLACE_DECO);
        addReplace(lineNum, absTo - 2, absTo, EMPTY_REPLACE_DECO);
      }
      i = end + 1;
    }
  }
}

function scanFootnoteRefsOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  ranges: Range<Decoration>[],
  addReplace: AddReplaceFn
): void {
  FOOTNOTE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FOOTNOTE_REF_RE.exec(lineText)) !== null) {
    const endIdx = match.index + match[0].length;
    if (lineText.charCodeAt(endIdx) === 0x3a /* : */) continue;
    const absFrom = lineFrom + match.index;
    const absTo = lineFrom + endIdx;
    if (excludedSpans.overlaps(lineNum, absFrom, absTo)) continue;
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      addReplace(lineNum, absFrom, absFrom + 2, EMPTY_REPLACE_DECO);
      ranges.push(getCachedMarkDecoration('beread-lp-footnote-ref').range(absFrom + 2, absTo - 1));
      addReplace(lineNum, absTo - 1, absTo, EMPTY_REPLACE_DECO);
    }
  }
}

function scanSafeInlineHtmlOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  addReplace: AddReplaceFn
): void {
  if (!lineText.includes('<')) return;
  SAFE_INLINE_HTML_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SAFE_INLINE_HTML_RE.exec(lineText)) !== null) {
    const absFrom = lineFrom + match.index;
    const absTo = absFrom + match[0].length;
    if (excludedSpans.overlaps(lineNum, absFrom, absTo)) continue;
    excludedSpans.add(lineNum, absFrom, absTo);
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      addReplace(
        lineNum,
        absFrom,
        absTo,
        Decoration.replace({ widget: new InlineHtmlWidget(match[0]) })
      );
    }
  }
}

function isValidInlineFieldKey(rawKey: string): boolean {
  const key = rawKey.trim();
  return key.length > 0 && key.length <= 64 && !key.includes('://') && !key.includes('::');
}

// ---------------------------------------------------------------------------
// Obsidian Comments (`%%...%%`) StateField & scanner
// ---------------------------------------------------------------------------

interface MultilineObsCommentBlock {
  startLine: number;
  endLine: number;
  openFrom: number;
  closeFrom: number;
}

function computeCodeSpanRangesOnLine(lineText: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  if (!lineText.includes('`')) return spans;
  const findClose = createBacktickCloseFinder(lineText);
  const len = lineText.length;
  for (let i = 0; i < len; ) {
    const ch = lineText.charCodeAt(i);
    if (ch === 0x5c) {
      i += i + 1 < len ? 2 : 1;
      continue;
    }
    if (ch === 0x60) {
      let tickEnd = i + 1;
      while (tickEnd < len && lineText.charCodeAt(tickEnd) === 0x60) tickEnd += 1;
      const tickCount = tickEnd - i;
      const closeStart = findClose(tickEnd, tickCount);
      if (closeStart !== -1) {
        spans.push([i, closeStart + tickCount]);
        i = closeStart + tickCount;
      } else {
        i = tickEnd;
      }
      continue;
    }
    i += 1;
  }
  return spans;
}

function isIdxInsideCodeSpans(
  idx: number,
  codeSpans: ReadonlyArray<[number, number]>
): boolean {
  let lo = 0;
  let hi = codeSpans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [a, b] = codeSpans[mid];
    if (idx < a) hi = mid - 1;
    else if (idx >= b) lo = mid + 1;
    else return true;
  }
  return false;
}

function findUnescapedDoublePercent(
  lineText: string,
  startIdx = 0,
  codeSpans?: ReadonlyArray<[number, number]>
): number {
  for (let i = startIdx; i < lineText.length - 1; i++) {
    if (
      lineText.charCodeAt(i) === 0x25 &&
      lineText.charCodeAt(i + 1) === 0x25 &&
      !hasOddLeadingBackslashes(lineText, i) &&
      (!codeSpans || !isIdxInsideCodeSpans(i, codeSpans))
    ) {
      return i;
    }
  }
  return -1;
}

const EMPTY_MULTILINE_OBS_COMMENTS: readonly MultilineObsCommentBlock[] = [];

function scanMultilineObsidianCommentsInRange(
  doc: Text,
  minLine: number,
  maxLine: number,
  frontmatterEndLine: number,
  fullDoc = false
): MultilineObsCommentBlock[] {
  const blocks: MultilineObsCommentBlock[] = [];
  const scanStart = fullDoc ? frontmatterEndLine + 1 : Math.max(frontmatterEndLine + 1, minLine - 200);
  const scanEnd = fullDoc ? doc.lines : Math.min(doc.lines, maxLine + 200);

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let openLine = -1;
  let openFrom = -1;

  const findTrailingOpen = (
    text: string,
    startPos: number,
    codeSpans: ReadonlyArray<[number, number]>
  ): number => {
    let searchPos = startPos;
    while (searchPos < text.length - 1) {
      const nextOpen = findUnescapedDoublePercent(text, searchPos, codeSpans);
      if (nextOpen === -1) return -1;
      const nextClose = findUnescapedDoublePercent(text, nextOpen + 2, codeSpans);
      if (nextClose !== -1) searchPos = nextClose + 2;
      else return nextOpen;
    }
    return -1;
  };

  for (let ln = scanStart; ln <= scanEnd; ln++) {
    const line = doc.line(ln);
    const text = line.text;
    const cleanText = ln === 1 && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

    const fenceMatch = cleanText.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch && openLine === -1) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
        continue;
      } else if (
        fenceMatch[1][0] === fenceChar &&
        fenceMatch[1].length >= fenceLen &&
        cleanText.trim().length === fenceMatch[1].length
      ) {
        inFence = false;
        continue;
      }
    }
    if (inFence || !text.includes('%%')) continue;

    const codeSpans = computeCodeSpanRangesOnLine(text);
    if (openLine === -1) {
      const unmatched = findTrailingOpen(text, 0, codeSpans);
      if (unmatched !== -1) {
        openLine = ln;
        openFrom = line.from + unmatched;
      }
    } else {
      const closeIdx = findUnescapedDoublePercent(text, 0);
      if (closeIdx !== -1) {
        if (fullDoc || (ln >= minLine && openLine <= maxLine)) {
          blocks.push({ startLine: openLine, endLine: ln, openFrom, closeFrom: line.from + closeIdx });
        }
        const nextUnmatched = findTrailingOpen(text, closeIdx + 2, codeSpans);
        openLine = nextUnmatched !== -1 ? ln : -1;
        openFrom = nextUnmatched !== -1 ? line.from + nextUnmatched : -1;
      }
    }
  }
  return blocks;
}

function linesCouldAffectMultilineComments(doc: Text, startLine: number, endLine: number): boolean {
  for (let ln = startLine; ln <= endLine; ln++) {
    const cleanText = lineTextWithoutBom(doc, ln);
    if (cleanText.includes('%%') || LINK_REF_FENCE_RE.test(cleanText)) return true;
  }
  return false;
}

function remapMultilineCommentBlocks(
  blocks: readonly MultilineObsCommentBlock[],
  tr: Transaction
): readonly MultilineObsCommentBlock[] {
  if (blocks.length === 0) return blocks;
  const newDoc = tr.state.doc;
  let changed = false;
  const mapped: MultilineObsCommentBlock[] = new Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const openFrom = tr.changes.mapPos(b.openFrom, 1);
    const closeFrom = tr.changes.mapPos(b.closeFrom, 1);
    const startLine = newDoc.lineAt(openFrom).number;
    const endLine = newDoc.lineAt(closeFrom).number;
    if (
      openFrom !== b.openFrom ||
      closeFrom !== b.closeFrom ||
      startLine !== b.startLine ||
      endLine !== b.endLine
    ) {
      changed = true;
      mapped[i] = { startLine, endLine, openFrom, closeFrom };
    } else {
      mapped[i] = b;
    }
  }
  return changed ? mapped : blocks;
}

export const multilineObsCommentsField = StateField.define<readonly MultilineObsCommentBlock[]>({
  create: (state) =>
    scanMultilineObsidianCommentsInRange(
      state.doc,
      1,
      state.doc.lines,
      findFrontmatterEndLineFromDoc(state.doc),
      true
    ),
  update(value, tr) {
    if (!tr.docChanged) return value;
    const oldDoc = tr.startState.doc;
    const newDoc = tr.state.doc;
    const oldFmEnd = findFrontmatterEndLineFromDoc(oldDoc);
    const newFmEnd = findFrontmatterEndLineFromDoc(newDoc);
    if (oldFmEnd !== newFmEnd) {
      return scanMultilineObsidianCommentsInRange(newDoc, 1, newDoc.lines, newFmEnd, true);
    }
    let needsRescan = false;
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      if (needsRescan) return;
      if (
        linesCouldAffectMultilineComments(oldDoc, oldDoc.lineAt(fromA).number, oldDoc.lineAt(toA).number) ||
        linesCouldAffectMultilineComments(newDoc, newDoc.lineAt(fromB).number, newDoc.lineAt(toB).number)
      ) {
        needsRescan = true;
      }
    });
    return needsRescan
      ? scanMultilineObsidianCommentsInRange(newDoc, 1, newDoc.lines, newFmEnd, true)
      : remapMultilineCommentBlocks(value, tr);
  },
});

function findMultilineCommentBlockForLine(
  blocks: readonly MultilineObsCommentBlock[],
  ln: number
): MultilineObsCommentBlock | undefined {
  let lo = 0;
  let hi = blocks.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid].endLine >= ln) {
      idx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return idx !== -1 && blocks[idx].startLine <= ln ? blocks[idx] : undefined;
}

function isLineInsideMultilineObsComment(
  state: EditorState,
  ln: number,
  frontmatterEndLine: number
): boolean {
  const blocks =
    state.field(multilineObsCommentsField, false) ??
    scanMultilineObsidianCommentsInRange(state.doc, ln, ln, frontmatterEndLine);
  return findMultilineCommentBlockForLine(blocks, ln) !== undefined;
}

function scanObsidianCommentsOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  ranges: Range<Decoration>[]
): void {
  const len = lineText.length;
  const codeSpans = computeCodeSpanRangesOnLine(lineText);
  for (let i = 0; i < len - 3; i++) {
    if (
      lineText.charCodeAt(i) !== 0x25 ||
      lineText.charCodeAt(i + 1) !== 0x25 ||
      hasOddLeadingBackslashes(lineText, i) ||
      isIdxInsideCodeSpans(i, codeSpans)
    ) {
      continue;
    }
    const closeIdx = findUnescapedDoublePercent(lineText, i + 2, codeSpans);
    if (closeIdx === -1) break;

    const absFrom = lineFrom + i;
    const absTo = lineFrom + closeIdx + 2;
    if (!excludedSpans.overlaps(lineNum, absFrom, absTo)) {
      excludedSpans.add(lineNum, absFrom, absTo);
      if (!selectionOverlapsRange(state, absFrom, absTo)) {
        ranges.push(
          getCachedMarkDecoration(
            'beread-lp-obs-comment beread-lp-obs-comment-delim beread-lp-obs-comment-open'
          ).range(absFrom, absFrom + 2)
        );
        if (absTo - absFrom > 4) {
          ranges.push(
            getCachedMarkDecoration('beread-lp-obs-comment beread-lp-obs-comment-body').range(
              absFrom + 2,
              absTo - 2
            )
          );
        }
        ranges.push(
          getCachedMarkDecoration(
            'beread-lp-obs-comment beread-lp-obs-comment-delim beread-lp-obs-comment-close'
          ).range(absTo - 2, absTo)
        );
      }
    }
    i = closeIdx + 1;
  }
}

function scanInlineFieldsOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  contentStartOffset: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  linkSpans: LineSpanIndex,
  addReplace: AddReplaceFn
): void {
  if (!lineText.includes('::')) return;

  if (contentStartOffset < lineText.length) {
    const lineMatch = lineText.slice(contentStartOffset).match(LINE_INLINE_FIELD_RE);
    if (lineMatch && isValidInlineFieldKey(lineMatch[2])) {
      const value = lineMatch[3].trim();
      if (value.length > 0) {
        const absFrom = lineFrom + contentStartOffset + lineMatch[1].length;
        const absTo = lineFrom + lineText.trimEnd().length;
        if (
          absTo > absFrom &&
          !excludedSpans.overlaps(lineNum, absFrom, absTo) &&
          !linkSpans.overlaps(lineNum, absFrom, absTo)
        ) {
          excludedSpans.add(lineNum, absFrom, absTo);
          if (!selectionOverlapsRange(state, absFrom, absTo)) {
            addReplace(
              lineNum,
              absFrom,
              absTo,
              Decoration.replace({ widget: new InlineFieldWidget(lineMatch[2].trim(), value) })
            );
          }
          return;
        }
      }
    }
  }

  for (let i = 0; i < lineText.length - 4; i++) {
    const ch = lineText[i];
    if (ch !== '[' && ch !== '(') continue;
    if (hasOddLeadingBackslashes(lineText, i)) continue;
    if (ch === '[' && lineText[i + 1] === '[') {
      i += 1;
      continue;
    }
    const colonIdx = lineText.indexOf('::', i + 1);
    if (colonIdx === -1) break;
    if (colonIdx - i > 65) continue;

    const re = ch === '[' ? BRACKET_INLINE_FIELD_RE : PAREN_INLINE_FIELD_RE;
    re.lastIndex = i;
    const fieldMatch = re.exec(lineText);
    if (!fieldMatch || !isValidInlineFieldKey(fieldMatch[1])) continue;
    const value = fieldMatch[2].trim();
    if (value.length === 0) continue;

    const absFrom = lineFrom + i;
    const absTo = absFrom + fieldMatch[0].length;
    if (excludedSpans.overlaps(lineNum, absFrom, absTo) || linkSpans.overlaps(lineNum, absFrom, absTo)) {
      continue;
    }
    excludedSpans.add(lineNum, absFrom, absTo);
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      addReplace(
        lineNum,
        absFrom,
        absTo,
        Decoration.replace({ widget: new InlineFieldWidget(fieldMatch[1].trim(), value) })
      );
    }
    i += fieldMatch[0].length - 1;
  }
}

function scanTagsOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  linkSpans: LineSpanIndex,
  addReplace: AddReplaceFn
): void {
  if (!lineText.includes('#')) return;

  const bareUrlSpans: Array<[number, number]> = [];
  if (lineText.includes('://')) {
    BARE_URL_RE.lastIndex = 0;
    let urlMatch: RegExpExecArray | null;
    while ((urlMatch = BARE_URL_RE.exec(lineText)) !== null) {
      bareUrlSpans.push([lineFrom + urlMatch.index, lineFrom + urlMatch.index + urlMatch[0].length]);
    }
  }

  for (let i = 0; i < lineText.length - 1; i++) {
    if (lineText.charCodeAt(i) !== 0x23 /* # */) continue;
    if (i > 0 && !TAG_PRECEDING_RE.test(lineText[i - 1])) continue;

    TAG_BODY_RE.lastIndex = i + 1;
    const tagMatch = TAG_BODY_RE.exec(lineText);
    if (!tagMatch) continue;
    const tagBody = tagMatch[1];
    const endIdx = i + 1 + tagBody.length;
    const afterChar = endIdx < lineText.length ? lineText[endIdx] : '';
    if (!TAG_HAS_NON_DIGIT_RE.test(tagBody) || afterChar === '/' || afterChar === '#') continue;

    const absFrom = lineFrom + i;
    const absTo = lineFrom + endIdx;
    if (
      excludedSpans.overlaps(lineNum, absFrom, absTo) ||
      linkSpans.overlaps(lineNum, absFrom, absTo) ||
      bareUrlSpans.some(([a, b]) => absFrom < b && absTo > a)
    ) {
      continue;
    }
    excludedSpans.add(lineNum, absFrom, absTo);
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      const priority = TAG_PRIORITY_RE.test(tagBody) ? tagBody.toLowerCase() : '';
      addReplace(
        lineNum,
        absFrom,
        absTo,
        Decoration.replace({ widget: new TagWidget(tagBody, priority) })
      );
    }
    i = endIdx - 1;
  }
}

function hasUnfocusedMediaBlockOnLine(
  blocks: readonly BlockDescriptor[],
  state: EditorState,
  lineFrom: number,
  lineTo: number
): boolean {
  for (const b of blocks) {
    if (b.from > lineTo) break;
    if (
      b.kind === 'media' &&
      b.from <= lineFrom &&
      b.to >= lineTo &&
      !selectionOverlapsRange(state, b.from, b.to)
    ) {
      return true;
    }
  }
  return false;
}

function scanWikilinksOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  config: InlineLivePreviewConfig,
  blockWidgets: readonly BlockDescriptor[],
  excludedSpans: LineSpanIndex,
  addReplace: AddReplaceFn
): void {
  const wikilinks = findWikilinksInLine(lineText);
  if (wikilinks.length === 0) return;

  const vaultState = useVaultStore.getState();
  const hasVaultTree = vaultState.tree.length > 0;
  const lineTo = lineFrom + lineText.length;

  for (const wl of wikilinks) {
    const absFrom = lineFrom + wl.from;
    const absTo = lineFrom + wl.to;
    if (excludedSpans.overlaps(lineNum, absFrom, absTo)) continue;
    excludedSpans.add(lineNum, absFrom, absTo);
    if (selectionOverlapsRange(state, absFrom, absTo)) continue;

    const mediaKind = wl.isEmbed && wl.target ? classifyMediaKind(wl.target) : null;
    if (mediaKind === 'image') {
      const { resolvedUrl } = resolveLivePreviewMediaSource(wl.target, true, config);
      const meta = parseMediaEmbedMeta(wl.target, wl.alias, wl.heading);
      addReplace(
        lineNum,
        absFrom,
        absTo,
        Decoration.replace({
          widget: new ImageInlineWidget(
            absFrom,
            absTo,
            meta.caption || meta.filename || wl.target,
            wl.target,
            resolvedUrl,
            config.onImageClick,
            meta.width,
            wl.raw,
            wl.alias,
            meta.height
          ),
        })
      );
      continue;
    }

    if (mediaKind === 'video' || mediaKind === 'audio' || mediaKind === 'pdf') {
      if (hasUnfocusedMediaBlockOnLine(blockWidgets, state, lineFrom, lineTo)) continue;
      const { resolvedUrl, binaryTarget } = resolveLivePreviewMediaSource(wl.target, true, config);
      addReplace(
        lineNum,
        absFrom,
        absTo,
        Decoration.replace({
          widget: new MediaInlineWidget(
            mediaKind,
            absFrom,
            wl.target,
            wl.alias,
            wl.heading,
            resolvedUrl,
            binaryTarget,
            wl.raw,
            config.readBinaryBase64
          ),
        })
      );
      continue;
    }

    const parsed: ParsedWikilink = {
      raw: wl.raw,
      target: wl.target,
      heading: wl.heading,
      alias: wl.alias,
      displayText: wl.displayText,
      isEmbed: wl.isEmbed,
    };
    const isUnresolved =
      !wl.isEmbed &&
      hasVaultTree &&
      Boolean(wl.target) &&
      classifyMediaKind(wl.target) === null &&
      !resolveWikilinkTarget(
        wl.target,
        wl.heading,
        vaultState.tree,
        vaultState.activePath ?? '',
        vaultState.vaultPath
      ).exists;

    addReplace(
      lineNum,
      absFrom,
      absTo,
      Decoration.replace({
        widget: new WikilinkWidget(parsed, config.onWikilinkClick, isUnresolved),
      })
    );
  }
}

// ---------------------------------------------------------------------------
// Main decoration collector (Pass 1: AST, Pass 2: line-level & extensions)
// ---------------------------------------------------------------------------

const INLINE_STYLE_NODE_MAP: Record<string, { cls: string; mark: string }> = {
  StrongEmphasis: { cls: 'beread-lp-strong', mark: 'EmphasisMark' },
  Emphasis: { cls: 'beread-lp-em', mark: 'EmphasisMark' },
  Strikethrough: { cls: 'beread-lp-del', mark: 'StrikethroughMark' },
  InlineCode: { cls: 'beread-lp-inline-code', mark: 'CodeMark' },
};

function collectInlineDecorationsForRanges(
  state: EditorState,
  scanRanges: ReadonlyArray<{ from: number; to: number }>,
  config: InlineLivePreviewConfig,
  singleLineNum?: number,
  onMissingHljsLanguage?: (lang: string) => void
): Range<Decoration>[] {
  const doc = state.doc;
  const tree = syntaxTree(state);
  const ranges: Range<Decoration>[] = [];
  const frontmatterEndLine = findFrontmatterEndLineFromDoc(doc);
  if (singleLineNum !== undefined && singleLineNum <= frontmatterEndLine) return ranges;

  const replaceSpans = createLineSpanIndex();
  const excludedInlineSpans = createLineSpanIndex();
  const linkSpans = createLineSpanIndex();
  const seenHeadingLines = new Set<number>();
  const seenCodeLines = new Set<number>();
  const highlightedFences = new Set<number>();
  const codeBlockLines = new Set<number>();
  const nonProseBlockLines = new Set<number>();
  const processedVisibleLines = new Set<number>();
  const blockWidgets = state.facet(blockWidgetsBlocksFacet);
  const docLinkRefs =
    state.field(documentLinkRefsField, false) ??
    computeDocumentLinkReferences(doc, frontmatterEndLine);

  const multilineCommentBlocks: readonly MultilineObsCommentBlock[] =
    state.field(multilineObsCommentsField, false) ??
    (() => {
      if (scanRanges.length === 0) return EMPTY_MULTILINE_OBS_COMMENTS;
      let minL = doc.lines;
      let maxL = 1;
      for (const { from, to } of scanRanges) {
        const cFrom = clampPos(from, doc.length);
        const cTo = Math.max(cFrom, clampPos(to, doc.length));
        minL = Math.min(minL, doc.lineAt(cFrom).number);
        maxL = Math.max(maxL, Math.min(doc.lines, doc.lineAt(cTo).number));
      }
      return minL <= maxL
        ? scanMultilineObsidianCommentsInRange(doc, minL, maxL, frontmatterEndLine)
        : EMPTY_MULTILINE_OBS_COMMENTS;
    })();

  const addReplace: AddReplaceFn = (lineNum, from, to, deco) => {
    if (from >= to) return false;
    const line = doc.line(lineNum);
    if (from < line.from || to > line.to || replaceSpans.overlaps(lineNum, from, to)) return false;
    replaceSpans.add(lineNum, from, to);
    ranges.push(deco.range(from, to));
    return true;
  };

  const replaceWholeLine = (
    lineNum: number,
    lineFrom: number,
    lineTo: number,
    deco: Decoration
  ): boolean => {
    if (lineFrom >= lineTo) return false;
    for (let idx = ranges.length - 1; idx >= 0; idx--) {
      const r = ranges[idx];
      if (r.from >= lineFrom && r.to <= lineTo && r.to > r.from) ranges.splice(idx, 1);
    }
    replaceSpans.clearLine(lineNum);
    excludedInlineSpans.add(lineNum, lineFrom, lineTo);
    return addReplace(lineNum, lineFrom, lineTo, deco);
  };

  const emitListLine = (
    lineNum: number,
    lineFrom: number,
    indentPx: number,
    effectiveHangPx: number,
    hideFrom: number,
    hideTo: number,
    revealIndent: boolean
  ) => {
    ranges.push(
      Decoration.line({
        class: 'beread-lp-list-line',
        attributes: {
          style: `--lp-list-indent: ${indentPx}px; --lp-list-hang: ${effectiveHangPx}px`,
        },
      }).range(lineFrom)
    );
    if (hideFrom < hideTo && !revealIndent) {
      addReplace(lineNum, hideFrom, hideTo, EMPTY_REPLACE_DECO);
      excludedInlineSpans.add(lineNum, hideFrom, hideTo);
    }
  };

  // Pass 1: Syntax-tree driven decorations inside scanRanges.
  for (const { from, to } of scanRanges) {
    const clampedFrom = clampPos(from, doc.length);
    const clampedTo = Math.max(clampedFrom, clampPos(to, doc.length));
    const visStartLine = doc.lineAt(clampedFrom).number;
    const visEndLine = Math.min(doc.lines, doc.lineAt(clampedTo).number);

    const resolveSingleLineNode = (nFrom: number, nTo: number): number => {
      if (nFrom >= nTo) return -1;
      if (singleLineNum !== undefined && (nFrom < from || nTo > to)) return -1;
      const ln = doc.lineAt(nFrom).number;
      return ln > frontmatterEndLine && doc.lineAt(nTo - 1).number === ln ? ln : -1;
    };

    tree.iterate({
      from: clampedFrom,
      to: clampedTo,
      enter(node) {
        const name = node.name;

        if (name === 'Table' || name === 'HTMLBlock') {
          const cStart = Math.max(doc.lineAt(node.from).number, visStartLine);
          const cEnd = Math.min(doc.lineAt(Math.max(node.from, node.to - 1)).number, visEndLine);
          for (let ln = cStart; ln <= cEnd; ln++) nonProseBlockLines.add(ln);
          return name === 'HTMLBlock' ? false : undefined;
        }

        if (name === 'FencedCode' || name === 'CodeBlock') {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;
          const cStart = Math.max(startLine, visStartLine);
          const cEnd = Math.min(endLine, visEndLine);
          if (cStart > cEnd) return false;
          for (let ln = cStart; ln <= cEnd; ln++) codeBlockLines.add(ln);

          if (name === 'FencedCode') {
            const openLine = doc.line(startLine);
            const lang = openLine.text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/)?.[2]?.trim() ?? '';
            const lowerLang = lang.toLowerCase();
            if (BLOCK_WIDGET_FENCE_LANGS.has(lowerLang)) return false;

            const lastLine = doc.line(endLine);
            if (
              RICH_WIDGET_FENCE_LANGS.has(lowerLang) &&
              !selectionOverlapsRange(state, openLine.from, lastLine.to)
            ) {
              return false;
            }
            const hasCloseFence =
              endLine > startLine && /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(lastLine.text);

            for (let ln = cStart; ln <= cEnd; ln++) {
              const line = doc.line(ln);
              if (seenCodeLines.has(line.from)) continue;
              seenCodeLines.add(line.from);
              const isFenceEdge = ln === startLine || (hasCloseFence && ln === endLine);
              if (isFenceEdge && !selectionOverlapsRange(state, line.from, line.to)) {
                ranges.push(
                  getCachedLineDecoration('beread-lp-code-line beread-lp-code-fence-hidden').range(
                    line.from
                  )
                );
                if (line.from < line.to) addReplace(ln, line.from, line.to, EMPTY_REPLACE_DECO);
              } else {
                ranges.push(getCachedLineDecoration('beread-lp-code-line').range(line.from));
              }
            }

            if (lang && startLine < endLine && !highlightedFences.has(node.from)) {
              highlightedFences.add(node.from);
              const codeStart = openLine.to + 1;
              const codeEnd = hasCloseFence ? Math.max(codeStart, lastLine.from - 1) : node.to;
              if (codeStart < codeEnd) {
                collectHljsDecorations(
                  doc.sliceString(codeStart, codeEnd),
                  lang,
                  codeStart,
                  codeEnd,
                  from,
                  to,
                  ranges,
                  onMissingHljsLanguage
                );
              }
            }
            return false;
          }

          for (let ln = cStart; ln <= cEnd; ln++) {
            const line = doc.line(ln);
            if (!seenCodeLines.has(line.from)) {
              seenCodeLines.add(line.from);
              ranges.push(getCachedLineDecoration('beread-lp-code-line').range(line.from));
            }
          }
          return false;
        }

        const headingClass = HEADING_LINE_CLASSES[name];
        if (headingClass) {
          const line = doc.lineAt(node.from);
          if (singleLineNum !== undefined && line.number !== singleLineNum) return;
          if (line.number > frontmatterEndLine && !seenHeadingLines.has(line.from)) {
            seenHeadingLines.add(line.from);
            const isFirst = line.number === 1 || line.number === frontmatterEndLine + 1;
            ranges.push(
              getCachedLineDecoration(
                isFirst ? `${headingClass} beread-lp-heading-first` : headingClass
              ).range(line.from)
            );
            const bomLen = line.number === 1 && line.text.charCodeAt(0) === 0xfeff ? 1 : 0;
            const prefixMatch = (bomLen > 0 ? line.text.slice(bomLen) : line.text).match(
              /^( {0,3}#{1,6}[ \t]+)/
            );
            if (prefixMatch) {
              const prefixTo = line.from + bomLen + prefixMatch[1].length;
              if (!selectionTouchesPrefix(state, line.from, prefixTo)) {
                addReplace(line.number, line.from, prefixTo, EMPTY_REPLACE_DECO);
              }
            }
          }
          return;
        }

        const styleSpec = INLINE_STYLE_NODE_MAP[name];
        if (styleSpec) {
          if (node.from >= node.to) return;
          if (singleLineNum !== undefined && (node.from < from || node.to > to)) return;
          if (name === 'InlineCode') {
            const startLine = doc.lineAt(node.from).number;
            const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;
            for (let ln = startLine; ln <= endLine; ln++) {
              const line = doc.line(ln);
              excludedInlineSpans.add(ln, Math.max(node.from, line.from), Math.min(node.to, line.to));
            }
          }
          ranges.push(getCachedMarkDecoration(styleSpec.cls).range(node.from, node.to));
          if (!selectionOverlapsRange(state, node.from, node.to)) {
            for (let child = node.node.firstChild; child; child = child.nextSibling) {
              if (child.name === styleSpec.mark && child.from < child.to) {
                const cLine = doc.lineAt(child.from).number;
                if (doc.lineAt(child.to - 1).number === cLine) {
                  addReplace(cLine, child.from, child.to, EMPTY_REPLACE_DECO);
                }
              }
            }
          }
          return name === 'InlineCode' ? false : undefined;
        }

        if (name === 'Escape') {
          if (node.to - node.from >= 2) {
            const lineNum = resolveSingleLineNode(node.from, node.to);
            if (lineNum !== -1 && doc.sliceString(node.from, node.from + 1) === '\\') {
              excludedInlineSpans.add(lineNum, node.from, node.to);
              if (!selectionOverlapsRange(state, node.from, node.to)) {
                addReplace(lineNum, node.from, node.from + 1, EMPTY_REPLACE_DECO);
              }
            }
          }
          return;
        }

        if (name === 'HardBreak') {
          if (node.from < node.to && (singleLineNum === undefined || (node.from >= from && node.to <= to))) {
            const lineNum = doc.lineAt(node.from).number;
            if (lineNum > frontmatterEndLine) {
              const line = doc.line(lineNum);
              const clampedEnd = Math.min(node.to, line.to);
              if (clampedEnd > node.from) {
                const rawBreak = doc.sliceString(node.from, clampedEnd);
                const slashIdx = rawBreak.indexOf('\\');
                if (
                  slashIdx !== -1 &&
                  rawBreak.trim() === '\\' &&
                  !selectionOverlapsRange(state, line.from, line.to)
                ) {
                  const slashFrom = node.from + slashIdx;
                  excludedInlineSpans.add(lineNum, slashFrom, slashFrom + 1);
                  addReplace(lineNum, slashFrom, slashFrom + 1, EMPTY_REPLACE_DECO);
                }
              }
            }
          }
          return;
        }

        if (name === 'Image') {
          const lineNum = resolveSingleLineNode(node.from, node.to);
          if (lineNum === -1) return;
          const raw = doc.sliceString(node.from, node.to);
          if (raw.startsWith('![[')) return false;
          const parsed = parseImageToken(raw);
          if (!parsed) return;
          excludedInlineSpans.add(lineNum, node.from, node.to);
          if (!selectionOverlapsRange(state, node.from, node.to)) {
            const mediaKind = classifyMediaKind(parsed.src);
            if (mediaKind === 'video' || mediaKind === 'audio' || mediaKind === 'pdf') {
              const line = doc.line(lineNum);
              if (!hasUnfocusedMediaBlockOnLine(blockWidgets, state, line.from, line.to)) {
                const cleanTarget = stripMediaUrlHash(parsed.src).trim();
                addReplace(
                  lineNum,
                  node.from,
                  node.to,
                  Decoration.replace({
                    widget: new MediaInlineWidget(
                      mediaKind,
                      node.from,
                      parsed.src,
                      parsed.alt,
                      '',
                      config.resolveAssetUrl(cleanTarget),
                      cleanTarget,
                      raw,
                      config.readBinaryBase64
                    ),
                  })
                );
              }
              return false;
            }
            const meta = parseMediaEmbedMeta(parsed.src, parsed.alt);
            addReplace(
              lineNum,
              node.from,
              node.to,
              Decoration.replace({
                widget: new ImageInlineWidget(
                  node.from,
                  node.to,
                  meta.caption || parsed.alt,
                  parsed.src,
                  config.resolveAssetUrl(parsed.src),
                  config.onImageClick,
                  meta.width,
                  undefined,
                  parsed.alt,
                  meta.height
                ),
              })
            );
            return false;
          }
          return;
        }

        if (name === 'Autolink') {
          const lineNum = resolveSingleLineNode(node.from, node.to);
          if (lineNum === -1) return false;
          const rawAuto = doc.sliceString(node.from, node.to);
          if (rawAuto.length < 3 || !rawAuto.startsWith('<') || !rawAuto.endsWith('>')) return false;
          const rawInner = rawAuto.slice(1, -1).trim();
          const href = /^(?:https?:\/\/|mailto:|file:\/\/\/|file:\/\/localhost\/)/i.test(rawInner)
            ? rawInner
            : /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(rawInner)
              ? `mailto:${rawInner}`
              : '';
          if (!href) return false;
          linkSpans.add(lineNum, node.from, node.to);
          excludedInlineSpans.add(lineNum, node.from, node.to);
          if (!selectionOverlapsRange(state, node.from, node.to)) {
            addReplace(lineNum, node.from, node.from + 1, EMPTY_REPLACE_DECO);
            addReplace(lineNum, node.to - 1, node.to, EMPTY_REPLACE_DECO);
            ranges.push(createLinkMark(href, rawInner, 'autolink').range(node.from + 1, node.to - 1));
          }
          return false;
        }

        if (name === 'URL') {
          if (node.from < node.to) {
            const lineNum = doc.lineAt(node.from).number;
            if (lineNum > frontmatterEndLine && doc.lineAt(node.to - 1).number === lineNum) {
              const parentName = node.node.parent?.name;
              if (
                parentName === 'Link' ||
                parentName === 'Image' ||
                parentName === 'Autolink' ||
                parentName === 'LinkReference'
              ) {
                linkSpans.add(lineNum, node.from, node.to);
              } else {
                const leadingMatch = LEADING_BARE_URL_RE.exec(doc.sliceString(node.from, node.to));
                const cleaned = leadingMatch ? trimTrailingBareUrlPunctuation(leadingMatch[0]) : '';
                if (/^https?:\/\/\S+/i.test(cleaned)) {
                  const urlTo = node.from + cleaned.length;
                  linkSpans.add(lineNum, node.from, urlTo);
                  if (
                    (singleLineNum === undefined || (node.from >= from && urlTo <= to)) &&
                    !excludedInlineSpans.overlaps(lineNum, node.from, urlTo)
                  ) {
                    excludedInlineSpans.add(lineNum, node.from, urlTo);
                    ranges.push(createLinkMark(cleaned, cleaned, 'bare-url').range(node.from, urlTo));
                  }
                }
              }
            }
          }
          return;
        }

        if (name === 'Link') {
          const lineNum = resolveSingleLineNode(node.from, node.to);
          if (lineNum === -1) return;

          let openBracketFrom = -1;
          let openBracketTo = -1;
          let closeBracketFrom = -1;
          let hasOpenParen = false;
          let urlFrom = -1;
          let urlTo = -1;
          let linkLabelFrom = -1;
          let linkLabelTo = -1;

          for (let child = node.node.firstChild; child; child = child.nextSibling) {
            if (child.name === 'LinkMark') {
              const markText = doc.sliceString(child.from, child.to);
              if (markText === '[' && openBracketFrom === -1) {
                openBracketFrom = child.from;
                openBracketTo = child.to;
              } else if (markText === ']' && closeBracketFrom === -1) {
                closeBracketFrom = child.from;
              } else if (markText === '(' && closeBracketFrom !== -1) {
                hasOpenParen = true;
              }
            } else if (child.name === 'URL' && urlFrom === -1) {
              urlFrom = child.from;
              urlTo = child.to;
            } else if (child.name === 'LinkLabel' && closeBracketFrom !== -1 && linkLabelFrom === -1) {
              linkLabelFrom = child.from;
              linkLabelTo = child.to;
            }
          }

          if (openBracketFrom === -1 || closeBracketFrom === -1 || openBracketTo >= closeBracketFrom) {
            return;
          }

          let href: string | undefined;
          let kind: string | undefined;
          const label = doc.sliceString(openBracketTo, closeBracketFrom);

          if (hasOpenParen) {
            let rawHref = urlFrom !== -1 && urlTo > urlFrom ? doc.sliceString(urlFrom, urlTo).trim() : '';
            if (rawHref.startsWith('<') && rawHref.endsWith('>')) rawHref = rawHref.slice(1, -1);
            href = rawHref;
          } else {
            if (docLinkRefs.size === 0) return;
            const prevChar =
              openBracketFrom > 0 ? doc.sliceString(openBracketFrom - 1, openBracketFrom) : '';
            const firstInnerChar = doc.sliceString(openBracketTo, openBracketTo + 1);
            if (prevChar === '[' || firstInnerChar === '[' || firstInnerChar === '^') return;

            let refRaw = '';
            if (linkLabelFrom !== -1 && linkLabelTo > linkLabelFrom) {
              const s = doc.sliceString(linkLabelFrom, linkLabelTo);
              refRaw = s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
            } else if (closeBracketFrom + 1 < node.to) {
              const tail = doc.sliceString(closeBracketFrom + 1, node.to);
              if (!tail.startsWith('[') || !tail.endsWith(']')) return;
              refRaw = tail.slice(1, -1);
            }
            const refKey = normalizeLinkRefLabel(refRaw.trim().length > 0 ? refRaw : label);
            href = refKey ? docLinkRefs.get(refKey) : undefined;
            if (!href) return;
            kind = 'reference';
          }

          linkSpans.add(lineNum, node.from, node.to);
          excludedInlineSpans.add(lineNum, closeBracketFrom, node.to);
          if (!selectionOverlapsRange(state, node.from, node.to)) {
            addReplace(lineNum, openBracketFrom, openBracketTo, EMPTY_REPLACE_DECO);
            addReplace(lineNum, closeBracketFrom, node.to, EMPTY_REPLACE_DECO);
            ranges.push(createLinkMark(href, label, kind).range(openBracketTo, closeBracketFrom));
          }
          return;
        }
      },
    });
  }

  // Pass 2: Line-level & inline-extension decorations inside scanRanges.
  for (const { from, to } of scanRanges) {
    const clampedFrom = clampPos(from, doc.length);
    const clampedTo = Math.max(clampedFrom, clampPos(to, doc.length));
    const startLine = doc.lineAt(clampedFrom).number;
    const endLine = Math.min(doc.lines, doc.lineAt(clampedTo).number);

    let activeCalloutTone: CalloutTone | null = null;
    let activeCalloutCollapsed = false;
    if (
      startLine > frontmatterEndLine &&
      !codeBlockLines.has(startLine) &&
      QUOTE_PREFIX_RE.test(lineTextWithoutBom(doc, startLine))
    ) {
      const ctx = resolveCalloutContextBeforeLine(state, startLine, frontmatterEndLine);
      if (ctx) {
        activeCalloutTone = ctx.tone;
        activeCalloutCollapsed = ctx.collapsed;
      }
    }

    for (let ln = startLine; ln <= endLine; ln++) {
      if (processedVisibleLines.has(ln)) continue;
      processedVisibleLines.add(ln);

      if (ln <= frontmatterEndLine || codeBlockLines.has(ln)) {
        activeCalloutTone = null;
        activeCalloutCollapsed = false;
        continue;
      }

      const line = doc.line(ln);
      const rawText = line.text;
      const bomOffset = ln === 1 && rawText.charCodeAt(0) === 0xfeff ? 1 : 0;
      const text = bomOffset > 0 ? rawText.slice(bomOffset) : rawText;
      const contentBase = line.from + bomOffset;

      // -1. Multiline Obsidian Comments (`%%\n...\n%%`)
      const multiComment = findMultilineCommentBlockForLine(multilineCommentBlocks, ln);
      if (multiComment) {
        const blockFrom = multiComment.openFrom;
        const blockTo = Math.min(doc.length, multiComment.closeFrom + 2);
        const isFirst = ln === multiComment.startLine;
        const isLast = ln === multiComment.endLine;
        const hasProseBefore =
          isFirst && rawText.slice(0, Math.max(0, multiComment.openFrom - line.from)).trim().length > 0;
        const hasProseAfter =
          isLast && rawText.slice(Math.max(0, multiComment.closeFrom + 2 - line.from)).trim().length > 0;

        if (!hasProseBefore && !hasProseAfter) {
          activeCalloutTone = null;
          activeCalloutCollapsed = false;
          if (!selectionOverlapsRange(state, blockFrom, blockTo)) {
            const posClass =
              isFirst && isLast
                ? 'beread-lp-obs-comment-first beread-lp-obs-comment-last'
                : isFirst
                  ? 'beread-lp-obs-comment-first'
                  : isLast
                    ? 'beread-lp-obs-comment-last'
                    : 'beread-lp-obs-comment-mid';
            ranges.push(
              getCachedLineDecoration(
                `beread-lp-obs-comment beread-lp-obs-comment-block ${posClass}`
              ).range(line.from)
            );
            if (isFirst && multiComment.openFrom + 2 <= line.to) {
              ranges.push(
                getCachedMarkDecoration('beread-lp-obs-comment-delim').range(
                  multiComment.openFrom,
                  multiComment.openFrom + 2
                )
              );
            }
            if (isLast && multiComment.closeFrom + 2 <= line.to) {
              ranges.push(
                getCachedMarkDecoration('beread-lp-obs-comment-delim').range(
                  multiComment.closeFrom,
                  multiComment.closeFrom + 2
                )
              );
            }
          }
          continue;
        }

        const sliceFrom = isFirst ? multiComment.openFrom : line.from;
        const sliceTo = isLast ? Math.min(line.to, multiComment.closeFrom + 2) : line.to;
        if (sliceTo > sliceFrom) {
          excludedInlineSpans.add(ln, sliceFrom, sliceTo);
          if (!selectionOverlapsRange(state, blockFrom, blockTo)) {
            const bodyDeco = getCachedMarkDecoration('beread-lp-obs-comment beread-lp-obs-comment-body');
            if (isFirst && multiComment.openFrom + 2 <= sliceTo) {
              ranges.push(
                getCachedMarkDecoration(
                  'beread-lp-obs-comment beread-lp-obs-comment-delim beread-lp-obs-comment-open'
                ).range(multiComment.openFrom, multiComment.openFrom + 2)
              );
              if (sliceTo > multiComment.openFrom + 2) {
                ranges.push(bodyDeco.range(multiComment.openFrom + 2, sliceTo));
              }
            } else if (isLast && multiComment.closeFrom + 2 <= line.to) {
              if (multiComment.closeFrom > sliceFrom) {
                ranges.push(bodyDeco.range(sliceFrom, multiComment.closeFrom));
              }
              ranges.push(
                getCachedMarkDecoration(
                  'beread-lp-obs-comment beread-lp-obs-comment-delim beread-lp-obs-comment-close'
                ).range(multiComment.closeFrom, multiComment.closeFrom + 2)
              );
            } else {
              ranges.push(bodyDeco.range(sliceFrom, sliceTo));
            }
          }
        }
      }

      // 0. Blank-line rhythm on empty prose lines
      if (text.trim().length === 0) {
        activeCalloutTone = null;
        activeCalloutCollapsed = false;
        if (
          !nonProseBlockLines.has(ln) &&
          !isLineInsideBlockWidget(blockWidgets, line.from, line.to)
        ) {
          ranges.push(getCachedLineDecoration('beread-lp-blank-line').range(line.from));
        }
        continue;
      }

      // 0b. First-line ATX heading fallback with leading UTF-8 BOM
      if (
        ln === 1 &&
        bomOffset > 0 &&
        !seenHeadingLines.has(line.from) &&
        !nonProseBlockLines.has(ln)
      ) {
        const bomAtxMatch = text.match(/^( {0,3})(#{1,6})(?:[ \t]+|$)/);
        if (bomAtxMatch) {
          seenHeadingLines.add(line.from);
          ranges.push(
            getCachedLineDecoration(`beread-lp-h${bomAtxMatch[2].length} beread-lp-heading-first`).range(
              line.from
            )
          );
          const prefixMatch = text.match(/^( {0,3}#{1,6}[ \t]+)/);
          if (prefixMatch) {
            const prefixTo = contentBase + prefixMatch[1].length;
            if (!selectionTouchesPrefix(state, line.from, prefixTo)) {
              addReplace(ln, line.from, prefixTo, EMPTY_REPLACE_DECO);
            }
            excludedInlineSpans.add(ln, line.from, prefixTo);
          }
        }
      }

      // 1. Blockquotes & Callouts
      const quotePrefixMatch = text.match(QUOTE_PREFIX_RE);
      let quoteBasePx = 0;
      if (quotePrefixMatch) {
        let quoteDepth = 0;
        for (let i = 0; i < quotePrefixMatch[1].length; i++) {
          if (quotePrefixMatch[1].charCodeAt(i) === 62 /* > */) quoteDepth += 1;
        }
        const calloutMatch = text.match(CALLOUT_LINE_RE);
        const calloutKind = calloutMatch?.[3]?.toLowerCase() ?? '';
        const calloutMeta = calloutKind ? CALLOUT_TYPES[calloutKind] : undefined;

        if (calloutMatch && calloutMeta) {
          const foldMarker: '+' | '-' | '' =
            calloutMatch[4] === '+' || calloutMatch[4] === '-' ? calloutMatch[4] : '';
          activeCalloutTone = calloutMeta.tone;
          activeCalloutCollapsed = foldMarker === '-';
          quoteBasePx = CALLOUT_INDENT_PX;
          const posClass =
            isCalloutLastLine(doc, ln) || activeCalloutCollapsed
              ? 'beread-lp-callout-first beread-lp-callout-last'
              : 'beread-lp-callout-first';
          const collapsedClass = activeCalloutCollapsed ? ' beread-lp-callout-collapsed' : '';
          ranges.push(
            getCachedLineDecoration(
              `beread-lp-quote-line beread-lp-callout-line beread-lp-callout-header-line ${posClass}${collapsedClass} beread-lp-callout-tone-${calloutMeta.tone}`
            ).range(line.from)
          );

          if (!selectionOverlapsRange(state, line.from, line.to)) {
            const typeFrom = contentBase + calloutMatch[1].length;
            const customTitle = (calloutMatch[5] ?? '').trim();
            const isDefaultTitle = customTitle.length === 0;
            const displayTitle = isDefaultTitle
              ? calloutMeta.label
              : stripInlineMarkdownForSlug(customTitle) || customTitle;
            replaceWholeLine(
              ln,
              line.from,
              line.to,
              Decoration.replace({
                widget: new CalloutHeaderWidget(
                  calloutKind,
                  calloutMeta.tone,
                  calloutMeta.icon,
                  displayTitle,
                  isDefaultTitle,
                  typeFrom,
                  typeFrom + calloutMatch[2].length,
                  line.from,
                  line.to,
                  foldMarker
                ),
              })
            );
            continue;
          }
        } else {
          if (
            activeCalloutTone &&
            activeCalloutCollapsed &&
            !selectionOverlapsRange(state, line.from, line.to)
          ) {
            ranges.push(
              getCachedLineDecoration(
                `beread-lp-quote-line beread-lp-callout-line beread-lp-callout-body-collapsed beread-lp-callout-tone-${activeCalloutTone}`
              ).range(line.from)
            );
            if (line.from < line.to) replaceWholeLine(ln, line.from, line.to, EMPTY_REPLACE_DECO);
            continue;
          }

          const depthClass =
            !activeCalloutTone && quoteDepth >= 3
              ? ' beread-lp-quote-depth-3'
              : !activeCalloutTone && quoteDepth === 2
                ? ' beread-lp-quote-depth-2'
                : '';
          let quotePosClass = '';
          let isPlainQuoteLast = false;
          if (!activeCalloutTone) {
            const isFirst =
              isPlainQuoteFirstLine(doc, ln, frontmatterEndLine) || codeBlockLines.has(ln - 1);
            isPlainQuoteLast = isPlainQuoteLastLine(doc, ln) || codeBlockLines.has(ln + 1);
            quotePosClass =
              isFirst && isPlainQuoteLast
                ? ' beread-lp-quote-first beread-lp-quote-last'
                : isFirst
                  ? ' beread-lp-quote-first'
                  : isPlainQuoteLast
                    ? ' beread-lp-quote-last'
                    : ' beread-lp-quote-mid';
          }
          const prefixEnd = contentBase + quotePrefixMatch[1].length;
          const isEmptyQuoteLine = prefixEnd === line.to;
          const quoteBodyText = text.slice(quotePrefixMatch[1].length);
          const isEmptyQuoteBody = quoteBodyText.trim().length === 0;
          const isCalloutLast = activeCalloutTone ? isCalloutLastLine(doc, ln) : false;
          const prevCalloutHeaderMatch =
            activeCalloutTone && isEmptyQuoteBody && !isCalloutLast && ln > 1
              ? lineTextWithoutBom(doc, ln - 1).match(CALLOUT_LINE_RE)
              : null;
          const isCalloutSepLine = Boolean(
            prevCalloutHeaderMatch &&
              CALLOUT_TYPES[prevCalloutHeaderMatch[3].toLowerCase()] &&
              !selectionOverlapsRange(state, line.from, line.to)
          );
          const isQuoteBlankLine = Boolean(
            isEmptyQuoteBody && !isCalloutSepLine && !selectionOverlapsRange(state, line.from, line.to)
          );

          let hasQuoteParaGap = false;
          if (
            !isEmptyQuoteBody &&
            ln + 1 <= doc.lines &&
            !(activeCalloutTone ? isCalloutLast || codeBlockLines.has(ln + 1) : isPlainQuoteLast)
          ) {
            const nextLine = doc.line(ln + 1);
            const nextQuoteMatch = nextLine.text.match(QUOTE_PREFIX_RE);
            if (nextQuoteMatch && !HARD_LINE_BREAK_TAIL_RE.test(quoteBodyText)) {
              const nextBodyText = nextLine.text.slice(nextQuoteMatch[1].length);
              const isListBody = (lFrom: number, pLen: number, bText: string) =>
                TASK_REST_RE.test(bText) ||
                UNORDERED_BULLET_RE.test(bText) ||
                ORDERED_LIST_RE.test(bText) ||
                isQuoteBodyPosInsideMarkdownList(tree, lFrom, pLen, bText);
              if (
                nextBodyText.trim().length > 0 &&
                !isListBody(contentBase, quotePrefixMatch[1].length, quoteBodyText) &&
                !isListBody(nextLine.from, nextQuoteMatch[1].length, nextBodyText)
              ) {
                hasQuoteParaGap = true;
              }
            }
          }

          const lineClass = activeCalloutTone
            ? `beread-lp-quote-line beread-lp-callout-line${isCalloutLast ? ' beread-lp-callout-last' : ' beread-lp-callout-mid'}${isCalloutSepLine ? ' beread-lp-callout-sep-line' : ''}${isQuoteBlankLine ? ' beread-lp-quote-blank-line' : ''}${hasQuoteParaGap ? ' beread-lp-quote-para-gap' : ''} beread-lp-callout-tone-${activeCalloutTone}`
            : `beread-lp-quote-line${quotePosClass}${depthClass}${isQuoteBlankLine ? ' beread-lp-quote-blank-line' : ''}${hasQuoteParaGap ? ' beread-lp-quote-para-gap' : ''}`;
          quoteBasePx = activeCalloutTone
            ? CALLOUT_INDENT_PX
            : QUOTE_BASE_INDENT_PX + (Math.min(3, Math.max(1, quoteDepth)) - 1) * QUOTE_NESTED_STEP_PX;
          ranges.push(getCachedLineDecoration(lineClass).range(line.from));

          if (isCalloutSepLine) {
            replaceWholeLine(ln, line.from, line.to, EMPTY_REPLACE_DECO);
          } else if (!selectionTouchesPrefix(state, line.from, prefixEnd)) {
            addReplace(
              ln,
              line.from,
              prefixEnd,
              isEmptyQuoteLine
                ? Decoration.replace({ widget: new EmptyQuoteLineWidget() })
                : EMPTY_REPLACE_DECO
            );
            excludedInlineSpans.add(ln, line.from, prefixEnd);
          }
        }
      } else {
        activeCalloutTone = null;
        activeCalloutCollapsed = false;
      }

      // 2. Horizontal rules
      if (!quotePrefixMatch && HORIZONTAL_RULE_RE.test(text)) {
        if (!selectionOverlapsRange(state, line.from, line.to) && line.from < line.to) {
          addReplace(
            ln,
            line.from,
            line.to,
            Decoration.replace({ widget: new HorizontalRuleWidget() })
          );
        }
        continue;
      }

      // 2b. Standalone non-media note embeds (`![[Note#Heading|Alias]]`)
      if (
        !quotePrefixMatch &&
        !seenHeadingLines.has(line.from) &&
        !nonProseBlockLines.has(ln)
      ) {
        const trimmed = text.trim();
        if (trimmed.startsWith('![[') && trimmed.endsWith(']]')) {
          const lineWikilinks = findWikilinksInLine(text);
          if (lineWikilinks.length === 1) {
            const wl = lineWikilinks[0];
            if (
              wl.isEmbed &&
              text.slice(0, wl.from).trim().length === 0 &&
              text.slice(wl.to).trim().length === 0 &&
              classifyMediaKind(wl.target) === null
            ) {
              if (!selectionOverlapsRange(state, line.from, line.to) && line.from < line.to) {
                const vaultState = useVaultStore.getState();
                const resolved = resolveWikilinkTarget(
                  wl.target,
                  wl.heading,
                  vaultState.tree,
                  vaultState.activePath ?? '',
                  vaultState.vaultPath
                );
                addReplace(
                  ln,
                  line.from,
                  line.to,
                  Decoration.replace({
                    widget: new NoteEmbedCardWidget(
                      {
                        raw: wl.raw,
                        target: wl.target,
                        heading: wl.heading,
                        alias: wl.alias,
                        displayText: wl.displayText,
                        isEmbed: true,
                      },
                      resolved.path,
                      resolved.exists,
                      getFileRevisionForPath(vaultState, resolved.path),
                      config.onWikilinkClick
                    ),
                  })
                );
              }
              continue;
            }
          }
        }
      }

      // 3 & 4. Task lists, unordered bullets, and ordered lists
      const listContentOffset = quotePrefixMatch ? quotePrefixMatch[1].length : 0;
      let inlineFieldContentOffset = listContentOffset;
      const listRestText = listContentOffset > 0 ? text.slice(listContentOffset) : text;
      const indentFrom = contentBase + listContentOffset;
      const hideLeadingFrom = bomOffset > 0 && !quotePrefixMatch ? line.from : indentFrom;

      const taskMatch = listRestText.match(TASK_REST_RE);
      if (taskMatch) {
        const listIndent = taskMatch[1];
        const olMarker = taskMatch[3];
        const checked = taskMatch[5] === 'x' || taskMatch[5] === 'X';
        const indentTo = indentFrom + listIndent.length;
        const bracketFrom = indentTo + taskMatch[2].length;
        const bracketTo = bracketFrom + 3;
        const trailingChar = bracketTo < line.to ? text[bracketTo - contentBase] : '';
        const replaceTo = trailingChar === ' ' || trailingChar === '\t' ? bracketTo + 1 : bracketTo;
        const replaceFrom = olMarker ? bracketFrom : indentTo;
        inlineFieldContentOffset = replaceTo - contentBase;

        const hangPx = olMarker
          ? computeOrderedMarkerHangPx(olMarker) + CHECKBOX_HANG_PX
          : CHECKBOX_HANG_PX;
        const indentPx = quoteBasePx + computeListIndentLevel(listIndent) * LIST_INDENT_STEP_PX + hangPx;
        const revealIndent =
          hideLeadingFrom < indentTo && selectionTouchesPrefix(state, hideLeadingFrom, replaceTo);
        const revealCheckbox = selectionStrictlyInside(state, replaceFrom, replaceTo);

        emitListLine(
          ln,
          line.from,
          indentPx,
          revealIndent || revealCheckbox ? 0 : hangPx,
          hideLeadingFrom,
          indentTo,
          revealIndent
        );
        if (olMarker) {
          const olTo = indentTo + olMarker.length;
          ranges.push(getCachedMarkDecoration('beread-lp-ol-marker').range(indentTo, olTo));
          excludedInlineSpans.add(ln, indentTo, olTo);
        }
        if (checked && replaceTo < line.to) {
          ranges.push(getCachedMarkDecoration('beread-lp-task-checked-text').range(replaceTo, line.to));
        }
        excludedInlineSpans.add(ln, replaceFrom, replaceTo);
        if (!revealCheckbox) {
          addReplace(
            ln,
            replaceFrom,
            replaceTo,
            Decoration.replace({ widget: new TaskCheckboxWidget(bracketFrom, bracketTo, checked) })
          );
        }
      } else {
        const bulletMatch = listRestText.match(UNORDERED_BULLET_RE);
        if (bulletMatch) {
          const depth = computeListIndentLevel(bulletMatch[1]);
          const indentTo = indentFrom + bulletMatch[1].length;
          const prefixEnd = indentTo + 1 + bulletMatch[3].length;
          inlineFieldContentOffset = prefixEnd - contentBase;
          const indentPx = quoteBasePx + depth * LIST_INDENT_STEP_PX + BULLET_HANG_PX;
          const reveal = selectionTouchesPrefix(state, hideLeadingFrom, prefixEnd);
          emitListLine(ln, line.from, indentPx, reveal ? 0 : BULLET_HANG_PX, hideLeadingFrom, indentTo, reveal);
          if (!reveal) {
            addReplace(
              ln,
              indentTo,
              indentTo + 1,
              Decoration.replace({ widget: new BulletMarkerWidget(depth) })
            );
          }
        } else {
          const orderedMatch = listRestText.match(ORDERED_LIST_RE);
          if (orderedMatch) {
            const olMarker = orderedMatch[2];
            const indentTo = indentFrom + orderedMatch[1].length;
            const markerTo = indentTo + olMarker.length;
            const prefixEnd = markerTo + orderedMatch[3].length;
            inlineFieldContentOffset = prefixEnd - contentBase;
            const hangPx = computeOrderedMarkerHangPx(olMarker);
            const indentPx =
              quoteBasePx + computeListIndentLevel(orderedMatch[1]) * LIST_INDENT_STEP_PX + hangPx;
            const reveal = selectionTouchesPrefix(state, hideLeadingFrom, prefixEnd);
            emitListLine(ln, line.from, indentPx, reveal ? 0 : hangPx, hideLeadingFrom, indentTo, reveal);
            ranges.push(getCachedMarkDecoration('beread-lp-ol-marker').range(indentTo, markerTo));
            excludedInlineSpans.add(ln, indentTo, markerTo);
          }
        }
      }

      // 5. Inline extensions on the line
      if (text.includes('%%')) {
        scanObsidianCommentsOnLine(text, contentBase, ln, state, excludedInlineSpans, ranges);
      }
      if (text.includes('[[')) {
        scanWikilinksOnLine(
          text,
          contentBase,
          ln,
          state,
          config,
          blockWidgets,
          excludedInlineSpans,
          addReplace
        );
      }
      if (text.includes('$')) {
        scanInlineMathOnLine(text, contentBase, ln, state, excludedInlineSpans, addReplace);
      }
      if (text.includes('<') || text.includes('://')) {
        scanAutolinksAndBareUrlsOnLine(
          text,
          contentBase,
          ln,
          state,
          excludedInlineSpans,
          linkSpans,
          ranges,
          addReplace
        );
      }
      if (docLinkRefs.size > 0 && text.includes('[')) {
        scanReferenceLinksOnLine(
          text,
          contentBase,
          ln,
          state,
          docLinkRefs,
          excludedInlineSpans,
          linkSpans,
          ranges,
          addReplace
        );
      }
      if (text.includes('<')) {
        scanSafeInlineHtmlOnLine(text, contentBase, ln, state, excludedInlineSpans, addReplace);
      }
      if (text.includes('==')) {
        scanHighlightOnLine(text, contentBase, ln, state, excludedInlineSpans, ranges, addReplace);
      }
      if (text.includes('[^')) {
        scanFootnoteRefsOnLine(text, contentBase, ln, state, excludedInlineSpans, ranges, addReplace);
      }
      if (!seenHeadingLines.has(line.from) && !nonProseBlockLines.has(ln)) {
        if (text.includes('::')) {
          scanInlineFieldsOnLine(
            text,
            contentBase,
            ln,
            inlineFieldContentOffset,
            state,
            excludedInlineSpans,
            linkSpans,
            addReplace
          );
        }
        if (text.includes('#')) {
          scanTagsOnLine(text, contentBase, ln, state, excludedInlineSpans, linkSpans, addReplace);
        }
      }
    }
  }

  ranges.sort(
    (a, b) =>
      a.from - b.from || a.value.startSide - b.value.startSide || a.to - b.to
  );
  return ranges;
}

function buildInlineLivePreviewDecorations(
  view: EditorView,
  config: InlineLivePreviewConfig,
  onMissingHljsLanguage?: (lang: string) => void
): DecorationSet {
  return Decoration.set(
    collectInlineDecorationsForRanges(
      view.state,
      view.visibleRanges,
      config,
      undefined,
      onMissingHljsLanguage
    ),
    true
  );
}

function buildSingleLineDecorations(
  state: EditorState,
  lineFrom: number,
  lineTo: number,
  lineNum: number,
  config: InlineLivePreviewConfig,
  onMissingHljsLanguage?: (lang: string) => void
): Range<Decoration>[] {
  return collectInlineDecorationsForRanges(
    state,
    [{ from: lineFrom, to: lineTo }],
    config,
    lineNum,
    onMissingHljsLanguage
  );
}

function isLineInVisibleRanges(view: EditorView, lineFrom: number, lineTo: number): boolean {
  return view.visibleRanges.some(({ from, to }) => lineTo >= from && lineFrom <= to);
}

const MULTILINE_INLINE_NODES = new Set([
  'StrongEmphasis',
  'Emphasis',
  'Strikethrough',
  'InlineCode',
  'Image',
  'Link',
]);

function hasMultiLineSyntaxOnLine(
  state: EditorState,
  line: { from: number; to: number },
  includeBlockContainers = false
): boolean {
  const tree = syntaxTree(state);
  let found = false;
  tree.iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (found) return false;
      if (node.to <= line.from && (line.from < line.to || node.to < line.from)) return false;
      if (node.from > line.to) return false;
      const name = node.name;
      if (
        name === 'FencedCode' ||
        (includeBlockContainers &&
          (name === 'CodeBlock' || name === 'Table' || name === 'HTMLBlock' || name === 'Blockquote'))
      ) {
        found = true;
        return false;
      }
      if (MULTILINE_INLINE_NODES.has(name) && (node.from < line.from || node.to > line.to)) {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function findPlainSelectionLinesToRebuild(
  update: ViewUpdate,
  oldSelection: EditorSelection = update.startState.selection
): number[] | null {
  const oldRanges = oldSelection.ranges;
  const newRanges = update.state.selection.ranges;
  if (oldRanges.length !== 1 || newRanges.length !== 1) return null;

  const doc = update.state.doc;
  const oldMain = oldRanges[0];
  const newMain = newRanges[0];
  if (oldMain.to > doc.length || newMain.to > doc.length) return null;

  const oldLine = doc.lineAt(oldMain.from).number;
  const newLine = doc.lineAt(newMain.from).number;
  if (doc.lineAt(oldMain.to).number !== oldLine || doc.lineAt(newMain.to).number !== newLine) {
    return null;
  }

  const candidateLines =
    oldLine === newLine
      ? [newLine]
      : oldLine < newLine
        ? [oldLine, newLine]
        : [newLine, oldLine];

  const frontmatterEndLine = findFrontmatterEndLineFromDoc(doc);
  const visibleLines: number[] = [];

  for (const ln of candidateLines) {
    if (ln <= frontmatterEndLine) return null;
    const line = doc.line(ln);
    const cleanText = lineTextWithoutBom(doc, ln);
    if (
      isStructuralBoundaryLine(cleanText) ||
      cleanText.includes('%%') ||
      QUOTE_PREFIX_RE.test(cleanText) ||
      isLineInsideMultilineObsComment(update.state, ln, frontmatterEndLine) ||
      hasMultiLineSyntaxOnLine(update.state, line, true)
    ) {
      return null;
    }
    if (isLineInVisibleRanges(update.view, line.from, line.to)) visibleLines.push(ln);
  }
  return visibleLines;
}

function findPlainSingleLineEdit(update: ViewUpdate): number | null {
  const oldDoc = update.startState.doc;
  const newDoc = update.state.doc;
  if (oldDoc.lines !== newDoc.lines) return null;
  const oldRanges = update.startState.selection.ranges;
  const newRanges = update.state.selection.ranges;
  if (oldRanges.length !== 1 || newRanges.length !== 1) return null;

  let editedLineNum = -1;
  let valid = true;
  update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!valid) return;
    const sA = oldDoc.lineAt(fromA).number;
    const sB = newDoc.lineAt(fromB).number;
    if (oldDoc.lineAt(toA).number !== sA || newDoc.lineAt(toB).number !== sB || sA !== sB) {
      valid = false;
      return;
    }
    if (editedLineNum === -1) editedLineNum = sB;
    else if (editedLineNum !== sB) valid = false;
  });
  if (!valid || editedLineNum === -1) return null;

  const oldMain = oldRanges[0];
  const newMain = newRanges[0];
  if (
    oldDoc.lineAt(oldMain.from).number !== editedLineNum ||
    oldDoc.lineAt(oldMain.to).number !== editedLineNum ||
    newDoc.lineAt(newMain.from).number !== editedLineNum ||
    newDoc.lineAt(newMain.to).number !== editedLineNum
  ) {
    return null;
  }

  const oldLine = oldDoc.line(editedLineNum);
  const newLine = newDoc.line(editedLineNum);
  const oldClean = lineTextWithoutBom(oldDoc, editedLineNum);
  const newClean = lineTextWithoutBom(newDoc, editedLineNum);
  if (
    isStructuralBoundaryLine(oldClean) ||
    isStructuralBoundaryLine(newClean) ||
    oldClean.includes('%%') ||
    newClean.includes('%%') ||
    isLineInsideMultilineObsComment(update.startState, editedLineNum, findFrontmatterEndLineFromDoc(oldDoc)) ||
    isLineInsideMultilineObsComment(update.state, editedLineNum, findFrontmatterEndLineFromDoc(newDoc))
  ) {
    return null;
  }
  const oldQuote = oldClean.match(QUOTE_PREFIX_RE);
  const newQuote = newClean.match(QUOTE_PREFIX_RE);
  if (
    Boolean(oldQuote) !== Boolean(newQuote) ||
    (oldQuote &&
      newQuote &&
      (oldClean.slice(oldQuote[1].length).trim().length === 0) !==
        (newClean.slice(newQuote[1].length).trim().length === 0))
  ) {
    return null;
  }
  if (
    !isLineInVisibleRanges(update.view, newLine.from, newLine.to) ||
    hasMultiLineSyntaxOnLine(update.startState, oldLine, false) ||
    hasMultiLineSyntaxOnLine(update.state, newLine, false)
  ) {
    return null;
  }
  return editedLineNum;
}

const SINGLE_NEWLINE_WITH_INDENT_RE = /^[ \t]*\r?\n[ \t]*$/;
const HORIZONTAL_WHITESPACE_ONLY_RE = /^[ \t]*$/;

export type PlainNewlineEdit =
  | { kind: 'split'; lines: [number, number] }
  | { kind: 'merge'; lines: [number] };

function hasNewlineFastPathHazard(lineText: string, lineNum: number): boolean {
  const cleanText = lineNum === 1 ? stripLeadingBom(lineText) : lineText;
  return (
    isStructuralBoundaryLine(cleanText) ||
    cleanText.includes('|') ||
    cleanText.includes('$$') ||
    cleanText.includes('%%') ||
    cleanText.includes('<') ||
    cleanText.includes('![') ||
    QUOTE_PREFIX_RE.test(cleanText) ||
    (lineNum <= 2 && FRONTMATTER_DELIM_RE.test(lineText))
  );
}

/**
 * Fast path detector for a single-Enter 1-to-2-line split or symmetric
 * Backspace 2-to-1-line merge on plain prose/heading/list lines.
 */
export function findPlainNewlineSplitOrMergeEdit(update: ViewUpdate): PlainNewlineEdit | null {
  const oldDoc = update.startState.doc;
  const newDoc = update.state.doc;
  const isSplit = newDoc.lines === oldDoc.lines + 1;
  const isMerge = newDoc.lines === oldDoc.lines - 1;
  if (!isSplit && !isMerge) return null;

  const oldRanges = update.startState.selection.ranges;
  const newRanges = update.state.selection.ranges;
  if (oldRanges.length !== 1 || newRanges.length !== 1) return null;

  let changeCount = 0;
  let changeFromA = 0;
  let changeToA = 0;
  let insertedText = '';
  update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    changeCount += 1;
    if (changeCount === 1) {
      changeFromA = fromA;
      changeToA = toA;
      insertedText = inserted.toString();
    }
  });
  if (changeCount !== 1) return null;

  const oldFmEnd = findFrontmatterEndLineFromDoc(oldDoc);
  const newFmEnd = findFrontmatterEndLineFromDoc(newDoc);
  const oldBlocks = update.startState.facet(blockWidgetsBlocksFacet);
  const newBlocks = update.state.facet(blockWidgetsBlocksFacet);
  const oldMain = oldRanges[0];
  const newMain = newRanges[0];

  const areLinesSafe = (
    oldLineNums: readonly number[],
    newLineNums: readonly number[]
  ): boolean => {
    for (const ln of oldLineNums) {
      const line = oldDoc.line(ln);
      if (
        hasNewlineFastPathHazard(line.text, ln) ||
        isLineInsideBlockWidget(oldBlocks, line.from, line.to) ||
        isLineInsideMultilineObsComment(update.startState, ln, oldFmEnd) ||
        hasMultiLineSyntaxOnLine(update.startState, line, true)
      ) {
        return false;
      }
    }
    for (const ln of newLineNums) {
      const line = newDoc.line(ln);
      if (
        hasNewlineFastPathHazard(line.text, ln) ||
        isLineInsideBlockWidget(newBlocks, line.from, line.to) ||
        isLineInsideMultilineObsComment(update.state, ln, newFmEnd) ||
        hasMultiLineSyntaxOnLine(update.state, line, true) ||
        !isLineInVisibleRanges(update.view, line.from, line.to)
      ) {
        return false;
      }
    }
    return true;
  };

  if (isSplit) {
    if (!SINGLE_NEWLINE_WITH_INDENT_RE.test(insertedText)) return null;
    const ln = oldDoc.lineAt(changeFromA).number;
    if (
      oldDoc.lineAt(changeToA).number !== ln ||
      ln <= oldFmEnd ||
      ln <= newFmEnd ||
      ln + 1 > newDoc.lines ||
      oldDoc.lineAt(oldMain.from).number !== ln ||
      oldDoc.lineAt(oldMain.to).number !== ln ||
      newDoc.lineAt(newMain.from).number < ln ||
      newDoc.lineAt(newMain.to).number > ln + 1
    ) {
      return null;
    }
    return areLinesSafe([ln], [ln, ln + 1])
      ? { kind: 'split', lines: [ln, ln + 1] }
      : null;
  }

  if (
    !HORIZONTAL_WHITESPACE_ONLY_RE.test(insertedText) ||
    !SINGLE_NEWLINE_WITH_INDENT_RE.test(oldDoc.sliceString(changeFromA, changeToA))
  ) {
    return null;
  }
  const ln = oldDoc.lineAt(changeFromA).number;
  if (
    oldDoc.lineAt(changeToA).number !== ln + 1 ||
    ln <= oldFmEnd ||
    ln <= newFmEnd ||
    ln > newDoc.lines ||
    oldDoc.lineAt(oldMain.from).number < ln ||
    oldDoc.lineAt(oldMain.to).number > ln + 1 ||
    newDoc.lineAt(newMain.from).number !== ln ||
    newDoc.lineAt(newMain.to).number !== ln
  ) {
    return null;
  }
  return areLinesSafe([ln, ln + 1], [ln]) ? { kind: 'merge', lines: [ln] } : null;
}

interface ResolvedFencedCodeBody {
  openLineFrom: number;
  openLineTo: number;
  closeLineFrom: number;
  closeLineTo: number;
  hasCloseFence: boolean;
  codeStart: number;
  codeEnd: number;
}

function resolveEnclosingFencedCodeBody(
  state: EditorState,
  from: number,
  to: number
): ResolvedFencedCodeBody | null {
  const doc = state.doc;
  if (doc.length === 0) return null;
  const clampedFrom = clampPos(from, doc.length);
  const tree = syntaxTree(state);

  let fenceNode: { from: number; to: number } | null = null;
  for (const side of [1, -1] as const) {
    for (let cur = tree.resolveInner(clampedFrom, side); cur; cur = cur.parent!) {
      if (cur.name === 'FencedCode' && cur.from <= from && to <= cur.to) {
        fenceNode = { from: cur.from, to: cur.to };
        break;
      }
      if (!cur.parent) break;
    }
    if (fenceNode) break;
  }
  if (!fenceNode) return null;

  const startLine = doc.lineAt(fenceNode.from).number;
  const endLine = doc.lineAt(Math.max(fenceNode.from, fenceNode.to - 1)).number;
  if (startLine >= endLine) return null;

  const openLine = doc.line(startLine);
  const lang = openLine.text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/)?.[2]?.trim() ?? '';
  if (!lang || BLOCK_WIDGET_FENCE_LANGS.has(lang.toLowerCase())) return null;

  const lastLine = doc.line(endLine);
  const hasCloseFence = endLine > startLine && /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(lastLine.text);
  const codeStart = openLine.to + 1;
  return {
    openLineFrom: openLine.from,
    openLineTo: openLine.to,
    closeLineFrom: lastLine.from,
    closeLineTo: lastLine.to,
    hasCloseFence,
    codeStart,
    codeEnd: hasCloseFence ? Math.max(codeStart, lastLine.from - 1) : fenceNode.to,
  };
}

function isEditInsideLargeFencedCodeBlock(update: ViewUpdate): boolean {
  const oldDoc = update.startState.doc;
  const newDoc = update.state.doc;
  if (newDoc.length <= LARGE_CODE_DEBOUNCE_CHARS) return false;

  const hasFenceInRange = (doc: Text, from: number, to: number) => {
    for (let ln = doc.lineAt(from).number, end = doc.lineAt(to).number; ln <= end; ln++) {
      if (FENCE_LINE_START_RE.test(doc.line(ln).text)) return true;
    }
    return false;
  };

  let hasChange = false;
  let valid = true;
  update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!valid) return;
    hasChange = true;
    const oldFence = resolveEnclosingFencedCodeBody(update.startState, fromA, toA);
    const newFence = resolveEnclosingFencedCodeBody(update.state, fromB, toB);
    if (
      !oldFence ||
      !newFence ||
      newFence.codeEnd - newFence.codeStart <= LARGE_CODE_DEBOUNCE_CHARS ||
      fromA < oldFence.codeStart ||
      toA > oldFence.codeEnd ||
      fromB < newFence.codeStart ||
      toB > newFence.codeEnd ||
      hasFenceInRange(oldDoc, fromA, toA) ||
      hasFenceInRange(newDoc, fromB, toB) ||
      selectionOverlapsRange(update.startState, oldFence.openLineFrom, oldFence.openLineTo) !==
        selectionOverlapsRange(update.state, newFence.openLineFrom, newFence.openLineTo) ||
      (oldFence.hasCloseFence &&
        selectionOverlapsRange(update.startState, oldFence.closeLineFrom, oldFence.closeLineTo)) !==
        (newFence.hasCloseFence &&
          selectionOverlapsRange(update.state, newFence.closeLineFrom, newFence.closeLineTo))
    ) {
      valid = false;
    }
  });
  return hasChange && valid;
}

function resolveLinkRangeAtPos(
  state: EditorState,
  pos: number,
  label: string,
  href: string
): { from: number; to: number } | null {
  const doc = state.doc;
  const clampedPos = clampPos(pos, doc.length);
  const tree = syntaxTree(state);

  for (const side of [1, -1] as const) {
    let urlFallback: { from: number; to: number } | null = null;
    for (let node = tree.resolveInner(clampedPos, side); node; node = node.parent!) {
      if ((node.name === 'Link' || node.name === 'Autolink') && node.from < node.to) {
        return { from: node.from, to: node.to };
      }
      if (node.name === 'URL' && node.from < node.to && !urlFallback) {
        urlFallback = { from: node.from, to: node.to };
      }
      if (!node.parent) break;
    }
    if (urlFallback) return urlFallback;
  }

  const line = doc.lineAt(clampedPos);
  const text = line.text;
  const matches: Array<{ from: number; to: number }> = [];
  const parenCache = new Map<number, number>();

  for (let searchFrom = 0; searchFrom < text.length; ) {
    const start = text.indexOf('[', searchFrom);
    if (start === -1) break;
    if (start > 0 && text.charCodeAt(start - 1) === 0x21) {
      searchFrom = start + 1;
      continue;
    }
    const closeBracket = text.indexOf('](', start + 1);
    if (closeBracket === -1) break;
    const endParen = findBalancedParenEnd(text, closeBracket + 1, true, parenCache);
    if (endParen !== -1) {
      const candLabel = text.slice(start + 1, closeBracket);
      const { href: candHref } = parseMarkdownLinkTarget(text.slice(closeBracket + 2, endParen));
      if (candLabel === label && candHref === href) {
        matches.push({ from: line.from + start, to: line.from + endParen + 1 });
      }
      searchFrom = endParen + 1;
    } else {
      searchFrom = closeBracket + 2;
    }
  }

  if (matches.length === 0 && label) {
    const needle = `[${label}][`;
    for (let refSearch = 0; refSearch < text.length; ) {
      const start = text.indexOf(needle, refSearch);
      if (start === -1) break;
      const refClose = text.indexOf(']', start + needle.length);
      if (refClose === -1) break;
      matches.push({ from: line.from + start, to: line.from + refClose + 1 });
      refSearch = refClose + 1;
    }
  }

  if (matches.length === 0) {
    for (const needle of [label ? `<${label}>` : '', href ? `<${href}>` : '', label, href]) {
      if (!needle) continue;
      for (let idx = 0; idx < text.length; ) {
        const hitIdx = text.indexOf(needle, idx);
        if (hitIdx === -1) break;
        matches.push({ from: line.from + hitIdx, to: line.from + hitIdx + needle.length });
        idx = hitIdx + needle.length;
      }
      if (matches.length > 0) break;
    }
  }

  return pickClosestMatch(matches, clampedPos);
}

function resolveLinkHitFromElement(
  view: EditorView,
  targetEl: HTMLElement
): LivePreviewLinkHit | null {
  const label = targetEl.getAttribute('data-lp-label') ?? '';
  const href = targetEl.getAttribute('data-lp-href') ?? '';
  try {
    const range = resolveLinkRangeAtPos(view.state, view.posAtDOM(targetEl), label, href);
    return range
      ? { from: range.from, to: range.to, label, href, rect: targetEl.getBoundingClientRect() }
      : null;
  } catch {
    return null;
  }
}

function viewportContainsText(view: EditorView, needle: string): boolean {
  const doc = view.state.doc;
  for (const { from, to } of view.visibleRanges) {
    const cFrom = clampPos(from, doc.length);
    const cTo = Math.max(cFrom, clampPos(to, doc.length));
    if (cTo > cFrom && doc.sliceString(cFrom, cTo).includes(needle)) return true;
  }
  return false;
}

export function createInlineLivePreviewExtension(
  config: InlineLivePreviewConfig
): Extension {
  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private lastColorMode: 'light' | 'dark';
      private pointerDown = false;
      private pendingSelectionRefresh = false;
      private deferredStartSelection: EditorSelection | null = null;
      private deferredTreeChanged = false;
      private dirtyFromComposition = false;
      private destroyed = false;
      private largeCodeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
      private compositionFlushRaf: number | null = null;
      private readonly requestedHljsLangs = new Set<string>();
      private readonly detachPointerListeners: () => void;
      private readonly unsubscribeVaultStore: () => void;
      private readonly handleCompositionEnd: () => void;

      private clearLargeCodeRefreshTimer(): void {
        if (this.largeCodeRefreshTimer !== null) {
          clearTimeout(this.largeCodeRefreshTimer);
          this.largeCodeRefreshTimer = null;
        }
      }

      private resetPendingSelection(): void {
        this.pendingSelectionRefresh = false;
        this.deferredStartSelection = null;
        this.deferredTreeChanged = false;
      }

      private requestRefreshIfSafe(): void {
        if (this.destroyed) return;
        if (this.view.composing) {
          this.dirtyFromComposition = true;
          return;
        }
        this.view.dispatch({ effects: forceRefreshInlineEffect.of(null) });
      }

      private scheduleLargeCodeRefresh(): void {
        this.clearLargeCodeRefreshTimer();
        this.largeCodeRefreshTimer = setTimeout(() => {
          this.largeCodeRefreshTimer = null;
          this.requestRefreshIfSafe();
        }, LARGE_CODE_DEBOUNCE_MS);
      }

      private readonly handleMissingHljsLanguage = (lang: string) => {
        if (this.destroyed || this.requestedHljsLangs.has(lang)) return;
        this.requestedHljsLangs.add(lang);
        void ensureHljsLanguage(lang).then((loaded) => {
          if (loaded) this.requestRefreshIfSafe();
        });
      };

      private patchLineDecorations(
        base: DecorationSet,
        state: EditorState,
        lineNums: readonly number[]
      ): DecorationSet {
        const doc = state.doc;
        const firstLine = doc.line(lineNums[0]);
        const lastLine = doc.line(lineNums[lineNums.length - 1]);
        const add: Range<Decoration>[] = [];
        for (const ln of lineNums) {
          const line = doc.line(ln);
          add.push(
            ...buildSingleLineDecorations(
              state,
              line.from,
              line.to,
              ln,
              config,
              this.handleMissingHljsLanguage
            )
          );
        }
        return base.update({
          filterFrom: firstLine.from,
          filterTo: lastLine.to,
          filter: (from, to) => !(from >= firstLine.from && to <= lastLine.to),
          add,
          sort: true,
        });
      }

      constructor(private readonly view: EditorView) {
        this.lastColorMode = config.getColorMode();
        this.decorations = buildInlineLivePreviewDecorations(
          view,
          config,
          this.handleMissingHljsLanguage
        );

        this.handleCompositionEnd = () => {
          const flush = () => {
            this.compositionFlushRaf = null;
            if (!this.destroyed && !this.view.composing && this.dirtyFromComposition) {
              this.view.dispatch({ effects: forceRefreshInlineEffect.of(null) });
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

        let lastObservedRevMap = useVaultStore.getState().fileRevisionByPath;
        let lastObservedTree = useVaultStore.getState().tree;
        let lastObservedVaultPath = useVaultStore.getState().vaultPath;
        this.unsubscribeVaultStore = useVaultStore.subscribe((nextState) => {
          if (this.destroyed) return;
          const nextRevMap = nextState.fileRevisionByPath;
          const revMapChanged = nextRevMap !== lastObservedRevMap;
          const treeChanged = nextState.tree !== lastObservedTree;
          const vaultChanged = nextState.vaultPath !== lastObservedVaultPath;
          if (!revMapChanged && !treeChanged && !vaultChanged) return;

          const prevRevMap = lastObservedRevMap;
          lastObservedRevMap = nextRevMap;
          lastObservedTree = nextState.tree;
          lastObservedVaultPath = nextState.vaultPath;

          if (vaultChanged) {
            noteEmbedContentCache.clear();
          } else if (revMapChanged && noteEmbedContentCache.size > 0) {
            for (const [cachedPath, entry] of noteEmbedContentCache) {
              if ((nextRevMap?.[cachedPath] ?? 0) !== entry.revision) {
                noteEmbedContentCache.delete(cachedPath);
              }
            }
          }

          const embedCardEls = this.view.dom.querySelectorAll<HTMLElement>('.beread-lp-embed-card');
          const hasViewportNoteEmbeds = embedCardEls.length > 0;

          if (revMapChanged && !treeChanged && !vaultChanged) {
            if (!hasViewportNoteEmbeds) return;
            let affected = false;
            for (let i = 0; i < embedCardEls.length; i++) {
              const p = embedCardEls[i].getAttribute('data-embed-path');
              if (p && (nextRevMap?.[p] ?? 0) !== (prevRevMap?.[p] ?? 0)) {
                affected = true;
                break;
              }
            }
            if (affected) queueMicrotask(() => this.requestRefreshIfSafe());
            return;
          }

          if (hasViewportNoteEmbeds || viewportContainsText(this.view, '[[')) {
            queueMicrotask(() => this.requestRefreshIfSafe());
          }
        });

        this.detachPointerListeners = attachPointerFreezeListeners(view, {
          onStart: () => {
            this.pointerDown = true;
            this.pendingSelectionRefresh = false;
            this.deferredStartSelection = this.view.state.selection;
            this.deferredTreeChanged = false;
          },
          onEnd: () => {
            const wasStatePointer = this.view.state.field(pointerSelectingField, false) ?? false;
            if (!this.pointerDown && !wasStatePointer) return;
            this.pointerDown = false;
            if (this.destroyed) {
              this.resetPendingSelection();
              return;
            }
            const shouldSettleInline = this.pendingSelectionRefresh;
            this.pendingSelectionRefresh = false;
            const effects: StateEffect<unknown>[] = [];
            if (wasStatePointer) effects.push(setPointerSelectingEffect.of(false));
            if (shouldSettleInline) {
              effects.push(settleInlineSelectionEffect.of(null));
            } else {
              this.deferredStartSelection = null;
              this.deferredTreeChanged = false;
            }
            if (effects.length > 0) {
              dispatchEffectsWithScrollAnchor(this.view, effects, () => this.destroyed);
            }
          },
          isDestroyed: () => this.destroyed,
        });
      }

      update(update: ViewUpdate) {
        const forceRefresh = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(forceRefreshInlineEffect))
        );
        const settleSelection = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(settleInlineSelectionEffect))
        );
        const isPointerSelecting =
          !settleSelection &&
          (this.pointerDown || (update.state.field(pointerSelectingField, false) ?? false));

        if (update.view.composing) {
          if (update.docChanged) {
            this.clearLargeCodeRefreshTimer();
            this.dirtyFromComposition = true;
            this.decorations = this.decorations.map(update.changes);
          } else if (
            forceRefresh ||
            update.viewportChanged ||
            update.selectionSet ||
            config.getColorMode() !== this.lastColorMode
          ) {
            this.dirtyFromComposition = true;
          }
          return;
        }

        const nextColorMode = config.getColorMode();
        const colorModeChanged = nextColorMode !== this.lastColorMode;
        if (colorModeChanged) this.lastColorMode = nextColorMode;

        if (
          update.docChanged &&
          !this.dirtyFromComposition &&
          !colorModeChanged &&
          !forceRefresh &&
          !update.viewportChanged
        ) {
          const editedLineNum = findPlainSingleLineEdit(update);
          if (editedLineNum !== null) {
            this.clearLargeCodeRefreshTimer();
            this.resetPendingSelection();
            this.decorations = this.patchLineDecorations(
              this.decorations.map(update.changes),
              update.state,
              [editedLineNum]
            );
            return;
          }

          const newlineEdit = findPlainNewlineSplitOrMergeEdit(update);
          if (newlineEdit !== null) {
            this.clearLargeCodeRefreshTimer();
            this.resetPendingSelection();
            this.decorations = this.patchLineDecorations(
              this.decorations.map(update.changes),
              update.state,
              newlineEdit.lines
            );
            return;
          }

          if (isEditInsideLargeFencedCodeBlock(update)) {
            this.resetPendingSelection();
            this.decorations = this.decorations.map(update.changes);
            this.scheduleLargeCodeRefresh();
            return;
          }
        }

        const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
        if (
          this.largeCodeRefreshTimer !== null &&
          !this.dirtyFromComposition &&
          !update.docChanged &&
          !update.viewportChanged &&
          !colorModeChanged &&
          !forceRefresh &&
          !update.selectionSet &&
          treeChanged
        ) {
          return;
        }

        if (
          isPointerSelecting &&
          !this.dirtyFromComposition &&
          !update.docChanged &&
          !update.viewportChanged &&
          !colorModeChanged &&
          !forceRefresh
        ) {
          if (update.selectionSet || treeChanged) {
            if (!this.pendingSelectionRefresh && !this.deferredStartSelection) {
              this.deferredStartSelection = update.startState.selection;
            }
            if (treeChanged) this.deferredTreeChanged = true;
            this.pendingSelectionRefresh = true;
          }
          return;
        }

        const pointerJustSettled =
          settleSelection || (this.pendingSelectionRefresh && !isPointerSelecting);

        const mustRebuild =
          this.dirtyFromComposition ||
          update.docChanged ||
          update.viewportChanged ||
          colorModeChanged ||
          forceRefresh ||
          treeChanged ||
          (pointerJustSettled && this.deferredTreeChanged);

        if (mustRebuild) {
          this.clearLargeCodeRefreshTimer();
          this.dirtyFromComposition = false;
          this.resetPendingSelection();
          this.decorations = buildInlineLivePreviewDecorations(
            update.view,
            config,
            this.handleMissingHljsLanguage
          );
          return;
        }

        if (update.selectionSet || pointerJustSettled) {
          const oldSelection =
            pointerJustSettled && this.deferredStartSelection
              ? this.deferredStartSelection
              : update.startState.selection;
          this.resetPendingSelection();
          const incrementalLines = findPlainSelectionLinesToRebuild(update, oldSelection);
          if (incrementalLines !== null) {
            let nextDecos = this.decorations;
            for (const ln of incrementalLines) {
              nextDecos = this.patchLineDecorations(nextDecos, update.state, [ln]);
            }
            this.decorations = nextDecos;
            return;
          }
          this.clearLargeCodeRefreshTimer();
          this.decorations = buildInlineLivePreviewDecorations(
            update.view,
            config,
            this.handleMissingHljsLanguage
          );
        }
      }

      destroy() {
        this.destroyed = true;
        this.unsubscribeVaultStore();
        this.clearLargeCodeRefreshTimer();
        if (this.compositionFlushRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this.compositionFlushRaf);
          this.compositionFlushRaf = null;
        }
        this.view.contentDOM.removeEventListener('compositionend', this.handleCompositionEnd);
        this.pointerDown = false;
        this.resetPendingSelection();
        this.requestedHljsLangs.clear();
        this.detachPointerListeners();
      }
    },
    { decorations: (v) => v.decorations }
  );

  let linkMouseDown: {
    x: number;
    y: number;
    el: HTMLElement;
    hit: LivePreviewLinkHit | null;
  } | null = null;

  const linkEventHandlers = EditorView.domEventHandlers({
    mousedown(event, view) {
      if (event.button !== 0 || event.altKey) {
        linkMouseDown = null;
        return false;
      }
      const linkEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-lp-link="true"]'
      );
      if (!linkEl) {
        linkMouseDown = null;
        return false;
      }
      linkMouseDown = {
        x: event.clientX,
        y: event.clientY,
        el: linkEl,
        hit: resolveLinkHitFromElement(view, linkEl),
      };
      if ((event.metaKey || event.ctrlKey) && linkMouseDown.hit) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    click(event, view) {
      const down = linkMouseDown;
      linkMouseDown = null;
      if (event.button !== 0 || event.altKey) return false;
      if (!view.state.selection.main.empty && !(event.metaKey || event.ctrlKey)) return false;

      const currentLinkEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-lp-link="true"]'
      );
      let hit: LivePreviewLinkHit | null = null;
      if (down) {
        if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) return false;
        hit = (currentLinkEl ? resolveLinkHitFromElement(view, currentLinkEl) : null) ?? down.hit;
      } else if (currentLinkEl) {
        hit = resolveLinkHitFromElement(view, currentLinkEl);
      }
      if (!hit) return false;
      event.preventDefault();
      config.onLinkClick(hit, event);
      return true;
    },
  });

  return [
    documentLinkRefsField,
    multilineObsCommentsField,
    inlinePlugin,
    linkEventHandlers,
  ];
}
