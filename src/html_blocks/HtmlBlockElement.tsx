import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  EditableCheckboxBinding,
  EditableTextBinding,
  HtmlBlockSlice,
  SurgicalPatchRequest,
} from '../types';
import { parseHtmlBlockBindings } from './astParser';
import { utf8ByteLength } from './offsetMapper';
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
  onAskAiForBlock: (
    slice: HtmlBlockSlice,
    focusedNodeText?: string | null
  ) => void;
  onOpenRawBlock?: (slice: HtmlBlockSlice) => void;
  onOpenLink?: (href: string) => void;
  onExitBlock?: (direction: 'before' | 'after' | 'escape') => void;
}

const IME_POST_COMPOSITION_GUARD_MS = 100;

/**
 * Computes the minimal toggled opening tag for a checkbox `<input>` without
 * altering unrelated attributes, formatting, or surrounding whitespace.
 */
export function toggleCheckboxOpenTag(
  rawOpenTag: string,
  nextChecked: boolean
): string {
  const tagHeaderMatch = rawOpenTag.match(/^<\s*[a-zA-Z][^\s/>]*/);
  if (!tagHeaderMatch) {
    return rawOpenTag;
  }

  let cursor = tagHeaderMatch[0].length;
  let checkedStart = -1;
  let checkedEnd = -1;
  let afterQuotedValue = false;

  while (cursor < rawOpenTag.length) {
    const rest = rawOpenTag.slice(cursor);
    const attrMatch: RegExpMatchArray | null = afterQuotedValue
      ? rest.match(
          /^(\s*)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/
        )
      : rest.match(
          /^(\s+)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/
        );
    if (!attrMatch) {
      break;
    }
    const attrName = attrMatch[2].toLowerCase();
    const matchEnd = cursor + attrMatch[0].length;
    if (attrName === 'checked') {
      checkedStart = cursor;
      checkedEnd = matchEnd;
      break;
    }
    const matchedFull: string = attrMatch[0];
    afterQuotedValue = matchedFull.endsWith('"') || matchedFull.endsWith("'");
    cursor = matchEnd;
  }

  if (nextChecked) {
    if (checkedStart !== -1) {
      return rawOpenTag;
    }
    if (rawOpenTag.endsWith('/>')) {
      const before = rawOpenTag.slice(0, -2);
      return /\s$/.test(before) ? `${before}checked />` : `${before} checked/>`;
    }
    if (rawOpenTag.endsWith('>')) {
      const before = rawOpenTag.slice(0, -1);
      return /\s$/.test(before) ? `${before}checked>` : `${before} checked>`;
    }
    return rawOpenTag;
  }

  if (checkedStart === -1) {
    return rawOpenTag;
  }
  return rawOpenTag.slice(0, checkedStart) + rawOpenTag.slice(checkedEnd);
}

function shiftCheckboxBindingsAfterPatch(
  checkboxBindings: EditableCheckboxBinding[],
  afterByte: number,
  deltaBytes: number
): EditableCheckboxBinding[] {
  if (deltaBytes === 0) {
    return checkboxBindings.map((cb) => ({ ...cb }));
  }

  return checkboxBindings.map((cb) => {
    if (cb.tagStartByte > afterByte) {
      return {
        ...cb,
        tagStartByte: cb.tagStartByte + deltaBytes,
        tagEndByte: cb.tagEndByte + deltaBytes,
      };
    }
    return { ...cb };
  });
}

export const SHADOW_OBSIDIAN_BRIDGE_CSS = `
:host {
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
:host([data-theme='dark']) {
  --background-primary: #17181b;
  --background-secondary: var(--beread-bg-elevated, #27292e);
  --background-modifier-border: var(--beread-border-subtle, rgba(255, 255, 255, 0.1));
  --text-normal: var(--beread-text-primary, #e4e5e7);
  --text-muted: var(--beread-text-secondary, #989a9e);
  --text-faint: var(--beread-text-tertiary, #84868b);
  --text-accent: var(--beread-accent, var(--beread-doc-link, #6cb0f8));
  --interactive-accent: var(--beread-accent, var(--beread-accent-primary, #5296ff));
}
@media (prefers-color-scheme: dark) {
  :host(:not([data-color-mode='light']):not([data-theme='light'])) {
    --background-primary: #17181b;
    --background-secondary: var(--beread-bg-elevated, #27292e);
    --background-modifier-border: var(--beread-border-subtle, rgba(255, 255, 255, 0.1));
    --text-normal: var(--beread-text-primary, #e4e5e7);
    --text-muted: var(--beread-text-secondary, #989a9e);
    --text-faint: var(--beread-text-tertiary, #84868b);
    --text-accent: var(--beread-accent, var(--beread-doc-link, #6cb0f8));
    --interactive-accent: var(--beread-accent, var(--beread-accent-primary, #5296ff));
  }
}
`;

const SHADOW_EDIT_CSS = `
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
}
`;

const sharedBridgeStyleSheets = new Map<string, CSSStyleSheet>();
let sharedObsidianBridgeStyleSheet: CSSStyleSheet | null = null;
let sharedEditStyleSheet: CSSStyleSheet | null = null;

function canUseAdoptedStyleSheets(shadow: ShadowRoot): boolean {
  return (
    typeof Document !== 'undefined' &&
    'adoptedStyleSheets' in Document.prototype &&
    typeof CSSStyleSheet !== 'undefined' &&
    typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
    'adoptedStyleSheets' in shadow
  );
}

function getSharedObsidianBridgeStyleSheet(): CSSStyleSheet {
  if (!sharedObsidianBridgeStyleSheet) {
    sharedObsidianBridgeStyleSheet = new CSSStyleSheet();
    sharedObsidianBridgeStyleSheet.replaceSync(SHADOW_OBSIDIAN_BRIDGE_CSS);
  }
  return sharedObsidianBridgeStyleSheet;
}

function getSharedBridgeStyleSheet(cssText: string): CSSStyleSheet {
  let sheet = sharedBridgeStyleSheets.get(cssText);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    sharedBridgeStyleSheets.set(cssText, sheet);
  }
  return sheet;
}

function getSharedEditStyleSheet(): CSSStyleSheet {
  if (!sharedEditStyleSheet) {
    sharedEditStyleSheet = new CSSStyleSheet();
    sharedEditStyleSheet.replaceSync(SHADOW_EDIT_CSS);
  }
  return sharedEditStyleSheet;
}

type ShadowColorMode = 'light' | 'dark';

const activeColorModeHosts = new Set<HTMLElement>();
let docColorModeObserver: MutationObserver | null = null;
let docColorModeMediaQuery: MediaQueryList | null = null;
let docColorModeMediaHandler: (() => void) | null = null;

function resolveHostColorMode(): ShadowColorMode {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    const modeAttr = root.getAttribute('data-color-mode');
    if (modeAttr === 'dark' || modeAttr === 'light') {
      return modeAttr;
    }
    const themeAttr = root.getAttribute('data-theme');
    if (themeAttr === 'dark' || themeAttr === 'light') {
      return themeAttr;
    }
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark';
  }
  return 'light';
}

function syncAllHostColorModes(): void {
  const mode = resolveHostColorMode();
  for (const host of activeColorModeHosts) {
    if (host.getAttribute('data-color-mode') !== mode) {
      host.setAttribute('data-color-mode', mode);
    }
  }
}

function registerHostForColorModeSync(host: HTMLElement): () => void {
  host.setAttribute('data-color-mode', resolveHostColorMode());
  activeColorModeHosts.add(host);

  if (
    !docColorModeObserver &&
    typeof document !== 'undefined' &&
    typeof MutationObserver !== 'undefined'
  ) {
    docColorModeObserver = new MutationObserver(syncAllHostColorModes);
    docColorModeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-mode', 'data-theme'],
    });
  }

  if (
    !docColorModeMediaQuery &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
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
        docColorModeMediaQuery.removeEventListener(
          'change',
          docColorModeMediaHandler
        );
      }
      docColorModeMediaQuery = null;
      docColorModeMediaHandler = null;
    }
  };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const VOID_OR_REPLACED_TAGS = new Set([
  'AREA',
  'AUDIO',
  'BR',
  'CANVAS',
  'COL',
  'EMBED',
  'HR',
  'IFRAME',
  'IMG',
  'INPUT',
  'LINK',
  'META',
  'PARAM',
  'SELECT',
  'SOURCE',
  'TEXTAREA',
  'TRACK',
  'VIDEO',
  'WBR',
]);
const BORDER_STYLE_KEYWORDS = new Set([
  'none',
  'hidden',
  'dotted',
  'dashed',
  'solid',
  'double',
  'groove',
  'ridge',
  'inset',
  'outset',
]);

interface InlineDecl {
  value: string;
  important: boolean;
}

function parseInlineStyleDeclarations(
  styleAttr: string | null
): Map<string, InlineDecl> {
  const map = new Map<string, InlineDecl>();
  if (!styleAttr) {
    return map;
  }

  const declarations: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < styleAttr.length; i++) {
    const ch = styleAttr[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (ch === ';' && parenDepth === 0) {
      declarations.push(styleAttr.slice(start, i));
      start = i + 1;
    }
  }
  if (start < styleAttr.length) {
    declarations.push(styleAttr.slice(start));
  }

  for (const decl of declarations) {
    const colonIdx = decl.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    let val = decl.slice(colonIdx + 1).trim();
    if (!prop || !val) {
      continue;
    }
    let important = false;
    const importantMatch = val.match(/\s*!important\s*$/i);
    if (importantMatch) {
      important = true;
      val = val.slice(0, val.length - importantMatch[0].length).trim();
    }
    if (val) {
      map.set(prop, { value: val, important });
    }
  }

  return map;
}

function splitCssTokens(value: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (start === -1) start = i;
      quote = ch;
    } else if (ch === '(') {
      if (start === -1) start = i;
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
    } else if (/\s/.test(ch) && parenDepth === 0) {
      if (start !== -1) {
        tokens.push(value.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    tokens.push(value.slice(start));
  }
  return tokens;
}

function parsePxValue(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '0') {
    return 0;
  }
  const match = trimmed.match(/^([0-9]*\.?[0-9]+)px$/);
  if (!match) {
    return null;
  }
  const num = parseFloat(match[1]);
  return Number.isFinite(num) ? num : null;
}

function parseBorderWidthPx(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'thin') return 1;
  if (trimmed === 'medium') return 3;
  if (trimmed === 'thick') return 5;
  return parsePxValue(trimmed);
}

function parseBorderShorthand(raw: string | undefined): {
  width: number | null;
  style: string | null;
  color: string | null;
} {
  if (!raw) {
    return { width: null, style: null, color: null };
  }
  const tokens = splitCssTokens(raw);
  let width: number | null = null;
  let style: string | null = null;
  const colorTokens: string[] = [];

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (style === null && BORDER_STYLE_KEYWORDS.has(lower)) {
      style = lower;
      continue;
    }
    if (width === null) {
      const parsedW = parseBorderWidthPx(token);
      if (parsedW !== null) {
        width = parsedW;
        continue;
      }
    }
    colorTokens.push(token);
  }

  return {
    width,
    style,
    color: colorTokens.length > 0 ? colorTokens.join(' ') : null,
  };
}

function expandFourSideTokens(
  raw: string | undefined
): [string, string, string, string] | null {
  if (!raw) {
    return null;
  }
  const tokens = splitCssTokens(raw);
  if (tokens.length === 1) {
    return [tokens[0], tokens[0], tokens[0], tokens[0]];
  }
  if (tokens.length === 2) {
    return [tokens[0], tokens[1], tokens[0], tokens[1]];
  }
  if (tokens.length === 3) {
    return [tokens[0], tokens[1], tokens[2], tokens[1]];
  }
  if (tokens.length === 4) {
    return [tokens[0], tokens[1], tokens[2], tokens[3]];
  }
  return null;
}

function isRadiusTokenCircular(token: string, minDim: number): boolean {
  const trimmed = token.trim().toLowerCase();
  if (!trimmed) {
    return false;
  }
  const pctMatch = trimmed.match(/^([0-9]*\.?[0-9]+)%$/);
  if (pctMatch) {
    return parseFloat(pctMatch[1]) >= 50;
  }
  const pxMatch = trimmed.match(/^([0-9]*\.?[0-9]+)px$/);
  if (pxMatch) {
    return parseFloat(pxMatch[1]) >= minDim / 2 - 0.01;
  }
  return false;
}

function isRadiusShorthandCircular(raw: string, minDim: number): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  const slashParts = trimmed.split('/');
  if (slashParts.length > 2) {
    return false;
  }
  for (const part of slashParts) {
    const tokens = splitCssTokens(part.trim());
    if (tokens.length === 0 || tokens.length > 4) {
      return false;
    }
    if (!tokens.every((t) => isRadiusTokenCircular(t, minDim))) {
      return false;
    }
  }
  return true;
}

function expandBorderRadiusCorners(
  raw: string
): [string, string, string, string] | null {
  const slashParts = raw.split('/');
  if (slashParts.length > 2) {
    return null;
  }
  const horiz = expandFourSideTokens(slashParts[0].trim());
  if (!horiz) {
    return null;
  }
  if (slashParts.length === 1) {
    return horiz;
  }
  const vert = expandFourSideTokens(slashParts[1].trim());
  if (!vert) {
    return null;
  }
  return [
    `${horiz[0]} ${vert[0]}`,
    `${horiz[1]} ${vert[1]}`,
    `${horiz[2]} ${vert[2]}`,
    `${horiz[3]} ${vert[3]}`,
  ];
}

function isCircularBorderRadius(
  el: HTMLElement,
  inlineMap: Map<string, InlineDecl>,
  computed: CSSStyleDeclaration | null,
  minDim: number
): boolean {
  const cCorners = [
    computed?.borderTopLeftRadius?.trim() ?? '',
    computed?.borderTopRightRadius?.trim() ?? '',
    computed?.borderBottomRightRadius?.trim() ?? '',
    computed?.borderBottomLeftRadius?.trim() ?? '',
  ];
  if (cCorners.every((v) => v.length > 0)) {
    return cCorners.every((v) => isRadiusShorthandCircular(v, minDim));
  }

  let corners: [string | null, string | null, string | null, string | null] = [
    null,
    null,
    null,
    null,
  ];
  const shorthandRaw =
    inlineMap.get('border-radius')?.value ||
    el.style.borderRadius ||
    computed?.borderRadius ||
    '';
  if (shorthandRaw) {
    const expanded = expandBorderRadiusCorners(shorthandRaw);
    if (expanded) {
      corners = [expanded[0], expanded[1], expanded[2], expanded[3]];
    }
  }

  const cornerProps = [
    'border-top-left-radius',
    'border-top-right-radius',
    'border-bottom-right-radius',
    'border-bottom-left-radius',
  ] as const;
  for (let i = 0; i < 4; i++) {
    const inlineCorner = inlineMap.get(cornerProps[i])?.value;
    if (inlineCorner) {
      corners[i] = inlineCorner;
    } else if (cCorners[i]) {
      corners[i] = cCorners[i];
    }
  }

  return corners.every(
    (val) => val !== null && isRadiusShorthandCircular(val, minDim)
  );
}

function resolvePaddingSides(
  inlineMap: Map<string, InlineDecl>,
  computed: CSSStyleDeclaration | null
): [number, number, number, number] {
  const sides: [number, number, number, number] = [0, 0, 0, 0];
  const shorthand = expandFourSideTokens(inlineMap.get('padding')?.value);
  if (shorthand) {
    for (let i = 0; i < 4; i++) {
      sides[i] = parsePxValue(shorthand[i]) ?? 0;
    }
  }
  const propNames = [
    'padding-top',
    'padding-right',
    'padding-bottom',
    'padding-left',
  ] as const;
  const computedVals = [
    computed?.paddingTop,
    computed?.paddingRight,
    computed?.paddingBottom,
    computed?.paddingLeft,
  ];
  for (let i = 0; i < 4; i++) {
    const inlineVal = parsePxValue(inlineMap.get(propNames[i])?.value);
    if (inlineVal !== null) {
      sides[i] = inlineVal;
    } else {
      const compVal = parsePxValue(computedVals[i]);
      if (compVal !== null) {
        sides[i] = compVal;
      }
    }
  }
  return sides;
}

/**
 * Upgrades small circular CSS `dashed` borders (e.g. 8px timeline start/end
 * markers that WebKit renders with uneven/merged dashes) to a crisp, evenly
 * spaced Shadow DOM SVG `<circle>` overlay without modifying raw document HTML
 * or byte offsets. Idempotent via `data-beread-dashed-ring="1"`.
 */
export function upgradeSmallCircularDashedBorders(rootEl: HTMLElement): void {
  const win = rootEl.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const candidates = rootEl.querySelectorAll('*');
  const sideNames = ['top', 'right', 'bottom', 'left'] as const;

  for (let idx = 0; idx < candidates.length; idx++) {
    const node = candidates[idx];
    if (!(node instanceof HTMLElement)) {
      continue;
    }
    if (VOID_OR_REPLACED_TAGS.has(node.tagName)) {
      continue;
    }
    if (
      node.dataset.bereadDashedRing === '1' ||
      Array.from(node.children).some(
        (child) => child.getAttribute('data-beread-dashed-ring-svg') === '1'
      )
    ) {
      continue;
    }

    const inlineMap = parseInlineStyleDeclarations(node.getAttribute('style'));
    const computed = win ? win.getComputedStyle(node) : null;

    // 1. Check uniform `dashed` border style across all 4 sides
    const cStyles = [
      (computed?.borderTopStyle ?? '').trim().toLowerCase(),
      (computed?.borderRightStyle ?? '').trim().toLowerCase(),
      (computed?.borderBottomStyle ?? '').trim().toLowerCase(),
      (computed?.borderLeftStyle ?? '').trim().toLowerCase(),
    ];

    const borderShorthand = parseBorderShorthand(inlineMap.get('border')?.value);
    const iStyles: [string | null, string | null, string | null, string | null] =
      [
        borderShorthand.style,
        borderShorthand.style,
        borderShorthand.style,
        borderShorthand.style,
      ];
    const expandedStyles = expandFourSideTokens(
      inlineMap.get('border-style')?.value
    );
    if (expandedStyles) {
      for (let i = 0; i < 4; i++) {
        iStyles[i] = expandedStyles[i].toLowerCase();
      }
    }
    for (let i = 0; i < 4; i++) {
      const sideShort = parseBorderShorthand(
        inlineMap.get(`border-${sideNames[i]}`)?.value
      );
      if (sideShort.style !== null) {
        iStyles[i] = sideShort.style;
      }
      const sideStyle = inlineMap.get(`border-${sideNames[i]}-style`)?.value;
      if (sideStyle) {
        iStyles[i] = sideStyle.trim().toLowerCase();
      }
    }

    const allComputedStylesPresent = cStyles.every((s) => s.length > 0);
    const isUniformDashed = allComputedStylesPresent
      ? cStyles.every((s) => s === 'dashed')
      : iStyles.every((s) => s === 'dashed') &&
        cStyles.every((s) => s === '' || s === 'dashed');
    if (!isUniformDashed) {
      continue;
    }

    // 2. Check uniform border width > 0
    const cWidths = [
      parsePxValue(computed?.borderTopWidth),
      parsePxValue(computed?.borderRightWidth),
      parsePxValue(computed?.borderBottomWidth),
      parsePxValue(computed?.borderLeftWidth),
    ];
    const iWidths: [number | null, number | null, number | null, number | null] =
      [
        borderShorthand.width,
        borderShorthand.width,
        borderShorthand.width,
        borderShorthand.width,
      ];
    const expandedWidths = expandFourSideTokens(
      inlineMap.get('border-width')?.value
    );
    if (expandedWidths) {
      for (let i = 0; i < 4; i++) {
        iWidths[i] = parseBorderWidthPx(expandedWidths[i]);
      }
    }
    for (let i = 0; i < 4; i++) {
      const sideShort = parseBorderShorthand(
        inlineMap.get(`border-${sideNames[i]}`)?.value
      );
      if (sideShort.width !== null) {
        iWidths[i] = sideShort.width;
      }
      const sideWidth = parseBorderWidthPx(
        inlineMap.get(`border-${sideNames[i]}-width`)?.value
      );
      if (sideWidth !== null) {
        iWidths[i] = sideWidth;
      }
    }

    let bw = 0;
    if (cWidths.every((w): w is number => w !== null && w > 0)) {
      const nums = cWidths as number[];
      if (Math.max(...nums) - Math.min(...nums) > 0.1) {
        continue;
      }
      bw = nums[0];
    } else if (iWidths.every((w): w is number => w !== null && w > 0)) {
      const nums = iWidths as number[];
      if (Math.max(...nums) - Math.min(...nums) > 0.1) {
        continue;
      }
      bw = nums[0];
    } else {
      continue;
    }

    // 3. Extract uniform border color (preserving inline `var(...)`)
    const cColors = [
      (computed?.borderTopColor ?? '').trim(),
      (computed?.borderRightColor ?? '').trim(),
      (computed?.borderBottomColor ?? '').trim(),
      (computed?.borderLeftColor ?? '').trim(),
    ];
    if (
      cColors.every((c) => c.length > 0) &&
      !cColors.every((c) => c.toLowerCase() === cColors[0].toLowerCase())
    ) {
      continue;
    }

    const iColors: [string | null, string | null, string | null, string | null] =
      [
        borderShorthand.color,
        borderShorthand.color,
        borderShorthand.color,
        borderShorthand.color,
      ];
    const expandedColors = expandFourSideTokens(
      inlineMap.get('border-color')?.value
    );
    if (expandedColors) {
      for (let i = 0; i < 4; i++) {
        iColors[i] = expandedColors[i];
      }
    }
    for (let i = 0; i < 4; i++) {
      const sideShort = parseBorderShorthand(
        inlineMap.get(`border-${sideNames[i]}`)?.value
      );
      if (sideShort.color !== null) {
        iColors[i] = sideShort.color;
      }
      const sideColor = inlineMap.get(`border-${sideNames[i]}-color`)?.value;
      if (sideColor) {
        iColors[i] = sideColor;
      }
    }

    let rawBorderColor: string | null = null;
    const anyInlineColor = iColors.some((c) => c !== null);
    if (anyInlineColor) {
      const firstInlineColor = iColors[0];
      if (
        !firstInlineColor ||
        !iColors.every(
          (c) =>
            c !== null && c.toLowerCase() === firstInlineColor.toLowerCase()
        )
      ) {
        continue;
      }
      rawBorderColor = firstInlineColor;
    } else {
      const styleBorderColor = node.style.borderColor?.trim();
      const singleStyleColor =
        styleBorderColor && splitCssTokens(styleBorderColor).length === 1
          ? styleBorderColor
          : '';
      rawBorderColor = singleStyleColor || cColors[0] || 'currentColor';
    }

    if (!rawBorderColor) {
      continue;
    }
    const normalizedColor = rawBorderColor
      .replace(/\s+/g, '')
      .toLowerCase();
    if (
      normalizedColor === 'transparent' ||
      normalizedColor === 'rgba(0,0,0,0)'
    ) {
      continue;
    }

    // 4. Resolve outer border-box dimensions (getBoundingClientRect with inline px fallback)
    const rect = node.getBoundingClientRect();
    let outerW = rect.width;
    let outerH = rect.height;

    if (!(outerW > 0 && outerH > 0)) {
      const cssW =
        parsePxValue(inlineMap.get('width')?.value) ??
        parsePxValue(node.style.width) ??
        parsePxValue(computed?.width);
      const cssH =
        parsePxValue(inlineMap.get('height')?.value) ??
        parsePxValue(node.style.height) ??
        parsePxValue(computed?.height);
      if (!(cssW !== null && cssW > 0 && cssH !== null && cssH > 0)) {
        continue;
      }
      const boxSizing = (
        inlineMap.get('box-sizing')?.value ||
        node.style.boxSizing ||
        computed?.boxSizing ||
        ''
      )
        .trim()
        .toLowerCase();
      if (boxSizing === 'content-box') {
        const [padT, padR, padB, padL] = resolvePaddingSides(
          inlineMap,
          computed
        );
        outerW = cssW + padL + padR + 2 * bw;
        outerH = cssH + padT + padB + 2 * bw;
      } else {
        outerW = cssW;
        outerH = cssH;
      }
    }

    if (!(outerW > 0 && outerH > 0 && Math.abs(outerW - outerH) <= 2)) {
      continue;
    }

    // 5. Verify circular border-radius and small centerline circumference
    const minDim = Math.min(outerW, outerH);
    if (!isCircularBorderRadius(node, inlineMap, computed, minDim)) {
      continue;
    }

    const outerSize = Number(((outerW + outerH) / 2).toFixed(3));
    const circumference = Math.PI * (outerSize - bw);
    if (!(circumference > 0 && circumference < 20 * bw)) {
      continue;
    }

    // 6. Apply idempotent SVG ring upgrade
    node.dataset.bereadDashedRing = '1';
    const computedPosition = (computed?.position ?? '').trim().toLowerCase();
    if (
      (!computedPosition || computedPosition === 'static') &&
      node.style.position === ''
    ) {
      node.style.position = 'relative';
    }

    const borderColorImportant =
      inlineMap.get('border-color')?.important ||
      inlineMap.get('border')?.important ||
      false;
    if (borderColorImportant) {
      node.style.setProperty('border-color', 'transparent', 'important');
    } else {
      node.style.borderColor = 'transparent';
    }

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
}

function areHtmlBlockPropsEqual(
  prev: HtmlBlockElementProps,
  next: HtmlBlockElementProps
): boolean {
  if (
    (prev.filePath ?? '') !== (next.filePath ?? '') ||
    prev.bridgeCss !== next.bridgeCss ||
    (prev.editable ?? true) !== (next.editable ?? true) ||
    prev.resolveAssetUrl !== next.resolveAssetUrl
  ) {
    return false;
  }

  if (prev.slice === next.slice) {
    return true;
  }

  return (
    prev.slice.blockId === next.slice.blockId &&
    prev.slice.rawHtml === next.slice.rawHtml &&
    prev.slice.fileStartByte === next.slice.fileStartByte &&
    prev.slice.fileEndByte === next.slice.fileEndByte &&
    prev.slice.startLine === next.slice.startLine &&
    prev.slice.endLine === next.slice.endLine &&
    prev.slice.isFencedRender === next.slice.isFencedRender
  );
}

function findCaretPositionByClientRects(
  span: HTMLElement,
  clientX: number,
  clientY: number
): { node: Text; offset: number } | null {
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let cur = walker.nextNode();
  while (cur) {
    if (cur.nodeType === Node.TEXT_NODE && (cur.nodeValue?.length ?? 0) > 0) {
      textNodes.push(cur as Text);
    }
    cur = walker.nextNode();
  }
  if (textNodes.length === 0) {
    return null;
  }

  const probeRange = document.createRange();
  const bestState: {
    current: { node: Text; offset: number; score: number } | null;
  } = { current: null };

  const probeChar = (
    textNode: Text,
    idx: number
  ): {
    rect: DOMRect;
    candidate: { node: Text; offset: number; score: number };
  } | null => {
    probeRange.setStart(textNode, idx);
    probeRange.setEnd(textNode, idx + 1);
    const rect = probeRange.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return null;
    }
    const dy =
      clientY >= rect.top && clientY <= rect.bottom
        ? 0
        : Math.min(Math.abs(clientY - rect.top), Math.abs(clientY - rect.bottom));
    const dx =
      clientX >= rect.left && clientX <= rect.right
        ? 0
        : Math.min(Math.abs(clientX - rect.left), Math.abs(clientX - rect.right));
    const score = dy * 10000 + dx;
    const midpoint = rect.left + rect.width / 2;
    return {
      rect,
      candidate: {
        node: textNode,
        offset: clientX < midpoint ? idx : idx + 1,
        score,
      },
    };
  };

  const consider = (candidate: {
    node: Text;
    offset: number;
    score: number;
  }) => {
    if (!bestState.current || candidate.score < bestState.current.score) {
      bestState.current = candidate;
    }
  };

  for (const textNode of textNodes) {
    const len = textNode.data.length;
    let lo = 0;
    let hi = len - 1;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let probed = probeChar(textNode, mid);
      let probeIdx = mid;

      if (!probed) {
        let found = false;
        for (let step = 1; mid - step >= lo || mid + step <= hi; step++) {
          if (mid + step <= hi) {
            const rightProbe = probeChar(textNode, mid + step);
            if (rightProbe) {
              probed = rightProbe;
              probeIdx = mid + step;
              found = true;
              break;
            }
          }
          if (mid - step >= lo) {
            const leftProbe = probeChar(textNode, mid - step);
            if (leftProbe) {
              probed = leftProbe;
              probeIdx = mid - step;
              found = true;
              break;
            }
          }
        }
        if (!found) {
          break;
        }
      }

      const { rect, candidate } = probed!;
      consider(candidate);
      if (candidate.score === 0) {
        return { node: candidate.node, offset: candidate.offset };
      }

      if (clientY < rect.top) {
        hi = probeIdx - 1;
      } else if (clientY > rect.bottom) {
        lo = probeIdx + 1;
      } else if (clientX < rect.left) {
        hi = probeIdx - 1;
      } else {
        lo = probeIdx + 1;
      }
    }

    for (const edgeIdx of [hi, lo]) {
      if (edgeIdx >= 0 && edgeIdx < len) {
        const edgeProbe = probeChar(textNode, edgeIdx);
        if (edgeProbe) {
          consider(edgeProbe.candidate);
          if (edgeProbe.candidate.score === 0) {
            return {
              node: edgeProbe.candidate.node,
              offset: edgeProbe.candidate.offset,
            };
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
    const shadowWithCaret = shadow as ShadowRoot & {
      caretPositionFromPoint?: (x: number, y: number) => {
        offsetNode: Node;
        offset: number;
      } | null;
    };
    const selection = window.getSelection();
    if (!selection) {
      return;
    }

    if (typeof shadowWithCaret.caretPositionFromPoint === 'function') {
      const pos = shadowWithCaret.caretPositionFromPoint(clientX, clientY);
      if (pos && span.contains(pos.offsetNode)) {
        const range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
        return;
      }
    }

    const hit = findCaretPositionByClientRects(span, clientX, clientY);
    if (hit) {
      const range = document.createRange();
      range.setStart(hit.node, hit.offset);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }

    const docWithCaret = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    if (typeof docWithCaret.caretRangeFromPoint === 'function') {
      const range = docWithCaret.caretRangeFromPoint(clientX, clientY);
      if (range && span.contains(range.startContainer)) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  } catch {
    // Fallback to browser default focus placement
  }
}

function findSpanByTextId(
  root: HTMLElement,
  textId: string
): HTMLElement | null {
  const spans = root.querySelectorAll<HTMLElement>('[data-beread-text-id]');
  for (let i = 0; i < spans.length; i++) {
    if (spans[i].dataset.bereadTextId === textId) {
      return spans[i];
    }
  }
  return null;
}

function resolveRangeInSpan(
  shadow: ShadowRoot | null,
  span: HTMLElement
): Range | null {
  const shadowWithSel = shadow as (ShadowRoot & {
    getSelection?: () => Selection | null;
  }) | null;
  if (typeof shadowWithSel?.getSelection === 'function') {
    const shadowSel = shadowWithSel.getSelection();
    if (shadowSel && shadowSel.rangeCount > 0) {
      const r = shadowSel.getRangeAt(0);
      if (span.contains(r.startContainer) && span.contains(r.endContainer)) {
        return r;
      }
    }
  }

  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel) {
    return null;
  }

  const selWithComposed = sel as Selection & {
    getComposedRanges?: (...args: unknown[]) => StaticRange[];
  };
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
    if (span.contains(r.startContainer) && span.contains(r.endContainer)) {
      return r;
    }
  }
  return null;
}

function getCaretOffsetsInSpan(
  shadow: ShadowRoot | null,
  span: HTMLElement
): { start: number; end: number } | null {
  try {
    const range = resolveRangeInSpan(shadow, span);
    if (!range) {
      return null;
    }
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

function isCaretAtSpanVisualBoundary(
  shadow: ShadowRoot | null,
  span: HTMLElement,
  edge: 'top' | 'bottom'
): boolean {
  const range = resolveRangeInSpan(shadow, span);
  if (range && !range.collapsed) {
    return false;
  }

  try {
    const contentRange = document.createRange();
    contentRange.selectNodeContents(span);
    const lineRects = Array.from(contentRange.getClientRects()).filter(
      (r) => r.height > 0
    );

    if (!range) {
      if (lineRects.length > 1) {
        let minTop = Infinity;
        let maxBottom = -Infinity;
        for (const r of lineRects) {
          if (r.top < minTop) minTop = r.top;
          if (r.bottom > maxBottom) maxBottom = r.bottom;
        }
        if (maxBottom - minTop > lineRects[0].height * 1.5) {
          return false;
        }
      }
      return true;
    }

    let caretRect: DOMRect | undefined =
      Array.from(range.getClientRects()).find((r) => r.height > 0) ??
      range.getBoundingClientRect();

    if (
      (!caretRect || (caretRect.height <= 0 && caretRect.top === 0)) &&
      range.startContainer.nodeType === Node.TEXT_NODE
    ) {
      const textNode = range.startContainer as Text;
      const len = textNode.data.length;
      if (len > 0) {
        const charProbe = document.createRange();
        if (range.startOffset < len) {
          charProbe.setStart(textNode, range.startOffset);
          charProbe.setEnd(textNode, range.startOffset + 1);
        } else {
          charProbe.setStart(textNode, range.startOffset - 1);
          charProbe.setEnd(textNode, range.startOffset);
        }
        caretRect =
          Array.from(charProbe.getClientRects()).find((r) => r.height > 0) ??
          charProbe.getBoundingClientRect();
      }
    }

    if (
      lineRects.length > 0 &&
      caretRect &&
      (caretRect.height > 0 || caretRect.top !== 0 || caretRect.bottom !== 0)
    ) {
      let minTop = Infinity;
      let maxBottom = -Infinity;
      for (const r of lineRects) {
        if (r.top < minTop) minTop = r.top;
        if (r.bottom > maxBottom) maxBottom = r.bottom;
      }
      const lineH = caretRect.height > 0 ? caretRect.height : lineRects[0].height;
      const tolerance = Math.max(6, lineH * 0.55);
      if (edge === 'top') {
        return caretRect.top <= minTop + tolerance;
      }
      return caretRect.bottom >= maxBottom - tolerance;
    }
  } catch {
    // Fall through to text/newline fallback when layout geometry is unavailable
  }

  const text = span.textContent ?? '';
  const caret = getCaretOffsetsInSpan(shadow, span);
  if (caret !== null && caret.start !== caret.end) {
    return false;
  }
  if (edge === 'top') {
    return caret === null || !text.slice(0, caret.start).includes('\n');
  }
  return caret === null || !text.slice(caret.end).includes('\n');
}

function restoreCaretOffsetsInSpan(
  span: HTMLElement,
  startOffset: number,
  endOffset: number
): void {
  try {
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!sel) {
      return;
    }
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let cur = walker.nextNode();
    while (cur) {
      textNodes.push(cur as Text);
      cur = walker.nextNode();
    }

    const range = document.createRange();
    if (textNodes.length === 0) {
      range.setStart(span, 0);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }

    const resolvePoint = (target: number): { node: Text; offset: number } => {
      let remaining = Math.max(0, target);
      for (let i = 0; i < textNodes.length; i++) {
        const node = textNodes[i];
        const len = node.data.length;
        if (remaining <= len || i === textNodes.length - 1) {
          return { node, offset: Math.min(remaining, len) };
        }
        remaining -= len;
      }
      const last = textNodes[textNodes.length - 1];
      return { node: last, offset: last.data.length };
    };

    const startPt = resolvePoint(startOffset);
    const endPt = resolvePoint(Math.max(startOffset, endOffset));
    range.setStart(startPt.node, startPt.offset);
    range.setEnd(endPt.node, endPt.offset);
    sel.removeAllRanges();
    sel.addRange(range);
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
  onOpenRawBlock,
  onOpenLink,
  onExitBlock,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);
  const rootContainerRef = useRef<HTMLDivElement | null>(null);
  const styleElRef = useRef<HTMLStyleElement | null>(null);

  const [showRaw, setShowRaw] = useState(false);
  const [rawDraft, setRawDraft] = useState(slice.rawHtml);
  const [isSavingRaw, setIsSavingRaw] = useState(false);

  const {
    blockId,
    rawHtml,
    fileStartByte,
    fileEndByte,
    startLine,
    endLine,
    isFencedRender,
  } = slice;

  const sliceOffsetsRef = useRef({
    fileStartByte,
    fileEndByte,
    startLine,
    endLine,
  });
  sliceOffsetsRef.current = {
    fileStartByte,
    fileEndByte,
    startLine,
    endLine,
  };

  // Parse with block-relative offsets so upstream edits that only shift
  // fileStartByte/fileEndByte/startLine/endLine never re-run parse5/DOMPurify
  // or replace Shadow DOM innerHTML.
  const parsed = useMemo(
    () =>
      parseHtmlBlockBindings(
        {
          blockId,
          rawHtml,
          fileStartByte: 0,
          fileEndByte: utf8ByteLength(rawHtml),
          startLine: 1,
          endLine: 1,
          isFencedRender,
        },
        { resolveAssetUrl }
      ),
    [blockId, rawHtml, isFencedRender, resolveAssetUrl]
  );
  const bindingsRef = useRef<EditableTextBinding[]>(parsed.bindings);
  const checkboxBindingsRef = useRef<EditableCheckboxBinding[]>(
    parsed.checkboxBindings
  );
  const activeSpanRef = useRef<HTMLElement | null>(null);
  const activeOriginalTextRef = useRef<string | null>(null);
  const commitSpanRef = useRef<((span: HTMLElement) => void) | null>(null);
  const pendingSwitchTargetRef = useRef<{
    textId: string;
    clientX: number;
    clientY: number;
  } | null>(null);
  const capturedFocusedTextRef = useRef<string | null>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndTsRef = useRef(0);
  const isRawComposingRef = useRef(false);
  const lastRawCompositionEndTsRef = useRef(0);
  const filePathRef = useRef(filePath);
  const sliceRawHtmlRef = useRef(rawHtml);
  const onCommitRef = useRef(onCommitTextEdit);
  const onAskAiRef = useRef(onAskAiForBlock);
  const onOpenRawRef = useRef(onOpenRawBlock);
  const onOpenLinkRef = useRef(onOpenLink);
  const onExitBlockRef = useRef(onExitBlock);
  const editableRef = useRef(editable);

  filePathRef.current = filePath;
  sliceRawHtmlRef.current = rawHtml;
  onCommitRef.current = onCommitTextEdit;
  onAskAiRef.current = onAskAiForBlock;
  onOpenRawRef.current = onOpenRawBlock;
  onOpenLinkRef.current = onOpenLink;
  onExitBlockRef.current = onExitBlock;
  editableRef.current = editable;

  useEffect(() => {
    setRawDraft(slice.rawHtml);
  }, [slice.rawHtml]);

  useEffect(() => {
    if (!editable) {
      isRawComposingRef.current = false;
      pendingSwitchTargetRef.current = null;
      setShowRaw(false);
      const activeSpan = activeSpanRef.current;
      if (activeSpan) {
        isComposingRef.current = false;
        commitSpanRef.current?.(activeSpan);
        activeSpan.blur();
        activeSpan.removeAttribute('contenteditable');
        activeSpanRef.current = null;
        activeOriginalTextRef.current = null;
      }
    }
  }, [editable]);

  useEffect(() => {
    bindingsRef.current = parsed.bindings;
    checkboxBindingsRef.current = parsed.checkboxBindings;
  }, [parsed]);

  // Mount Shadow DOM once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    shadowRef.current = shadow;
    const cleanupColorModeSync = registerHostForColorModeSync(host);

    styleElRef.current = shadow.querySelector(
      'style[data-beread-host-tokens]'
    ) as HTMLStyleElement | null;

    let rootEl = shadow.querySelector(
      'div.beread-html-root'
    ) as HTMLDivElement | null;
    if (!rootEl) {
      rootEl = document.createElement('div');
      rootEl.className = 'beread-html-root';
      shadow.appendChild(rootEl);
    }
    rootContainerRef.current = rootEl;

    const cancelSpan = (span: HTMLElement) => {
      const originalText =
        activeSpanRef.current === span ? activeOriginalTextRef.current : null;
      if (activeSpanRef.current === span) {
        activeSpanRef.current = null;
        activeOriginalTextRef.current = null;
      }
      if (originalText !== null) {
        span.textContent = originalText;
      } else {
        const textId = span.dataset.bereadTextId;
        const binding = textId
          ? bindingsRef.current.find((b) => b.nodeId === textId)
          : undefined;
        if (binding) {
          span.textContent = binding.decodedText;
        }
      }
      span.removeAttribute('contenteditable');
    };

    const commitSpan = (span: HTMLElement) => {
      const textId = span.dataset.bereadTextId;
      const enteredOriginalText =
        activeSpanRef.current === span ? activeOriginalTextRef.current : null;
      if (activeSpanRef.current === span) {
        activeSpanRef.current = null;
        activeOriginalTextRef.current = null;
      }
      span.removeAttribute('contenteditable');
      if (!textId) {
        return;
      }

      const bindingIndex = bindingsRef.current.findIndex(
        (b) => b.nodeId === textId
      );
      if (bindingIndex === -1) {
        return;
      }
      const binding = bindingsRef.current[bindingIndex];
      const nextDecoded = span.textContent ?? '';
      if (nextDecoded === binding.decodedText) {
        return;
      }

      const useCrlf =
        binding.rawText.includes('\r\n') ||
        sliceRawHtmlRef.current.includes('\r\n');
      const nextRaw = escapeMinimalHtmlText(
        normalizeLineEndingsForHtmlText(nextDecoded, useCrlf)
      );
      if (nextRaw === binding.rawText) {
        return;
      }

      const baseByte = sliceOffsetsRef.current.fileStartByte;
      const patch: SurgicalPatchRequest = {
        filePath: filePathRef.current,
        startByte: baseByte + binding.fileStartByte,
        endByte: baseByte + binding.fileEndByte,
        expectedOldUtf8: binding.rawText,
        newUtf8: nextRaw,
      };

      const prevBindings = bindingsRef.current;
      const prevCheckboxBindings = checkboxBindingsRef.current;
      const prevOffsets = sliceOffsetsRef.current;
      const rollbackText = enteredOriginalText ?? binding.decodedText;

      const deltaBytes =
        utf8ByteLength(nextRaw) - (binding.fileEndByte - binding.fileStartByte);

      const shifted = shiftBindingsAfterPatch(
        bindingsRef.current,
        binding.fileStartByte,
        deltaBytes
      );
      shifted[bindingIndex] = {
        ...binding,
        fileEndByte: binding.fileEndByte + deltaBytes,
        rawText: nextRaw,
        decodedText: nextDecoded,
      };
      bindingsRef.current = shifted;
      checkboxBindingsRef.current = shiftCheckboxBindingsAfterPatch(
        checkboxBindingsRef.current,
        binding.fileStartByte,
        deltaBytes
      );
      sliceOffsetsRef.current = {
        ...prevOffsets,
        fileEndByte: prevOffsets.fileEndByte + deltaBytes,
      };

      const rollback = () => {
        if (bindingsRef.current === shifted) {
          bindingsRef.current = prevBindings;
          checkboxBindingsRef.current = prevCheckboxBindings;
          sliceOffsetsRef.current = prevOffsets;
        }
        if (rootContainerRef.current?.contains(span)) {
          span.textContent = rollbackText;
          if (activeSpanRef.current === span) {
            activeOriginalTextRef.current = rollbackText;
          }
        }
      };

      const commitResult = onCommitRef.current(
        patch,
        `Edit ${binding.tagName} text`
      );
      if (commitResult === false) {
        rollback();
      } else if (
        commitResult &&
        typeof (commitResult as PromiseLike<boolean | void>).then === 'function'
      ) {
        Promise.resolve(commitResult)
          .then((res) => {
            if (res === false) {
              rollback();
            }
          })
          .catch(rollback);
      }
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
      if (!(target instanceof HTMLInputElement)) {
        return;
      }
      const checkboxId = target.dataset.bereadCheckboxId;
      if (!checkboxId) {
        return;
      }

      const cbIndex = checkboxBindingsRef.current.findIndex(
        (cb) => cb.checkboxId === checkboxId
      );
      if (cbIndex === -1) {
        return;
      }

      const binding = checkboxBindingsRef.current[cbIndex];
      const nextChecked = target.checked;
      const nextOpenTag = toggleCheckboxOpenTag(binding.rawOpenTag, nextChecked);
      if (nextOpenTag === binding.rawOpenTag) {
        return;
      }

      const baseByte = sliceOffsetsRef.current.fileStartByte;
      const patch: SurgicalPatchRequest = {
        filePath: filePathRef.current,
        startByte: baseByte + binding.tagStartByte,
        endByte: baseByte + binding.tagEndByte,
        expectedOldUtf8: binding.rawOpenTag,
        newUtf8: nextOpenTag,
      };

      const prevBindings = bindingsRef.current;
      const prevCheckboxBindings = checkboxBindingsRef.current;
      const prevOffsets = sliceOffsetsRef.current;
      const prevChecked = binding.checked;

      const deltaBytes =
        utf8ByteLength(nextOpenTag) -
        (binding.tagEndByte - binding.tagStartByte);

      const shiftedBindings = shiftBindingsAfterPatch(
        bindingsRef.current,
        binding.tagStartByte,
        deltaBytes
      );
      bindingsRef.current = shiftedBindings;

      const shiftedCheckboxes = shiftCheckboxBindingsAfterPatch(
        checkboxBindingsRef.current,
        binding.tagStartByte,
        deltaBytes
      );
      shiftedCheckboxes[cbIndex] = {
        ...binding,
        tagEndByte: binding.tagEndByte + deltaBytes,
        rawOpenTag: nextOpenTag,
        checked: nextChecked,
      };
      checkboxBindingsRef.current = shiftedCheckboxes;
      sliceOffsetsRef.current = {
        ...prevOffsets,
        fileEndByte: prevOffsets.fileEndByte + deltaBytes,
      };

      const rollback = () => {
        if (checkboxBindingsRef.current === shiftedCheckboxes) {
          checkboxBindingsRef.current = prevCheckboxBindings;
          sliceOffsetsRef.current = prevOffsets;
        }
        if (bindingsRef.current === shiftedBindings) {
          bindingsRef.current = prevBindings;
        }
        if (rootContainerRef.current?.contains(target)) {
          target.checked = prevChecked;
        }
      };

      try {
        const commitResult = onCommitRef.current(
          patch,
          nextChecked ? 'Check item' : 'Uncheck item'
        );
        Promise.resolve(commitResult).catch(rollback);
      } catch {
        rollback();
      }
    };

    const resolveEditableSpanFromTarget = (
      targetEl: Element
    ): HTMLElement | null => {
      let span = targetEl.closest('[data-beread-text-id]') as HTMLElement | null;
      if (
        !span &&
        (targetEl.tagName === 'TD' || targetEl.tagName === 'TH')
      ) {
        const directEmptySpan = Array.from(targetEl.children).find(
          (child): child is HTMLElement =>
            child instanceof HTMLElement &&
            child.hasAttribute('data-beread-text-id') &&
            (child.textContent ?? '').length === 0
        );
        if (directEmptySpan) {
          span = directEmptySpan;
        }
      }
      return span;
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (!editableRef.current || e.button !== 0 || e.metaKey || e.ctrlKey) {
        pendingSwitchTargetRef.current = null;
        return;
      }
      const target = e.target;
      const targetEl =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (!targetEl) {
        pendingSwitchTargetRef.current = null;
        return;
      }
      const span = resolveEditableSpanFromTarget(targetEl);
      if (
        span &&
        activeSpanRef.current &&
        activeSpanRef.current !== span &&
        span.dataset.bereadTextId
      ) {
        pendingSwitchTargetRef.current = {
          textId: span.dataset.bereadTextId,
          clientX: e.clientX,
          clientY: e.clientY,
        };
      } else {
        pendingSwitchTargetRef.current = null;
      }
    };

    const handleClick = (e: MouseEvent) => {
      pendingSwitchTargetRef.current = null;
      const target = e.target;
      const targetEl =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;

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
        const anchor = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
        const href = anchor?.getAttribute('href');
        if (href) {
          e.preventDefault();
          onOpenLinkRef.current?.(href);
        }
        return;
      }

      if (!targetEl) {
        return;
      }

      if (e.metaKey || e.ctrlKey) {
        const anchor = targetEl.closest('a[href]') as HTMLAnchorElement | null;
        const href = anchor?.getAttribute('href');
        if (href) {
          e.preventDefault();
          onOpenLinkRef.current?.(href);
          return;
        }
      }

      const span = resolveEditableSpanFromTarget(targetEl);
      if (!span) {
        return;
      }

      // Prevent navigation or native toggle when clicking an editable text span
      // inside <a>, <summary>, or <label>.
      if (span.closest('a, summary, label')) {
        e.preventDefault();
      }

      if (activeSpanRef.current && activeSpanRef.current !== span) {
        commitSpan(activeSpanRef.current);
      }

      if (span.getAttribute('contenteditable') !== 'plaintext-only') {
        activeOriginalTextRef.current = span.textContent ?? '';
        span.setAttribute('contenteditable', 'plaintext-only');
        activeSpanRef.current = span;
        span.focus({ preventScroll: true });
        placeCaretAtPoint(shadow, span, e.clientX, e.clientY);
      }
    };

    const handleCompositionStart = () => {
      isComposingRef.current = true;
    };

    const handleCompositionEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndTsRef.current = Date.now();
    };

    const handlePaste = (e: ClipboardEvent) => {
      const span = activeSpanRef.current;
      if (!span) {
        return;
      }
      e.preventDefault();
      const plainText = e.clipboardData?.getData('text/plain') ?? '';
      if (!plainText) {
        return;
      }
      if (typeof document.execCommand === 'function') {
        document.execCommand('insertText', false, plainText);
      } else {
        span.textContent = (span.textContent ?? '') + plainText;
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const span = activeSpanRef.current;
      if (!span) {
        return;
      }
      if (e.isComposing || isComposingRef.current || e.keyCode === 229) {
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelSpan(span);
        if (onExitBlockRef.current) {
          onExitBlockRef.current('escape');
        } else {
          span.blur();
        }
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
        const allSpans = rootContainerRef.current.querySelectorAll<HTMLElement>(
          '[data-beread-text-id]'
        );
        if (allSpans.length > 0) {
          if (
            e.key === 'ArrowUp' &&
            allSpans[0] === span &&
            isCaretAtSpanVisualBoundary(shadowRef.current, span, 'top')
          ) {
            e.preventDefault();
            e.stopPropagation();
            commitSpan(span);
            onExitBlockRef.current('before');
            return;
          } else if (
            e.key === 'ArrowDown' &&
            allSpans[allSpans.length - 1] === span &&
            isCaretAtSpanVisualBoundary(shadowRef.current, span, 'bottom')
          ) {
            e.preventDefault();
            e.stopPropagation();
            commitSpan(span);
            onExitBlockRef.current('after');
            return;
          }
        }
      }

      if (e.key === 'Enter') {
        if (
          lastCompositionEndTsRef.current > 0 &&
          Date.now() - lastCompositionEndTsRef.current <
            IME_POST_COMPOSITION_GUARD_MS
        ) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const isSingleLine = span.dataset.bereadSingleLine === 'true';
        if (isSingleLine && !e.shiftKey) {
          e.preventDefault();
          commitSpan(span);
          if (onExitBlockRef.current) {
            onExitBlockRef.current('after');
          } else {
            span.blur();
          }
        }
      }
    };

    const handleFocusOut = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) {
        return;
      }
      if (!target.hasAttribute('data-beread-text-id')) {
        return;
      }
      if (isComposingRef.current) {
        return;
      }
      if (activeSpanRef.current !== target) {
        return;
      }
      commitSpan(target);
    };

    rootEl.addEventListener('pointerdown', handlePointerDown);
    rootEl.addEventListener('click', handleClick);
    rootEl.addEventListener('change', handleChange);
    rootEl.addEventListener('compositionstart', handleCompositionStart);
    rootEl.addEventListener('compositionend', handleCompositionEnd);
    rootEl.addEventListener('paste', handlePaste);
    rootEl.addEventListener('keydown', handleKeyDown);
    rootEl.addEventListener('focusout', handleFocusOut);

    return () => {
      cleanupColorModeSync();
      commitSpanRef.current = null;
      rootEl?.removeEventListener('pointerdown', handlePointerDown);
      rootEl?.removeEventListener('click', handleClick);
      rootEl?.removeEventListener('change', handleChange);
      rootEl?.removeEventListener('compositionstart', handleCompositionStart);
      rootEl?.removeEventListener('compositionend', handleCompositionEnd);
      rootEl?.removeEventListener('paste', handlePaste);
      rootEl?.removeEventListener('keydown', handleKeyDown);
      rootEl?.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  // Update bridge CSS inside Shadow DOM (prefer shared adoptedStyleSheets, fallback to <style>)
  useEffect(() => {
    const shadow = shadowRef.current;
    if (!shadow) {
      return;
    }

    if (canUseAdoptedStyleSheets(shadow)) {
      try {
        const sheets: CSSStyleSheet[] = [getSharedObsidianBridgeStyleSheet()];
        if (bridgeCss) {
          sheets.push(getSharedBridgeStyleSheet(bridgeCss));
        }
        if (editable) {
          sheets.push(getSharedEditStyleSheet());
        }
        shadow.adoptedStyleSheets = sheets;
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
      (shadow.querySelector(
        'style[data-beread-host-tokens]'
      ) as HTMLStyleElement | null);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-beread-host-tokens', 'true');
      shadow.insertBefore(styleEl, rootContainerRef.current);
    }
    styleElRef.current = styleEl;
    const cssParts = [SHADOW_OBSIDIAN_BRIDGE_CSS];
    if (bridgeCss) {
      cssParts.push(bridgeCss);
    }
    if (editable) {
      cssParts.push(SHADOW_EDIT_CSS);
    }
    styleEl.textContent = cssParts.join('\n');
  }, [bridgeCss, editable]);

  // Update sanitized annotated HTML inside Shadow DOM, preserving any currently
  // edited span (e.g. when switching directly from span A to span B while span A's
  // commit updates `slice.rawHtml`).
  useEffect(() => {
    const rootEl = rootContainerRef.current;
    if (!rootEl) {
      return;
    }

    const shadow = shadowRef.current;
    const prevSpan = activeSpanRef.current;
    let preservedActive: {
      textId: string;
      draftText: string;
      wasModified: boolean;
      caret: { start: number; end: number } | null;
    } | null = null;

    if (editableRef.current && prevSpan && rootEl.contains(prevSpan)) {
      const textId = prevSpan.dataset.bereadTextId;
      if (textId) {
        const draftText = prevSpan.textContent ?? '';
        const originalText = activeOriginalTextRef.current;
        preservedActive = {
          textId,
          draftText,
          wasModified: originalText !== null && draftText !== originalText,
          caret: getCaretOffsetsInSpan(shadow, prevSpan),
        };
      }
    }

    activeSpanRef.current = null;
    activeOriginalTextRef.current = null;
    isComposingRef.current = false;
    rootEl.innerHTML = parsed.annotatedHtml;
    upgradeSmallCircularDashedBorders(rootEl);

    let rafId: number | null = null;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (rootContainerRef.current === rootEl) {
          upgradeSmallCircularDashedBorders(rootEl);
        }
      });
    }

    let restoredPreserved = false;
    if (preservedActive && editableRef.current) {
      const nextSpan = findSpanByTextId(rootEl, preservedActive.textId);
      if (nextSpan) {
        restoredPreserved = true;
        const freshCommittedText = nextSpan.textContent ?? '';
        if (preservedActive.wasModified) {
          nextSpan.textContent = preservedActive.draftText;
        }
        activeOriginalTextRef.current = freshCommittedText;
        nextSpan.setAttribute('contenteditable', 'plaintext-only');
        activeSpanRef.current = nextSpan;
        nextSpan.focus({ preventScroll: true });
        if (preservedActive.caret) {
          restoreCaretOffsetsInSpan(
            nextSpan,
            preservedActive.caret.start,
            preservedActive.caret.end
          );
        } else {
          const endLen = (nextSpan.textContent ?? '').length;
          restoreCaretOffsetsInSpan(nextSpan, endLen, endLen);
        }
      }
    }

    if (!restoredPreserved) {
      const pendingSwitch = pendingSwitchTargetRef.current;
      if (pendingSwitch && editableRef.current) {
        pendingSwitchTargetRef.current = null;
        const nextSpan = findSpanByTextId(rootEl, pendingSwitch.textId);
        if (nextSpan) {
          activeOriginalTextRef.current = nextSpan.textContent ?? '';
          nextSpan.setAttribute('contenteditable', 'plaintext-only');
          activeSpanRef.current = nextSpan;
          nextSpan.focus({ preventScroll: true });
          if (shadow) {
            placeCaretAtPoint(
              shadow,
              nextSpan,
              pendingSwitch.clientX,
              pendingSwitch.clientY
            );
          }
        }
      }
    }

    return () => {
      if (
        rafId !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [parsed.annotatedHtml]);

  const handleToggleRaw = () => {
    if (!editable) {
      return;
    }
    const next = !showRaw;
    isRawComposingRef.current = false;
    setShowRaw(next);
    setRawDraft(slice.rawHtml);
    if (next && onOpenRawRef.current) {
      onOpenRawRef.current(slice);
    }
  };

  const handleCancelRaw = () => {
    isRawComposingRef.current = false;
    setRawDraft(slice.rawHtml);
    setShowRaw(false);
  };

  const handleSaveRaw = async () => {
    if (isSavingRaw) {
      return;
    }
    isRawComposingRef.current = false;
    if (rawDraft === sliceRawHtmlRef.current) {
      setShowRaw(false);
      return;
    }
    const {
      fileStartByte: curStartByte,
      fileEndByte: curEndByte,
      startLine: curStartLine,
      endLine: curEndLine,
    } = sliceOffsetsRef.current;
    setIsSavingRaw(true);
    try {
      const result = await onCommitRef.current(
        {
          filePath: filePathRef.current,
          startByte: curStartByte,
          endByte: curEndByte,
          expectedOldUtf8: sliceRawHtmlRef.current,
          newUtf8: rawDraft,
        },
        `Edit raw HTML block (L${curStartLine}-L${curEndLine})`
      );
      if (result === false) {
        return;
      }
      setShowRaw(false);
    } catch {
      // Keep raw editor open with draft preserved when persistence fails
    } finally {
      setIsSavingRaw(false);
    }
  };

  const captureFocusedNodeText = (): string | null => {
    const activeText = activeSpanRef.current?.textContent?.trim();
    if (activeText) {
      return activeText;
    }
    const shadow = shadowRef.current;
    if (shadow) {
      const shadowWithSel = shadow as ShadowRoot & {
        getSelection?: () => Selection | null;
      };
      const sel =
        typeof shadowWithSel.getSelection === 'function'
          ? shadowWithSel.getSelection()
          : typeof window !== 'undefined'
            ? window.getSelection()
            : null;
      if (sel && !sel.isCollapsed) {
        const selText = sel.toString().trim();
        if (selText) {
          const anchorInShadow =
            sel.anchorNode &&
            (shadow.contains(sel.anchorNode) ||
              hostRef.current?.contains(sel.anchorNode));
          const focusInShadow =
            sel.focusNode &&
            (shadow.contains(sel.focusNode) ||
              hostRef.current?.contains(sel.focusNode));
          if (anchorInShadow || focusInShadow) {
            return selText;
          }
        }
      }
      const activeEl = shadow.activeElement;
      if (activeEl instanceof HTMLElement) {
        const text = activeEl.textContent?.trim();
        if (text) {
          return text;
        }
      }
    }
    return null;
  };

  return (
    <div
      className="beread-html-block"
      data-block-id={slice.blockId}
      data-start-line={slice.startLine}
      data-end-line={slice.endLine}
    >
      <div
        className={`beread-html-toolbar${editable && showRaw ? ' is-visible' : ''}`}
      >
        <button
          type="button"
          className="beread-html-toolbar-btn"
          onPointerDown={() => {
            capturedFocusedTextRef.current = captureFocusedNodeText();
          }}
          onClick={() => {
            const focusedNodeText =
              capturedFocusedTextRef.current ?? captureFocusedNodeText();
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
            onClick={handleToggleRaw}
          >
            编辑 HTML
          </button>
        )}
      </div>

      <div
        ref={hostRef}
        className="beread-html-shadow-host"
        data-editable={editable ? 'true' : 'false'}
      />

      {editable && showRaw && (
        <div className="beread-html-raw-editor">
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
              if (
                e.nativeEvent.isComposing ||
                isRawComposingRef.current ||
                e.keyCode === 229
              ) {
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                handleCancelRaw();
                onExitBlockRef.current?.('escape');
                return;
              }
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                if (
                  lastRawCompositionEndTsRef.current > 0 &&
                  Date.now() - lastRawCompositionEndTsRef.current <
                    IME_POST_COMPOSITION_GUARD_MS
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
              onClick={handleCancelRaw}
            >
              取消
            </button>
            <button
              type="button"
              className="beread-html-raw-btn is-save"
              disabled={isSavingRaw}
              onClick={() => {
                void handleSaveRaw();
              }}
            >
              {isSavingRaw ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export const HtmlBlockElement = React.memo(
  HtmlBlockElementInner,
  areHtmlBlockPropsEqual
);
HtmlBlockElement.displayName = 'HtmlBlockElement';

export default HtmlBlockElement;
