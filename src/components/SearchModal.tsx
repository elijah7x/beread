import React, { useEffect, useRef, useState } from 'react';
import { searchVault } from '../services/bridge';
import { useVaultStore } from '../stores/vaultStore';
import type { SearchMatch } from '../types';
import { FileDocIcon } from './ChromeIcons';
import {
  CommandModalFooter,
  CommandModalList,
  CommandModalSearchBar,
  CommandModalShell,
  renderHighlightedMatch,
  useCommandModalNavigation,
} from './commandModalShared';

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

const SearchModalContent: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const vaultPath = useVaultStore((s) => s.vaultPath);

  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const prevVaultPathRef = useRef(vaultPath);

  const handleOpenMatch = (match: SearchMatch, newTab = false) => {
    const storeState = useVaultStore.getState() as {
      selectFile: (path: string, opts?: { newTab?: boolean }) => Promise<void> | void;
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
      void storeState.selectFile(match.path, { newTab: true });
    } else {
      void storeState.selectFile(match.path);
    }
    onClose();
  };

  const {
    selectedIndex,
    setSelectedIndex,
    inputRef,
    itemRefs,
    handleKeyDown,
    handleBackdropMouseDown,
  } = useCommandModalNavigation({
    itemCount: matches.length,
    onClose,
    onConfirm: (idx, forceNewTab) => {
      const target = matches[idx];
      if (target) handleOpenMatch(target, forceNewTab);
    },
    focusKey: vaultPath,
  });

  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (prevVaultPathRef.current !== vaultPath) {
      prevVaultPathRef.current = vaultPath;
      requestSeqRef.current += 1;
      setQuery('');
      setMatches([]);
      setSearchError(null);
      setIsSearching(false);
      setSelectedIndex(0);
    }
  }, [vaultPath, setSelectedIndex]);

  useEffect(() => {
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

    return () => window.clearTimeout(timer);
  }, [query, setSelectedIndex]);

  const emptyContent = searchError ? (
    <div className="beread-modal-empty is-error" role="alert">
      搜索失败：{searchError}
    </div>
  ) : !query.trim() ? (
    <div className="beread-modal-empty">输入关键词搜索全部 Markdown 文档</div>
  ) : isSearching && matches.length === 0 ? (
    <div className="beread-modal-empty">正在搜索…</div>
  ) : !isSearching && matches.length === 0 ? (
    <div className="beread-modal-empty">未找到匹配内容</div>
  ) : null;

  return (
    <CommandModalShell
      ariaLabel="全库搜索"
      modalClassName="beread-search-modal"
      onBackdropMouseDown={handleBackdropMouseDown}
      onKeyDown={handleKeyDown}
    >
      <CommandModalSearchBar
        inputRef={inputRef}
        value={query}
        onChange={setQuery}
        placeholder="搜索当前仓库全文内容…"
        ariaLabel="搜索仓库全文"
        trailing={isSearching ? <span className="beread-modal-item-path">正在搜索…</span> : null}
      />

      <CommandModalList
        items={matches}
        getKey={(match, idx) => `${match.path}:${match.line}:${idx}`}
        selectedIndex={selectedIndex}
        onHoverIndex={setSelectedIndex}
        onSelectItem={handleOpenMatch}
        itemRefs={itemRefs}
        ariaLabel="搜索结果"
        supportMiddleClick
        emptyContent={emptyContent}
        renderItem={(match) => {
          const fileName = getMatchFileName(match);
          const folder = getMatchFolder(match, fileName);

          return (
            <>
              <div className="beread-modal-item-row">
                <span className="beread-move-modal-item-main">
                  <FileDocIcon size={14} className="beread-move-modal-item-icon" />
                  <span className="beread-modal-item-title">{fileName}</span>
                  {folder && <span className="beread-modal-item-path">{folder}</span>}
                </span>

                <span className="beread-modal-item-line">L{match.line}</span>
              </div>

              <div className="beread-modal-item-snippet">
                {renderHighlightedMatch(match.snippet, query)}
              </div>
            </>
          );
        }}
      />

      <CommandModalFooter
        hint="↑↓ 选择 · ↵ 跳转至对应行 · Esc 关闭"
        meta={matches.length > 0 ? `${matches.length} 条匹配` : '全文搜索'}
      />
    </CommandModalShell>
  );
};

export const SearchModal: React.FC<SearchModalProps> = ({ open, onClose }) => {
  if (!open || typeof document === 'undefined') return null;
  return <SearchModalContent onClose={onClose} />;
};
