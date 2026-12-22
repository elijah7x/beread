export interface ScrollToTargetOptions {
  align: 'start' | 'center';
  /** Space kept above the target. Defaults to its scroll-margin-top. */
  marginPx?: number;
}

// Same speed and limit as WebKit's own smooth scrolling.
const MAX_DURATION_MS = 200;
const SETTLE_TOLERANCE_PX = 1;
const SETTLE_STABLE_FRAMES = 3;
const SETTLE_MAX_FRAMES = 30;
const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);

const activeStops = new WeakMap<HTMLElement, () => void>();

export function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * Scrolls like `scrollIntoView({ behavior: 'smooth' })`, but aims at the target again on every
 * frame. Parts of a long note that were never on screen only have estimated heights, and native
 * smooth scrolling fixes its destination before they get their real ones.
 */
export function scrollToTarget(
  scrollEl: HTMLElement,
  target: Element | Range,
  options: ScrollToTargetOptions
): () => void {
  activeStops.get(scrollEl)?.();

  // A range moves to the parent when its text is removed, so watch the node it starts in.
  const targetNode = target instanceof Element ? target : target.startContainer;
  const margin =
    options.marginPx ??
    (target instanceof Element
      ? Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 0
      : 0);

  const getGoal = (): number => {
    const rect = target.getBoundingClientRect();
    const top =
      scrollEl.scrollTop + rect.top - scrollEl.getBoundingClientRect().top - margin;
    return Math.max(
      0,
      options.align === 'center'
        ? top + (rect.height + margin - scrollEl.clientHeight) / 2
        : top
    );
  };

  const firstGoal = getGoal();
  if (scrollEl.clientHeight === 0) {
    // A hidden view gets no frames.
    scrollEl.scrollTop = firstGoal;
    return () => {};
  }

  const distance = firstGoal - scrollEl.scrollTop;
  const duration = prefersReducedMotion()
    ? 0
    : Math.min(MAX_DURATION_MS, Math.abs(distance));
  const startedAt = performance.now();
  let settleFrames = 0;
  let stableFrames = 0;
  let rafId = 0;

  const step = (): void => {
    if (!targetNode.isConnected) {
      stop();
      return;
    }
    const goal = getGoal();
    const t = duration === 0 ? 1 : (performance.now() - startedAt) / duration;
    if (t < 1) {
      scrollEl.scrollTop = goal - (1 - t * t * (3 - 2 * t)) * distance;
    } else {
      const before = scrollEl.scrollTop;
      if (Math.abs(goal - before) > SETTLE_TOLERANCE_PX) {
        scrollEl.scrollTop = goal;
      }
      stableFrames = scrollEl.scrollTop === before ? stableFrames + 1 : 0;
      settleFrames += 1;
      if (stableFrames === SETTLE_STABLE_FRAMES || settleFrames === SETTLE_MAX_FRAMES) {
        stop();
        return;
      }
    }
    rafId = requestAnimationFrame(step);
  };

  const stopOnKey = (event: KeyboardEvent): void => {
    const inField =
      event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable="true"]') !== null;
    if (SCROLL_KEYS.has(event.key) && !inField) stop();
  };

  const stop = (): void => {
    cancelAnimationFrame(rafId);
    scrollEl.removeEventListener('wheel', stop, true);
    scrollEl.removeEventListener('touchstart', stop, true);
    scrollEl.removeEventListener('pointerdown', stop, true);
    window.removeEventListener('keydown', stopOnKey, true);
    if (activeStops.get(scrollEl) === stop) activeStops.delete(scrollEl);
  };

  activeStops.set(scrollEl, stop);
  scrollEl.addEventListener('wheel', stop, { capture: true, passive: true });
  scrollEl.addEventListener('touchstart', stop, { capture: true, passive: true });
  scrollEl.addEventListener('pointerdown', stop, true);
  window.addEventListener('keydown', stopOnKey, true);
  if (duration === 0) step();
  else rafId = requestAnimationFrame(step);
  return stop;
}
