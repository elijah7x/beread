import React, { useLayoutEffect, useRef } from 'react';
import { useI18n } from '../i18n';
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

function buildLowerCaseOffsetMap(rawText: string, foldedHaystack: string): Int32Array {
  const foldedLen = foldedHaystack.length;
  const foldedToOrig = new Int32Array(foldedLen + 1).fill(-1);

  // Fast pass: accumulate per-code-point `.toLowerCase()` UTF-16 lengths against the
  // whole-string `foldedHaystack`. Context-sensitive standard Unicode rules (e.g. Greek
  // final sigma `ΟΣ` -> `ος`) preserve UTF-16 length (1 -> 1), so boundary offsets align
  // 1:1 with `foldedHaystack` without re-folding characters in isolation.
  let foldedPos = 0;
  for (let i = 0; i < rawText.length; ) {
    const cp = rawText.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = step === 2 ? rawText.slice(i, i + 2) : rawText.charAt(i);
    if (foldedPos <= foldedLen) {
      foldedToOrig[foldedPos] = i;
    }
    foldedPos += ch.toLowerCase().length;
    i += step;
  }
  if (foldedPos === foldedLen) {
    foldedToOrig[foldedLen] = rawText.length;
    return foldedToOrig;
  }

  // General fallback for any context-sensitive length-changing case fold: split on
  // invariant ASCII non-letter breaks (<= 0x40) so contextual runs stay whole when folded.
  foldedToOrig.fill(-1);
  foldedToOrig[0] = 0;
  let segFoldedPos = 0;
  let segStart = 0;
  for (let i = 0; i <= rawText.length; ) {
    const atEnd = i === rawText.length;
    const isBreak = !atEnd && rawText.charCodeAt(i) <= 0x40;
    if (atEnd || isBreak) {
      if (i > segStart) {
        const seg = rawText.slice(segStart, i);
        const segFolded = seg.toLowerCase();
        if (segFolded.length === seg.length) {
          for (let k = 0; k < seg.length; ) {
            const cp = seg.codePointAt(k)!;
            const step = cp > 0xffff ? 2 : 1;
            if (segFoldedPos + k <= foldedLen) {
              foldedToOrig[segFoldedPos + k] = segStart + k;
            }
            k += step;
          }
        } else {
          let subFolded = 0;
          for (let k = 0; k < seg.length; ) {
            const cp = seg.codePointAt(k)!;
            const step = cp > 0xffff ? 2 : 1;
            const ch = step === 2 ? seg.slice(k, k + 2) : seg.charAt(k);
            if (segFoldedPos + subFolded <= foldedLen) {
              foldedToOrig[segFoldedPos + subFolded] = segStart + k;
            }
            subFolded += ch.toLowerCase().length;
            k += step;
          }
        }
        segFoldedPos += segFolded.length;
      }
      if (!atEnd) {
        if (segFoldedPos <= foldedLen) {
          foldedToOrig[segFoldedPos] = i;
        }
        segFoldedPos += 1;
        i += 1;
        segStart = i;
      } else {
        break;
      }
    } else {
      const cp = rawText.codePointAt(i)!;
      i += cp > 0xffff ? 2 : 1;
    }
  }
  foldedToOrig[foldedLen] = rawText.length;
  return foldedToOrig;
}

/**
 * Finds non-overlapping substring matches in `rawText` (without CRLF normalization),
 * mapping case-folded indices back to exact code-point boundaries in `rawText`
 * even when `.toLowerCase()` changes string UTF-16 length (e.g. `İ` -> `i\u0307`)
 * alongside context-sensitive casing (e.g. Greek final sigma `ΟΣ` -> `ος`).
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

  const foldedLen = haystack.length;
  const foldedToOrig = buildLowerCaseOffsetMap(rawText, haystack);

  const out: Array<{ from: number; to: number }> = [];
  let searchPos = 0;
  while (searchPos <= foldedLen - needleLen && out.length < maxMatches) {
    const idx = haystack.indexOf(needle, searchPos);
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
  const { t } = useI18n();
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
        ? t('0 结果', '0 results')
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
      aria-label={t('文档内查找与替换', 'Find and Replace in Document')}
    >
      <div className="beread-find-row">
        <button
          type="button"
          className={`beread-find-icon-btn beread-find-toggle-btn${isReplaceExpanded ? ' is-expanded' : ''}`}
          aria-label={isReplaceExpanded ? t('收起替换', 'Hide Replace') : t('展开替换', 'Show Replace')}
          aria-expanded={isReplaceExpanded}
          title={canReplace ? t('切换替换栏', 'Toggle Replace') : t('切换到编辑模式以替换', 'Switch to Edit mode to replace')}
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
            placeholder={t('查找…', 'Find…')}
            aria-label={t('查找文本', 'Find text')}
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
          aria-label={t('区分大小写', 'Match Case')}
          aria-pressed={caseSensitive}
          title={t('区分大小写', 'Match Case')}
          onClick={onToggleCaseSensitive}
        >
          Aa
        </button>

        <button
          type="button"
          className="beread-find-icon-btn"
          aria-label={t('上一个匹配', 'Previous Match')}
          title={t('上一个 (Shift+Enter)', 'Previous (Shift+Enter)')}
          disabled={!hasMatches}
          onClick={onFindPrev}
        >
          <ChevronDownIcon size={12} className="beread-find-prev-icon" />
        </button>

        <button
          type="button"
          className="beread-find-icon-btn"
          aria-label={t('下一个匹配', 'Next Match')}
          title={t('下一个 (Enter)', 'Next (Enter)')}
          disabled={!hasMatches}
          onClick={onFindNext}
        >
          <ChevronDownIcon size={12} />
        </button>

        <button
          type="button"
          className="beread-find-icon-btn"
          aria-label={t('关闭查找栏', 'Close Find Bar')}
          title={t('关闭 (Esc)', 'Close (Esc)')}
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
              placeholder={t('替换为…', 'Replace with…')}
              aria-label={t('替换为', 'Replace with')}
              spellCheck={false}
            />
          </div>

          <button
            type="button"
            className="beread-find-action-btn"
            disabled={!hasMatches || activeMatchIndex < 0}
            title={t('替换当前项 (Enter)', 'Replace Current (Enter)')}
            onClick={onReplaceCurrent}
          >
            {t('替换', 'Replace')}
          </button>

          <button
            type="button"
            className="beread-find-action-btn"
            disabled={!hasMatches}
            title={t('全部替换 (⌘/Ctrl+Enter)', 'Replace All (⌘/Ctrl+Enter)')}
            onClick={onReplaceAll}
          >
            {t('全部', 'All')}
          </button>
        </div>
      )}
    </div>
  );
};
