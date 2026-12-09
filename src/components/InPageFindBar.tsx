import React, { useLayoutEffect, useRef } from 'react';
import { ChevronDownIcon, CloseIcon } from './ChromeIcons';
import {
  HIGHER_OVERLAY_SELECTORS,
  isComposingKeyboardEvent,
  useOverlayDismiss,
} from '../utils/overlayUtils';
import '../styles/outlineAndFind.css';

export interface TextMatchSpan {
  from: number;
  to: number;
  line: number;
}

export const MAX_TEXT_MATCHES = 5000;

function collectDirectMatches(
  haystack: string,
  needle: string,
  maxMatches: number
): Array<{ from: number; to: number }> {
  const needleLen = needle.length;
  const out: Array<{ from: number; to: number }> = [];
  let pos = 0;
  while (pos <= haystack.length - needleLen && out.length < maxMatches) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    const to = idx + needleLen;
    out.push({ from: idx, to });
    pos = to;
  }
  return out;
}

/**
 * Finds non-overlapping substring matches in `rawText` (without CRLF normalization),
 * mapping case-folded indices back to exact code-point boundaries in `rawText`
 * even when `.toLowerCase()` changes string UTF-16 length (e.g. `İ` -> `i\u0307`).
 */
export function findRawUtf16Matches(
  rawText: string,
  rawQuery: string,
  caseSensitive = false,
  maxMatches = MAX_TEXT_MATCHES
): Array<{ from: number; to: number }> {
  if (!rawQuery || !rawText || maxMatches <= 0) return [];

  if (caseSensitive) {
    return collectDirectMatches(rawText, rawQuery, maxMatches);
  }

  const needle = rawQuery.toLowerCase();
  const needleLen = needle.length;
  if (needleLen === 0) return [];

  const haystack = rawText.toLowerCase();
  if (haystack.length === rawText.length) {
    return collectDirectMatches(haystack, needle, maxMatches);
  }

  const foldedChunks: string[] = [];
  const boundaryPairs: Array<{ foldedOffset: number; origOffset: number }> = [];
  let foldedLen = 0;
  for (let i = 0; i < rawText.length; ) {
    const cp = rawText.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = step === 2 ? rawText.slice(i, i + 2) : rawText.charAt(i);
    const folded = ch.toLowerCase();
    boundaryPairs.push({ foldedOffset: foldedLen, origOffset: i });
    foldedChunks.push(folded);
    foldedLen += folded.length;
    i += step;
  }
  boundaryPairs.push({ foldedOffset: foldedLen, origOffset: rawText.length });

  const foldedHaystack = foldedChunks.join('');
  const foldedToOrig = new Int32Array(foldedLen + 1).fill(-1);
  for (let i = 0; i < boundaryPairs.length; i++) {
    const pair = boundaryPairs[i];
    foldedToOrig[pair.foldedOffset] = pair.origOffset;
  }

  const out: Array<{ from: number; to: number }> = [];
  let searchPos = 0;
  while (searchPos <= foldedHaystack.length - needleLen && out.length < maxMatches) {
    const idx = foldedHaystack.indexOf(needle, searchPos);
    if (idx === -1) break;
    const endFolded = idx + needleLen;
    const origFrom = foldedToOrig[idx];
    const origTo = endFolded <= foldedLen ? foldedToOrig[endFolded] : -1;
    if (origFrom < 0 || origTo < 0 || origTo <= origFrom) {
      searchPos = idx + 1;
      continue;
    }
    out.push({ from: origFrom, to: origTo });
    searchPos = endFolded;
  }
  return out;
}

/**
 * Finds all non-overlapping substring matches in LF-normalized text with
 * 1-based line numbers. Returns an empty array when query is empty, and caps
 * results at `maxMatches` (default 5000; pass `Infinity` for Replace All).
 */
export function findTextMatches(
  text: string,
  query: string,
  caseSensitive = false,
  maxMatches = MAX_TEXT_MATCHES
): TextMatchSpan[] {
  if (!query || !text || maxMatches <= 0) return [];

  const normalizedText = text.replace(/\r\n?/g, '\n');
  const normalizedQuery = query.replace(/\r\n?/g, '\n');
  if (!normalizedQuery) return [];

  const rawSpans = findRawUtf16Matches(normalizedText, normalizedQuery, caseSensitive, maxMatches);
  if (rawSpans.length === 0) return [];

  const matches: TextMatchSpan[] = [];
  let lineScanPos = 0;
  let currentLine = 1;

  for (let i = 0; i < rawSpans.length; i++) {
    const span = rawSpans[i];
    while (lineScanPos < span.from) {
      if (normalizedText.charCodeAt(lineScanPos) === 10) currentLine += 1;
      lineScanPos += 1;
    }
    matches.push({ from: span.from, to: span.to, line: currentLine });
  }

  return matches;
}

export interface InPageFindBarProps {
  open: boolean;
  showReplace?: boolean;
  seedQuery?: string;
  openSeq?: number;
  canReplace?: boolean;
  matchCount: number;
  activeMatchIndex: number; // 0-based, or -1 when none
  query: string;
  replaceText?: string;
  caseSensitive: boolean;
  onQueryChange: (q: string) => void;
  onReplaceTextChange?: (r: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleReplace?: () => void;
  onFindNext: () => void;
  onFindPrev: () => void;
  onReplaceCurrent?: () => void;
  onReplaceAll?: () => void;
  onClose: () => void;
}

export const InPageFindBar: React.FC<InPageFindBarProps> = ({
  open,
  showReplace = false,
  seedQuery,
  openSeq,
  canReplace = false,
  matchCount,
  activeMatchIndex,
  query,
  replaceText = '',
  caseSensitive,
  onQueryChange,
  onReplaceTextChange,
  onToggleCaseSensitive,
  onToggleReplace,
  onFindNext,
  onFindPrev,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}) => {
  const barRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const lastSeedSeqRef = useRef<number | undefined>(undefined);
  const userEditedSinceOpenRef = useRef(false);
  const pendingSeedSelectRef = useRef<string | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;
  const queryRef = useRef(query);
  queryRef.current = query;
  const seedQueryRef = useRef(seedQuery);
  seedQueryRef.current = seedQuery;

  const focusFindInput = (selectText: boolean) => {
    const input = findInputRef.current;
    if (!input) return;
    input.focus();
    if (selectText && input.value.length > 0) {
      input.select();
    }
  };

  useOverlayDismiss({
    enabled: open,
    onDismiss: () => onCloseRef.current(),
    dismissOnOutsidePointerDown: false,
    dismissOnEscape: true,
    escapeCapture: true,
    stopImmediateEscapePropagation: true,
    requirePlainEscape: true,
    ignoreDefaultPreventedEscape: true,
    higherOverlaySelector: HIGHER_OVERLAY_SELECTORS.findBar,
    dismissOnBlur: false,
    dismissOnResize: false,
  });

  useLayoutEffect(() => {
    if (!open) {
      userEditedSinceOpenRef.current = false;
      pendingSeedSelectRef.current = null;
      return;
    }

    userEditedSinceOpenRef.current = false;

    const currentSeed = seedQueryRef.current;
    const nextSeed =
      openSeq !== undefined &&
      openSeq !== lastSeedSeqRef.current &&
      typeof currentSeed === 'string' &&
      currentSeed.length > 0 &&
      currentSeed !== queryRef.current
        ? currentSeed
        : null;

    if (openSeq !== undefined) {
      lastSeedSeqRef.current = openSeq;
    }

    if (nextSeed !== null) {
      pendingSeedSelectRef.current = nextSeed;
      onQueryChangeRef.current(nextSeed);
    } else {
      pendingSeedSelectRef.current = null;
    }

    focusFindInput(nextSeed === null);

    const frame = window.requestAnimationFrame(() => {
      if (userEditedSinceOpenRef.current) return;
      if (barRef.current?.contains(document.activeElement)) return;
      focusFindInput(pendingSeedSelectRef.current === null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, openSeq]);

  useLayoutEffect(() => {
    if (!open) return;
    const pendingSeed = pendingSeedSelectRef.current;
    if (pendingSeed === null || query !== pendingSeed) return;
    pendingSeedSelectRef.current = null;
    if (!userEditedSinceOpenRef.current) {
      focusFindInput(true);
    }
  }, [open, query]);

  if (!open) return null;

  const isReplaceExpanded = showReplace && canReplace;
  const hasMatches = matchCount > 0;
  const matchBadgeText =
    matchCount > 0
      ? `${activeMatchIndex >= 0 ? activeMatchIndex + 1 : 0} / ${matchCount}`
      : query.length > 0
        ? '0 结果'
        : '';

  const markUserEdited = () => {
    userEditedSinceOpenRef.current = true;
    pendingSeedSelectRef.current = null;
  };

  const handleInputKeyDown = (
    e: React.KeyboardEvent<HTMLInputElement>,
    onEnter: (ev: React.KeyboardEvent<HTMLInputElement>) => void
  ) => {
    if (isComposingKeyboardEvent(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      onEnter(e);
    }
  };

  return (
    <div
      ref={barRef}
      className={`beread-find-bar${isReplaceExpanded ? ' has-replace' : ''}`}
      role="search"
      aria-label="文档内查找与替换"
    >
      <div className="beread-find-row">
        <button
          type="button"
          className={`beread-find-icon-btn beread-find-toggle-btn${isReplaceExpanded ? ' is-expanded' : ''}`}
          aria-label={isReplaceExpanded ? '收起替换' : '展开替换'}
          aria-expanded={isReplaceExpanded}
          title={canReplace ? '切换替换栏' : '切换到编辑模式以替换'}
          disabled={!canReplace}
          onClick={onToggleReplace}
        >
          <ChevronDownIcon size={12} />
        </button>

        <div className="beread-find-input-wrap">
          <input
            ref={findInputRef}
            type="text"
            className="beread-find-input"
            value={query}
            onChange={(e) => {
              markUserEdited();
              onQueryChange(e.target.value);
            }}
            onCompositionStart={markUserEdited}
            onKeyDown={(e) =>
              handleInputKeyDown(e, (ev) => (ev.shiftKey ? onFindPrev() : onFindNext()))
            }
            placeholder="查找…"
            aria-label="查找文本"
            spellCheck={false}
          />
          {matchBadgeText && (
            <span
              className={`beread-find-badge${matchCount === 0 ? ' is-empty' : ''}`}
              aria-live="polite"
            >
              {matchBadgeText}
            </span>
          )}
        </div>

        <button
          type="button"
          className={`beread-find-icon-btn beread-find-case-btn${caseSensitive ? ' is-active' : ''}`}
          aria-label="区分大小写"
          aria-pressed={caseSensitive}
          title="区分大小写"
          onClick={onToggleCaseSensitive}
        >
          Aa
        </button>

        <button
          type="button"
          className="beread-find-icon-btn"
          aria-label="上一个匹配"
          title="上一个 (Shift+Enter)"
          disabled={!hasMatches}
          onClick={onFindPrev}
        >
          <ChevronDownIcon size={12} className="beread-find-prev-icon" />
        </button>

        <button
          type="button"
          className="beread-find-icon-btn"
          aria-label="下一个匹配"
          title="下一个 (Enter)"
          disabled={!hasMatches}
          onClick={onFindNext}
        >
          <ChevronDownIcon size={12} />
        </button>

        <button
          type="button"
          className="beread-find-icon-btn"
          aria-label="关闭查找栏"
          title="关闭 (Esc)"
          onClick={onClose}
        >
          <CloseIcon size={12} />
        </button>
      </div>

      {isReplaceExpanded && (
        <div className="beread-find-row is-replace">
          <span className="beread-find-toggle-spacer" aria-hidden="true" />

          <div className="beread-find-input-wrap">
            <input
              type="text"
              className="beread-find-input"
              value={replaceText}
              onChange={(e) => onReplaceTextChange?.(e.target.value)}
              onKeyDown={(e) =>
                handleInputKeyDown(e, (ev) =>
                  ev.metaKey || ev.ctrlKey ? onReplaceAll?.() : onReplaceCurrent?.()
                )
              }
              placeholder="替换为…"
              aria-label="替换为"
              spellCheck={false}
            />
          </div>

          <button
            type="button"
            className="beread-find-action-btn"
            disabled={!hasMatches || activeMatchIndex < 0}
            title="替换当前项 (Enter)"
            onClick={onReplaceCurrent}
          >
            替换
          </button>

          <button
            type="button"
            className="beread-find-action-btn"
            disabled={!hasMatches}
            title="全部替换 (⌘/Ctrl+Enter)"
            onClick={onReplaceAll}
          >
            全部
          </button>
        </div>
      )}
    </div>
  );
};
