import {
  EditorSelection,
  type EditorState,
  type Extension,
  type Range,
  StateEffect,
  type Text,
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
  appendPdfPageHash,
  classifyMediaKind,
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
  blockWidgetsBlocksFacet,
  pointerSelectingField,
  setPointerSelectingEffect,
  type BlockDescriptor,
} from './blockWidgets';

export const forceRefreshInlineEffect = StateEffect.define<null>();
export const settleInlineSelectionEffect = StateEffect.define<null>();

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

export interface InlineLivePreviewConfig {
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

export type LivePreviewInlineConfig = InlineLivePreviewConfig;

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

const CALLOUT_ICON_SVGS: Record<CalloutIconId, string> = {
  note: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2.5 13.5l1.1-3.3 7.9-7.7Z"/></svg>',
  info: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 7.5v3.5"/><circle cx="8" cy="5.2" r="0.6" fill="currentColor" stroke="none"/></svg>',
  todo: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/><path d="M5.2 8.2 7.1 10.1 11 6"/></svg>',
  abstract: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2.25" width="11" height="11.5" rx="2"/><path d="M5.25 5.5h5.5M5.25 8h5.5M5.25 10.5h3.5"/></svg>',
  tip: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.25a4 4 0 0 0-2.25 7.3V11a1 1 0 0 0 1 1h2.5a1 1 0 0 0 1-1V9.55A4 4 0 0 0 8 2.25Z"/><path d="M6.25 13.75h3.5"/></svg>',
  success: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.25 8.2 7.1 10.1 11 6"/></svg>',
  question: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M6.2 6.2a1.85 1.85 0 0 1 3.55.7c0 1.25-1.75 1.5-1.75 2.5"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor" stroke="none"/></svg>',
  warning: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.15 2.75a1 1 0 0 1 1.7 0l5.15 9a1 1 0 0 1-.85 1.5H2.85a1 1 0 0 1-.85-1.5l5.15-9Z"/><path d="M8 6.25v3.25"/><circle cx="8" cy="11.25" r="0.6" fill="currentColor" stroke="none"/></svg>',
  important: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 4.75v4"/><circle cx="8" cy="11.1" r="0.65" fill="currentColor" stroke="none"/></svg>',
  caution: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.6 2.25h4.8L13.75 5.6v4.8L10.4 13.75H5.6L2.25 10.4V5.6L5.6 2.25Z"/><path d="M8 5.25v3.5"/><circle cx="8" cy="11" r="0.6" fill="currentColor" stroke="none"/></svg>',
  failure: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5"/></svg>',
  danger: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 1.75 3.75 9h4L7 14.25 12.25 7h-4L9 1.75Z"/></svg>',
  bug: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="6" height="7.5" rx="3"/><path d="M6.25 5V3.75a1.75 1.75 0 0 1 3.5 0V5M2.5 8h2.5M11 8h2.5M3.25 5.5 5 6.5M12.75 5.5 11 6.5M3.25 11.25 5 10.25M12.75 11.25 11 10.25"/></svg>',
  example: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M3 8h10M3 11.5h6.5"/></svg>',
  quote: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 6.5H3.75a1 1 0 0 0-1 1v2.25a1 1 0 0 0 1 1h1.75a1 1 0 0 0 1-1V6.5Zm0 0c0-1.65-.9-2.75-2.5-3.25M13.25 6.5H10.5a1 1 0 0 0-1 1v2.25a1 1 0 0 0 1 1h1.75a1 1 0 0 0 1-1V6.5Zm0 0c0-1.65-.9-2.75-2.5-3.25"/></svg>',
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

const BLOCK_WIDGET_FENCE_LANGS = new Set([
  'mermaid',
  'math',
  'latex',
  'tex',
  'katex',
]);

const RICH_WIDGET_FENCE_LANGS = new Set([
  'diff',
  'patch',
  'dataview',
  'dataviewjs',
]);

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

function isQuoteBodyPosInsideMarkdownList(
  tree: ReturnType<typeof syntaxTree>,
  lineFrom: number,
  prefixLen: number,
  bodyText: string
): boolean {
  const firstNonWs = bodyText.search(/\S/);
  const probePos =
    firstNonWs >= 0 ? lineFrom + prefixLen + firstNonWs : lineFrom + prefixLen;
  let cur: { name: string; parent: { name: string; parent: any } | null } | null =
    tree.resolveInner(probePos, 1);
  while (cur) {
    const name = cur.name;
    if (
      name === 'ListItem' ||
      name === 'BulletList' ||
      name === 'OrderedList'
    ) {
      return true;
    }
    if (name === 'Document') break;
    cur = cur.parent;
  }
  return false;
}
const LIST_INDENT_STEP_PX = 24;
const BULLET_HANG_PX = 23;
const CHECKBOX_HANG_PX = 23;
const QUOTE_BASE_INDENT_PX = 34;
const QUOTE_NESTED_STEP_PX = 26;
const CALLOUT_INDENT_PX = 26;
const BULLET_SYMBOLS = ['•', '◦', '▪'] as const;

export function isCalloutLastLine(doc: Text, ln: number): boolean {
  if (ln >= doc.lines) return true;
  const nextText = doc.line(ln + 1).text;
  if (!QUOTE_PREFIX_RE.test(nextText)) return true;
  const nextCalloutMatch = nextText.match(CALLOUT_LINE_RE);
  if (
    nextCalloutMatch &&
    CALLOUT_TYPES[nextCalloutMatch[3].toLowerCase()]
  ) {
    return true;
  }
  return false;
}

export function isPlainQuoteFirstLine(
  doc: Text,
  ln: number,
  frontmatterEndLine = 0
): boolean {
  if (ln <= 1 || ln <= frontmatterEndLine + 1) return true;
  const prevText = doc.line(ln - 1).text;
  if (!QUOTE_PREFIX_RE.test(prevText)) return true;
  const prevCalloutMatch = prevText.match(CALLOUT_LINE_RE);
  if (
    prevCalloutMatch &&
    CALLOUT_TYPES[prevCalloutMatch[3].toLowerCase()]
  ) {
    return true;
  }
  return false;
}

export function isPlainQuoteLastLine(doc: Text, ln: number): boolean {
  if (ln >= doc.lines) return true;
  const nextText = doc.line(ln + 1).text;
  if (!QUOTE_PREFIX_RE.test(nextText)) return true;
  const nextCalloutMatch = nextText.match(CALLOUT_LINE_RE);
  if (
    nextCalloutMatch &&
    CALLOUT_TYPES[nextCalloutMatch[3].toLowerCase()]
  ) {
    return true;
  }
  return false;
}

export function computeListIndentLevel(indent: string): number {
  let spaces = 0;
  for (let i = 0; i < indent.length; i++) {
    spaces += indent.charCodeAt(i) === 9 /* \t */ ? 4 : 1;
  }
  return Math.floor(spaces / 2);
}

function computeOrderedMarkerHangPx(olMarker: string): number {
  const digits = Math.max(1, olMarker.length - 1);
  return Math.max(23, digits * 9 + 14);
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
  if (candidateIdx === -1) return false;
  return blocks[candidateIdx].to >= lineFrom;
}
const HORIZONTAL_RULE_RE =
  /^ {0,3}(?:(-[ \t]*){3,}|(\*[ \t]*){3,}|(_[ \t]*){3,})$/;
const SAFE_INLINE_HTML_RE =
  /<(?:(kbd|mark|u|sup|sub|abbr)(?:\s+[^>]*)?>.*?<\/\1>|br\s*\/?>)/gi;
const FOOTNOTE_REF_RE = /\[\^([^\]\s]+)\]/g;

const TAG_PRECEDING_RE = /^[\s([{*_=~>（【「『《〈，。；：！？、“‘]$/;
const TAG_BODY_RE = /^([\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*)/u;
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

const docLinkRefCache = new WeakMap<Text, Map<string, string>>();

function normalizeLinkRefLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function getDocumentLinkReferences(
  doc: Text,
  frontmatterEndLine: number
): Map<string, string> {
  const cached = docLinkRefCache.get(doc);
  if (cached) return cached;

  const refs = new Map<string, string>();
  let openFence: { char: string; len: number } | null = null;

  for (let ln = frontmatterEndLine + 1; ln <= doc.lines; ln++) {
    const text = doc.line(ln).text;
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
    if (openFence) continue;

    if (!text.includes(']:')) continue;
    const defMatch = text.match(LINK_REF_DEF_LINE_RE);
    if (!defMatch) continue;
    const rawLabel = defMatch[1];
    if (!rawLabel || rawLabel.startsWith('^')) continue;

    let href = (defMatch[2] ?? defMatch[3] ?? '').trim();
    if (!href && ln < doc.lines) {
      const nextText = doc.line(ln + 1).text.trim();
      const nextMatch = nextText.match(/^(?:<([^<>\r\n]+)>|([^\s<>]+))/);
      if (nextMatch) {
        href = (nextMatch[1] ?? nextMatch[2] ?? '').trim();
      }
    }
    if (!href || /^\s*(?:javascript|vbscript):/i.test(href)) continue;

    const key = normalizeLinkRefLabel(rawLabel);
    if (key && !refs.has(key)) {
      refs.set(key, href);
    }
  }

  docLinkRefCache.set(doc, refs);
  return refs;
}

function trimTrailingBareUrlPunctuation(raw: string): string {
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

function scanAutolinksAndBareUrlsOnLine(
  lineText: string,
  lineFrom: number,
  lineNum: number,
  state: EditorState,
  excludedSpans: LineSpanIndex,
  linkSpans: LineSpanIndex,
  ranges: Range<Decoration>[],
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  if (LINK_REF_DEF_LINE_RE.test(lineText) && lineText.includes(']:')) {
    return;
  }

  // 1. Angle-bracket autolinks `<https://...>`, `<mailto:...>`, `<file:///...>`, `<user@domain>`
  if (lineText.includes('<')) {
    ANGLE_AUTOLINK_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ANGLE_AUTOLINK_RE.exec(lineText)) !== null) {
      const absFrom = lineFrom + match.index;
      const absTo = absFrom + match[0].length;
      if (
        excludedSpans.overlaps(lineNum, absFrom, absTo) ||
        linkSpans.overlaps(lineNum, absFrom, absTo)
      ) {
        continue;
      }
      const rawInner = match[1];
      const href = /^(?:https?:\/\/|mailto:|file:\/\/\/|file:\/\/localhost\/)/i.test(
        rawInner
      )
        ? rawInner
        : `mailto:${rawInner}`;
      linkSpans.add(lineNum, absFrom, absTo);
      excludedSpans.add(lineNum, absFrom, absTo);
      if (!selectionOverlapsRange(state, absFrom, absTo)) {
        addReplace(lineNum, absFrom, absFrom + 1, EMPTY_REPLACE_DECO);
        addReplace(lineNum, absTo - 1, absTo, EMPTY_REPLACE_DECO);
        ranges.push(
          Decoration.mark({
            class: 'beread-lp-link',
            attributes: {
              'data-lp-link': 'true',
              'data-lp-href': href,
              'data-lp-label': rawInner,
              'data-lp-link-kind': 'autolink',
            },
          }).range(absFrom + 1, absTo - 1)
        );
      }
    }
  }

  // 2. Bare `http(s)://...` URLs outside inline code, wikilinks, and markdown links
  if (lineText.includes('://')) {
    BARE_URL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BARE_URL_RE.exec(lineText)) !== null) {
      const startIdx = match.index;
      if (startIdx > 0 && /[A-Za-z0-9_]/.test(lineText[startIdx - 1])) {
        continue;
      }
      const cleaned = trimTrailingBareUrlPunctuation(match[0]);
      if (!/^https?:\/\/\S+/i.test(cleaned)) continue;
      const absFrom = lineFrom + startIdx;
      const absTo = absFrom + cleaned.length;
      if (
        excludedSpans.overlaps(lineNum, absFrom, absTo) ||
        linkSpans.overlaps(lineNum, absFrom, absTo)
      ) {
        continue;
      }
      linkSpans.add(lineNum, absFrom, absTo);
      excludedSpans.add(lineNum, absFrom, absTo);
      ranges.push(
        Decoration.mark({
          class: 'beread-lp-link',
          attributes: {
            'data-lp-link': 'true',
            'data-lp-href': cleaned,
            'data-lp-label': cleaned,
            'data-lp-link-kind': 'bare-url',
          },
        }).range(absFrom, absTo)
      );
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  if (docLinkRefs.size === 0 || !lineText.includes('[')) return;
  if (LINK_REF_DEF_LINE_RE.test(lineText) && lineText.includes(']:')) return;

  const len = lineText.length;
  let i = 0;
  while (i < len) {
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
      i = start + 1;
      continue;
    }
    const refClose = lineText.indexOf(']', closeBracket + 2);
    if (refClose === -1) {
      i = start + 1;
      continue;
    }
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
        Decoration.mark({
          class: 'beread-lp-link',
          attributes: {
            'data-lp-link': 'true',
            'data-lp-href': resolvedHref,
            'data-lp-label': label,
            'data-lp-link-kind': 'reference',
          },
        }).range(absFrom + 1, lineFrom + closeBracket)
      );
    }
  }
}

const LINE_INLINE_FIELD_RE =
  /^([ \t]*)([^:\s[\]()<>`,.;!?，。；！？、"'=/\\][^:\n[\]()<>`,.;!?，。；！？、"'=/\\]{0,63}?)::[ \t]+(.*)$/;
const BRACKET_INLINE_FIELD_RE =
  /^\[([^[\]\n:][^[\]\n]{0,63}?)::[ \t]*([^[\]\n]+?)\]/;
const PAREN_INLINE_FIELD_RE =
  /^\(([^()\n:][^()\n]{0,63}?)::[ \t]*([^()\n]+?)\)/;

const SAFE_INLINE_HTML_PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'kbd',
    'mark',
    'u',
    'sup',
    'sub',
    'abbr',
    'br',
    'b',
    'i',
    'em',
    'strong',
    'code',
    'span',
  ],
  ALLOWED_ATTR: ['class', 'title', 'data-tooltip', 'aria-label', 'tabindex'],
};

// Lightweight synchronous cache mirroring resolved inline KaTeX HTML so
// repeated plugin rebuilds render immediately without flashing raw TeX.
const inlineKatexSyncCache = new Map<string, string>();
const INLINE_KATEX_SYNC_CACHE_MAX = 400;

function cacheInlineKatex(tex: string, html: string): void {
  if (inlineKatexSyncCache.has(tex)) {
    inlineKatexSyncCache.delete(tex);
  }
  inlineKatexSyncCache.set(tex, html);
  if (inlineKatexSyncCache.size > INLINE_KATEX_SYNC_CACHE_MAX) {
    const oldest = inlineKatexSyncCache.keys().next().value;
    if (oldest !== undefined) {
      inlineKatexSyncCache.delete(oldest);
    }
  }
}

function selectionOverlapsRange(
  state: EditorState,
  from: number,
  to: number
): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

function selectionOverlapsLine(
  state: EditorState,
  lineFrom: number,
  lineTo: number
): boolean {
  return selectionOverlapsRange(state, lineFrom, lineTo);
}

function selectionStrictlyInside(
  state: EditorState,
  from: number,
  to: number
): boolean {
  for (const range of state.selection.ranges) {
    if (range.empty) {
      if (range.from > from && range.from < to) {
        return true;
      }
    } else if (range.from < to && range.to > from) {
      return true;
    }
  }
  return false;
}

function selectionTouchesPrefix(
  state: EditorState,
  from: number,
  to: number
): boolean {
  for (const range of state.selection.ranges) {
    if (range.empty) {
      if (range.from >= from && range.from < to) {
        return true;
      }
    } else if (range.from < to && range.to > from) {
      return true;
    }
  }
  return false;
}

function findFrontmatterEndLine(state: EditorState): number {
  const doc = state.doc;
  if (doc.lines < 2) return 0;
  const first = doc.line(1);
  if (!/^(?:\uFEFF)?---[ \t]*$/.test(first.text)) {
    return 0;
  }
  const limit = Math.min(doc.lines, MAX_FRONTMATTER_SCAN_LINES);
  for (let ln = 2; ln <= limit; ln++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(ln).text)) {
      return ln;
    }
  }
  return 0;
}

function decodedEntityLength(str: string, start: number, end: number): number {
  let len = 0;
  let i = start;
  while (i < end) {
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

function lastNonEmpty(stack: string[]): string {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]) return stack[i];
  }
  return '';
}

interface HljsTokenSpan {
  from: number;
  to: number;
  className: string;
}

const hljsSpanCache = new Map<string, HljsTokenSpan[]>();
const HLJS_SPAN_CACHE_MAX = 128;

const inlineHtmlSanitizeCache = new Map<string, string>();
const INLINE_HTML_SANITIZE_CACHE_MAX = 256;

function enhanceInlineAbbrHtml(rawHtml: string): string {
  if (!/<abbr\b/i.test(rawHtml)) {
    return rawHtml;
  }
  return rawHtml.replace(/<abbr\b([^>]*)>/gi, (full, attrsRaw: string) => {
    const titleMatch = attrsRaw.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!titleMatch) {
      return full;
    }
    const rawTitle = titleMatch[1] ?? titleMatch[2] ?? '';
    const escapedTooltip = rawTitle.replace(/"/g, '&quot;');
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

    if (!/\bdata-tooltip\s*=/i.test(attrs)) {
      attrs += ` data-tooltip="${escapedTooltip}"`;
    }
    if (!/\baria-label\s*=/i.test(attrs)) {
      attrs += ` aria-label="${escapedTooltip}"`;
    }
    if (!/\btabindex\s*=/i.test(attrs)) {
      attrs += ' tabindex="0"';
    }
    return `<abbr${attrs}>`;
  });
}

function sanitizeSafeInlineHtml(rawHtml: string): string {
  const cached = inlineHtmlSanitizeCache.get(rawHtml);
  if (cached !== undefined) {
    inlineHtmlSanitizeCache.delete(rawHtml);
    inlineHtmlSanitizeCache.set(rawHtml, cached);
    return cached;
  }
  const sanitized = DOMPurify.sanitize(
    enhanceInlineAbbrHtml(rawHtml),
    SAFE_INLINE_HTML_PURIFY_CONFIG
  );
  inlineHtmlSanitizeCache.set(rawHtml, sanitized);
  if (inlineHtmlSanitizeCache.size > INLINE_HTML_SANITIZE_CACHE_MAX) {
    const oldest = inlineHtmlSanitizeCache.keys().next().value;
    if (oldest !== undefined) {
      inlineHtmlSanitizeCache.delete(oldest);
    }
  }
  return sanitized;
}

function getHljsTokenSpans(code: string, language: string): HljsTokenSpan[] {
  const cacheKey = `${language}\0${code}`;
  const cached = hljsSpanCache.get(cacheKey);
  if (cached !== undefined) {
    hljsSpanCache.delete(cacheKey);
    hljsSpanCache.set(cacheKey, cached);
    return cached;
  }

  const spans: HljsTokenSpan[] = [];
  try {
    const highlighted = hljs.highlight(code, {
      language,
      ignoreIllegals: true,
    }).value;
    const classStack: string[] = [];
    let pos = 0;
    let relOffset = 0;

    while (pos < highlighted.length && relOffset < code.length) {
      if (highlighted.charCodeAt(pos) === 60 /* < */) {
        const gt = highlighted.indexOf('>', pos + 1);
        if (gt === -1) break;
        const tag = highlighted.slice(pos + 1, gt);
        if (tag.startsWith('/')) {
          if (classStack.length > 0) classStack.pop();
        } else {
          const clsMatch = tag.match(/class="([^"]+)"/);
          classStack.push(clsMatch ? clsMatch[1] : '');
        }
        pos = gt + 1;
      } else {
        const nextLt = highlighted.indexOf('<', pos);
        const end = nextLt === -1 ? highlighted.length : nextLt;
        const decodedLen = decodedEntityLength(highlighted, pos, end);
        const activeClass = lastNonEmpty(classStack);
        if (activeClass && decodedLen > 0) {
          const from = relOffset;
          const to = Math.min(code.length, relOffset + decodedLen);
          if (to > from) {
            spans.push({ from, to, className: activeClass });
          }
        }
        relOffset += decodedLen;
        pos = end;
      }
    }
  } catch {
    // Gracefully skip highlighting on malformed snippets
    return spans;
  }

  hljsSpanCache.set(cacheKey, spans);
  if (hljsSpanCache.size > HLJS_SPAN_CACHE_MAX) {
    const oldest = hljsSpanCache.keys().next().value;
    if (oldest !== undefined) {
      hljsSpanCache.delete(oldest);
    }
  }
  return spans;
}

const markDecorationCache = new Map<string, Decoration>();
const EMPTY_REPLACE_DECO = Decoration.replace({});

function getCachedMarkDecoration(className: string): Decoration {
  let deco = markDecorationCache.get(className);
  if (!deco) {
    deco = Decoration.mark({ class: className });
    markDecorationCache.set(className, deco);
  }
  return deco;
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
  if (!code || code.length > MAX_HLJS_CHARS) {
    return;
  }
  const resolvedLang = hljs.getLanguage(language)
    ? language
    : normalizeHljsLanguage(language);
  if (!resolvedLang) {
    return;
  }
  if (!hljs.getLanguage(resolvedLang)) {
    if (isSupportedHljsLanguage(language)) {
      onMissingLanguage?.(resolvedLang);
    }
    return;
  }
  const spans = getHljsTokenSpans(code, resolvedLang);
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    const from = baseOffset + span.from;
    if (from >= maxOffset) break;
    const to = Math.min(maxOffset, baseOffset + span.to);
    if (to > from && to > visFrom && from < visTo) {
      out.push(getCachedMarkDecoration(span.className).range(from, to));
    }
  }
}

const FENCE_LINE_START_RE = /^ {0,3}(?:`{3,}|~{3,})/;
const FRONTMATTER_DELIM_RE = /^(?:\uFEFF)?(?:---|\.\.\.)[ \t]*$/;
const CALLOUT_HEADER_START_RE = /^[ \t]*>[ \t]*\[!/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const OBS_COMMENT_FENCE_RE = /^ {0,3}%%/;

function isStructuralBoundaryLine(text: string): boolean {
  return (
    FENCE_LINE_START_RE.test(text) ||
    FRONTMATTER_DELIM_RE.test(text) ||
    CALLOUT_HEADER_START_RE.test(text) ||
    SETEXT_UNDERLINE_RE.test(text) ||
    OBS_COMMENT_FENCE_RE.test(text)
  );
}

function findMatchingCloseParen(text: string, openParenIdx: number): number {
  let i = openParenIdx + 1;
  let depth = 1;
  let inAngle = false;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
    } else if (inAngle) {
      if (ch === '>') inAngle = false;
    } else if (ch === '<' && i === openParenIdx + 1) {
      inAngle = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
    i++;
  }
  return -1;
}

function parseImageToken(raw: string): { alt: string; src: string } | null {
  if (!raw.startsWith('![') || !raw.endsWith(')')) return null;
  const closeBracket = raw.indexOf('](');
  if (closeBracket === -1) return null;
  const alt = raw.slice(2, closeBracket);
  let target = raw.slice(closeBracket + 2, -1).trim();
  if (!target) return null;

  if (target.startsWith('<')) {
    const closeAngle = target.indexOf('>');
    if (closeAngle !== -1) {
      target = target.slice(1, closeAngle).trim();
    }
  } else {
    // Strip optional quoted title after URL: `path/img.png "title"`
    const titleMatch = target.match(/^(\S+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/);
    if (titleMatch) {
      target = titleMatch[1];
    }
  }

  return target ? { alt, src: target } : null;
}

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
      if (result.html && !result.error) {
        cacheInlineKatex(tex, result.html);
      }
      if (!span.isConnected) return;
      span.classList.remove('beread-math-pending');
      if (result.error || !result.html) {
        span.classList.add('beread-math-error');
        span.textContent = `$${tex}$`;
        if (result.error) {
          span.setAttribute('title', result.error);
        }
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
    const span = document.createElement('span');
    span.className = 'beread-lp-inline-html';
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
const noteEmbedContentCache = new Map<string, string>();
let noteEmbedCacheRevSeq = -1;

function syncNoteEmbedCacheRevision(revSeq: number): void {
  if (noteEmbedCacheRevSeq !== revSeq) {
    noteEmbedCacheRevSeq = revSeq;
    noteEmbedContentCache.clear();
  }
}

function cacheNoteEmbedContent(path: string, content: string): void {
  if (noteEmbedContentCache.has(path)) {
    noteEmbedContentCache.delete(path);
  }
  noteEmbedContentCache.set(path, content);
  if (noteEmbedContentCache.size > NOTE_EMBED_CACHE_MAX) {
    const oldest = noteEmbedContentCache.keys().next().value;
    if (oldest !== undefined) {
      noteEmbedContentCache.delete(oldest);
    }
  }
}

function extractNoteEmbedTitle(parsed: ParsedWikilink): string {
  if (parsed.alias) {
    return parsed.alias;
  }
  if (parsed.target) {
    const normalized = parsed.target.replace(/\\/g, '/').replace(/\/+$/, '');
    const slash = normalized.lastIndexOf('/');
    const base = slash === -1 ? normalized : normalized.slice(slash + 1);
    const stripped = base.replace(/\.(?:md|markdown|mdx)$/i, '');
    return stripped || base;
  }
  return parsed.heading ? `#${parsed.heading}` : parsed.displayText;
}

function extractNoteEmbedExcerptMarkdown(
  rawContent: string,
  heading: string
): { markdown: string; missingHeading: boolean } {
  let body = rawContent.replace(/^\uFEFF/, '');
  body = body.replace(
    /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/,
    ''
  );

  let sectionText = body.replace(/\r\n?/g, '\n');
  const trimmedHeading = heading.trim();
  if (trimmedHeading.length > 0) {
    const sliced = sliceEmbedHeadingSection(sectionText, trimmedHeading);
    if (sliced === null) {
      return { markdown: '', missingHeading: true };
    }
    sectionText = sliced;
  }

  // Convert nested note embeds (`![[OtherNote]]` -> `[[OtherNote]]`) while
  // preserving image and media embeds (`![[diagram.png]]`) intact.
  const flattened = flattenNestedNoteEmbeds(sectionText);
  const sectionLines = flattened.split('\n');

  const outLines: string[] = [];
  let charCount = 0;
  let nonEmptyCount = 0;
  let truncated = false;

  for (let i = 0; i < sectionLines.length; i++) {
    const rawLine = sectionLines[i];
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
        outLines.push('');
      }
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
    nonEmptyCount++;
  }

  while (outLines.length > 0 && outLines[outLines.length - 1] === '') {
    outLines.pop();
  }
  if (truncated && outLines.length > 0 && !outLines[outLines.length - 1].endsWith('…')) {
    outLines[outLines.length - 1] = `${outLines[outLines.length - 1]}…`;
  }
  return { markdown: outLines.join('\n').trim(), missingHeading: false };
}

function resolveLiveWikilinkRange(
  view: EditorView,
  el: HTMLElement,
  raw: string
): { from: number; to: number } | null {
  const doc = view.state.doc;
  try {
    const rawPos = view.posAtDOM(el);
    const pos = Math.max(0, Math.min(rawPos, doc.length));
    const line = doc.lineAt(pos);
    const links = findWikilinksInLine(line.text);
    const matches: Array<{ from: number; to: number }> = [];

    for (let i = 0; i < links.length; i++) {
      const wl = links[i];
      if (wl.raw === raw) {
        matches.push({
          from: line.from + wl.from,
          to: line.from + wl.to,
        });
      }
    }

    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      let best = matches[0];
      let bestDist = Infinity;
      for (let k = 0; k < matches.length; k++) {
        const m = matches[k];
        if (pos >= m.from && pos <= m.to) {
          return m;
        }
        const dist = Math.min(Math.abs(pos - m.from), Math.abs(pos - m.to));
        if (dist < bestDist) {
          best = m;
          bestDist = dist;
        }
      }
      return best;
    }

    if (
      pos + raw.length <= doc.length &&
      doc.sliceString(pos, pos + raw.length) === raw
    ) {
      return { from: pos, to: pos + raw.length };
    }
  } catch {
    // Ignore if widget is no longer attached to view
  }
  return null;
}

class WikilinkWidget extends WidgetType {
  constructor(
    private readonly wikilink: ParsedWikilink,
    private readonly onWikilinkClick?: (
      hit: LivePreviewWikilinkHit,
      event: MouseEvent
    ) => void,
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
    const mediaKind = this.wikilink.target
      ? classifyMediaKind(this.wikilink.target)
      : null;
    const isMediaLink = mediaKind !== null;

    const span = document.createElement('span');
    let cls = 'beread-lp-wikilink';
    if (this.wikilink.isEmbed) cls += ' is-embed';
    if (this.isUnresolved && !isMediaLink) cls += ' is-unresolved';
    if (isMediaLink) cls += ' is-media';
    span.className = cls;
    if (!isMediaLink) {
      span.setAttribute('role', 'link');
      span.setAttribute('data-wikilink-target', this.wikilink.target);
      span.setAttribute('data-wikilink-heading', this.wikilink.heading);
    } else {
      span.setAttribute('data-media-kind', mediaKind);
      span.setAttribute('data-media-target', this.wikilink.target);
    }
    span.setAttribute('data-wikilink-raw', this.wikilink.raw);
    const targetHint = `${this.wikilink.target}${this.wikilink.heading ? `#${this.wikilink.heading}` : ''}`;
    span.setAttribute(
      'title',
      isMediaLink
        ? `${targetHint}（点击编辑源码）`
        : targetHint
          ? `${targetHint}（Alt+点击编辑）`
          : 'Alt+点击编辑'
    );
    span.textContent = this.wikilink.displayText;

    let downPos: { x: number; y: number } | null = null;

    span.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      if (e.altKey || isMediaLink) {
        downPos = null;
        const range = resolveLiveWikilinkRange(view, span, this.wikilink.raw);
        if (range) {
          const innerPos = Math.min(
            range.to,
            range.from + (this.wikilink.isEmbed ? 3 : 2)
          );
          view.dispatch({
            selection: EditorSelection.cursor(innerPos),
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
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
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
    if (
      event instanceof MouseEvent &&
      (event.type === 'mousedown' || event.type === 'click') &&
      event.button === 0
    ) {
      return true;
    }
    return false;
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
    const span = document.createElement('span');
    span.className = 'beread-tag beread-lp-tag';
    span.setAttribute('data-tag', this.tag);
    span.setAttribute('data-tag-priority', this.priority);

    const hash = document.createElement('span');
    hash.className = 'beread-tag-hash';
    hash.textContent = '#';
    span.appendChild(hash);

    const segments = this.tag.split('/');
    for (let i = 0; i < segments.length; i++) {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'beread-tag-sep';
        sep.textContent = '/';
        span.appendChild(sep);
      }
      const seg = document.createElement('span');
      seg.className =
        i < segments.length - 1 ? 'beread-tag-parent' : 'beread-tag-leaf';
      seg.textContent = segments[i];
      span.appendChild(seg);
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
    const wrap = document.createElement('span');
    wrap.className = 'beread-inline-field beread-lp-inline-field';
    wrap.setAttribute('data-field-key', this.key);

    const keyEl = document.createElement('span');
    keyEl.className = 'beread-inline-field-key';
    keyEl.textContent = this.key;

    const valEl = document.createElement('span');
    valEl.className = 'beread-inline-field-val';
    valEl.textContent = this.value;

    wrap.append(keyEl, valEl);
    return wrap;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class NoteEmbedCardWidget extends WidgetType {
  constructor(
    private readonly wikilink: ParsedWikilink,
    private readonly resolvedPath: string | null,
    private readonly isResolved: boolean,
    private readonly fileRevisionSeq: number,
    private readonly onWikilinkClick?: (
      hit: LivePreviewWikilinkHit,
      event: MouseEvent
    ) => void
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
      other.fileRevisionSeq === this.fileRevisionSeq
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('div');
    card.className = this.isResolved
      ? 'beread-embed-card beread-lp-embed-card'
      : 'beread-embed-card beread-lp-embed-card is-missing';
    card.setAttribute('data-embed-target', this.wikilink.target);
    card.setAttribute('data-embed-heading', this.wikilink.heading);
    card.setAttribute('data-embed-alias', this.wikilink.alias);
    card.setAttribute('data-wikilink-raw', this.wikilink.raw);

    const header = document.createElement('div');
    header.className = 'beread-embed-header';

    const icon = document.createElement('span');
    icon.className = 'beread-embed-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.25h5.25L12.5 5.5v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z"/><path d="M9 2.25V5.75h3.5"/><path d="M5.5 8.5h5M5.5 11h3.5"/></svg>';
    header.appendChild(icon);

    const titleEl = document.createElement('span');
    titleEl.className = 'beread-embed-title';
    titleEl.textContent = extractNoteEmbedTitle(this.wikilink);
    header.appendChild(titleEl);

    if (this.wikilink.heading && this.wikilink.target) {
      const headingBadge = document.createElement('span');
      headingBadge.className = 'beread-embed-heading';
      headingBadge.textContent = `#${this.wikilink.heading}`;
      header.appendChild(headingBadge);
    }

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'beread-embed-open-btn';
    openBtn.setAttribute('data-wikilink-target', this.wikilink.target);
    openBtn.setAttribute('data-wikilink-heading', this.wikilink.heading);
    openBtn.textContent = '打开笔记';
    openBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
    });
    openBtn.addEventListener('click', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const range = resolveLiveWikilinkRange(view, card, this.wikilink.raw);
      const docLen = view.state.doc.length;
      const from = range ? range.from : 0;
      const to = range ? range.to : Math.min(docLen, this.wikilink.raw.length);
      this.onWikilinkClick?.(
        {
          from,
          to,
          wikilink: this.wikilink,
          rect: card.getBoundingClientRect(),
        },
        e
      );
    });
    header.appendChild(openBtn);
    card.appendChild(header);

    const body = document.createElement('div');
    body.className = 'beread-embed-body';

    const renderExcerptContent = (rawContent: string, targetPath: string) => {
      const excerpt = extractNoteEmbedExcerptMarkdown(
        rawContent,
        this.wikilink.heading
      );
      if (excerpt.missingHeading) {
        card.classList.add('is-missing');
        const missing = document.createElement('div');
        missing.className = 'beread-embed-missing';
        missing.textContent = `未找到章节「#${this.wikilink.heading}」`;
        body.replaceChildren(missing);
        return;
      }
      if (!excerpt.markdown) {
        card.classList.remove('is-missing');
        body.innerHTML = '<p class="beread-embed-empty">空笔记</p>';
        return;
      }
      card.classList.remove('is-missing');
      const currentVault = useVaultStore.getState();
      const vPath = currentVault.vaultPath;
      const vTree = currentVault.tree;
      body.innerHTML = renderMarkdownProse(excerpt.markdown, {
        stripFrontmatter: true,
        resolveAssetUrl: (rawSrc: string) =>
          resolveLocalAssetUrl(rawSrc, targetPath, vPath),
        resolveWikilinkAsset: (rawTarget: string) => {
          if (vTree.length > 0) {
            const resolvedAsset = resolveWikilinkTarget(
              rawTarget,
              '',
              vTree,
              targetPath,
              vPath
            );
            if (resolvedAsset.exists && resolvedAsset.path) {
              return resolveLocalAssetUrl(
                resolvedAsset.path,
                targetPath,
                vPath
              );
            }
          }
          return resolveLocalAssetUrl(rawTarget, targetPath, vPath);
        },
        isNoteResolved: (rawTarget: string) => {
          const trimmedTarget = rawTarget.trim();
          if (!trimmedTarget) return true;
          return resolveWikilinkTarget(
            trimmedTarget,
            '',
            vTree,
            targetPath,
            vPath
          ).exists;
        },
      });
    };

    if (!this.isResolved || !this.resolvedPath) {
      const missing = document.createElement('div');
      missing.className = 'beread-embed-missing';
      const label = this.wikilink.target || this.wikilink.displayText;
      missing.textContent = `未找到嵌入笔记「${label}」`;
      body.appendChild(missing);
    } else {
      const vaultState = useVaultStore.getState();
      syncNoteEmbedCacheRevision(vaultState.fileRevisionSeq);
      const targetPath = this.resolvedPath;
      const immediateContent =
        targetPath === vaultState.activePath
          ? vaultState.content
          : vaultState.tabDocs[targetPath]?.loaded
            ? vaultState.tabDocs[targetPath].content
            : noteEmbedContentCache.get(targetPath);

      if (immediateContent !== undefined) {
        renderExcerptContent(immediateContent, targetPath);
      } else {
        const loading = document.createElement('div');
        loading.className = 'beread-embed-loading';
        loading.textContent = '正在加载嵌入预览…';
        body.appendChild(loading);

        void readDocument(targetPath)
          .then((result) => {
            cacheNoteEmbedContent(targetPath, result.content);
            if (!card.isConnected) return;
            renderExcerptContent(result.content, targetPath);
            view.requestMeasure();
          })
          .catch(() => {
            if (!card.isConnected) return;
            card.classList.add('is-missing');
            const errEl = document.createElement('div');
            errEl.className = 'beread-embed-missing';
            errEl.textContent = `无法读取嵌入笔记「${extractNoteEmbedTitle(this.wikilink)}」`;
            body.replaceChildren(errEl);
            view.requestMeasure();
          });
      }
    }

    card.appendChild(body);

    // Clicking card outside the open button moves caret onto raw `![[...]]` line
    card.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a')) return;
      e.preventDefault();
      e.stopPropagation();
      const range = resolveLiveWikilinkRange(view, card, this.wikilink.raw);
      if (range) {
        view.dispatch({
          selection: EditorSelection.cursor(Math.min(range.to, range.from + 3)),
          effects: forceRefreshInlineEffect.of(null),
        });
        view.focus();
      }
    });

    return card;
  }

  ignoreEvent(event: Event): boolean {
    if (
      event instanceof MouseEvent &&
      (event.type === 'mousedown' || event.type === 'click') &&
      event.button === 0
    ) {
      return true;
    }
    return false;
  }
}

function resolveLiveImageRange(
  view: EditorView,
  card: HTMLElement,
  alt: string,
  src: string,
  fallbackFrom: number,
  fallbackTo: number,
  wikilinkRaw?: string
): { from: number; to: number } {
  if (wikilinkRaw) {
    const resolved = resolveLiveWikilinkRange(view, card, wikilinkRaw);
    if (resolved) return resolved;
    return { from: fallbackFrom, to: fallbackTo };
  }
  const doc = view.state.doc;
  try {
    const rawPos = view.posAtDOM(card);
    const pos = Math.max(0, Math.min(rawPos, doc.length));
    const line = doc.lineAt(pos);
    const text = line.text;
    const matches: Array<{ from: number; to: number }> = [];

    let searchFrom = 0;
    while (searchFrom < text.length) {
      const start = text.indexOf('![', searchFrom);
      if (start === -1) break;
      const closeBracket = text.indexOf('](', start + 2);
      if (closeBracket === -1) break;

      const endParen = findMatchingCloseParen(text, closeBracket + 1);
      if (endParen !== -1) {
        const raw = text.slice(start, endParen + 1);
        const parsed = parseImageToken(raw);
        if (parsed && parsed.alt === alt && parsed.src === src) {
          matches.push({
            from: line.from + start,
            to: line.from + endParen + 1,
          });
        }
        searchFrom = endParen + 1;
      } else {
        searchFrom = start + 2;
      }
    }

    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      let best = matches[0];
      let bestDist = Infinity;
      for (let k = 0; k < matches.length; k++) {
        const m = matches[k];
        if (pos >= m.from && pos <= m.to) {
          return m;
        }
        const dist = Math.min(Math.abs(pos - m.from), Math.abs(pos - m.to));
        if (dist < bestDist) {
          best = m;
          bestDist = dist;
        }
      }
      return best;
    }
  } catch {
    // Fall back to stored initial offsets if DOM position cannot be resolved
  }
  return { from: fallbackFrom, to: fallbackTo };
}

class ImageInlineWidget extends WidgetType {
  constructor(
    private readonly from: number,
    private readonly to: number,
    private readonly alt: string,
    private readonly src: string,
    private readonly resolvedSrc: string,
    private readonly onImageClick?: (hit: LivePreviewImageHit) => void,
    private readonly widthPx?: number,
    private readonly wikilinkRaw?: string
  ) {
    super();
  }

  eq(other: ImageInlineWidget): boolean {
    return (
      other.alt === this.alt &&
      other.src === this.src &&
      other.resolvedSrc === this.resolvedSrc &&
      other.widthPx === this.widthPx &&
      other.wikilinkRaw === this.wikilinkRaw
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('span');
    card.className = 'beread-lp-image-card';

    const img = document.createElement('img');
    img.className = 'beread-lp-image';
    img.src = this.resolvedSrc;
    img.alt = this.alt;
    img.loading = 'lazy';
    img.draggable = false;
    if (this.widthPx && this.widthPx > 0) {
      img.style.width = `${this.widthPx}px`;
      img.style.maxWidth = '100%';
    }
    img.addEventListener('load', () => {
      view.requestMeasure();
    });
    card.appendChild(img);

    const controls = document.createElement('span');
    controls.className = 'beread-lp-image-controls';

    const badge = document.createElement('span');
    badge.className = 'beread-lp-image-alt';
    badge.textContent = this.alt || this.src;
    controls.appendChild(badge);

    if (this.onImageClick) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'beread-lp-image-btn beread-lp-image-edit';
      editBtn.textContent = '编辑';
      editBtn.setAttribute('aria-label', '编辑图片');
      editBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      editBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const { from, to } = resolveLiveImageRange(
          view,
          card,
          this.alt,
          this.src,
          this.from,
          this.to,
          this.wikilinkRaw
        );
        this.onImageClick?.({
          from,
          to,
          alt: this.alt,
          src: this.src,
          resolvedSrc: this.resolvedSrc,
          rect: card.getBoundingClientRect(),
        });
      });
      controls.appendChild(editBtn);
    }

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'beread-lp-image-btn beread-lp-image-delete';
    deleteBtn.textContent = '删除';
    deleteBtn.setAttribute('aria-label', '删除图片');
    deleteBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    deleteBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const { from, to } = resolveLiveImageRange(
        view,
        card,
        this.alt,
        this.src,
        this.from,
        this.to,
        this.wikilinkRaw
      );
      const docLen = view.state.doc.length;
      if (from >= 0 && to <= docLen && from < to) {
        view.dispatch({
          changes: { from, to, insert: '' },
        });
      }
    });
    controls.appendChild(deleteBtn);

    card.appendChild(controls);
    return card;
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target as HTMLElement | null;
    return Boolean(target?.closest('button, .beread-lp-image-controls'));
  }
}

interface MediaInlineDomState {
  blobUrls: string[];
  destroyed: boolean;
  fallbackAttempted: boolean;
}

const mediaInlineDomStates = new WeakMap<HTMLElement, MediaInlineDomState>();

function resolveWikilinkMediaSource(
  target: string,
  config: InlineLivePreviewConfig
): { resolvedUrl: string; binaryTarget: string } {
  const cleanTarget = stripMediaUrlHash(target).trim();
  if (!cleanTarget) {
    return { resolvedUrl: '', binaryTarget: '' };
  }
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
      vaultState.activePath ?? '',
      vaultState.vaultPath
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

function decodeBase64ToMediaBlobUrl(base64: string, mime: string): string | null {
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

class MediaInlineWidget extends WidgetType {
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
    const meta = parseMediaEmbedMeta(
      this.rawSrc,
      this.altOrAlias,
      this.heading
    );

    const card = document.createElement('span');
    card.className = `cm-lp-media-card beread-lp-media-card is-inline is-${this.mediaKind}`;
    card.dataset.mediaKind = this.mediaKind;
    card.dataset.mediaTarget = this.rawSrc;
    if (meta.page !== undefined) {
      card.dataset.mediaPage = String(meta.page);
    }

    const domState: MediaInlineDomState = {
      blobUrls: [],
      destroyed: false,
      fallbackAttempted: false,
    };
    mediaInlineDomStates.set(card, domState);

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
      let targetFrom = this.from;
      try {
        const rawPos = view.posAtDOM(card);
        const doc = view.state.doc;
        const pos = Math.max(0, Math.min(rawPos, doc.length));
        const line = doc.lineAt(pos);
        const tokenIdx = line.text.indexOf(this.rawToken);
        if (tokenIdx !== -1) {
          targetFrom = line.from + tokenIdx;
        } else {
          targetFrom = pos;
        }
      } catch {
        targetFrom = Math.max(0, Math.min(this.from, view.state.doc.length));
      }
      view.dispatch({
        selection: EditorSelection.cursor(targetFrom),
        effects: forceRefreshInlineEffect.of(null),
        scrollIntoView: true,
      });
      view.focus();
    });
    card.appendChild(editBtn);

    const triggerBlobFallback = (
      defaultMime: string,
      applyUrl: (blobUrl: string) => void
    ) => {
      if (
        domState.fallbackAttempted ||
        domState.destroyed ||
        !this.readBinaryBase64 ||
        !this.binaryTarget
      ) {
        return;
      }
      domState.fallbackAttempted = true;
      void this.readBinaryBase64(this.binaryTarget)
        .then((res) => {
          if (domState.destroyed || !res || !res.base64) {
            return;
          }
          const blobUrl = decodeBase64ToMediaBlobUrl(
            res.base64,
            res.mime || defaultMime
          );
          if (!blobUrl) {
            return;
          }
          if (domState.destroyed) {
            if (
              typeof URL !== 'undefined' &&
              typeof URL.revokeObjectURL === 'function'
            ) {
              URL.revokeObjectURL(blobUrl);
            }
            return;
          }
          domState.blobUrls.push(blobUrl);
          applyUrl(blobUrl);
        })
        .catch(() => {
          // Ignore binary fallback errors
        });
    };

    const titleText = meta.caption || meta.filename || this.rawSrc;

    if (this.mediaKind === 'video') {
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
        const captionEl = document.createElement('span');
        captionEl.className = 'beread-media-caption';
        captionEl.textContent = meta.caption;
        card.appendChild(captionEl);
      }
    } else if (this.mediaKind === 'audio') {
      if (meta.width) {
        card.style.maxWidth = `${meta.width}px`;
      }
      const header = document.createElement('span');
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
      if (meta.width) {
        card.style.maxWidth = `${meta.width}px`;
      }
      const header = document.createElement('span');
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
        Boolean(this.readBinaryBase64) &&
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

    return card;
  }

  destroy(dom: HTMLElement): void {
    const domState = mediaInlineDomStates.get(dom);
    if (domState) {
      domState.destroyed = true;
      if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        for (const url of domState.blobUrls) {
          URL.revokeObjectURL(url);
        }
      }
      domState.blobUrls.length = 0;
      mediaInlineDomStates.delete(dom);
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
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'beread-lp-checkbox';
    input.checked = this.checked;
    input.setAttribute(
      'aria-label',
      this.checked ? '取消完成任务' : '完成任务'
    );

    input.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    input.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (view.composing) return;
      let bracketFrom = this.from;
      let bracketTo = this.to;
      let currentChecked = this.checked;
      try {
        const rawPos = view.posAtDOM(input);
        const pos = Math.max(0, Math.min(rawPos, view.state.doc.length));
        const line = view.state.doc.lineAt(pos);
        const taskMatch = line.text.match(TASK_LINE_RE);
        if (taskMatch) {
          bracketFrom = line.from + taskMatch[1].length;
          bracketTo = bracketFrom + 3;
          currentChecked = taskMatch[3] === 'x' || taskMatch[3] === 'X';
        }
      } catch {
        // Fall back to stored initial offsets
      }
      const docLen = view.state.doc.length;
      if (
        bracketFrom >= 0 &&
        bracketTo <= docLen &&
        bracketTo - bracketFrom === 3
      ) {
        const next = currentChecked ? '[ ]' : '[x]';
        view.dispatch({
          changes: { from: bracketFrom, to: bracketTo, insert: next },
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
    const span = document.createElement('span');
    span.className = 'beread-lp-bullet';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = BULLET_SYMBOLS[this.depth % BULLET_SYMBOLS.length];
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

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
    const wrap = document.createElement('span');
    let cls = `beread-lp-callout-header beread-lp-callout-tone-${this.tone}`;
    if (this.foldMarker) {
      cls +=
        this.foldMarker === '-'
          ? ' is-foldable is-collapsed'
          : ' is-foldable is-expanded';
    }
    wrap.className = cls;

    const resolveLiveBounds = (): {
      lineFrom: number;
      lineTo: number;
      typeFrom: number;
      typeTo: number;
      foldFrom: number;
      foldTo: number;
      foldMarker: '+' | '-' | '';
      matched: boolean;
    } => {
      const doc = view.state.doc;
      try {
        const rawPos = view.posAtDOM(wrap);
        const pos = Math.max(0, Math.min(rawPos, doc.length));
        const line = doc.lineAt(pos);
        const calloutMatch = line.text.match(CALLOUT_LINE_RE);
        if (calloutMatch) {
          const typeFrom = line.from + calloutMatch[1].length;
          const typeTo = typeFrom + calloutMatch[2].length;
          const liveFold: '+' | '-' | '' =
            calloutMatch[4] === '+' || calloutMatch[4] === '-'
              ? calloutMatch[4]
              : '';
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
        return {
          lineFrom: line.from,
          lineTo: line.to,
          typeFrom: Math.max(line.from, Math.min(this.typeFrom, line.to)),
          typeTo: Math.max(line.from, Math.min(this.typeTo, line.to)),
          foldFrom: Math.max(line.from, Math.min(this.typeTo, line.to)),
          foldTo: Math.max(line.from, Math.min(this.typeTo, line.to)),
          foldMarker: '',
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

    wrap.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('select, option, button')) return;
      e.preventDefault();
      e.stopPropagation();

      const live = resolveLiveBounds();
      const docLen = view.state.doc.length;
      const clampedFrom = Math.max(0, Math.min(live.lineFrom, docLen));
      const clampedTo = Math.max(clampedFrom, Math.min(live.lineTo, docLen));
      const clampedTypeTo = Math.max(
        clampedFrom,
        Math.min(live.typeTo, clampedTo)
      );

      // Estimate target offset within the callout header line from click X
      let targetPos = clampedTo;
      const wrapRect = wrap.getBoundingClientRect();
      const titleRect = titleEl.getBoundingClientRect();
      if (wrapRect.width > 0) {
        if (e.clientX <= wrapRect.left + 8) {
          targetPos = clampedFrom;
        } else if (
          titleRect.width > 0 &&
          e.clientX >= titleRect.left &&
          e.clientX <= titleRect.right
        ) {
          const titleTextStart =
            clampedTypeTo < clampedTo &&
            view.state.doc.sliceString(clampedTypeTo, clampedTypeTo + 1) === ' '
              ? clampedTypeTo + 1
              : clampedTypeTo;
          const titleSpanLen = Math.max(0, clampedTo - titleTextStart);
          if (titleSpanLen > 0) {
            const ratio = Math.max(
              0,
              Math.min(1, (e.clientX - titleRect.left) / titleRect.width)
            );
            targetPos = titleTextStart + Math.round(ratio * titleSpanLen);
          } else {
            targetPos = clampedTo;
          }
        } else if (titleRect.width > 0 && e.clientX < titleRect.left) {
          targetPos = clampedTypeTo;
        }
      }

      const anchorPos = e.shiftKey
        ? view.state.selection.main.anchor
        : targetPos;
      view.dispatch({
        selection: e.shiftKey
          ? EditorSelection.single(anchorPos, targetPos)
          : EditorSelection.cursor(targetPos),
        effects: forceRefreshInlineEffect.of(null),
      });
      view.focus();

      // Support drag-selection starting from the callout header after reveal
      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      const handleMove = (moveEvent: MouseEvent) => {
        if (
          !dragging &&
          Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 3
        ) {
          return;
        }
        dragging = true;
        const headPos = view.posAtCoords(
          { x: moveEvent.clientX, y: moveEvent.clientY },
          false
        );
        if (headPos !== null) {
          const clampedAnchor = Math.max(
            0,
            Math.min(anchorPos, view.state.doc.length)
          );
          view.dispatch({
            selection: EditorSelection.single(clampedAnchor, headPos),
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

    const iconEl = document.createElement('span');
    iconEl.className = 'beread-lp-callout-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.innerHTML = CALLOUT_ICON_SVGS[this.icon] ?? CALLOUT_ICON_SVGS.note;
    wrap.appendChild(iconEl);

    const titleEl = document.createElement('span');
    titleEl.className = this.isDefaultTitle
      ? 'beread-lp-callout-title is-default-title'
      : 'beread-lp-callout-title';
    titleEl.textContent = this.title;
    wrap.appendChild(titleEl);

    if (this.foldMarker) {
      const foldBtn = document.createElement('button');
      foldBtn.type = 'button';
      foldBtn.className = 'beread-lp-callout-fold-btn';
      foldBtn.setAttribute(
        'aria-expanded',
        this.foldMarker === '+' ? 'true' : 'false'
      );
      foldBtn.setAttribute(
        'aria-label',
        this.foldMarker === '+' ? '折叠提示框' : '展开提示框'
      );
      foldBtn.setAttribute('data-callout-fold', this.foldMarker);
      foldBtn.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5"/></svg>';
      foldBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      foldBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const live = resolveLiveBounds();
        const docLen = view.state.doc.length;
        if (
          live.matched &&
          live.foldMarker &&
          live.foldFrom >= 0 &&
          live.foldTo <= docLen &&
          live.foldFrom < live.foldTo
        ) {
          const nextMarker = live.foldMarker === '-' ? '+' : '-';
          view.dispatch({
            changes: {
              from: live.foldFrom,
              to: live.foldTo,
              insert: nextMarker,
            },
          });
        }
      });
      wrap.appendChild(foldBtn);
    }

    const select = document.createElement('select');
    select.className = 'beread-lp-callout-select';
    select.setAttribute('aria-label', '切换提示框类型');
    for (const key of CALLOUT_TYPE_KEYS) {
      const meta = CALLOUT_TYPES[key];
      const option = document.createElement('option');
      option.value = key;
      option.textContent = meta.label;
      if (key === this.kind) {
        option.selected = true;
      }
      select.appendChild(option);
    }

    select.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    select.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    select.addEventListener('change', (e) => {
      e.stopPropagation();
      const nextKind = select.value.toUpperCase();
      const live = resolveLiveBounds();
      const docLen = view.state.doc.length;
      if (
        live.matched &&
        live.typeFrom >= 0 &&
        live.typeTo <= docLen &&
        live.typeFrom < live.typeTo
      ) {
        view.dispatch({
          changes: {
            from: live.typeFrom,
            to: live.typeTo,
            insert: `[!${nextKind}]`,
          },
        });
      }
    });

    wrap.appendChild(select);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    if (event instanceof MouseEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest('select, option, button')) {
        return true;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return false;
      }
    }
    return true;
  }
}

class EmptyQuoteLineWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'beread-lp-quote-empty-spacer';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = '\u200b';
    return span;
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
    const wrap = document.createElement('span');
    wrap.className = 'beread-lp-hr-widget';
    wrap.setAttribute('role', 'separator');

    const line = document.createElement('span');
    line.className = 'beread-lp-hr-line';
    wrap.appendChild(line);

    wrap.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        const rawPos = view.posAtDOM(wrap);
        const pos = Math.max(0, Math.min(rawPos, view.state.doc.length));
        const docLine = view.state.doc.lineAt(pos);
        view.dispatch({
          selection: EditorSelection.cursor(docLine.to),
          effects: forceRefreshInlineEffect.of(null),
        });
        view.focus();
      } catch {
        // Ignore if widget is no longer attached to view
      }
    });

    return wrap;
  }
}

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
        list = [];
        byLine.set(lineNum, list);
      }
      list.push([from, to]);
    },
    overlaps(lineNum: number, from: number, to: number): boolean {
      const list = byLine.get(lineNum);
      if (!list) return false;
      for (let i = 0; i < list.length; i++) {
        const [a, b] = list[i];
        if (from < b && to > a) {
          return true;
        }
      }
      return false;
    },
    clearLine(lineNum: number) {
      byLine.delete(lineNum);
    },
  };
}

interface CalloutLineContext {
  tone: CalloutTone;
  collapsed: boolean;
}

function resolveCalloutContextBeforeLine(
  state: EditorState,
  startLine: number,
  frontmatterEndLine: number
): CalloutLineContext | null {
  const doc = state.doc;
  const minLine = Math.max(
    frontmatterEndLine + 1,
    startLine - MAX_CALLOUT_LOOKBACK_LINES
  );
  for (let ln = startLine - 1; ln >= minLine; ln--) {
    const text = doc.line(ln).text;
    if (!QUOTE_PREFIX_RE.test(text)) {
      return null;
    }
    const calloutMatch = text.match(CALLOUT_LINE_RE);
    if (calloutMatch) {
      const meta = CALLOUT_TYPES[calloutMatch[3].toLowerCase()];
      if (meta) {
        return {
          tone: meta.tone,
          collapsed: calloutMatch[4] === '-',
        };
      }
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  const len = lineText.length;
  for (let i = 0; i < len; i++) {
    const ch = lineText.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i++;
      continue;
    }
    if (ch !== 0x24 /* $ */) continue;

    if (i + 2 >= len) break;
    const afterOpen = lineText.charCodeAt(i + 1);

    // Mid-line single-line `$$a + b$$` math without leaving stray `$`
    if (afterOpen === 0x24 /* $ */) {
      // Skip runs of 3+ `$`
      if (i + 2 < len && lineText.charCodeAt(i + 2) === 0x24) {
        let runEnd = i + 2;
        while (runEnd < len && lineText.charCodeAt(runEnd) === 0x24) {
          runEnd++;
        }
        i = runEnd - 1;
        continue;
      }

      let end = -1;
      for (let j = i + 2; j < len - 1; j++) {
        const c = lineText.charCodeAt(j);
        if (c === 0x5c /* \ */) {
          j++;
          continue;
        }
        if (
          c === 0x24 /* $ */ &&
          lineText.charCodeAt(j + 1) === 0x24 /* $ */
        ) {
          const afterClose = j + 2 < len ? lineText.charCodeAt(j + 2) : 0;
          if (afterClose !== 0x24) {
            end = j;
            break;
          }
        }
      }

      if (end > i + 2) {
        const tex = lineText.slice(i + 2, end).trim();
        if (tex.length > 0) {
          const absFrom = lineFrom + i;
          const absTo = lineFrom + end + 2;
          if (!excludedSpans.overlaps(lineNum, absFrom, absTo)) {
            excludedSpans.add(lineNum, absFrom, absTo);
            if (!selectionOverlapsRange(state, absFrom, absTo)) {
              addReplace(
                lineNum,
                absFrom,
                absTo,
                Decoration.replace({ widget: new MathInlineWidget(tex) })
              );
            }
          }
          i = end + 1;
          continue;
        }
      }
      // Advance past the second `$` so unmatched `$$` never falsely opens `$...$`
      i += 1;
      continue;
    }

    if (afterOpen === 0x20 || afterOpen === 0x09) {
      continue;
    }

    let end = -1;
    for (let j = i + 1; j < len; j++) {
      const c = lineText.charCodeAt(j);
      if (c === 0x5c /* \ */) {
        j++;
        continue;
      }
      if (c === 0x24 /* $ */) {
        const beforeClose = lineText.charCodeAt(j - 1);
        if (beforeClose === 0x20 || beforeClose === 0x09) {
          // Currency-safe rule: abort instead of scanning past another `$`
          break;
        }
        const afterClose = j + 1 < len ? lineText.charCodeAt(j + 1) : 0;
        if (afterClose >= 0x30 && afterClose <= 0x39) {
          // Reject `$5+$10` style currency expressions and abort
          break;
        }
        end = j;
        break;
      }
    }

    if (end > i + 1) {
      const absFrom = lineFrom + i;
      const absTo = lineFrom + end + 1;
      if (!excludedSpans.overlaps(lineNum, absFrom, absTo)) {
        excludedSpans.add(lineNum, absFrom, absTo);
        if (!selectionOverlapsRange(state, absFrom, absTo)) {
          const tex = lineText.slice(i + 1, end);
          addReplace(
            lineNum,
            absFrom,
            absTo,
            Decoration.replace({ widget: new MathInlineWidget(tex) })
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  const len = lineText.length;
  for (let i = 0; i < len - 3; i++) {
    const ch = lineText.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i++;
      continue;
    }
    if (ch !== 0x3d /* = */ || lineText.charCodeAt(i + 1) !== 0x3d) {
      continue;
    }

    const openAbsFrom = lineFrom + i;
    const openAbsTo = openAbsFrom + 2;
    if (excludedSpans.overlaps(lineNum, openAbsFrom, openAbsTo)) {
      continue;
    }

    const afterOpen = lineText.charCodeAt(i + 2);
    if (afterOpen === 0x3d || afterOpen === 0x20 || afterOpen === 0x09) {
      continue;
    }

    let end = -1;
    for (let j = i + 2; j < len - 1; j++) {
      if (lineText.charCodeAt(j) === 0x5c /* \ */) {
        j++;
        continue;
      }
      if (
        lineText.charCodeAt(j) === 0x3d &&
        lineText.charCodeAt(j + 1) === 0x3d
      ) {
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

    if (end > i + 2) {
      const absFrom = lineFrom + i;
      const absTo = lineFrom + end + 2;
      ranges.push(
        getCachedMarkDecoration('beread-lp-mark').range(
          absFrom + 2,
          absTo - 2
        )
      );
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  FOOTNOTE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FOOTNOTE_REF_RE.exec(lineText)) !== null) {
    const startIdx = match.index;
    const endIdx = startIdx + match[0].length;
    // Skip footnote definitions (`[^id]: ...`)
    if (lineText.charCodeAt(endIdx) === 0x3a /* : */) {
      continue;
    }
    const absFrom = lineFrom + startIdx;
    const absTo = lineFrom + endIdx;
    if (excludedSpans.overlaps(lineNum, absFrom, absTo)) {
      continue;
    }
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      addReplace(lineNum, absFrom, absFrom + 2, EMPTY_REPLACE_DECO);
      ranges.push(
        getCachedMarkDecoration('beread-lp-footnote-ref').range(
          absFrom + 2,
          absTo - 1
        )
      );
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  if (!lineText.includes('<')) return;
  SAFE_INLINE_HTML_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SAFE_INLINE_HTML_RE.exec(lineText)) !== null) {
    const rawHtml = match[0];
    const absFrom = lineFrom + match.index;
    const absTo = absFrom + rawHtml.length;
    if (excludedSpans.overlaps(lineNum, absFrom, absTo)) {
      continue;
    }
    excludedSpans.add(lineNum, absFrom, absTo);
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      addReplace(
        lineNum,
        absFrom,
        absTo,
        Decoration.replace({ widget: new InlineHtmlWidget(rawHtml) })
      );
    }
  }
}

function hasOddLeadingBackslashes(src: string, idx: number): boolean {
  let count = 0;
  let p = idx - 1;
  while (p >= 0 && src.charCodeAt(p) === 0x5c /* \ */) {
    count++;
    p--;
  }
  return (count & 1) === 1;
}

function isValidInlineFieldKey(rawKey: string): boolean {
  const key = rawKey.trim();
  if (!key || key.length > 64) return false;
  if (key.includes('://') || key.includes('::')) return false;
  return true;
}

interface MultilineObsCommentBlock {
  startLine: number;
  endLine: number;
  openFrom: number;
  closeFrom: number;
}

function computeCodeSpanRangesOnLine(lineText: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  if (!lineText.includes('`')) return spans;
  const len = lineText.length;
  let i = 0;
  while (i < len) {
    const ch = lineText.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += i + 1 < len ? 2 : 1;
      continue;
    }
    if (ch === 0x60 /* ` */) {
      let tickEnd = i + 1;
      while (tickEnd < len && lineText.charCodeAt(tickEnd) === 0x60) {
        tickEnd++;
      }
      const tickCount = tickEnd - i;
      let scan = tickEnd;
      let matchedClose = -1;
      while (scan < len) {
        if (lineText.charCodeAt(scan) === 0x60) {
          let closeEnd = scan + 1;
          while (closeEnd < len && lineText.charCodeAt(closeEnd) === 0x60) {
            closeEnd++;
          }
          if (closeEnd - scan === tickCount) {
            matchedClose = closeEnd;
            break;
          }
          scan = closeEnd;
          continue;
        }
        scan++;
      }
      if (matchedClose !== -1) {
        spans.push([i, matchedClose]);
        i = matchedClose;
      } else {
        i = tickEnd;
      }
      continue;
    }
    i++;
  }
  return spans;
}

function isIdxInsideCodeSpans(
  idx: number,
  codeSpans: ReadonlyArray<[number, number]>
): boolean {
  for (let k = 0; k < codeSpans.length; k++) {
    const [a, b] = codeSpans[k];
    if (idx >= a && idx < b) return true;
    if (a > idx) break;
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
      lineText.charCodeAt(i) === 0x25 /* % */ &&
      lineText.charCodeAt(i + 1) === 0x25 /* % */ &&
      !hasOddLeadingBackslashes(lineText, i) &&
      (!codeSpans || !isIdxInsideCodeSpans(i, codeSpans))
    ) {
      return i;
    }
  }
  return -1;
}

function scanMultilineObsidianComments(
  doc: Text,
  minLine: number,
  maxLine: number,
  frontmatterEndLine: number
): Map<number, MultilineObsCommentBlock> {
  const result = new Map<number, MultilineObsCommentBlock>();
  const scanStart = Math.max(frontmatterEndLine + 1, minLine - 200);
  const scanEnd = Math.min(doc.lines, maxLine + 200);

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let openLine = -1;
  let openFrom = -1;

  for (let ln = scanStart; ln <= scanEnd; ln++) {
    const line = doc.line(ln);
    const text = line.text;

    const fenceMatch = text.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch && openLine === -1) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
        continue;
      } else if (
        fenceMatch[1][0] === fenceChar &&
        fenceMatch[1].length >= fenceLen &&
        text.trim().length === fenceMatch[1].length
      ) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;
    if (!text.includes('%%')) continue;

    const codeSpans = computeCodeSpanRangesOnLine(text);

    if (openLine === -1) {
      // Pair up any complete same-line `%%...%%` outside inline code spans;
      // if an unmatched `%%` remains, it opens a multi-line comment.
      let searchPos = 0;
      while (searchPos < text.length - 1) {
        const delimIdx = findUnescapedDoublePercent(text, searchPos, codeSpans);
        if (delimIdx === -1) break;
        const sameLineClose = findUnescapedDoublePercent(
          text,
          delimIdx + 2,
          codeSpans
        );
        if (sameLineClose !== -1) {
          searchPos = sameLineClose + 2;
        } else {
          openLine = ln;
          openFrom = line.from + delimIdx;
          break;
        }
      }
    } else {
      const closeIdx = findUnescapedDoublePercent(text, 0);
      if (closeIdx !== -1) {
        const block: MultilineObsCommentBlock = {
          startLine: openLine,
          endLine: ln,
          openFrom,
          closeFrom: line.from + closeIdx,
        };
        const clampedStart = Math.max(openLine, minLine);
        const clampedEnd = Math.min(ln, maxLine);
        for (let k = clampedStart; k <= clampedEnd; k++) {
          if (!result.has(k)) {
            result.set(k, block);
          }
        }
        openLine = -1;
        openFrom = -1;

        // Check if another unmatched `%%` opens after `closeIdx + 2` on the same line
        let searchPos = closeIdx + 2;
        while (searchPos < text.length - 1) {
          const nextOpen = findUnescapedDoublePercent(text, searchPos, codeSpans);
          if (nextOpen === -1) break;
          const nextClose = findUnescapedDoublePercent(
            text,
            nextOpen + 2,
            codeSpans
          );
          if (nextClose !== -1) {
            searchPos = nextClose + 2;
          } else {
            openLine = ln;
            openFrom = line.from + nextOpen;
            break;
          }
        }
      }
    }
  }

  return result;
}

function isLineInsideMultilineObsComment(
  doc: Text,
  ln: number,
  frontmatterEndLine: number
): boolean {
  const blocks = scanMultilineObsidianComments(doc, ln, ln, frontmatterEndLine);
  return blocks.has(ln);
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
      lineText.charCodeAt(i) !== 0x25 /* % */ ||
      lineText.charCodeAt(i + 1) !== 0x25 /* % */ ||
      hasOddLeadingBackslashes(lineText, i) ||
      isIdxInsideCodeSpans(i, codeSpans)
    ) {
      continue;
    }

    const closeIdx = findUnescapedDoublePercent(lineText, i + 2, codeSpans);
    if (closeIdx === -1) {
      break;
    }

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
            getCachedMarkDecoration(
              'beread-lp-obs-comment beread-lp-obs-comment-body'
            ).range(absFrom + 2, absTo - 2)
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  if (!lineText.includes('::')) return;

  // 1. Line-leading `key:: value`
  if (contentStartOffset < lineText.length) {
    const rest = lineText.slice(contentStartOffset);
    const lineMatch = rest.match(LINE_INLINE_FIELD_RE);
    if (lineMatch && isValidInlineFieldKey(lineMatch[2])) {
      const key = lineMatch[2].trim();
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
              Decoration.replace({ widget: new InlineFieldWidget(key, value) })
            );
          }
          return;
        }
      }
    }
  }

  // 2. Bracketed `[key:: value]` and parenthesized `(key:: value)`
  for (let i = 0; i < lineText.length - 4; i++) {
    const ch = lineText[i];
    if (ch !== '[' && ch !== '(') continue;
    if (hasOddLeadingBackslashes(lineText, i)) continue;
    if (ch === '[' && lineText[i + 1] === '[') {
      i++;
      continue;
    }

    const sub = lineText.slice(i);
    const fieldMatch =
      ch === '['
        ? sub.match(BRACKET_INLINE_FIELD_RE)
        : sub.match(PAREN_INLINE_FIELD_RE);
    if (!fieldMatch || !isValidInlineFieldKey(fieldMatch[1])) continue;

    const key = fieldMatch[1].trim();
    const value = fieldMatch[2].trim();
    if (value.length === 0) continue;

    const absFrom = lineFrom + i;
    const absTo = absFrom + fieldMatch[0].length;
    if (
      excludedSpans.overlaps(lineNum, absFrom, absTo) ||
      linkSpans.overlaps(lineNum, absFrom, absTo)
    ) {
      continue;
    }
    excludedSpans.add(lineNum, absFrom, absTo);
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      addReplace(
        lineNum,
        absFrom,
        absTo,
        Decoration.replace({ widget: new InlineFieldWidget(key, value) })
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  if (!lineText.includes('#')) return;

  const bareUrlSpans: Array<[number, number]> = [];
  if (lineText.includes('://')) {
    BARE_URL_RE.lastIndex = 0;
    let urlMatch: RegExpExecArray | null;
    while ((urlMatch = BARE_URL_RE.exec(lineText)) !== null) {
      bareUrlSpans.push([
        lineFrom + urlMatch.index,
        lineFrom + urlMatch.index + urlMatch[0].length,
      ]);
    }
  }

  const overlapsBareUrl = (from: number, to: number): boolean => {
    for (let k = 0; k < bareUrlSpans.length; k++) {
      if (from < bareUrlSpans[k][1] && to > bareUrlSpans[k][0]) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < lineText.length - 1; i++) {
    if (lineText.charCodeAt(i) !== 0x23 /* # */) continue;
    const prevChar = i > 0 ? lineText[i - 1] : '';
    if (prevChar !== '' && !TAG_PRECEDING_RE.test(prevChar)) {
      continue;
    }

    const tagMatch = lineText.slice(i + 1).match(TAG_BODY_RE);
    if (!tagMatch) continue;
    const tagBody = tagMatch[1];
    const endIdx = i + 1 + tagBody.length;
    const afterChar = endIdx < lineText.length ? lineText[endIdx] : '';
    if (
      !TAG_HAS_NON_DIGIT_RE.test(tagBody) ||
      afterChar === '/' ||
      afterChar === '#'
    ) {
      continue;
    }

    const absFrom = lineFrom + i;
    const absTo = lineFrom + endIdx;
    if (
      excludedSpans.overlaps(lineNum, absFrom, absTo) ||
      linkSpans.overlaps(lineNum, absFrom, absTo) ||
      overlapsBareUrl(absFrom, absTo)
    ) {
      continue;
    }
    excludedSpans.add(lineNum, absFrom, absTo);
    if (!selectionOverlapsRange(state, absFrom, absTo)) {
      const priority = TAG_PRIORITY_RE.test(tagBody)
        ? tagBody.toLowerCase()
        : '';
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
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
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
  addReplace: (lineNum: number, from: number, to: number, deco: Decoration) => boolean
): void {
  const wikilinks = findWikilinksInLine(lineText);
  if (wikilinks.length === 0) return;

  const vaultState = useVaultStore.getState();
  const hasVaultTree = vaultState.tree.length > 0;
  const lineTo = lineFrom + lineText.length;

  for (let i = 0; i < wikilinks.length; i++) {
    const wl = wikilinks[i];
    const absFrom = lineFrom + wl.from;
    const absTo = lineFrom + wl.to;
    if (excludedSpans.overlaps(lineNum, absFrom, absTo)) {
      continue;
    }
    excludedSpans.add(lineNum, absFrom, absTo);

    if (selectionOverlapsRange(state, absFrom, absTo)) {
      continue;
    }

    const mediaKind =
      wl.isEmbed && wl.target ? classifyMediaKind(wl.target) : null;

    if (mediaKind === 'image') {
      const { resolvedUrl } = resolveWikilinkMediaSource(wl.target, config);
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
            wl.raw
          ),
        })
      );
      continue;
    }

    if (
      mediaKind === 'video' ||
      mediaKind === 'audio' ||
      mediaKind === 'pdf'
    ) {
      if (hasUnfocusedMediaBlockOnLine(blockWidgets, state, lineFrom, lineTo)) {
        continue;
      }
      const { resolvedUrl, binaryTarget } = resolveWikilinkMediaSource(
        wl.target,
        config
      );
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

    let isUnresolved = false;
    if (
      !wl.isEmbed &&
      hasVaultTree &&
      wl.target &&
      classifyMediaKind(wl.target) === null
    ) {
      const resolved = resolveWikilinkTarget(
        wl.target,
        wl.heading,
        vaultState.tree,
        vaultState.activePath ?? '',
        vaultState.vaultPath
      );
      isUnresolved = !resolved.exists;
    }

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
  const frontmatterEndLine = findFrontmatterEndLine(state);

  if (singleLineNum !== undefined && singleLineNum <= frontmatterEndLine) {
    return ranges;
  }

  const replaceSpans = createLineSpanIndex();
  const excludedInlineSpans = createLineSpanIndex();
  const linkSpans = createLineSpanIndex();

  const seenHeadingLines = new Set<number>();
  const seenCodeLines = new Set<number>();
  const highlightedFences = new Set<number>();
  const codeBlockLines = new Set<number>();
  const nonProseBlockLines = new Set<number>();
  const setextLines = new Set<number>();
  const processedVisibleLines = new Set<number>();
  const blockWidgets = state.facet(blockWidgetsBlocksFacet);
  const docLinkRefs = getDocumentLinkReferences(doc, frontmatterEndLine);

  let minScanLine = doc.lines;
  let maxScanLine = 1;
  for (const { from, to } of scanRanges) {
    const cFrom = Math.max(0, Math.min(from, doc.length));
    const cTo = Math.max(cFrom, Math.min(to, doc.length));
    minScanLine = Math.min(minScanLine, doc.lineAt(cFrom).number);
    maxScanLine = Math.max(maxScanLine, Math.min(doc.lines, doc.lineAt(cTo).number));
  }
  const multilineCommentByLine =
    scanRanges.length > 0 && minScanLine <= maxScanLine
      ? scanMultilineObsidianComments(
          doc,
          minScanLine,
          maxScanLine,
          frontmatterEndLine
        )
      : new Map<number, MultilineObsCommentBlock>();

  const addReplace = (
    lineNum: number,
    from: number,
    to: number,
    deco: Decoration
  ): boolean => {
    if (from >= to) return false;
    const line = doc.line(lineNum);
    if (from < line.from || to > line.to) return false;
    if (replaceSpans.overlaps(lineNum, from, to)) return false;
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
      if (r.from >= lineFrom && r.to <= lineTo && r.to > r.from) {
        ranges.splice(idx, 1);
      }
    }
    replaceSpans.clearLine(lineNum);
    excludedInlineSpans.add(lineNum, lineFrom, lineTo);
    return addReplace(lineNum, lineFrom, lineTo, deco);
  };

  // Pass 1: Syntax-tree driven decorations inside scanRanges.
  for (const { from, to } of scanRanges) {
    const clampedFrom = Math.max(0, Math.min(from, doc.length));
    const clampedTo = Math.max(clampedFrom, Math.min(to, doc.length));
    const visStartLine = doc.lineAt(clampedFrom).number;
    const visEndLine = Math.min(doc.lines, doc.lineAt(clampedTo).number);

    tree.iterate({
      from: clampedFrom,
      to: clampedTo,
      enter(node) {
        const name = node.name;

        if (name === 'Table' || name === 'HTMLBlock') {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;
          const clampedStart = Math.max(startLine, visStartLine);
          const clampedEnd = Math.min(endLine, visEndLine);
          for (let ln = clampedStart; ln <= clampedEnd; ln++) {
            nonProseBlockLines.add(ln);
          }
          if (name === 'HTMLBlock') {
            return false;
          }
          return;
        }

        if (name === 'SetextHeading1' || name === 'SetextHeading2') {
          if (singleLineNum !== undefined) return;
          const sStart = doc.lineAt(node.from).number;
          const sEnd = doc.lineAt(Math.max(node.from, node.to - 1)).number;
          const setextHeadingClass =
            name === 'SetextHeading1' ? 'beread-lp-h1' : 'beread-lp-h2';
          for (let ln = sStart; ln <= sEnd; ln++) {
            setextLines.add(ln);
            if (ln < sEnd && ln > frontmatterEndLine) {
              const line = doc.line(ln);
              if (!seenHeadingLines.has(line.from)) {
                seenHeadingLines.add(line.from);
                const isFirstHeading =
                  line.number === 1 || line.number === frontmatterEndLine + 1;
                const lineClass = isFirstHeading
                  ? `${setextHeadingClass} beread-lp-heading-first`
                  : setextHeadingClass;
                ranges.push(
                  Decoration.line({ class: lineClass }).range(line.from)
                );
              }
            }
          }
          return;
        }

        if (name === 'FencedCode' || name === 'CodeBlock') {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;
          const clampedStart = Math.max(startLine, visStartLine);
          const clampedEnd = Math.min(endLine, visEndLine);
          if (clampedStart > clampedEnd) {
            return false;
          }

          for (let ln = clampedStart; ln <= clampedEnd; ln++) {
            codeBlockLines.add(ln);
          }

          if (name === 'FencedCode') {
            const openLine = doc.line(startLine);
            const openMatch = openLine.text.match(
              /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/
            );
            const lang = openMatch?.[2]?.trim() ?? '';
            const lowerLang = lang.toLowerCase();

            // Skip mermaid/math/latex fences handled by block widgets.
            if (BLOCK_WIDGET_FENCE_LANGS.has(lowerLang)) {
              return false;
            }

            const lastLine = doc.line(endLine);
            // Skip unfocused diff/patch/dataview/dataviewjs fences replaced by RichFenceBlockWidget.
            if (
              RICH_WIDGET_FENCE_LANGS.has(lowerLang) &&
              !selectionOverlapsRange(state, openLine.from, lastLine.to)
            ) {
              return false;
            }
            const hasCloseFence =
              endLine > startLine &&
              /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(lastLine.text);

            for (let ln = clampedStart; ln <= clampedEnd; ln++) {
              const line = doc.line(ln);
              if (seenCodeLines.has(line.from)) continue;
              seenCodeLines.add(line.from);

              const isOpenFence = ln === startLine;
              const isCloseFence = hasCloseFence && ln === endLine;
              if (
                (isOpenFence || isCloseFence) &&
                !selectionOverlapsLine(state, line.from, line.to)
              ) {
                ranges.push(
                  Decoration.line({
                    class: 'beread-lp-code-line beread-lp-code-fence-hidden',
                  }).range(line.from)
                );
                if (line.from < line.to) {
                  addReplace(ln, line.from, line.to, Decoration.replace({}));
                }
              } else {
                ranges.push(
                  Decoration.line({ class: 'beread-lp-code-line' }).range(
                    line.from
                  )
                );
              }
            }

            if (lang && startLine < endLine && !highlightedFences.has(node.from)) {
              highlightedFences.add(node.from);
              const codeStart = openLine.to + 1;
              const codeEnd = hasCloseFence
                ? Math.max(codeStart, lastLine.from - 1)
                : node.to;
              if (codeStart < codeEnd) {
                const codeBody = doc.sliceString(codeStart, codeEnd);
                collectHljsDecorations(
                  codeBody,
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

          // Indented CodeBlock
          for (let ln = clampedStart; ln <= clampedEnd; ln++) {
            const line = doc.line(ln);
            if (!seenCodeLines.has(line.from)) {
              seenCodeLines.add(line.from);
              ranges.push(
                Decoration.line({ class: 'beread-lp-code-line' }).range(
                  line.from
                )
              );
            }
          }
          return false;
        }

        const headingClass = HEADING_LINE_CLASSES[name];
        if (headingClass) {
          const line = doc.lineAt(node.from);
          if (singleLineNum !== undefined && line.number !== singleLineNum) {
            return;
          }
          if (
            line.number > frontmatterEndLine &&
            !seenHeadingLines.has(line.from)
          ) {
            seenHeadingLines.add(line.from);
            const isFirstHeading =
              line.number === 1 || line.number === frontmatterEndLine + 1;
            const lineClass = isFirstHeading
              ? `${headingClass} beread-lp-heading-first`
              : headingClass;
            ranges.push(
              Decoration.line({ class: lineClass }).range(line.from)
            );
            const prefixMatch = line.text.match(/^( {0,3}#{1,6}[ \t]+)/);
            if (prefixMatch) {
              const prefixFrom = line.from;
              const prefixTo = line.from + prefixMatch[1].length;
              if (!selectionTouchesPrefix(state, prefixFrom, prefixTo)) {
                addReplace(
                  line.number,
                  prefixFrom,
                  prefixTo,
                  Decoration.replace({})
                );
              }
            }
          }
          return;
        }

        if (
          name === 'StrongEmphasis' ||
          name === 'Emphasis' ||
          name === 'Strikethrough' ||
          name === 'InlineCode'
        ) {
          if (node.from >= node.to) return;
          if (
            singleLineNum !== undefined &&
            (node.from < from || node.to > to)
          ) {
            return;
          }
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;

          if (name === 'InlineCode') {
            for (let ln = startLine; ln <= endLine; ln++) {
              const line = doc.line(ln);
              excludedInlineSpans.add(
                ln,
                Math.max(node.from, line.from),
                Math.min(node.to, line.to)
              );
            }
          }

          const cls =
            name === 'StrongEmphasis'
              ? 'beread-lp-strong'
              : name === 'Emphasis'
                ? 'beread-lp-em'
                : name === 'Strikethrough'
                  ? 'beread-lp-del'
                  : 'beread-lp-inline-code';

          ranges.push(
            getCachedMarkDecoration(cls).range(node.from, node.to)
          );

          const hideMarkName =
            name === 'InlineCode'
              ? 'CodeMark'
              : name === 'Strikethrough'
                ? 'StrikethroughMark'
                : 'EmphasisMark';

          if (!selectionOverlapsRange(state, node.from, node.to)) {
            let child = node.node.firstChild;
            while (child) {
              if (child.name === hideMarkName && child.from < child.to) {
                const cLine = doc.lineAt(child.from).number;
                if (doc.lineAt(child.to - 1).number === cLine) {
                  addReplace(cLine, child.from, child.to, EMPTY_REPLACE_DECO);
                }
              }
              child = child.nextSibling;
            }
          }

          if (name === 'InlineCode') {
            return false;
          }
          return;
        }

        if (name === 'Escape') {
          if (node.to - node.from >= 2) {
            if (
              singleLineNum !== undefined &&
              (node.from < from || node.to > to)
            ) {
              return;
            }
            const lineNum = doc.lineAt(node.from).number;
            if (
              lineNum > frontmatterEndLine &&
              doc.lineAt(node.to - 1).number === lineNum &&
              doc.sliceString(node.from, node.from + 1) === '\\'
            ) {
              excludedInlineSpans.add(lineNum, node.from, node.to);
              if (!selectionOverlapsRange(state, node.from, node.to)) {
                addReplace(lineNum, node.from, node.from + 1, EMPTY_REPLACE_DECO);
              }
            }
          }
          return;
        }

        if (name === 'HardBreak') {
          if (node.from < node.to) {
            if (
              singleLineNum !== undefined &&
              (node.from < from || node.to > to)
            ) {
              return;
            }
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
                  !selectionOverlapsLine(state, line.from, line.to)
                ) {
                  const slashFrom = node.from + slashIdx;
                  const slashTo = slashFrom + 1;
                  excludedInlineSpans.add(lineNum, slashFrom, slashTo);
                  addReplace(lineNum, slashFrom, slashTo, EMPTY_REPLACE_DECO);
                }
              }
            }
          }
          return;
        }

        if (name === 'Image') {
          if (node.from >= node.to) return;
          if (
            singleLineNum !== undefined &&
            (node.from < from || node.to > to)
          ) {
            return;
          }
          const lineNum = doc.lineAt(node.from).number;
          if (
            lineNum <= frontmatterEndLine ||
            doc.lineAt(node.to - 1).number !== lineNum
          ) {
            return;
          }

          const raw = doc.sliceString(node.from, node.to);
          if (raw.startsWith('![[')) {
            return false;
          }
          const parsed = parseImageToken(raw);
          if (!parsed) {
            return;
          }

          excludedInlineSpans.add(lineNum, node.from, node.to);

          if (!selectionOverlapsRange(state, node.from, node.to)) {
            {
              const mediaKind = classifyMediaKind(parsed.src);
              if (
                mediaKind === 'video' ||
                mediaKind === 'audio' ||
                mediaKind === 'pdf'
              ) {
                const line = doc.line(lineNum);
                if (
                  !hasUnfocusedMediaBlockOnLine(
                    blockWidgets,
                    state,
                    line.from,
                    line.to
                  )
                ) {
                  const cleanTarget = stripMediaUrlHash(parsed.src).trim();
                  const resolvedSrc = config.resolveAssetUrl(cleanTarget);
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
                        resolvedSrc,
                        cleanTarget,
                        raw,
                        config.readBinaryBase64
                      ),
                    })
                  );
                }
                return false;
              }
              const resolvedSrc = config.resolveAssetUrl(parsed.src);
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
                    resolvedSrc,
                    config.onImageClick,
                    meta.width
                  ),
                })
              );
              return false;
            }
          }
          return;
        }

        if (name === 'Autolink') {
          if (node.from >= node.to) return false;
          if (
            singleLineNum !== undefined &&
            (node.from < from || node.to > to)
          ) {
            return false;
          }
          const lineNum = doc.lineAt(node.from).number;
          if (
            lineNum <= frontmatterEndLine ||
            doc.lineAt(node.to - 1).number !== lineNum
          ) {
            return false;
          }
          const rawAuto = doc.sliceString(node.from, node.to);
          if (
            rawAuto.length < 3 ||
            !rawAuto.startsWith('<') ||
            !rawAuto.endsWith('>')
          ) {
            return false;
          }
          const rawInner = rawAuto.slice(1, -1).trim();
          let href = '';
          if (
            /^(?:https?:\/\/|mailto:|file:\/\/\/|file:\/\/localhost\/)/i.test(
              rawInner
            )
          ) {
            href = rawInner;
          } else if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(rawInner)) {
            href = `mailto:${rawInner}`;
          } else {
            return false;
          }
          linkSpans.add(lineNum, node.from, node.to);
          excludedInlineSpans.add(lineNum, node.from, node.to);
          if (!selectionOverlapsRange(state, node.from, node.to)) {
            addReplace(lineNum, node.from, node.from + 1, EMPTY_REPLACE_DECO);
            addReplace(lineNum, node.to - 1, node.to, EMPTY_REPLACE_DECO);
            ranges.push(
              Decoration.mark({
                class: 'beread-lp-link',
                attributes: {
                  'data-lp-link': 'true',
                  'data-lp-href': href,
                  'data-lp-label': rawInner,
                  'data-lp-link-kind': 'autolink',
                },
              }).range(node.from + 1, node.to - 1)
            );
          }
          return false;
        }

        if (name === 'URL') {
          if (node.from < node.to) {
            const lineNum = doc.lineAt(node.from).number;
            if (
              lineNum > frontmatterEndLine &&
              doc.lineAt(node.to - 1).number === lineNum
            ) {
              const parentName = node.node.parent?.name;
              if (
                parentName === 'Link' ||
                parentName === 'Image' ||
                parentName === 'Autolink' ||
                parentName === 'LinkReference'
              ) {
                linkSpans.add(lineNum, node.from, node.to);
              } else {
                const rawUrl = doc.sliceString(node.from, node.to);
                const leadingMatch = LEADING_BARE_URL_RE.exec(rawUrl);
                const cleaned = leadingMatch
                  ? trimTrailingBareUrlPunctuation(leadingMatch[0])
                  : '';
                if (/^https?:\/\/\S+/i.test(cleaned)) {
                  const urlTo = node.from + cleaned.length;
                  linkSpans.add(lineNum, node.from, urlTo);
                  if (
                    (singleLineNum === undefined ||
                      (node.from >= from && urlTo <= to)) &&
                    !excludedInlineSpans.overlaps(lineNum, node.from, urlTo)
                  ) {
                    excludedInlineSpans.add(lineNum, node.from, urlTo);
                    ranges.push(
                      Decoration.mark({
                        class: 'beread-lp-link',
                        attributes: {
                          'data-lp-link': 'true',
                          'data-lp-href': cleaned,
                          'data-lp-label': cleaned,
                          'data-lp-link-kind': 'bare-url',
                        },
                      }).range(node.from, urlTo)
                    );
                  }
                }
              }
            }
          }
          return;
        }

        if (name === 'Link') {
          if (node.from >= node.to) return;
          if (
            singleLineNum !== undefined &&
            (node.from < from || node.to > to)
          ) {
            return;
          }
          const lineNum = doc.lineAt(node.from).number;
          if (
            lineNum <= frontmatterEndLine ||
            doc.lineAt(node.to - 1).number !== lineNum
          ) {
            return;
          }

          let openBracketFrom = -1;
          let openBracketTo = -1;
          let closeBracketFrom = -1;
          let hasOpenParen = false;
          let urlFrom = -1;
          let urlTo = -1;
          let linkLabelFrom = -1;
          let linkLabelTo = -1;

          let child = node.node.firstChild;
          while (child) {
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
            } else if (
              child.name === 'LinkLabel' &&
              closeBracketFrom !== -1 &&
              linkLabelFrom === -1
            ) {
              linkLabelFrom = child.from;
              linkLabelTo = child.to;
            }
            child = child.nextSibling;
          }

          if (
            openBracketFrom === -1 ||
            closeBracketFrom === -1 ||
            openBracketTo >= closeBracketFrom
          ) {
            return;
          }

          if (hasOpenParen) {
            linkSpans.add(lineNum, node.from, node.to);

            // Exclude the `](url)` suffix from inline regex scans.
            excludedInlineSpans.add(lineNum, closeBracketFrom, node.to);

            if (!selectionOverlapsRange(state, node.from, node.to)) {
              let href =
                urlFrom !== -1 && urlTo > urlFrom
                  ? doc.sliceString(urlFrom, urlTo).trim()
                  : '';
              if (href.startsWith('<') && href.endsWith('>')) {
                href = href.slice(1, -1);
              }
              const label = doc.sliceString(openBracketTo, closeBracketFrom);

              addReplace(
                lineNum,
                openBracketFrom,
                openBracketTo,
                Decoration.replace({})
              );
              addReplace(
                lineNum,
                closeBracketFrom,
                node.to,
                Decoration.replace({})
              );
              ranges.push(
                Decoration.mark({
                  class: 'beread-lp-link',
                  attributes: {
                    'data-lp-link': 'true',
                    'data-lp-href': href,
                    'data-lp-label': label,
                  },
                }).range(openBracketTo, closeBracketFrom)
              );
            }
            return;
          }

          // Reference-style link: `[label][ref]`, `[label][]`, or shortcut `[label]`
          if (docLinkRefs.size === 0) return;
          const prevChar =
            openBracketFrom > 0
              ? doc.sliceString(openBracketFrom - 1, openBracketFrom)
              : '';
          const firstInnerChar = doc.sliceString(
            openBracketTo,
            openBracketTo + 1
          );
          if (prevChar === '[' || firstInnerChar === '[' || firstInnerChar === '^') {
            return;
          }

          const label = doc.sliceString(openBracketTo, closeBracketFrom);
          let refRaw = '';
          if (linkLabelFrom !== -1 && linkLabelTo > linkLabelFrom) {
            const labelSlice = doc.sliceString(linkLabelFrom, linkLabelTo);
            if (labelSlice.startsWith('[') && labelSlice.endsWith(']')) {
              refRaw = labelSlice.slice(1, -1);
            } else {
              refRaw = labelSlice;
            }
          } else if (closeBracketFrom + 1 < node.to) {
            const tail = doc.sliceString(closeBracketFrom + 1, node.to);
            if (tail.startsWith('[') && tail.endsWith(']')) {
              refRaw = tail.slice(1, -1);
            } else {
              return;
            }
          }

          const refKey = normalizeLinkRefLabel(
            refRaw.trim().length > 0 ? refRaw : label
          );
          const resolvedHref = refKey ? docLinkRefs.get(refKey) : undefined;
          if (!resolvedHref) {
            return;
          }

          linkSpans.add(lineNum, node.from, node.to);
          excludedInlineSpans.add(lineNum, closeBracketFrom, node.to);

          if (!selectionOverlapsRange(state, node.from, node.to)) {
            addReplace(
              lineNum,
              openBracketFrom,
              openBracketTo,
              Decoration.replace({})
            );
            addReplace(
              lineNum,
              closeBracketFrom,
              node.to,
              Decoration.replace({})
            );
            ranges.push(
              Decoration.mark({
                class: 'beread-lp-link',
                attributes: {
                  'data-lp-link': 'true',
                  'data-lp-href': resolvedHref,
                  'data-lp-label': label,
                  'data-lp-link-kind': 'reference',
                },
              }).range(openBracketTo, closeBracketFrom)
            );
          }
          return;
        }
      },
    });
  }

  // Pass 2: Line-level & inline-extension decorations inside scanRanges.
  for (const { from, to } of scanRanges) {
    const clampedFrom = Math.max(0, Math.min(from, doc.length));
    const clampedTo = Math.max(clampedFrom, Math.min(to, doc.length));
    const startLine = doc.lineAt(clampedFrom).number;
    const endLine = Math.min(doc.lines, doc.lineAt(clampedTo).number);

    let activeCalloutTone: CalloutTone | null = null;
    let activeCalloutCollapsed = false;
    if (
      startLine > frontmatterEndLine &&
      !codeBlockLines.has(startLine) &&
      QUOTE_PREFIX_RE.test(doc.line(startLine).text)
    ) {
      const calloutCtx = resolveCalloutContextBeforeLine(
        state,
        startLine,
        frontmatterEndLine
      );
      if (calloutCtx) {
        activeCalloutTone = calloutCtx.tone;
        activeCalloutCollapsed = calloutCtx.collapsed;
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
      const text = line.text;

      // -1. E6 Multiline Obsidian Comments (`%%\n...\n%%`)
      const multiComment = multilineCommentByLine.get(ln);
      if (multiComment) {
        const blockFrom = multiComment.openFrom;
        const blockTo = Math.min(doc.length, multiComment.closeFrom + 2);
        const isFirst = ln === multiComment.startLine;
        const isLast = ln === multiComment.endLine;
        const hasProseBeforeOpen =
          isFirst &&
          text.slice(0, Math.max(0, multiComment.openFrom - line.from)).trim()
            .length > 0;
        const hasProseAfterClose =
          isLast &&
          text
            .slice(Math.max(0, multiComment.closeFrom + 2 - line.from))
            .trim().length > 0;

        if (!hasProseBeforeOpen && !hasProseAfterClose) {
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
              Decoration.line({
                class: `beread-lp-obs-comment beread-lp-obs-comment-block ${posClass}`,
              }).range(line.from)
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

        // Mid-line start or end of a multi-line comment: style only the commented slice
        const sliceFrom = isFirst ? multiComment.openFrom : line.from;
        const sliceTo = isLast
          ? Math.min(line.to, multiComment.closeFrom + 2)
          : line.to;
        if (sliceTo > sliceFrom) {
          excludedInlineSpans.add(ln, sliceFrom, sliceTo);
          if (!selectionOverlapsRange(state, blockFrom, blockTo)) {
            if (isFirst && multiComment.openFrom + 2 <= sliceTo) {
              ranges.push(
                getCachedMarkDecoration(
                  'beread-lp-obs-comment beread-lp-obs-comment-delim beread-lp-obs-comment-open'
                ).range(multiComment.openFrom, multiComment.openFrom + 2)
              );
              if (sliceTo > multiComment.openFrom + 2) {
                ranges.push(
                  getCachedMarkDecoration(
                    'beread-lp-obs-comment beread-lp-obs-comment-body'
                  ).range(multiComment.openFrom + 2, sliceTo)
                );
              }
            } else if (isLast && multiComment.closeFrom + 2 <= line.to) {
              if (multiComment.closeFrom > sliceFrom) {
                ranges.push(
                  getCachedMarkDecoration(
                    'beread-lp-obs-comment beread-lp-obs-comment-body'
                  ).range(sliceFrom, multiComment.closeFrom)
                );
              }
              ranges.push(
                getCachedMarkDecoration(
                  'beread-lp-obs-comment beread-lp-obs-comment-delim beread-lp-obs-comment-close'
                ).range(multiComment.closeFrom, multiComment.closeFrom + 2)
              );
            } else {
              ranges.push(
                getCachedMarkDecoration(
                  'beread-lp-obs-comment beread-lp-obs-comment-body'
                ).range(sliceFrom, sliceTo)
              );
            }
          }
        }
      }

      // 0. Blank-line rhythm on empty prose lines (outside code fences, frontmatter, tables, math, HTML blocks)
      if (text.trim().length === 0) {
        activeCalloutTone = null;
        activeCalloutCollapsed = false;
        if (
          !nonProseBlockLines.has(ln) &&
          !isLineInsideBlockWidget(blockWidgets, line.from, line.to)
        ) {
          ranges.push(
            Decoration.line({ class: 'beread-lp-blank-line' }).range(line.from)
          );
        }
        continue;
      }

      // 1. Blockquotes & Callouts
      const quotePrefixMatch = text.match(QUOTE_PREFIX_RE);
      let quoteBasePx = 0;
      if (quotePrefixMatch) {
        let quoteDepth = 0;
        for (let i = 0; i < quotePrefixMatch[1].length; i++) {
          if (quotePrefixMatch[1].charCodeAt(i) === 62 /* > */) {
            quoteDepth += 1;
          }
        }
        const calloutMatch = text.match(CALLOUT_LINE_RE);
        const calloutKind = calloutMatch?.[3]?.toLowerCase() ?? '';
        const calloutMeta = calloutKind ? CALLOUT_TYPES[calloutKind] : undefined;

        if (calloutMatch && calloutMeta) {
          const foldMarker: '+' | '-' | '' =
            calloutMatch[4] === '+' || calloutMatch[4] === '-'
              ? calloutMatch[4]
              : '';
          activeCalloutTone = calloutMeta.tone;
          activeCalloutCollapsed = foldMarker === '-';
          quoteBasePx = CALLOUT_INDENT_PX;
          const posClass =
            isCalloutLastLine(doc, ln) || activeCalloutCollapsed
              ? 'beread-lp-callout-first beread-lp-callout-last'
              : 'beread-lp-callout-first';
          const collapsedClass = activeCalloutCollapsed
            ? ' beread-lp-callout-collapsed'
            : '';
          ranges.push(
            Decoration.line({
              class: `beread-lp-quote-line beread-lp-callout-line beread-lp-callout-header-line ${posClass}${collapsedClass} beread-lp-callout-tone-${calloutMeta.tone}`,
            }).range(line.from)
          );

          if (!selectionOverlapsLine(state, line.from, line.to)) {
            const typeFrom = line.from + calloutMatch[1].length;
            const typeTo = typeFrom + calloutMatch[2].length;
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
                  typeTo,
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
            !selectionOverlapsLine(state, line.from, line.to)
          ) {
            ranges.push(
              Decoration.line({
                class: `beread-lp-quote-line beread-lp-callout-line beread-lp-callout-body-collapsed beread-lp-callout-tone-${activeCalloutTone}`,
              }).range(line.from)
            );
            if (line.from < line.to) {
              replaceWholeLine(ln, line.from, line.to, EMPTY_REPLACE_DECO);
            }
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
              isPlainQuoteFirstLine(doc, ln, frontmatterEndLine) ||
              codeBlockLines.has(ln - 1);
            isPlainQuoteLast =
              isPlainQuoteLastLine(doc, ln) ||
              codeBlockLines.has(ln + 1);
            quotePosClass =
              isFirst && isPlainQuoteLast
                ? ' beread-lp-quote-first beread-lp-quote-last'
                : isFirst
                  ? ' beread-lp-quote-first'
                  : isPlainQuoteLast
                    ? ' beread-lp-quote-last'
                    : ' beread-lp-quote-mid';
          }
          const prefixEnd = line.from + quotePrefixMatch[1].length;
          const isEmptyQuoteLine = prefixEnd === line.to;
          const quoteBodyText = text.slice(quotePrefixMatch[1].length);
          const isEmptyQuoteBody = quoteBodyText.trim().length === 0;
          const isCalloutLast = activeCalloutTone
            ? isCalloutLastLine(doc, ln)
            : false;
          const prevCalloutHeaderMatch =
            activeCalloutTone && isEmptyQuoteBody && !isCalloutLast && ln > 1
              ? doc.line(ln - 1).text.match(CALLOUT_LINE_RE)
              : null;
          const isCalloutSepLine = Boolean(
            prevCalloutHeaderMatch &&
              CALLOUT_TYPES[prevCalloutHeaderMatch[3].toLowerCase()] &&
              !selectionOverlapsLine(state, line.from, line.to)
          );
          const isQuoteBlankLine = Boolean(
            isEmptyQuoteBody &&
              !isCalloutSepLine &&
              !selectionOverlapsLine(state, line.from, line.to)
          );
          let hasQuoteParaGap = false;
          if (
            !isEmptyQuoteBody &&
            ln + 1 <= doc.lines &&
            !(activeCalloutTone
              ? isCalloutLast || codeBlockLines.has(ln + 1)
              : isPlainQuoteLast)
          ) {
            const nextLine = doc.line(ln + 1);
            const nextText = nextLine.text;
            const nextQuoteMatch = nextText.match(QUOTE_PREFIX_RE);
            if (nextQuoteMatch && !HARD_LINE_BREAK_TAIL_RE.test(quoteBodyText)) {
              const nextBodyText = nextText.slice(nextQuoteMatch[1].length);
              const isCurrentListLine =
                TASK_REST_RE.test(quoteBodyText) ||
                UNORDERED_BULLET_RE.test(quoteBodyText) ||
                ORDERED_LIST_RE.test(quoteBodyText) ||
                isQuoteBodyPosInsideMarkdownList(
                  tree,
                  line.from,
                  quotePrefixMatch[1].length,
                  quoteBodyText
                );
              const isNextListLine =
                TASK_REST_RE.test(nextBodyText) ||
                UNORDERED_BULLET_RE.test(nextBodyText) ||
                ORDERED_LIST_RE.test(nextBodyText) ||
                isQuoteBodyPosInsideMarkdownList(
                  tree,
                  nextLine.from,
                  nextQuoteMatch[1].length,
                  nextBodyText
                );
              if (
                nextBodyText.trim().length > 0 &&
                !isCurrentListLine &&
                !isNextListLine
              ) {
                hasQuoteParaGap = true;
              }
            }
          }
          const calloutPosClass = activeCalloutTone
            ? isCalloutLast
              ? ' beread-lp-callout-last'
              : ' beread-lp-callout-mid'
            : '';
          const calloutSepClass = isCalloutSepLine
            ? ' beread-lp-callout-sep-line'
            : '';
          const quoteBlankClass = isQuoteBlankLine
            ? ' beread-lp-quote-blank-line'
            : '';
          const quoteParaGapClass = hasQuoteParaGap
            ? ' beread-lp-quote-para-gap'
            : '';
          const lineClass = activeCalloutTone
            ? `beread-lp-quote-line beread-lp-callout-line${calloutPosClass}${calloutSepClass}${quoteBlankClass}${quoteParaGapClass} beread-lp-callout-tone-${activeCalloutTone}`
            : `beread-lp-quote-line${quotePosClass}${depthClass}${quoteBlankClass}${quoteParaGapClass}`;
          quoteBasePx = activeCalloutTone
            ? CALLOUT_INDENT_PX
            : QUOTE_BASE_INDENT_PX +
              (Math.min(3, Math.max(1, quoteDepth)) - 1) * QUOTE_NESTED_STEP_PX;
          ranges.push(Decoration.line({ class: lineClass }).range(line.from));

          if (isCalloutSepLine) {
            replaceWholeLine(ln, line.from, line.to, Decoration.replace({}));
          } else {
            const revealQuotePrefix = selectionTouchesPrefix(
              state,
              line.from,
              prefixEnd
            );
            if (!revealQuotePrefix) {
              const deco = isEmptyQuoteLine
                ? Decoration.replace({ widget: new EmptyQuoteLineWidget() })
                : Decoration.replace({});
              addReplace(ln, line.from, prefixEnd, deco);
              excludedInlineSpans.add(ln, line.from, prefixEnd);
            }
          }
        }
      } else {
        activeCalloutTone = null;
        activeCalloutCollapsed = false;
      }

      // 2. Horizontal rules (outside frontmatter, code fences, and setext headings)
      if (!quotePrefixMatch && !setextLines.has(ln) && HORIZONTAL_RULE_RE.test(text)) {
        if (!selectionOverlapsLine(state, line.from, line.to) && line.from < line.to) {
          addReplace(
            ln,
            line.from,
            line.to,
            Decoration.replace({
              widget: new HorizontalRuleWidget(),
            })
          );
        }
        continue;
      }

      // 2b. E3 Standalone non-media note embeds (`![[Note#Heading|Alias]]`)
      if (
        !quotePrefixMatch &&
        !seenHeadingLines.has(line.from) &&
        !setextLines.has(ln) &&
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
              if (
                !selectionOverlapsLine(state, line.from, line.to) &&
                line.from < line.to
              ) {
                const vaultState = useVaultStore.getState();
                const resolved = resolveWikilinkTarget(
                  wl.target,
                  wl.heading,
                  vaultState.tree,
                  vaultState.activePath ?? '',
                  vaultState.vaultPath
                );
                const parsed: ParsedWikilink = {
                  raw: wl.raw,
                  target: wl.target,
                  heading: wl.heading,
                  alias: wl.alias,
                  displayText: wl.displayText,
                  isEmbed: true,
                };
                syncNoteEmbedCacheRevision(vaultState.fileRevisionSeq);
                addReplace(
                  ln,
                  line.from,
                  line.to,
                  Decoration.replace({
                    widget: new NoteEmbedCardWidget(
                      parsed,
                      resolved.path,
                      resolved.exists,
                      vaultState.fileRevisionSeq,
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

      // 3. Task lists (`- [ ]` / `* [ ]` / `+ [ ]` / `1. [ ]`), Unordered bullets, and Ordered lists
      const listContentOffset = quotePrefixMatch ? quotePrefixMatch[1].length : 0;
      let inlineFieldContentOffset = listContentOffset;
      const listRestText =
        listContentOffset > 0 ? text.slice(listContentOffset) : text;
      const taskMatch = listRestText.match(TASK_REST_RE);
      if (taskMatch) {
        const listIndent = taskMatch[1];
        const markerPart = taskMatch[2];
        const olMarker = taskMatch[3];
        const checked = taskMatch[5] === 'x' || taskMatch[5] === 'X';
        const depth = computeListIndentLevel(listIndent);

        const indentFrom = line.from + listContentOffset;
        const indentTo = indentFrom + listIndent.length;
        const bracketFrom = indentTo + markerPart.length;
        const bracketTo = bracketFrom + 3;
        const trailingChar =
          bracketTo < line.to ? text[bracketTo - line.from] : '';
        const hasTrailingSpace = trailingChar === ' ' || trailingChar === '\t';
        const replaceTo = hasTrailingSpace ? bracketTo + 1 : bracketTo;
        const replaceFrom = olMarker ? bracketFrom : indentTo;
        inlineFieldContentOffset = replaceTo - line.from;

        const hangPx = olMarker
          ? computeOrderedMarkerHangPx(olMarker) + CHECKBOX_HANG_PX
          : CHECKBOX_HANG_PX;
        const indentPx = quoteBasePx + depth * LIST_INDENT_STEP_PX + hangPx;
        const revealTaskIndent =
          indentFrom < indentTo &&
          selectionTouchesPrefix(state, indentFrom, replaceTo);
        const revealTaskCheckbox = selectionStrictlyInside(
          state,
          replaceFrom,
          replaceTo
        );
        const effectiveTaskHangPx =
          revealTaskIndent || revealTaskCheckbox ? 0 : hangPx;
        ranges.push(
          Decoration.line({
            class: 'beread-lp-list-line',
            attributes: {
              style: `--lp-list-indent: ${indentPx}px; --lp-list-hang: ${effectiveTaskHangPx}px`,
            },
          }).range(line.from)
        );

        if (olMarker) {
          const olFrom = indentTo;
          const olTo = olFrom + olMarker.length;
          ranges.push(
            getCachedMarkDecoration('beread-lp-ol-marker').range(olFrom, olTo)
          );
          excludedInlineSpans.add(ln, olFrom, olTo);
        }

        if (indentFrom < indentTo && !revealTaskIndent) {
          addReplace(ln, indentFrom, indentTo, EMPTY_REPLACE_DECO);
          excludedInlineSpans.add(ln, indentFrom, indentTo);
        }

        if (checked && replaceTo < line.to) {
          ranges.push(
            getCachedMarkDecoration('beread-lp-task-checked-text').range(
              replaceTo,
              line.to
            )
          );
        }

        excludedInlineSpans.add(ln, replaceFrom, replaceTo);

        if (!revealTaskCheckbox) {
          addReplace(
            ln,
            replaceFrom,
            replaceTo,
            Decoration.replace({
              widget: new TaskCheckboxWidget(bracketFrom, bracketTo, checked),
            })
          );
        }
      } else {
        // 4. Unordered list bullet markers (excluding task items; also supported inside blockquotes)
        const bulletMatch = listRestText.match(UNORDERED_BULLET_RE);
        if (bulletMatch) {
          const listIndent = bulletMatch[1];
          const depth = computeListIndentLevel(listIndent);
          const indentFrom = line.from + listContentOffset;
          const indentTo = indentFrom + listIndent.length;
          const markerFrom = indentTo;
          const markerTo = markerFrom + 1;
          const prefixEnd = markerTo + bulletMatch[3].length;
          inlineFieldContentOffset = prefixEnd - line.from;
          const hangPx = BULLET_HANG_PX;
          const indentPx = quoteBasePx + depth * LIST_INDENT_STEP_PX + hangPx;
          const revealBulletPrefix = selectionTouchesPrefix(
            state,
            indentFrom,
            prefixEnd
          );
          const effectiveBulletHangPx = revealBulletPrefix ? 0 : hangPx;

          ranges.push(
            Decoration.line({
              class: 'beread-lp-list-line',
              attributes: {
                style: `--lp-list-indent: ${indentPx}px; --lp-list-hang: ${effectiveBulletHangPx}px`,
              },
            }).range(line.from)
          );

          if (!revealBulletPrefix) {
            if (indentFrom < indentTo) {
              addReplace(ln, indentFrom, indentTo, EMPTY_REPLACE_DECO);
              excludedInlineSpans.add(ln, indentFrom, indentTo);
            }
            addReplace(
              ln,
              markerFrom,
              markerTo,
              Decoration.replace({ widget: new BulletMarkerWidget(depth) })
            );
          }
        } else {
          // 4b. Ordered list markers (`1. `, `2) `, including nested and inside blockquotes)
          const orderedMatch = listRestText.match(ORDERED_LIST_RE);
          if (orderedMatch) {
            const listIndent = orderedMatch[1];
            const olMarker = orderedMatch[2];
            const depth = computeListIndentLevel(listIndent);
            const indentFrom = line.from + listContentOffset;
            const indentTo = indentFrom + listIndent.length;
            const markerFrom = indentTo;
            const markerTo = markerFrom + olMarker.length;
            const prefixEnd = markerTo + orderedMatch[3].length;
            inlineFieldContentOffset = prefixEnd - line.from;
            const hangPx = computeOrderedMarkerHangPx(olMarker);
            const indentPx = quoteBasePx + depth * LIST_INDENT_STEP_PX + hangPx;
            const revealOrderedPrefix = selectionTouchesPrefix(
              state,
              indentFrom,
              prefixEnd
            );
            const effectiveOrderedHangPx = revealOrderedPrefix ? 0 : hangPx;

            ranges.push(
              Decoration.line({
                class: 'beread-lp-list-line',
                attributes: {
                  style: `--lp-list-indent: ${indentPx}px; --lp-list-hang: ${effectiveOrderedHangPx}px`,
                },
              }).range(line.from)
            );

            ranges.push(
              getCachedMarkDecoration('beread-lp-ol-marker').range(
                markerFrom,
                markerTo
              )
            );
            excludedInlineSpans.add(ln, markerFrom, markerTo);

            if (indentFrom < indentTo && !revealOrderedPrefix) {
              addReplace(ln, indentFrom, indentTo, EMPTY_REPLACE_DECO);
              excludedInlineSpans.add(ln, indentFrom, indentTo);
            }
          }
        }
      }

      // 5. E6 Inline Comments (`%%...%%`), Wikilinks (`[[...]]` / `![[...]]`), Inline Math (`$...$`), Safe Inline HTML, Highlight (`==text==`), Footnote refs (`[^id]`), E7 Inline fields, E2 `#tags`
      if (text.includes('%%')) {
        scanObsidianCommentsOnLine(
          text,
          line.from,
          ln,
          state,
          excludedInlineSpans,
          ranges
        );
      }
      if (text.includes('[[')) {
        scanWikilinksOnLine(
          text,
          line.from,
          ln,
          state,
          config,
          blockWidgets,
          excludedInlineSpans,
          addReplace
        );
      }
      if (text.includes('$')) {
        scanInlineMathOnLine(
          text,
          line.from,
          ln,
          state,
          excludedInlineSpans,
          addReplace
        );
      }
      if (text.includes('<') || text.includes('://')) {
        scanAutolinksAndBareUrlsOnLine(
          text,
          line.from,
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
          line.from,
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
        scanSafeInlineHtmlOnLine(
          text,
          line.from,
          ln,
          state,
          excludedInlineSpans,
          addReplace
        );
      }
      if (text.includes('==')) {
        scanHighlightOnLine(
          text,
          line.from,
          ln,
          state,
          excludedInlineSpans,
          ranges,
          addReplace
        );
      }
      if (text.includes('[^')) {
        scanFootnoteRefsOnLine(
          text,
          line.from,
          ln,
          state,
          excludedInlineSpans,
          ranges,
          addReplace
        );
      }
      if (
        !seenHeadingLines.has(line.from) &&
        !setextLines.has(ln) &&
        !nonProseBlockLines.has(ln)
      ) {
        if (text.includes('::')) {
          scanInlineFieldsOnLine(
            text,
            line.from,
            ln,
            inlineFieldContentOffset,
            state,
            excludedInlineSpans,
            linkSpans,
            addReplace
          );
        }
        if (text.includes('#')) {
          scanTagsOnLine(
            text,
            line.from,
            ln,
            state,
            excludedInlineSpans,
            linkSpans,
            addReplace
          );
        }
      }
    }
  }

  ranges.sort((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    if (a.value.startSide !== b.value.startSide) {
      return a.value.startSide - b.value.startSide;
    }
    return a.to - b.to;
  });

  return ranges;
}

function buildInlineLivePreviewDecorations(
  view: EditorView,
  config: InlineLivePreviewConfig,
  onMissingHljsLanguage?: (lang: string) => void
): DecorationSet {
  const ranges = collectInlineDecorationsForRanges(
    view.state,
    view.visibleRanges,
    config,
    undefined,
    onMissingHljsLanguage
  );
  return Decoration.set(ranges, true);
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

function isLineInVisibleRanges(
  view: EditorView,
  lineFrom: number,
  lineTo: number
): boolean {
  for (const { from, to } of view.visibleRanges) {
    if (lineTo >= from && lineFrom <= to) {
      return true;
    }
  }
  return false;
}

function hasMultiLineOrStructuralSyntaxOnLine(
  state: EditorState,
  line: { from: number; to: number }
): boolean {
  const tree = syntaxTree(state);
  let found = false;
  tree.iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (found) return false;
      if (node.to <= line.from && (line.from < line.to || node.to < line.from)) {
        return false;
      }
      if (node.from > line.to) {
        return false;
      }
      const name = node.name;
      if (
        name === 'FencedCode' ||
        name === 'SetextHeading1' ||
        name === 'SetextHeading2'
      ) {
        found = true;
        return false;
      }
      if (
        (name === 'StrongEmphasis' ||
          name === 'Emphasis' ||
          name === 'Strikethrough' ||
          name === 'InlineCode' ||
          name === 'Image' ||
          name === 'Link') &&
        (node.from < line.from || node.to > line.to)
      ) {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function hasMultiLineBlockNodeOnLine(
  state: EditorState,
  line: { from: number; to: number }
): boolean {
  const tree = syntaxTree(state);
  let found = false;
  tree.iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (found) return false;
      if (node.to <= line.from && (line.from < line.to || node.to < line.from)) {
        return false;
      }
      if (node.from > line.to) {
        return false;
      }
      const name = node.name;
      if (
        name === 'FencedCode' ||
        name === 'CodeBlock' ||
        name === 'Table' ||
        name === 'HTMLBlock' ||
        name === 'Blockquote' ||
        name === 'SetextHeading1' ||
        name === 'SetextHeading2'
      ) {
        found = true;
        return false;
      }
      if (
        (name === 'StrongEmphasis' ||
          name === 'Emphasis' ||
          name === 'Strikethrough' ||
          name === 'InlineCode' ||
          name === 'Image' ||
          name === 'Link') &&
        (node.from < line.from || node.to > line.to)
      ) {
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

  const oldStartLine = doc.lineAt(oldMain.from).number;
  const oldEndLine = doc.lineAt(oldMain.to).number;
  const newStartLine = doc.lineAt(newMain.from).number;
  const newEndLine = doc.lineAt(newMain.to).number;
  if (oldStartLine !== oldEndLine || newStartLine !== newEndLine) {
    return null;
  }

  const candidateLines =
    oldStartLine === newStartLine
      ? [newStartLine]
      : oldStartLine < newStartLine
        ? [oldStartLine, newStartLine]
        : [newStartLine, oldStartLine];

  const frontmatterEndLine = findFrontmatterEndLine(update.state);
  const visibleLines: number[] = [];

  for (let i = 0; i < candidateLines.length; i++) {
    const ln = candidateLines[i];
    if (ln <= frontmatterEndLine) {
      return null;
    }
    const line = doc.line(ln);
    if (
      isStructuralBoundaryLine(line.text) ||
      line.text.includes('%%') ||
      QUOTE_PREFIX_RE.test(line.text) ||
      isLineInsideMultilineObsComment(doc, ln, frontmatterEndLine) ||
      hasMultiLineBlockNodeOnLine(update.state, line)
    ) {
      return null;
    }
    if (isLineInVisibleRanges(update.view, line.from, line.to)) {
      visibleLines.push(ln);
    }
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
  let valid: boolean = true;
  update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!valid) return;
    const startLineA = oldDoc.lineAt(fromA).number;
    const endLineA = oldDoc.lineAt(toA).number;
    const startLineB = newDoc.lineAt(fromB).number;
    const endLineB = newDoc.lineAt(toB).number;
    if (
      startLineA !== endLineA ||
      startLineB !== endLineB ||
      startLineA !== startLineB
    ) {
      valid = false;
      return;
    }
    if (editedLineNum === -1) {
      editedLineNum = startLineB;
    } else if (editedLineNum !== startLineB) {
      valid = false;
    }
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
  if (
    isStructuralBoundaryLine(oldLine.text) ||
    isStructuralBoundaryLine(newLine.text) ||
    oldLine.text.includes('%%') ||
    newLine.text.includes('%%')
  ) {
    return null;
  }
  const frontmatterEndLine = findFrontmatterEndLine(update.state);
  if (
    isLineInsideMultilineObsComment(oldDoc, editedLineNum, frontmatterEndLine) ||
    isLineInsideMultilineObsComment(newDoc, editedLineNum, frontmatterEndLine)
  ) {
    return null;
  }
  const oldQuoteMatch = oldLine.text.match(QUOTE_PREFIX_RE);
  const newQuoteMatch = newLine.text.match(QUOTE_PREFIX_RE);
  if (
    Boolean(oldQuoteMatch) !== Boolean(newQuoteMatch) ||
    (oldQuoteMatch &&
      newQuoteMatch &&
      (oldLine.text.slice(oldQuoteMatch[1].length).trim().length === 0) !==
        (newLine.text.slice(newQuoteMatch[1].length).trim().length === 0))
  ) {
    return null;
  }
  if (!isLineInVisibleRanges(update.view, newLine.from, newLine.to)) {
    return null;
  }
  if (
    hasMultiLineOrStructuralSyntaxOnLine(update.startState, oldLine) ||
    hasMultiLineOrStructuralSyntaxOnLine(update.state, newLine)
  ) {
    return null;
  }

  return editedLineNum;
}

const SINGLE_NEWLINE_WITH_INDENT_RE = /^[ \t]*\r?\n[ \t]*$/;
const HORIZONTAL_WHITESPACE_ONLY_RE = /^[ \t]*$/;
const SETEXT_UNDERLINE_LINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;

export type PlainNewlineEdit =
  | { kind: 'split'; lines: [number, number] }
  | { kind: 'merge'; lines: [number] };

function hasNewlineFastPathHazard(lineText: string, lineNum: number): boolean {
  if (
    isStructuralBoundaryLine(lineText) ||
    lineText.includes('|') ||
    lineText.includes('$$') ||
    lineText.includes('%%') ||
    lineText.includes('<') ||
    lineText.includes('![') ||
    QUOTE_PREFIX_RE.test(lineText)
  ) {
    return true;
  }
  if (lineNum <= 2 && /^(?:\uFEFF)?(?:---|\.\.\.)[ \t]*$/.test(lineText)) {
    return true;
  }
  return false;
}

/**
 * Fast path detector for a single-Enter 1-to-2-line split or symmetric
 * Backspace 2-to-1-line merge on plain prose/heading/list lines.
 * Returns the 1 or 2 line numbers in the new document that require inline
 * decoration rebuild, or `null` when a full viewport rebuild is required.
 */
export function findPlainNewlineSplitOrMergeEdit(
  update: ViewUpdate
): PlainNewlineEdit | null {
  const oldDoc = update.startState.doc;
  const newDoc = update.state.doc;
  const isSplit = newDoc.lines === oldDoc.lines + 1;
  const isMerge = newDoc.lines === oldDoc.lines - 1;
  if (!isSplit && !isMerge) {
    return null;
  }

  const oldRanges = update.startState.selection.ranges;
  const newRanges = update.state.selection.ranges;
  if (oldRanges.length !== 1 || newRanges.length !== 1) {
    return null;
  }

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

  if (changeCount !== 1) {
    return null;
  }

  const oldFrontmatterEnd = findFrontmatterEndLine(update.startState);
  const newFrontmatterEnd = findFrontmatterEndLine(update.state);
  const oldBlocks = update.startState.facet(blockWidgetsBlocksFacet);
  const newBlocks = update.state.facet(blockWidgetsBlocksFacet);
  const oldMain = oldRanges[0];
  const newMain = newRanges[0];

  if (isSplit) {
    if (!SINGLE_NEWLINE_WITH_INDENT_RE.test(insertedText)) {
      return null;
    }
    const splitLineNum = oldDoc.lineAt(changeFromA).number;
    if (oldDoc.lineAt(changeToA).number !== splitLineNum) {
      return null;
    }
    if (
      splitLineNum <= oldFrontmatterEnd ||
      splitLineNum <= newFrontmatterEnd ||
      splitLineNum + 1 > newDoc.lines
    ) {
      return null;
    }
    if (
      oldDoc.lineAt(oldMain.from).number !== splitLineNum ||
      oldDoc.lineAt(oldMain.to).number !== splitLineNum
    ) {
      return null;
    }
    const newSelStartLn = newDoc.lineAt(newMain.from).number;
    const newSelEndLn = newDoc.lineAt(newMain.to).number;
    if (
      newSelStartLn < splitLineNum ||
      newSelEndLn > splitLineNum + 1
    ) {
      return null;
    }

    const oldLine = oldDoc.line(splitLineNum);
    const newLine1 = newDoc.line(splitLineNum);
    const newLine2 = newDoc.line(splitLineNum + 1);

    if (
      hasNewlineFastPathHazard(oldLine.text, splitLineNum) ||
      hasNewlineFastPathHazard(newLine1.text, splitLineNum) ||
      hasNewlineFastPathHazard(newLine2.text, splitLineNum + 1)
    ) {
      return null;
    }
    if (
      isLineInsideBlockWidget(oldBlocks, oldLine.from, oldLine.to) ||
      isLineInsideBlockWidget(newBlocks, newLine1.from, newLine1.to) ||
      isLineInsideBlockWidget(newBlocks, newLine2.from, newLine2.to)
    ) {
      return null;
    }
    if (
      isLineInsideMultilineObsComment(oldDoc, splitLineNum, oldFrontmatterEnd) ||
      isLineInsideMultilineObsComment(newDoc, splitLineNum, newFrontmatterEnd) ||
      isLineInsideMultilineObsComment(newDoc, splitLineNum + 1, newFrontmatterEnd)
    ) {
      return null;
    }
    if (
      hasMultiLineBlockNodeOnLine(update.startState, oldLine) ||
      hasMultiLineBlockNodeOnLine(update.state, newLine1) ||
      hasMultiLineBlockNodeOnLine(update.state, newLine2)
    ) {
      return null;
    }
    if (
      splitLineNum + 2 <= newDoc.lines &&
      SETEXT_UNDERLINE_LINE_RE.test(newDoc.line(splitLineNum + 2).text)
    ) {
      return null;
    }
    if (
      !isLineInVisibleRanges(update.view, newLine1.from, newLine1.to) ||
      !isLineInVisibleRanges(update.view, newLine2.from, newLine2.to)
    ) {
      return null;
    }

    return { kind: 'split', lines: [splitLineNum, splitLineNum + 1] };
  }

  // Symmetric 2-to-1 Backspace/Delete merge fast path
  if (!HORIZONTAL_WHITESPACE_ONLY_RE.test(insertedText)) {
    return null;
  }
  const deletedText = oldDoc.sliceString(changeFromA, changeToA);
  if (!SINGLE_NEWLINE_WITH_INDENT_RE.test(deletedText)) {
    return null;
  }
  const mergeLineNum = oldDoc.lineAt(changeFromA).number;
  if (oldDoc.lineAt(changeToA).number !== mergeLineNum + 1) {
    return null;
  }
  if (
    mergeLineNum <= oldFrontmatterEnd ||
    mergeLineNum <= newFrontmatterEnd ||
    mergeLineNum > newDoc.lines
  ) {
    return null;
  }
  const oldSelStartLn = oldDoc.lineAt(oldMain.from).number;
  const oldSelEndLn = oldDoc.lineAt(oldMain.to).number;
  if (
    oldSelStartLn < mergeLineNum ||
    oldSelEndLn > mergeLineNum + 1 ||
    newDoc.lineAt(newMain.from).number !== mergeLineNum ||
    newDoc.lineAt(newMain.to).number !== mergeLineNum
  ) {
    return null;
  }

  const oldLine1 = oldDoc.line(mergeLineNum);
  const oldLine2 = oldDoc.line(mergeLineNum + 1);
  const newLine = newDoc.line(mergeLineNum);

  if (
    hasNewlineFastPathHazard(oldLine1.text, mergeLineNum) ||
    hasNewlineFastPathHazard(oldLine2.text, mergeLineNum + 1) ||
    hasNewlineFastPathHazard(newLine.text, mergeLineNum)
  ) {
    return null;
  }
  if (
    isLineInsideBlockWidget(oldBlocks, oldLine1.from, oldLine1.to) ||
    isLineInsideBlockWidget(oldBlocks, oldLine2.from, oldLine2.to) ||
    isLineInsideBlockWidget(newBlocks, newLine.from, newLine.to)
  ) {
    return null;
  }
  if (
    isLineInsideMultilineObsComment(oldDoc, mergeLineNum, oldFrontmatterEnd) ||
    isLineInsideMultilineObsComment(oldDoc, mergeLineNum + 1, oldFrontmatterEnd) ||
    isLineInsideMultilineObsComment(newDoc, mergeLineNum, newFrontmatterEnd)
  ) {
    return null;
  }
  if (
    hasMultiLineBlockNodeOnLine(update.startState, oldLine1) ||
    hasMultiLineBlockNodeOnLine(update.startState, oldLine2) ||
    hasMultiLineBlockNodeOnLine(update.state, newLine)
  ) {
    return null;
  }
  if (
    mergeLineNum + 1 <= newDoc.lines &&
    SETEXT_UNDERLINE_LINE_RE.test(newDoc.line(mergeLineNum + 1).text)
  ) {
    return null;
  }
  if (!isLineInVisibleRanges(update.view, newLine.from, newLine.to)) {
    return null;
  }

  return { kind: 'merge', lines: [mergeLineNum] };
}

interface ResolvedFencedCodeBody {
  openLineFrom: number;
  openLineTo: number;
  closeLineFrom: number;
  closeLineTo: number;
  hasCloseFence: boolean;
  lang: string;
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
  const clampedFrom = Math.max(0, Math.min(from, doc.length));
  const tree = syntaxTree(state);

  let fenceNode: { from: number; to: number } | null = null;
  for (const side of [1, -1] as const) {
    let cur = tree.resolveInner(clampedFrom, side);
    while (cur) {
      if (cur.name === 'FencedCode' && cur.from <= from && to <= cur.to) {
        fenceNode = { from: cur.from, to: cur.to };
        break;
      }
      if (!cur.parent) break;
      cur = cur.parent;
    }
    if (fenceNode) break;
  }
  if (!fenceNode) return null;

  const startLine = doc.lineAt(fenceNode.from).number;
  const endLine = doc.lineAt(Math.max(fenceNode.from, fenceNode.to - 1)).number;
  if (startLine >= endLine) return null;

  const openLine = doc.line(startLine);
  const openMatch = openLine.text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/);
  const lang = openMatch?.[2]?.trim() ?? '';
  if (!lang || BLOCK_WIDGET_FENCE_LANGS.has(lang.toLowerCase())) {
    return null;
  }

  const lastLine = doc.line(endLine);
  const hasCloseFence =
    endLine > startLine && /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(lastLine.text);
  const codeStart = openLine.to + 1;
  const codeEnd = hasCloseFence
    ? Math.max(codeStart, lastLine.from - 1)
    : fenceNode.to;

  return {
    openLineFrom: openLine.from,
    openLineTo: openLine.to,
    closeLineFrom: lastLine.from,
    closeLineTo: lastLine.to,
    hasCloseFence,
    lang,
    codeStart,
    codeEnd,
  };
}

function isEditInsideLargeFencedCodeBlock(update: ViewUpdate): boolean {
  const oldDoc = update.startState.doc;
  const newDoc = update.state.doc;
  if (newDoc.length <= LARGE_CODE_DEBOUNCE_CHARS) {
    return false;
  }

  let hasChange = false;
  let valid = true;

  update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!valid) return;
    hasChange = true;

    const oldFence = resolveEnclosingFencedCodeBody(
      update.startState,
      fromA,
      toA
    );
    const newFence = resolveEnclosingFencedCodeBody(update.state, fromB, toB);
    if (!oldFence || !newFence) {
      valid = false;
      return;
    }

    if (
      newFence.codeEnd - newFence.codeStart <= LARGE_CODE_DEBOUNCE_CHARS ||
      fromA < oldFence.codeStart ||
      toA > oldFence.codeEnd ||
      fromB < newFence.codeStart ||
      toB > newFence.codeEnd
    ) {
      valid = false;
      return;
    }

    const oldStartLn = oldDoc.lineAt(fromA).number;
    const oldEndLn = oldDoc.lineAt(toA).number;
    for (let ln = oldStartLn; ln <= oldEndLn; ln++) {
      if (FENCE_LINE_START_RE.test(oldDoc.line(ln).text)) {
        valid = false;
        return;
      }
    }

    const newStartLn = newDoc.lineAt(fromB).number;
    const newEndLn = newDoc.lineAt(toB).number;
    for (let ln = newStartLn; ln <= newEndLn; ln++) {
      if (FENCE_LINE_START_RE.test(newDoc.line(ln).text)) {
        valid = false;
        return;
      }
    }

    const openOverlapBefore = selectionOverlapsLine(
      update.startState,
      oldFence.openLineFrom,
      oldFence.openLineTo
    );
    const openOverlapAfter = selectionOverlapsLine(
      update.state,
      newFence.openLineFrom,
      newFence.openLineTo
    );
    const closeOverlapBefore =
      oldFence.hasCloseFence &&
      selectionOverlapsLine(
        update.startState,
        oldFence.closeLineFrom,
        oldFence.closeLineTo
      );
    const closeOverlapAfter =
      newFence.hasCloseFence &&
      selectionOverlapsLine(
        update.state,
        newFence.closeLineFrom,
        newFence.closeLineTo
      );
    if (
      openOverlapBefore !== openOverlapAfter ||
      closeOverlapBefore !== closeOverlapAfter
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
  const clampedPos = Math.max(0, Math.min(pos, doc.length));
  const tree = syntaxTree(state);

  for (const side of [1, -1] as const) {
    let node = tree.resolveInner(clampedPos, side);
    let urlFallback: { from: number; to: number } | null = null;
    while (node) {
      if (
        (node.name === 'Link' || node.name === 'Autolink') &&
        node.from < node.to
      ) {
        return { from: node.from, to: node.to };
      }
      if (node.name === 'URL' && node.from < node.to && !urlFallback) {
        urlFallback = { from: node.from, to: node.to };
      }
      if (!node.parent) break;
      node = node.parent;
    }
    if (urlFallback) {
      return urlFallback;
    }
  }

  const line = doc.lineAt(clampedPos);
  const text = line.text;
  const matches: Array<{ from: number; to: number }> = [];
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf('[', searchFrom);
    if (start === -1) break;
    if (start > 0 && text.charCodeAt(start - 1) === 0x21 /* ! */) {
      searchFrom = start + 1;
      continue;
    }
    const closeBracket = text.indexOf('](', start + 1);
    if (closeBracket === -1) break;

    const endParen = findMatchingCloseParen(text, closeBracket + 1);
    if (endParen !== -1) {
      const candLabel = text.slice(start + 1, closeBracket);
      let candHref = text.slice(closeBracket + 2, endParen).trim();
      if (candHref.startsWith('<') && candHref.endsWith('>')) {
        candHref = candHref.slice(1, -1);
      } else {
        const titleMatch = candHref.match(
          /^(\S+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/
        );
        if (titleMatch) {
          candHref = titleMatch[1];
        }
      }
      if (candLabel === label && candHref === href) {
        matches.push({
          from: line.from + start,
          to: line.from + endParen + 1,
        });
      }
      searchFrom = endParen + 1;
    } else {
      searchFrom = start + 1;
    }
  }

  // Fallback for reference links `[label][ref]` / `[label][]`
  if (matches.length === 0 && label) {
    let refSearch = 0;
    while (refSearch < text.length) {
      const start = text.indexOf(`[${label}][`, refSearch);
      if (start === -1) break;
      const refClose = text.indexOf(']', start + label.length + 3);
      if (refClose === -1) break;
      matches.push({
        from: line.from + start,
        to: line.from + refClose + 1,
      });
      refSearch = refClose + 1;
    }
  }

  // Fallback for angle-bracket autolinks `<label>` / `<href>` and bare URLs
  if (matches.length === 0) {
    const needles = [
      label ? `<${label}>` : '',
      href ? `<${href}>` : '',
      label,
      href,
    ].filter(Boolean);
    for (const needle of needles) {
      let idx = 0;
      while (idx < text.length) {
        const hitIdx = text.indexOf(needle, idx);
        if (hitIdx === -1) break;
        matches.push({
          from: line.from + hitIdx,
          to: line.from + hitIdx + needle.length,
        });
        idx = hitIdx + needle.length;
      }
      if (matches.length > 0) break;
    }
  }

  if (matches.length === 0) {
    return null;
  }
  let best = matches[0];
  let bestDist = Infinity;
  for (let k = 0; k < matches.length; k++) {
    const m = matches[k];
    if (clampedPos >= m.from && clampedPos <= m.to) {
      return m;
    }
    const dist = Math.min(
      Math.abs(clampedPos - m.from),
      Math.abs(clampedPos - m.to)
    );
    if (dist < bestDist) {
      best = m;
      bestDist = dist;
    }
  }
  return best;
}

function resolveLinkHitFromElement(
  view: EditorView,
  el: HTMLElement
): LivePreviewLinkHit | null {
  const label = el.getAttribute('data-lp-label') ?? '';
  const href = el.getAttribute('data-lp-href') ?? '';
  try {
    const pos = view.posAtDOM(el);
    const range = resolveLinkRangeAtPos(view.state, pos, label, href);
    if (!range) return null;
    return {
      from: range.from,
      to: range.to,
      label,
      href,
      rect: el.getBoundingClientRect(),
    };
  } catch {
    return null;
  }
}

function viewportContainsText(view: EditorView, needle: string): boolean {
  const doc = view.state.doc;
  for (const { from, to } of view.visibleRanges) {
    const cFrom = Math.max(0, Math.min(from, doc.length));
    const cTo = Math.max(cFrom, Math.min(to, doc.length));
    if (cTo > cFrom && doc.sliceString(cFrom, cTo).includes(needle)) {
      return true;
    }
  }
  return false;
}

const INTERACTIVE_POINTER_SELECTOR =
  '[data-lp-link="true"], .beread-lp-link, .beread-lp-wikilink, .beread-lp-embed-card, .beread-embed-card, .beread-lp-rich-fence, [data-wikilink-raw], .beread-lp-hr-widget, .beread-lp-callout-header, button, input, textarea, select, option, .beread-lp-table-wrap, .beread-lp-fm-pill, .beread-lp-html-block, .beread-lp-code-header, .beread-lp-raw-bar, .beread-lp-diagram, .cm-lp-media-card, .beread-lp-media-card, video, audio, iframe';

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
      private readonly view: EditorView;
      private readonly requestedHljsLangs = new Set<string>();
      private clearLargeCodeRefreshTimer(): void {
        if (this.largeCodeRefreshTimer !== null) {
          clearTimeout(this.largeCodeRefreshTimer);
          this.largeCodeRefreshTimer = null;
        }
      }
      private scheduleLargeCodeRefresh(): void {
        this.clearLargeCodeRefreshTimer();
        this.largeCodeRefreshTimer = setTimeout(() => {
          this.largeCodeRefreshTimer = null;
          if (!this.destroyed) {
            this.view.dispatch({
              effects: forceRefreshInlineEffect.of(null),
            });
          }
        }, LARGE_CODE_DEBOUNCE_MS);
      }
      private readonly handleMissingHljsLanguage = (lang: string) => {
        if (this.destroyed || this.requestedHljsLangs.has(lang)) {
          return;
        }
        this.requestedHljsLangs.add(lang);
        void ensureHljsLanguage(lang).then((loaded) => {
          if (loaded && !this.destroyed) {
            this.view.dispatch({
              effects: forceRefreshInlineEffect.of(null),
            });
          }
        });
      };
      private readonly handleMouseDown: (event: MouseEvent) => void;
      private readonly handlePointerEnd: () => void;
      private readonly unsubscribeVaultStore: () => void;

      constructor(view: EditorView) {
        this.view = view;
        this.lastColorMode = config.getColorMode();
        this.decorations = buildInlineLivePreviewDecorations(
          view,
          config,
          this.handleMissingHljsLanguage
        );

        let lastObservedRevSeq = useVaultStore.getState().fileRevisionSeq;
        let lastObservedTree = useVaultStore.getState().tree;
        this.unsubscribeVaultStore = useVaultStore.subscribe((nextState) => {
          if (this.destroyed) return;
          const revChanged = nextState.fileRevisionSeq !== lastObservedRevSeq;
          const treeChanged = nextState.tree !== lastObservedTree;
          if (!revChanged && !treeChanged) {
            return;
          }
          lastObservedRevSeq = nextState.fileRevisionSeq;
          lastObservedTree = nextState.tree;

          const hasCachedNoteEmbeds = noteEmbedContentCache.size > 0;
          const hasViewportNoteEmbeds =
            hasCachedNoteEmbeds ||
            Boolean(this.view.dom.querySelector('.beread-lp-embed-card'));

          if (revChanged && !treeChanged) {
            if (!hasViewportNoteEmbeds) {
              return;
            }
            syncNoteEmbedCacheRevision(nextState.fileRevisionSeq);
            queueMicrotask(() => {
              if (!this.destroyed) {
                this.view.dispatch({
                  effects: forceRefreshInlineEffect.of(null),
                });
              }
            });
            return;
          }

          if (hasCachedNoteEmbeds) {
            syncNoteEmbedCacheRevision(nextState.fileRevisionSeq);
          }
          if (
            hasViewportNoteEmbeds ||
            viewportContainsText(this.view, '[[')
          ) {
            queueMicrotask(() => {
              if (!this.destroyed) {
                this.view.dispatch({
                  effects: forceRefreshInlineEffect.of(null),
                });
              }
            });
          }
        });

        this.handleMouseDown = (event: MouseEvent) => {
          if (event.button !== 0) return;
          const target = event.target as HTMLElement | null;
          if (target?.closest(INTERACTIVE_POINTER_SELECTOR)) {
            return;
          }
          this.pointerDown = true;
          this.pendingSelectionRefresh = false;
          this.deferredStartSelection = this.view.state.selection;
          this.deferredTreeChanged = false;
        };

        this.handlePointerEnd = () => {
          const wasStatePointer =
            this.view.state.field(pointerSelectingField, false) ?? false;
          if (!this.pointerDown && !wasStatePointer) return;
          this.pointerDown = false;
          if (this.destroyed) {
            this.pendingSelectionRefresh = false;
            this.deferredStartSelection = null;
            this.deferredTreeChanged = false;
            return;
          }
          const shouldSettleInline = this.pendingSelectionRefresh;
          this.pendingSelectionRefresh = false;
          const effects: StateEffect<unknown>[] = [];
          if (wasStatePointer) {
            effects.push(setPointerSelectingEffect.of(false));
          }
          if (shouldSettleInline) {
            effects.push(settleInlineSelectionEffect.of(null));
          } else {
            this.deferredStartSelection = null;
            this.deferredTreeChanged = false;
          }
          if (effects.length === 0) return;

          const head = this.view.state.selection.main.head;
          const beforeTop = this.view.coordsAtPos(head)?.top ?? null;
          const beforeScrollTop = this.view.scrollDOM.scrollTop;

          this.view.dispatch({ effects });

          if (beforeTop !== null) {
            let targetTop = beforeTop;
            let expectedScrollTop = beforeScrollTop;
            const anchorScroll = () => {
              if (this.destroyed) return;
              if (this.view.state.selection.main.head !== head) return;
              if (
                Math.abs(this.view.scrollDOM.scrollTop - expectedScrollTop) > 1
              ) {
                return;
              }
              const afterTop = this.view.coordsAtPos(head)?.top ?? null;
              if (afterTop !== null) {
                const delta = afterTop - targetTop;
                if (Math.abs(delta) > 0.5) {
                  this.view.scrollDOM.scrollTop += delta;
                  expectedScrollTop = this.view.scrollDOM.scrollTop;
                  const rechecked = this.view.coordsAtPos(head)?.top ?? null;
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

        view.dom.addEventListener('mousedown', this.handleMouseDown, true);
        window.addEventListener('mouseup', this.handlePointerEnd);
        window.addEventListener('pointercancel', this.handlePointerEnd);
        window.addEventListener('dragend', this.handlePointerEnd);
        window.addEventListener('blur', this.handlePointerEnd);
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
          (this.pointerDown ||
            (update.state.field(pointerSelectingField, false) ?? false));

        if (update.view.composing) {
          if (update.docChanged) {
            this.clearLargeCodeRefreshTimer();
            this.dirtyFromComposition = true;
            this.decorations = this.decorations.map(update.changes);
          } else if (forceRefresh) {
            this.dirtyFromComposition = true;
          }
          return;
        }
        const nextColorMode = config.getColorMode();
        const colorModeChanged = nextColorMode !== this.lastColorMode;
        if (colorModeChanged) {
          this.lastColorMode = nextColorMode;
        }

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
            this.pendingSelectionRefresh = false;
            this.deferredStartSelection = null;
            this.deferredTreeChanged = false;
            const line = update.state.doc.line(editedLineNum);
            const mapped = this.decorations.map(update.changes);
            const newLineRanges = buildSingleLineDecorations(
              update.state,
              line.from,
              line.to,
              editedLineNum,
              config,
              this.handleMissingHljsLanguage
            );
            this.decorations = mapped.update({
              filterFrom: line.from,
              filterTo: line.to,
              filter: (from, to) => !(from >= line.from && to <= line.to),
              add: newLineRanges,
              sort: true,
            });
            return;
          }

          const newlineEdit = findPlainNewlineSplitOrMergeEdit(update);
          if (newlineEdit !== null) {
            this.clearLargeCodeRefreshTimer();
            this.pendingSelectionRefresh = false;
            this.deferredStartSelection = null;
            this.deferredTreeChanged = false;
            const doc = update.state.doc;
            const firstLine = doc.line(newlineEdit.lines[0]);
            const lastLine = doc.line(
              newlineEdit.lines[newlineEdit.lines.length - 1]
            );
            const mapped = this.decorations.map(update.changes);
            const newRanges: Range<Decoration>[] = [];
            for (let i = 0; i < newlineEdit.lines.length; i++) {
              const ln = newlineEdit.lines[i];
              const line = doc.line(ln);
              const lineRanges = buildSingleLineDecorations(
                update.state,
                line.from,
                line.to,
                ln,
                config,
                this.handleMissingHljsLanguage
              );
              for (let j = 0; j < lineRanges.length; j++) {
                newRanges.push(lineRanges[j]);
              }
            }
            this.decorations = mapped.update({
              filterFrom: firstLine.from,
              filterTo: lastLine.to,
              filter: (from, to) =>
                !(from >= firstLine.from && to <= lastLine.to),
              add: newRanges,
              sort: true,
            });
            return;
          }

          if (isEditInsideLargeFencedCodeBlock(update)) {
            this.pendingSelectionRefresh = false;
            this.deferredStartSelection = null;
            this.deferredTreeChanged = false;
            this.decorations = this.decorations.map(update.changes);
            this.scheduleLargeCodeRefresh();
            return;
          }
        }

        const treeChanged =
          syntaxTree(update.startState) !== syntaxTree(update.state);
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
            if (treeChanged) {
              this.deferredTreeChanged = true;
            }
            this.pendingSelectionRefresh = true;
          }
          return;
        }

        const pointerJustSettled =
          settleSelection ||
          (this.pendingSelectionRefresh && !isPointerSelecting);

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
          this.pendingSelectionRefresh = false;
          this.deferredStartSelection = null;
          this.deferredTreeChanged = false;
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
          this.pendingSelectionRefresh = false;
          this.deferredStartSelection = null;
          this.deferredTreeChanged = false;
          const incrementalLines = findPlainSelectionLinesToRebuild(
            update,
            oldSelection
          );
          if (incrementalLines !== null) {
            let nextDecos = this.decorations;
            const doc = update.state.doc;
            for (let i = 0; i < incrementalLines.length; i++) {
              const ln = incrementalLines[i];
              const line = doc.line(ln);
              const newLineRanges = buildSingleLineDecorations(
                update.state,
                line.from,
                line.to,
                ln,
                config,
                this.handleMissingHljsLanguage
              );
              nextDecos = nextDecos.update({
                filterFrom: line.from,
                filterTo: line.to,
                filter: (from, to) => !(from >= line.from && to <= line.to),
                add: newLineRanges,
                sort: true,
              });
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
        this.pointerDown = false;
        this.pendingSelectionRefresh = false;
        this.deferredStartSelection = null;
        this.deferredTreeChanged = false;
        this.requestedHljsLangs.clear();
        this.view.dom.removeEventListener(
          'mousedown',
          this.handleMouseDown,
          true
        );
        window.removeEventListener('mouseup', this.handlePointerEnd);
        window.removeEventListener('pointercancel', this.handlePointerEnd);
        window.removeEventListener('dragend', this.handlePointerEnd);
        window.removeEventListener('blur', this.handlePointerEnd);
      }
    },
    {
      decorations: (v) => v.decorations,
    }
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
      const target = event.target as HTMLElement | null;
      const linkEl = target?.closest<HTMLElement>('[data-lp-link="true"]');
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
      if (!view.state.selection.main.empty && !(event.metaKey || event.ctrlKey)) {
        return false;
      }

      const target = event.target as HTMLElement | null;
      const currentLinkEl = target?.closest<HTMLElement>(
        '[data-lp-link="true"]'
      );

      let hit: LivePreviewLinkHit | null = null;
      if (down) {
        const dx = event.clientX - down.x;
        const dy = event.clientY - down.y;
        if (Math.hypot(dx, dy) > 4) {
          return false;
        }
        hit =
          (currentLinkEl
            ? resolveLinkHitFromElement(view, currentLinkEl)
            : null) ?? down.hit;
      } else if (currentLinkEl) {
        hit = resolveLinkHitFromElement(view, currentLinkEl);
      }

      if (!hit) return false;
      event.preventDefault();
      config.onLinkClick(hit, event);
      return true;
    },
  });

  return [inlinePlugin, linkEventHandlers];
}
