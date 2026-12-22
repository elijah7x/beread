import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { CheckmarkIcon } from './ChromeIcons';
import { isComposingKeyboardEvent, useOverlayDismiss, useOverlayPosition } from '../utils/overlayUtils';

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
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [activeIndex, setActiveIndex] = useState<number>(-1);

  const selectableIndices = useMemo(() => {
    const indices: number[] = [];
    items.forEach((item, index) => {
      if (isSelectableItem(item)) indices.push(index);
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

  const position = useOverlayPosition({
    enabled: true,
    containerRef: menuRef,
    initial: { x, y },
    point: { x, y },
    fallbackWidth: FALLBACK_MENU_WIDTH,
    fallbackHeight: items.length * 30 + 12,
    margin: VIEWPORT_MARGIN,
    repositionKey: items.length,
  });

  useOverlayDismiss({
    enabled: true,
    containerRef: menuRef,
    triggerRef,
    onDismiss: () => onCloseRef.current(),
    dismissOnOutsidePointerDown: true,
    dismissOnOutsideContextMenu: true,
    ignoreAriaExpandedWithoutTrigger: true,
    dismissOnEscape: true,
    escapeCapture: true,
    dismissOnBlur: true,
    dismissOnResize: true,
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const focusAt = (index: number) => {
      setActiveIndex(index);
      itemRefs.current[index]?.focus();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isComposingKeyboardEvent(e)) return;
      const indices = selectableIndicesRef.current;
      if (indices.length === 0) return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const currentPos = indices.indexOf(activeIndexRef.current);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        const nextPos =
          currentPos === -1
            ? step > 0
              ? 0
              : indices.length - 1
            : (currentPos + step + indices.length) % indices.length;
        focusAt(indices[nextPos]);
        return;
      }

      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        focusAt(e.key === 'Home' ? indices[0] : indices[indices.length - 1]);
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
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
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
      aria-label={ariaLabel ?? t('上下文菜单', 'Context Menu')}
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
