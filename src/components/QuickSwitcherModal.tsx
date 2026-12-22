import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { summarizeFrontmatterMeta } from '../editor/frontmatter';
import { useI18n } from '../i18n';
import * as bridge from '../services/bridge';
import { useVaultStore } from '../stores/vaultStore';
import type { ExternalFileEntry, TreeNode } from '../types';
import { displayFileName } from '../utils/fileName';
import { CloudBadgeIcon, FileDocIcon } from './ChromeIcons';
import {
  CommandModalFooter,
  CommandModalList,
  CommandModalSearchBar,
  CommandModalShell,
  createTopKCollector,
  DEFAULT_MAX_VISIBLE_ITEMS,
  fuzzyScoreOrMiss,
  useCommandModalNavigation,
} from './commandModalShared';

const META_HYDRATE_BATCH_SIZE = 6;
const META_HYDRATE_MAX_PER_OPEN = 200;
const EMPTY_SCRATCH_FILES: string[] = [];

interface CachedFrontmatterMeta {
  title?: string;
  titleLower?: string;
  aliases: string[];
  aliasesLower: string[];
}

const frontmatterMetaCache = new Map<string, CachedFrontmatterMeta>();

function extractCachedMeta(content: string): CachedFrontmatterMeta {
  const summary = summarizeFrontmatterMeta(content);
  return {
    ...(summary.title ? { title: summary.title, titleLower: summary.title.toLowerCase() } : {}),
    aliases: summary.aliases,
    aliasesLower: summary.aliases.map((alias) => alias.toLowerCase()),
  };
}

function sameCachedMeta(
  a: CachedFrontmatterMeta | undefined,
  b: CachedFrontmatterMeta
): boolean {
  if (!a || a.title !== b.title || a.aliases.length !== b.aliases.length) return false;
  for (let i = 0; i < a.aliases.length; i++) {
    if (a.aliases[i] !== b.aliases[i]) return false;
  }
  return true;
}

function upsertCachedMeta(docPath: string, content: string): boolean {
  const nextMeta = extractCachedMeta(content);
  if (sameCachedMeta(frontmatterMetaCache.get(docPath), nextMeta)) return false;
  frontmatterMetaCache.set(docPath, nextMeta);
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

export interface QuickFileItem {
  displayName: string;
  nameLower: string;
  path: string;
  relPath: string;
  relPathLower: string;
  folderPath: string;
  isIcloudPlaceholder: boolean;
  order: number;
}

export interface QuickSwitcherMatchEntry {
  item: QuickFileItem;
  matchedAlias?: string;
}

interface ScoredQuickItem {
  item: QuickFileItem;
  score: number;
  matchedAlias?: string;
}

interface CachedVaultIndex {
  vaultPath: string;
  items: QuickFileItem[];
}

const vaultIndexCache = new WeakMap<TreeNode[], CachedVaultIndex>();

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

function flattenMarkdownTree(nodes: TreeNode[], vaultPath: string): QuickFileItem[] {
  const result: QuickFileItem[] = [];

  const walk = (entries: TreeNode[]) => {
    for (const node of entries) {
      if (isMarkdownNode(node)) {
        const relPath = toRelPath(node.path, vaultPath);
        const lastSlash = relPath.lastIndexOf('/');
        result.push({
          displayName: displayFileName(node.name),
          nameLower: node.name.toLowerCase(),
          path: node.path,
          relPath,
          relPathLower: relPath.toLowerCase(),
          folderPath: lastSlash > 0 ? relPath.slice(0, lastSlash) : '',
          isIcloudPlaceholder: Boolean(node.isIcloudPlaceholder),
          order: result.length,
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

export function getNormalizedVaultIndex(tree: TreeNode[], vaultPath: string): QuickFileItem[] {
  const cached = vaultIndexCache.get(tree);
  if (cached && cached.vaultPath === vaultPath) return cached.items;
  const items = flattenMarkdownTree(tree, vaultPath);
  vaultIndexCache.set(tree, { vaultPath, items });
  return items;
}

function compareQuickItemTieBreak(a: QuickFileItem, b: QuickFileItem): number {
  return a.relPath.localeCompare(b.relPath) || a.order - b.order;
}

function compareScoredQuickItems(a: ScoredQuickItem, b: ScoredQuickItem): number {
  return b.score !== a.score ? b.score - a.score : compareQuickItemTieBreak(a.item, b.item);
}

interface IncrementalSearchFrame {
  query: string;
  candidates: readonly QuickFileItem[];
  visibleItems: QuickSwitcherMatchEntry[];
  totalMatches: number;
}

export interface QuickSwitcherSearchCache {
  allFiles: readonly QuickFileItem[] | null;
  metaVersion: number;
  frames: IncrementalSearchFrame[];
}

export function createQuickSearchCache(): QuickSwitcherSearchCache {
  return { allFiles: null, metaVersion: -1, frames: [] };
}

export interface QuickSearchResult {
  visibleItems: QuickSwitcherMatchEntry[];
  totalMatches: number;
  scannedCount: number;
}

export function queryQuickSearchIndex(
  cache: QuickSwitcherSearchCache,
  allFiles: readonly QuickFileItem[],
  metaVersion: number,
  rawQuery: string,
  maxVisible = DEFAULT_MAX_VISIBLE_ITEMS,
  metaLookup: (path: string) => CachedFrontmatterMeta | undefined = (p) =>
    frontmatterMetaCache.get(p)
): QuickSearchResult {
  if (cache.allFiles !== allFiles || cache.metaVersion !== metaVersion) {
    cache.allFiles = allFiles;
    cache.metaVersion = metaVersion;
    cache.frames = [];
  }

  const trimmedLower = rawQuery.trim().toLowerCase();
  if (!trimmedLower) {
    cache.frames = [];
    const limit = Math.min(allFiles.length, maxVisible);
    const visibleItems: QuickSwitcherMatchEntry[] = new Array(limit);
    for (let i = 0; i < limit; i++) {
      visibleItems[i] = { item: allFiles[i], matchedAlias: undefined };
    }
    return { visibleItems, totalMatches: allFiles.length, scannedCount: 0 };
  }

  while (
    cache.frames.length > 0 &&
    !trimmedLower.startsWith(cache.frames[cache.frames.length - 1].query)
  ) {
    cache.frames.pop();
  }

  const topFrame = cache.frames.length > 0 ? cache.frames[cache.frames.length - 1] : null;
  if (topFrame && topFrame.query === trimmedLower) {
    return {
      visibleItems: topFrame.visibleItems,
      totalMatches: topFrame.totalMatches,
      scannedCount: 0,
    };
  }

  const sourcePool = topFrame ? topFrame.candidates : allFiles;
  const nextCandidates: QuickFileItem[] = [];
  const topK = createTopKCollector<ScoredQuickItem>(maxVisible, compareScoredQuickItems);
  let totalMatches = 0;

  for (let i = 0; i < sourcePool.length; i++) {
    const item = sourcePool[i];
    const nameRaw = fuzzyScoreOrMiss(trimmedLower, item.nameLower);
    const pathRaw = fuzzyScoreOrMiss(trimmedLower, item.relPathLower);
    const meta = metaLookup(item.path);
    const titleRaw = meta?.titleLower
      ? fuzzyScoreOrMiss(trimmedLower, meta.titleLower)
      : Number.NEGATIVE_INFINITY;

    let bestAliasScore = -1;
    let matchedAlias: string | undefined;
    let aliasSubseqMatched = false;
    if (meta && meta.aliasesLower.length > 0) {
      for (let a = 0; a < meta.aliasesLower.length; a++) {
        const s = fuzzyScoreOrMiss(trimmedLower, meta.aliasesLower[a]);
        if (s !== Number.NEGATIVE_INFINITY) {
          aliasSubseqMatched = true;
          if (s > bestAliasScore) {
            bestAliasScore = s;
            matchedAlias = meta.aliases[a];
          }
        }
      }
    }

    if (
      nameRaw === Number.NEGATIVE_INFINITY &&
      pathRaw === Number.NEGATIVE_INFINITY &&
      titleRaw === Number.NEGATIVE_INFINITY &&
      !aliasSubseqMatched
    ) {
      continue;
    }

    nextCandidates.push(item);

    const best = Math.max(
      nameRaw >= 0 ? nameRaw + 300 : -1,
      bestAliasScore >= 0 ? bestAliasScore + 280 : -1,
      titleRaw >= 0 ? titleRaw + 260 : -1,
      pathRaw
    );
    if (best >= 0) {
      totalMatches += 1;
      const worst = topK.peekWorst();
      if (
        !worst ||
        best > worst.score ||
        (best === worst.score && compareQuickItemTieBreak(item, worst.item) < 0)
      ) {
        topK.push({
          item,
          score: best,
          matchedAlias: bestAliasScore >= 0 ? matchedAlias : undefined,
        });
      }
    }
  }

  const visibleItems = topK.toSortedArray().map(({ item, matchedAlias }) => ({
    item,
    matchedAlias,
  }));

  cache.frames.push({
    query: trimmedLower,
    candidates: nextCandidates,
    visibleItems,
    totalMatches,
  });

  return { visibleItems, totalMatches, scannedCount: sourcePool.length };
}

interface QuickSwitcherModalContentProps {
  onClose: () => void;
  openInNewTab: boolean;
}

const QuickSwitcherModalContent: React.FC<QuickSwitcherModalContentProps> = ({
  onClose,
  openInNewTab,
}) => {
  const { t, resolvedLocale } = useI18n();
  const tree = useVaultStore((s) => s.tree);
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const activePath = useVaultStore((s) => s.activePath);
  const activeContent = useVaultStore((s) => s.content);
  const tabDocs = useVaultStore((s) => s.tabDocs);
  const rawScratchFiles = useVaultStore((s) => s.scratchFiles);
  const scratchFileEntries = useVaultStore((s) => s.scratchFileEntries);
  const scratchFiles = rawScratchFiles ?? EMPTY_SCRATCH_FILES;

  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [metaCacheVersion, setMetaCacheVersion] = useState(0);
  const searchCacheRef = useRef<QuickSwitcherSearchCache | null>(null);
  if (searchCacheRef.current === null) {
    searchCacheRef.current = createQuickSearchCache();
  }

  const allFiles = useMemo(() => {
    const vaultFiles = getNormalizedVaultIndex(tree, vaultPath);
    if (scratchFiles.length === 0) return vaultFiles;
    const seen = new Set(vaultFiles.map((f) => f.path));
    const scratchItems: QuickFileItem[] = [];
    for (const filePath of scratchFiles) {
      if (!filePath || seen.has(filePath)) continue;
      seen.add(filePath);
      const entry: ExternalFileEntry | undefined = scratchFileEntries?.[filePath];
      const name = entry?.name || filePath.split('/').filter(Boolean).pop() || filePath;
      const condensedParent = condenseHomePath(entry?.parentDir || getParentDirPath(filePath));
      const folderPath = t('临时工作区 · {dir}', 'Scratch Workspace · {dir}', {
        dir: condensedParent,
      });
      scratchItems.push({
        displayName: displayFileName(name),
        nameLower: name.toLowerCase(),
        path: filePath,
        relPath: `${folderPath}/${name}`,
        relPathLower: `${folderPath} ${condensedParent} ${filePath}`.toLowerCase(),
        folderPath,
        isIcloudPlaceholder: false,
        order: vaultFiles.length + scratchItems.length,
      });
    }
    return [...vaultFiles, ...scratchItems];
  }, [tree, vaultPath, scratchFiles, scratchFileEntries, resolvedLocale, t]);

  useEffect(() => {
    let changed = false;
    if (tabDocs) {
      for (const [docPath, tabDoc] of Object.entries(tabDocs)) {
        if (tabDoc?.loaded && upsertCachedMeta(docPath, tabDoc.content)) {
          changed = true;
        }
      }
    }
    if (activePath && upsertCachedMeta(activePath, activeContent)) {
      changed = true;
    }
    if (changed) setMetaCacheVersion((v) => v + 1);
  }, [activePath, activeContent, tabDocs]);

  useEffect(() => {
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
          frontmatterMetaCache.set(filePath, { aliases: [], aliasesLower: [] });
        }
      }

      if (foundUsefulMeta) setMetaCacheVersion((v) => v + 1);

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
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [allFiles]);

  const { visibleItems, totalMatches } = useMemo(
    () =>
      queryQuickSearchIndex(
        searchCacheRef.current!,
        allFiles,
        metaCacheVersion,
        deferredQuery,
        DEFAULT_MAX_VISIBLE_ITEMS
      ),
    [allFiles, deferredQuery, metaCacheVersion]
  );

  const handleSelect = (item: QuickFileItem, forceNewTab = false) => {
    void useVaultStore
      .getState()
      .selectFile(item.path, { newTab: Boolean(openInNewTab || forceNewTab) });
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
    itemCount: visibleItems.length,
    onClose,
    onConfirm: (idx, forceNewTab) => {
      const target = visibleItems[idx];
      if (target) handleSelect(target.item, forceNewTab);
    },
    resetSelectionKey: deferredQuery,
  });

  return (
    <CommandModalShell
      ariaLabel={
        openInNewTab
          ? t('在新标签页打开文档', 'Open Document in New Tab')
          : t('快速打开文档', 'Quick Open')
      }
      modalClassName="beread-quick-switcher"
      onBackdropMouseDown={handleBackdropMouseDown}
      onKeyDown={handleKeyDown}
    >
      <CommandModalSearchBar
        inputRef={inputRef}
        value={query}
        onChange={setQuery}
        placeholder={
          openInNewTab
            ? t('在新标签页打开文档…', 'Open document in new tab…')
            : t('输入文档名称、别名或路径快速跳转…', 'Jump to document by name, alias, or path…')
        }
        ariaLabel={
          openInNewTab
            ? t('在新标签页打开文档', 'Open Document in New Tab')
            : t('搜索文档名称、别名或路径', 'Search document name, alias, or path')
        }
      />

      <CommandModalList
        items={visibleItems}
        getKey={(entry) => entry.item.path}
        selectedIndex={selectedIndex}
        onHoverIndex={setSelectedIndex}
        onSelectItem={(entry, forceNewTab) => handleSelect(entry.item, forceNewTab)}
        itemRefs={itemRefs}
        ariaLabel={t('匹配的文档', 'Matching Documents')}
        isItemCurrent={(entry) => activePath === entry.item.path}
        supportMiddleClick
        emptyContent={
          totalMatches === 0 ? (
            <div className="beread-modal-empty">
              {t('未找到匹配的文档', 'No matching documents')}
            </div>
          ) : null
        }
        renderItem={({ item, matchedAlias }) => {
          const secondaryLabel = matchedAlias
            ? item.folderPath
              ? t('别名 · {alias} · {folder}', 'Alias · {alias} · {folder}', {
                  alias: matchedAlias,
                  folder: item.folderPath,
                })
              : t('别名 · {alias}', 'Alias · {alias}', { alias: matchedAlias })
            : item.folderPath;

          return (
            <div className="beread-modal-item-row">
              <span className="beread-move-modal-item-main">
                <FileDocIcon size={14} className="beread-move-modal-item-icon" />
                <span className="beread-modal-item-title">{item.displayName}</span>
                {item.isIcloudPlaceholder && (
                  <span
                    className="beread-tree-cloud-icon"
                    title={t('存储在 iCloud 中', 'Stored in iCloud')}
                  >
                    <CloudBadgeIcon size={12} />
                  </span>
                )}
              </span>

              {secondaryLabel && (
                <span className="beread-modal-item-path">{secondaryLabel}</span>
              )}
            </div>
          );
        }}
      />

      <CommandModalFooter
        hint={
          openInNewTab
            ? t(
                '↑↓ 选择 · ↵ 新标签页打开 · Esc 关闭',
                '↑↓ Select · ↵ Open in New Tab · Esc Close'
              )
            : t(
                '↑↓ 选择 · ↵ 打开文档 · ⌘↵ 新标签页 · Esc 关闭',
                '↑↓ Select · ↵ Open · ⌘↵ New Tab · Esc Close'
              )
        }
        meta={t(
          '{count} 篇文档',
          totalMatches === 1 ? '{count} document' : '{count} documents',
          { count: totalMatches }
        )}
      />
    </CommandModalShell>
  );
};

export const QuickSwitcherModal: React.FC<QuickSwitcherModalProps> = ({
  open,
  onClose,
  openInNewTab = false,
}) => {
  if (!open || typeof document === 'undefined') return null;
  return <QuickSwitcherModalContent onClose={onClose} openInNewTab={openInNewTab} />;
};
