import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { PinIcon } from './ChromeIcons';
import { useAgentStore } from '../stores/agentStore';
import { extractDocumentOutline, type OutlineHeadingItem } from '../utils/outlineParser';
import { HIGHER_OVERLAY_SELECTORS, useOverlayDismiss } from '../utils/overlayUtils';
import '../styles/outlineAndFind.css';

export interface OutlineTocProps {
  content: string;
  activeHeadingId?: string | null;
  activeLine?: number | null;
  onSelectHeading: (item: OutlineHeadingItem) => void;
  hidden?: boolean;
}

const MAX_VISIBLE_TICKS = 36;
const HOVER_CLOSE_DELAY_MS = 120;
const TICK_WIDTH_BY_LEVEL = [16, 12, 9] as const;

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

function blurIfPointerClick(event: React.MouseEvent<HTMLButtonElement>): void {
  if (event.detail !== 0) {
    event.currentTarget.blur();
  }
}

const OutlineTocInner: React.FC<OutlineTocProps> = ({
  content,
  activeHeadingId,
  activeLine,
  onSelectHeading,
  hidden = false,
}) => {
  const { t } = useI18n();
  const headings = useMemo(() => extractDocumentOutline(content), [content]);
  const isFloatingAssistantOpen = useAgentStore(
    (s) => s.assistantOpen && s.assistantLayout !== 'sidebar'
  );

  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const railRef = useRef<HTMLElement | null>(null);
  const tickButtonRef = useRef<HTMLButtonElement | null>(null);
  const pinButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const setHoverOpen = (next: boolean) => {
    clearCloseTimer();
    setHovered(next);
  };

  const getFocusedRailElement = (): HTMLElement | null => {
    const rail = railRef.current;
    const active = document.activeElement;
    return rail && active instanceof HTMLElement && rail.contains(active) ? active : null;
  };

  useEffect(() => () => clearCloseTimer(), []);

  useEffect(() => {
    if (isFloatingAssistantOpen) {
      clearCloseTimer();
      setHovered(false);
    }
  }, [isFloatingAssistantOpen]);

  const activeIdx = useMemo(() => {
    if (headings.length === 0) return -1;

    if (activeHeadingId) {
      const idMatch = headings.findIndex((item) => item.id === activeHeadingId);
      if (idMatch >= 0) return idMatch;
    }

    if (activeLine != null) {
      let matched = 0;
      for (let i = 0; i < headings.length; i++) {
        if (headings[i].line <= activeLine) matched = i;
        else break;
      }
      return matched;
    }

    return 0;
  }, [headings, activeHeadingId, activeLine]);

  const minLevel = useMemo(
    () =>
      headings.length === 0
        ? 1
        : headings.reduce((min, h) => (h.level < min ? h.level : min), 6),
    [headings]
  );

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

  useOverlayDismiss({
    enabled: isOpen && !pinned,
    containerRef: railRef,
    onDismiss: (reason) => {
      const focusedInside = getFocusedRailElement();
      const shouldRestoreFocus = reason === 'escape' && focusedInside !== null;
      focusedInside?.blur();
      setHoverOpen(false);
      if (shouldRestoreFocus) {
        tickButtonRef.current?.focus({ preventScroll: true });
      }
    },
    dismissOnOutsidePointerDown: true,
    dismissOnOutsideMouseDown: true,
    dismissOnEscape: true,
    escapeCapture: false,
    requirePlainEscape: true,
    ignoreDefaultPreventedEscape: true,
    higherOverlaySelector: HIGHER_OVERLAY_SELECTORS.outline,
    dismissOnBlur: true,
    dismissOnResize: false,
  });

  if (hidden || isFloatingAssistantOpen || headings.length < 2) {
    return null;
  }

  const hasKeyboardFocusInsideRail = (): boolean => {
    const focusedInside = getFocusedRailElement();
    if (!focusedInside) return false;
    try {
      return focusedInside.matches(':focus-visible');
    } catch {
      return false;
    }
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
    setHoverOpen(false);
  };

  return (
    <nav
      ref={railRef}
      className={`beread-outline-rail${isOpen ? ' is-open' : ''}${pinned ? ' is-pinned' : ''}`}
      aria-label={t('文档目录', 'Table of Contents')}
      onMouseEnter={() => setHoverOpen(true)}
      onMouseLeave={handleMouseLeave}
      onFocus={clearCloseTimer}
      onBlur={handleBlur}
    >
      <button
        ref={tickButtonRef}
        type="button"
        className="beread-outline-ticks"
        aria-label={t('展开文档目录', 'Expand Table of Contents')}
        aria-expanded={isOpen}
        aria-hidden={isOpen}
        tabIndex={isOpen ? -1 : 0}
        onClick={() => setHoverOpen(true)}
      >
        {visibleTicks.map((tick, slot) => (
          <span
            key={`${tick.heading.id}:${tick.heading.line}:${slot}`}
            className={`beread-outline-tick${slot === activeTickSlot ? ' is-active' : ''}`}
            style={{ width: `${TICK_WIDTH_BY_LEVEL[tick.heading.level - 1] ?? 6}px` }}
          />
        ))}
      </button>

      {isOpen && (
        <div
          className="beread-outline-popover"
          role="region"
          aria-label={t('目录列表', 'Outline Headings')}
          data-blocking-overlay={pinned ? undefined : 'true'}
        >
          <div className="beread-outline-header">
            <span className="beread-outline-title">{t('目录', 'Outline')}</span>
            <button
              ref={pinButtonRef}
              type="button"
              className={`beread-outline-pin-btn${pinned ? ' is-pinned' : ''}`}
              aria-label={pinned ? t('取消固定目录', 'Unpin Outline') : t('固定目录', 'Pin Outline')}
              aria-pressed={pinned}
              title={pinned ? t('取消固定目录', 'Unpin Outline') : t('固定目录', 'Pin Outline')}
              onClick={(e) => {
                blurIfPointerClick(e);
                clearCloseTimer();
                setPinned((prev) => !prev);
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
                    blurIfPointerClick(e);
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
