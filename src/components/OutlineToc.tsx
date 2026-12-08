import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PinIcon } from './ChromeIcons';
import {
  extractDocumentOutline,
  type OutlineHeadingItem,
} from '../utils/outlineParser';
import '../styles/outlineAndFind.css';
import { useAgentStore } from '../stores/agentStore';

export interface OutlineTocProps {
  content: string;
  activeHeadingId?: string | null;
  activeLine?: number | null;
  onSelectHeading: (item: OutlineHeadingItem) => void;
  hidden?: boolean;
}

const MAX_VISIBLE_TICKS = 36;
const HOVER_CLOSE_DELAY_MS = 120;

function getTickWidthPx(level: OutlineHeadingItem['level']): number {
  if (level === 1) return 16;
  if (level === 2) return 12;
  if (level === 3) return 9;
  return 6;
}

interface TickEntry {
  heading: OutlineHeadingItem;
  headingIndex: number;
}

function selectVisibleTicks(headings: OutlineHeadingItem[]): TickEntry[] {
  if (headings.length <= MAX_VISIBLE_TICKS) {
    return headings.map((heading, headingIndex) => ({ heading, headingIndex }));
  }

  const result: TickEntry[] = [];
  const lastIdx = headings.length - 1;
  for (let slot = 0; slot < MAX_VISIBLE_TICKS; slot++) {
    const headingIndex = Math.round((slot * lastIdx) / (MAX_VISIBLE_TICKS - 1));
    result.push({ heading: headings[headingIndex], headingIndex });
  }
  return result;
}

const OutlineTocInner: React.FC<OutlineTocProps> = ({
  content,
  activeHeadingId,
  activeLine,
  onSelectHeading,
  hidden = false,
}) => {
  const headings = useMemo(() => extractDocumentOutline(content), [content]);
  const assistantOpen = useAgentStore((s) => s.assistantOpen);
  const assistantLayout = useAgentStore((s) => s.assistantLayout);
  const suppressForFloatingAssistant =
    assistantOpen && assistantLayout === 'floating';

  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const railRef = useRef<HTMLElement | null>(null);
  const tickButtonRef = useRef<HTMLButtonElement | null>(null);
  const pinButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const activeIdx = useMemo(() => {
    if (headings.length === 0) return -1;

    if (activeHeadingId) {
      const idMatch = headings.findIndex((item) => item.id === activeHeadingId);
      if (idMatch >= 0) return idMatch;
    }

    if (activeLine != null) {
      let matched = 0;
      for (let i = 0; i < headings.length; i++) {
        if (headings[i].line <= activeLine) {
          matched = i;
        } else {
          break;
        }
      }
      return matched;
    }

    return 0;
  }, [headings, activeHeadingId, activeLine]);

  const minLevel = useMemo(() => {
    if (headings.length === 0) return 1;
    let min = 6;
    for (const h of headings) {
      if (h.level < min) min = h.level;
    }
    return min;
  }, [headings]);

  const visibleTicks = useMemo(() => selectVisibleTicks(headings), [headings]);

  const activeTickSlot = useMemo(() => {
    if (visibleTicks.length === 0 || activeIdx < 0) return -1;
    let bestSlot = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < visibleTicks.length; i++) {
      const dist = Math.abs(visibleTicks[i].headingIndex - activeIdx);
      if (dist < bestDist) {
        bestDist = dist;
        bestSlot = i;
      }
    }
    return bestSlot;
  }, [visibleTicks, activeIdx]);

  const isOpen = pinned || hovered;

  useEffect(() => {
    if (!isOpen || document.activeElement !== tickButtonRef.current) return;
    pinButtonRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || activeIdx < 0) return;
    itemRefs.current[activeIdx]?.scrollIntoView({ block: 'nearest' });
  }, [isOpen, activeIdx]);

  useEffect(() => {
    if (!isOpen || pinned) return;

    const dismiss = () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      const rail = railRef.current;
      const active = document.activeElement;
      if (rail && active instanceof HTMLElement && rail.contains(active)) {
        active.blur();
      }
      setHovered(false);
    };

    const handleOutsidePointerDown = (event: Event) => {
      const rail = railRef.current;
      if (!rail) return;
      const target = event.target;
      if (target instanceof Node && !rail.contains(target)) {
        dismiss();
      }
    };

    const handleWindowBlur = () => {
      dismiss();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (
        document.querySelector(
          '.beread-context-menu, .beread-popover-menu, .beread-modal-backdrop, .beread-vault-switcher, .beread-find-bar, .beread-settings-overlay.is-open'
        )
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const shouldRestoreFocus = railRef.current?.contains(document.activeElement);
      dismiss();
      if (shouldRestoreFocus) {
        tickButtonRef.current?.focus({ preventScroll: true });
      }
    };

    document.addEventListener('pointerdown', handleOutsidePointerDown, true);
    document.addEventListener('mousedown', handleOutsidePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      document.removeEventListener('mousedown', handleOutsidePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [isOpen, pinned]);

  if (hidden || headings.length < 2) {
    return null;
  }

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const hasKeyboardFocusInsideRail = (): boolean => {
    const rail = railRef.current;
    const active = document.activeElement;
    if (!rail || !(active instanceof HTMLElement) || !rail.contains(active)) {
      return false;
    }
    try {
      return active.matches(':focus-visible');
    } catch {
      return false;
    }
  };

  const handleMouseEnter = () => {
    clearCloseTimer();
    setHovered(true);
  };

  const handleMouseLeave = () => {
    if (pinned || hasKeyboardFocusInsideRail()) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHovered(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handleBlur = (event: React.FocusEvent<HTMLElement>) => {
    if (pinned) return;
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    if (event.currentTarget.matches(':hover')) return;
    clearCloseTimer();
    setHovered(false);
  };

  const handleTogglePin = () => {
    clearCloseTimer();
    setPinned((prev) => !prev);
  };

  return (
    <nav
      ref={railRef}
      className={`beread-outline-rail${isOpen ? ' is-open' : ''}${pinned ? ' is-pinned' : ''}`}
      aria-label="文档目录"
      aria-hidden={suppressForFloatingAssistant && !isOpen ? true : undefined}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={clearCloseTimer}
      onBlur={handleBlur}
    >
      <button
        ref={tickButtonRef}
        type="button"
        className="beread-outline-ticks"
        aria-label="展开文档目录"
        aria-expanded={isOpen}
        aria-hidden={isOpen || suppressForFloatingAssistant}
        tabIndex={isOpen || suppressForFloatingAssistant ? -1 : 0}
        onClick={() => {
          clearCloseTimer();
          setHovered(true);
        }}
      >
        {visibleTicks.map((tick, slot) => {
          const isActive = slot === activeTickSlot;
          return (
            <span
              key={`${tick.heading.id}:${tick.heading.line}:${slot}`}
              className={`beread-outline-tick${isActive ? ' is-active' : ''}`}
              style={{ width: `${getTickWidthPx(tick.heading.level)}px` }}
            />
          );
        })}
      </button>

      {isOpen && (
        <div
          className="beread-outline-popover"
          role="region"
          aria-label="目录列表"
          data-blocking-overlay={pinned ? undefined : 'true'}
        >
          <div className="beread-outline-header">
            <span className="beread-outline-title">目录</span>
            <button
              ref={pinButtonRef}
              type="button"
              className={`beread-outline-pin-btn${pinned ? ' is-pinned' : ''}`}
              aria-label={pinned ? '取消固定目录' : '固定目录'}
              aria-pressed={pinned}
              title={pinned ? '取消固定目录' : '固定目录'}
              onClick={(e) => {
                if (e.detail !== 0) {
                  e.currentTarget.blur();
                }
                handleTogglePin();
              }}
            >
              <PinIcon size={12} />
            </button>
          </div>

          <div className="beread-outline-list" role="list">
            {headings.map((item, idx) => {
              const isActive = idx === activeIdx;
              const indentPx = Math.max(0, item.level - minLevel) * 12;
              return (
                <button
                  key={`${item.id}:${item.line}`}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="listitem"
                  className={`beread-outline-item${isActive ? ' is-active' : ''}`}
                  style={{ paddingLeft: `${10 + indentPx}px` }}
                  aria-current={isActive ? 'location' : undefined}
                  title={item.text}
                  onClick={(e) => {
                    if (e.detail !== 0) {
                      e.currentTarget.blur();
                    }
                    onSelectHeading(item);
                  }}
                >
                  <span className="beread-outline-item-label">{item.text}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </nav>
  );
};

export const OutlineToc = React.memo(OutlineTocInner);
OutlineToc.displayName = 'OutlineToc';
