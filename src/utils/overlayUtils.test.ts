import React, { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { InPageFindBar } from '../components/InPageFindBar';
import {
  HIGHER_OVERLAY_SELECTORS,
  clampToViewport,
  isComposingKeyboardEvent,
  isEscapeDismissEvent,
  isOutsideOverlayTarget,
  positionAnchoredOverlay,
  useOverlayDismiss,
  type OverlayDismissReason,
  type UseOverlayDismissOptions,
} from './overlayUtils';

afterEach(() => {
  cleanup();
});

describe('clampToViewport', () => {
  it('keeps points already inside viewport bounds untouched', () => {
    expect(
      clampToViewport({
        x: 120,
        y: 80,
        width: 200,
        height: 150,
        viewportWidth: 1000,
        viewportHeight: 800,
        margin: 8,
      })
    ).toEqual({ x: 120, y: 80 });
  });

  it('clamps negative coordinates up to margin and overflowing edges inside viewport', () => {
    expect(
      clampToViewport({
        x: -20,
        y: 2,
        width: 180,
        height: 120,
        viewportWidth: 800,
        viewportHeight: 600,
        margin: 8,
      })
    ).toEqual({ x: 8, y: 8 });

    expect(
      clampToViewport({
        x: 750,
        y: 590,
        width: 180,
        height: 120,
        viewportWidth: 800,
        viewportHeight: 600,
        margin: 8,
      })
    ).toEqual({ x: 612, y: 472 });
  });

  it('falls back to margin when viewport is smaller than overlay plus margins', () => {
    expect(
      clampToViewport({
        x: 40,
        y: 40,
        width: 300,
        height: 250,
        viewportWidth: 200,
        viewportHeight: 150,
        margin: 12,
      })
    ).toEqual({ x: 12, y: 12 });
  });
});

describe('positionAnchoredOverlay', () => {
  it('places overlay below anchor when space fits', () => {
    expect(
      positionAnchoredOverlay({
        anchorRect: { left: 100, top: 40, bottom: 72, width: 120, height: 32 },
        fallbackX: 10,
        fallbackY: 76,
        width: 336,
        height: 320,
        viewportWidth: 1200,
        viewportHeight: 800,
        margin: 12,
        gap: 6,
      })
    ).toEqual({ x: 100, y: 78 });
  });

  it('flips overlay above anchor when overflowing bottom and space above fits', () => {
    expect(
      positionAnchoredOverlay({
        anchorRect: { left: 100, top: 500, bottom: 530, width: 120, height: 30 },
        fallbackX: 10,
        fallbackY: 76,
        width: 336,
        height: 320,
        viewportWidth: 1200,
        viewportHeight: 700,
        margin: 12,
        gap: 6,
      })
    ).toEqual({ x: 100, y: 174 });
  });

  it('clamps horizontally and uses fallback when anchorRect is missing or empty', () => {
    expect(
      positionAnchoredOverlay({
        anchorRect: { left: 1000, top: 20, bottom: 50, width: 120, height: 30 },
        fallbackX: 10,
        fallbackY: 76,
        width: 336,
        height: 320,
        viewportWidth: 1200,
        viewportHeight: 800,
        margin: 12,
        gap: 6,
      })
    ).toEqual({ x: 852, y: 56 });

    expect(
      positionAnchoredOverlay({
        anchorRect: { left: 0, top: 0, bottom: 0, width: 0, height: 0 },
        fallbackX: 114,
        fallbackY: 44,
        width: 336,
        height: 320,
        viewportWidth: 1200,
        viewportHeight: 800,
        margin: 12,
        gap: 6,
      })
    ).toEqual({ x: 114, y: 44 });
  });
});

describe('isComposingKeyboardEvent & isEscapeDismissEvent', () => {
  it('detects IME composing state via isComposing or keyCode 229', () => {
    expect(isComposingKeyboardEvent({ isComposing: true, keyCode: 0 })).toBe(true);
    expect(isComposingKeyboardEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isComposingKeyboardEvent({ isComposing: false, keyCode: 27 })).toBe(false);
  });

  it('respects modifiers, defaultPrevented, composing, and higherOverlaySelector', () => {
    const plainEsc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    expect(isEscapeDismissEvent(plainEsc, { requirePlainEscape: true })).toBe(true);

    const shiftedEsc = new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true });
    expect(isEscapeDismissEvent(shiftedEsc, { requirePlainEscape: true })).toBe(false);
    expect(isEscapeDismissEvent(shiftedEsc, { requirePlainEscape: false })).toBe(true);

    const preventedEsc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    preventedEsc.preventDefault();
    expect(
      isEscapeDismissEvent(preventedEsc, { ignoreDefaultPrevented: true })
    ).toBe(false);

    const composingEsc = new KeyboardEvent('keydown', { key: 'Escape' });
    Object.defineProperty(composingEsc, 'keyCode', { value: 229 });
    expect(isEscapeDismissEvent(composingEsc)).toBe(false);

    const higher = document.createElement('div');
    higher.className = 'beread-context-menu';
    document.body.appendChild(higher);
    try {
      expect(
        isEscapeDismissEvent(plainEsc, {
          higherOverlaySelector: HIGHER_OVERLAY_SELECTORS.findBar,
        })
      ).toBe(false);
    } finally {
      higher.remove();
    }

    expect(
      isEscapeDismissEvent(plainEsc, {
        higherOverlaySelector: HIGHER_OVERLAY_SELECTORS.findBar,
      })
    ).toBe(true);
  });
});

describe('isOutsideOverlayTarget', () => {
  it('distinguishes inside container, trigger, aria-expanded fallback, and outside targets', () => {
    const container = document.createElement('div');
    const inner = document.createElement('span');
    container.appendChild(inner);

    const trigger = document.createElement('button');
    const expandedBtn = document.createElement('button');
    expandedBtn.setAttribute('aria-expanded', 'true');
    const expandedLabel = document.createElement('span');
    expandedBtn.appendChild(expandedLabel);

    const outside = document.createElement('div');
    document.body.append(container, trigger, expandedBtn, outside);

    try {
      expect(isOutsideOverlayTarget(null, { container })).toBe(false);
      expect(isOutsideOverlayTarget(outside, { container: null })).toBe(false);
      expect(isOutsideOverlayTarget(inner, { container })).toBe(false);
      expect(isOutsideOverlayTarget(trigger, { container, trigger })).toBe(false);
      expect(isOutsideOverlayTarget(outside, { container, trigger })).toBe(true);

      // Without triggerRef, aria-expanded="true" ancestor is ignored when opted in
      expect(
        isOutsideOverlayTarget(expandedLabel, {
          container,
          hasTriggerRef: false,
          ignoreAriaExpandedWithoutTrigger: true,
        })
      ).toBe(false);

      // With triggerRef provided, an unrelated aria-expanded="true" button counts as outside
      expect(
        isOutsideOverlayTarget(expandedLabel, {
          container,
          trigger,
          hasTriggerRef: true,
          ignoreAriaExpandedWithoutTrigger: true,
        })
      ).toBe(true);
    } finally {
      container.remove();
      trigger.remove();
      expandedBtn.remove();
      outside.remove();
    }
  });
});

describe('useOverlayDismiss', () => {
  interface HarnessProps {
    options: Omit<UseOverlayDismissOptions, 'containerRef' | 'triggerRef'>;
    useTriggerRef?: boolean;
  }

  const DismissHarness: React.FC<HarnessProps> = ({ options, useTriggerRef = true }) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);

    useOverlayDismiss({
      ...options,
      containerRef,
      ...(useTriggerRef ? { triggerRef } : {}),
    });

    return React.createElement(
      'div',
      null,
      React.createElement(
        'button',
        { ref: triggerRef, type: 'button', 'aria-expanded': 'true' },
        'Trigger'
      ),
      React.createElement(
        'div',
        { ref: containerRef, 'data-testid': 'overlay' },
        'Overlay Content'
      ),
      React.createElement('div', { 'data-testid': 'outside' }, 'Outside')
    );
  };

  it('dismisses on capture-phase outside pointerdown, contextmenu, Escape, blur, and resize while ignoring inside and trigger', () => {
    const onDismiss = vi.fn<(reason: OverlayDismissReason) => void>();
    const blocker = document.createElement('div');
    blocker.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.appendChild(blocker);

    try {
      render(
        React.createElement(DismissHarness, {
          options: {
            enabled: true,
            onDismiss,
            dismissOnOutsidePointerDown: true,
            dismissOnOutsideContextMenu: true,
            dismissOnEscape: true,
            escapeCapture: true,
            dismissOnBlur: true,
            dismissOnResize: true,
          },
        })
      );

      fireEvent.pointerDown(screen.getByTestId('overlay'));
      fireEvent.pointerDown(screen.getByText('Trigger'));
      fireEvent.contextMenu(screen.getByTestId('overlay'));
      expect(onDismiss).not.toHaveBeenCalled();

      fireEvent.pointerDown(blocker);
      expect(onDismiss).toHaveBeenLastCalledWith('outside-pointer');

      fireEvent.contextMenu(blocker);
      expect(onDismiss).toHaveBeenLastCalledWith('outside-contextmenu');

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onDismiss).toHaveBeenLastCalledWith('escape');

      fireEvent(window, new Event('blur'));
      expect(onDismiss).toHaveBeenLastCalledWith('blur');

      fireEvent(window, new Event('resize'));
      expect(onDismiss).toHaveBeenLastCalledWith('resize');

      expect(onDismiss).toHaveBeenCalledTimes(5);
    } finally {
      blocker.remove();
    }
  });

  it('does not attach listeners when disabled', () => {
    const onDismiss = vi.fn();
    render(
      React.createElement(DismissHarness, {
        options: {
          enabled: false,
          onDismiss,
          dismissOnResize: true,
        },
      })
    );

    fireEvent.pointerDown(screen.getByTestId('outside'));
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent(window, new Event('blur'));
    fireEvent(window, new Event('resize'));
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('ignores aria-expanded trigger fallback when triggerRef is omitted', () => {
    const onDismiss = vi.fn();
    render(
      React.createElement(DismissHarness, {
        useTriggerRef: false,
        options: {
          enabled: true,
          onDismiss,
          ignoreAriaExpandedWithoutTrigger: true,
        },
      })
    );

    fireEvent.pointerDown(screen.getByText('Trigger'));
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByTestId('outside'));
    expect(onDismiss).toHaveBeenCalledWith('outside-pointer');
  });
});

describe('InPageFindBar focus, seeding, optional replace props, and Escape', () => {
  interface FindHarnessProps {
    initialOpen: boolean;
    initialQuery?: string;
    seedQuery?: string;
    openSeq?: number;
    withReplaceProps?: boolean;
    onClose?: () => void;
  }

  const FindHarness: React.FC<FindHarnessProps> = ({
    initialOpen,
    initialQuery = '',
    seedQuery,
    openSeq,
    withReplaceProps = false,
    onClose = vi.fn(),
  }) => {
    const [query, setQuery] = useState(initialQuery);
    const [replaceText, setReplaceText] = useState('');
    const [showReplaceOverride, setShowReplaceOverride] = useState<boolean | null>(null);
    const showReplace = showReplaceOverride ?? withReplaceProps;

    return React.createElement(InPageFindBar, {
      open: initialOpen,
      seedQuery,
      openSeq,
      matchCount: query ? 2 : 0,
      activeMatchIndex: query ? 0 : -1,
      query,
      caseSensitive: false,
      onQueryChange: setQuery,
      onToggleCaseSensitive: vi.fn(),
      onFindNext: vi.fn(),
      onFindPrev: vi.fn(),
      onClose,
      ...(withReplaceProps
        ? {
            canReplace: true,
            showReplace,
            replaceText,
            onReplaceTextChange: setReplaceText,
            onToggleReplace: () => setShowReplaceOverride((prev) => !(prev ?? withReplaceProps)),
            onReplaceCurrent: vi.fn(),
            onReplaceAll: vi.fn(),
          }
        : {}),
    });
  };

  it('focuses synchronously on open and does not re-select after the first typed character', () => {
    vi.useFakeTimers();
    try {
      render(
        React.createElement(FindHarness, {
          initialOpen: true,
          openSeq: 1,
        })
      );

      const input = screen.getByLabelText('查找文本') as HTMLInputElement;
      expect(document.activeElement).toBe(input);

      // Simulate user typing the first character before the next animation frame fires
      fireEvent.change(input, { target: { value: 'a' } });
      input.setSelectionRange(1, 1);

      act(() => {
        vi.advanceTimersByTime(50);
      });

      // Caret must remain after 'a' so the second keystroke appends instead of overwriting 'a'
      expect(input.value).toBe('a');
      expect(input.selectionStart).toBe(1);
      expect(input.selectionEnd).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('selects seeded query once committed without clobbering subsequent edits', () => {
    vi.useFakeTimers();
    try {
      render(
        React.createElement(FindHarness, {
          initialOpen: true,
          seedQuery: 'needle',
          openSeq: 1,
        })
      );

      const input = screen.getByLabelText('查找文本') as HTMLInputElement;
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('needle');
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe('needle'.length);

      // Typing replaces the selected seed and subsequent rAF must not re-select it
      fireEvent.change(input, { target: { value: 'x' } });
      input.setSelectionRange(1, 1);

      act(() => {
        vi.advanceTimersByTime(50);
      });

      expect(input.value).toBe('x');
      expect(input.selectionStart).toBe(1);
      expect(input.selectionEnd).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports optional replace props as well as full replace UI and Escape gating', () => {
    const onClose = vi.fn();
    const { rerender } = render(
      React.createElement(FindHarness, {
        initialOpen: true,
        openSeq: 1,
        withReplaceProps: false,
        onClose,
      })
    );

    expect(screen.queryByLabelText('替换为')).toBeNull();
    expect(
      (screen.getByTitle('切换到编辑模式以替换') as HTMLButtonElement).disabled
    ).toBe(true);

    const higherOverlay = document.createElement('div');
    higherOverlay.className = 'beread-context-menu';
    document.body.appendChild(higherOverlay);
    try {
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      higherOverlay.remove();
    }

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      React.createElement(FindHarness, {
        initialOpen: true,
        openSeq: 2,
        withReplaceProps: true,
        onClose,
      })
    );
    expect(screen.getByLabelText('替换为')).toBeTruthy();
  });
});
