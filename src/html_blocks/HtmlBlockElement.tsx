import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVaultStore } from '../stores/vaultStore';
import type {
  EditableCheckboxBinding,
  EditableTextBinding,
  HtmlBlockSlice,
  SurgicalPatchRequest,
} from '../types';
import {
  isSafeShadowLinkHref,
  parseHtmlBlockBindings,
  sanitizeHtmlBlockForDisplay,
} from './astParser';
import { estimateHtmlBlockHeight } from './htmlHeightEstimate';
import { replaceUtf8ByteRange, utf8ByteLength } from './offsetMapper';
import {
  escapeMinimalHtmlText,
  normalizeLineEndingsForHtmlText,
  shiftBindingsAfterPatch,
} from './writeback';

export interface HtmlBlockElementProps {
  slice: HtmlBlockSlice;
  filePath?: string;
  bridgeCss: string;
  editable?: boolean;
  resolveAssetUrl?: (rawSrc: string) => string;
  onCommitTextEdit: (
    patch: SurgicalPatchRequest,
    label: string
  ) => boolean | void | Promise<boolean | void>;
  onAskAiForBlock: (slice: HtmlBlockSlice, focusedNodeText?: string | null) => void;
  onOpenLink?: (href: string) => void;
  onExitBlock?: (direction: 'before' | 'after' | 'escape') => void;
  onContentMounted?: () => void;
}

const IME_POST_COMPOSITION_GUARD_MS = 100;
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SVG_NS = 'http://www.w3.org/2000/svg';
const EXTERNAL_WRITE_CONFLICT_MESSAGE =
  '保存失败：文件已在外部被修改（CONFLICT），已保留你的草稿，请按 Esc 放弃或基于新内容重新编辑';
const EMPTY_TEXT_BINDINGS: EditableTextBinding[] = [];
const EMPTY_CHECKBOX_BINDINGS: EditableCheckboxBinding[] = [];
const VOID_OR_REPLACED_TAGS = new Set(
  'AREA AUDIO BR CANVAS COL EMBED HR IFRAME IMG INPUT LINK META PARAM SELECT SOURCE TEXTAREA TRACK VIDEO WBR'.split(' ')
);

interface ShadowLinkMatch {
  element: Element;
  rawHref: string | null;
}

interface StaleDraftState {
  textId: string;
  draftText: string;
  freshText: string | null;
  orphaned: boolean;
}

const CONFLICT_BANNER_STYLE: React.CSSProperties = {
  padding: '8px 10px',
  borderRadius: 'var(--beread-radius-sm, 7px)',
  border: '1px solid var(--beread-status-danger, #dc2626)',
  backgroundColor: 'var(--beread-bg-card, rgba(220, 38, 38, 0.06))',
  color: 'var(--beread-text-primary, inherit)',
  fontSize: 12,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
};

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

function getCodePointSpan(text: string, idx: number): [number, number] {
  let start = idx;
  if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start--;
  }
  let end = start + 1;
  if (end < text.length && isHighSurrogate(text.charCodeAt(start)) && isLowSurrogate(text.charCodeAt(end))) {
    end++;
  }
  return [start, end];
}

function alignUtf16Boundary(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, offset));
  if (
    clamped > 0 &&
    clamped < text.length &&
    isHighSurrogate(text.charCodeAt(clamped - 1)) &&
    isLowSurrogate(text.charCodeAt(clamped))
  ) {
    return clamped - 1;
  }
  return clamped;
}

function detectHtmlTextEol(rawText: string, rawHtml: string): '\r\n' | '\r' | '\n' {
  for (const src of [rawText, rawHtml]) {
    if (src.includes('\r\n')) return '\r\n';
    if (src.includes('\r')) return '\r';
    if (src.includes('\n')) return '\n';
  }
  return '\n';
}

function applyHtmlTextEol(text: string, eol: '\r\n' | '\r' | '\n'): string {
  if (eol === '\r\n') return normalizeLineEndingsForHtmlText(text, true);
  if (eol === '\r') return text.replace(/\r\n|\n|\r/g, '\r');
  return normalizeLineEndingsForHtmlText(text, false).replace(/\r\n?/g, '\n');
}

function getEventTargetElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
}

function getLinkHrefAttr(el: Element): ShadowLinkMatch | null {
  const name = el.localName.toLowerCase();
  if (name === 'a') {
    if (el.hasAttribute('href')) return { element: el, rawHref: el.getAttribute('href') };
    if (el.hasAttributeNS(XLINK_NS, 'href')) return { element: el, rawHref: el.getAttributeNS(XLINK_NS, 'href') };
    if (el.hasAttribute('xlink:href')) return { element: el, rawHref: el.getAttribute('xlink:href') };
  } else if (name === 'area' && el.hasAttribute('href')) {
    return { element: el, rawHref: el.getAttribute('href') };
  }
  return null;
}

function findNearestLinkInShadow(e: MouseEvent, shadow: ShadowRoot, rootEl: HTMLElement): ShadowLinkMatch | null {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  if (path.length > 0) {
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      if (node === rootEl || node === shadow) break;
      if (node instanceof Element && rootEl.contains(node)) {
        const hit = getLinkHrefAttr(node);
        if (hit) return hit;
      }
    }
    return null;
  }
  for (let cur: Node | null = e.target instanceof Node ? e.target : null; cur && cur !== rootEl && cur !== shadow; cur = cur.parentNode) {
    if (cur instanceof Element) {
      const hit = getLinkHrefAttr(cur);
      if (hit) return hit;
    }
  }
  return null;
}

function extractNavigableHref(rawHref: string | null): string | null {
  const trimmed = rawHref?.trim() ?? '';
  return trimmed && isSafeShadowLinkHref(trimmed) ? trimmed : null;
}

function reportExternalWriteConflict(): void {
  useVaultStore.setState((state) => ({
    statusMessage: EXTERNAL_WRITE_CONFLICT_MESSAGE,
    statusMessageSeq: state.statusMessageSeq + 1,
  }));
}

function applyCommitOutcome(
  commitResult: boolean | void | Promise<boolean | void>,
  rollback: () => void
): boolean {
  if (commitResult === false) {
    rollback();
    return false;
  }
  if (commitResult && typeof (commitResult as PromiseLike<boolean | void>).then === 'function') {
    Promise.resolve(commitResult)
      .then((res) => {
        if (res === false) rollback();
      })
      .catch(rollback);
  }
  return true;
}

/**
 * Computes the minimal toggled opening tag for a checkbox `<input>` without
 * altering unrelated attributes, formatting, or surrounding whitespace.
 */
export function toggleCheckboxOpenTag(rawOpenTag: string, nextChecked: boolean): string {
  const tagHeaderMatch = rawOpenTag.match(/^<\s*[a-zA-Z][^\s/>]*/);
  if (!tagHeaderMatch) return rawOpenTag;

  let cursor = tagHeaderMatch[0].length;
  let checkedStart = -1;
  let checkedEnd = -1;
  let afterQuotedValue = false;

  while (cursor < rawOpenTag.length) {
    const rest = rawOpenTag.slice(cursor);
    const attrMatch: RegExpMatchArray | null = rest.match(
      afterQuotedValue
        ? /^(\s*)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/
        : /^(\s+)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/
    );
    if (!attrMatch) break;
    const matchEnd = cursor + attrMatch[0].length;
    if (attrMatch[2].toLowerCase() === 'checked') {
      checkedStart = cursor;
      checkedEnd = matchEnd;
      break;
    }
    afterQuotedValue = attrMatch[0].endsWith('"') || attrMatch[0].endsWith("'");
    cursor = matchEnd;
  }

  if (nextChecked) {
    if (checkedStart !== -1) return rawOpenTag;
    const close = rawOpenTag.endsWith('/>') ? '/>' : rawOpenTag.endsWith('>') ? '>' : '';
    if (!close) return rawOpenTag;
    const before = rawOpenTag.slice(0, -close.length);
    const tail = close === '/>' && /\s$/.test(before) ? ' />' : close;
    return /\s$/.test(before) ? `${before}checked${tail}` : `${before} checked${close}`;
  }
  return checkedStart === -1 ? rawOpenTag : rawOpenTag.slice(0, checkedStart) + rawOpenTag.slice(checkedEnd);
}

function removeLastPendingRawHtml(queue: string[], expected: string | null): void {
  if (!expected) return;
  const idx = queue.lastIndexOf(expected);
  if (idx !== -1) queue.splice(idx, 1);
}

const DARK_OBSIDIAN_VARS = `
  --background-primary: #17181b;
  --background-secondary: var(--beread-bg-elevated, #27292e);
  --background-modifier-border: var(--beread-border-subtle, rgba(255, 255, 255, 0.1));
  --text-normal: var(--beread-text-primary, #e4e5e7);
  --text-muted: var(--beread-text-secondary, #989a9e);
  --text-faint: var(--beread-text-tertiary, #84868b);
  --text-accent: var(--beread-accent, var(--beread-doc-link, #6cb0f8));
  --interactive-accent: var(--beread-accent, var(--beread-accent-primary, #5296ff));`;

export const SHADOW_OBSIDIAN_BRIDGE_CSS = `
:host {
  contain: layout;
  --background-primary: var(--beread-surface-solid, #f3f4f6);
  --background-secondary: var(--beread-bg-elevated, rgba(0, 0, 0, 0.035));
  --background-modifier-border: var(--beread-border-subtle, rgba(0, 0, 0, 0.1));
  --text-normal: var(--beread-text-primary, #1d1f23);
  --text-muted: var(--beread-text-secondary, #5a606a);
  --text-faint: var(--beread-text-tertiary, #8b919c);
  --text-accent: var(--beread-accent, var(--beread-doc-link, #105592));
  --interactive-accent: var(--beread-accent, var(--beread-accent-primary, #105592));
  --font-monospace: var(--beread-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
:host([data-color-mode='dark']),
:host([data-theme='dark']) {${DARK_OBSIDIAN_VARS}
}
@media (prefers-color-scheme: dark) {
  :host(:not([data-color-mode='light']):not([data-theme='light'])) {${DARK_OBSIDIAN_VARS}
  }
}
`;

export const SHADOW_EDIT_CSS = `
:host([data-editable='true']) [data-beread-text-id] {
  border-radius: 3px;
  transition: outline-color 120ms ease, background-color 120ms ease;
}
:host([data-editable='true']) [data-beread-text-id]:hover {
  outline: 1px dashed var(--beread-border-default, rgba(120, 120, 128, 0.35));
  outline-offset: 2px;
  cursor: text;
}
:host([data-editable='true']) :where(td, th) > [data-beread-text-id]:empty {
  display: inline-block;
  min-width: 1.5em;
  min-height: 1em;
  vertical-align: top;
}
:host([data-editable='true']) [data-beread-text-id][contenteditable="plaintext-only"] {
  outline: 1.5px solid var(--beread-accent-primary, #3b82f6);
  outline-offset: 2px;
  background: var(--beread-accent-soft, rgba(59, 130, 246, 0.07));
  caret-color: transparent;
}
:host([data-editable='true']) [data-beread-text-id][data-beread-stale-draft="true"] {
  outline: 1.5px solid var(--beread-status-danger, #dc2626);
  outline-offset: 2px;
  background: rgba(220, 38, 38, 0.08);
}
@keyframes beread-shadow-caret-blink {
  0%, 54% { opacity: 1; }
  55%, 100% { opacity: 0; }
}
.beread-shadow-caret {
  position: fixed;
  top: 0;
  left: 0;
  width: 1.5px;
  border-radius: 1px;
  pointer-events: none;
  user-select: none;
  z-index: 2147483647;
  display: none;
  animation: beread-shadow-caret-blink 1.06s step-end infinite;
}
`;

const sharedStyleSheets = new Map<string, CSSStyleSheet>();

function canUseAdoptedStyleSheets(shadow: ShadowRoot): boolean {
  return (
    typeof Document !== 'undefined' &&
    'adoptedStyleSheets' in Document.prototype &&
    typeof CSSStyleSheet !== 'undefined' &&
    typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
    'adoptedStyleSheets' in shadow
  );
}

function getSharedStyleSheet(cssText: string): CSSStyleSheet {
  let sheet = sharedStyleSheets.get(cssText);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    sharedStyleSheets.set(cssText, sheet);
  }
  return sheet;
}

type ShadowColorMode = 'light' | 'dark';
const activeColorModeHosts = new Set<HTMLElement>();
let docColorModeObserver: MutationObserver | null = null;
let docColorModeMediaQuery: MediaQueryList | null = null;
let docColorModeMediaHandler: (() => void) | null = null;

function resolveHostColorMode(): ShadowColorMode {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    for (const attr of ['data-color-mode', 'data-theme']) {
      const val = root.getAttribute(attr);
      if (val === 'dark' || val === 'light') return val;
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

function syncAllHostColorModes(): void {
  const mode = resolveHostColorMode();
  for (const host of activeColorModeHosts) {
    if (host.getAttribute('data-color-mode') !== mode) host.setAttribute('data-color-mode', mode);
  }
}

function registerHostForColorModeSync(host: HTMLElement): () => void {
  host.setAttribute('data-color-mode', resolveHostColorMode());
  activeColorModeHosts.add(host);

  if (!docColorModeObserver && typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    docColorModeObserver = new MutationObserver(syncAllHostColorModes);
    docColorModeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-mode', 'data-theme'],
    });
  }
  if (!docColorModeMediaQuery && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (typeof mq.addEventListener === 'function') {
      docColorModeMediaQuery = mq;
      docColorModeMediaHandler = syncAllHostColorModes;
      mq.addEventListener('change', docColorModeMediaHandler);
    }
  }

  return () => {
    activeColorModeHosts.delete(host);
    if (activeColorModeHosts.size === 0) {
      docColorModeObserver?.disconnect();
      docColorModeObserver = null;
      if (docColorModeMediaQuery && docColorModeMediaHandler) {
        docColorModeMediaQuery.removeEventListener('change', docColorModeMediaHandler);
      }
      docColorModeMediaQuery = null;
      docColorModeMediaHandler = null;
    }
  };
}

interface DashedRingUpgrade {
  node: HTMLElement;
  outerSize: number;
  bw: number;
  rawBorderColor: string;
  needsRelative: boolean;
  borderColorImportant: boolean;
}

function parsePxNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const t = raw.trim().toLowerCase();
  if (t === '0') return 0;
  const m = t.match(/^([0-9]*\.?[0-9]+)px$/);
  const n = m ? parseFloat(m[1]) : NaN;
  return Number.isFinite(n) ? n : null;
}

function isRadiusStrCircular(raw: string, minDim: number): boolean {
  const tokens = raw.trim().toLowerCase().replace(/\//g, ' ').split(/\s+/).filter(Boolean);
  return (
    tokens.length > 0 &&
    tokens.every((tok) => {
      if (tok.endsWith('%')) {
        const pct = parseFloat(tok);
        return Number.isFinite(pct) && pct >= 50;
      }
      const px = parsePxNumber(tok);
      return px !== null && px >= minDim / 2 - 0.01;
    })
  );
}

function extractInlineBorderHint(styleAttr: string | null) {
  if (!styleAttr) {
    return { dashed: false, width: null as number | null, color: null as string | null, hasPerSide: false, important: false };
  }
  const hasPerSide = /(?:^|;)\s*border-(?:top|right|bottom|left)\b/i.test(styleAttr);
  const important = /(?:^|;)\s*border(?:-color)?\s*:[^;]*!important/i.test(styleAttr);
  const rawBorder = styleAttr.match(/(?:^|;)\s*border\s*:\s*([^;]+)/i)?.[1]?.replace(/\s*!important\s*$/i, '').trim() ?? '';
  const dashed = /\bdashed\b/i.test(rawBorder);
  const wMatch = rawBorder.match(/(?:^|\s)([0-9]*\.?[0-9]+)px(?:\s|$)/i);
  const width = wMatch && Number.isFinite(parseFloat(wMatch[1])) ? parseFloat(wMatch[1]) : null;
  let color: string | null = null;
  const bcMatch = styleAttr.match(/(?:^|;)\s*border-color\s*:\s*([^;]+)/i);
  if (bcMatch) {
    const val = bcMatch[1].replace(/\s*!important\s*$/i, '').trim();
    if (val && !/\s+(?![^()]*\))/.test(val)) color = val;
  } else if (rawBorder) {
    const stripped = rawBorder
      .replace(/\b(?:thin|medium|thick|none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)\b/gi, '')
      .replace(/\b[0-9]*\.?[0-9]+px\b/gi, '')
      .trim();
    if (stripped) color = stripped;
  }
  return { dashed, width, color, hasPerSide, important };
}

function hasDashedRingSvgChild(node: HTMLElement): boolean {
  for (let i = 0; i < node.children.length; i++) {
    if (node.children[i].getAttribute('data-beread-dashed-ring-svg') === '1') return true;
  }
  return false;
}

function collectDashedBorderCandidates(rootEl: HTMLElement): { candidates: HTMLElement[]; stylesMayBeLoading: boolean } {
  const all = rootEl.querySelectorAll('*');
  let hasDashedStyleTag = false;
  let stylesMayBeLoading = false;
  const inlineCandidates: HTMLElement[] = [];
  const allEligible: HTMLElement[] = [];

  for (let i = 0; i < all.length; i++) {
    const node = all[i];
    if (!(node instanceof HTMLElement)) continue;
    if (node.tagName === 'STYLE') {
      const cssText = node.textContent ?? '';
      if (cssText.toLowerCase().includes('dashed')) hasDashedStyleTag = true;
      if (!(node as HTMLStyleElement).sheet || /@import\b/i.test(cssText)) stylesMayBeLoading = true;
      continue;
    }
    if (VOID_OR_REPLACED_TAGS.has(node.tagName) || node.dataset.bereadDashedRing === '1' || hasDashedRingSvgChild(node)) {
      continue;
    }
    allEligible.push(node);
    if (node.getAttribute('style')?.toLowerCase().includes('dashed')) inlineCandidates.push(node);
  }
  return {
    candidates: hasDashedStyleTag ? allEligible : inlineCandidates,
    stylesMayBeLoading: hasDashedStyleTag && stylesMayBeLoading,
  };
}

function runDashedBorderUpgradePass(
  candidates: HTMLElement[],
  win: Window | null,
  retainAllUnupgradedForRaf: boolean
): { remainingCandidates: HTMLElement[]; hadUnresolvedLayout: boolean } {
  const upgrades: DashedRingUpgrade[] = [];
  const remainingCandidates: HTMLElement[] = [];
  let hadUnresolvedLayout = false;

  // Phase 1: Batch all style & layout reads (zero DOM writes)
  for (let idx = 0; idx < candidates.length; idx++) {
    const node = candidates[idx];
    if (!node.parentNode || node.dataset.bereadDashedRing === '1' || hasDashedRingSvgChild(node)) continue;
    const cs = win ? win.getComputedStyle(node) : null;
    const inline = extractInlineBorderHint(node.getAttribute('style'));

    const cStyles = [cs?.borderTopStyle, cs?.borderRightStyle, cs?.borderBottomStyle, cs?.borderLeftStyle].map((s) => (s ?? '').trim().toLowerCase());
    const allStyles = cStyles.every((s) => s.length > 0);
    const uniformDashed = allStyles
      ? cStyles.every((s) => s === 'dashed')
      : !inline.hasPerSide && inline.dashed && cStyles.every((s) => s === '' || s === 'dashed');
    if (!uniformDashed) {
      if (retainAllUnupgradedForRaf || !allStyles) {
        remainingCandidates.push(node);
        if (!allStyles) hadUnresolvedLayout = true;
      }
      continue;
    }

    const cWidths = [cs?.borderTopWidth, cs?.borderRightWidth, cs?.borderBottomWidth, cs?.borderLeftWidth].map(parsePxNumber);
    let bw = 0;
    if (cWidths.every((w): w is number => w !== null && w > 0)) {
      if (Math.max(...cWidths) - Math.min(...cWidths) > 0.1) continue;
      bw = cWidths[0];
    } else if (!inline.hasPerSide && inline.width !== null && inline.width > 0) {
      bw = inline.width;
    } else {
      remainingCandidates.push(node);
      hadUnresolvedLayout = true;
      continue;
    }

    const cColors = [cs?.borderTopColor, cs?.borderRightColor, cs?.borderBottomColor, cs?.borderLeftColor].map((c) => (c ?? '').trim());
    if (cColors.every((c) => c.length > 0) && !cColors.every((c) => c.toLowerCase() === cColors[0].toLowerCase())) continue;
    const rawBorderColor = (!inline.hasPerSide && inline.color) || cColors[0] || 'currentColor';
    const normColor = rawBorderColor.replace(/\s+/g, '').toLowerCase();
    if (!normColor || normColor === 'transparent' || normColor === 'rgba(0,0,0,0)') continue;

    const rect = node.getBoundingClientRect();
    let outerW = rect.width;
    let outerH = rect.height;
    if (!(outerW > 0 && outerH > 0)) {
      const cssW = parsePxNumber(node.style.width) ?? parsePxNumber(cs?.width);
      const cssH = parsePxNumber(node.style.height) ?? parsePxNumber(cs?.height);
      if (!(cssW !== null && cssW > 0 && cssH !== null && cssH > 0)) {
        remainingCandidates.push(node);
        hadUnresolvedLayout = true;
        continue;
      }
      const boxSizing = (node.style.boxSizing || cs?.boxSizing || '').trim().toLowerCase();
      if (boxSizing === 'content-box') {
        const pad = (p: 'paddingTop' | 'paddingRight' | 'paddingBottom' | 'paddingLeft') =>
          parsePxNumber(cs?.[p]) ?? parsePxNumber(node.style[p]) ?? 0;
        outerW = cssW + pad('paddingLeft') + pad('paddingRight') + 2 * bw;
        outerH = cssH + pad('paddingTop') + pad('paddingBottom') + 2 * bw;
      } else {
        outerW = cssW;
        outerH = cssH;
      }
    }
    if (!(outerW > 0 && outerH > 0 && Math.abs(outerW - outerH) <= 2)) continue;

    const minDim = Math.min(outerW, outerH);
    const cRadii = [cs?.borderTopLeftRadius, cs?.borderTopRightRadius, cs?.borderBottomRightRadius, cs?.borderBottomLeftRadius].map((r) => (r ?? '').trim());
    const circular = cRadii.every((r) => r.length > 0)
      ? cRadii.every((r) => isRadiusStrCircular(r, minDim))
      : isRadiusStrCircular(node.style.borderRadius || cs?.borderRadius || '', minDim);
    if (!circular) continue;

    const outerSize = Number(((outerW + outerH) / 2).toFixed(3));
    const circumference = Math.PI * (outerSize - bw);
    if (!(circumference > 0 && circumference < 20 * bw)) continue;

    const pos = (cs?.position ?? '').trim().toLowerCase();
    upgrades.push({
      node,
      outerSize,
      bw,
      rawBorderColor,
      needsRelative: (!pos || pos === 'static') && node.style.position === '',
      borderColorImportant: inline.important || node.style.getPropertyPriority('border-color') === 'important',
    });
  }

  // Phase 2: Batch all DOM writes (zero style/layout reads)
  for (let i = 0; i < upgrades.length; i++) {
    const { node, outerSize, bw, rawBorderColor, needsRelative, borderColorImportant } = upgrades[i];
    node.dataset.bereadDashedRing = '1';
    if (needsRelative) node.style.position = 'relative';
    if (borderColorImportant) node.style.setProperty('border-color', 'transparent', 'important');
    else node.style.borderColor = 'transparent';

    const circumference = Math.PI * (outerSize - bw);
    const dashCount = Math.max(4, Math.round(circumference / (2.6 * bw)));
    const r = Number(((outerSize - bw) / 2).toFixed(3));
    const half = Number((outerSize / 2).toFixed(3));
    const seg = Number((circumference / (2 * dashCount)).toFixed(3));

    const doc = node.ownerDocument || document;
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('data-beread-dashed-ring-svg', '1');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', `0 0 ${outerSize} ${outerSize}`);
    svg.setAttribute(
      'style',
      `position:absolute;inset:-${bw}px;width:${outerSize}px;height:${outerSize}px;max-width:none;max-height:none;display:block;pointer-events:none;overflow:visible;`
    );

    const circle = doc.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', String(half));
    circle.setAttribute('cy', String(half));
    circle.setAttribute('r', String(r));
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke', rawBorderColor);
    circle.setAttribute('stroke-width', String(bw));
    circle.setAttribute('stroke-dasharray', `${seg} ${seg}`);
    svg.appendChild(circle);
    node.appendChild(svg);
  }
  return { remainingCandidates, hadUnresolvedLayout };
}

/**
 * Upgrades small circular CSS `dashed` borders (e.g. 8px timeline start/end
 * markers that WebKit renders with uneven/merged dashes) to a crisp, evenly
 * spaced Shadow DOM SVG `<circle>` overlay without modifying raw document HTML
 * or byte offsets. Idempotent via `data-beread-dashed-ring="1"`.
 */
export function upgradeSmallCircularDashedBorders(rootEl: HTMLElement): void {
  const { candidates } = collectDashedBorderCandidates(rootEl);
  if (candidates.length === 0) return;
  const win = rootEl.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  runDashedBorderUpgradePass(candidates, win, false);
}

function areHtmlBlockPropsEqual(prev: HtmlBlockElementProps, next: HtmlBlockElementProps): boolean {
  if (
    (prev.filePath ?? '') !== (next.filePath ?? '') ||
    prev.bridgeCss !== next.bridgeCss ||
    (prev.editable ?? true) !== (next.editable ?? true) ||
    prev.resolveAssetUrl !== next.resolveAssetUrl
  ) {
    return false;
  }
  return (
    prev.slice === next.slice ||
    (prev.slice.blockId === next.slice.blockId &&
      prev.slice.rawHtml === next.slice.rawHtml &&
      prev.slice.fileStartByte === next.slice.fileStartByte &&
      prev.slice.fileEndByte === next.slice.fileEndByte &&
      prev.slice.startLine === next.slice.startLine &&
      prev.slice.endLine === next.slice.endLine &&
      prev.slice.isFencedRender === next.slice.isFencedRender)
  );
}

function collectTextNodes(span: HTMLElement, nonEmptyOnly = false): Text[] {
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let cur = walker.nextNode();
  while (cur) {
    if (cur.nodeType === Node.TEXT_NODE && (!nonEmptyOnly || (cur.nodeValue?.length ?? 0) > 0)) {
      textNodes.push(cur as Text);
    }
    cur = walker.nextNode();
  }
  return textNodes;
}

function setSelectionRange(selection: Selection, range: Range): void {
  selection.removeAllRanges();
  selection.addRange(range);
  if (
    typeof ShadowRoot !== 'undefined' &&
    range.startContainer.getRootNode() instanceof ShadowRoot
  ) {
    const applied = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    if (
      !applied ||
      applied.startContainer !== range.startContainer ||
      applied.startOffset !== range.startOffset
    ) {
      const selWithBase = selection as Selection & {
        setBaseAndExtent?: (
          anchorNode: Node,
          anchorOffset: number,
          focusNode: Node,
          focusOffset: number
        ) => void;
      };
      if (typeof selWithBase.setBaseAndExtent === 'function') {
        try {
          selWithBase.setBaseAndExtent(
            range.startContainer,
            range.startOffset,
            range.endContainer,
            range.endOffset
          );
        } catch {
          // Ignore when synthetic test nodes reject setBaseAndExtent
        }
      }
    }
  }
}

function measureCodePointRect(textNode: Text, idx: number): DOMRect | null {
  const text = textNode.data;
  if (idx < 0 || idx >= text.length) return null;
  const [charStart, charEnd] = getCodePointSpan(text, idx);
  const ch = text[charStart];
  if (ch === '\n' || ch === '\r') return null;
  const probe = document.createRange();
  probe.setStart(textNode, charStart);
  probe.setEnd(textNode, charEnd);
  const rect =
    Array.from(probe.getClientRects()).find((r) => r.height > 0) ?? probe.getBoundingClientRect();
  return rect.height > 0 ? rect : null;
}

function isStrongRtlCodePoint(cp: number): boolean {
  return (
    cp === 0x061c ||
    cp === 0x200f ||
    (cp >= 0x0590 && cp <= 0x08ff) ||
    (cp >= 0xfb1d && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfefe) ||
    (cp >= 0x10800 && cp <= 0x10fff) ||
    (cp >= 0x1e800 && cp <= 0x1efff)
  );
}

function isStrongLtrCodePoint(cp: number): boolean {
  return (
    cp === 0x200e ||
    (cp >= 0x0041 && cp <= 0x005a) ||
    (cp >= 0x0061 && cp <= 0x007a) ||
    (cp >= 0x00c0 && cp <= 0x02b8) ||
    (cp >= 0x0370 && cp <= 0x052f) ||
    (cp >= 0x0900 && cp <= 0x1fff) ||
    (cp >= 0x2e80 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfb17) ||
    (cp >= 0x11000 && cp <= 0x1e7ff) ||
    cp >= 0x1f000
  );
}

function resolveCodePointRtl(text: string, charStart: number, baseRtl: boolean): boolean {
  const cp = text.codePointAt(charStart) ?? 0;
  if (isStrongRtlCodePoint(cp)) return true;
  if (isStrongLtrCodePoint(cp)) return false;

  for (let idx = charStart - 1; idx >= 0; ) {
    const [prevIdx] = getCodePointSpan(text, idx);
    const prevCh = text[prevIdx];
    if (prevCh === '\n' || prevCh === '\r') break;
    const prevCp = text.codePointAt(prevIdx) ?? 0;
    if (isStrongRtlCodePoint(prevCp)) return true;
    if (isStrongLtrCodePoint(prevCp)) return false;
    idx = prevIdx - 1;
  }
  return baseRtl;
}

function clipCaretBoxToScrollAncestors(
  box: { left: number; top: number; height: number },
  span: HTMLElement,
  stopRoot: HTMLElement
): { left: number; top: number; height: number } | null {
  let minX = -Infinity;
  let maxX = Infinity;
  let minY = -Infinity;
  let maxY = Infinity;

  for (
    let el: HTMLElement | null = span.parentElement;
    el && el !== stopRoot.parentElement;
    el = el.parentElement
  ) {
    const style = getComputedStyle(el);
    const clipX = style.overflowX && style.overflowX !== 'visible';
    const clipY = style.overflowY && style.overflowY !== 'visible';
    if (!clipX && !clipY) continue;

    const r = el.getBoundingClientRect();
    if (clipX && (r.width > 0 || el.clientWidth > 0)) {
      const leftEdge = el.clientWidth > 0 ? r.left + el.clientLeft : r.left;
      const rightEdge = el.clientWidth > 0 ? leftEdge + el.clientWidth : r.right;
      minX = Math.max(minX, leftEdge);
      maxX = Math.min(maxX, rightEdge);
    }
    if (clipY && (r.height > 0 || el.clientHeight > 0)) {
      const topEdge = el.clientHeight > 0 ? r.top + el.clientTop : r.top;
      const bottomEdge = el.clientHeight > 0 ? topEdge + el.clientHeight : r.bottom;
      minY = Math.max(minY, topEdge);
      maxY = Math.min(maxY, bottomEdge);
    }
  }

  if (box.left < minX - 0.5 || box.left > maxX + 0.5) return null;
  const clippedTop = Math.max(box.top, minY);
  const clippedBottom = Math.min(box.top + box.height, maxY);
  if (clippedBottom - clippedTop <= 1) return null;
  return { left: box.left, top: clippedTop, height: clippedBottom - clippedTop };
}

export function computeShadowCaretBox(
  shadow: ShadowRoot,
  span: HTMLElement,
  opts: { preferUpstream: boolean; lastPointerPt: { x: number; y: number } | null }
): { left: number; top: number; height: number } | null {
  const range = resolveRangeInSpan(shadow, span);
  if (!range || !range.collapsed) return null;

  const cs = getComputedStyle(span);
  const baseRtl = cs.direction === 'rtl';
  const fontSize = parseFloat(cs.fontSize) || 13;
  const lineHeight = parseFloat(cs.lineHeight) || fontSize * 1.4;
  const fallbackGlyphH = Math.round(fontSize * 1.18 * 10) / 10;

  const resolveLineStartX = (rect: DOMRect): number => {
    const padLeft = parseFloat(cs.paddingLeft) || 0;
    const padRight = parseFloat(cs.paddingRight) || 0;
    const align = cs.textAlign;
    if (align === 'center') return rect.left + rect.width / 2;
    const alignRight =
      align === 'right' ||
      (align === 'end' && !baseRtl) ||
      ((align === 'start' || !align || align === 'auto') && baseRtl);
    if (alignRight) {
      return Math.max(rect.left + padLeft, rect.right - padRight);
    }
    return rect.left + padLeft;
  };

  let targetNode: Node = range.startContainer;
  let targetOffset = range.startOffset;

  if (targetNode.nodeType !== Node.TEXT_NODE) {
    const nonEmptyTextNodes = collectTextNodes(span, true);
    if (nonEmptyTextNodes.length > 0) {
      if (targetOffset <= 0) {
        targetNode = nonEmptyTextNodes[0];
        targetOffset = 0;
      } else {
        const last = nonEmptyTextNodes[nonEmptyTextNodes.length - 1];
        targetNode = last;
        targetOffset = last.data.length;
      }
    } else {
      const spanRect = span.getBoundingClientRect();
      if (spanRect.height <= 0 && spanRect.width <= 0) return null;
      return {
        left: resolveLineStartX(spanRect),
        top: spanRect.top + Math.max(0, (spanRect.height - fallbackGlyphH) / 2),
        height: fallbackGlyphH,
      };
    }
  }

  const textNode = targetNode as Text;
  const text = textNode.data;
  const clampedOffset = alignUtf16Boundary(text, targetOffset);
  const prevStart = clampedOffset > 0 ? getCodePointSpan(text, clampedOffset - 1)[0] : -1;
  const prevCh = prevStart >= 0 ? text[prevStart] : '';
  const nextCh = clampedOffset < text.length ? text[clampedOffset] : '';
  const prevRect =
    prevStart >= 0 && prevCh !== '\n' && prevCh !== '\r'
      ? measureCodePointRect(textNode, prevStart)
      : null;
  const nextRect =
    clampedOffset < text.length && nextCh !== '\n' && nextCh !== '\r'
      ? measureCodePointRect(textNode, clampedOffset)
      : null;
  const prevIsRtl = prevStart >= 0 ? resolveCodePointRtl(text, prevStart, baseRtl) : baseRtl;
  const nextIsRtl = clampedOffset < text.length ? resolveCodePointRtl(text, clampedOffset, baseRtl) : baseRtl;
  const prevTrailingX = prevRect ? (prevIsRtl ? prevRect.left : prevRect.right) : 0;
  const nextLeadingX = nextRect ? (nextIsRtl ? nextRect.right : nextRect.left) : 0;

  if (prevRect && nextRect && Math.abs(nextRect.top - prevRect.top) > 4) {
    let usePrev = opts.preferUpstream;
    if (opts.lastPointerPt) {
      const midY = (prevRect.bottom + nextRect.top) / 2;
      usePrev = opts.lastPointerPt.y < midY;
    }
    return usePrev
      ? { left: prevTrailingX, top: prevRect.top, height: prevRect.height }
      : { left: nextLeadingX, top: nextRect.top, height: nextRect.height };
  }

  const cr =
    Array.from(range.getClientRects()).find((r) => r.height > 0) ?? range.getBoundingClientRect();

  if (prevRect && nextRect && prevIsRtl !== nextIsRtl) {
    const bidiX =
      cr.height > 0 && Math.abs(cr.top - nextRect.top) <= 4
        ? cr.left
        : prevIsRtl === baseRtl
          ? prevTrailingX
          : nextLeadingX;
    return { left: bidiX, top: nextRect.top, height: nextRect.height };
  }
  if (nextRect) {
    return { left: nextLeadingX, top: nextRect.top, height: nextRect.height };
  }
  if (prevRect && prevCh !== '\n' && prevCh !== '\r') {
    return { left: prevTrailingX, top: prevRect.top, height: prevRect.height };
  }

  if (prevCh === '\n' || prevCh === '\r') {
    const beforeNlIdx = prevStart > 0 ? getCodePointSpan(text, prevStart - 1)[0] : -1;
    const beforeNlRect = beforeNlIdx >= 0 ? measureCodePointRect(textNode, beforeNlIdx) : null;
    const spanRect = span.getBoundingClientRect();
    return {
      left: resolveLineStartX(spanRect),
      top: beforeNlRect
        ? beforeNlRect.top + lineHeight
        : cr.height > 0
          ? cr.bottom - fallbackGlyphH
          : spanRect.top,
      height: beforeNlRect ? beforeNlRect.height : fallbackGlyphH,
    };
  }
  if (cr.height > 0) {
    const cappedH = Math.min(cr.height, fallbackGlyphH);
    return {
      left: cr.left,
      top: cr.height > fallbackGlyphH * 1.25 ? cr.bottom - cappedH : cr.top,
      height: cappedH,
    };
  }
  return null;
}

function setCollapsedCaret(selection: Selection, node: Node, offset: number): void {
  const range = document.createRange();
  const safeOffset = node.nodeType === Node.TEXT_NODE ? alignUtf16Boundary((node as Text).data, offset) : offset;
  range.setStart(node, safeOffset);
  range.collapse(true);
  setSelectionRange(selection, range);
}

function findCaretPositionByClientRects(
  span: HTMLElement,
  clientX: number,
  clientY: number
): { node: Text; offset: number } | null {
  const textNodes = collectTextNodes(span, true);
  if (textNodes.length === 0) return null;

  const probeRange = document.createRange();
  const bestState: { current: { node: Text; offset: number; score: number } | null } = { current: null };

  const probeChar = (textNode: Text, idx: number) => {
    const [charStart, charEnd] = getCodePointSpan(textNode.data, idx);
    probeRange.setStart(textNode, charStart);
    probeRange.setEnd(textNode, charEnd);
    const rect = probeRange.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return null;
    const dy =
      clientY >= rect.top && clientY <= rect.bottom
        ? 0
        : Math.min(Math.abs(clientY - rect.top), Math.abs(clientY - rect.bottom));
    const dx =
      clientX >= rect.left && clientX <= rect.right
        ? 0
        : Math.min(Math.abs(clientX - rect.left), Math.abs(clientX - rect.right));
    return {
      rect,
      charStart,
      charEnd,
      candidate: {
        node: textNode,
        offset: clientX < rect.left + rect.width / 2 ? charStart : charEnd,
        score: dy * 10000 + dx,
      },
    };
  };

  const consider = (candidate: { node: Text; offset: number; score: number }) => {
    if (!bestState.current || candidate.score < bestState.current.score) bestState.current = candidate;
  };

  for (const textNode of textNodes) {
    const len = textNode.data.length;
    let lo = 0;
    let hi = len - 1;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let probed = probeChar(textNode, mid);
      if (!probed) {
        for (let step = 1; mid - step >= lo || mid + step <= hi; step++) {
          if (mid + step <= hi && (probed = probeChar(textNode, mid + step))) break;
          if (mid - step >= lo && (probed = probeChar(textNode, mid - step))) break;
        }
        if (!probed) break;
      }

      const { rect, charStart, charEnd, candidate } = probed;
      consider(candidate);
      if (candidate.score === 0) return { node: candidate.node, offset: candidate.offset };

      if (clientY < rect.top || (clientY <= rect.bottom && clientX < rect.left)) {
        hi = charStart - 1;
      } else {
        lo = charEnd;
      }
    }

    for (const edgeIdx of [hi, lo]) {
      if (edgeIdx >= 0 && edgeIdx < len) {
        const edgeProbe = probeChar(textNode, edgeIdx);
        if (edgeProbe) {
          consider(edgeProbe.candidate);
          if (edgeProbe.candidate.score === 0) {
            return { node: edgeProbe.candidate.node, offset: edgeProbe.candidate.offset };
          }
        }
      }
    }
  }
  const best = bestState.current;
  return best ? { node: best.node, offset: best.offset } : null;
}

export function placeCaretAtPoint(
  shadow: ShadowRoot,
  span: HTMLElement,
  clientX: number,
  clientY: number
): void {
  try {
    const selection = window.getSelection();
    if (!selection) return;

    const shadowWithCaret = shadow as ShadowRoot & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    if (typeof shadowWithCaret.caretPositionFromPoint === 'function') {
      const pos = shadowWithCaret.caretPositionFromPoint(clientX, clientY);
      if (pos && span.contains(pos.offsetNode)) {
        setCollapsedCaret(selection, pos.offsetNode, pos.offset);
        return;
      }
    }

    const docWithCaretPos = document as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
        options?: { shadowRoots?: ShadowRoot[] }
      ) => { offsetNode: Node; offset: number } | null;
    };
    if (typeof docWithCaretPos.caretPositionFromPoint === 'function') {
      try {
        const pos = docWithCaretPos.caretPositionFromPoint(clientX, clientY, { shadowRoots: [shadow] });
        if (pos && span.contains(pos.offsetNode)) {
          setCollapsedCaret(selection, pos.offsetNode, pos.offset);
          return;
        }
      } catch {
        // Fall through when options bag is unsupported
      }
    }

    const hit = findCaretPositionByClientRects(span, clientX, clientY);
    if (hit) {
      setCollapsedCaret(selection, hit.node, hit.offset);
      return;
    }

    const docWithCaret = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    if (typeof docWithCaret.caretRangeFromPoint === 'function') {
      const range = docWithCaret.caretRangeFromPoint(clientX, clientY);
      if (range && span.contains(range.startContainer)) setSelectionRange(selection, range);
    }
  } catch {
    // Fallback to browser default focus placement
  }
}

function findSpanByTextId(root: HTMLElement, textId: string): HTMLElement | null {
  const spans = root.querySelectorAll<HTMLElement>('[data-beread-text-id]');
  for (let i = 0; i < spans.length; i++) {
    if (spans[i].dataset.bereadTextId === textId) return spans[i];
  }
  return null;
}

function resolveRangeInSpan(shadow: ShadowRoot | null, span: HTMLElement): Range | null {
  const shadowSel = (shadow as (ShadowRoot & { getSelection?: () => Selection | null }) | null)?.getSelection?.();
  if (shadowSel && shadowSel.rangeCount > 0) {
    const r = shadowSel.getRangeAt(0);
    if (span.contains(r.startContainer) && span.contains(r.endContainer)) return r;
  }

  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel) return null;

  const selWithComposed = sel as Selection & { getComposedRanges?: (...args: unknown[]) => StaticRange[] };
  if (shadow && typeof selWithComposed.getComposedRanges === 'function') {
    let composed: StaticRange[] | null = null;
    try {
      composed = selWithComposed.getComposedRanges(shadow);
    } catch {
      try {
        composed = selWithComposed.getComposedRanges({ shadowRoots: [shadow] });
      } catch {
        composed = null;
      }
    }
    if (composed && composed.length > 0) {
      const sr = composed[0];
      if (span.contains(sr.startContainer) && span.contains(sr.endContainer)) {
        const live = document.createRange();
        live.setStart(sr.startContainer, sr.startOffset);
        live.setEnd(sr.endContainer, sr.endOffset);
        return live;
      }
    }
  }

  if (sel.rangeCount > 0) {
    const r = sel.getRangeAt(0);
    if (span.contains(r.startContainer) && span.contains(r.endContainer)) return r;
  }
  return null;
}

function getCaretOffsetsInSpan(shadow: ShadowRoot | null, span: HTMLElement): { start: number; end: number } | null {
  try {
    const range = resolveRangeInSpan(shadow, span);
    if (!range) return null;
    const measureOffset = (container: Node, offset: number): number => {
      const probe = document.createRange();
      probe.selectNodeContents(span);
      probe.setEnd(container, offset);
      return probe.toString().length;
    };
    return {
      start: measureOffset(range.startContainer, range.startOffset),
      end: measureOffset(range.endContainer, range.endOffset),
    };
  } catch {
    return null;
  }
}

function getRectsVerticalBounds(rects: DOMRect[]): { minTop: number; maxBottom: number } {
  let minTop = Infinity;
  let maxBottom = -Infinity;
  for (const r of rects) {
    if (r.top < minTop) minTop = r.top;
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }
  return { minTop, maxBottom };
}

function isCaretAtSpanVisualBoundary(
  shadow: ShadowRoot | null,
  span: HTMLElement,
  edge: 'top' | 'bottom'
): boolean {
  const range = resolveRangeInSpan(shadow, span);
  if (range && !range.collapsed) return false;

  try {
    const contentRange = document.createRange();
    contentRange.selectNodeContents(span);
    const lineRects = Array.from(contentRange.getClientRects()).filter((r) => r.height > 0);

    if (!range) {
      if (lineRects.length > 1) {
        const { minTop, maxBottom } = getRectsVerticalBounds(lineRects);
        if (maxBottom - minTop > lineRects[0].height * 1.5) return false;
      }
      return true;
    }

    let caretRect: DOMRect | undefined =
      Array.from(range.getClientRects()).find((r) => r.height > 0) ?? range.getBoundingClientRect();

    if ((!caretRect || (caretRect.height <= 0 && caretRect.top === 0)) && range.startContainer.nodeType === Node.TEXT_NODE) {
      const textNode = range.startContainer as Text;
      const len = textNode.data.length;
      if (len > 0) {
        const charProbe = document.createRange();
        const probeIdx = range.startOffset < len ? range.startOffset : len - 1;
        const [charStart, charEnd] = getCodePointSpan(textNode.data, probeIdx);
        charProbe.setStart(textNode, charStart);
        charProbe.setEnd(textNode, charEnd);
        caretRect =
          Array.from(charProbe.getClientRects()).find((r) => r.height > 0) ?? charProbe.getBoundingClientRect();
      }
    }

    if (lineRects.length > 0 && caretRect && (caretRect.height > 0 || caretRect.top !== 0 || caretRect.bottom !== 0)) {
      const { minTop, maxBottom } = getRectsVerticalBounds(lineRects);
      const tolerance = Math.max(6, (caretRect.height > 0 ? caretRect.height : lineRects[0].height) * 0.55);
      return edge === 'top' ? caretRect.top <= minTop + tolerance : caretRect.bottom >= maxBottom - tolerance;
    }
  } catch {
    // Fall through to text/newline fallback when layout geometry is unavailable
  }

  const text = span.textContent ?? '';
  const caret = getCaretOffsetsInSpan(shadow, span);
  if (caret !== null && caret.start !== caret.end) return false;
  return caret === null || !(edge === 'top' ? text.slice(0, caret.start) : text.slice(caret.end)).includes('\n');
}

function restoreCaretOffsetsInSpan(span: HTMLElement, startOffset: number, endOffset: number): void {
  try {
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!sel) return;
    const textNodes = collectTextNodes(span);
    if (textNodes.length === 0) {
      setCollapsedCaret(sel, span, 0);
      return;
    }

    const resolvePoint = (target: number): { node: Text; offset: number } => {
      let remaining = Math.max(0, target);
      for (let i = 0; i < textNodes.length; i++) {
        const node = textNodes[i];
        const len = node.data.length;
        if (remaining <= len || i === textNodes.length - 1) {
          return { node, offset: alignUtf16Boundary(node.data, Math.min(remaining, len)) };
        }
        remaining -= len;
      }
      const last = textNodes[textNodes.length - 1];
      return { node: last, offset: last.data.length };
    };

    const startPt = resolvePoint(startOffset);
    const endPt = resolvePoint(Math.max(startOffset, endOffset));
    const range = document.createRange();
    range.setStart(startPt.node, startPt.offset);
    range.setEnd(endPt.node, endPt.offset);
    setSelectionRange(sel, range);
  } catch {
    // Fallback to browser default caret placement
  }
}

const HtmlBlockElementInner: React.FC<HtmlBlockElementProps> = ({
  slice,
  filePath = '',
  bridgeCss,
  editable = true,
  resolveAssetUrl,
  onCommitTextEdit,
  onAskAiForBlock,
  onOpenLink,
  onExitBlock,
  onContentMounted,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);
  const rootContainerRef = useRef<HTMLDivElement | null>(null);
  const styleElRef = useRef<HTMLStyleElement | null>(null);
  const syncShadowCaretRef = useRef<(() => void) | null>(null);

  const [showRaw, setShowRaw] = useState(false);
  const [rawDraft, setRawDraft] = useState(slice.rawHtml);
  const [isSavingRaw, setIsSavingRaw] = useState(false);
  const [isRawDraftStale, setIsRawDraftStale] = useState(false);
  const [staleDraftNotice, setStaleDraftNotice] = useState<StaleDraftState | null>(null);

  const { blockId, rawHtml, fileStartByte, fileEndByte, startLine, endLine, isFencedRender } = slice;
  const sliceOffsetsRef = useRef({ fileStartByte, fileEndByte, startLine, endLine });
  sliceOffsetsRef.current = { fileStartByte, fileEndByte, startLine, endLine };

  // Lazy bindings: read-only blocks skip parse5 + offset mapping and reuse the exact sanitizer.
  const parsed = useMemo(() => {
    if (!editable) {
      return {
        bindings: EMPTY_TEXT_BINDINGS,
        checkboxBindings: EMPTY_CHECKBOX_BINDINGS,
        annotatedHtml: sanitizeHtmlBlockForDisplay(rawHtml, resolveAssetUrl),
      };
    }
    return parseHtmlBlockBindings(
      { blockId, rawHtml, fileStartByte: 0, fileEndByte: utf8ByteLength(rawHtml), startLine: 1, endLine: 1, isFencedRender },
      { resolveAssetUrl }
    );
  }, [blockId, rawHtml, isFencedRender, resolveAssetUrl, editable]);

  const bindingsRef = useRef<EditableTextBinding[]>(parsed.bindings);
  const checkboxBindingsRef = useRef<EditableCheckboxBinding[]>(parsed.checkboxBindings);
  const activeSpanRef = useRef<HTMLElement | null>(null);
  const activeOriginalTextRef = useRef<string | null>(null);
  const staleDraftRef = useRef<StaleDraftState | null>(null);
  const pendingOwnRawHtmlsRef = useRef<string[]>([]);
  const lastRenderedRawHtmlRef = useRef<string | null>(null);
  const rawDraftBaseRef = useRef<string>(slice.rawHtml);
  const rawDraftRef = useRef<string>(rawDraft);
  const showRawRef = useRef<boolean>(showRaw);
  const commitSpanRef = useRef<((span: HTMLElement) => boolean) | null>(null);
  const pendingSwitchTargetRef = useRef<{ textId: string; clientX: number; clientY: number } | null>(null);
  const capturedFocusedTextRef = useRef<string | null>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndTsRef = useRef(0);
  const pendingCommitAfterCompositionRef = useRef<HTMLElement | null>(null);
  const isRawComposingRef = useRef(false);
  const lastRawCompositionEndTsRef = useRef(0);
  const filePathRef = useRef(filePath);
  const sliceRawHtmlRef = useRef(rawHtml);
  const onCommitRef = useRef(onCommitTextEdit);
  const onAskAiRef = useRef(onAskAiForBlock);
  const onOpenLinkRef = useRef(onOpenLink);
  const onExitBlockRef = useRef(onExitBlock);
  const onContentMountedRef = useRef(onContentMounted);
  const editableRef = useRef(editable);
  const estimatedHeight = useMemo(() => estimateHtmlBlockHeight(rawHtml), [rawHtml]);

  filePathRef.current = filePath;
  sliceRawHtmlRef.current = rawHtml;
  rawDraftRef.current = rawDraft;
  showRawRef.current = showRaw;
  onCommitRef.current = onCommitTextEdit;
  onAskAiRef.current = onAskAiForBlock;
  onOpenLinkRef.current = onOpenLink;
  onExitBlockRef.current = onExitBlock;
  onContentMountedRef.current = onContentMounted;
  editableRef.current = editable;

  useEffect(() => {
    if (!showRawRef.current || rawDraftRef.current === rawDraftBaseRef.current) {
      setRawDraft(slice.rawHtml);
      rawDraftBaseRef.current = slice.rawHtml;
      setIsRawDraftStale(false);
    } else if (slice.rawHtml !== rawDraftBaseRef.current) {
      setIsRawDraftStale(true);
    }
  }, [slice.rawHtml]);

  useLayoutEffect(() => {
    if (!editable) {
      isRawComposingRef.current = false;
      pendingSwitchTargetRef.current = null;
      pendingCommitAfterCompositionRef.current = null;
      setShowRaw(false);
      setIsRawDraftStale(false);
      const activeSpan = activeSpanRef.current;
      if (activeSpan) {
        isComposingRef.current = false;
        commitSpanRef.current?.(activeSpan);
        activeSpan.blur();
        activeSpan.removeAttribute('contenteditable');
        activeSpanRef.current = null;
        activeOriginalTextRef.current = null;
      }
      if (!staleDraftRef.current) setStaleDraftNotice(null);
      syncShadowCaretRef.current?.();
    }
  }, [editable]);

  useLayoutEffect(() => {
    bindingsRef.current = parsed.bindings;
    checkboxBindingsRef.current = parsed.checkboxBindings;
  }, [parsed]);

  // Mount Shadow DOM synchronously before paint so CodeMirror never measures an empty host.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    shadowRef.current = shadow;
    const cleanupColorModeSync = registerHostForColorModeSync(host);
    styleElRef.current = shadow.querySelector('style[data-beread-host-tokens]') as HTMLStyleElement | null;

    let rootEl = shadow.querySelector('div.beread-html-root') as HTMLDivElement | null;
    if (!rootEl) {
      rootEl = document.createElement('div');
      rootEl.className = 'beread-html-root';
      shadow.appendChild(rootEl);
    }
    // Enforce layout containment with inline !important so author <style> cannot override
    // :host containment and let `position: fixed` descendants escape over host chrome.
    rootEl.style.setProperty('contain', 'layout', 'important');
    rootContainerRef.current = rootEl;

    let caretEl = shadow.querySelector('div.beread-shadow-caret') as HTMLDivElement | null;
    if (!caretEl) {
      caretEl = document.createElement('div');
      caretEl.className = 'beread-shadow-caret';
      caretEl.setAttribute('aria-hidden', 'true');
      shadow.appendChild(caretEl);
    }

    let isWindowFocused =
      typeof document !== 'undefined' && typeof document.hasFocus === 'function'
        ? document.hasFocus()
        : true;
    let preferUpstreamCaret = false;
    let lastCaretPointerPt: { x: number; y: number } | null = null;

    const hideShadowCaret = () => {
      if (caretEl) caretEl.style.display = 'none';
    };

    const syncShadowCaret = (resetBlink = true) => {
      if (!caretEl || !editableRef.current || !isWindowFocused) {
        hideShadowCaret();
        return;
      }
      const activeSpan = activeSpanRef.current;
      if (
        !activeSpan ||
        !rootEl?.contains(activeSpan) ||
        activeSpan.getAttribute('contenteditable') !== 'plaintext-only' ||
        (shadow.activeElement && shadow.activeElement !== activeSpan)
      ) {
        hideShadowCaret();
        return;
      }
      const rawBox = computeShadowCaretBox(shadow, activeSpan, {
        preferUpstream: preferUpstreamCaret,
        lastPointerPt: lastCaretPointerPt,
      });
      const box = rawBox && rootEl ? clipCaretBoxToScrollAncestors(rawBox, activeSpan, rootEl) : rawBox;
      if (!box || box.height <= 0) {
        hideShadowCaret();
        return;
      }
      const hostRect = host.getBoundingClientRect();
      const spanColor = getComputedStyle(activeSpan).color;
      caretEl.style.backgroundColor = spanColor || 'var(--beread-text-primary, #1d1f23)';
      caretEl.style.left = `${box.left - hostRect.left - 0.5}px`;
      caretEl.style.top = `${box.top - hostRect.top}px`;
      caretEl.style.height = `${box.height}px`;
      caretEl.style.display = 'block';
      if (resetBlink) {
        caretEl.style.animation = 'none';
        void caretEl.offsetWidth;
        caretEl.style.animation = '';
      }
    };
    syncShadowCaretRef.current = () => syncShadowCaret(true);

    const queueOwnExpectedRawHtml = (localStartByte: number, localEndByte: number, newUtf8: string): string | null => {
      try {
        const queue = pendingOwnRawHtmlsRef.current;
        const baseRaw = queue.length > 0 ? queue[queue.length - 1] : sliceRawHtmlRef.current;
        const expected = replaceUtf8ByteRange(baseRaw, localStartByte, localEndByte, newUtf8);
        queue.push(expected);
        return expected;
      } catch {
        return null;
      }
    };

    const dispatchOptimisticBlockPatch = (opts: {
      localStartByte: number;
      localEndByte: number;
      expectedOldUtf8: string;
      newUtf8: string;
      label: string;
      applyShift: (
        shiftedTexts: EditableTextBinding[],
        shiftedCheckboxes: EditableCheckboxBinding[],
        deltaBytes: number
      ) => void;
      onRollbackDom: () => void;
    }): boolean => {
      const baseByte = sliceOffsetsRef.current.fileStartByte;
      const patch: SurgicalPatchRequest = {
        filePath: filePathRef.current,
        startByte: baseByte + opts.localStartByte,
        endByte: baseByte + opts.localEndByte,
        expectedOldUtf8: opts.expectedOldUtf8,
        newUtf8: opts.newUtf8,
      };
      const expectedOwnRaw = queueOwnExpectedRawHtml(opts.localStartByte, opts.localEndByte, opts.newUtf8);
      const prevBindings = bindingsRef.current;
      const prevCheckboxBindings = checkboxBindingsRef.current;
      const prevOffsets = sliceOffsetsRef.current;
      const deltaBytes = utf8ByteLength(opts.newUtf8) - (opts.localEndByte - opts.localStartByte);

      const shiftedTexts = shiftBindingsAfterPatch(prevBindings, opts.localStartByte, deltaBytes);
      const shiftedCheckboxes = shiftBindingsAfterPatch(prevCheckboxBindings, opts.localStartByte, deltaBytes);
      opts.applyShift(shiftedTexts, shiftedCheckboxes, deltaBytes);
      bindingsRef.current = shiftedTexts;
      checkboxBindingsRef.current = shiftedCheckboxes;
      sliceOffsetsRef.current = { ...prevOffsets, fileEndByte: prevOffsets.fileEndByte + deltaBytes };

      const rollback = () => {
        removeLastPendingRawHtml(pendingOwnRawHtmlsRef.current, expectedOwnRaw);
        if (bindingsRef.current === shiftedTexts) bindingsRef.current = prevBindings;
        if (checkboxBindingsRef.current === shiftedCheckboxes) {
          checkboxBindingsRef.current = prevCheckboxBindings;
          sliceOffsetsRef.current = prevOffsets;
        }
        opts.onRollbackDom();
      };

      try {
        return applyCommitOutcome(onCommitRef.current(patch, opts.label), rollback);
      } catch {
        rollback();
        return false;
      }
    };

    const cancelSpan = (span: HTMLElement) => {
      const textId = span.dataset.bereadTextId;
      const isStale = Boolean(textId && staleDraftRef.current?.textId === textId);
      const staleFreshText = isStale ? (staleDraftRef.current?.freshText ?? null) : null;
      if (isStale) {
        staleDraftRef.current = null;
        setStaleDraftNotice(null);
      }
      if (pendingCommitAfterCompositionRef.current === span) pendingCommitAfterCompositionRef.current = null;
      const originalText = activeSpanRef.current === span ? activeOriginalTextRef.current : null;
      if (activeSpanRef.current === span) {
        activeSpanRef.current = null;
        activeOriginalTextRef.current = null;
      }
      if (staleFreshText !== null) {
        span.textContent = staleFreshText;
      } else if (originalText !== null) {
        span.textContent = originalText;
      } else if (textId) {
        const binding = bindingsRef.current.find((b) => b.nodeId === textId);
        if (binding) span.textContent = binding.decodedText;
      }
      span.removeAttribute('data-beread-stale-draft');
      span.removeAttribute('contenteditable');
      hideShadowCaret();
    };

    const commitSpan = (span: HTMLElement): boolean => {
      if (pendingCommitAfterCompositionRef.current === span) pendingCommitAfterCompositionRef.current = null;
      const textId = span.dataset.bereadTextId;
      if (textId && staleDraftRef.current?.textId === textId) {
        const updatedStale: StaleDraftState = {
          ...staleDraftRef.current,
          draftText: span.textContent ?? staleDraftRef.current.draftText,
        };
        staleDraftRef.current = updatedStale;
        setStaleDraftNotice(updatedStale);
        span.setAttribute('data-beread-stale-draft', 'true');
        if (activeSpanRef.current === span) activeSpanRef.current = null;
        span.removeAttribute('contenteditable');
        hideShadowCaret();
        reportExternalWriteConflict();
        return false;
      }

      const enteredOriginalText = activeSpanRef.current === span ? activeOriginalTextRef.current : null;
      if (activeSpanRef.current === span) {
        activeSpanRef.current = null;
        activeOriginalTextRef.current = null;
      }
      span.removeAttribute('contenteditable');
      hideShadowCaret();
      if (!textId) return true;

      const bindingIndex = bindingsRef.current.findIndex((b) => b.nodeId === textId);
      if (bindingIndex === -1) return true;
      const binding = bindingsRef.current[bindingIndex];
      const nextDecoded = span.textContent ?? '';
      if (nextDecoded === binding.decodedText) return true;

      const eol = detectHtmlTextEol(binding.rawText, sliceRawHtmlRef.current);
      const nextRaw = escapeMinimalHtmlText(applyHtmlTextEol(nextDecoded, eol));
      if (nextRaw === binding.rawText) return true;

      const rollbackText = enteredOriginalText ?? binding.decodedText;
      return dispatchOptimisticBlockPatch({
        localStartByte: binding.fileStartByte,
        localEndByte: binding.fileEndByte,
        expectedOldUtf8: binding.rawText,
        newUtf8: nextRaw,
        label: `Edit ${binding.tagName} text`,
        applyShift: (shiftedTexts, _shiftedCheckboxes, deltaBytes) => {
          shiftedTexts[bindingIndex] = {
            ...binding,
            fileEndByte: binding.fileEndByte + deltaBytes,
            rawText: nextRaw,
            decodedText: nextDecoded,
          };
        },
        onRollbackDom: () => {
          if (rootContainerRef.current?.contains(span)) {
            span.textContent = rollbackText;
            if (activeSpanRef.current === span) activeOriginalTextRef.current = rollbackText;
          }
        },
      });
    };

    commitSpanRef.current = commitSpan;

    const handleChange = (e: Event) => {
      const target = e.target;
      if (!editableRef.current) {
        if (target instanceof HTMLInputElement && target.type === 'checkbox') {
          const checkboxId = target.dataset.bereadCheckboxId;
          const binding = checkboxId
            ? checkboxBindingsRef.current.find((cb) => cb.checkboxId === checkboxId)
            : undefined;
          target.checked = binding ? binding.checked : !target.checked;
        }
        return;
      }
      if (!(target instanceof HTMLInputElement) || !target.dataset.bereadCheckboxId) return;

      const cbIndex = checkboxBindingsRef.current.findIndex(
        (cb) => cb.checkboxId === target.dataset.bereadCheckboxId
      );
      if (cbIndex === -1) return;

      const binding = checkboxBindingsRef.current[cbIndex];
      const nextChecked = target.checked;
      const nextOpenTag = toggleCheckboxOpenTag(binding.rawOpenTag, nextChecked);
      if (nextOpenTag === binding.rawOpenTag) return;

      const prevChecked = binding.checked;
      dispatchOptimisticBlockPatch({
        localStartByte: binding.tagStartByte,
        localEndByte: binding.tagEndByte,
        expectedOldUtf8: binding.rawOpenTag,
        newUtf8: nextOpenTag,
        label: nextChecked ? 'Check item' : 'Uncheck item',
        applyShift: (_shiftedTexts, shiftedCheckboxes, deltaBytes) => {
          shiftedCheckboxes[cbIndex] = {
            ...binding,
            tagEndByte: binding.tagEndByte + deltaBytes,
            rawOpenTag: nextOpenTag,
            checked: nextChecked,
          };
        },
        onRollbackDom: () => {
          if (rootContainerRef.current?.contains(target)) target.checked = prevChecked;
        },
      });
    };

    const resolveEditableSpanFromTarget = (targetEl: Element): HTMLElement | null => {
      let span = targetEl.closest('[data-beread-text-id]') as HTMLElement | null;
      if (!span && (targetEl.tagName === 'TD' || targetEl.tagName === 'TH')) {
        span =
          Array.from(targetEl.children).find(
            (child): child is HTMLElement =>
              child instanceof HTMLElement &&
              child.hasAttribute('data-beread-text-id') &&
              (child.textContent ?? '').length === 0
          ) ?? null;
      }
      return span;
    };

    const handlePointerDown = (e: PointerEvent) => {
      isWindowFocused = true;
      lastCaretPointerPt = { x: e.clientX, y: e.clientY };
      preferUpstreamCaret = false;
      if (!editableRef.current || e.button !== 0 || e.metaKey || e.ctrlKey) {
        pendingSwitchTargetRef.current = null;
        return;
      }
      const targetEl = getEventTargetElement(e.target);
      const span = targetEl ? resolveEditableSpanFromTarget(targetEl) : null;
      pendingSwitchTargetRef.current =
        span && activeSpanRef.current && activeSpanRef.current !== span && span.dataset.bereadTextId
          ? { textId: span.dataset.bereadTextId, clientX: e.clientX, clientY: e.clientY }
          : null;
    };

    const openMatchedLink = (linkMatch: ShadowLinkMatch | null) => {
      const href = linkMatch ? extractNavigableHref(linkMatch.rawHref) : null;
      if (href) onOpenLinkRef.current?.(href);
    };

    const handleClick = (e: MouseEvent) => {
      pendingSwitchTargetRef.current = null;
      const target = e.target;
      const targetEl = getEventTargetElement(target);
      const linkMatch = findNearestLinkInShadow(e, shadow, rootEl);

      if (!editableRef.current) {
        if (target instanceof HTMLInputElement && target.type === 'checkbox') {
          e.preventDefault();
          return;
        }
        const labelEl = targetEl?.closest('label');
        if (
          labelEl instanceof HTMLLabelElement &&
          (labelEl.control instanceof HTMLInputElement
            ? labelEl.control.type === 'checkbox'
            : Boolean(labelEl.querySelector('input[type="checkbox"]')))
        ) {
          e.preventDefault();
          return;
        }
        if (linkMatch) {
          e.preventDefault();
          openMatchedLink(linkMatch);
        }
        return;
      }

      if (linkMatch) {
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) {
          openMatchedLink(linkMatch);
          return;
        }
      }

      const span = targetEl ? resolveEditableSpanFromTarget(targetEl) : null;
      if (!span) {
        openMatchedLink(linkMatch);
        return;
      }

      if (span.closest('a, summary, label')) e.preventDefault();

      if (activeSpanRef.current && activeSpanRef.current !== span) {
        if (isComposingRef.current) {
          pendingCommitAfterCompositionRef.current = activeSpanRef.current;
        } else {
          commitSpan(activeSpanRef.current);
        }
      }

      if (span.getAttribute('contenteditable') !== 'plaintext-only') {
        const isStaleSpan = Boolean(span.dataset.bereadTextId && staleDraftRef.current?.textId === span.dataset.bereadTextId);
        activeOriginalTextRef.current = isStaleSpan ? (staleDraftRef.current?.freshText ?? '') : (span.textContent ?? '');
        span.setAttribute('contenteditable', 'plaintext-only');
        activeSpanRef.current = span;
        span.focus({ preventScroll: true });
        placeCaretAtPoint(shadow, span, e.clientX, e.clientY);
      }
      syncShadowCaret();
    };

    const handleAuxClick = (e: MouseEvent) => {
      if (findNearestLinkInShadow(e, shadow, rootEl)) e.preventDefault();
    };

    const handleSubmit = (e: Event) => {
      e.preventDefault();
    };

    const handleCompositionStart = () => {
      isComposingRef.current = true;
      pendingCommitAfterCompositionRef.current = null;
    };

    const handleCompositionEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndTsRef.current = Date.now();
      const pending = pendingCommitAfterCompositionRef.current;
      pendingCommitAfterCompositionRef.current = null;
      if (pending && rootEl.contains(pending) && shadow.activeElement !== pending) {
        commitSpan(pending);
      }
    };

    const handlePaste = (e: ClipboardEvent) => {
      const span = activeSpanRef.current;
      if (!span) return;
      e.preventDefault();
      const plainText = e.clipboardData?.getData('text/plain') ?? '';
      if (!plainText) return;
      if (typeof document.execCommand === 'function') document.execCommand('insertText', false, plainText);
      else span.textContent = (span.textContent ?? '') + plainText;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      isWindowFocused = true;
      lastCaretPointerPt = null;
      const span = activeSpanRef.current;
      const isRtlSpan = span ? getComputedStyle(span).direction === 'rtl' : false;
      preferUpstreamCaret =
        e.key === 'End' ||
        (e.metaKey && (isRtlSpan ? e.key === 'ArrowLeft' : e.key === 'ArrowRight'));
      if (!span || e.isComposing || isComposingRef.current || e.keyCode === 229) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelSpan(span);
        if (onExitBlockRef.current) onExitBlockRef.current('escape');
        else span.blur();
        return;
      }

      if (
        (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
        !e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        onExitBlockRef.current &&
        rootContainerRef.current
      ) {
        const allSpans = rootContainerRef.current.querySelectorAll<HTMLElement>('[data-beread-text-id]');
        if (allSpans.length > 0) {
          const isUp = e.key === 'ArrowUp';
          const atEdgeSpan = isUp ? allSpans[0] === span : allSpans[allSpans.length - 1] === span;
          if (atEdgeSpan && isCaretAtSpanVisualBoundary(shadowRef.current, span, isUp ? 'top' : 'bottom')) {
            e.preventDefault();
            e.stopPropagation();
            if (commitSpan(span)) onExitBlockRef.current(isUp ? 'before' : 'after');
            return;
          }
        }
      }

      if (e.key === 'Enter') {
        if (
          lastCompositionEndTsRef.current > 0 &&
          Date.now() - lastCompositionEndTsRef.current < IME_POST_COMPOSITION_GUARD_MS
        ) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (span.dataset.bereadSingleLine === 'true' && !e.shiftKey) {
          e.preventDefault();
          if (commitSpan(span)) {
            if (onExitBlockRef.current) onExitBlockRef.current('after');
            else span.blur();
          }
        }
      }
    };

    const handleFocusOut = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement) || !target.hasAttribute('data-beread-text-id')) return;
      if (activeSpanRef.current !== target) return;
      if (isComposingRef.current) {
        pendingCommitAfterCompositionRef.current = target;
        hideShadowCaret();
        return;
      }
      commitSpan(target);
      hideShadowCaret();
    };

    const handleInputOrKeyUp = () => {
      isWindowFocused = true;
      syncShadowCaret();
    };

    const handlePointerUp = (e: PointerEvent) => {
      lastCaretPointerPt = { x: e.clientX, y: e.clientY };
      syncShadowCaret();
    };

    const handleFocusIn = () => {
      isWindowFocused = true;
      syncShadowCaret();
    };

    const handleSelectionChange = () => {
      if (activeSpanRef.current) syncShadowCaret();
    };

    const handleWindowFocus = () => {
      isWindowFocused = true;
      if (activeSpanRef.current) syncShadowCaret();
    };

    const handleWindowBlur = () => {
      isWindowFocused = false;
      hideShadowCaret();
    };

    const handleInnerScroll = () => {
      if (activeSpanRef.current) syncShadowCaret(false);
    };

    const caretResizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (activeSpanRef.current) syncShadowCaret(false);
          })
        : null;
    caretResizeObserver?.observe(host);

    const listeners: Array<[string, EventListener]> = [
      ['pointerdown', handlePointerDown as EventListener],
      ['pointerup', handlePointerUp as EventListener],
      ['click', handleClick as EventListener],
      ['auxclick', handleAuxClick as EventListener],
      ['submit', handleSubmit],
      ['change', handleChange],
      ['compositionstart', handleCompositionStart],
      ['compositionend', handleCompositionEnd],
      ['paste', handlePaste as EventListener],
      ['keydown', handleKeyDown as EventListener],
      ['keyup', handleInputOrKeyUp],
      ['input', handleInputOrKeyUp],
      ['focusin', handleFocusIn],
      ['focusout', handleFocusOut as EventListener],
    ];
    for (const [ev, fn] of listeners) rootEl.addEventListener(ev, fn);
    rootEl.addEventListener('scroll', handleInnerScroll, { capture: true, passive: true });
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      cleanupColorModeSync();
      commitSpanRef.current = null;
      syncShadowCaretRef.current = null;
      caretResizeObserver?.disconnect();
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('blur', handleWindowBlur);
      rootEl?.removeEventListener('scroll', handleInnerScroll, true);
      for (const [ev, fn] of listeners) rootEl?.removeEventListener(ev, fn);
    };
  }, []);

  // Update bridge CSS inside Shadow DOM synchronously before paint
  useLayoutEffect(() => {
    const shadow = shadowRef.current;
    if (!shadow) return;

    const cssParts = [SHADOW_OBSIDIAN_BRIDGE_CSS];
    if (bridgeCss) cssParts.push(bridgeCss);
    if (editable) cssParts.push(SHADOW_EDIT_CSS);

    if (canUseAdoptedStyleSheets(shadow)) {
      try {
        shadow.adoptedStyleSheets = cssParts.map(getSharedStyleSheet);
        if (styleElRef.current) {
          styleElRef.current.remove();
          styleElRef.current = null;
        }
        return;
      } catch {
        // Fall back to <style> injection when constructable stylesheets fail
      }
    }

    let styleEl =
      styleElRef.current ??
      (shadow.querySelector('style[data-beread-host-tokens]') as HTMLStyleElement | null);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-beread-host-tokens', 'true');
      shadow.insertBefore(styleEl, rootContainerRef.current);
    }
    styleElRef.current = styleEl;
    styleEl.textContent = cssParts.join('\n');
  }, [bridgeCss, editable]);

  // Update sanitized HTML inside Shadow DOM synchronously before paint, preserving in-flight self-edits.
  useLayoutEffect(() => {
    const rootEl = rootContainerRef.current;
    if (!rootEl) return;

    const prevRawHtml = lastRenderedRawHtmlRef.current;
    const isRawHtmlChange = prevRawHtml !== null && prevRawHtml !== rawHtml;
    lastRenderedRawHtmlRef.current = rawHtml;

    let isOwnCommitRefresh = false;
    if (isRawHtmlChange) {
      const ownIdx = pendingOwnRawHtmlsRef.current.indexOf(rawHtml);
      if (ownIdx !== -1) {
        isOwnCommitRefresh = true;
        pendingOwnRawHtmlsRef.current.splice(0, ownIdx + 1);
      } else {
        pendingOwnRawHtmlsRef.current = [];
      }
    }

    const shadow = shadowRef.current;
    const prevSpan = activeSpanRef.current;
    let preservedActive: {
      textId: string;
      draftText: string;
      originalText: string | null;
      wasModified: boolean;
      caret: { start: number; end: number } | null;
      wasBlurredStale?: boolean;
    } | null = null;

    if (editableRef.current && prevSpan && rootEl.contains(prevSpan)) {
      const textId = prevSpan.dataset.bereadTextId;
      if (textId) {
        const draftText = prevSpan.textContent ?? '';
        const originalText = activeOriginalTextRef.current;
        preservedActive = {
          textId,
          draftText,
          originalText,
          wasModified:
            staleDraftRef.current?.textId === textId ||
            (originalText !== null && draftText !== originalText),
          caret: getCaretOffsetsInSpan(shadow, prevSpan),
        };
      }
    } else if (editableRef.current && staleDraftRef.current) {
      const existingStale = staleDraftRef.current;
      const existingSpan = findSpanByTextId(rootEl, existingStale.textId);
      preservedActive = {
        textId: existingStale.textId,
        draftText: existingSpan ? (existingSpan.textContent ?? existingStale.draftText) : existingStale.draftText,
        originalText: existingStale.freshText,
        wasModified: true,
        caret: null,
        wasBlurredStale: true,
      };
    }

    activeSpanRef.current = null;
    activeOriginalTextRef.current = null;
    isComposingRef.current = false;
    pendingCommitAfterCompositionRef.current = null;
    rootEl.innerHTML = parsed.annotatedHtml;

    let rafId: number | null = null;
    if (rawHtml.toLowerCase().includes('dashed')) {
      const { candidates, stylesMayBeLoading } = collectDashedBorderCandidates(rootEl);
      if (candidates.length > 0) {
        const win = rootEl.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);
        const { remainingCandidates, hadUnresolvedLayout } = runDashedBorderUpgradePass(
          candidates,
          win,
          stylesMayBeLoading
        );
        if (
          remainingCandidates.length > 0 &&
          (stylesMayBeLoading || hadUnresolvedLayout) &&
          typeof window !== 'undefined' &&
          typeof window.requestAnimationFrame === 'function'
        ) {
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            if (rootContainerRef.current === rootEl) runDashedBorderUpgradePass(remainingCandidates, win, false);
          });
        }
      }
    }

    const focusSpanWithCaret = (span: HTMLElement, caret: { start: number; end: number } | null) => {
      span.setAttribute('contenteditable', 'plaintext-only');
      activeSpanRef.current = span;
      span.focus({ preventScroll: true });
      const endLen = (span.textContent ?? '').length;
      restoreCaretOffsetsInSpan(span, caret ? caret.start : endLen, caret ? caret.end : endLen);
    };

    let restoredPreserved = false;
    if (preservedActive && editableRef.current) {
      const nextSpan = findSpanByTextId(rootEl, preservedActive.textId);
      const freshCommittedText = nextSpan ? (nextSpan.textContent ?? '') : null;
      const underlyingTextChanged =
        freshCommittedText !== null &&
        preservedActive.originalText !== null &&
        freshCommittedText !== preservedActive.originalText;
      const isExternalConflict =
        preservedActive.wasModified &&
        (staleDraftRef.current?.textId === preservedActive.textId ||
          (isRawHtmlChange && !isOwnCommitRefresh) ||
          underlyingTextChanged);

      if (isExternalConflict) {
        const nextStale: StaleDraftState = {
          textId: preservedActive.textId,
          draftText: preservedActive.draftText,
          freshText: freshCommittedText,
          orphaned: !nextSpan,
        };
        staleDraftRef.current = nextStale;
        setStaleDraftNotice(nextStale);
        if (nextSpan) {
          restoredPreserved = true;
          nextSpan.textContent = preservedActive.draftText;
          nextSpan.setAttribute('data-beread-stale-draft', 'true');
          activeOriginalTextRef.current = freshCommittedText;
          if (!preservedActive.wasBlurredStale) focusSpanWithCaret(nextSpan, preservedActive.caret);
        }
      } else if (nextSpan) {
        restoredPreserved = true;
        if (preservedActive.wasModified) nextSpan.textContent = preservedActive.draftText;
        activeOriginalTextRef.current = freshCommittedText ?? '';
        focusSpanWithCaret(nextSpan, preservedActive.caret);
      }
    }

    if (!restoredPreserved && pendingSwitchTargetRef.current && editableRef.current) {
      const pendingSwitch = pendingSwitchTargetRef.current;
      pendingSwitchTargetRef.current = null;
      const nextSpan = findSpanByTextId(rootEl, pendingSwitch.textId);
      if (nextSpan) {
        activeOriginalTextRef.current = nextSpan.textContent ?? '';
        nextSpan.setAttribute('contenteditable', 'plaintext-only');
        activeSpanRef.current = nextSpan;
        nextSpan.focus({ preventScroll: true });
        if (shadow) placeCaretAtPoint(shadow, nextSpan, pendingSwitch.clientX, pendingSwitch.clientY);
      }
    }

    syncShadowCaretRef.current?.();
    onContentMountedRef.current?.();

    return () => {
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [parsed.annotatedHtml, rawHtml]);

  const resolveStaleDraft = (reedit: boolean) => {
    const stale = staleDraftRef.current;
    staleDraftRef.current = null;
    setStaleDraftNotice(null);
    if (!stale || (reedit && !editableRef.current)) return;
    const span = rootContainerRef.current ? findSpanByTextId(rootContainerRef.current, stale.textId) : null;
    if (!span) return;
    const freshText = stale.freshText ?? bindingsRef.current.find((b) => b.nodeId === stale.textId)?.decodedText ?? '';
    span.textContent = freshText;
    span.removeAttribute('data-beread-stale-draft');
    if (reedit) {
      activeOriginalTextRef.current = freshText;
      span.setAttribute('contenteditable', 'plaintext-only');
      activeSpanRef.current = span;
      span.focus({ preventScroll: true });
      restoreCaretOffsetsInSpan(span, freshText.length, freshText.length);
    } else {
      span.removeAttribute('contenteditable');
      if (activeSpanRef.current === span) {
        activeSpanRef.current = null;
        activeOriginalTextRef.current = null;
      }
      span.blur();
    }
    syncShadowCaretRef.current?.();
  };

  const resetRawDraft = (nextRaw: string, nextShowRaw?: boolean) => {
    isRawComposingRef.current = false;
    setRawDraft(nextRaw);
    rawDraftBaseRef.current = nextRaw;
    setIsRawDraftStale(false);
    if (nextShowRaw !== undefined) setShowRaw(nextShowRaw);
  };

  const handleSaveRaw = async () => {
    if (isSavingRaw) return;
    isRawComposingRef.current = false;
    if (isRawDraftStale) {
      reportExternalWriteConflict();
      return;
    }
    if (rawDraft === rawDraftBaseRef.current) {
      setShowRaw(false);
      return;
    }
    const { fileStartByte: curStartByte, fileEndByte: curEndByte, startLine: curStartLine, endLine: curEndLine } =
      sliceOffsetsRef.current;
    pendingOwnRawHtmlsRef.current.push(rawDraft);
    setIsSavingRaw(true);
    try {
      const result = await onCommitRef.current(
        {
          filePath: filePathRef.current,
          startByte: curStartByte,
          endByte: curEndByte,
          expectedOldUtf8: rawDraftBaseRef.current,
          newUtf8: rawDraft,
        },
        `Edit raw HTML block (L${curStartLine}-L${curEndLine})`
      );
      if (result === false) {
        removeLastPendingRawHtml(pendingOwnRawHtmlsRef.current, rawDraft);
        return;
      }
      rawDraftBaseRef.current = rawDraft;
      setShowRaw(false);
    } catch {
      removeLastPendingRawHtml(pendingOwnRawHtmlsRef.current, rawDraft);
    } finally {
      setIsSavingRaw(false);
    }
  };

  const captureFocusedNodeText = (): string | null => {
    const activeText = activeSpanRef.current?.textContent?.trim();
    if (activeText) return activeText;
    const shadow = shadowRef.current;
    if (!shadow) return null;
    const shadowWithSel = shadow as ShadowRoot & { getSelection?: () => Selection | null };
    const sel =
      typeof shadowWithSel.getSelection === 'function'
        ? shadowWithSel.getSelection()
        : typeof window !== 'undefined'
          ? window.getSelection()
          : null;
    if (sel && !sel.isCollapsed) {
      const selText = sel.toString().trim();
      const inShadow = (node: Node | null) =>
        Boolean(node && (shadow.contains(node) || hostRef.current?.contains(node)));
      if (selText && (inShadow(sel.anchorNode) || inShadow(sel.focusNode))) return selText;
    }
    return shadow.activeElement instanceof HTMLElement ? shadow.activeElement.textContent?.trim() || null : null;
  };

  return (
    <div
      className="beread-html-block"
      data-block-id={slice.blockId}
      data-start-line={slice.startLine}
      data-end-line={slice.endLine}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && staleDraftNotice) {
          e.preventDefault();
          e.stopPropagation();
          resolveStaleDraft(false);
        }
      }}
    >
      <div className={`beread-html-toolbar${editable && showRaw ? ' is-visible' : ''}`}>
        <button
          type="button"
          className="beread-html-toolbar-btn"
          onPointerDown={() => {
            capturedFocusedTextRef.current = captureFocusedNodeText();
          }}
          onClick={() => {
            const focusedNodeText = capturedFocusedTextRef.current ?? captureFocusedNodeText();
            capturedFocusedTextRef.current = null;
            onAskAiRef.current(slice, focusedNodeText);
          }}
        >
          问 AI
        </button>
        {editable && (
          <button
            type="button"
            className={`beread-html-toolbar-btn${showRaw ? ' is-active' : ''}`}
            onClick={() => resetRawDraft(slice.rawHtml, !showRaw)}
          >
            编辑 HTML
          </button>
        )}
      </div>

      <div
        ref={hostRef}
        className="beread-html-shadow-host"
        data-editable={editable ? 'true' : 'false'}
        style={{ contain: 'layout', ['--beread-html-est-h' as string]: `${estimatedHeight}px` }}
      />

      {staleDraftNotice && (
        <div className="beread-html-conflict-banner" role="alert" style={{ ...CONFLICT_BANNER_STYLE, marginTop: 8 }}>
          <span>
            外部已更新此 HTML 块，草稿未自动覆盖新内容
            {staleDraftNotice.orphaned || !editable ? `（已保留草稿：${staleDraftNotice.draftText}）` : ''}
          </span>
          <span style={{ display: 'inline-flex', gap: 6 }}>
            <button type="button" className="beread-html-raw-btn is-cancel" onClick={() => resolveStaleDraft(false)}>
              放弃草稿 (Esc)
            </button>
            {editable && !staleDraftNotice.orphaned && (
              <button type="button" className="beread-html-raw-btn is-save" onClick={() => resolveStaleDraft(true)}>
                基于新内容重编
              </button>
            )}
          </span>
        </div>
      )}

      {editable && showRaw && (
        <div className="beread-html-raw-editor">
          {isRawDraftStale && (
            <div className="beread-html-conflict-banner" role="alert" style={{ ...CONFLICT_BANNER_STYLE, marginBottom: 8 }}>
              <span>外部已更新此 HTML 块，已保留你的草稿；请先放弃或基于新内容重编</span>
              <button
                type="button"
                className="beread-html-raw-btn is-cancel"
                onClick={() => resetRawDraft(sliceRawHtmlRef.current)}
              >
                加载最新内容重编
              </button>
            </div>
          )}
          <textarea
            className="beread-html-raw-textarea"
            value={rawDraft}
            onChange={(e) => setRawDraft(e.target.value)}
            onCompositionStart={() => {
              isRawComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isRawComposingRef.current = false;
              lastRawCompositionEndTsRef.current = Date.now();
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || isRawComposingRef.current || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                resetRawDraft(slice.rawHtml, false);
                onExitBlockRef.current?.('escape');
                return;
              }
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                if (
                  lastRawCompositionEndTsRef.current > 0 &&
                  Date.now() - lastRawCompositionEndTsRef.current < IME_POST_COMPOSITION_GUARD_MS
                ) {
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                void handleSaveRaw();
              }
            }}
            rows={Math.min(18, Math.max(5, rawDraft.split('\n').length + 1))}
          />
          <div className="beread-html-raw-actions">
            <button
              type="button"
              className="beread-html-raw-btn is-cancel"
              disabled={isSavingRaw}
              onClick={() => resetRawDraft(slice.rawHtml, false)}
            >
              取消
            </button>
            <button
              type="button"
              className="beread-html-raw-btn is-save"
              disabled={isSavingRaw}
              onClick={() => void handleSaveRaw()}
            >
              {isSavingRaw ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export const HtmlBlockElement = React.memo(HtmlBlockElementInner, areHtmlBlockPropsEqual);
HtmlBlockElement.displayName = 'HtmlBlockElement';

export default HtmlBlockElement;
