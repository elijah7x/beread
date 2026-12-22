import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { OverlayScrollbar } from './OverlayScrollbar';

class MockResizeObserver {
  static instances = new Set<MockResizeObserver>();
  readonly observed = new Set<Element>();
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.add(this);
  }

  observe(target: Element) {
    this.observed.add(target);
  }

  unobserve(target: Element) {
    this.observed.delete(target);
  }

  disconnect() {
    this.observed.clear();
    MockResizeObserver.instances.delete(this);
  }

  trigger(target?: Element) {
    if (target && !this.observed.has(target)) return;
    const targets = target ? [target] : Array.from(this.observed);
    if (targets.length === 0) return;
    const entries = targets.map((el) => ({ target: el }) as ResizeObserverEntry);
    this.callback(entries, this as unknown as ResizeObserver);
  }
}

function triggerResizeObservers(target?: Element) {
  for (const instance of Array.from(MockResizeObserver.instances)) {
    instance.trigger(target);
  }
}

function getObservedResizeElements(): Set<Element> {
  const all = new Set<Element>();
  for (const instance of MockResizeObserver.instances) {
    for (const el of instance.observed) {
      all.add(el);
    }
  }
  return all;
}

const originalResizeObserver = globalThis.ResizeObserver;

beforeAll(() => {
  const g = globalThis as unknown as {
    window?: Window & { PointerEvent?: typeof MouseEvent };
    ResizeObserver?: typeof ResizeObserver;
  };
  if (
    typeof g.window !== 'undefined' &&
    typeof g.window.PointerEvent === 'undefined' &&
    typeof MouseEvent !== 'undefined'
  ) {
    g.window.PointerEvent = MouseEvent;
  }
  g.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
});

afterAll(() => {
  globalThis.ResizeObserver = originalResizeObserver;
});

function setScrollMetrics(
  el: HTMLElement,
  metrics: { clientHeight: number; scrollHeight: number; scrollTop?: number }
) {
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    value: metrics.clientHeight,
  });
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    value: metrics.scrollHeight,
  });
  if (metrics.scrollTop !== undefined) {
    el.scrollTop = metrics.scrollTop;
  }
}

function setRailMetrics(rail: HTMLElement, top: number, height: number) {
  Object.defineProperty(rail, 'clientHeight', {
    configurable: true,
    value: height,
  });
  rail.getBoundingClientRect = () =>
    ({
      x: 0,
      y: top,
      top,
      bottom: top + height,
      left: 0,
      right: 9,
      width: 9,
      height,
      toJSON: () => ({}),
    }) as DOMRect;
}

const RefHarness: React.FC = () => {
  const scrollerRef = useRef<HTMLDivElement>(null);
  return (
    <div
      className="test-host"
      style={{ position: 'relative', height: '500px' }}
    >
      <div ref={scrollerRef} className="test-scroller">
        <div className="test-content" />
      </div>
      <OverlayScrollbar scrollRef={scrollerRef} />
    </div>
  );
};

describe('OverlayScrollbar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    MockResizeObserver.instances.clear();
    vi.useRealTimers();
  });

  it('stays hidden at rest and clears overflow when scrollHeight <= clientHeight', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 500, scrollTop: 0 });
    setRailMetrics(rail, 0, 472);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(rail.classList.contains('has-overflow')).toBe(false);
    expect(rail.classList.contains('is-visible')).toBe(false);
    expect(thumb.style.height).toBe('');

    // Even when content overflows, thumb remains hidden at rest until scroll or hover
    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    fireEvent(window, new Event('resize'));

    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(rail.classList.contains('has-overflow')).toBe(true);
    expect(rail.classList.contains('is-visible')).toBe(false);
  });

  it('shows proportional thumb with translateY on scroll and auto-hides after 700ms idle', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    setRailMetrics(rail, 100, 400);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    scroller.scrollTop = 750;
    fireEvent.scroll(scroller);

    expect(rail.classList.contains('has-overflow')).toBe(true);
    expect(rail.classList.contains('is-visible')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    // thumbH = round(400 * (500 / 2000)) = 100px; thumbY = round((750 / 1500) * 300) = 150px
    expect(thumb.style.height).toBe('100px');
    expect(thumb.style.transform).toBe('translateY(150px)');
    expect(rail.classList.contains('is-visible')).toBe(true);

    // Still visible just before 700ms idle elapsed
    act(() => {
      vi.advanceTimersByTime(670);
    });
    expect(rail.classList.contains('is-visible')).toBe(true);

    // Removed after 700ms idle
    act(() => {
      vi.advanceTimersByTime(15);
    });
    expect(rail.classList.contains('is-visible')).toBe(false);
  });

  it('keeps thumb visible while hovered and hides once pointer leaves', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    setRailMetrics(rail, 100, 400);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    scroller.scrollTop = 300;
    fireEvent.scroll(scroller);
    fireEvent.pointerEnter(rail);

    expect(rail.classList.contains('is-hovered')).toBe(true);
    expect(rail.classList.contains('is-visible')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(800);
    });

    // Idle timer elapsed, but hover keeps it visible
    expect(rail.classList.contains('is-visible')).toBe(true);

    fireEvent.pointerLeave(rail);
    expect(rail.classList.contains('is-hovered')).toBe(false);
    expect(rail.classList.contains('is-visible')).toBe(false);
  });

  it('updates scrollTop proportionally on thumb drag and clears dragging state on pointerup', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    setRailMetrics(rail, 100, 400);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    fireEvent.pointerDown(thumb, { button: 0, clientY: 120 });
    expect(rail.classList.contains('is-dragging')).toBe(true);
    expect(rail.classList.contains('is-visible')).toBe(true);

    // Drag down by 150px out of maxThumbY (300px) -> 50% of maxScroll (1500px) = 750px
    fireEvent.pointerMove(window, { clientY: 270 });
    expect(scroller.scrollTop).toBe(750);
    expect(thumb.style.transform).toBe('translateY(150px)');

    fireEvent.pointerUp(window);
    expect(rail.classList.contains('is-dragging')).toBe(false);

    // Auto-hides 700ms after drag ends
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(rail.classList.contains('is-visible')).toBe(false);
  });

  it('jumps scrollTop proportionally on track pointerdown and supports continued drag', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    setRailMetrics(rail, 100, 400);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    // Click center of track (clientY = 300 -> offset = 200 -> thumb top = 150 -> 50% scroll = 750)
    fireEvent.pointerDown(rail, { button: 0, clientY: 300 });
    expect(rail.classList.contains('is-dragging')).toBe(true);
    expect(scroller.scrollTop).toBe(750);
    expect(thumb.style.transform).toBe('translateY(150px)');

    // Continue dragging to bottom
    fireEvent.pointerMove(window, { clientY: 450 });
    expect(scroller.scrollTop).toBe(1500);
    expect(thumb.style.transform).toBe('translateY(300px)');

    fireEvent.pointerUp(window);
    expect(rail.classList.contains('is-dragging')).toBe(false);
  });

  it('binds automatically when getScrollElement mounts asynchronously', async () => {
    const hostRef = React.createRef<HTMLDivElement>();
    const { container } = render(
      <div ref={hostRef} className="async-host">
        <OverlayScrollbar
          getScrollElement={() =>
            hostRef.current?.querySelector<HTMLElement>('.cm-scroller') ?? null
          }
        />
      </div>
    );

    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;
    setRailMetrics(rail, 60, 400);

    const cmScroller = document.createElement('div');
    cmScroller.className = 'cm-scroller';
    setScrollMetrics(cmScroller, {
      clientHeight: 500,
      scrollHeight: 2000,
      scrollTop: 300,
    });
    hostRef.current!.appendChild(cmScroller);

    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(20);
    });

    fireEvent.scroll(cmScroller);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(rail.classList.contains('has-overflow')).toBe(true);
    expect(rail.classList.contains('is-visible')).toBe(true);
    expect(thumb.style.height).toBe('100px');
    expect(thumb.style.transform).toBe('translateY(60px)');
  });

  it('reads only scrollTop during scroll and coalesces translateY updates to one rAF', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    setRailMetrics(rail, 100, 400);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(thumb.style.height).toBe('100px');
    expect(thumb.style.transform).toBe('translateY(0px)');

    const scrollHeightSpy = vi.fn(() => 2000);
    const clientHeightSpy = vi.fn(() => 500);
    const offsetHeightSpy = vi.fn(() => 500);
    const offsetTopSpy = vi.fn(() => 0);
    const railClientHeightSpy = vi.fn(() => 400);
    const railRectSpy = vi.fn(
      () =>
        ({
          x: 0,
          y: 100,
          top: 100,
          bottom: 500,
          left: 0,
          right: 9,
          width: 9,
          height: 400,
          toJSON: () => ({}),
        }) as DOMRect
    );

    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: scrollHeightSpy,
    });
    Object.defineProperty(scroller, 'clientHeight', {
      configurable: true,
      get: clientHeightSpy,
    });
    Object.defineProperty(scroller, 'offsetHeight', {
      configurable: true,
      get: offsetHeightSpy,
    });
    Object.defineProperty(scroller, 'offsetTop', {
      configurable: true,
      get: offsetTopSpy,
    });
    Object.defineProperty(rail, 'clientHeight', {
      configurable: true,
      get: railClientHeightSpy,
    });
    rail.getBoundingClientRect = railRectSpy;

    scroller.scrollTop = 300;
    fireEvent.scroll(scroller);
    scroller.scrollTop = 600;
    fireEvent.scroll(scroller);
    scroller.scrollTop = 750;
    fireEvent.scroll(scroller);

    // Thumb transform waits for the single animation frame
    expect(thumb.style.transform).toBe('translateY(0px)');

    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(thumb.style.transform).toBe('translateY(150px)');
    expect(scrollHeightSpy).not.toHaveBeenCalled();
    expect(clientHeightSpy).not.toHaveBeenCalled();
    expect(offsetHeightSpy).not.toHaveBeenCalled();
    expect(offsetTopSpy).not.toHaveBeenCalled();
    expect(railClientHeightSpy).not.toHaveBeenCalled();
    expect(railRectSpy).not.toHaveBeenCalled();
  });

  it('refreshes cached metrics via ResizeObserver on scroller and direct content children', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const content = container.querySelector<HTMLDivElement>('.test-content')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    const observed = getObservedResizeElements();
    expect(observed.has(rail)).toBe(true);
    expect(observed.has(scroller)).toBe(true);
    expect(observed.has(content)).toBe(true);

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 500, scrollTop: 0 });
    setRailMetrics(rail, 100, 400);

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(rail.classList.contains('has-overflow')).toBe(false);

    // Content grows and triggers ResizeObserver on the content child
    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    act(() => {
      triggerResizeObservers(content);
      vi.advanceTimersByTime(20);
    });
    expect(rail.classList.contains('has-overflow')).toBe(true);
    expect(thumb.style.height).toBe('100px');

    // Content shrinks below clientHeight and clears overflow
    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 400, scrollTop: 0 });
    act(() => {
      triggerResizeObservers(content);
      vi.advanceTimersByTime(20);
    });
    expect(rail.classList.contains('has-overflow')).toBe(false);
    expect(thumb.style.height).toBe('');
  });

  it('tracks added and removed direct children without observing deep subtree mutations', async () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const content = container.querySelector<HTMLDivElement>('.test-content')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 1000, scrollTop: 0 });
    setRailMetrics(rail, 100, 400);

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(thumb.style.height).toBe('200px');

    const secondChild = document.createElement('div');
    secondChild.className = 'second-child';
    scroller.appendChild(secondChild);

    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(20);
    });
    expect(getObservedResizeElements().has(secondChild)).toBe(true);
    expect(thumb.style.height).toBe('200px');

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
    act(() => {
      triggerResizeObservers(secondChild);
      vi.advanceTimersByTime(20);
    });
    expect(thumb.style.height).toBe('100px');

    secondChild.remove();
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(20);
    });
    expect(getObservedResizeElements().has(secondChild)).toBe(false);

    // Deep subtree mutations inside a child must not trigger a MutationObserver measure
    const scrollHeightSpy = vi.fn(() => 2000);
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: scrollHeightSpy,
    });

    const nested = document.createElement('span');
    content.appendChild(nested);

    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(20);
    });
    expect(scrollHeightSpy).not.toHaveBeenCalled();
  });

  it('works gracefully when ResizeObserver is unavailable', () => {
    const g = globalThis as unknown as {
      ResizeObserver?: typeof ResizeObserver;
    };
    const prev = g.ResizeObserver;
    g.ResizeObserver = undefined;

    try {
      const { container } = render(<RefHarness />);
      const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
      const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
      const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

      setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
      setRailMetrics(rail, 100, 400);

      act(() => {
        vi.advanceTimersByTime(20);
      });

      scroller.scrollTop = 750;
      fireEvent.scroll(scroller);

      act(() => {
        vi.advanceTimersByTime(20);
      });

      expect(rail.classList.contains('has-overflow')).toBe(true);
      expect(rail.classList.contains('is-visible')).toBe(true);
      expect(thumb.style.height).toBe('100px');
      expect(thumb.style.transform).toBe('translateY(150px)');
    } finally {
      g.ResizeObserver = prev;
    }
  });

  it('reads scroll metrics before writing rail bounds styles and reads rail height afterwards', () => {
    const { container } = render(<RefHarness />);
    const host = container.querySelector<HTMLDivElement>('.test-host')!;
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;

    Object.defineProperty(host, 'clientHeight', {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(rail, 'offsetParent', {
      configurable: true,
      value: host,
    });
    Object.defineProperty(scroller, 'offsetParent', {
      configurable: true,
      value: host,
    });
    Object.defineProperty(scroller, 'offsetTop', {
      configurable: true,
      value: 40,
    });
    Object.defineProperty(scroller, 'offsetHeight', {
      configurable: true,
      value: 420,
    });

    const scrollHeightSpy = vi.fn(() => 2000);
    const clientHeightSpy = vi.fn(() => 420);
    const scrollTopSpy = vi.fn(() => 0);
    const railClientHeightSpy = vi.fn(() => 404);

    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: scrollHeightSpy,
    });
    Object.defineProperty(scroller, 'clientHeight', {
      configurable: true,
      get: clientHeightSpy,
    });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: scrollTopSpy,
      set: () => {},
    });
    Object.defineProperty(rail, 'clientHeight', {
      configurable: true,
      get: railClientHeightSpy,
    });

    const railTopSetSpy = vi.spyOn(rail.style, 'top', 'set');
    const railBottomSetSpy = vi.spyOn(rail.style, 'bottom', 'set');
    try {
      act(() => {
        vi.advanceTimersByTime(20);
      });

      expect(scrollHeightSpy).toHaveBeenCalledTimes(1);
      expect(clientHeightSpy).toHaveBeenCalledTimes(1);
      expect(scrollTopSpy).toHaveBeenCalledTimes(1);
      expect(railTopSetSpy).toHaveBeenCalledWith('48px');
      expect(railBottomSetSpy).toHaveBeenCalledWith('48px');
      expect(rail.style.top).toBe('48px');
      expect(rail.style.bottom).toBe('48px');
      expect(railClientHeightSpy).toHaveBeenCalled();

      const firstStyleWriteOrder = Math.min(
        railTopSetSpy.mock.invocationCallOrder[0],
        railBottomSetSpy.mock.invocationCallOrder[0]
      );
      const lastStyleWriteOrder = Math.max(
        railTopSetSpy.mock.invocationCallOrder[0],
        railBottomSetSpy.mock.invocationCallOrder[0]
      );
      expect(scrollHeightSpy.mock.invocationCallOrder[0]).toBeLessThan(firstStyleWriteOrder);
      expect(clientHeightSpy.mock.invocationCallOrder[0]).toBeLessThan(firstStyleWriteOrder);
      expect(scrollTopSpy.mock.invocationCallOrder[0]).toBeLessThan(firstStyleWriteOrder);
      expect(railClientHeightSpy.mock.invocationCallOrder[0]).toBeGreaterThan(lastStyleWriteOrder);
    } finally {
      railTopSetSpy.mockRestore();
      railBottomSetSpy.mockRestore();
    }
  });
});
