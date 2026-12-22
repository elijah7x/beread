/**
 * Optical glyph-height ratio tuned for macOS SF Pro / PingFang SC so carets
 * sit snugly on glyphs without ever poking into the line above.
 */
export const NORMALIZED_CARET_HEIGHT_RATIO = 1.18;

export interface CaretBox {
  left: number;
  top: number;
  height: number;
}

export interface ComputeNormalizedCaretBoxOptions {
  preferUpstream?: boolean;
  lastPointerPt?: { x: number; y: number } | null;
}

export interface NormalizedContentEditableCaretOptions {
  resolveEditable: (target: EventTarget | null) => HTMLElement | null;
  getClipBoundary?: (cell: HTMLElement) => HTMLElement;
  getColor?: (cell: HTMLElement) => string;
}

export interface NormalizedContentEditableCaretController {
  sync: (resetBlink?: boolean) => void;
  hide: () => void;
  destroy: () => void;
}

const DEFAULT_CARET_COLOR = 'var(--beread-accent-primary, #3b82f6)';
const DEFAULT_EDITABLE_FONT_SIZE = 14;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

function getCodePointSpan(text: string, idx: number): [number, number] {
  let start = idx;
  if (
    start > 0 &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start--;
  }
  let end = start + 1;
  if (
    end < text.length &&
    isHighSurrogate(text.charCodeAt(start)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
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

function collectTextNodes(root: Element, nonEmptyOnly = false): Text[] {
  const ownerDoc = root.ownerDocument ?? document;
  const walker = ownerDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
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

function getFirstVisibleRangeRect(range: Range): DOMRect | null {
  if (typeof range.getClientRects === 'function') {
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      if (rects[i].height > 0) return rects[i];
    }
  }
  if (typeof range.getBoundingClientRect === 'function') {
    const rect = range.getBoundingClientRect();
    return rect.height > 0 ? rect : null;
  }
  return null;
}

function measureCodePointRect(textNode: Text, idx: number): DOMRect | null {
  const text = textNode.data;
  if (idx < 0 || idx >= text.length) return null;
  const [charStart, charEnd] = getCodePointSpan(text, idx);
  const ch = text[charStart];
  if (ch === '\n' || ch === '\r') return null;
  const ownerDoc = textNode.ownerDocument ?? document;
  const probe = ownerDoc.createRange();
  probe.setStart(textNode, charStart);
  probe.setEnd(textNode, charEnd);
  return getFirstVisibleRangeRect(probe);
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

/**
 * Resolves the active DOM Range inside `editableEl` across both regular
 * `Document` trees and Shadow DOM (`ShadowRoot`) boundaries.
 */
export function resolveRangeInSpan(
  root: Document | ShadowRoot | null,
  editableEl: HTMLElement
): Range | null {
  const isShadow = typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot;

  if (isShadow) {
    const shadowSel = (
      root as ShadowRoot & { getSelection?: () => Selection | null }
    ).getSelection?.();
    if (shadowSel && shadowSel.rangeCount > 0) {
      const r = shadowSel.getRangeAt(0);
      if (editableEl.contains(r.startContainer) && editableEl.contains(r.endContainer)) {
        return r;
      }
    }
  }

  const ownerDoc = editableEl.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const docSel =
    !isShadow && root && typeof (root as Document).getSelection === 'function'
      ? (root as Document).getSelection()
      : null;
  const sel =
    docSel ??
    ownerDoc?.defaultView?.getSelection?.() ??
    (typeof window !== 'undefined' ? window.getSelection() : null);
  if (!sel) return null;

  if (isShadow) {
    const selWithComposed = sel as Selection & {
      getComposedRanges?: (...args: unknown[]) => StaticRange[];
    };
    if (typeof selWithComposed.getComposedRanges === 'function') {
      let composed: StaticRange[] | null = null;
      try {
        composed = selWithComposed.getComposedRanges(root);
      } catch {
        try {
          composed = selWithComposed.getComposedRanges({ shadowRoots: [root] });
        } catch {
          composed = null;
        }
      }
      if (composed && composed.length > 0 && ownerDoc) {
        const sr = composed[0];
        if (editableEl.contains(sr.startContainer) && editableEl.contains(sr.endContainer)) {
          const live = ownerDoc.createRange();
          live.setStart(sr.startContainer, sr.startOffset);
          live.setEnd(sr.endContainer, sr.endOffset);
          return live;
        }
      }
    }
  }

  if (sel.rangeCount > 0) {
    const r = sel.getRangeAt(0);
    if (editableEl.contains(r.startContainer) && editableEl.contains(r.endContainer)) {
      return r;
    }
  }
  return null;
}

/**
 * Clips a viewport-relative caret box against all overflowing/scrollable
 * ancestors between `el` and `stopAt` (inclusive).
 */
export function clipCaretBoxToScrollAncestors(
  box: CaretBox,
  el: HTMLElement,
  stopAt: HTMLElement
): CaretBox | null {
  let minX = -Infinity;
  let maxX = Infinity;
  let minY = -Infinity;
  let maxY = Infinity;

  for (
    let cur: HTMLElement | null = el.parentElement;
    cur && cur !== stopAt.parentElement;
    cur = cur.parentElement
  ) {
    const style = getComputedStyle(cur);
    const clipX = Boolean(style.overflowX && style.overflowX !== 'visible');
    const clipY = Boolean(style.overflowY && style.overflowY !== 'visible');
    if (!clipX && !clipY) continue;

    const r = cur.getBoundingClientRect();
    if (clipX && (r.width > 0 || cur.clientWidth > 0)) {
      const leftEdge = cur.clientWidth > 0 ? r.left + cur.clientLeft : r.left;
      const rightEdge = cur.clientWidth > 0 ? leftEdge + cur.clientWidth : r.right;
      minX = Math.max(minX, leftEdge);
      maxX = Math.min(maxX, rightEdge);
    }
    if (clipY && (r.height > 0 || cur.clientHeight > 0)) {
      const topEdge = cur.clientHeight > 0 ? r.top + cur.clientTop : r.top;
      const bottomEdge = cur.clientHeight > 0 ? topEdge + cur.clientHeight : r.bottom;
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

/**
 * Computes a viewport-relative caret box for a collapsed selection inside
 * `editableEl` (works in both regular Document and ShadowRoot).
 *
 * Clamps caret height tightly around actual glyph metrics
 * (`Math.round(fontSize * NORMALIZED_CARET_HEIGHT_RATIO * 10) / 10`) and
 * optically centers it within the text line box so wrapped CJK/Latin lines
 * never suffer from full-line-height WebKit carets poking into the line above.
 */
export function computeNormalizedCaretBox(
  root: Document | ShadowRoot,
  editableEl: HTMLElement,
  opts?: ComputeNormalizedCaretBoxOptions
): CaretBox | null {
  const range = resolveRangeInSpan(root, editableEl);
  if (!range || !range.collapsed) return null;

  const preferUpstream = opts?.preferUpstream ?? false;
  const lastPointerPt = opts?.lastPointerPt ?? null;

  const elStyle = getComputedStyle(editableEl);
  const anchorEl =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const textStyle =
    anchorEl && editableEl.contains(anchorEl) && anchorEl !== editableEl
      ? getComputedStyle(anchorEl)
      : elStyle;
  const baseRtl = elStyle.direction === 'rtl';
  const fontSize =
    parseFloat(textStyle.fontSize) ||
    parseFloat(elStyle.fontSize) ||
    DEFAULT_EDITABLE_FONT_SIZE;
  const parsedLineHeight = parseFloat(textStyle.lineHeight) || parseFloat(elStyle.lineHeight);
  const lineHeight =
    Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : fontSize * 1.4;
  const targetGlyphH = Math.round(fontSize * NORMALIZED_CARET_HEIGHT_RATIO * 10) / 10;

  const normalizeBox = (left: number, rectTop: number, rectHeight: number): CaretBox => {
    const clampedH =
      rectHeight > targetGlyphH
        ? targetGlyphH
        : rectHeight > 0
          ? rectHeight
          : targetGlyphH;
    const centeredTop =
      rectHeight > clampedH ? rectTop + (rectHeight - clampedH) / 2 : rectTop;
    return {
      left,
      top: Math.round(centeredTop * 10) / 10,
      height: Math.round(clampedH * 10) / 10,
    };
  };

  const resolveLineStartX = (rect: DOMRect): number => {
    const padLeft = parseFloat(elStyle.paddingLeft) || 0;
    const padRight = parseFloat(elStyle.paddingRight) || 0;
    const align = elStyle.textAlign;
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

  const cr = getFirstVisibleRangeRect(range);

  let targetNode: Node = range.startContainer;
  let targetOffset = range.startOffset;

  if (targetNode.nodeType !== Node.TEXT_NODE) {
    let resolvedFromChild = false;
    if (targetNode instanceof Element) {
      const childAt =
        targetOffset < targetNode.childNodes.length
          ? targetNode.childNodes[targetOffset]
          : null;
      const childBefore =
        targetOffset > 0 && targetOffset - 1 < targetNode.childNodes.length
          ? targetNode.childNodes[targetOffset - 1]
          : null;

      if (childAt && childAt.nodeType === Node.TEXT_NODE && (childAt as Text).data.length > 0) {
        targetNode = childAt;
        targetOffset = 0;
        resolvedFromChild = true;
      } else if (childAt instanceof Element) {
        const innerTexts = collectTextNodes(childAt, true);
        if (innerTexts.length > 0) {
          targetNode = innerTexts[0];
          targetOffset = 0;
          resolvedFromChild = true;
        }
      } else if (
        childBefore &&
        childBefore.nodeType === Node.TEXT_NODE &&
        (childBefore as Text).data.length > 0
      ) {
        targetNode = childBefore;
        targetOffset = (childBefore as Text).data.length;
        resolvedFromChild = true;
      } else if (childBefore instanceof Element && childBefore.tagName === 'BR') {
        if (cr) {
          return normalizeBox(cr.left, cr.top, cr.height);
        }
      }
    }

    if (!resolvedFromChild) {
      const nonEmptyTextNodes = collectTextNodes(editableEl, true);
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
        if (cr) {
          return normalizeBox(cr.left, cr.top, cr.height);
        }
        const elRect = editableEl.getBoundingClientRect();
        if (elRect.height <= 0 && elRect.width <= 0) return null;
        const padTop = parseFloat(elStyle.paddingTop) || 0;
        const padBottom = parseFloat(elStyle.paddingBottom) || 0;
        const innerHeight = Math.max(0, elRect.height - padTop - padBottom);
        const isTopAligned =
          elStyle.verticalAlign === 'top' ||
          editableEl.tagName === 'TD' ||
          editableEl.tagName === 'TH';
        const lineBoxH = isTopAligned
          ? Math.min(lineHeight, innerHeight > 0 ? innerHeight : lineHeight)
          : innerHeight;
        return {
          left: resolveLineStartX(elRect),
          top:
            Math.round(
              (elRect.top + padTop + Math.max(0, (lineBoxH - targetGlyphH) / 2)) * 10
            ) / 10,
          height: targetGlyphH,
        };
      }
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
  const nextIsRtl =
    clampedOffset < text.length ? resolveCodePointRtl(text, clampedOffset, baseRtl) : baseRtl;
  const prevTrailingX = prevRect ? (prevIsRtl ? prevRect.left : prevRect.right) : 0;
  const nextLeadingX = nextRect ? (nextIsRtl ? nextRect.right : nextRect.left) : 0;

  if (prevRect && nextRect && Math.abs(nextRect.top - prevRect.top) > 4) {
    let usePrev = preferUpstream;
    if (lastPointerPt) {
      const midY = (prevRect.bottom + nextRect.top) / 2;
      usePrev = lastPointerPt.y < midY;
    }
    return usePrev
      ? normalizeBox(prevTrailingX, prevRect.top, prevRect.height)
      : normalizeBox(nextLeadingX, nextRect.top, nextRect.height);
  }

  if (prevRect && nextRect && prevIsRtl !== nextIsRtl) {
    const bidiX =
      cr && Math.abs(cr.top - nextRect.top) <= 4
        ? cr.left
        : prevIsRtl === baseRtl
          ? prevTrailingX
          : nextLeadingX;
    return normalizeBox(bidiX, nextRect.top, nextRect.height);
  }
  if (nextRect) {
    return normalizeBox(nextLeadingX, nextRect.top, nextRect.height);
  }
  if (prevRect && prevCh !== '\n' && prevCh !== '\r') {
    return normalizeBox(prevTrailingX, prevRect.top, prevRect.height);
  }

  if (prevCh === '\n' || prevCh === '\r') {
    const beforeNlIdx = prevStart > 0 ? getCodePointSpan(text, prevStart - 1)[0] : -1;
    const beforeNlRect = beforeNlIdx >= 0 ? measureCodePointRect(textNode, beforeNlIdx) : null;
    const elRect = editableEl.getBoundingClientRect();
    if (beforeNlRect) {
      return normalizeBox(
        resolveLineStartX(elRect),
        beforeNlRect.top + lineHeight,
        beforeNlRect.height
      );
    }
    if (cr) {
      return normalizeBox(resolveLineStartX(elRect), cr.top, cr.height);
    }
    return {
      left: resolveLineStartX(elRect),
      top: Math.round(elRect.top * 10) / 10,
      height: targetGlyphH,
    };
  }

  if (cr) {
    return normalizeBox(cr.left, cr.top, cr.height);
  }
  return null;
}

/**
 * Attaches a single shared normalized caret overlay (`<div class="beread-normalized-caret">`)
 * inside `containerEl` for `contenteditable` descendants (such as GFM table cells).
 *
 * Attaches global `selectionchange` / `window` / `scroll` listeners strictly while an
 * editable cell inside `containerEl` holds focus (zero idle listeners when unfocused).
 */
export function attachNormalizedContentEditableCaret(
  containerEl: HTMLElement,
  opts: NormalizedContentEditableCaretOptions
): NormalizedContentEditableCaretController {
  const doc = containerEl.ownerDocument ?? document;
  const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);

  const caretEl = doc.createElement('div');
  caretEl.className = 'beread-normalized-caret';
  caretEl.setAttribute('aria-hidden', 'true');
  caretEl.style.display = 'none';
  containerEl.appendChild(caretEl);

  let destroyed = false;
  let activeCell: HTMLElement | null = null;
  let activeListenersAttached = false;
  let activeExternalScrollTarget: HTMLElement | null = null;
  let activeResizeObserver: ResizeObserver | null = null;
  let observedResizeCell: HTMLElement | null = null;
  let isWindowFocused = typeof doc.hasFocus === 'function' ? doc.hasFocus() : true;
  let preferUpstream = false;
  let lastPointerPt: { x: number; y: number } | null = null;

  const hide = () => {
    caretEl.style.display = 'none';
  };

  const sync = (resetBlink = true) => {
    if (destroyed || !activeCell || !isWindowFocused) {
      hide();
      return;
    }
    if (!activeCell.isConnected || !containerEl.contains(activeCell)) {
      activeCell = null;
      detachActiveListeners();
      hide();
      return;
    }

    const rootNode = activeCell.getRootNode();
    const root: Document | ShadowRoot =
      typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot ? rootNode : doc;
    const rawBox = computeNormalizedCaretBox(root, activeCell, {
      preferUpstream,
      lastPointerPt,
    });
    if (!rawBox || rawBox.height <= 0) {
      hide();
      return;
    }

    const clipBoundary = opts.getClipBoundary?.(activeCell) ?? containerEl;
    const box = clipCaretBoxToScrollAncestors(rawBox, activeCell, clipBoundary);
    if (!box || box.height <= 0) {
      hide();
      return;
    }

    const containerRect = containerEl.getBoundingClientRect();
    const relLeft =
      Math.round((box.left - containerRect.left - containerEl.clientLeft - 0.5) * 10) / 10;
    const relTop = Math.round((box.top - containerRect.top - containerEl.clientTop) * 10) / 10;

    caretEl.style.backgroundColor = opts.getColor?.(activeCell) || DEFAULT_CARET_COLOR;
    caretEl.style.left = `${relLeft}px`;
    caretEl.style.top = `${relTop}px`;
    caretEl.style.height = `${box.height}px`;
    caretEl.style.display = 'block';

    if (resetBlink) {
      caretEl.style.animation = 'none';
      void caretEl.offsetWidth;
      caretEl.style.animation = '';
    }
  };

  const handleSelectionChange = () => {
    if (destroyed || !activeCell) return;
    sync(true);
  };

  const handleWindowBlur = () => {
    isWindowFocused = false;
    hide();
  };

  const handleWindowFocus = () => {
    isWindowFocused = true;
    if (activeCell) sync(true);
  };

  const handleScroll = () => {
    if (destroyed || !activeCell) return;
    sync(false);
  };

  const handleResize = () => {
    if (destroyed || !activeCell) return;
    sync(false);
  };

  const handleKeyDown = (e: Event) => {
    if (destroyed || !activeCell) return;
    const ke = e as KeyboardEvent;
    isWindowFocused = true;
    lastPointerPt = null;
    const isRtl =
      typeof getComputedStyle === 'function'
        ? getComputedStyle(activeCell).direction === 'rtl'
        : false;
    preferUpstream =
      ke.key === 'ArrowLeft' ||
      ke.key === 'Backspace' ||
      ke.key === 'End' ||
      (ke.metaKey && (isRtl ? ke.key === 'ArrowLeft' : ke.key === 'ArrowRight'));
  };

  const handleKeyUp = () => {
    if (destroyed || !activeCell) return;
    isWindowFocused = true;
    sync(true);
  };

  const handleInput = () => {
    if (destroyed || !activeCell) return;
    isWindowFocused = true;
    lastPointerPt = null;
    sync(true);
  };

  const handleCompositionEnd = () => {
    if (destroyed || !activeCell) return;
    isWindowFocused = true;
    lastPointerPt = null;
    sync(true);
  };

  const handleMouseUp = (e: Event) => {
    if (destroyed || !activeCell) return;
    const me = e as MouseEvent;
    lastPointerPt = { x: me.clientX, y: me.clientY };
    sync(true);
  };

  const syncExternalScrollListener = () => {
    const nextBoundary = activeCell ? opts.getClipBoundary?.(activeCell) ?? null : null;
    const nextExternal =
      nextBoundary && nextBoundary !== containerEl && !containerEl.contains(nextBoundary)
        ? nextBoundary
        : null;
    if (activeExternalScrollTarget === nextExternal) return;
    if (activeExternalScrollTarget) {
      activeExternalScrollTarget.removeEventListener('scroll', handleScroll);
      activeExternalScrollTarget = null;
    }
    if (nextExternal) {
      activeExternalScrollTarget = nextExternal;
      nextExternal.addEventListener('scroll', handleScroll, { passive: true });
    }
  };

  const syncResizeObserver = () => {
    if (typeof ResizeObserver === 'undefined') return;
    if (!activeCell) {
      if (activeResizeObserver) {
        activeResizeObserver.disconnect();
        activeResizeObserver = null;
      }
      observedResizeCell = null;
      return;
    }
    if (!activeResizeObserver) {
      activeResizeObserver = new ResizeObserver(handleResize);
      activeResizeObserver.observe(containerEl);
    }
    if (observedResizeCell !== activeCell) {
      if (observedResizeCell && observedResizeCell !== containerEl) {
        activeResizeObserver.unobserve(observedResizeCell);
      }
      if (activeCell !== containerEl) {
        activeResizeObserver.observe(activeCell);
      }
      observedResizeCell = activeCell;
    }
  };

  function attachActiveListeners() {
    if (activeListenersAttached) {
      syncExternalScrollListener();
      syncResizeObserver();
      return;
    }
    activeListenersAttached = true;
    doc.addEventListener('selectionchange', handleSelectionChange);
    win?.addEventListener('blur', handleWindowBlur);
    win?.addEventListener('focus', handleWindowFocus);
    win?.addEventListener('mouseup', handleMouseUp);
    win?.addEventListener('resize', handleResize, { passive: true });
    containerEl.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    containerEl.addEventListener('keydown', handleKeyDown);
    containerEl.addEventListener('keyup', handleKeyUp);
    containerEl.addEventListener('input', handleInput);
    containerEl.addEventListener('compositionend', handleCompositionEnd);
    syncExternalScrollListener();
    syncResizeObserver();
  }

  function detachActiveListeners() {
    if (activeExternalScrollTarget) {
      activeExternalScrollTarget.removeEventListener('scroll', handleScroll);
      activeExternalScrollTarget = null;
    }
    if (activeResizeObserver) {
      activeResizeObserver.disconnect();
      activeResizeObserver = null;
    }
    observedResizeCell = null;
    if (!activeListenersAttached) return;
    activeListenersAttached = false;
    doc.removeEventListener('selectionchange', handleSelectionChange);
    win?.removeEventListener('blur', handleWindowBlur);
    win?.removeEventListener('focus', handleWindowFocus);
    win?.removeEventListener('mouseup', handleMouseUp);
    win?.removeEventListener('resize', handleResize);
    containerEl.removeEventListener('scroll', handleScroll, true);
    containerEl.removeEventListener('keydown', handleKeyDown);
    containerEl.removeEventListener('keyup', handleKeyUp);
    containerEl.removeEventListener('input', handleInput);
    containerEl.removeEventListener('compositionend', handleCompositionEnd);
  }

  const handlePointerDown = (e: Event) => {
    if (destroyed) return;
    const pe = e as PointerEvent;
    isWindowFocused = true;
    lastPointerPt = { x: pe.clientX, y: pe.clientY };
    preferUpstream = false;
    if (activeCell) sync(true);
  };

  const handleFocusIn = (e: Event) => {
    if (destroyed) return;
    const cell = opts.resolveEditable(e.target);
    if (!cell || !containerEl.contains(cell)) {
      activeCell = null;
      detachActiveListeners();
      hide();
      return;
    }
    isWindowFocused = true;
    activeCell = cell;
    attachActiveListeners();
    sync(true);
  };

  const handleFocusOut = (e: Event) => {
    if (destroyed) return;
    const fe = e as FocusEvent;
    const nextCell = fe.relatedTarget ? opts.resolveEditable(fe.relatedTarget) : null;
    if (nextCell && containerEl.contains(nextCell)) {
      return;
    }
    activeCell = null;
    detachActiveListeners();
    hide();
  };

  containerEl.addEventListener('focusin', handleFocusIn);
  containerEl.addEventListener('focusout', handleFocusOut);
  containerEl.addEventListener('pointerdown', handlePointerDown);

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    activeCell = null;
    detachActiveListeners();
    containerEl.removeEventListener('focusin', handleFocusIn);
    containerEl.removeEventListener('focusout', handleFocusOut);
    containerEl.removeEventListener('pointerdown', handlePointerDown);
    caretEl.remove();
  };

  return { sync, hide, destroy };
}
