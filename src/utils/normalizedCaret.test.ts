import { EditorSelection, EditorState } from '@codemirror/state';
import {
  BlockType,
  Decoration,
  EditorView,
  RectangleMarker,
  WidgetType,
  drawSelection,
} from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NORMALIZED_CARET_HEIGHT_RATIO,
  attachNormalizedContentEditableCaret,
  computeNormalizedCaretBox,
} from './normalizedCaret';
import { createNormalizedCursorLayer } from '../editor/cmNormalizedCursor';

class DummyBlockWidget extends WidgetType {
  toDOM(): HTMLElement {
    const el = document.createElement('div');
    el.className = 'dummy-block-widget';
    el.setAttribute('contenteditable', 'false');
    el.textContent = 'Widget';
    return el;
  }
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('normalizedCaret', () => {
  const mountedViews: EditorView[] = [];
  const mountedNodes: HTMLElement[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    while (mountedViews.length > 0) {
      const view = mountedViews.pop();
      view?.destroy();
    }
    while (mountedNodes.length > 0) {
      mountedNodes.pop()?.remove();
    }
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('createNormalizedCursorLayer', () => {
    it('normalizes text-line cursors to Math.round(fontSize * 1.18) and centers vertically', () => {
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      mountedNodes.push(parent);

      const forRangeSpy = vi
        .spyOn(RectangleMarker, 'forRange')
        .mockImplementation((_view, className) => [
          new RectangleMarker(className, 24, 100, null, 34),
        ]);

      const state = EditorState.create({
        doc: 'Hello 世界',
        selection: EditorSelection.cursor(2),
        extensions: [
          EditorView.decorations.of(
            Decoration.set([
              Decoration.line({ attributes: { style: 'font-size: 20px' } }).range(0),
            ])
          ),
          drawSelection(),
          createNormalizedCursorLayer(),
        ],
      });
      const view = new EditorView({ state, parent });
      mountedViews.push(view);

      view.dispatch({ selection: EditorSelection.cursor(3) });
      vi.advanceTimersByTime(50);

      const layerEl = parent.querySelector<HTMLElement>(
        '.cm-cursorLayer.beread-cm-normalized-cursor-layer'
      );
      expect(layerEl).not.toBeNull();
      const cursors = layerEl!.querySelectorAll<HTMLElement>('.cm-cursor');
      expect(cursors).toHaveLength(1);

      const expectedHeight = Math.round(20 * NORMALIZED_CARET_HEIGHT_RATIO);
      expect(expectedHeight).toBe(24);
      expect(cursors[0].style.height).toBe(`${expectedHeight}px`);
      expect(cursors[0].style.top).toBe(
        `${Math.round(100 + 34 / 2 - expectedHeight / 2)}px`
      );
      expect(cursors[0].style.left).toBe('24px');

      forRangeSpy.mockRestore();
    });

    it('suppresses cursor markers on BlockType.WidgetRange, WidgetBefore, and WidgetAfter', () => {
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      mountedNodes.push(parent);

      vi.spyOn(RectangleMarker, 'forRange').mockImplementation((_view, className) => [
        new RectangleMarker(className, 16, 40, null, 180),
      ]);

      const doc = 'Intro\n\nWIDGET_BLOCK\n\nOutro';
      const widgetFrom = doc.indexOf('WIDGET_BLOCK');
      const widgetTo = widgetFrom + 'WIDGET_BLOCK'.length;

      const blockDeco = EditorView.decorations.of(
        Decoration.set([
          Decoration.replace({
            widget: new DummyBlockWidget(),
            block: true,
          }).range(widgetFrom, widgetTo),
        ])
      );

      const state = EditorState.create({
        doc,
        selection: EditorSelection.cursor(widgetFrom),
        extensions: [drawSelection(), createNormalizedCursorLayer(), blockDeco],
      });
      const view = new EditorView({ state, parent });
      mountedViews.push(view);

      // Real CM6 BlockType.WidgetRange suppression
      expect(view.lineBlockAt(widgetFrom).type).toBe(BlockType.WidgetRange);
      vi.advanceTimersByTime(50);

      const layerEl = parent.querySelector<HTMLElement>(
        '.cm-cursorLayer.beread-cm-normalized-cursor-layer'
      )!;
      expect(layerEl.querySelectorAll('.cm-cursor')).toHaveLength(0);

      // Moving to normal text line emits normalized cursor
      view.dispatch({ selection: EditorSelection.cursor(0) });
      vi.advanceTimersByTime(50);
      expect(layerEl.querySelectorAll('.cm-cursor')).toHaveLength(1);

      // BlockType.WidgetBefore and BlockType.WidgetAfter are also suppressed
      const lineBlockSpy = vi.spyOn(view, 'lineBlockAt');
      lineBlockSpy.mockReturnValue({
        from: 0,
        length: 0,
        to: 0,
        top: 0,
        height: 40,
        bottom: 40,
        type: BlockType.WidgetBefore,
        widget: null,
        widgetLineBreaks: 0,
      } as unknown as ReturnType<EditorView['lineBlockAt']>);
      view.dispatch({ selection: EditorSelection.cursor(1) });
      vi.advanceTimersByTime(50);
      expect(layerEl.querySelectorAll('.cm-cursor')).toHaveLength(0);

      lineBlockSpy.mockReturnValue({
        from: 0,
        length: 0,
        to: 0,
        top: 0,
        height: 40,
        bottom: 40,
        type: BlockType.WidgetAfter,
        widget: null,
        widgetLineBreaks: 0,
      } as unknown as ReturnType<EditorView['lineBlockAt']>);
      view.dispatch({ selection: EditorSelection.cursor(2) });
      vi.advanceTimersByTime(50);
      expect(layerEl.querySelectorAll('.cm-cursor')).toHaveLength(0);

      lineBlockSpy.mockRestore();
    });

    it('suppresses oversized cursor markers pointing at non-editable widgets as defense-in-depth', () => {
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      mountedNodes.push(parent);

      vi.spyOn(RectangleMarker, 'forRange').mockImplementation((_view, className) => [
        new RectangleMarker(className, 16, 40, null, 120),
      ]);

      const state = EditorState.create({
        doc: 'Hello',
        selection: EditorSelection.cursor(0),
        extensions: [drawSelection(), createNormalizedCursorLayer()],
      });
      const view = new EditorView({ state, parent });
      mountedViews.push(view);

      const nonEditable = document.createElement('div');
      nonEditable.setAttribute('contenteditable', 'false');
      parent.appendChild(nonEditable);

      vi.spyOn(view, 'domAtPos').mockReturnValue({ node: nonEditable, offset: 0 });
      view.dispatch({ selection: EditorSelection.cursor(1) });
      vi.advanceTimersByTime(50);

      const layerEl = parent.querySelector<HTMLElement>(
        '.cm-cursorLayer.beread-cm-normalized-cursor-layer'
      )!;
      expect(layerEl.querySelectorAll('.cm-cursor')).toHaveLength(0);
    });
  });

  describe('computeNormalizedCaretBox', () => {
    it('clamps caret height to ~fontSize * 1.18 instead of bloated line-height and centers on the line box', () => {
      const cell = document.createElement('div');
      cell.setAttribute('contenteditable', 'true');
      cell.style.fontSize = '14px';
      cell.style.lineHeight = '20px';
      cell.textContent = '多行中文表格单元格文本自动换行与计算';
      document.body.appendChild(cell);
      mountedNodes.push(cell);

      const textNode = cell.firstChild as Text;
      const origGetRects = Range.prototype.getClientRects;
      const origGetBounding = Range.prototype.getBoundingClientRect;

      Range.prototype.getBoundingClientRect = function (this: Range) {
        if (this.startContainer === textNode && !this.collapsed) {
          // Wrapped CJK: index 14 ('与') at end of line 1 [top:100, h:20], index 15 ('计') at start of line 2 [top:120, h:20]
          if (this.startOffset === 14) return makeRect(210, 100, 14, 20);
          if (this.startOffset === 15) return makeRect(10, 120, 14, 20);
        }
        return makeRect(0, 0, 0, 0);
      };
      Range.prototype.getClientRects = function (this: Range) {
        const r = this.getBoundingClientRect();
        return (r.height > 0 ? [r] : []) as unknown as DOMRectList;
      };

      try {
        const sel = window.getSelection()!;
        const range = document.createRange();
        range.setStart(textNode, 15);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);

        const expectedH = Math.round(14 * NORMALIZED_CARET_HEIGHT_RATIO * 10) / 10;
        expect(expectedH).toBe(16.5);

        const downstreamBox = computeNormalizedCaretBox(document, cell);
        expect(downstreamBox).not.toBeNull();
        expect(downstreamBox!.left).toBe(10);
        expect(downstreamBox!.height).toBe(16.5);
        expect(downstreamBox!.top).toBe(121.8);
        expect(downstreamBox!.top).toBeGreaterThanOrEqual(120);

        const upstreamBox = computeNormalizedCaretBox(document, cell, {
          preferUpstream: true,
        });
        expect(upstreamBox).not.toBeNull();
        expect(upstreamBox!.left).toBe(224);
        expect(upstreamBox!.height).toBe(16.5);
        expect(upstreamBox!.top).toBe(101.8);

        // Non-collapsed selection returns null
        const expanded = document.createRange();
        expanded.setStart(textNode, 0);
        expanded.setEnd(textNode, 2);
        sel.removeAllRanges();
        sel.addRange(expanded);
        expect(computeNormalizedCaretBox(document, cell)).toBeNull();
      } finally {
        Range.prototype.getClientRects = origGetRects;
        Range.prototype.getBoundingClientRect = origGetBounding;
      }
    });
  });

  describe('attachNormalizedContentEditableCaret', () => {
    it('displays caret on focus, hides on blur or non-collapsed selection, and removes listeners on destroy()', () => {
      const container = document.createElement('div');
      container.style.position = 'relative';
      container.getBoundingClientRect = () => makeRect(10, 20, 200, 100);

      const scrollBox = document.createElement('div');
      scrollBox.style.overflowX = 'auto';
      scrollBox.getBoundingClientRect = () => makeRect(10, 20, 160, 100);

      const cell = document.createElement('div');
      cell.setAttribute('contenteditable', 'true');
      cell.dataset.lpTableCell = 'true';
      cell.style.fontSize = '14px';
      cell.style.lineHeight = '20px';
      cell.textContent = '计算';

      scrollBox.appendChild(cell);
      container.appendChild(scrollBox);
      document.body.appendChild(container);
      mountedNodes.push(container);

      const textNode = cell.firstChild as Text;
      const origGetRects = Range.prototype.getClientRects;
      const origGetBounding = Range.prototype.getBoundingClientRect;
      Range.prototype.getBoundingClientRect = function (this: Range) {
        if (this.startContainer === textNode && !this.collapsed) {
          return makeRect(30 + this.startOffset * 14, 40, 14, 20);
        }
        return makeRect(0, 0, 0, 0);
      };
      Range.prototype.getClientRects = function (this: Range) {
        const r = this.getBoundingClientRect();
        return (r.height > 0 ? [r] : []) as unknown as DOMRectList;
      };

      const docAddSpy = vi.spyOn(document, 'addEventListener');
      const docRemoveSpy = vi.spyOn(document, 'removeEventListener');
      const winAddSpy = vi.spyOn(window, 'addEventListener');
      const winRemoveSpy = vi.spyOn(window, 'removeEventListener');

      try {
        const controller = attachNormalizedContentEditableCaret(container, {
          resolveEditable: (target) =>
            target instanceof Element
              ? target.closest<HTMLElement>('[data-lp-table-cell="true"][contenteditable="true"]')
              : null,
          getClipBoundary: () => scrollBox,
        });

        const caretEl = container.querySelector<HTMLElement>('.beread-normalized-caret');
        expect(caretEl).not.toBeNull();
        expect(caretEl!.style.display).toBe('none');

        // Zero idle document/window listeners before focus
        expect(
          docAddSpy.mock.calls.some(([type]) => type === 'selectionchange')
        ).toBe(false);
        expect(
          winAddSpy.mock.calls.some(([type]) => type === 'blur' || type === 'focus')
        ).toBe(false);

        const sel = window.getSelection()!;
        const collapsed = document.createRange();
        collapsed.setStart(textNode, 0);
        collapsed.collapse(true);
        sel.removeAllRanges();
        sel.addRange(collapsed);

        // Focus displays normalized caret and attaches active listeners
        cell.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        expect(caretEl!.style.display).toBe('block');
        expect(caretEl!.style.height).toBe('16.5px');
        expect(caretEl!.style.left).toBe('19.5px');
        expect(caretEl!.style.top).toBe('21.8px');
        expect(
          docAddSpy.mock.calls.some(([type]) => type === 'selectionchange')
        ).toBe(true);

        // Non-collapsed selection hides caret immediately on selectionchange
        const nonCollapsed = document.createRange();
        nonCollapsed.setStart(textNode, 0);
        nonCollapsed.setEnd(textNode, 2);
        sel.removeAllRanges();
        sel.addRange(nonCollapsed);
        document.dispatchEvent(new Event('selectionchange'));
        expect(caretEl!.style.display).toBe('none');

        // Collapse again -> caret reappears
        sel.removeAllRanges();
        sel.addRange(collapsed);
        document.dispatchEvent(new Event('selectionchange'));
        expect(caretEl!.style.display).toBe('block');

        // Focusout hides caret and detaches global listeners
        cell.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: null })
        );
        expect(caretEl!.style.display).toBe('none');
        expect(
          docRemoveSpy.mock.calls.some(([type]) => type === 'selectionchange')
        ).toBe(true);
        expect(
          winRemoveSpy.mock.calls.some(([type]) => type === 'blur')
        ).toBe(true);

        // Re-focus then destroy() removes DOM node and cleans up active listeners
        docRemoveSpy.mockClear();
        winRemoveSpy.mockClear();
        cell.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        expect(caretEl!.style.display).toBe('block');

        controller.destroy();
        expect(container.querySelector('.beread-normalized-caret')).toBeNull();
        expect(
          docRemoveSpy.mock.calls.some(([type]) => type === 'selectionchange')
        ).toBe(true);
        expect(
          winRemoveSpy.mock.calls.some(([type]) => type === 'blur')
        ).toBe(true);
      } finally {
        Range.prototype.getClientRects = origGetRects;
        Range.prototype.getBoundingClientRect = origGetBounding;
      }
    });

    it('resyncs caret position when table or cell resizes and disconnects ResizeObserver on blur/destroy', () => {
      const container = document.createElement('div');
      container.style.position = 'relative';
      container.getBoundingClientRect = () => makeRect(10, 20, 200, 100);

      const cell = document.createElement('div');
      cell.setAttribute('contenteditable', 'true');
      cell.dataset.lpTableCell = 'true';
      cell.style.fontSize = '14px';
      cell.style.lineHeight = '20px';
      cell.textContent = '计算';

      container.appendChild(cell);
      document.body.appendChild(container);
      mountedNodes.push(container);

      let caretScreenLeft = 30;
      let caretScreenTop = 40;
      const textNode = cell.firstChild as Text;
      const origGetRects = Range.prototype.getClientRects;
      const origGetBounding = Range.prototype.getBoundingClientRect;
      Range.prototype.getBoundingClientRect = function (this: Range) {
        if (this.startContainer === textNode && !this.collapsed) {
          return makeRect(caretScreenLeft + this.startOffset * 14, caretScreenTop, 14, 20);
        }
        return makeRect(0, 0, 0, 0);
      };
      Range.prototype.getClientRects = function (this: Range) {
        const r = this.getBoundingClientRect();
        return (r.height > 0 ? [r] : []) as unknown as DOMRectList;
      };

      const observed = new Set<Element>();
      let resizeCb: ResizeObserverCallback | null = null;
      let disconnectCalls = 0;
      const origResizeObserver = globalThis.ResizeObserver;
      class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCb = cb;
        }
        observe(el: Element) {
          observed.add(el);
        }
        unobserve(el: Element) {
          observed.delete(el);
        }
        disconnect() {
          disconnectCalls += 1;
          observed.clear();
        }
      }
      globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

      try {
        const controller = attachNormalizedContentEditableCaret(container, {
          resolveEditable: (target) =>
            target instanceof Element
              ? target.closest<HTMLElement>('[data-lp-table-cell="true"][contenteditable="true"]')
              : null,
        });

        const caretEl = container.querySelector<HTMLElement>('.beread-normalized-caret')!;
        expect(observed.size).toBe(0);

        const sel = window.getSelection()!;
        const collapsed = document.createRange();
        collapsed.setStart(textNode, 0);
        collapsed.collapse(true);
        sel.removeAllRanges();
        sel.addRange(collapsed);

        cell.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        expect(observed.has(container)).toBe(true);
        expect(observed.has(cell)).toBe(true);
        expect(caretEl.style.left).toBe('19.5px');
        expect(caretEl.style.top).toBe('21.8px');

        // Simulate table reflow via ResizeObserver
        caretScreenLeft = 48;
        caretScreenTop = 60;
        resizeCb!([], {} as ResizeObserver);
        expect(caretEl.style.left).toBe('37.5px');
        expect(caretEl.style.top).toBe('41.8px');

        // Simulate window resize reflow
        caretScreenLeft = 24;
        caretScreenTop = 44;
        window.dispatchEvent(new Event('resize'));
        expect(caretEl.style.left).toBe('13.5px');
        expect(caretEl.style.top).toBe('25.8px');

        // Blur disconnects ResizeObserver
        cell.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: null })
        );
        expect(disconnectCalls).toBe(1);
        expect(observed.size).toBe(0);

        controller.destroy();
      } finally {
        globalThis.ResizeObserver = origResizeObserver;
        Range.prototype.getClientRects = origGetRects;
        Range.prototype.getBoundingClientRect = origGetBounding;
      }
    });
  });
});
