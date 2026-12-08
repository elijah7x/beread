import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useVaultStore } from '../stores/vaultStore';
import type { TreeNode } from '../types';
import { displayFileName } from '../utils/fileName';
import { normalizePosixPath, toVaultRelativePath } from '../utils/vaultPath';
import { SearchIcon, TivanoFolderIcon } from './ChromeIcons';

const MAX_VISIBLE_ITEMS = 100;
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

function isMarkdownFileNode(node: TreeNode): boolean {
  return !isDirNode(node) && Boolean(node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name));
}

function hasMarkdownDescendant(node: TreeNode): boolean {
  if (isMarkdownFileNode(node)) return true;
  if (!node.children || node.children.length === 0) return false;
  return node.children.some(hasMarkdownDescendant);
}

function isPureAssetsDir(node: TreeNode): boolean {
  return (
    isDirNode(node) &&
    node.name.toLowerCase() === 'assets' &&
    !hasMarkdownDescendant(node)
  );
}

function fuzzyScore(q: string, t: string): number {
  if (!q) return 1;

  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) {
    return 1200 - t.length;
  }
  if (exactIdx > 0) {
    const prev = t[exactIdx - 1];
    const boundaryBonus =
      prev === '/' || prev === ' ' || prev === '-' || prev === '_' ? 120 : 0;
    return 850 + boundaryBonus - exactIdx * 2 - t.length * 0.25;
  }

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      consecutive += 1;
      const isBoundary =
        ti === 0 ||
        t[ti - 1] === '/' ||
        t[ti - 1] === ' ' ||
        t[ti - 1] === '-' ||
        t[ti - 1] === '_';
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
    items.push({
      id: '__vault_root__',
      destDirPath: vaultRoot,
      label: '/ (仓库根目录)',
      name: '/ (仓库根目录)',
      nameLower: '/ (仓库根目录) root',
      relPath: '/',
      relPathLower: '/ 仓库根目录 root',
      parentRelPath: '',
      isRoot: true,
      order: 0,
    });
  }

  const walk = (entries: TreeNode[]) => {
    for (const node of entries) {
      if (!isDirNode(node)) continue;
      if (isPureAssetsDir(node)) continue;
      const normPath = normalizePosixPath(node.path);

      if (movingDir && (normPath === sourcePath || normPath.startsWith(`${sourcePath}/`))) {
        continue;
      }

      if (normPath !== currentParent) {
        const relPath = toVaultRelativePath(normPath, vaultRoot) || node.name;
        const lastSlash = relPath.lastIndexOf('/');
        const parentRelPath = lastSlash > 0 ? relPath.slice(0, lastSlash) : '';
        items.push({
          id: normPath,
          destDirPath: normPath,
          label: relPath,
          name: node.name,
          nameLower: node.name.toLowerCase(),
          relPath,
          relPathLower: relPath.toLowerCase(),
          parentRelPath,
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

export const MoveToModal: React.FC<MoveToModalProps> = ({
  open,
  sourceNode,
  onClose,
}) => {
  const tree = useVaultStore((s) => s.tree);
  const vaultPath = useVaultStore((s) => s.vaultPath);

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    setIsSubmitting(false);
    setError(null);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, sourceNode?.path]);

  useEffect(() => {
    if (!open) return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (document.querySelector(HIGHER_OVERLAY_SELECTOR)) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [open]);

  const allDestinations = useMemo(() => {
    if (!open || !sourceNode) return [];
    return collectValidDestinations(tree, vaultPath, sourceNode);
  }, [open, sourceNode, tree, vaultPath]);

  const deferredQuery = useDeferredValue(query);

  const filteredItems = useMemo(() => {
    const trimmedLower = deferredQuery.trim().toLowerCase();
    if (!trimmedLower) {
      return allDestinations;
    }

    const scored: Array<{ item: MoveDestinationItem; score: number }> = [];
    for (const item of allDestinations) {
      const nameScore = fuzzyScore(trimmedLower, item.nameLower);
      const pathScore = fuzzyScore(trimmedLower, item.relPathLower);
      const best = Math.max(nameScore >= 0 ? nameScore + 300 : -1, pathScore);
      if (best >= 0) {
        scored.push({ item, score: best });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.item.order - b.item.order;
    });

    return scored.map((entry) => entry.item);
  }, [allDestinations, deferredQuery]);

  const visibleItems = useMemo(
    () =>
      filteredItems.length > MAX_VISIBLE_ITEMS
        ? filteredItems.slice(0, MAX_VISIBLE_ITEMS)
        : filteredItems,
    [filteredItems]
  );

  useEffect(() => {
    setSelectedIndex(0);
  }, [deferredQuery]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedIndex, open]);

  if (!open || !sourceNode || typeof document === 'undefined') {
    return null;
  }

  const sourceIsDir = isDirNode(sourceNode);
  const sourceDisplayName = sourceIsDir
    ? sourceNode.name
    : displayFileName(sourceNode.name);

  const handleConfirm = async (item: MoveDestinationItem) => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setError(null);
    const prevStatusSeq = useVaultStore.getState().statusMessageSeq;
    try {
      const movedPath = await useVaultStore
        .getState()
        .moveEntry(sourceNode.path, item.destDirPath);
      if (!movedPath) {
        const afterState = useVaultStore.getState();
        const failureMsg =
          afterState.statusMessageSeq !== prevStatusSeq &&
          afterState.statusMessage
            ? afterState.statusMessage
            : '移动失败，请选择其他目标位置重试';
        setError(failureMsg);
        setIsSubmitting(false);
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setIsSubmitting(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) {
      return;
    }

    if (e.key === 'Escape') {
      if (document.querySelector(HIGHER_OVERLAY_SELECTOR)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      onClose();
      return;
    }

    if (e.key === 'Tab') {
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
        setSelectedIndex(
          (prev) => (prev - 1 + visibleItems.length) % visibleItems.length
        );
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const target = visibleItems[selectedIndex];
      if (target) {
        void handleConfirm(target);
      }
    }
  };

  return createPortal(
    <div
      className="beread-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`移动 ${sourceDisplayName}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) {
          onClose();
        }
      }}
    >
      <div className="beread-modal beread-move-modal" onKeyDown={handleKeyDown}>
        <div className="beread-move-modal-source">
          <span>
            移动 <strong>{sourceDisplayName}</strong> 到…
          </span>
        </div>

        <div className="beread-modal-input-wrap">
          <SearchIcon size={15} className="beread-move-modal-item-icon" />

          <input
            ref={inputRef}
            type="text"
            className="beread-modal-input"
            value={query}
            disabled={isSubmitting}
            onChange={(e) => {
              setQuery(e.target.value);
              if (error) setError(null);
            }}
            placeholder="筛选目标文件夹…"
            aria-label="筛选目标文件夹"
          />

          <kbd className="beread-modal-kbd">Esc</kbd>
        </div>

        {error && (
          <div className="beread-move-modal-error" role="alert">
            {error}
          </div>
        )}

        <div
          className="beread-modal-list"
          role="listbox"
          aria-label="目标文件夹列表"
        >
          {visibleItems.length === 0 ? (
            <div className="beread-modal-empty">
              {allDestinations.length === 0
                ? '没有可移动的目标文件夹'
                : '未找到匹配的文件夹'}
            </div>
          ) : (
            visibleItems.map((item, idx) => {
              const isHighlighted = idx === selectedIndex;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  disabled={isSubmitting}
                  className={`beread-modal-item beread-move-modal-item${isHighlighted ? ' is-selected' : ''}`}
                  onMouseEnter={() => {
                    if (selectedIndex !== idx) {
                      setSelectedIndex(idx);
                    }
                  }}
                  onClick={() => {
                    void handleConfirm(item);
                  }}
                >
                  <span className="beread-move-modal-item-main">
                    <TivanoFolderIcon size={14} className="beread-move-modal-item-icon" />
                    <span className="beread-modal-item-title">
                      {item.isRoot ? item.label : item.name}
                    </span>
                  </span>

                  {!item.isRoot && item.parentRelPath && (
                    <span className="beread-modal-item-path">{item.parentRelPath}</span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="beread-modal-footer">
          <span>↑↓ 选择 · ↵ 移动 · Esc 取消</span>
          <span>{filteredItems.length} 个目标位置</span>
        </div>
      </div>
    </div>,
    document.body
  );
};
