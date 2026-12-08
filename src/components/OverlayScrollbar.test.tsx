import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayScrollbar } from './OverlayScrollbar';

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
  if (typeof g.ResizeObserver === 'undefined') {
    g.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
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

  it('shows proportional thumb with translate3d on scroll and auto-hides after 700ms idle', () => {
    const { container } = render(<RefHarness />);
    const scroller = container.querySelector<HTMLDivElement>('.test-scroller')!;
    const rail = container.querySelector<HTMLDivElement>('.beread-vbar')!;
    const thumb = container.querySelector<HTMLDivElement>('.beread-vbar-thumb')!;

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 750 });
    setRailMetrics(rail, 100, 400);

    fireEvent.scroll(scroller);

    expect(rail.classList.contains('has-overflow')).toBe(true);
    expect(rail.classList.contains('is-visible')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    // thumbH = round(400 * (500 / 2000)) = 100px; thumbY = round((750 / 1500) * 300) = 150px
    expect(thumb.style.height).toBe('100px');
    expect(thumb.style.transform).toBe('translate3d(0, 150px, 0)');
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

    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 2000, scrollTop: 300 });
    setRailMetrics(rail, 100, 400);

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
    expect(thumb.style.transform).toBe('translate3d(0, 150px, 0)');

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
    expect(thumb.style.transform).toBe('translate3d(0, 150px, 0)');

    // Continue dragging to bottom
    fireEvent.pointerMove(window, { clientY: 450 });
    expect(scroller.scrollTop).toBe(1500);
    expect(thumb.style.transform).toBe('translate3d(0, 300px, 0)');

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
    expect(thumb.style.transform).toBe('translate3d(0, 60px, 0)');
  });
});
