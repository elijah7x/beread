import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface OverlayElementRef {
  readonly current: HTMLElement | null;
}

export interface ViewportPoint {
  x: number;
  y: number;
}

export interface ClampToViewportOptions {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}

export interface AnchorRectLike {
  left: number;
  right?: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PositionAnchoredOverlayOptions {
  anchorRect: AnchorRectLike | null | undefined;
  fallbackX: number;
  fallbackY: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
  gap?: number;
  align?: 'left' | 'right';
  flipVertical?: boolean;
}

export const HIGHER_OVERLAY_SELECTORS = {
  findBar: [
    '.beread-context-menu',
    '.beread-popover-menu',
    '.beread-modal-backdrop',
    '.beread-vault-switcher',
    '.beread-settings-overlay.is-open',
  ].join(', '),
  outline: [
    '.beread-context-menu',
    '.beread-popover-menu',
    '.beread-modal-backdrop',
    '.beread-vault-switcher',
    '.beread-find-bar',
    '.beread-settings-overlay.is-open',
  ].join(', '),
} as const;

export function clampToViewport({
  x,
  y,
  width,
  height,
  viewportWidth,
  viewportHeight,
  margin = 8,
}: ClampToViewportOptions): ViewportPoint {
  const maxX = Math.max(margin, viewportWidth - width - margin);
  const maxY = Math.max(margin, viewportHeight - height - margin);
  return {
    x: Math.max(margin, Math.min(x, maxX)),
    y: Math.max(margin, Math.min(y, maxY)),
  };
}

export function positionAnchoredOverlay({
  anchorRect,
  fallbackX,
  fallbackY,
  width,
  height,
  viewportWidth,
  viewportHeight,
  margin = 12,
  gap = 6,
  align = 'left',
  flipVertical = true,
}: PositionAnchoredOverlayOptions): ViewportPoint {
  let rawX: number;
  let rawY: number;
  if (anchorRect && (anchorRect.width > 0 || anchorRect.height > 0)) {
    const rightEdge = anchorRect.right ?? anchorRect.left + anchorRect.width;
    rawX = align === 'right' ? rightEdge - width : anchorRect.left;
    rawY = anchorRect.bottom + gap;
    if (
      flipVertical &&
      rawY + height > viewportHeight - margin &&
      anchorRect.top - gap - height >= margin
    ) {
      rawY = anchorRect.top - gap - height;
    }
  } else {
    rawX = fallbackX;
    rawY = fallbackY;
  }

  return clampToViewport({
    x: rawX,
    y: rawY,
    width,
    height,
    viewportWidth,
    viewportHeight,
    margin,
  });
}

export interface UseOverlayPositionOptions {
  enabled: boolean;
  containerRef: OverlayElementRef;
  triggerRef?: OverlayElementRef;
  initial: ViewportPoint;
  point?: ViewportPoint;
  fallbackWidth: number | ((viewportWidth: number) => number);
  fallbackHeight: number;
  margin?: number;
  gap?: number;
  align?: 'left' | 'right';
  flipVertical?: boolean;
  repositionKey?: unknown;
}

export function useOverlayPosition({
  enabled,
  containerRef,
  triggerRef,
  initial,
  point,
  fallbackWidth,
  fallbackHeight,
  margin = 12,
  gap = 6,
  align = 'left',
  flipVertical = true,
  repositionKey,
}: UseOverlayPositionOptions): ViewportPoint {
  const [position, setPosition] = useState<ViewportPoint>(initial);
  const fallbackWidthRef = useRef(fallbackWidth);
  fallbackWidthRef.current = fallbackWidth;

  const pointX = point?.x;
  const pointY = point?.y;
  const initialX = initial.x;
  const initialY = initial.y;

  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const rect = containerRef.current?.getBoundingClientRect();
    const fw = fallbackWidthRef.current;
    const width =
      rect && rect.width > 0
        ? rect.width
        : typeof fw === 'function'
          ? fw(window.innerWidth)
          : fw;
    const height = rect && rect.height > 0 ? rect.height : fallbackHeight;

    const next =
      pointX !== undefined && pointY !== undefined
        ? clampToViewport({
            x: pointX,
            y: pointY,
            width,
            height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            margin,
          })
        : positionAnchoredOverlay({
            anchorRect: triggerRef?.current?.getBoundingClientRect(),
            fallbackX: initialX,
            fallbackY: initialY,
            width,
            height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            margin,
            gap,
            align,
            flipVertical,
          });

    setPosition((prev) =>
      prev.x === next.x && prev.y === next.y ? prev : next
    );
  }, [
    enabled,
    containerRef,
    triggerRef,
    pointX,
    pointY,
    initialX,
    initialY,
    fallbackHeight,
    margin,
    gap,
    align,
    flipVertical,
    repositionKey,
  ]);

  return position;
}

export function isComposingKeyboardEvent(
  event:
    | Pick<KeyboardEvent, 'isComposing' | 'keyCode'>
    | {
        isComposing?: boolean;
        keyCode?: number;
        nativeEvent?: { isComposing?: boolean; keyCode?: number };
      }
): boolean {
  return Boolean(
    event.isComposing ||
      event.keyCode === 229 ||
      ('nativeEvent' in event &&
        (event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229))
  );
}

export interface EscapeDismissCheckOptions {
  requirePlainEscape?: boolean;
  ignoreDefaultPrevented?: boolean;
  higherOverlaySelector?: string;
}

export function isEscapeDismissEvent(
  event: KeyboardEvent,
  options?: EscapeDismissCheckOptions
): boolean {
  if (options?.ignoreDefaultPrevented && event.defaultPrevented) return false;
  if (isComposingKeyboardEvent(event)) return false;
  if (event.key !== 'Escape') return false;
  if (
    options?.requirePlainEscape &&
    (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
  ) {
    return false;
  }
  if (
    options?.higherOverlaySelector &&
    typeof document !== 'undefined' &&
    document.querySelector(options.higherOverlaySelector)
  ) {
    return false;
  }
  return true;
}

export interface OutsideOverlayCheckOptions {
  container: HTMLElement | null;
  trigger?: HTMLElement | null;
  hasTriggerRef?: boolean;
  ignoreAriaExpandedWithoutTrigger?: boolean;
}

export function isOutsideOverlayTarget(
  target: EventTarget | null,
  {
    container,
    trigger = null,
    hasTriggerRef = Boolean(trigger),
    ignoreAriaExpandedWithoutTrigger = false,
  }: OutsideOverlayCheckOptions
): boolean {
  const targetNode = target instanceof Node ? target : null;
  if (!targetNode || !container) return false;
  if (container.contains(targetNode)) return false;
  if (trigger?.contains(targetNode)) return false;
  if (ignoreAriaExpandedWithoutTrigger && !hasTriggerRef) {
    const targetEl = target instanceof Element ? target : targetNode.parentElement;
    if (targetEl?.closest('[aria-expanded="true"]')) {
      return false;
    }
  }
  return true;
}

export type OverlayDismissReason =
  | 'outside-pointer'
  | 'outside-contextmenu'
  | 'escape'
  | 'blur'
  | 'resize';

export interface UseOverlayDismissOptions {
  enabled: boolean;
  containerRef?: OverlayElementRef;
  triggerRef?: OverlayElementRef;
  onDismiss: (reason: OverlayDismissReason) => void;
  dismissOnOutsidePointerDown?: boolean;
  dismissOnOutsideMouseDown?: boolean;
  dismissOnOutsideContextMenu?: boolean;
  ignoreAriaExpandedWithoutTrigger?: boolean;
  dismissOnEscape?: boolean;
  escapeCapture?: boolean;
  stopImmediateEscapePropagation?: boolean;
  requirePlainEscape?: boolean;
  ignoreDefaultPreventedEscape?: boolean;
  higherOverlaySelector?: string;
  dismissOnBlur?: boolean;
  dismissOnResize?: boolean;
}

export function useOverlayDismiss({
  enabled,
  containerRef,
  triggerRef,
  onDismiss,
  dismissOnOutsidePointerDown = true,
  dismissOnOutsideMouseDown = false,
  dismissOnOutsideContextMenu = false,
  ignoreAriaExpandedWithoutTrigger = false,
  dismissOnEscape = true,
  escapeCapture = false,
  stopImmediateEscapePropagation = false,
  requirePlainEscape = false,
  ignoreDefaultPreventedEscape = false,
  higherOverlaySelector,
  dismissOnBlur = true,
  dismissOnResize = false,
}: UseOverlayDismissOptions): void {
  const containerRefRef = useRef(containerRef);
  containerRefRef.current = containerRef;
  const triggerRefRef = useRef(triggerRef);
  triggerRefRef.current = triggerRef;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const higherOverlaySelectorRef = useRef(higherOverlaySelector);
  higherOverlaySelectorRef.current = higherOverlaySelector;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;

    const cleanups: Array<() => void> = [];
    const listen = <K extends keyof WindowEventMap>(
      type: K,
      handler: (event: WindowEventMap[K]) => void,
      capture = false
    ) => {
      window.addEventListener(type, handler, capture);
      cleanups.push(() => window.removeEventListener(type, handler, capture));
    };

    if (dismissOnOutsidePointerDown || dismissOnOutsideMouseDown) {
      const handleOutsidePointer = (e: Event) => {
        const currentTriggerRef = triggerRefRef.current;
        if (
          isOutsideOverlayTarget(e.target, {
            container: containerRefRef.current?.current ?? null,
            trigger: currentTriggerRef?.current ?? null,
            hasTriggerRef: Boolean(currentTriggerRef),
            ignoreAriaExpandedWithoutTrigger,
          })
        ) {
          onDismissRef.current('outside-pointer');
        }
      };

      if (dismissOnOutsidePointerDown) {
        listen('pointerdown', handleOutsidePointer, true);
      }
      if (dismissOnOutsideMouseDown) {
        listen('mousedown', handleOutsidePointer, true);
      }
    }

    if (dismissOnOutsideContextMenu) {
      listen(
        'contextmenu',
        (e) => {
          const targetNode = e.target instanceof Node ? e.target : null;
          const container = containerRefRef.current?.current ?? null;
          if (targetNode && container?.contains(targetNode)) return;
          onDismissRef.current('outside-contextmenu');
        },
        true
      );
    }

    if (dismissOnEscape) {
      listen(
        'keydown',
        (e) => {
          if (
            !isEscapeDismissEvent(e, {
              requirePlainEscape,
              ignoreDefaultPrevented: ignoreDefaultPreventedEscape,
              higherOverlaySelector: higherOverlaySelectorRef.current,
            })
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          if (stopImmediateEscapePropagation) {
            e.stopImmediatePropagation();
          }
          onDismissRef.current('escape');
        },
        escapeCapture
      );
    }

    if (dismissOnBlur) {
      listen('blur', () => onDismissRef.current('blur'));
    }

    if (dismissOnResize) {
      listen('resize', () => onDismissRef.current('resize'));
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [
    enabled,
    dismissOnOutsidePointerDown,
    dismissOnOutsideMouseDown,
    dismissOnOutsideContextMenu,
    ignoreAriaExpandedWithoutTrigger,
    dismissOnEscape,
    escapeCapture,
    stopImmediateEscapePropagation,
    requirePlainEscape,
    ignoreDefaultPreventedEscape,
    dismissOnBlur,
    dismissOnResize,
  ]);
}
