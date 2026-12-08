import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { searchVault } from '../services/bridge';
import { useVaultStore } from '../stores/vaultStore';
import type { SearchMatch } from '../types';
import { FileDocIcon, SearchIcon } from './ChromeIcons';

export interface SearchModalProps {
  open: boolean;
  onClose: () => void;
}

function getMatchFileName(match: SearchMatch): string {
  const legacyName = (match as unknown as { name?: string }).name;
  if (match.fileName) return match.fileName;
  if (legacyName) return legacyName;
  const source = match.relPath || match.path;
  const parts = source.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? source;
}

function getMatchFolder(match: SearchMatch, fileName: string): string {
  if (!match.relPath || match.relPath === fileName) return '';
  const idx = match.relPath.lastIndexOf('/');
  return idx > 0 ? match.relPath.slice(0, idx) : '';
}

function renderHighlightedSnippet(snippet: string, query: string): React.ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return snippet;
  const lowerSnippet = snippet.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  const idx = lowerSnippet.indexOf(lowerQuery);
  if (idx < 0) return snippet;

  const before = snippet.slice(0, idx);
  const matched = snippet.slice(idx, idx + trimmed.length);
  const after = snippet.slice(idx + trimmed.length);

  return (
    <>
      {before}
      <mark className="beread-modal-search-mark">{matched}</mark>
      {after}
    </>
  );
}

export const SearchModal: React.FC<SearchModalProps> = ({ open, onClose }) => {
  const selectFile = useVaultStore((s) => s.selectFile);
  const vaultPath = useVaultStore((s) => s.vaultPath);

  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const requestSeqRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setMatches([]);
    setSearchError(null);
    setIsSearching(false);
    setSelectedIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, vaultPath]);

  useEffect(() => {
    if (!open) return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (document.querySelector('.beread-context-menu')) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const trimmed = query.trim();
    if (!trimmed) {
      requestSeqRef.current += 1;
      setMatches([]);
      setIsSearching(false);
      setSearchError(null);
      setSelectedIndex(0);
      return;
    }

    const seq = ++requestSeqRef.current;
    setIsSearching(true);
    setSearchError(null);

    const timer = window.setTimeout(() => {
      void searchVault(trimmed)
        .then((results) => {
          if (requestSeqRef.current !== seq) return;
          setMatches(results);
          setSelectedIndex(0);
          setIsSearching(false);
        })
        .catch((err) => {
          if (requestSeqRef.current !== seq) return;
          setMatches([]);
          setSearchError(err instanceof Error ? err.message : String(err));
          setIsSearching(false);
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
    };
  }, [open, query]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedIndex, open]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const handleOpenMatch = (match: SearchMatch, newTab = false) => {
    const storeState = useVaultStore.getState() as {
      openFileAtTarget?: (
        path: string,
        target?: {
          line?: number;
          headingSlug?: string;
          highlightQuery?: string;
          newTab?: boolean;
        }
      ) => Promise<void> | void;
    };
    if (typeof storeState.openFileAtTarget === 'function') {
      void storeState.openFileAtTarget(match.path, {
        line: match.line,
        highlightQuery: query.trim(),
        ...(newTab ? { newTab: true } : {}),
      });
    } else if (newTab) {
      void selectFile(match.path, { newTab: true });
    } else {
      void selectFile(match.path);
    }
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) {
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      onClose();
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (matches.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % matches.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (matches.length > 0) {
        setSelectedIndex((prev) => (prev - 1 + matches.length) % matches.length);
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const target = matches[selectedIndex];
      if (target) {
        handleOpenMatch(target, e.metaKey || e.ctrlKey);
      }
    }
  };

  return createPortal(
    <div
      className="beread-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全库搜索"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="beread-modal beread-search-modal" onKeyDown={handleKeyDown}>
        <div className="beread-modal-header">
          <SearchIcon size={15} className="beread-move-modal-item-icon" />

          <input
            ref={inputRef}
            type="text"
            className="beread-modal-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索当前仓库全文内容…"
            aria-label="搜索仓库全文"
          />

          {isSearching && (
            <span className="beread-modal-item-path">正在搜索…</span>
          )}

          <kbd className="beread-modal-kbd">Esc</kbd>
        </div>

        <div
          className="beread-modal-results"
          role="listbox"
          aria-label="搜索结果"
        >
          {searchError ? (
            <div className="beread-modal-empty is-error" role="alert">
              搜索失败：{searchError}
            </div>
          ) : !query.trim() ? (
            <div className="beread-modal-empty">
              输入关键词搜索全部 Markdown 文档
            </div>
          ) : isSearching && matches.length === 0 ? (
            <div className="beread-modal-empty">正在搜索…</div>
          ) : !isSearching && matches.length === 0 ? (
            <div className="beread-modal-empty">未找到匹配内容</div>
          ) : (
            matches.map((match, idx) => {
              const isHighlighted = idx === selectedIndex;
              const fileName = getMatchFileName(match);
              const folder = getMatchFolder(match, fileName);

              return (
                <button
                  key={`${match.path}:${match.line}:${idx}`}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  className={`beread-modal-item${isHighlighted ? ' is-selected' : ''}`}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                    }
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      handleOpenMatch(match, true);
                    }
                  }}
                  onClick={(e) => handleOpenMatch(match, e.metaKey || e.ctrlKey)}
                >
                  <div className="beread-modal-item-row">
                    <span className="beread-move-modal-item-main">
                      <FileDocIcon size={14} className="beread-move-modal-item-icon" />
                      <span className="beread-modal-item-title">{fileName}</span>
                      {folder && (
                        <span className="beread-modal-item-path">{folder}</span>
                      )}
                    </span>

                    <span className="beread-modal-item-line">L{match.line}</span>
                  </div>

                  <div className="beread-modal-item-snippet">
                    {renderHighlightedSnippet(match.snippet, query)}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="beread-modal-footer">
          <span>↑↓ 选择 · ↵ 跳转至对应行 · Esc 关闭</span>
          <span>
            {matches.length > 0 ? `${matches.length} 条匹配` : '全文搜索'}
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
};
