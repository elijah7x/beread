import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scrollToTarget } from './scrollToTarget';

const VIEW_TOP = 50;

let now: number;
let frame: FrameRequestCallback | null;

function step(ms = 16): void {
  now += ms;
  const callback = frame;
  frame = null;
  callback?.(now);
}

function finish(): void {
  for (let i = 0; frame && i < 100; i++) step();
}

function rectAt(top: number, height: number): DOMRect {
  return { top, height } as DOMRect;
}

/** A 600px tall scroller whose target starts `docTop` px below the start of the content. */
function createScroller({ clientHeight = 600, maxScrollTop = 100_000 } = {}) {
  const scrollEl = document.createElement('div');
  const target = document.createElement('h2');
  target.textContent = 'matched text';
  scrollEl.append(target);
  document.body.append(scrollEl);
  const view = { scrollEl, target, docTop: 5000, scrollTop: 0 };
  Object.defineProperties(scrollEl, {
    clientHeight: { value: clientHeight },
    scrollTop: {
      get: () => view.scrollTop,
      set: (value: number) => {
        view.scrollTop = Math.min(maxScrollTop, value);
      },
    },
  });
  scrollEl.getBoundingClientRect = () => rectAt(VIEW_TOP, clientHeight);
  target.getBoundingClientRect = () =>
    rectAt(VIEW_TOP + view.docTop - view.scrollTop, 40);
  return view;
}

function press(key: string, from: EventTarget = document.body): void {
  from.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
}

describe('scrollToTarget', () => {
  beforeEach(() => {
    now = 0;
    frame = null;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {
      frame = null;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('moves smoothly and lands on the start or the center of the target', () => {
    const view = createScroller();
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    step(100);
    expect(view.scrollTop).toBe(2500);
    finish();
    expect(view.scrollTop).toBe(5000);

    scrollToTarget(view.scrollEl, view.target, { align: 'center', marginPx: 20 });
    finish();
    expect(view.scrollTop).toBe(5000 - 20 + (40 + 20 - 600) / 2);
  });

  it('uses scroll-margin-top unless a margin is given', () => {
    const view = createScroller();
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      scrollMarginTop: '80px',
    } as CSSStyleDeclaration);
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    finish();
    expect(view.scrollTop).toBe(4920);
    scrollToTarget(view.scrollEl, view.target, { align: 'start', marginPx: 0 });
    finish();
    expect(view.scrollTop).toBe(5000);
  });

  it('follows the target when heights above it change on the way and after arriving', () => {
    const view = createScroller();
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    step(100);
    view.docTop = 9000;
    step(0);
    expect(view.scrollTop).toBe(6500);
    step(100);
    expect(view.scrollTop).toBe(9000);
    view.docTop = 9300;
    finish();
    expect(view.scrollTop).toBe(9300);
  });

  it.each<[string, (view: ReturnType<typeof createScroller>) => void]>([
    ['the wheel', (view) => view.scrollEl.dispatchEvent(new Event('wheel'))],
    ['a press', (view) => view.scrollEl.dispatchEvent(new Event('pointerdown'))],
    ['a scroll key', () => press('PageDown')],
    ['removing the target', (view) => view.target.remove()],
  ])('is stopped by %s', (_name, interrupt) => {
    const view = createScroller();
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    step(100);
    interrupt(view);
    finish();
    expect(view.scrollTop).toBe(2500);
  });

  it('is not stopped by typing', () => {
    const view = createScroller();
    const input = document.createElement('input');
    document.body.append(input);
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    step(100);
    press('a');
    press('ArrowDown', input);
    finish();
    expect(view.scrollTop).toBe(5000);
  });

  it('scrolls to a range and stops when its text is replaced', () => {
    const view = createScroller();
    const range = document.createRange();
    range.selectNodeContents(view.target.firstChild!);
    range.getBoundingClientRect = () => view.target.getBoundingClientRect();
    scrollToTarget(view.scrollEl, range, { align: 'start' });
    finish();
    expect(view.scrollTop).toBe(5000);

    view.docTop = 0;
    scrollToTarget(view.scrollEl, range, { align: 'start' });
    step(100);
    view.target.textContent = 'other text';
    finish();
    expect(view.scrollTop).toBe(2500);
  });

  it('lets a second jump replace the first', () => {
    const view = createScroller();
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    step(100);
    scrollToTarget(view.scrollEl, view.target, { align: 'start', marginPx: 1000 });
    finish();
    expect(view.scrollTop).toBe(4000);
  });

  it('jumps without motion when the user prefers that, or when the view is hidden', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const view = createScroller();
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    expect(view.scrollTop).toBe(5000);
    view.docTop = 5200;
    finish();
    expect(view.scrollTop).toBe(5200);

    const hidden = createScroller({ clientHeight: 0 });
    scrollToTarget(hidden.scrollEl, hidden.target, { align: 'start' });
    expect(hidden.scrollTop).toBe(5000);
    expect(frame).toBeNull();
  });

  it('gives up at the end of the document and when the target never rests', () => {
    const view = createScroller({ maxScrollTop: 2000 });
    scrollToTarget(view.scrollEl, view.target, { align: 'start' });
    finish();
    expect(view.scrollTop).toBe(2000);
    expect(frame).toBeNull();

    const restless = createScroller();
    scrollToTarget(restless.scrollEl, restless.target, { align: 'start' });
    for (let i = 0; i < 60; i++) {
      restless.docTop += 10;
      step();
    }
    expect(frame).toBeNull();
  });
});
