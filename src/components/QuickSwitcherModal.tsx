import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { summarizeFrontmatterMeta } from '../editor/frontmatter';
import * as bridge from '../services/bridge';
import { useVaultStore } from '../stores/vaultStore';
import type { ExternalFileEntry, TreeNode } from '../types';
import { displayFileName } from '../utils/fileName';
import { CloudBadgeIcon, FileDocIcon, SearchIcon } from './ChromeIcons';

const MAX_VISIBLE_ITEMS = 100;
const META_HYDRATE_BATCH_SIZE = 6;
const META_HYDRATE_MAX_PER_OPEN = 200;
const EMPTY_SCRATCH_FILES: string[] = [];

interface CachedFrontmatterMeta {
  title?: string;
  aliases: string[];
}

const frontmatterMetaCache = new Map<string, CachedFrontmatterMeta>();

function extractCachedMeta(content: string): CachedFrontmatterMeta {
  const summary = summarizeFrontmatterMeta(content);
  return {
    ...(summary.title ? { title: summary.title } : {}),
    aliases: summary.aliases,
  };
}

function sameCachedMeta(
  a: CachedFrontmatterMeta | undefined,
  b: CachedFrontmatterMeta
): boolean {
  if (!a) return false;
  if (a.title !== b.title) return false;
  if (a.aliases.length !== b.aliases.length) return false;
  for (let i = 0; i < a.aliases.length; i++) {
    if (a.aliases[i] !== b.aliases[i]) return false;
  }
  return true;
}

function condenseHomePath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

function getParentDirPath(filePath: string): string {
  const normalized = filePath.replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '/';
}

export interface QuickSwitcherModalProps {
  open: boolean;
  onClose: () => void;
  openInNewTab?: boolean;
}

interface QuickFileItem {
  displayName: string;
  nameLower: string;
  path: string;
  relPath: string;
  relPathLower: string;
  folderPath: string;
  isIcloudPlaceholder: boolean;
}

function isMarkdownNode(node: TreeNode): boolean {
  return !node.isDir && Boolean(node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name));
}

function toRelPath(fullPath: string, vaultPath: string): string {
  const normalizedVault = vaultPath ? vaultPath.replace(/\/+$/, '') : '';
  if (normalizedVault && fullPath.startsWith(`${normalizedVault}/`)) {
    return fullPath.slice(normalizedVault.length + 1);
  }
  if (fullPath.startsWith('/DemoVault/')) {
    return fullPath.slice('/DemoVault/'.length);
  }
  return fullPath.replace(/^\/+/, '');
}

function flattenMarkdownTree(
  nodes: TreeNode[],
  vaultPath: string
): QuickFileItem[] {
  const result: QuickFileItem[] = [];

  const walk = (entries: TreeNode[]) => {
    for (const node of entries) {
      if (isMarkdownNode(node)) {
        const relPath = toRelPath(node.path, vaultPath);
        const lastSlash = relPath.lastIndexOf('/');
        const folderPath = lastSlash > 0 ? relPath.slice(0, lastSlash) : '';

        result.push({
          displayName: displayFileName(node.name),
          nameLower: node.name.toLowerCase(),
          path: node.path,
          relPath,
          relPathLower: relPath.toLowerCase(),
          folderPath,
          isIcloudPlaceholder: Boolean(node.isIcloudPlaceholder),
        });
      }
      if (node.isDir && node.children && node.children.length > 0) {
        walk(node.children);
      }
    }
  };

  walk(nodes);
  return result;
}

function fuzzyScore(q: string, t: string): number {
  if (!q) return 1;

  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) {
    return 1200 - t.length;
  }
  if (exactIdx > 0) {
    const prev = t[exactIdx - 1];
    const boundaryBonus = prev === '/' || prev === ' ' || prev === '-' || prev === '_' ? 120 : 0;
    return 850 + boundaryBonus - exactIdx * 2 - t.length * 0.25;
  }

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      consecutive += 1;
      const isBoundary =
        ti === 0 || t[ti - 1] === '/' || t[ti - 1] === ' ' || t[ti - 1] === '-' || t[ti - 1] === '_';
      score += 20 + consecutive * 14 + (isBoundary ? 18 : 0);
      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  if (qi < q.length) {
    return -1;
  }
  return score - t.length * 0.2;
}

export const QuickSwitcherModal: React.FC<QuickSwitcherModalProps> = ({
  open,
  onClose,
  openInNewTab = false,
}) => {
  const tree = useVaultStore((s) => s.tree);
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const activePath = useVaultStore((s) => s.activePath);
  const activeContent = useVaultStore((s) => s.content);
  const tabDocs = useVaultStore((s) => s.tabDocs);
  const rawScratchFiles = useVaultStore((s) => s.scratchFiles);
  const scratchFileEntries = useVaultStore((s) => s.scratchFileEntries);
  const selectFile = useVaultStore((s) => s.selectFile);
  const scratchFiles = rawScratchFiles ?? EMPTY_SCRATCH_FILES;

  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [metaCacheVersion, setMetaCacheVersion] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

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

  const allFiles = useMemo(() => {
    const vaultFiles = flattenMarkdownTree(tree, vaultPath);
    if (scratchFiles.length === 0) {
      return vaultFiles;
    }
    const seen = new Set(vaultFiles.map((f) => f.path));
    const scratchItems: QuickFileItem[] = [];
    for (const filePath of scratchFiles) {
      if (!filePath || seen.has(filePath)) continue;
      seen.add(filePath);
      const entry: ExternalFileEntry | undefined = scratchFileEntries?.[filePath];
      const name = entry?.name || filePath.split('/').filter(Boolean).pop() || filePath;
      const parentDir = entry?.parentDir || getParentDirPath(filePath);
      const condensedParent = condenseHomePath(parentDir);
      const folderPath = `临时工作区 · ${condensedParent}`;
      const relPath = `${folderPath}/${name}`;
      scratchItems.push({
        displayName: displayFileName(name),
        nameLower: name.toLowerCase(),
        path: filePath,
        relPath,
        relPathLower: `${folderPath} ${condensedParent} ${filePath}`.toLowerCase(),
        folderPath,
        isIcloudPlaceholder: false,
      });
    }
    return [...vaultFiles, ...scratchItems];
  }, [tree, vaultPath, scratchFiles, scratchFileEntries]);

  // Immediately populate cache from active document and loaded tabDocs
  useEffect(() => {
    if (!open) return;
    let changed = false;

    if (tabDocs) {
      for (const [docPath, tabDoc] of Object.entries(tabDocs)) {
        if (!tabDoc?.loaded) continue;
        const nextMeta = extractCachedMeta(tabDoc.content);
        if (!sameCachedMeta(frontmatterMetaCache.get(docPath), nextMeta)) {
          frontmatterMetaCache.set(docPath, nextMeta);
          changed = true;
        }
      }
    }

    if (activePath) {
      const nextMeta = extractCachedMeta(activeContent);
      if (!sameCachedMeta(frontmatterMetaCache.get(activePath), nextMeta)) {
        frontmatterMetaCache.set(activePath, nextMeta);
        changed = true;
      }
    }

    if (changed) {
      setMetaCacheVersion((v) => v + 1);
    }
  }, [open, activePath, activeContent, tabDocs]);

  // Lazily hydrate uncached markdown files in bounded background batches when opened
  useEffect(() => {
    if (!open) return;
    const uncachedPaths = allFiles
      .filter((item) => !item.isIcloudPlaceholder && !frontmatterMetaCache.has(item.path))
      .slice(0, META_HYDRATE_MAX_PER_OPEN)
      .map((item) => item.path);

    if (uncachedPaths.length === 0) return;

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const runBatch = async (startIdx: number) => {
      if (cancelled || startIdx >= uncachedPaths.length) return;
      const batch = uncachedPaths.slice(startIdx, startIdx + META_HYDRATE_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async (filePath) => {
          const doc = await bridge.readDocument(filePath);
          return { filePath, meta: extractCachedMeta(doc.content) };
        })
      );
      if (cancelled) return;

      let foundUsefulMeta = false;
      for (let i = 0; i < batch.length; i++) {
        const filePath = batch[i];
        if (frontmatterMetaCache.has(filePath)) continue;
        const res = results[i];
        if (res.status === 'fulfilled') {
          frontmatterMetaCache.set(filePath, res.value.meta);
          if (res.value.meta.title || res.value.meta.aliases.length > 0) {
            foundUsefulMeta = true;
          }
        } else {
          frontmatterMetaCache.set(filePath, { aliases: [] });
        }
      }

      if (foundUsefulMeta) {
        setMetaCacheVersion((v) => v + 1);
      }

      const nextIdx = startIdx + META_HYDRATE_BATCH_SIZE;
      if (!cancelled && nextIdx < uncachedPaths.length) {
        timerId = setTimeout(() => {
          void runBatch(nextIdx);
        }, 0);
      }
    };

    timerId = setTimeout(() => {
      void runBatch(0);
    }, 0);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [open, allFiles]);

  const filteredItems = useMemo(() => {
    const trimmedLower = deferredQuery.trim().toLowerCase();
    if (!trimmedLower) {
      return allFiles.map((item) => ({
        item,
        matchedAlias: undefined as string | undefined,
      }));
    }

    const scored: Array<{
      item: QuickFileItem;
      score: number;
      matchedAlias?: string;
    }> = [];
    for (const item of allFiles) {
      const nameScore = fuzzyScore(trimmedLower, item.nameLower);
      const pathScore = fuzzyScore(trimmedLower, item.relPathLower);
      const meta = frontmatterMetaCache.get(item.path);

      let titleScore = -1;
      if (meta?.title) {
        titleScore = fuzzyScore(trimmedLower, meta.title.toLowerCase());
      }

      let bestAliasScore = -1;
      let matchedAlias: string | undefined;
      if (meta && meta.aliases.length > 0) {
        for (const alias of meta.aliases) {
          const s = fuzzyScore(trimmedLower, alias.toLowerCase());
          if (s > bestAliasScore) {
            bestAliasScore = s;
            matchedAlias = alias;
          }
        }
      }

      const best = Math.max(
        nameScore >= 0 ? nameScore + 300 : -1,
        bestAliasScore >= 0 ? bestAliasScore + 280 : -1,
        titleScore >= 0 ? titleScore + 260 : -1,
        pathScore
      );
      if (best >= 0) {
        scored.push({
          item,
          score: best,
          matchedAlias: bestAliasScore >= 0 ? matchedAlias : undefined,
        });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.item.relPath.localeCompare(b.item.relPath);
    });

    return scored.map((entry) => ({
      item: entry.item,
      matchedAlias: entry.matchedAlias,
    }));
  }, [allFiles, deferredQuery, metaCacheVersion]);

  const visibleItems = useMemo(
    () => filteredItems.slice(0, MAX_VISIBLE_ITEMS),
    [filteredItems]
  );

  useEffect(() => {
    setSelectedIndex(0);
  }, [deferredQuery]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedIndex, open]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const handleSelect = (item: QuickFileItem, forceNewTab = false) => {
    void selectFile(item.path, { newTab: Boolean(openInNewTab || forceNewTab) });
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
      if (visibleItems.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % visibleItems.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (visibleItems.length > 0) {
        setSelectedIndex((prev) => (prev - 1 + visibleItems.length) % visibleItems.length);
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const target = visibleItems[selectedIndex];
      if (target) {
        handleSelect(target.item, e.metaKey || e.ctrlKey);
      }
    }
  };

  return createPortal(
    <div
      className="beread-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={openInNewTab ? '在新标签页打开文档' : '快速打开文档'}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="beread-modal beread-quick-switcher" onKeyDown={handleKeyDown}>
        <div className="beread-modal-header">
          <SearchIcon size={15} className="beread-move-modal-item-icon" />

          <input
            ref={inputRef}
            type="text"
            className="beread-modal-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              openInNewTab
                ? '在新标签页打开文档…'
                : '输入文档名称、别名或路径快速跳转…'
            }
            aria-label={openInNewTab ? '在新标签页打开文档' : '搜索文档名称、别名或路径'}
          />

          <kbd className="beread-modal-kbd">Esc</kbd>
        </div>

        <div
          className="beread-modal-results"
          role="listbox"
          aria-label="匹配的文档"
        >
          {filteredItems.length === 0 ? (
            <div className="beread-modal-empty">未找到匹配的文档</div>
          ) : (
            visibleItems.map((entry, idx) => {
              const { item, matchedAlias } = entry;
              const isHighlighted = idx === selectedIndex;
              const isCurrent = activePath === item.path;
              const secondaryLabel = matchedAlias
                ? item.folderPath
                  ? `别名 · ${matchedAlias} · ${item.folderPath}`
                  : `别名 · ${matchedAlias}`
                : item.folderPath;
              return (
                <button
                  key={item.path}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  className={`beread-modal-item${isHighlighted ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}`}
                  onMouseEnter={() => {
                    if (selectedIndex !== idx) {
                      setSelectedIndex(idx);
                    }
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                    }
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      handleSelect(item, true);
                    }
                  }}
                  onClick={(e) => handleSelect(item, e.metaKey || e.ctrlKey)}
                >
                  <div className="beread-modal-item-row">
                    <span className="beread-move-modal-item-main">
                      <FileDocIcon size={14} className="beread-move-modal-item-icon" />
                      <span className="beread-modal-item-title">
                        {item.displayName}
                      </span>
                      {item.isIcloudPlaceholder && (
                        <span className="beread-tree-cloud-icon" title="存储在 iCloud 中">
                          <CloudBadgeIcon size={12} />
                        </span>
                      )}
                    </span>

                    {secondaryLabel && (
                      <span className="beread-modal-item-path">{secondaryLabel}</span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="beread-modal-footer">
          <span>
            {openInNewTab
              ? '↑↓ 选择 · ↵ 新标签页打开 · Esc 关闭'
              : '↑↓ 选择 · ↵ 打开文档 · ⌘↵ 新标签页 · Esc 关闭'}
          </span>
          <span>{filteredItems.length} 篇文档</span>
        </div>
      </div>
    </div>,
    document.body
  );
};
