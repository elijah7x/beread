import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckmarkIcon } from './ChromeIcons';

export type ContextMenuItem =
  | { type: 'divider'; id: string }
  | { type: 'header'; id: string; label: string }
  | {
      type?: 'item';
      id: string;
      label: string;
      icon?: React.ReactNode;
      checked?: boolean;
      shortcut?: string;
      disabled?: boolean;
      danger?: boolean;
      onSelect: () => void;
    };

export interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
  ariaLabel?: string;
  triggerRef?: React.RefObject<HTMLElement | null>;
}

const VIEWPORT_MARGIN = 8;
const FALLBACK_MENU_WIDTH = 176;

function isSelectableItem(
  item: ContextMenuItem | undefined
): item is Extract<ContextMenuItem, { onSelect: () => void }> {
  return Boolean(item && item.type !== 'divider' && item.type !== 'header' && !item.disabled);
}

export const ContextMenu: React.FC<ContextMenuProps> = ({
  x,
  y,
  items,
  onClose,
  ariaLabel,
  triggerRef,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const triggerRefRef = useRef(triggerRef);
  triggerRefRef.current = triggerRef;

  const [position, setPosition] = useState<{ x: number; y: number }>({ x, y });
  const [activeIndex, setActiveIndex] = useState<number>(-1);

  const selectableIndices = useMemo(() => {
    const indices: number[] = [];
    items.forEach((item, index) => {
      if (isSelectableItem(item)) {
        indices.push(index);
      }
    });
    return indices;
  }, [items]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const selectableIndicesRef = useRef(selectableIndices);
  selectableIndicesRef.current = selectableIndices;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  const itemIdsKey = useMemo(() => items.map((item) => item.id).join('\0'), [items]);

  useEffect(() => {
    setActiveIndex(-1);
  }, [itemIdsKey]);

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return;
    const rect = menuRef.current?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : FALLBACK_MENU_WIDTH;
    const height = rect && rect.height > 0 ? rect.height : items.length * 30 + 12;
    const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
    const clampedX = Math.max(VIEWPORT_MARGIN, Math.min(x, maxX));
    const clampedY = Math.max(VIEWPORT_MARGIN, Math.min(y, maxY));
    setPosition((prev) =>
      prev.x === clampedX && prev.y === clampedY ? prev : { x: clampedX, y: clampedY }
    );
  }, [x, y, items.length]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target;
      const targetNode = target instanceof Node ? target : null;
      if (!targetNode) return;
      if (menuRef.current?.contains(targetNode)) return;
      const currentTriggerRef = triggerRefRef.current;
      if (currentTriggerRef?.current?.contains(targetNode)) return;
      const targetEl =
        target instanceof Element ? target : targetNode.parentElement;
      if (!currentTriggerRef && targetEl?.closest('[aria-expanded="true"]')) {
        return;
      }
      onCloseRef.current();
    };
    const handleContextMenu = (e: MouseEvent) => {
      const targetNode = e.target instanceof Node ? e.target : null;
      if (targetNode && menuRef.current?.contains(targetNode)) return;
      onCloseRef.current();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      const indices = selectableIndicesRef.current;
      if (indices.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const currentPos = indices.indexOf(activeIndexRef.current);
        const nextIndex =
          currentPos === -1 ? indices[0] : indices[(currentPos + 1) % indices.length];
        setActiveIndex(nextIndex);
        itemRefs.current[nextIndex]?.focus();
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const currentPos = indices.indexOf(activeIndexRef.current);
        const prevIndex =
          currentPos === -1
            ? indices[indices.length - 1]
            : indices[(currentPos - 1 + indices.length) % indices.length];
        setActiveIndex(prevIndex);
        itemRefs.current[prevIndex]?.focus();
        return;
      }

      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        const firstIndex = indices[0];
        setActiveIndex(firstIndex);
        itemRefs.current[firstIndex]?.focus();
        return;
      }

      if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        const lastIndex = indices[indices.length - 1];
        setActiveIndex(lastIndex);
        itemRefs.current[lastIndex]?.focus();
        return;
      }

      if (e.key === 'Enter') {
        const currentIndex = activeIndexRef.current;
        const activeItem = currentIndex >= 0 ? itemsRef.current[currentIndex] : undefined;
        if (isSelectableItem(activeItem)) {
          e.preventDefault();
          e.stopPropagation();
          onCloseRef.current();
          activeItem.onSelect();
        }
      }
    };
    const handleBlur = () => {
      onCloseRef.current();
    };
    const handleResize = () => {
      onCloseRef.current();
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('contextmenu', handleContextMenu, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  if (typeof document === 'undefined') {
    return null;
  }

  const menuStyle = {
    '--menu-x': `${position.x}px`,
    '--menu-y': `${position.y}px`,
  } as React.CSSProperties;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      className="beread-popover-menu beread-context-menu"
      style={menuStyle}
      onMouseLeave={() => {
        if (
          menuRef.current &&
          document.activeElement instanceof HTMLElement &&
          menuRef.current.contains(document.activeElement)
        ) {
          document.activeElement.blur();
        }
        setActiveIndex(-1);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
      }}
    >
      {items.map((item, index) => {
        if (item.type === 'divider') {
          return <div key={item.id} className="beread-popover-divider" role="separator" />;
        }
        if (item.type === 'header') {
          return (
            <div key={item.id} className="beread-popover-section-header" role="presentation">
              {item.label}
            </div>
          );
        }

        const isHighlighted = index === activeIndex && !item.disabled;
        const className = [
          'beread-popover-item',
          item.danger ? 'is-danger' : '',
          item.checked ? 'is-checked' : '',
          isHighlighted ? 'is-highlighted' : '',
        ]
          .filter(Boolean)
          .join(' ');

        return (
          <button
            key={item.id}
            ref={(el) => {
              itemRefs.current[index] = el;
            }}
            type="button"
            role="menuitem"
            tabIndex={isHighlighted ? 0 : -1}
            data-highlighted={isHighlighted ? 'true' : undefined}
            className={className}
            disabled={item.disabled}
            onMouseEnter={() => {
              if (!item.disabled) {
                setActiveIndex(index);
                itemRefs.current[index]?.focus({ preventScroll: true });
              }
            }}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
          >
            <span
              className="beread-popover-item-lead"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}
            >
              {item.icon !== undefined && item.icon !== null && (
                <span
                  className="beread-popover-icon"
                  aria-hidden="true"
                  style={{
                    width: 16,
                    height: 16,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  {item.icon}
                </span>
              )}
              <span className="beread-popover-label">{item.label}</span>
            </span>
            {item.shortcut && (
              <span className="beread-popover-shortcut" aria-hidden="true">
                {item.shortcut}
              </span>
            )}
            {item.checked === true && (
              <span className="beread-popover-check" aria-hidden="true">
                <CheckmarkIcon size={13} />
              </span>
            )}
          </button>
        );
      })}
    </div>,
    document.body
  );
};
