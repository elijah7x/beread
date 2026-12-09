import React, { useEffect, useMemo, useRef } from 'react';

export interface OverlayScrollbarProps {
  scrollRef?: React.RefObject<HTMLElement | null>;
  getScrollElement?: () => HTMLElement | null;
  className?: string;
  topInset?: number;
  bottomInset?: number;
}

const SCROLL_IDLE_HIDE_MS = 700;
const MIN_THUMB_HEIGHT_PX = 28;
const DEFAULT_SUBREGION_INSET_PX = 8;

interface ThumbGeometry {
  thumbHeight: number;
  thumbY: number;
  maxScroll: number;
  maxThumbY: number;
}

function computeThumbGeometry(
  scrollHeight: number,
  clientHeight: number,
  trackHeight: number,
  scrollTop: number
): ThumbGeometry | null {
  if (clientHeight <= 0 || scrollHeight <= clientHeight + 1 || trackHeight <= 0) return null;
  const thumbHeight = Math.max(
    MIN_THUMB_HEIGHT_PX,
    Math.min(trackHeight, Math.round(trackHeight * (clientHeight / scrollHeight)))
  );
  const maxScroll = scrollHeight - clientHeight;
  const maxThumbY = Math.max(0, trackHeight - thumbHeight);
  const clampedScrollTop = Math.min(maxScroll, Math.max(0, scrollTop));
  const thumbY = maxScroll > 0 ? Math.round((clampedScrollTop / maxScroll) * maxThumbY) : 0;
  return { thumbHeight, thumbY, maxScroll, maxThumbY };
}

function formatEdgeInset(offset: number, explicitInset: number | undefined): string {
  if (offset > 1) return `${Math.round(offset + (explicitInset ?? DEFAULT_SUBREGION_INSET_PX))}px`;
  return explicitInset !== undefined ? `${explicitInset}px` : '';
}

const OverlayScrollbarInner: React.FC<OverlayScrollbarProps> = ({
  scrollRef,
  getScrollElement,
  className,
  topInset,
  bottomInset,
}) => {
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  const scrollRefLatest = useRef(scrollRef);
  scrollRefLatest.current = scrollRef;
  const getScrollElementLatest = useRef(getScrollElement);
  getScrollElementLatest.current = getScrollElement;
  const topInsetLatest = useRef(topInset);
  topInsetLatest.current = topInset;
  const bottomInsetLatest = useRef(bottomInset);
  bottomInsetLatest.current = bottomInset;

  const rebindRef = useRef<(() => void) | null>(null);
  const scheduleMeasureRef = useRef<(() => void) | null>(null);

  const railStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (topInset === undefined && bottomInset === undefined) return undefined;
    const style: Record<string, string> = {};
    if (topInset !== undefined) style['--beread-vbar-top'] = `${topInset}px`;
    if (bottomInset !== undefined) style['--beread-vbar-bottom'] = `${bottomInset}px`;
    return style as React.CSSProperties;
  }, [topInset, bottomInset]);

  useEffect(() => {
    const railEl = railRef.current;
    const thumbEl = thumbRef.current;
    if (!railEl || !thumbEl) return;

    let attachedScrollEl: HTMLElement | null = null;
    const observedChildren = new Set<Element>();
    let rafId: number | null = null;
    let resolveFallbackRafId: number | null = null;
    let hideTimerId: number | null = null;
    let needsMeasure = false;
    let needsThumbUpdate = false;
    let pendingScrollReveal = false;

    let isHovered = false;
    let isDragging = false;
    let isVisible = false;
    let hasOverflowClass = false;
    let activePointerId: number | null = null;
    let dragStartClientY = 0;
    let dragStartScrollTop = 0;

    // Cached layout metrics refreshed only by ResizeObserver / childList / resize / rebind / pointerdown
    let metricsValid = false;
    let hasOverflow = false;
    let cachedScrollHeight = 0;
    let cachedClientHeight = 0;
    let cachedTrackHeight = 0;
    let lastScrollTop = 0;
    let lastAppliedThumbHeight = -1;
    let lastAppliedThumbY = -1;

    const resolveScrollElement = (): HTMLElement | null =>
      scrollRefLatest.current?.current ?? getScrollElementLatest.current?.() ?? null;

    const isTargetStale = (): boolean =>
      Boolean(
        attachedScrollEl &&
          !attachedScrollEl.isConnected &&
          resolveScrollElement() !== attachedScrollEl
      );

    const isForeignPointer = (e?: PointerEvent): boolean =>
      Boolean(
        e &&
          activePointerId !== null &&
          typeof e.pointerId === 'number' &&
          e.pointerId !== activePointerId
      );

    const setVisible = (visible: boolean) => {
      if (isVisible === visible) return;
      isVisible = visible;
      railEl.classList.toggle('is-visible', visible);
    };

    const setOverflowClass = (overflow: boolean) => {
      if (hasOverflowClass === overflow) return;
      hasOverflowClass = overflow;
      railEl.classList.toggle('has-overflow', overflow);
    };

    const clearHideTimer = () => {
      if (hideTimerId !== null) {
        window.clearTimeout(hideTimerId);
        hideTimerId = null;
      }
    };

    const resetHideTimer = () => {
      clearHideTimer();
      hideTimerId = window.setTimeout(() => {
        hideTimerId = null;
        if (!isHovered && !isDragging) setVisible(false);
      }, SCROLL_IDLE_HIDE_MS);
    };

    const clearOverflow = () => {
      clearHideTimer();
      hasOverflow = false;
      cachedTrackHeight = 0;
      setOverflowClass(false);
      setVisible(false);
      if (lastAppliedThumbHeight !== -1) {
        lastAppliedThumbHeight = -1;
        thumbEl.style.height = '';
      }
      if (lastAppliedThumbY !== -1) {
        lastAppliedThumbY = -1;
        thumbEl.style.transform = '';
      }
    };

    const syncRailBounds = (scrollEl: HTMLElement) => {
      const railParent = railEl.offsetParent;
      let nextTop = '';
      let nextBottom = '';

      if (
        railParent instanceof HTMLElement &&
        scrollEl.offsetParent === railParent &&
        railParent.clientHeight > 0 &&
        scrollEl.offsetHeight > 0
      ) {
        const topOffset = scrollEl.offsetTop;
        const bottomOffset = Math.max(
          0,
          railParent.clientHeight - (topOffset + scrollEl.offsetHeight)
        );
        if (topOffset > 1 || bottomOffset > 1) {
          nextTop = formatEdgeInset(topOffset, topInsetLatest.current);
          nextBottom = formatEdgeInset(bottomOffset, bottomInsetLatest.current);
        }
      }

      if (railEl.style.top !== nextTop) railEl.style.top = nextTop;
      if (railEl.style.bottom !== nextBottom) railEl.style.bottom = nextBottom;
    };

    const getCachedGeometry = (): ThumbGeometry | null =>
      computeThumbGeometry(cachedScrollHeight, cachedClientHeight, cachedTrackHeight, lastScrollTop);

    const applyThumbTransform = (thumbY: number) => {
      if (thumbY !== lastAppliedThumbY) {
        lastAppliedThumbY = thumbY;
        thumbEl.style.transform = `translateY(${thumbY}px)`;
      }
    };

    const applyThumbPosition = () => {
      if (!hasOverflow) return;
      const geom = getCachedGeometry();
      if (geom) applyThumbTransform(geom.thumbY);
    };

    const applyScrollTop = (scrollEl: HTMLElement, nextScrollTop: number) => {
      scrollEl.scrollTop = nextScrollTop;
      lastScrollTop = nextScrollTop;
      applyThumbPosition();
    };

    const measureMetrics = () => {
      needsMeasure = false;
      needsThumbUpdate = false;

      const scrollEl = attachedScrollEl;
      if (!scrollEl) {
        metricsValid = false;
        pendingScrollReveal = false;
        clearOverflow();
        return;
      }

      if (isTargetStale()) {
        attachOrRebindTarget();
        scheduleResolveFallback();
        return;
      }

      cachedScrollHeight = scrollEl.scrollHeight;
      cachedClientHeight = scrollEl.clientHeight;
      lastScrollTop = scrollEl.scrollTop;
      metricsValid = true;

      syncRailBounds(scrollEl);

      if (cachedClientHeight <= 0 || cachedScrollHeight <= cachedClientHeight + 1) {
        pendingScrollReveal = false;
        clearOverflow();
        return;
      }

      const rectH = railEl.clientHeight > 0 ? railEl.clientHeight : railEl.getBoundingClientRect().height;
      cachedTrackHeight = rectH > 0 ? rectH : Math.max(0, cachedClientHeight - 28);
      const geom = getCachedGeometry();
      if (!geom) {
        hasOverflow = false;
        cachedTrackHeight = 0;
        setOverflowClass(true);
        return;
      }

      hasOverflow = true;
      setOverflowClass(true);
      if (pendingScrollReveal) {
        pendingScrollReveal = false;
        setVisible(true);
        if (!isDragging) resetHideTimer();
      }

      if (geom.thumbHeight !== lastAppliedThumbHeight) {
        lastAppliedThumbHeight = geom.thumbHeight;
        thumbEl.style.height = `${geom.thumbHeight}px`;
      }
      applyThumbTransform(geom.thumbY);
    };

    const flushFrame = () => {
      rafId = null;
      if (needsMeasure) {
        measureMetrics();
      } else if (needsThumbUpdate) {
        needsThumbUpdate = false;
        applyThumbPosition();
      }
    };

    const scheduleFrame = () => {
      if (rafId === null) rafId = window.requestAnimationFrame(flushFrame);
    };
    const scheduleMeasure = () => {
      needsMeasure = true;
      scheduleFrame();
    };
    const scheduleThumbUpdate = () => {
      needsThumbUpdate = true;
      scheduleFrame();
    };

    const scheduleResolveFallback = () => {
      if (attachedScrollEl || resolveFallbackRafId !== null) return;
      resolveFallbackRafId = window.requestAnimationFrame(() => {
        resolveFallbackRafId = null;
        attachOrRebindTarget();
      });
    };

    const handleScroll = () => {
      const scrollEl = attachedScrollEl;
      if (!scrollEl) return;
      lastScrollTop = scrollEl.scrollTop;
      if (!hasOverflow) {
        if (!metricsValid || lastScrollTop > 0) {
          pendingScrollReveal = true;
          scheduleMeasure();
        }
        return;
      }
      setVisible(true);
      if (!isDragging) resetHideTimer();
      scheduleThumbUpdate();
    };

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (isTargetStale()) {
              attachOrRebindTarget();
              scheduleResolveFallback();
              return;
            }
            scheduleMeasure();
          })
        : null;
    resizeObserver?.observe(railEl);

    const contentObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver((records) => {
            if (!attachedScrollEl) return;
            if (resizeObserver) {
              for (const record of records) {
                for (const node of record.removedNodes) {
                  if (node.nodeType === 1 && observedChildren.delete(node as Element)) {
                    resizeObserver.unobserve(node as Element);
                  }
                }
                for (const node of record.addedNodes) {
                  if (
                    node.nodeType === 1 &&
                    (node as Element).parentElement === attachedScrollEl &&
                    !observedChildren.has(node as Element)
                  ) {
                    resizeObserver.observe(node as Element);
                    observedChildren.add(node as Element);
                  }
                }
              }
            }
            scheduleMeasure();
          })
        : null;

    const detachScrollTarget = () => {
      if (!attachedScrollEl) return;
      delete attachedScrollEl.dataset.bereadOverlayScroll;
      attachedScrollEl.removeEventListener('scroll', handleScroll);
      contentObserver?.disconnect();
      resizeObserver?.unobserve(attachedScrollEl);
      if (resizeObserver) {
        for (const child of observedChildren) resizeObserver.unobserve(child);
      }
      observedChildren.clear();
      attachedScrollEl = null;
      metricsValid = false;
      pendingScrollReveal = false;
      lastScrollTop = 0;
    };

    const attachOrRebindTarget = (): boolean => {
      const nextEl = resolveScrollElement();
      if (nextEl === attachedScrollEl) return false;

      detachScrollTarget();
      attachedScrollEl = nextEl;

      if (attachedScrollEl) {
        attachedScrollEl.dataset.bereadOverlayScroll = 'true';
        attachedScrollEl.addEventListener('scroll', handleScroll, { passive: true });
        resizeObserver?.observe(attachedScrollEl);
        if (resizeObserver) {
          for (
            let child = attachedScrollEl.firstElementChild;
            child !== null;
            child = child.nextElementSibling
          ) {
            if (!observedChildren.has(child)) {
              resizeObserver.observe(child);
              observedChildren.add(child);
            }
          }
        }
        contentObserver?.observe(attachedScrollEl, { childList: true });
        if (resolveFallbackRafId !== null) {
          window.cancelAnimationFrame(resolveFallbackRafId);
          resolveFallbackRafId = null;
        }
        scheduleMeasure();
      } else {
        clearOverflow();
      }

      return true;
    };

    const handleDragMove = (e: PointerEvent) => {
      if (!isDragging || isForeignPointer(e)) return;
      const scrollEl = attachedScrollEl;
      if (!scrollEl || !hasOverflow) return;
      const geom = getCachedGeometry();
      if (!geom || geom.maxThumbY <= 0) return;

      const deltaY = e.clientY - dragStartClientY;
      applyScrollTop(
        scrollEl,
        Math.max(
          0,
          Math.min(geom.maxScroll, dragStartScrollTop + (deltaY / geom.maxThumbY) * geom.maxScroll)
        )
      );
    };

    const finishDrag = (e?: PointerEvent) => {
      if (!isDragging || isForeignPointer(e)) return;
      const pointerIdToRelease = activePointerId;
      isDragging = false;
      activePointerId = null;
      railEl.classList.remove('is-dragging');
      toggleDragWindowListeners(false);
      if (pointerIdToRelease !== null) {
        try {
          if (railEl.hasPointerCapture?.(pointerIdToRelease)) {
            railEl.releasePointerCapture?.(pointerIdToRelease);
          }
        } catch {
          // Ignore synthetic pointer capture errors
        }
      }
      if (!isHovered) resetHideTimer();
    };

    const handleWindowBlur = () => finishDrag();
    const dragListeners: Array<[string, EventListener]> = [
      ['pointermove', handleDragMove as EventListener],
      ['pointerup', finishDrag as EventListener],
      ['pointercancel', finishDrag as EventListener],
      ['blur', handleWindowBlur],
    ];
    const toggleDragWindowListeners = (attach: boolean) => {
      for (const [type, handler] of dragListeners) {
        if (attach) window.addEventListener(type, handler, { passive: true });
        else window.removeEventListener(type, handler);
      }
    };

    const handlePointerEnter = () => {
      isHovered = true;
      railEl.classList.add('is-hovered');
      if (!attachedScrollEl || isTargetStale()) {
        attachOrRebindTarget();
        scheduleResolveFallback();
      } else {
        scheduleMeasure();
      }
    };

    const handlePointerLeave = () => {
      isHovered = false;
      railEl.classList.remove('is-hovered');
      if (!isDragging && hideTimerId === null) setVisible(false);
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      attachOrRebindTarget();
      const scrollEl = attachedScrollEl;
      if (!scrollEl) return;

      measureMetrics();
      const geom = hasOverflow ? getCachedGeometry() : null;
      if (!geom) return;

      e.preventDefault();
      e.stopPropagation();

      isDragging = true;
      activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
      railEl.classList.add('is-dragging');
      setVisible(true);
      clearHideTimer();

      if (activePointerId !== null) {
        try {
          railEl.setPointerCapture?.(activePointerId);
        } catch {
          // Ignore synthetic pointer capture errors
        }
      }

      if (e.target === thumbEl) {
        dragStartClientY = e.clientY;
        dragStartScrollTop = lastScrollTop;
      } else {
        const clickOffsetY = e.clientY - railEl.getBoundingClientRect().top;
        const targetThumbY = Math.max(
          0,
          Math.min(geom.maxThumbY, clickOffsetY - geom.thumbHeight / 2)
        );
        const nextScrollTop =
          geom.maxThumbY > 0 ? (targetThumbY / geom.maxThumbY) * geom.maxScroll : 0;
        applyScrollTop(scrollEl, nextScrollTop);
        dragStartClientY = e.clientY;
        dragStartScrollTop = nextScrollTop;
      }

      toggleDragWindowListeners(true);
    };

    const stopPropagation = (e: Event) => e.stopPropagation();
    const cleanups: Array<() => void> = [];
    const listen = (
      target: EventTarget,
      type: string,
      handler: EventListener,
      opts?: AddEventListenerOptions
    ) => {
      target.addEventListener(type, handler, opts);
      cleanups.push(() => target.removeEventListener(type, handler));
    };

    listen(railEl, 'pointerenter', handlePointerEnter, { passive: true });
    listen(railEl, 'pointerleave', handlePointerLeave, { passive: true });
    listen(railEl, 'pointerdown', handlePointerDown as EventListener);
    listen(railEl, 'mousedown', stopPropagation, { passive: true });
    listen(railEl, 'click', stopPropagation, { passive: true });
    listen(window, 'resize', scheduleMeasure, { passive: true });

    const parentObserver =
      typeof MutationObserver !== 'undefined' && railEl.parentElement
        ? new MutationObserver(() => {
            if (!attachOrRebindTarget() && attachedScrollEl) scheduleMeasure();
          })
        : null;
    if (parentObserver && railEl.parentElement) {
      parentObserver.observe(railEl.parentElement, { childList: true });
    }

    rebindRef.current = () => {
      attachOrRebindTarget();
      scheduleResolveFallback();
    };
    scheduleMeasureRef.current = () => {
      if (attachedScrollEl) scheduleMeasure();
    };

    attachOrRebindTarget();
    scheduleResolveFallback();

    return () => {
      rebindRef.current = null;
      scheduleMeasureRef.current = null;
      clearHideTimer();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (resolveFallbackRafId !== null) window.cancelAnimationFrame(resolveFallbackRafId);
      toggleDragWindowListeners(false);
      detachScrollTarget();
      resizeObserver?.disconnect();
      contentObserver?.disconnect();
      parentObserver?.disconnect();
      for (const cleanup of cleanups) cleanup();
    };
  }, [scrollRef]);

  useEffect(() => {
    rebindRef.current?.();
  }, [getScrollElement]);

  useEffect(() => {
    scheduleMeasureRef.current?.();
  }, [topInset, bottomInset]);

  return (
    <div
      ref={railRef}
      className={className ? `beread-vbar ${className}` : 'beread-vbar'}
      style={railStyle}
      role="scrollbar"
      aria-orientation="vertical"
      aria-hidden="true"
    >
      <div ref={thumbRef} className="beread-vbar-thumb" />
    </div>
  );
};

export const OverlayScrollbar = React.memo(OverlayScrollbarInner);
OverlayScrollbar.displayName = 'OverlayScrollbar';
