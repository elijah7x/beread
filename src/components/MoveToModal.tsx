import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n, t } from '../i18n';
import { useVaultStore } from '../stores/vaultStore';
import type { TreeNode } from '../types';
import { displayFileName } from '../utils/fileName';
import { normalizePosixPath, toVaultRelativePath } from '../utils/vaultPath';
import { TivanoFolderIcon } from './ChromeIcons';
import {
  CommandModalFooter,
  CommandModalList,
  CommandModalSearchBar,
  CommandModalShell,
  DEFAULT_MAX_VISIBLE_ITEMS,
  fuzzyScore,
  rankFuzzyTopK,
  useCommandModalNavigation,
} from './commandModalShared';

const HIGHER_OVERLAY_SELECTOR =
  '.beread-quick-switcher, .beread-search-modal, .beread-context-menu';

export interface MoveToModalProps {
  open: boolean;
  sourceNode: TreeNode | null;
  onClose: () => void;
}

interface MoveDestinationItem {
  id: string;
  destDirPath: string;
  label: string;
  name: string;
  nameLower: string;
  relPath: string;
  relPathLower: string;
  parentRelPath: string;
  isRoot: boolean;
  order: number;
}

function getParentDir(path: string): string {
  const normalized = normalizePosixPath(path);
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '';
}

function isDirNode(node: TreeNode): boolean {
  return Boolean(node.isDir || (Array.isArray(node.children) && node.children.length > 0));
}

function hasMarkdownDescendant(node: TreeNode): boolean {
  if (!isDirNode(node) && Boolean(node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name))) {
    return true;
  }
  return Boolean(node.children?.some(hasMarkdownDescendant));
}

function isPureAssetsDir(node: TreeNode): boolean {
  return isDirNode(node) && node.name.toLowerCase() === 'assets' && !hasMarkdownDescendant(node);
}

function collectValidDestinations(
  nodes: TreeNode[],
  vaultPath: string,
  sourceNode: TreeNode
): MoveDestinationItem[] {
  const vaultRoot = normalizePosixPath(vaultPath);
  const sourcePath = normalizePosixPath(sourceNode.path);
  const currentParent = getParentDir(sourcePath);
  const movingDir = isDirNode(sourceNode);

  const items: MoveDestinationItem[] = [];

  if (vaultRoot && currentParent !== vaultRoot) {
    const rootLabel = t('/ (仓库根目录)', '/ (Vault Root)');
    items.push({
      id: '__vault_root__',
      destDirPath: vaultRoot,
      label: rootLabel,
      name: rootLabel,
      nameLower: `${rootLabel.toLowerCase()} / (仓库根目录) vault root`,
      relPath: '/',
      relPathLower: '/ 仓库根目录 vault root',
      parentRelPath: '',
      isRoot: true,
      order: 0,
    });
  }

  const walk = (entries: TreeNode[]) => {
    for (const node of entries) {
      if (!isDirNode(node) || isPureAssetsDir(node)) continue;
      const normPath = normalizePosixPath(node.path);

      if (movingDir && (normPath === sourcePath || normPath.startsWith(`${sourcePath}/`))) {
        continue;
      }

      if (normPath !== currentParent) {
        const relPath = toVaultRelativePath(normPath, vaultRoot) || node.name;
        const lastSlash = relPath.lastIndexOf('/');
        items.push({
          id: normPath,
          destDirPath: normPath,
          label: relPath,
          name: node.name,
          nameLower: node.name.toLowerCase(),
          relPath,
          relPathLower: relPath.toLowerCase(),
          parentRelPath: lastSlash > 0 ? relPath.slice(0, lastSlash) : '',
          isRoot: false,
          order: items.length,
        });
      }

      if (node.children && node.children.length > 0) {
        walk(node.children);
      }
    }
  };

  walk(nodes);
  return items;
}

interface MoveToModalContentProps {
  sourceNode: TreeNode;
  onClose: () => void;
}

const MoveToModalContent: React.FC<MoveToModalContentProps> = ({ sourceNode, onClose }) => {
  const { t, resolvedLocale } = useI18n();
  const tree = useVaultStore((s) => s.tree);
  const vaultPath = useVaultStore((s) => s.vaultPath);

  const [query, setQuery] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isSubmittingRef = useRef(false);
  const mountedRef = useRef(true);
  const prevSourcePathRef = useRef(sourceNode.path);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const allDestinations = useMemo(
    () => collectValidDestinations(tree, vaultPath, sourceNode),
    [sourceNode, tree, vaultPath, resolvedLocale]
  );

  const deferredQuery = useDeferredValue(query);

  const { visibleItems, totalMatches } = useMemo(
    () =>
      rankFuzzyTopK(
        allDestinations,
        deferredQuery,
        DEFAULT_MAX_VISIBLE_ITEMS,
        (item, q) => {
          const nameScore = fuzzyScore(q, item.nameLower);
          const pathScore = fuzzyScore(q, item.relPathLower);
          return Math.max(nameScore >= 0 ? nameScore + 300 : -1, pathScore);
        },
        (a, b) => a.order - b.order
      ),
    [allDestinations, deferredQuery]
  );

  const handleConfirm = async (item: MoveDestinationItem) => {
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError(null);
    const prevStatusSeq = useVaultStore.getState().statusMessageSeq;
    try {
      const movedPath = await useVaultStore.getState().moveEntry(sourceNode.path, item.destDirPath);
      if (!mountedRef.current) return;
      if (!movedPath) {
        const afterState = useVaultStore.getState();
        const failureMsg =
          afterState.statusMessageSeq !== prevStatusSeq && afterState.statusMessage
            ? afterState.statusMessage
            : t(
                '移动失败，请选择其他目标位置重试',
                'Failed to move item. Choose another destination and try again.'
              );
        isSubmittingRef.current = false;
        setError(failureMsg);
        setIsSubmitting(false);
        return;
      }
      isSubmittingRef.current = false;
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      isSubmittingRef.current = false;
      setError(err instanceof Error ? err.message : String(err));
      setIsSubmitting(false);
    }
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
    onConfirm: (idx) => {
      const target = visibleItems[idx];
      if (target) void handleConfirm(target);
    },
    canClose: () => !isSubmittingRef.current,
    higherOverlaySelector: HIGHER_OVERLAY_SELECTOR,
    focusKey: sourceNode.path,
    resetSelectionKey: deferredQuery,
  });

  useEffect(() => {
    if (prevSourcePathRef.current !== sourceNode.path) {
      prevSourcePathRef.current = sourceNode.path;
      setQuery('');
      setSelectedIndex(0);
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setError(null);
    }
  }, [sourceNode.path, setSelectedIndex]);

  const sourceDisplayName = isDirNode(sourceNode)
    ? sourceNode.name
    : displayFileName(sourceNode.name);

  return (
    <CommandModalShell
      ariaLabel={t('移动 {name}', 'Move {name}', { name: sourceDisplayName })}
      modalClassName="beread-move-modal"
      onBackdropMouseDown={handleBackdropMouseDown}
      onKeyDown={handleKeyDown}
    >
      <div className="beread-move-modal-source">
        <span>
          {t('移动 ', 'Move ')}
          <strong>{sourceDisplayName}</strong>
          {t(' 到…', ' to…')}
        </span>
      </div>

      <CommandModalSearchBar
        className="beread-modal-input-wrap"
        inputRef={inputRef}
        value={query}
        disabled={isSubmitting}
        onChange={(nextValue) => {
          setQuery(nextValue);
          if (error) setError(null);
        }}
        placeholder={t('筛选目标文件夹…', 'Filter destination folders…')}
        ariaLabel={t('筛选目标文件夹', 'Filter Destination Folders')}
      />

      {error && (
        <div className="beread-move-modal-error" role="alert">
          {error}
        </div>
      )}

      <CommandModalList
        items={visibleItems}
        getKey={(item) => item.id}
        selectedIndex={selectedIndex}
        onHoverIndex={setSelectedIndex}
        onSelectItem={(item) => {
          void handleConfirm(item);
        }}
        itemRefs={itemRefs}
        ariaLabel={t('目标文件夹列表', 'Destination Folders')}
        listClassName="beread-modal-list"
        itemClassName="beread-move-modal-item"
        disabled={isSubmitting}
        emptyContent={
          visibleItems.length === 0 ? (
            <div className="beread-modal-empty">
              {allDestinations.length === 0
                ? t('没有可移动的目标文件夹', 'No available destination folders')
                : t('未找到匹配的文件夹', 'No matching folders')}
            </div>
          ) : null
        }
        renderItem={(item) => (
          <>
            <span className="beread-move-modal-item-main">
              <TivanoFolderIcon size={14} className="beread-move-modal-item-icon" />
              <span className="beread-modal-item-title">
                {item.isRoot ? item.label : item.name}
              </span>
            </span>

            {!item.isRoot && item.parentRelPath && (
              <span className="beread-modal-item-path">{item.parentRelPath}</span>
            )}
          </>
        )}
      />

      <CommandModalFooter
        hint={t('↑↓ 选择 · ↵ 移动 · Esc 取消', '↑↓ Select · ↵ Move · Esc Cancel')}
        meta={t(
          '{count} 个目标位置',
          totalMatches === 1 ? '{count} destination' : '{count} destinations',
          { count: totalMatches }
        )}
      />
    </CommandModalShell>
  );
};

export const MoveToModal: React.FC<MoveToModalProps> = ({ open, sourceNode, onClose }) => {
  if (!open || !sourceNode || typeof document === 'undefined') return null;
  return <MoveToModalContent sourceNode={sourceNode} onClose={onClose} />;
};
