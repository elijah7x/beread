import React, { useEffect, useRef } from 'react';
import { ChevronDownIcon, CloseIcon } from './ChromeIcons';
import '../styles/outlineAndFind.css';

export interface TextMatchSpan {
  from: number;
  to: number;
  line: number;
}

export const MAX_TEXT_MATCHES = 5000;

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
    const qLen = rawQuery.length;
    const out: Array<{ from: number; to: number }> = [];
    let pos = 0;
    while (pos <= rawText.length - qLen && out.length < maxMatches) {
      const idx = rawText.indexOf(rawQuery, pos);
      if (idx === -1) break;
      const to = idx + qLen;
      out.push({ from: idx, to });
      pos = to;
    }
    return out;
  }

  const needle = rawQuery.toLowerCase();
  const needleLen = needle.length;
  if (needleLen === 0) return [];

  const haystack = rawText.toLowerCase();
  if (haystack.length === rawText.length) {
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

  const rawSpans = findRawUtf16Matches(
    normalizedText,
    normalizedQuery,
    caseSensitive,
    maxMatches
  );
  if (rawSpans.length === 0) return [];

  const matches: TextMatchSpan[] = [];
  let lineScanPos = 0;
  let currentLine = 1;

  for (let i = 0; i < rawSpans.length; i++) {
    const span = rawSpans[i];
    while (lineScanPos < span.from) {
      if (normalizedText.charCodeAt(lineScanPos) === 10) {
        currentLine += 1;
      }
      lineScanPos += 1;
    }
    matches.push({
      from: span.from,
      to: span.to,
      line: currentLine,
    });
  }

  return matches;
}

export interface InPageFindBarProps {
  open: boolean;
  showReplace: boolean;
  seedQuery?: string;
  openSeq?: number;
  canReplace: boolean;
  matchCount: number;
  activeMatchIndex: number; // 0-based, or -1 when none
  query: string;
  replaceText: string;
  caseSensitive: boolean;
  onQueryChange: (q: string) => void;
  onReplaceTextChange: (r: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleReplace: () => void;
  onFindNext: () => void;
  onFindPrev: () => void;
  onReplaceCurrent: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

const HIGHER_OVERLAY_SELECTOR = [
  '.beread-context-menu',
  '.beread-popover-menu',
  '.beread-modal-backdrop',
  '.beread-vault-switcher',
  '.beread-settings-overlay.is-open',
].join(', ');

export const InPageFindBar: React.FC<InPageFindBarProps> = ({
  open,
  showReplace,
  seedQuery,
  openSeq,
  canReplace,
  matchCount,
  activeMatchIndex,
  query,
  replaceText,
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
  const findInputRef = useRef<HTMLInputElement>(null);
  const lastSeedSeqRef = useRef<number | undefined>(undefined);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (document.querySelector(HIGHER_OVERLAY_SELECTOR)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onCloseRef.current();
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;

    if (
      openSeq !== undefined &&
      openSeq !== lastSeedSeqRef.current &&
      typeof seedQuery === 'string' &&
      seedQuery.length > 0 &&
      seedQuery !== query
    ) {
      lastSeedSeqRef.current = openSeq;
      onQueryChange(seedQuery);
    } else if (openSeq !== undefined) {
      lastSeedSeqRef.current = openSeq;
    }

    const focusAndSelect = () => {
      const input = findInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    };

    focusAndSelect();
    const frame = window.requestAnimationFrame(focusAndSelect);
    return () => window.cancelAnimationFrame(frame);
  }, [open, openSeq]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open) {
    return null;
  }

  const isReplaceExpanded = showReplace && canReplace;
  const hasMatches = matchCount > 0;
  const matchBadgeText =
    matchCount > 0
      ? `${activeMatchIndex >= 0 ? activeMatchIndex + 1 : 0} / ${matchCount}`
      : query.length > 0
        ? '0 结果'
        : '';

  const handleFindKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) {
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) {
        onFindPrev();
      } else {
        onFindNext();
      }
    }
  };

  const handleReplaceKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) {
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) {
        onReplaceAll();
      } else {
        onReplaceCurrent();
      }
    }
  };

  return (
    <div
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
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={handleFindKeyDown}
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
              onChange={(e) => onReplaceTextChange(e.target.value)}
              onKeyDown={handleReplaceKeyDown}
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
