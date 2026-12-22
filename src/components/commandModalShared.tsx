import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { isComposingKeyboardEvent, isEscapeDismissEvent } from '../utils/overlayUtils';
import { SearchIcon } from './ChromeIcons';

export const DEFAULT_MAX_VISIBLE_ITEMS = 100;
export const DEFAULT_HIGHER_OVERLAY_SELECTOR = '.beread-context-menu';

const isBoundaryChar = (ch: string | undefined): boolean =>
  ch === '/' || ch === ' ' || ch === '-' || ch === '_';

/**
 * Computes fuzzy match score for lowercase query `q` against lowercase target `t`.
 * Returns `Number.NEGATIVE_INFINITY` if `q` is not a subsequence of `t`.
 */
export function fuzzyScoreOrMiss(q: string, t: string): number {
  if (!q) return 1;

  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) {
    return 1200 - t.length;
  }
  if (exactIdx > 0) {
    const boundaryBonus = isBoundaryChar(t[exactIdx - 1]) ? 120 : 0;
    return 850 + boundaryBonus - exactIdx * 2 - t.length * 0.25;
  }

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      consecutive += 1;
      const isBoundary = ti === 0 || isBoundaryChar(t[ti - 1]);
      score += 20 + consecutive * 14 + (isBoundary ? 18 : 0);
      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  return qi < q.length ? Number.NEGATIVE_INFINITY : score - t.length * 0.2;
}

export function fuzzyScore(q: string, t: string): number {
  const raw = fuzzyScoreOrMiss(q, t);
  return raw === Number.NEGATIVE_INFINITY ? -1 : raw;
}

export interface TopKCollector<T> {
  peekWorst: () => T | undefined;
  push: (item: T) => void;
  toSortedArray: () => T[];
}

/**
 * Maintains the top `limit` items according to `compare` (where `compare(a, b) < 0`
 * means `a` ranks better than `b`) using a bounded worst-at-root binary heap.
 */
export function createTopKCollector<T>(
  limit: number,
  compare: (a: T, b: T) => number
): TopKCollector<T> {
  const heap: T[] = [];

  const swap = (a: number, b: number) => {
    const tmp = heap[a];
    heap[a] = heap[b];
    heap[b] = tmp;
  };

  const siftUp = (startIdx: number) => {
    let idx = startIdx;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (compare(heap[idx], heap[parent]) <= 0) break;
      swap(idx, parent);
      idx = parent;
    }
  };

  const siftDown = (startIdx: number) => {
    let idx = startIdx;
    const len = heap.length;
    while (true) {
      const left = (idx << 1) + 1;
      const right = left + 1;
      let worst = idx;
      if (left < len && compare(heap[left], heap[worst]) > 0) worst = left;
      if (right < len && compare(heap[right], heap[worst]) > 0) worst = right;
      if (worst === idx) break;
      swap(idx, worst);
      idx = worst;
    }
  };

  return {
    peekWorst: () => (limit > 0 && heap.length >= limit ? heap[0] : undefined),
    push: (item: T) => {
      if (limit <= 0) return;
      if (heap.length < limit) {
        heap.push(item);
        siftUp(heap.length - 1);
        return;
      }
      if (compare(item, heap[0]) < 0) {
        heap[0] = item;
        siftDown(0);
      }
    },
    toSortedArray: () => {
      heap.sort(compare);
      return heap;
    },
  };
}

export function rankFuzzyTopK<T>(
  items: readonly T[],
  rawQuery: string,
  limit: number,
  scoreItem: (item: T, queryLower: string) => number,
  tieBreak: (a: T, b: T) => number
): { visibleItems: T[]; totalMatches: number } {
  const trimmedLower = rawQuery.trim().toLowerCase();
  if (!trimmedLower) {
    return {
      visibleItems: items.length > limit ? items.slice(0, limit) : [...items],
      totalMatches: items.length,
    };
  }

  const topK = createTopKCollector<{ item: T; score: number }>(limit, (a, b) =>
    b.score !== a.score ? b.score - a.score : tieBreak(a.item, b.item)
  );
  let totalMatches = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const score = scoreItem(item, trimmedLower);
    if (score >= 0) {
      totalMatches += 1;
      const worst = topK.peekWorst();
      if (
        !worst ||
        score > worst.score ||
        (score === worst.score && tieBreak(item, worst.item) < 0)
      ) {
        topK.push({ item, score });
      }
    }
  }

  return {
    visibleItems: topK.toSortedArray().map((entry) => entry.item),
    totalMatches,
  };
}

export function renderHighlightedMatch(text: string, query: string): React.ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return text;
  const idx = text.toLowerCase().indexOf(trimmed.toLowerCase());
  if (idx < 0) return text;

  return (
    <>
      {text.slice(0, idx)}
      <mark className="beread-modal-search-mark">
        {text.slice(idx, idx + trimmed.length)}
      </mark>
      {text.slice(idx + trimmed.length)}
    </>
  );
}

export interface UseCommandModalNavigationOptions {
  itemCount: number;
  onClose: () => void;
  onConfirm: (index: number, forceNewTab: boolean) => void;
  canClose?: () => boolean;
  higherOverlaySelector?: string;
  focusKey?: string | number | null;
  resetSelectionKey?: unknown;
}

export interface UseCommandModalNavigationResult {
  selectedIndex: number;
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  inputRef: React.RefObject<HTMLInputElement | null>;
  itemRefs: React.MutableRefObject<Array<HTMLButtonElement | null>>;
  handleKeyDown: (e: React.KeyboardEvent) => void;
  handleBackdropMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void;
}

export function useCommandModalNavigation({
  itemCount,
  onClose,
  onConfirm,
  canClose,
  higherOverlaySelector = DEFAULT_HIGHER_OVERLAY_SELECTOR,
  focusKey,
  resetSelectionKey,
}: UseCommandModalNavigationOptions): UseCommandModalNavigationResult {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const canCloseRef = useRef(canClose);
  canCloseRef.current = canClose;
  const higherOverlaySelectorRef = useRef(higherOverlaySelector);
  higherOverlaySelectorRef.current = higherOverlaySelector;

  const tryHandleEscape = (nativeEvent: KeyboardEvent, reactEvent?: React.KeyboardEvent): boolean => {
    if (
      !isEscapeDismissEvent(nativeEvent, {
        higherOverlaySelector: higherOverlaySelectorRef.current,
      })
    ) {
      return false;
    }
    if (reactEvent) {
      reactEvent.preventDefault();
      reactEvent.stopPropagation();
    } else {
      nativeEvent.preventDefault();
      nativeEvent.stopPropagation();
    }
    nativeEvent.stopImmediatePropagation();
    if (!canCloseRef.current || canCloseRef.current()) {
      onCloseRef.current();
    }
    return true;
  };

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [focusKey]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [resetSelectionKey]);

  useEffect(() => {
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      tryHandleEscape(e);
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [higherOverlaySelector]);

  const effectiveSelectedIndex = itemCount > 0 ? Math.min(selectedIndex, itemCount - 1) : 0;

  useEffect(() => {
    itemRefs.current[effectiveSelectedIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [effectiveSelectedIndex]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isComposingKeyboardEvent(e)) return;

    if (e.key === 'Escape') {
      tryHandleEscape(e.nativeEvent, e);
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (itemCount > 0) {
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        setSelectedIndex(
          (prev) => (Math.min(prev, itemCount - 1) + delta + itemCount) % itemCount
        );
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      if (itemCount > 0) {
        onConfirm(effectiveSelectedIndex, e.metaKey || e.ctrlKey);
      }
    }
  };

  const handleBackdropMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && (!canCloseRef.current || canCloseRef.current())) {
      onCloseRef.current();
    }
  };

  return {
    selectedIndex: effectiveSelectedIndex,
    setSelectedIndex,
    inputRef,
    itemRefs,
    handleKeyDown,
    handleBackdropMouseDown,
  };
}

export interface CommandModalShellProps {
  ariaLabel: string;
  modalClassName: string;
  onBackdropMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  children: React.ReactNode;
}

export const CommandModalShell: React.FC<CommandModalShellProps> = ({
  ariaLabel,
  modalClassName,
  onBackdropMouseDown,
  onKeyDown,
  children,
}) =>
  createPortal(
    <div
      className="beread-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onMouseDown={onBackdropMouseDown}
    >
      <div className={`beread-modal ${modalClassName}`} onKeyDown={onKeyDown}>
        {children}
      </div>
    </div>,
    document.body
  );

export interface CommandModalSearchBarProps {
  className?: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean;
  trailing?: React.ReactNode;
}

export const CommandModalSearchBar: React.FC<CommandModalSearchBarProps> = ({
  className = 'beread-modal-header',
  inputRef,
  value,
  onChange,
  placeholder,
  ariaLabel,
  disabled,
  trailing,
}) => {
  const { t } = useI18n();
  return (
    <div className={className}>
      <SearchIcon size={15} className="beread-move-modal-item-icon" />
      <input
        ref={inputRef}
        type="text"
        className="beread-modal-input"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
      />
      {trailing}
      <kbd className="beread-modal-kbd" title={t('按 Esc 关闭', 'Press Esc to close')}>
        Esc
      </kbd>
    </div>
  );
};

export const CommandModalFooter: React.FC<{
  hint: React.ReactNode;
  meta: React.ReactNode;
}> = ({ hint, meta }) => (
  <div className="beread-modal-footer">
    <span>{hint}</span>
    <span>{meta}</span>
  </div>
);

export interface CommandModalListProps<T> {
  items: readonly T[];
  getKey: (item: T, index: number) => React.Key;
  selectedIndex: number;
  onHoverIndex: (index: number) => void;
  onSelectItem: (item: T, forceNewTab: boolean) => void;
  itemRefs: React.MutableRefObject<Array<HTMLButtonElement | null>>;
  ariaLabel: string;
  listClassName?: string;
  itemClassName?: string;
  isItemCurrent?: (item: T) => boolean;
  disabled?: boolean;
  supportMiddleClick?: boolean;
  emptyContent?: React.ReactNode;
  renderItem: (item: T, index: number, isSelected: boolean) => React.ReactNode;
}

export function CommandModalList<T>({
  items,
  getKey,
  selectedIndex,
  onHoverIndex,
  onSelectItem,
  itemRefs,
  ariaLabel,
  listClassName = 'beread-modal-results',
  itemClassName,
  isItemCurrent,
  disabled,
  supportMiddleClick = false,
  emptyContent,
  renderItem,
}: CommandModalListProps<T>): React.ReactElement {
  if (itemRefs.current.length > items.length) {
    itemRefs.current.length = items.length;
  }

  return (
    <div className={listClassName} role="listbox" aria-label={ariaLabel}>
      {emptyContent != null
        ? emptyContent
        : items.map((item, idx) => {
            const isHighlighted = idx === selectedIndex;
            const isCurrent = isItemCurrent ? isItemCurrent(item) : false;
            const baseClassName = itemClassName
              ? `beread-modal-item ${itemClassName}`
              : 'beread-modal-item';
            const className = `${baseClassName}${isHighlighted ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}`;

            return (
              <button
                key={getKey(item, idx)}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={isHighlighted}
                disabled={disabled}
                className={className}
                onMouseEnter={() => {
                  if (selectedIndex !== idx) onHoverIndex(idx);
                }}
                onMouseDown={
                  supportMiddleClick
                    ? (e) => {
                        if (e.button === 1) e.preventDefault();
                      }
                    : undefined
                }
                onAuxClick={
                  supportMiddleClick
                    ? (e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          onSelectItem(item, true);
                        }
                      }
                    : undefined
                }
                onClick={(e) =>
                  onSelectItem(item, supportMiddleClick ? e.metaKey || e.ctrlKey : false)
                }
              >
                {renderItem(item, idx, isHighlighted)}
              </button>
            );
          })}
    </div>
  );
}
