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

  const railStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (topInset === undefined && bottomInset === undefined) return undefined;
    const style: Record<string, string> = {};
    if (topInset !== undefined) {
      style['--beread-vbar-top'] = `${topInset}px`;
    }
    if (bottomInset !== undefined) {
      style['--beread-vbar-bottom'] = `${bottomInset}px`;
    }
    return style as React.CSSProperties;
  }, [topInset, bottomInset]);

  useEffect(() => {
    const railEl = railRef.current;
    const thumbEl = thumbRef.current;
    if (!railEl || !thumbEl) return;

    let attachedScrollEl: HTMLElement | null = null;
    let observedFirstChild: Element | null = null;
    let rafId: number | null = null;
    let resolveFallbackRafId: number | null = null;
    let hideTimerId: number | null = null;
    let isHovered = false;
    let isDragging = false;
    let activePointerId: number | null = null;
    let dragStartClientY = 0;
    let dragStartScrollTop = 0;

    const resolveScrollElement = (): HTMLElement | null => {
      return (
        scrollRefLatest.current?.current ??
        getScrollElementLatest.current?.() ??
        null
      );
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
        if (!isHovered && !isDragging) {
          railEl.classList.remove('is-visible');
        }
      }, SCROLL_IDLE_HIDE_MS);
    };

    const syncRailBounds = (scrollEl: HTMLElement) => {
      const railParent = railEl.offsetParent;
      if (
        railParent instanceof HTMLElement &&
        scrollEl.offsetParent === railParent &&
        railParent.clientHeight > 0 &&
        scrollEl.offsetHeight > 0
      ) {
        const parentH = railParent.clientHeight;
        const topOffset = scrollEl.offsetTop;
        const bottomOffset = Math.max(
          0,
          parentH - (topOffset + scrollEl.offsetHeight)
        );
        if (topOffset > 1 || bottomOffset > 1) {
          const insetTop = topInsetLatest.current ?? DEFAULT_SUBREGION_INSET_PX;
          const insetBottom =
            bottomInsetLatest.current ?? DEFAULT_SUBREGION_INSET_PX;
          railEl.style.top =
            topOffset > 1
              ? `${Math.round(topOffset + insetTop)}px`
              : topInsetLatest.current !== undefined
                ? `${topInsetLatest.current}px`
                : '';
          railEl.style.bottom =
            bottomOffset > 1
              ? `${Math.round(bottomOffset + insetBottom)}px`
              : bottomInsetLatest.current !== undefined
                ? `${bottomInsetLatest.current}px`
                : '';
          return;
        }
      }
      if (railEl.style.top) railEl.style.top = '';
      if (railEl.style.bottom) railEl.style.bottom = '';
    };

    const getTrackHeight = (scrollEl: HTMLElement): number => {
      if (railEl.clientHeight > 0) return railEl.clientHeight;
      const rectH = railEl.getBoundingClientRect().height;
      if (rectH > 0) return rectH;
      return Math.max(0, scrollEl.clientHeight - 28);
    };

    const syncGeometry = () => {
      const scrollEl = attachedScrollEl;
      if (!scrollEl) {
        railEl.classList.remove('has-overflow', 'is-visible');
        thumbEl.style.opacity = '';
        thumbEl.style.height = '';
        thumbEl.style.transform = '';
        return;
      }

      syncRailBounds(scrollEl);

      const scrollHeight = scrollEl.scrollHeight;
      const clientHeight = scrollEl.clientHeight;
      const scrollTop = scrollEl.scrollTop;

      if (clientHeight <= 0 || scrollHeight <= clientHeight + 1) {
        clearHideTimer();
        railEl.classList.remove('has-overflow', 'is-visible');
        thumbEl.style.opacity = '';
        thumbEl.style.height = '';
        thumbEl.style.transform = '';
        return;
      }

      railEl.classList.add('has-overflow');

      const trackH = getTrackHeight(scrollEl);
      if (trackH <= 0) return;

      const thumbH = Math.max(
        MIN_THUMB_HEIGHT_PX,
        Math.min(trackH, Math.round(trackH * (clientHeight / scrollHeight)))
      );
      const maxScroll = Math.max(1, scrollHeight - clientHeight);
      const clampedScrollTop = Math.min(maxScroll, Math.max(0, scrollTop));
      const maxThumbY = Math.max(0, trackH - thumbH);
      const thumbY = Math.round((clampedScrollTop / maxScroll) * maxThumbY);

      thumbEl.style.height = `${thumbH}px`;
      thumbEl.style.transform = `translate3d(0, ${thumbY}px, 0)`;
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncGeometry();
      });
    };

    const handleScroll = () => {
      const scrollEl = attachedScrollEl;
      if (!scrollEl) return;
      const hasOverflow =
        scrollEl.clientHeight > 0 &&
        scrollEl.scrollHeight > scrollEl.clientHeight + 1;
      if (hasOverflow) {
        railEl.classList.add('has-overflow', 'is-visible');
        if (!isDragging) {
          resetHideTimer();
        }
      } else {
        clearHideTimer();
        railEl.classList.remove('has-overflow', 'is-visible');
        thumbEl.style.opacity = '';
      }
      scheduleSync();
    };

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            scheduleSync();
          })
        : null;

    resizeObserver?.observe(railEl);

    const syncObservedFirstChild = () => {
      if (!resizeObserver || !attachedScrollEl) return;
      const nextFirstChild = attachedScrollEl.firstElementChild;
      if (nextFirstChild === observedFirstChild) return;
      if (observedFirstChild) {
        resizeObserver.unobserve(observedFirstChild);
      }
      observedFirstChild = nextFirstChild;
      if (observedFirstChild) {
        resizeObserver.observe(observedFirstChild);
      }
    };

    const detachScrollTarget = () => {
      if (!attachedScrollEl) return;
      delete attachedScrollEl.dataset.bereadOverlayScroll;
      attachedScrollEl.removeEventListener('scroll', handleScroll);
      resizeObserver?.unobserve(attachedScrollEl);
      if (observedFirstChild) {
        resizeObserver?.unobserve(observedFirstChild);
        observedFirstChild = null;
      }
      attachedScrollEl = null;
    };

    const attachOrRebindTarget = (): boolean => {
      const nextEl = resolveScrollElement();
      if (nextEl === attachedScrollEl) {
        if (attachedScrollEl) {
          syncObservedFirstChild();
        }
        return false;
      }

      detachScrollTarget();
      attachedScrollEl = nextEl;

      if (attachedScrollEl) {
        attachedScrollEl.dataset.bereadOverlayScroll = 'true';
        attachedScrollEl.addEventListener('scroll', handleScroll, {
          passive: true,
        });
        resizeObserver?.observe(attachedScrollEl);
        syncObservedFirstChild();
      }

      scheduleSync();
      return true;
    };

    const handleDragMove = (e: PointerEvent) => {
      if (!isDragging) return;
      if (
        activePointerId !== null &&
        typeof e.pointerId === 'number' &&
        e.pointerId !== activePointerId
      ) {
        return;
      }
      const scrollEl = attachedScrollEl;
      if (!scrollEl) return;

      const scrollHeight = scrollEl.scrollHeight;
      const clientHeight = scrollEl.clientHeight;
      const maxScroll = scrollHeight - clientHeight;
      if (maxScroll <= 1 || clientHeight <= 0) return;

      const trackH = getTrackHeight(scrollEl);
      if (trackH <= 0) return;

      const thumbH = Math.max(
        MIN_THUMB_HEIGHT_PX,
        Math.min(trackH, Math.round(trackH * (clientHeight / scrollHeight)))
      );
      const maxThumbY = Math.max(0, trackH - thumbH);
      if (maxThumbY <= 0) return;

      const deltaY = e.clientY - dragStartClientY;
      const deltaScroll = (deltaY / maxThumbY) * maxScroll;
      const nextScrollTop = Math.max(
        0,
        Math.min(maxScroll, dragStartScrollTop + deltaScroll)
      );
      scrollEl.scrollTop = nextScrollTop;
      syncGeometry();
    };

    const finishDrag = (e?: PointerEvent) => {
      if (!isDragging) return;
      if (
        e &&
        activePointerId !== null &&
        typeof e.pointerId === 'number' &&
        e.pointerId !== activePointerId
      ) {
        return;
      }
      const pointerIdToRelease = activePointerId;
      isDragging = false;
      activePointerId = null;
      railEl.classList.remove('is-dragging');
      detachDragWindowListeners();
      if (pointerIdToRelease !== null) {
        try {
          if (railEl.hasPointerCapture?.(pointerIdToRelease)) {
            railEl.releasePointerCapture?.(pointerIdToRelease);
          }
        } catch {
          // Ignore synthetic pointer capture errors
        }
      }
      if (!isHovered) {
        resetHideTimer();
      }
    };

    const handleWindowBlur = () => {
      finishDrag();
    };

    const attachDragWindowListeners = () => {
      window.addEventListener('pointermove', handleDragMove);
      window.addEventListener('pointerup', finishDrag);
      window.addEventListener('pointercancel', finishDrag);
      window.addEventListener('blur', handleWindowBlur);
    };

    const detachDragWindowListeners = () => {
      window.removeEventListener('pointermove', handleDragMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      window.removeEventListener('blur', handleWindowBlur);
    };

    const handlePointerEnter = () => {
      isHovered = true;
      railEl.classList.add('is-hovered');
      scheduleSync();
    };

    const handlePointerLeave = () => {
      isHovered = false;
      railEl.classList.remove('is-hovered');
      if (!isDragging && hideTimerId === null) {
        railEl.classList.remove('is-visible');
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      attachOrRebindTarget();
      const scrollEl = attachedScrollEl;
      if (!scrollEl) return;

      syncGeometry();

      const scrollHeight = scrollEl.scrollHeight;
      const clientHeight = scrollEl.clientHeight;
      const maxScroll = scrollHeight - clientHeight;
      if (maxScroll <= 1 || clientHeight <= 0) return;

      e.preventDefault();
      e.stopPropagation();

      const railRect = railEl.getBoundingClientRect();
      const trackH = getTrackHeight(scrollEl);
      if (trackH <= 0) return;

      const thumbH = Math.max(
        MIN_THUMB_HEIGHT_PX,
        Math.min(trackH, Math.round(trackH * (clientHeight / scrollHeight)))
      );
      const maxThumbY = Math.max(0, trackH - thumbH);

      isDragging = true;
      activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
      railEl.classList.add('is-dragging', 'is-visible');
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
        dragStartScrollTop = scrollEl.scrollTop;
      } else {
        const clickOffsetY = e.clientY - railRect.top;
        const targetThumbY = Math.max(
          0,
          Math.min(maxThumbY, clickOffsetY - thumbH / 2)
        );
        const nextScrollTop =
          maxThumbY > 0 ? (targetThumbY / maxThumbY) * maxScroll : 0;
        scrollEl.scrollTop = nextScrollTop;
        dragStartClientY = e.clientY;
        dragStartScrollTop = nextScrollTop;
        syncGeometry();
      }

      attachDragWindowListeners();
    };

    const stopPropagation = (e: Event) => {
      e.stopPropagation();
    };

    railEl.addEventListener('pointerenter', handlePointerEnter);
    railEl.addEventListener('pointerleave', handlePointerLeave);
    railEl.addEventListener('pointerdown', handlePointerDown);
    railEl.addEventListener('mousedown', stopPropagation);
    railEl.addEventListener('click', stopPropagation);
    window.addEventListener('resize', scheduleSync, { passive: true });

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && railEl.parentElement) {
      mutationObserver = new MutationObserver(() => {
        const changed = attachOrRebindTarget();
        if (!changed && attachedScrollEl) {
          scheduleSync();
        }
      });
      mutationObserver.observe(railEl.parentElement, {
        childList: true,
        subtree: true,
      });
    }

    attachOrRebindTarget();
    if (!attachedScrollEl) {
      resolveFallbackRafId = window.requestAnimationFrame(() => {
        resolveFallbackRafId = null;
        attachOrRebindTarget();
      });
    }

    return () => {
      clearHideTimer();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (resolveFallbackRafId !== null) {
        window.cancelAnimationFrame(resolveFallbackRafId);
        resolveFallbackRafId = null;
      }
      detachDragWindowListeners();
      detachScrollTarget();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      railEl.removeEventListener('pointerenter', handlePointerEnter);
      railEl.removeEventListener('pointerleave', handlePointerLeave);
      railEl.removeEventListener('pointerdown', handlePointerDown);
      railEl.removeEventListener('mousedown', stopPropagation);
      railEl.removeEventListener('click', stopPropagation);
      window.removeEventListener('resize', scheduleSync);
    };
  }, [scrollRef]);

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
