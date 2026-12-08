import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  SIDEBAR_COLLAPSE_THRESHOLD,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MIN,
  clampSidebarWidth,
  registerEntryPathChangedHook,
  useVaultStore,
} from '../stores/vaultStore';
import type { ExternalFileEntry, TreeNode, TreeSortOrder } from '../types';
import { displayFileName } from '../utils/fileName';
import {
  normalizePosixPath,
  toLogicalIcloudPath,
  toVaultRelativePath,
} from '../utils/vaultPath';
import { AssetManagerModal } from './AssetManagerModal';
import {
  ChevronDownIcon,
  CloseIcon,
  CloudBadgeIcon,
  CollapseAllIcon,
  CopyIcon,
  DatabaseIcon,
  EditPenIcon,
  FileDocIcon,
  MoreHorizontalIcon,
  MoveToFolderIcon,
  NewFolderIcon,
  NewNoteIcon,
  OpenFolderIcon,
  PlusSmallIcon,
  SidebarToggleIcon,
  SortOrderIcon,
  SyncIcon,
  TivanoFolderIcon,
  TrashIcon,
} from './ChromeIcons';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { MoveToModal } from './MoveToModal';
import { OverlayScrollbar } from './OverlayScrollbar';
import { VaultSwitcherPopover } from './VaultSwitcherPopover';
import '../styles/vaultWorkspace.css';

const EXPANDED_DIRS_STORAGE_PREFIX = 'beread.expandedDirs.v1:';
const EXPANDED_DIRS_WRITE_DEBOUNCE_MS = 250;
const DRAG_THRESHOLD_PX = 5;
const DRAG_AUTO_EXPAND_MS = 450;
const DRAG_AUTO_SCROLL_EDGE_PX = 36;
const DRAG_AUTO_SCROLL_MAX_SPEED_PX = 12;
const VIRTUALIZE_THRESHOLD = 150;
const VIRTUAL_ROW_HEIGHT = 28;
const VIRTUAL_ROOT_GAP = 8;
const VIRTUAL_OVERSCAN = 12;
const EMPTY_STRING_LIST: string[] = [];
const MARKDOWN_EXT_RE = /\.(md|markdown|mdx)$/i;

function condenseHomePath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

function splitMarkdownName(name: string, isDir: boolean): { stem: string; ext: string } {
  if (isDir) {
    return { stem: name, ext: '' };
  }
  const match = name.match(MARKDOWN_EXT_RE);
  if (!match || match.index === undefined || match.index === 0) {
    return { stem: name, ext: '' };
  }
  return {
    stem: name.slice(0, match.index),
    ext: match[0],
  };
}

function resolveRenameFinalName(
  draft: string,
  originalExt: string
): { finalName: string; stem: string } {
  const trimmed = draft.trim();
  if (!trimmed) {
    return { finalName: '', stem: '' };
  }
  if (!originalExt) {
    return { finalName: trimmed, stem: trimmed };
  }
  if (trimmed.toLowerCase().endsWith(originalExt.toLowerCase())) {
    const stem = trimmed.slice(0, trimmed.length - originalExt.length).trim();
    if (!stem) {
      return { finalName: '', stem: '' };
    }
    return { finalName: `${stem}${originalExt}`, stem };
  }
  return { finalName: `${trimmed}${originalExt}`, stem: trimmed };
}

function isImeComposingReactEvent(e: React.KeyboardEvent): boolean {
  return Boolean(
    e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229
  );
}

const NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function loadExpandedDirs(key: string | null): Record<string, boolean> {
  if (!key) return {};
  try {
    const raw = localStorage.getItem(key);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return {};
    return Object.fromEntries(list.filter((p): p is string => typeof p === 'string').map((p) => [p, true]));
  } catch {
    return {};
  }
}

interface VaultSidebarProps {
  open: boolean;
  onResizingChange?: (resizing: boolean) => void;
}

type ContextMenuState =
  | { kind: 'tree'; node: TreeNode; x: number; y: number }
  | { kind: 'root'; x: number; y: number }
  | { kind: 'header'; x: number; y: number }
  | { kind: 'scratch'; path: string; x: number; y: number };

const SORT_ORDER_LABELS: Record<TreeSortOrder, string> = {
  'name-asc': '按名称 (A → Z)',
  'name-desc': '按名称 (Z → A)',
  'modified-desc': '按修改时间 (最新优先)',
};

const SORT_ORDER_OPTIONS: TreeSortOrder[] = ['name-asc', 'name-desc', 'modified-desc'];

type CreatingState = { mode: 'note' | 'folder'; parentDirPath: string } | null;

interface DragVisualState {
  sourcePath: string;
  sourceName: string;
  sourceIsDir: boolean;
  initialX: number;
  initialY: number;
}

type DropTargetState =
  | { kind: 'folder'; dirPath: string }
  | { kind: 'root'; dirPath: string }
  | null;

interface VisibleTreeItem {
  node: TreeNode;
  depth: number;
  isDir: boolean;
  isEmptyDir: boolean;
  isExpanded: boolean;
  collapsedCount: number;
  guideStartLevel: number;
  guideEndFromLevel: number;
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
  return !isDirNode(node) && Boolean(node.isMarkdown || MARKDOWN_EXT_RE.test(node.name));
}

function hasMarkdownDescendant(node: TreeNode): boolean {
  if (isMarkdownFileNode(node)) return true;
  if (!node.children || node.children.length === 0) return false;
  return node.children.some(hasMarkdownDescendant);
}

export function filterVisibleSidebarTree(nodes: TreeNode[]): TreeNode[] {
  if (nodes.length === 0) return nodes;
  let changed = false;
  const result: TreeNode[] = [];
  for (const node of nodes) {
    if (
      isDirNode(node) &&
      node.name.toLowerCase() === 'assets' &&
      !hasMarkdownDescendant(node)
    ) {
      changed = true;
      continue;
    }
    if (node.children && node.children.length > 0) {
      const nextChildren = filterVisibleSidebarTree(node.children);
      if (nextChildren !== node.children) {
        changed = true;
        result.push({ ...node, children: nextChildren });
      } else {
        result.push(node);
      }
    } else {
      result.push(node);
    }
  }
  return changed ? result : nodes;
}

function compareNameAsc(a: TreeNode, b: TreeNode): number {
  return NAME_COLLATOR.compare(a.name, b.name);
}

function getEffectiveModifiedMs(node: TreeNode, cache: WeakMap<TreeNode, number>): number {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  let maxMtime = node.modifiedMs ?? 0;
  if (node.children && node.children.length > 0) {
    for (const child of node.children) {
      const childMtime = getEffectiveModifiedMs(child, cache);
      if (childMtime > maxMtime) {
        maxMtime = childMtime;
      }
    }
  }
  cache.set(node, maxMtime);
  return maxMtime;
}

export function sortTreeNodes(
  nodes: TreeNode[],
  sortOrder: TreeSortOrder,
  isRoot = true
): TreeNode[] {
  if (nodes.length === 0) return nodes;
  const mtimeCache = new WeakMap<TreeNode, number>();
  const sortLevel = (levelNodes: TreeNode[], rootLevel: boolean): TreeNode[] => {
    const mapped = levelNodes.map((node) => {
      if (!node.children || node.children.length === 0) {
        return node;
      }
      return {
        ...node,
        children: sortLevel(node.children, false),
      };
    });

    mapped.sort((a, b) => {
      const aDir = isDirNode(a);
      const bDir = isDirNode(b);
      if (aDir !== bDir) return aDir ? -1 : 1;

      if (sortOrder === 'name-desc') {
        return compareNameAsc(b, a);
      }
      if (sortOrder === 'modified-desc') {
        const aMtime = getEffectiveModifiedMs(a, mtimeCache);
        const bMtime = getEffectiveModifiedMs(b, mtimeCache);
        return bMtime - aMtime || compareNameAsc(a, b);
      }

      if (
        rootLevel &&
        !aDir &&
        !bDir &&
        a.modifiedMs === undefined &&
        b.modifiedMs === undefined &&
        a.name !== b.name
      ) {
        if (a.name === 'Welcome to BeRead.md') return -1;
        if (b.name === 'Welcome to BeRead.md') return 1;
      }
      return compareNameAsc(a, b);
    });

    return mapped;
  };

  return sortLevel(nodes, isRoot);
}

function findDirInTree(nodes: TreeNode[], targetPath: string): boolean {
  const normTarget = normalizePosixPath(targetPath);
  if (!normTarget) return false;
  for (const node of nodes) {
    if (isDirNode(node)) {
      if (normalizePosixPath(node.path) === normTarget) return true;
      if (node.children && node.children.length > 0 && findDirInTree(node.children, normTarget)) {
        return true;
      }
    }
  }
  return false;
}

function getParentFolderInsideVault(filePath: string, vaultPath: string): string {
  const normalizedVault = normalizePosixPath(vaultPath);
  const parent = getParentDir(filePath);
  if (!parent || !normalizedVault || parent === normalizedVault) {
    return '';
  }
  if (parent.startsWith(`${normalizedVault}/`)) {
    return parent;
  }
  return '';
}

function isValidDropTarget(
  sourcePath: string,
  sourceIsDir: boolean,
  targetDirPath: string
): boolean {
  const normSrc = normalizePosixPath(sourcePath);
  const normDest = normalizePosixPath(targetDirPath);
  if (!normSrc || !normDest) return false;
  const srcParent = getParentDir(normSrc);
  if (normDest === srcParent) return false;
  if (sourceIsDir && (normDest === normSrc || normDest.startsWith(`${normSrc}/`))) {
    return false;
  }
  return true;
}

function countDescendantFilesCached(
  node: TreeNode,
  cache: WeakMap<TreeNode, number>
): number {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  if (!node.children || node.children.length === 0) {
    cache.set(node, 0);
    return 0;
  }
  let count = 0;
  for (const child of node.children) {
    if (isDirNode(child)) {
      count += countDescendantFilesCached(child, cache);
    } else {
      count += 1;
    }
  }
  cache.set(node, count);
  return count;
}

export function countDescendantFiles(node: TreeNode): number {
  return countDescendantFilesCached(node, new WeakMap<TreeNode, number>());
}

function computeGuideBoundsForIndex(
  items: VisibleTreeItem[],
  idx: number,
  creatingParentDirPath: string
): { guideStartLevel: number; guideEndFromLevel: number } {
  const item = items[idx];
  if (item.depth <= 0) {
    return { guideStartLevel: -1, guideEndFromLevel: 0 };
  }

  const prev = idx > 0 ? items[idx - 1] : null;
  const next = idx + 1 < items.length ? items[idx + 1] : null;
  const prevHasInlineCreate =
    Boolean(creatingParentDirPath) &&
    prev !== null &&
    creatingParentDirPath === prev.node.path;
  const selfHasInlineCreate =
    Boolean(creatingParentDirPath) && creatingParentDirPath === item.node.path;

  const guideStartLevel =
    prev !== null && prev.depth < item.depth && !prevHasInlineCreate ? prev.depth : -1;
  const guideEndFromLevel = selfHasInlineCreate
    ? item.depth
    : next === null
      ? 0
      : next.depth;

  return { guideStartLevel, guideEndFromLevel };
}

function flattenVisibleTree(
  nodes: TreeNode[],
  expandedDirs: Record<string, boolean>,
  creatingParentDirPath = ''
): VisibleTreeItem[] {
  const acc: VisibleTreeItem[] = [];
  const countCache = new WeakMap<TreeNode, number>();

  const walk = (levelNodes: TreeNode[], depth: number) => {
    for (const node of levelNodes) {
      const isDir = isDirNode(node);
      const isEmptyDir = isDir && (!node.children || node.children.length === 0);
      const isExpanded = isDir && !isEmptyDir ? Boolean(expandedDirs[node.path]) : false;
      const collapsedCount =
        isDir && !isEmptyDir ? countDescendantFilesCached(node, countCache) : 0;
      acc.push({
        node,
        depth,
        isDir,
        isEmptyDir,
        isExpanded,
        collapsedCount,
        guideStartLevel: -1,
        guideEndFromLevel: depth,
      });
      if (isDir && isExpanded && node.children && node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };

  walk(nodes, 0);

  for (let idx = 0; idx < acc.length; idx++) {
    const { guideStartLevel, guideEndFromLevel } = computeGuideBoundsForIndex(
      acc,
      idx,
      creatingParentDirPath
    );
    acc[idx].guideStartLevel = guideStartLevel;
    acc[idx].guideEndFromLevel = guideEndFromLevel;
  }

  return acc;
}

function itemHasRootGap(items: VisibleTreeItem[], idx: number): boolean {
  const item = items[idx];
  return (
    item.depth === 0 &&
    idx > 0 &&
    (item.isDir || items[idx - 1].isDir || items[idx - 1].depth > 0)
  );
}

function findVirtualIndexForOffset(
  offsets: Float64Array,
  count: number,
  y: number
): number {
  if (count <= 0 || y <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

interface RowActionButtonProps {
  title: string;
  ariaLabel: string;
  ariaExpanded?: boolean;
  danger?: boolean;
  tabIndex?: number;
  onClick: (e: React.MouseEvent) => void;
  children: React.ReactNode;
}

const RowActionButton: React.FC<RowActionButtonProps> = ({
  title,
  ariaLabel,
  ariaExpanded,
  danger = false,
  tabIndex,
  onClick,
  children,
}) => (
  <button
    type="button"
    title={title}
    aria-label={ariaLabel}
    aria-haspopup={ariaExpanded !== undefined ? 'menu' : undefined}
    aria-expanded={ariaExpanded}
    tabIndex={tabIndex}
    className={`beread-tree-row-action-btn${danger ? ' is-danger' : ''}`}
    onPointerDown={(e) => e.stopPropagation()}
    onClick={(e) => {
      e.stopPropagation();
      onClick(e);
    }}
  >
    {children}
  </button>
);

interface TreeRowProps {
  item: VisibleTreeItem;
  rowIndex: number;
  sidebarOpen: boolean;
  isSelected: boolean;
  isFolderSelected: boolean;
  isOpenInTab: boolean;
  isAncestor: boolean;
  isCreatingInside?: boolean;
  hasRootGap: boolean;
  hasContextMenu: boolean;
  isDragSource: boolean;
  isDropTarget: boolean;
  isRenaming: boolean;
  renameDraft: string;
  renameOriginalExt: string;
  renameError: string | null;
  isRenamingSubmitting: boolean;
  onToggleDir: (path: string) => void;
  onSelectEmptyDir: (path: string) => void;
  onSelectFile: (path: string, options?: { newTab?: boolean }) => void;
  onStartRename: (node: TreeNode) => void;
  onChangeRenameDraft: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onOpenContextMenu: (node: TreeNode, x: number, y: number, toggle?: boolean) => void;
  onTreeKeyNavigate: (
    rowIndex: number,
    key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'
  ) => void;
  onRowPointerDown: (
    e: React.PointerEvent<HTMLDivElement>,
    node: TreeNode,
    isDir: boolean
  ) => void;
}

const TreeRow: React.FC<TreeRowProps> = React.memo(({
  item,
  rowIndex,
  sidebarOpen,
  isSelected,
  isFolderSelected,
  isOpenInTab,
  isAncestor,
  isCreatingInside = false,
  hasRootGap,
  hasContextMenu,
  isDragSource,
  isDropTarget,
  isRenaming,
  renameDraft,
  renameOriginalExt,
  renameError,
  isRenamingSubmitting,
  onToggleDir,
  onSelectEmptyDir,
  onSelectFile,
  onStartRename,
  onChangeRenameDraft,
  onCommitRename,
  onCancelRename,
  onOpenContextMenu,
  onTreeKeyNavigate,
  onRowPointerDown,
}) => {
  const {
    node,
    depth,
    isDir,
    isEmptyDir,
    isExpanded,
    collapsedCount,
    guideStartLevel,
    guideEndFromLevel,
  } = item;
  const effectivelyEmpty = isDir && isEmptyDir && !isCreatingInside;
  const displayName = isDir ? node.name : displayFileName(node.name);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameEscapedRef = useRef(false);
  const renameCommittedRef = useRef(false);
  const prevRenamingSubmittingRef = useRef(isRenamingSubmitting);

  useEffect(() => {
    if (!isRenaming) return;
    renameEscapedRef.current = false;
    renameCommittedRef.current = false;
    const input = renameInputRef.current;
    if (!input) return;
    input.focus();
    if (isDir || renameOriginalExt) {
      input.select();
    } else {
      const dotIdx = node.name.lastIndexOf('.');
      if (dotIdx > 0) {
        input.setSelectionRange(0, dotIdx);
      } else {
        input.select();
      }
    }
  }, [isRenaming, isDir, node.name, renameOriginalExt]);

  useEffect(() => {
    const wasSubmitting = prevRenamingSubmittingRef.current;
    prevRenamingSubmittingRef.current = isRenamingSubmitting;
    if (!isRenaming || isRenamingSubmitting) return;
    if (wasSubmitting && renameError) {
      renameCommittedRef.current = false;
      renameEscapedRef.current = false;
      const refocus = () => {
        const input = renameInputRef.current;
        if (input && !input.disabled) {
          input.focus();
        }
      };
      refocus();
      queueMicrotask(refocus);
      const rafId =
        typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame(refocus)
          : null;
      return () => {
        if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(rafId);
        }
      };
    }
  }, [isRenaming, isRenamingSubmitting, renameError]);

  const handleRowActivate = (newTab = false) => {
    if (isRenaming) return;
    if (isDir) {
      if (isEmptyDir) {
        onSelectEmptyDir(node.path);
      } else {
        onToggleDir(node.path);
      }
    } else if (newTab) {
      onSelectFile(node.path, { newTab: true });
    } else {
      onSelectFile(node.path);
    }
  };

  const rowClassName = [
    'beread-tree-row',
    isDir ? 'is-folder' : 'is-file',
    isDir && isExpanded ? 'is-expanded' : '',
    effectivelyEmpty ? 'is-empty-folder' : '',
    isAncestor ? 'is-ancestor' : '',
    isSelected ? 'is-selected' : '',
    isFolderSelected ? 'is-folder-selected' : '',
    isOpenInTab ? 'is-open-in-tab' : '',
    isRenaming ? 'is-renaming' : '',
    isDragSource ? 'is-drag-source' : '',
    isDropTarget ? 'is-drop-target' : '',
    node.isIcloudPlaceholder ? 'is-icloud-placeholder' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const depthStyle = { '--depth': depth } as React.CSSProperties;

  return (
    <div className={`beread-tree-item-wrap${hasRootGap ? ' has-root-gap' : ''}`}>
      {depth > 0 && (
        <span className="beread-tree-guides" aria-hidden="true">
          {Array.from({ length: depth }, (_, level) => (
            <span
              key={level}
              className="beread-tree-guide-line"
              data-guide-start={level === guideStartLevel ? 'true' : undefined}
              data-guide-end={level >= guideEndFromLevel ? 'true' : undefined}
              style={{ '--guide-level': level } as React.CSSProperties}
            />
          ))}
        </span>
      )}
      <div
        role="treeitem"
        tabIndex={sidebarOpen ? 0 : -1}
        aria-label={displayName}
        aria-selected={isSelected}
        aria-expanded={isDir ? (effectivelyEmpty ? undefined : isExpanded) : undefined}
        data-depth={depth}
        data-node-path={node.path}
        data-node-dir={isDir ? 'true' : 'false'}
        data-empty={isDir ? (effectivelyEmpty ? 'true' : 'false') : undefined}
        className={rowClassName}
        style={depthStyle}
        onPointerDown={(e) => {
          if (isRenaming) return;
          onRowPointerDown(e, node, isDir);
        }}
        onMouseDown={(e) => {
          if (isRenaming || isDir || e.button !== 1) return;
          e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (isRenaming || isDir || e.button !== 1) return;
          const targetEl = e.target as HTMLElement | null;
          if (targetEl?.closest('button, input, textarea, select')) return;
          e.preventDefault();
          onSelectFile(node.path, { newTab: true });
        }}
        onClick={(e) => handleRowActivate(e.metaKey || e.ctrlKey)}
        onKeyDown={(e) => {
          if (isRenaming || isImeComposingReactEvent(e)) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleRowActivate(e.metaKey || e.ctrlKey);
          } else if (e.key === 'F2') {
            e.preventDefault();
            onStartRename(node);
          } else if (
            e.key === 'ArrowDown' ||
            e.key === 'ArrowUp' ||
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight'
          ) {
            e.preventDefault();
            onTreeKeyNavigate(rowIndex, e.key);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenContextMenu(node, e.clientX, e.clientY);
        }}
        title={node.path}
      >
        {isRenaming ? (
          <input
            ref={renameInputRef}
            type="text"
            className="beread-tree-inline-input"
            value={renameDraft}
            disabled={isRenamingSubmitting}
            aria-label={`重命名 ${node.name}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              renameCommittedRef.current = false;
              onChangeRenameDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (isImeComposingReactEvent(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                renameCommittedRef.current = true;
                onCommitRename();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                renameEscapedRef.current = true;
                onCancelRename();
              }
            }}
            onBlur={() => {
              if (renameEscapedRef.current) {
                renameEscapedRef.current = false;
                return;
              }
              if (renameCommittedRef.current || isRenamingSubmitting) {
                renameCommittedRef.current = false;
                return;
              }
              const originalStem = splitMarkdownName(node.name, isDir).stem;
              const resolved = resolveRenameFinalName(renameDraft, renameOriginalExt);
              if (resolved.stem && resolved.stem !== originalStem) {
                renameCommittedRef.current = true;
                onCommitRename();
              } else {
                onCancelRename();
              }
            }}
          />
        ) : (
          <>
            <span className="beread-tree-label">{displayName}</span>

            {node.isIcloudPlaceholder && (
              <span
                className="beread-tree-cloud-icon"
                title="存储在 iCloud 中 — 点击下载"
                aria-label="iCloud 占位文件"
              >
                <CloudBadgeIcon size={12} />
              </span>
            )}

            <span className="beread-tree-trail">
              {isDir && !effectivelyEmpty && !isExpanded && collapsedCount > 0 && (
                <span className="beread-tree-count" aria-hidden="true">
                  {collapsedCount}
                </span>
              )}

              <span className={`beread-tree-row-actions${hasContextMenu ? ' is-visible' : ''}`}>
                <RowActionButton
                  title="更多操作"
                  ariaLabel={`${node.name} 更多操作`}
                  ariaExpanded={hasContextMenu}
                  tabIndex={sidebarOpen ? 0 : -1}
                  onClick={(e) => {
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    onOpenContextMenu(node, rect.left, rect.bottom + 4, true);
                  }}
                >
                  <MoreHorizontalIcon size={13} />
                </RowActionButton>
              </span>
            </span>
          </>
        )}
      </div>

      {isRenaming && renameError && (
        <div className="beread-tree-inline-error" style={depthStyle}>
          {renameError}
        </div>
      )}
    </div>
  );
});

export const VaultSidebar: React.FC<VaultSidebarProps> = ({
  open,
  onResizingChange,
}) => {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const storeVaultName = useVaultStore((s) => s.vaultName);
  const isIcloudDrive = useVaultStore((s) => s.isIcloudDrive);
  const gitStatus = useVaultStore((s) => s.gitStatus);
  const tree = useVaultStore((s) => s.tree);
  const treeSortOrder = useVaultStore((s) => s.treeSortOrder ?? 'name-asc');
  const setTreeSortOrder = useVaultStore((s) => s.setTreeSortOrder);
  const activeFilePath = useVaultStore((s) => s.activePath);
  const openTabs = useVaultStore((s) => s.openTabs);
  const sidebarWidth = useVaultStore((s) => s.sidebarWidth);
  const openFile = useVaultStore((s) => s.selectFile);
  const isVaultSwitcherOpen = useVaultStore((s) => s.isVaultSwitcherOpen);
  const toggleVaultSwitcher = useVaultStore((s) => s.toggleVaultSwitcher);
  const createNote = useVaultStore((s) => s.createNote);
  const createFolder = useVaultStore((s) => s.createFolder);
  const renameEntry = useVaultStore((s) => s.renameEntry);
  const duplicateEntry = useVaultStore((s) => s.duplicateEntry);
  const moveEntry = useVaultStore((s) => s.moveEntry);
  const deleteEntry = useVaultStore((s) => s.deleteEntry);
  const revealInFinder = useVaultStore((s) => s.revealInFinder);
  const syncGit = useVaultStore((s) => s.syncGit);
  const syncVaultGit = useVaultStore((s) => s.syncVaultGit);
  const vaultSyncConfigs = useVaultStore((s) => s.vaultSyncConfigs);
  const getVaultSyncConfig = useVaultStore((s) => s.getVaultSyncConfig);
  const rawScratchFiles = useVaultStore((s) => s.scratchFiles);
  const scratchFileEntries = useVaultStore((s) => s.scratchFileEntries);
  const sidebarWorkspaceMode = useVaultStore((s) => s.sidebarWorkspaceMode ?? 'vault');
  const openScratchFilesFromPicker = useVaultStore((s) => s.openScratchFilesFromPicker);
  const removeScratchFile = useVaultStore((s) => s.removeScratchFile);
  const clearScratchFiles = useVaultStore((s) => s.clearScratchFiles);
  const copyPath = useVaultStore((s) => s.copyPath);
  const toggleLeftSidebar = useVaultStore((s) => s.toggleLeftSidebar);
  const setLeftSidebarOpen = useVaultStore((s) => s.setLeftSidebarOpen);
  const setSidebarWidth = useVaultStore((s) => s.setSidebarWidth);

  const scratchFiles = rawScratchFiles ?? EMPTY_STRING_LIST;
  const isScratchMode = sidebarWorkspaceMode === 'scratch';
  const activeVaultSyncMode = useMemo(() => {
    if (typeof getVaultSyncConfig === 'function') {
      return getVaultSyncConfig(vaultPath)?.mode ?? 'local';
    }
    return vaultSyncConfigs?.[vaultPath]?.mode ?? 'local';
  }, [getVaultSyncConfig, vaultSyncConfigs, vaultPath]);
  const showGitControls = Boolean(gitStatus?.isRepo && activeVaultSyncMode === 'git');

  const vaultName =
    storeVaultName ||
    (vaultPath ? vaultPath.split('/').filter(Boolean).pop() ?? vaultPath : 'BeRead Vault');

  // Folders start collapsed (as in Obsidian); open/closed state is remembered per vault.
  const expandedKey = vaultPath ? `${EXPANDED_DIRS_STORAGE_PREFIX}${vaultPath}` : null;
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>(() =>
    loadExpandedDirs(expandedKey)
  );
  const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(null);
  // Inline creation state (New Note / New Folder)
  const [creatingState, setCreatingState] = useState<CreatingState>(null);
  const [createDraft, setCreateDraft] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [isCreatingSubmitting, setIsCreatingSubmitting] = useState(false);
  const createInputRef = useRef<HTMLInputElement>(null);
  const createEscapedRef = useRef(false);
  const isCreatingSubmittingRef = useRef(false);
  // MoveToModal & AssetManagerModal state
  const [movingNode, setMovingNode] = useState<TreeNode | null>(null);
  const [assetManagerOpen, setAssetManagerOpen] = useState(false);

  const loadedExpandedKeyRef = useRef(expandedKey);
  const expandedWriteTimerRef = useRef<number | null>(null);
  const pendingExpandedWriteRef = useRef<{
    key: string;
    dirs: Record<string, boolean>;
  } | null>(null);

  const flushExpandedDirsWrite = useCallback(() => {
    if (expandedWriteTimerRef.current !== null) {
      window.clearTimeout(expandedWriteTimerRef.current);
      expandedWriteTimerRef.current = null;
    }
    const pending = pendingExpandedWriteRef.current;
    if (!pending) return;
    pendingExpandedWriteRef.current = null;
    try {
      const openDirs = Object.keys(pending.dirs).filter((k) => pending.dirs[k]);
      localStorage.setItem(pending.key, JSON.stringify(openDirs));
    } catch {
      /* storage unavailable: state just isn't remembered */
    }
  }, []);

  useEffect(() => {
    if (loadedExpandedKeyRef.current === expandedKey) return;
    flushExpandedDirsWrite();
    loadedExpandedKeyRef.current = expandedKey;
    setExpandedDirs(loadExpandedDirs(expandedKey));
    setSelectedFolderPath(null);
    setCreatingState(null);
    setCreateDraft('');
    setCreateError(null);
    setMovingNode(null);
  }, [expandedKey, flushExpandedDirsWrite]);

  useEffect(() => {
    if (!expandedKey || loadedExpandedKeyRef.current !== expandedKey) return;
    pendingExpandedWriteRef.current = { key: expandedKey, dirs: expandedDirs };
    if (expandedWriteTimerRef.current !== null) {
      window.clearTimeout(expandedWriteTimerRef.current);
    }
    expandedWriteTimerRef.current = window.setTimeout(
      flushExpandedDirsWrite,
      EXPANDED_DIRS_WRITE_DEBOUNCE_MS
    );
  }, [expandedKey, expandedDirs, flushExpandedDirsWrite]);

  useEffect(() => {
    return () => {
      flushExpandedDirsWrite();
    };
  }, [flushExpandedDirsWrite]);

  const vaultPathRef = useRef(vaultPath);
  vaultPathRef.current = vaultPath;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const moveEntryRef = useRef(moveEntry);
  moveEntryRef.current = moveEntry;

  // Remap expandedDirs keys on rename/move and auto-expand the destination folder after a move.
  useEffect(() => {
    const unregister: unknown = registerEntryPathChangedHook(
      (fromPath: string, toPath: string) => {
        const normFrom = normalizePosixPath(fromPath);
        const normTo = normalizePosixPath(toPath);
        const fromParent = getParentDir(normFrom);
        const toParent = getParentDir(normTo);
        const normalizedVault = normalizePosixPath(vaultPathRef.current);

        const remapIfMatched = (p: string): string => {
          const normP = normalizePosixPath(p);
          if (normP === normFrom) return normTo;
          if (normP.startsWith(`${normFrom}/`)) {
            return `${normTo}${normP.slice(normFrom.length)}`;
          }
          return p;
        };

        setExpandedDirs((prev) => {
          let changed = false;
          const next: Record<string, boolean> = {};
          for (const [key, val] of Object.entries(prev)) {
            if (!val) continue;
            const remapped = remapIfMatched(key);
            if (remapped !== key) changed = true;
            next[remapped] = true;
          }

          if (toParent && toParent !== fromParent) {
            let curr = toParent;
            while (curr && curr !== normalizedVault) {
              if (normalizedVault && !curr.startsWith(`${normalizedVault}/`)) {
                break;
              }
              if (!next[curr]) {
                next[curr] = true;
                changed = true;
              }
              if (!normalizedVault) break;
              curr = getParentDir(curr);
            }
          }

          return changed ? next : prev;
        });

        setSelectedFolderPath((prev) => {
          if (!prev) return prev;
          const remapped = remapIfMatched(prev);
          return remapped !== prev ? remapped : prev;
        });
      }
    );

    return () => {
      if (typeof unregister === 'function') {
        (unregister as () => void)();
      }
    };
  }, []);
  const visibleSidebarTree = useMemo(
    () => filterVisibleSidebarTree(tree),
    [tree]
  );
  const sortedTree = useMemo(
    () => sortTreeNodes(visibleSidebarTree, treeSortOrder, true),
    [visibleSidebarTree, treeSortOrder]
  );

  // Reveal the open note: expand its parent folders once per note change. Later tree
  // refreshes (external edits, new notes) never reopen folders the user collapsed.
  const revealedPathRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeFilePath || revealedPathRef.current === activeFilePath) return;
    const parents: string[] = [];
    let found = false;
    const collect = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.path === activeFilePath) found = true;
        else if (n.isDir && activeFilePath.startsWith(`${n.path}/`)) {
          parents.push(n.path);
          if (n.children) collect(n.children);
        }
      }
    };
    collect(sortedTree);
    if (!found) return; // tree not loaded yet; try again when it arrives
    revealedPathRef.current = activeFilePath;
    if (parents.length === 0) return;
    setExpandedDirs((prev) =>
      parents.every((p) => prev[p]) ? prev : { ...prev, ...Object.fromEntries(parents.map((p) => [p, true])) }
    );
  }, [activeFilePath, sortedTree]);

  const openTabSet = useMemo(() => new Set(openTabs), [openTabs]);

  // Drag-resize state
  const [dragCollapseHint, setDragCollapseHint] = useState(false);
  const resizerRafRef = useRef<number | null>(null);
  const resizerPendingXRef = useRef<number | null>(null);
  const dragStateRef = useRef<{
    dragging: boolean;
    startX: number;
    startWidth: number;
    rawWidth: number;
    lastValidWidth: number;
  }>({
    dragging: false,
    startX: 0,
    startWidth: SIDEBAR_WIDTH_DEFAULT,
    rawWidth: SIDEBAR_WIDTH_DEFAULT,
    lastValidWidth: SIDEBAR_WIDTH_DEFAULT,
  });

  // Pointer drag-and-drop state
  const [dragVisual, setDragVisual] = useState<DragVisualState | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTargetState>(null);
  const asideRef = useRef<HTMLElement>(null);
  const fileTreeRef = useRef<HTMLDivElement>(null);
  const dragGhostRef = useRef<HTMLDivElement>(null);
  const dropTargetRef = useRef<DropTargetState>(null);
  const suppressNextClickRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const autoExpandTimerRef = useRef<number | null>(null);
  const autoExpandPathRef = useRef<string | null>(null);

  // Virtualized tree scroll window state (only active when visibleItems.length > VIRTUALIZE_THRESHOLD)
  const [treeScrollTop, setTreeScrollTop] = useState(0);
  const [treeViewportHeight, setTreeViewportHeight] = useState(600);
  const lastVirtualScrollRowRef = useRef(-1);
  const scrolledToActivePathRef = useRef<string | null>(null);
  const createSessionSeqRef = useRef(0);
  const focusedCreateSessionRef = useRef(0);
  const pendingFocusPathRef = useRef<string | null>(null);
  const prevCreatingSubmittingRef = useRef(isCreatingSubmitting);

  // Inline rename state
  const [renamingNode, setRenamingNode] = useState<TreeNode | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameOriginalExt, setRenameOriginalExt] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [isRenamingSubmitting, setIsRenamingSubmitting] = useState(false);

  // Context menu state
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const vaultTriggerRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  // Git sync state
  const [isSyncingGit, setIsSyncingGit] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);

  useEffect(() => {
    const aside = asideRef.current;
    if (aside) {
      if (open) {
        aside.removeAttribute('inert');
      } else {
        aside.setAttribute('inert', '');
      }
    }
    if (!open) {
      setRenamingNode(null);
      setRenameDraft('');
      setRenameOriginalExt('');
      setRenameError(null);
      setContextMenu(null);
      setCreatingState(null);
      setCreateDraft('');
      setCreateError(null);
      dragCleanupRef.current?.();
    }
  }, [open]);

  useEffect(() => {
    if (!isScratchMode) return;
    setRenamingNode(null);
    setRenameDraft('');
    setRenameOriginalExt('');
    setRenameError(null);
    setContextMenu(null);
    setCreatingState(null);
    setCreateDraft('');
    setCreateError(null);
    setSelectedFolderPath(null);
    dragCleanupRef.current?.();
  }, [isScratchMode]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      if (resizerRafRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(resizerRafRef.current);
        resizerRafRef.current = null;
      }
      resizerPendingXRef.current = null;
    };
  }, []);

  const creatingParentDirPath = creatingState?.parentDirPath ?? '';
  const baseVisibleItems = useMemo(
    () => flattenVisibleTree(sortedTree, expandedDirs),
    [sortedTree, expandedDirs]
  );

  const visibleItems = useMemo(() => {
    if (!creatingParentDirPath) return baseVisibleItems;
    return baseVisibleItems.map((item, idx) => {
      const { guideStartLevel, guideEndFromLevel } = computeGuideBoundsForIndex(
        baseVisibleItems,
        idx,
        creatingParentDirPath
      );
      if (
        guideStartLevel === item.guideStartLevel &&
        guideEndFromLevel === item.guideEndFromLevel
      ) {
        return item;
      }
      return { ...item, guideStartLevel, guideEndFromLevel };
    });
  }, [baseVisibleItems, creatingParentDirPath]);

  const virtualLayout = useMemo(() => {
    const count = visibleItems.length;
    const offsets = new Float64Array(count + 1);
    const gaps = new Uint8Array(count);
    let y = 0;
    for (let i = 0; i < count; i++) {
      const hasGap = itemHasRootGap(visibleItems, i);
      gaps[i] = hasGap ? 1 : 0;
      offsets[i] = y;
      y += VIRTUAL_ROW_HEIGHT + (hasGap ? VIRTUAL_ROOT_GAP : 0);
    }
    offsets[count] = y;
    return { offsets, gaps, totalHeight: y };
  }, [visibleItems]);

  const isVirtualized = visibleItems.length > VIRTUALIZE_THRESHOLD;
  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;
  const virtualLayoutRef = useRef(virtualLayout);
  virtualLayoutRef.current = virtualLayout;
  const isVirtualizedRef = useRef(isVirtualized);
  isVirtualizedRef.current = isVirtualized;
  const treeViewportHeightRef = useRef(treeViewportHeight);
  treeViewportHeightRef.current = treeViewportHeight;

  useEffect(() => {
    if (!renamingNode) return;
    const stillVisible = visibleItems.some(
      (item) => item.node.path === renamingNode.path
    );
    if (!stillVisible) {
      setRenamingNode(null);
      setRenameDraft('');
      setRenameOriginalExt('');
      setRenameError(null);
    }
  }, [renamingNode, visibleItems]);

  useEffect(() => {
    const el = fileTreeRef.current;
    if (!el || !isVirtualized || isScratchMode) return;
    const syncHeight = () => {
      const h = el.clientHeight;
      if (h > 0) {
        setTreeViewportHeight((prev) => (prev === h ? prev : h));
      }
    };
    syncHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isVirtualized, open, isScratchMode]);

  useEffect(() => {
    scrolledToActivePathRef.current = null;
  }, [vaultPath]);

  useEffect(() => {
    if (isScratchMode || !activeFilePath || scrolledToActivePathRef.current === activeFilePath) {
      return;
    }
    const container = fileTreeRef.current;
    if (!container) return;
    const activeIdx = visibleItems.findIndex(
      (item) => !item.isDir && item.node.path === activeFilePath
    );
    if (activeIdx === -1) return;
    scrolledToActivePathRef.current = activeFilePath;

    const viewportH = container.clientHeight;
    if (viewportH <= 0) return;

    if (visibleItems.length > VIRTUALIZE_THRESHOLD) {
      const rowTop = virtualLayout.offsets[activeIdx];
      const rowBottom = virtualLayout.offsets[activeIdx + 1];
      const rowHeight = rowBottom - rowTop;
      const viewTop = container.scrollTop;
      const viewBottom = viewTop + viewportH;
      if (rowTop < viewTop || rowBottom > viewBottom) {
        const nextTop = Math.max(
          0,
          rowTop - Math.max(0, (viewportH - rowHeight) / 2)
        );
        container.scrollTop = nextTop;
        lastVirtualScrollRowRef.current = findVirtualIndexForOffset(
          virtualLayout.offsets,
          visibleItems.length,
          nextTop
        );
        setTreeScrollTop(nextTop);
      }
    } else {
      const rows = container.querySelectorAll<HTMLElement>('.beread-tree-row');
      rows[activeIdx]?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [activeFilePath, visibleItems, virtualLayout, isScratchMode]);

  const activeAncestorPaths = useMemo(() => {
    const ancestors = new Set<string>();
    if (!activeFilePath) return ancestors;
    let current = getParentDir(activeFilePath);
    while (current) {
      ancestors.add(current);
      current = getParentDir(current);
    }
    return ancestors;
  }, [activeFilePath]);

  const effectiveViewportHeight = treeViewportHeight > 0 ? treeViewportHeight : 600;
  const virtualStart = isVirtualized
    ? Math.max(
        0,
        findVirtualIndexForOffset(
          virtualLayout.offsets,
          visibleItems.length,
          treeScrollTop
        ) - VIRTUAL_OVERSCAN
      )
    : 0;
  const virtualEnd = isVirtualized
    ? Math.min(
        visibleItems.length,
        findVirtualIndexForOffset(
          virtualLayout.offsets,
          visibleItems.length,
          treeScrollTop + effectiveViewportHeight
        ) +
          1 +
          VIRTUAL_OVERSCAN
      )
    : visibleItems.length;
  const topSpacerHeight = isVirtualized ? virtualLayout.offsets[virtualStart] : 0;
  const bottomSpacerHeight = isVirtualized
    ? Math.max(0, virtualLayout.totalHeight - virtualLayout.offsets[virtualEnd])
    : 0;
  const renderedSlice = isVirtualized
    ? visibleItems.slice(virtualStart, virtualEnd)
    : visibleItems;

  const hasNestedCreateAnchor = Boolean(
    creatingState?.parentDirPath &&
      renderedSlice.some((item) => item.node.path === creatingState.parentDirPath)
  );

  useEffect(() => {
    if (!creatingState) {
      focusedCreateSessionRef.current = 0;
      return;
    }
    const sessionSeq = createSessionSeqRef.current;
    if (focusedCreateSessionRef.current === sessionSeq) return;

    if (creatingState.parentDirPath) {
      const parentIdx = visibleItems.findIndex(
        (item) => item.node.path === creatingState.parentDirPath
      );
      if (parentIdx !== -1) {
        const container = fileTreeRef.current;
        if (isVirtualized) {
          const viewportH =
            container && container.clientHeight > 0
              ? container.clientHeight
              : effectiveViewportHeight;
          const rowTop = virtualLayout.offsets[parentIdx];
          const rowBottom = virtualLayout.offsets[parentIdx + 1];
          const rowHeight = rowBottom - rowTop;
          const viewTop = container ? container.scrollTop : treeScrollTop;
          const viewBottom = viewTop + viewportH;
          if (!hasNestedCreateAnchor || rowTop < viewTop || rowBottom > viewBottom) {
            const nextTop = Math.max(
              0,
              rowTop - Math.max(0, (viewportH - rowHeight) / 2)
            );
            if (container) {
              container.scrollTop = nextTop;
            }
            lastVirtualScrollRowRef.current = findVirtualIndexForOffset(
              virtualLayout.offsets,
              visibleItems.length,
              nextTop
            );
            if (treeScrollTop !== nextTop) {
              setTreeScrollTop(nextTop);
              return;
            }
          }
        } else if (container) {
          const rows = container.querySelectorAll<HTMLElement>('.beread-tree-row');
          rows[parentIdx]?.scrollIntoView?.({ block: 'nearest' });
        }
      }
    }

    createEscapedRef.current = false;
    isCreatingSubmittingRef.current = false;
    const input = createInputRef.current;
    if (input) {
      focusedCreateSessionRef.current = sessionSeq;
      input.focus();
    }
  }, [
    creatingState,
    effectiveViewportHeight,
    hasNestedCreateAnchor,
    isVirtualized,
    treeScrollTop,
    virtualLayout,
    visibleItems,
  ]);

  useEffect(() => {
    const wasSubmitting = prevCreatingSubmittingRef.current;
    prevCreatingSubmittingRef.current = isCreatingSubmitting;
    if (!creatingState || isCreatingSubmitting) return;
    if (wasSubmitting && createError) {
      createEscapedRef.current = false;
      const refocus = () => {
        const input = createInputRef.current;
        if (input && !input.disabled) {
          input.focus();
        }
      };
      refocus();
      queueMicrotask(refocus);
      const rafId =
        typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame(refocus)
          : null;
      return () => {
        if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(rafId);
        }
      };
    }
  }, [creatingState, isCreatingSubmitting, createError]);

  useEffect(() => {
    const targetPath = pendingFocusPathRef.current;
    if (!targetPath || !fileTreeRef.current) return;
    const rows = fileTreeRef.current.querySelectorAll<HTMLElement>('.beread-tree-row');
    for (const row of rows) {
      if (row.getAttribute('data-node-path') === targetPath) {
        pendingFocusPathRef.current = null;
        row.focus();
        break;
      }
    }
  }, [virtualStart, virtualEnd, visibleItems]);

  const expandDirWithAncestors = useCallback((dirPath: string) => {
    if (!dirPath) return;
    const normalizedVault = normalizePosixPath(vaultPathRef.current);
    const dirsToExpand: string[] = [];
    let curr = normalizePosixPath(dirPath);
    while (curr && curr !== normalizedVault) {
      if (normalizedVault && !curr.startsWith(`${normalizedVault}/`)) {
        break;
      }
      dirsToExpand.push(curr);
      if (!normalizedVault) break;
      curr = getParentDir(curr);
    }
    if (dirsToExpand.length === 0) return;
    setExpandedDirs((prev) => {
      if (dirsToExpand.every((d) => prev[d])) return prev;
      const next = { ...prev };
      for (const d of dirsToExpand) {
        next[d] = true;
      }
      return next;
    });
  }, []);

  const toggleDir = useCallback((path: string) => {
    if (suppressNextClickRef.current) return;
    setSelectedFolderPath(path);
    setExpandedDirs((prev) => ({
      ...prev,
      [path]: !(prev[path] ?? false),
    }));
  }, []);

  const handleSelectEmptyDir = useCallback((path: string) => {
    if (suppressNextClickRef.current) return;
    setSelectedFolderPath(path);
  }, []);

  const handleSelectFile = useCallback(
    (path: string, options?: { newTab?: boolean }) => {
      if (suppressNextClickRef.current) return;
      setSelectedFolderPath(null);
      if (options?.newTab) {
        void openFile(path, { newTab: true });
      } else {
        void openFile(path);
      }
    },
    [openFile]
  );

  const cancelCreate = useCallback(() => {
    setCreatingState(null);
    setCreateDraft('');
    setCreateError(null);
  }, []);

  const focusTreeRowAtIndex = useCallback((targetIdx: number) => {
    const items = visibleItemsRef.current;
    if (targetIdx < 0 || targetIdx >= items.length) return;
    const targetPath = items[targetIdx].node.path;
    const container = fileTreeRef.current;
    if (!container) return;

    if (isVirtualizedRef.current) {
      const layout = virtualLayoutRef.current;
      const viewportH =
        container.clientHeight > 0
          ? container.clientHeight
          : treeViewportHeightRef.current > 0
            ? treeViewportHeightRef.current
            : 600;
      const rowTop = layout.offsets[targetIdx];
      const rowBottom = layout.offsets[targetIdx + 1];
      const viewTop = container.scrollTop;
      const viewBottom = viewTop + viewportH;
      if (rowTop < viewTop) {
        container.scrollTop = rowTop;
        lastVirtualScrollRowRef.current = findVirtualIndexForOffset(
          layout.offsets,
          items.length,
          rowTop
        );
        setTreeScrollTop(rowTop);
      } else if (rowBottom > viewBottom) {
        const nextTop = Math.max(0, rowBottom - viewportH);
        container.scrollTop = nextTop;
        lastVirtualScrollRowRef.current = findVirtualIndexForOffset(
          layout.offsets,
          items.length,
          nextTop
        );
        setTreeScrollTop(nextTop);
      }
    }

    const rows = container.querySelectorAll<HTMLElement>('.beread-tree-row');
    for (const row of rows) {
      if (row.getAttribute('data-node-path') === targetPath) {
        pendingFocusPathRef.current = null;
        row.focus();
        if (!isVirtualizedRef.current) {
          row.scrollIntoView?.({ block: 'nearest' });
        }
        return;
      }
    }
    pendingFocusPathRef.current = targetPath;
  }, []);

  const handleTreeKeyNavigate = useCallback(
    (
      rowIndex: number,
      key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'
    ) => {
      const items = visibleItemsRef.current;
      const item = items[rowIndex];
      if (!item) return;

      if (key === 'ArrowDown') {
        if (rowIndex + 1 < items.length) {
          focusTreeRowAtIndex(rowIndex + 1);
        }
        return;
      }
      if (key === 'ArrowUp') {
        if (rowIndex - 1 >= 0) {
          focusTreeRowAtIndex(rowIndex - 1);
        }
        return;
      }
      if (key === 'ArrowRight') {
        if (item.isDir && !item.isExpanded) {
          setSelectedFolderPath(item.node.path);
          if (!item.isEmptyDir) {
            setExpandedDirs((prev) => ({ ...prev, [item.node.path]: true }));
          }
        } else if (
          item.isDir &&
          item.isExpanded &&
          rowIndex + 1 < items.length &&
          items[rowIndex + 1].depth > item.depth
        ) {
          focusTreeRowAtIndex(rowIndex + 1);
        }
        return;
      }
      if (key === 'ArrowLeft') {
        if (item.isDir && item.isExpanded) {
          setSelectedFolderPath(item.node.path);
          setExpandedDirs((prev) => ({ ...prev, [item.node.path]: false }));
        } else if (item.depth > 0) {
          for (let j = rowIndex - 1; j >= 0; j--) {
            if (items[j].depth < item.depth) {
              focusTreeRowAtIndex(j);
              break;
            }
          }
        }
      }
    },
    [focusTreeRowAtIndex]
  );

  const openCreateInParent = useCallback(
    (mode: 'note' | 'folder', parentDirPath: string, allowToggle = false) => {
      setContextMenu(null);
      setRenamingNode(null);
      createSessionSeqRef.current += 1;
      focusedCreateSessionRef.current = 0;
      setCreatingState((prev) => {
        if (allowToggle && prev && prev.mode === mode && prev.parentDirPath === parentDirPath) {
          return null;
        }
        return { mode, parentDirPath };
      });
      if (parentDirPath) {
        expandDirWithAncestors(parentDirPath);
        setSelectedFolderPath(parentDirPath);
        if (isVirtualizedRef.current) {
          const items = visibleItemsRef.current;
          const parentIdx = items.findIndex((item) => item.node.path === parentDirPath);
          if (parentIdx !== -1) {
            const layout = virtualLayoutRef.current;
            const container = fileTreeRef.current;
            const viewportH =
              container && container.clientHeight > 0
                ? container.clientHeight
                : treeViewportHeightRef.current > 0
                  ? treeViewportHeightRef.current
                  : 600;
            const rowTop = layout.offsets[parentIdx];
            const rowBottom = layout.offsets[parentIdx + 1];
            const rowHeight = rowBottom - rowTop;
            const viewTop = container ? container.scrollTop : 0;
            const viewBottom = viewTop + viewportH;
            if (rowTop < viewTop || rowBottom > viewBottom) {
              const nextTop = Math.max(
                0,
                rowTop - Math.max(0, (viewportH - rowHeight) / 2)
              );
              if (container) {
                container.scrollTop = nextTop;
              }
              lastVirtualScrollRowRef.current = findVirtualIndexForOffset(
                layout.offsets,
                items.length,
                nextTop
              );
              setTreeScrollTop(nextTop);
            }
          }
        }
      }
      setCreateDraft('');
      setCreateError(null);
    },
    [expandDirWithAncestors]
  );

  const handleHeaderCreateClick = (mode: 'note' | 'folder') => {
    const targetParent =
      selectedFolderPath && findDirInTree(sortedTree, selectedFolderPath)
        ? selectedFolderPath
        : activeFilePath
          ? getParentFolderInsideVault(activeFilePath, vaultPath)
          : '';
    openCreateInParent(mode, targetParent, true);
  };

  const submitCreate = async () => {
    const trimmed = createDraft.trim().replace(/^\/+/, '');
    if (!trimmed) {
      cancelCreate();
      return;
    }
    if (!creatingState || isCreatingSubmitting || isCreatingSubmittingRef.current) return;

    const parentRel = creatingState.parentDirPath
      ? toVaultRelativePath(creatingState.parentDirPath, vaultPath)
      : '';
    const relTarget = parentRel ? `${parentRel}/${trimmed}` : trimmed;

    isCreatingSubmittingRef.current = true;
    setIsCreatingSubmitting(true);
    setCreateError(null);
    try {
      if (creatingState.mode === 'note') {
        await createNote(relTarget);
      } else {
        await createFolder(relTarget);
      }
      setCreatingState(null);
      setCreateDraft('');
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      isCreatingSubmittingRef.current = false;
      setIsCreatingSubmitting(false);
    }
  };

  const handleRowPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, node: TreeNode, isDir: boolean) => {
      if (e.button !== 0) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest('button, input, textarea, select')) return;

      dragCleanupRef.current?.();

      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      let active = false;
      let moveRafId: number | null = null;
      let autoScrollRafId: number | null = null;
      let pendingMovePos: { x: number; y: number } | null = null;
      let latestPointerPos: { x: number; y: number } | null = null;

      const clearAutoExpandTimer = () => {
        if (autoExpandTimerRef.current !== null) {
          window.clearTimeout(autoExpandTimerRef.current);
          autoExpandTimerRef.current = null;
        }
        autoExpandPathRef.current = null;
      };

      const stopAutoScroll = () => {
        if (autoScrollRafId !== null && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(autoScrollRafId);
        }
        autoScrollRafId = null;
      };

      const updateDropTarget = (next: DropTargetState) => {
        const prev = dropTargetRef.current;
        if (prev?.kind === next?.kind && prev?.dirPath === next?.dirPath) {
          return;
        }
        dropTargetRef.current = next;
        setDropTarget(next);
      };

      const stepAutoScroll = () => {
        autoScrollRafId = null;
        if (!active || !latestPointerPos || !fileTreeRef.current) return;
        const treeEl = fileTreeRef.current;
        const rect = treeEl.getBoundingClientRect();
        const { x, y } = latestPointerPos;
        if (
          rect.width <= 0 ||
          rect.height <= 0 ||
          x < rect.left ||
          x > rect.right ||
          y < rect.top ||
          y > rect.bottom
        ) {
          return;
        }
        let delta = 0;
        const distTop = y - rect.top;
        const distBottom = rect.bottom - y;
        if (distTop < DRAG_AUTO_SCROLL_EDGE_PX && treeEl.scrollTop > 0) {
          const ratio = 1 - Math.max(0, distTop) / DRAG_AUTO_SCROLL_EDGE_PX;
          delta = -Math.ceil(ratio * DRAG_AUTO_SCROLL_MAX_SPEED_PX);
        } else if (
          distBottom < DRAG_AUTO_SCROLL_EDGE_PX &&
          treeEl.scrollTop + treeEl.clientHeight < treeEl.scrollHeight
        ) {
          const ratio = 1 - Math.max(0, distBottom) / DRAG_AUTO_SCROLL_EDGE_PX;
          delta = Math.ceil(ratio * DRAG_AUTO_SCROLL_MAX_SPEED_PX);
        }
        if (delta !== 0) {
          treeEl.scrollTop += delta;
          pendingMovePos = { x, y };
          processPendingMove();
        }
      };

      const ensureAutoScroll = (pos: { x: number; y: number }) => {
        const treeEl = fileTreeRef.current;
        if (!treeEl || !active) {
          stopAutoScroll();
          return;
        }
        const rect = treeEl.getBoundingClientRect();
        if (
          rect.width <= 0 ||
          rect.height <= 0 ||
          pos.x < rect.left ||
          pos.x > rect.right ||
          pos.y < rect.top ||
          pos.y > rect.bottom
        ) {
          stopAutoScroll();
          return;
        }
        const nearTop = pos.y - rect.top < DRAG_AUTO_SCROLL_EDGE_PX && treeEl.scrollTop > 0;
        const nearBottom =
          rect.bottom - pos.y < DRAG_AUTO_SCROLL_EDGE_PX &&
          treeEl.scrollTop + treeEl.clientHeight < treeEl.scrollHeight;
        if (nearTop || nearBottom) {
          if (autoScrollRafId === null && typeof window.requestAnimationFrame === 'function') {
            autoScrollRafId = window.requestAnimationFrame(stepAutoScroll);
          }
        } else {
          stopAutoScroll();
        }
      };

      const processPendingMove = () => {
        moveRafId = null;
        const pos = pendingMovePos;
        pendingMovePos = null;
        if (!pos || !active) return;

        // Read hit-test BEFORE writing style.transform to avoid forced reflow
        const hitEl =
          typeof document.elementFromPoint === 'function'
            ? document.elementFromPoint(pos.x, pos.y)
            : null;
        if (dragGhostRef.current) {
          dragGhostRef.current.style.transform = `translate3d(${pos.x + 12}px, ${pos.y + 12}px, 0)`;
        }

        const rowEl = hitEl?.closest('.beread-tree-row') as HTMLElement | null;
        const rootDropZoneEl = hitEl?.closest(
          '.beread-tree-root-drop-zone'
        ) as HTMLElement | null;

        let nextTarget: DropTargetState = null;
        if (rowEl) {
          const targetPath = rowEl.getAttribute('data-node-path');
          const targetIsDir = rowEl.getAttribute('data-node-dir') === 'true';
          if (targetIsDir && targetPath && isValidDropTarget(node.path, isDir, targetPath)) {
            nextTarget = { kind: 'folder', dirPath: targetPath };
          }
        } else if (rootDropZoneEl) {
          const normalizedVault = normalizePosixPath(vaultPathRef.current);
          if (normalizedVault && isValidDropTarget(node.path, isDir, normalizedVault)) {
            nextTarget = { kind: 'root', dirPath: normalizedVault };
          }
        } else if (fileTreeRef.current && hitEl && fileTreeRef.current.contains(hitEl)) {
          // Only allow root drop on empty space below all tree items, never in the 8px .has-root-gap margin between rows
          const hasBottomSpacer =
            fileTreeRef.current.querySelector('[data-virtual-spacer="bottom"]') !== null;
          const itemWraps =
            fileTreeRef.current.querySelectorAll<HTMLElement>('.beread-tree-item-wrap');
          const isBelowAllItems =
            !hasBottomSpacer &&
            (itemWraps.length === 0 ||
              pos.y > itemWraps[itemWraps.length - 1].getBoundingClientRect().bottom);
          if (isBelowAllItems) {
            const normalizedVault = normalizePosixPath(vaultPathRef.current);
            if (normalizedVault && isValidDropTarget(node.path, isDir, normalizedVault)) {
              nextTarget = { kind: 'root', dirPath: normalizedVault };
            }
          }
        }

        updateDropTarget(nextTarget);
        ensureAutoScroll(pos);

        if (nextTarget?.kind === 'folder') {
          const targetDirPath = nextTarget.dirPath;
          const targetItem = visibleItemsRef.current.find(
            (item) => item.node.path === targetDirPath
          );
          if (autoExpandPathRef.current !== targetDirPath) {
            clearAutoExpandTimer();
            if (!targetItem?.isEmptyDir && !expandedDirsRef.current[targetDirPath]) {
              autoExpandPathRef.current = targetDirPath;
              autoExpandTimerRef.current = window.setTimeout(() => {
                autoExpandTimerRef.current = null;
                if (
                  dropTargetRef.current?.kind === 'folder' &&
                  dropTargetRef.current.dirPath === targetDirPath
                ) {
                  setExpandedDirs((prev) =>
                    prev[targetDirPath] ? prev : { ...prev, [targetDirPath]: true }
                  );
                }
              }, DRAG_AUTO_EXPAND_MS);
            }
          }
        } else {
          clearAutoExpandTimer();
        }
      };

      const teardown = (suppressClick: boolean) => {
        active = false;
        if (moveRafId !== null && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(moveRafId);
        }
        moveRafId = null;
        pendingMovePos = null;
        latestPointerPos = null;
        stopAutoScroll();
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('blur', onWindowBlur);
        clearAutoExpandTimer();
        dragCleanupRef.current = null;
        dropTargetRef.current = null;
        setDragVisual(null);
        setDropTarget(null);
        if (suppressClick) {
          suppressNextClickRef.current = true;
          window.setTimeout(() => {
            suppressNextClickRef.current = false;
          }, 0);
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!active) {
          const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
          if (dist < DRAG_THRESHOLD_PX) return;
          active = true;
          setContextMenu(null);
          window.getSelection?.()?.removeAllRanges();
          setDragVisual({
            sourcePath: node.path,
            sourceName: isDir ? node.name : displayFileName(node.name),
            sourceIsDir: isDir,
            initialX: ev.clientX,
            initialY: ev.clientY,
          });
        }

        latestPointerPos = { x: ev.clientX, y: ev.clientY };
        pendingMovePos = latestPointerPos;
        if (moveRafId === null) {
          if (typeof window.requestAnimationFrame === 'function') {
            moveRafId = window.requestAnimationFrame(processPendingMove);
          } else {
            processPendingMove();
          }
        }
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (active && ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          teardown(false);
        }
      };

      const onWindowBlur = () => {
        teardown(false);
      };

      const onPointerUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (moveRafId !== null) {
          if (typeof window.cancelAnimationFrame === 'function') {
            window.cancelAnimationFrame(moveRafId);
          }
          processPendingMove();
        }
        const finalTarget = active ? dropTargetRef.current : null;
        const wasActive = active;
        teardown(wasActive);
        if (wasActive && finalTarget) {
          void Promise.resolve(
            moveEntryRef.current(node.path, finalTarget.dirPath)
          ).catch(() => undefined);
        }
      };

      const onPointerCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        teardown(active);
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('blur', onWindowBlur);
      dragCleanupRef.current = () => teardown(false);
    },
    []
  );

  const startRename = useCallback(
    (node: TreeNode) => {
      setContextMenu(null);
      cancelCreate();
      const { stem, ext } = splitMarkdownName(node.name, isDirNode(node));
      setRenamingNode(node);
      setRenameOriginalExt(ext);
      setRenameDraft(stem);
      setRenameError(null);
    },
    [cancelCreate]
  );

  const cancelRename = useCallback(() => {
    setRenamingNode(null);
    setRenameDraft('');
    setRenameOriginalExt('');
    setRenameError(null);
  }, []);

  const handleChangeRenameDraft = useCallback((val: string) => {
    setRenameDraft(val);
    setRenameError((prev) => (prev ? null : prev));
  }, []);

  const renameStateRef = useRef({
    renamingNode,
    renameDraft,
    renameOriginalExt,
    isRenamingSubmitting,
  });
  renameStateRef.current = {
    renamingNode,
    renameDraft,
    renameOriginalExt,
    isRenamingSubmitting,
  };

  const commitRename = useCallback(async () => {
    const {
      renamingNode: currentNode,
      renameDraft: currentDraft,
      renameOriginalExt: currentExt,
      isRenamingSubmitting: submitting,
    } = renameStateRef.current;
    if (!currentNode || submitting) return;
    const originalStem = splitMarkdownName(currentNode.name, isDirNode(currentNode)).stem;
    const resolved = resolveRenameFinalName(currentDraft, currentExt);
    if (!resolved.stem || resolved.stem === originalStem || !resolved.finalName) {
      cancelRename();
      return;
    }
    const parent = getParentDir(currentNode.path);
    const toPath = parent ? `${parent}/${resolved.finalName}` : resolved.finalName;

    setIsRenamingSubmitting(true);
    setRenameError(null);
    try {
      await renameEntry(currentNode.path, toPath);
      setRenamingNode(null);
      setRenameDraft('');
      setRenameOriginalExt('');
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRenamingSubmitting(false);
    }
  }, [cancelRename, renameEntry]);

  const handleCommitRename = useCallback(() => {
    void commitRename();
  }, [commitRename]);

  const handleDeleteEntry = useCallback(
    async (path: string) => {
      setContextMenu(null);
      try {
        await deleteEntry(path);
      } catch {
        // Errors surface via store/bridge if any
      }
    },
    [deleteEntry]
  );

  const handleRevealInFinder = useCallback(
    async (path: string) => {
      setContextMenu(null);
      try {
        await revealInFinder(path);
      } catch {
        // Ignore platform errors outside macOS
      }
    },
    [revealInFinder]
  );

  const handleSyncGit = async () => {
    setContextMenu(null);
    if (isSyncingGit) return;
    setIsSyncingGit(true);
    setGitError(null);
    try {
      if (typeof syncVaultGit === 'function') {
        await syncVaultGit(vaultPath);
      } else {
        await syncGit();
      }
    } catch (err) {
      setGitError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSyncingGit(false);
    }
  };

  const handleOpenContextMenu = useCallback(
    (node: TreeNode, x: number, y: number, toggle = false) => {
      setContextMenu((prev) =>
        toggle && prev?.kind === 'tree' && prev.node.path === node.path
          ? null
          : { kind: 'tree', node, x, y }
      );
    },
    []
  );

  const handleResizerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!open) return;
    e.preventDefault();
    dragStateRef.current = {
      dragging: true,
      startX: e.clientX,
      startWidth: sidebarWidth,
      rawWidth: sidebarWidth,
      lastValidWidth: sidebarWidth,
    };
    onResizingChange?.(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const applyPendingResizerMove = useCallback(() => {
    resizerRafRef.current = null;
    const drag = dragStateRef.current;
    const clientX = resizerPendingXRef.current;
    resizerPendingXRef.current = null;
    if (!drag.dragging || clientX === null) return;
    const dx = clientX - drag.startX;
    drag.rawWidth = drag.startWidth + dx;

    if (drag.rawWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
      setDragCollapseHint((prev) => (prev ? prev : true));
      document.documentElement.style.setProperty('--sidebar-w', `${SIDEBAR_WIDTH_MIN}px`);
    } else {
      setDragCollapseHint((prev) => (prev ? false : prev));
      const clamped = clampSidebarWidth(drag.rawWidth);
      drag.lastValidWidth = clamped;
      document.documentElement.style.setProperty('--sidebar-w', `${clamped}px`);
    }
  }, []);

  const handleResizerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag.dragging) return;
    resizerPendingXRef.current = e.clientX;
    if (resizerRafRef.current === null) {
      if (typeof window.requestAnimationFrame === 'function') {
        resizerRafRef.current = window.requestAnimationFrame(applyPendingResizerMove);
      } else {
        applyPendingResizerMove();
      }
    }
  };

  const finishResizerDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag.dragging) return;
    if (resizerRafRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(resizerRafRef.current);
      resizerRafRef.current = null;
    }
    if (resizerPendingXRef.current !== null) {
      const dx = resizerPendingXRef.current - drag.startX;
      drag.rawWidth = drag.startWidth + dx;
      if (drag.rawWidth >= SIDEBAR_COLLAPSE_THRESHOLD) {
        drag.lastValidWidth = clampSidebarWidth(drag.rawWidth);
      }
      resizerPendingXRef.current = null;
    }
    drag.dragging = false;
    onResizingChange?.(false);
    setDragCollapseHint(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (drag.rawWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
      document.documentElement.style.setProperty('--sidebar-w', `${drag.startWidth}px`);
      setLeftSidebarOpen(false);
    } else {
      setSidebarWidth(drag.lastValidWidth);
    }
  };

  const handleResizerDoubleClick = () => {
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    document.documentElement.style.setProperty('--sidebar-w', `${SIDEBAR_WIDTH_DEFAULT}px`);
  };

  const isGitClean =
    !!gitStatus &&
    gitStatus.dirtyCount === 0 &&
    gitStatus.ahead === 0 &&
    gitStatus.behind === 0;

  const gitTooltipText = useMemo(() => {
    if (!gitStatus?.isRepo) return '';
    const branch = gitStatus.branch || 'HEAD';
    if (isSyncingGit) return `${branch} · 同步中…`;
    if (gitError) return `${branch} · 同步失败：${gitError}`;

    const parts: string[] = [branch];
    if (gitStatus.dirtyCount > 0) {
      parts.push(`${gitStatus.dirtyCount} 处改动`);
    }
    if (gitStatus.ahead > 0) {
      parts.push(`领先 ${gitStatus.ahead}`);
    }
    if (gitStatus.behind > 0) {
      parts.push(`落后 ${gitStatus.behind}`);
    }
    if (parts.length === 1) {
      parts.push('工作区干净');
    }
    parts.push('点击同步');
    return parts.join(' · ');
  }, [gitStatus, isSyncingGit, gitError]);

  const contextMenuItems: ContextMenuItem[] = (() => {
    if (!contextMenu) return [];
    if (contextMenu.kind === 'header') {
      if (isScratchMode) {
        const scratchHeaderItems: ContextMenuItem[] = [
          {
            id: 'scratch-header-open-external',
            label: '打开外部文档…',
            icon: <OpenFolderIcon size={14} />,
            onSelect: () => {
              void openScratchFilesFromPicker?.();
            },
          },
        ];
        if (scratchFiles.length > 0) {
          scratchHeaderItems.push(
            { type: 'divider', id: 'scratch-header-div-clear' },
            {
              id: 'scratch-header-clear',
              label: '清空临时工作区',
              icon: <TrashIcon size={14} />,
              danger: true,
              onSelect: () => {
                void clearScratchFiles?.();
              },
            }
          );
        }
        return scratchHeaderItems;
      }
      const items: ContextMenuItem[] = [
        {
          id: 'header-new-note',
          label: '新建笔记',
          icon: <NewNoteIcon size={14} />,
          onSelect: () => handleHeaderCreateClick('note'),
        },
        {
          id: 'header-new-folder',
          label: '新建文件夹',
          icon: <NewFolderIcon size={14} />,
          onSelect: () => handleHeaderCreateClick('folder'),
        },
        { type: 'divider', id: 'header-div-external' },
        {
          id: 'header-open-external',
          label: '打开外部文档…',
          icon: <OpenFolderIcon size={14} />,
          onSelect: () => {
            void openScratchFilesFromPicker?.();
          },
        },
        {
          id: 'header-manage-assets',
          label: '管理附件资源…',
          icon: <DatabaseIcon size={14} />,
          onSelect: () => setAssetManagerOpen(true),
        },
        { type: 'divider', id: 'header-div-sort' },
        { type: 'header', id: 'header-sec-sort', label: '排序方式' },
        ...SORT_ORDER_OPTIONS.map((order) => ({
          id: `sort-${order}`,
          label: SORT_ORDER_LABELS[order],
          icon: <SortOrderIcon size={14} />,
          checked: treeSortOrder === order,
          onSelect: () => {
            setTreeSortOrder?.(order);
          },
        })),
        { type: 'divider', id: 'header-div-collapse' },
        {
          id: 'header-collapse-all',
          label: '折叠全部文件夹',
          icon: <CollapseAllIcon size={14} />,
          disabled: Object.keys(expandedDirs).every((k) => !expandedDirs[k]),
          onSelect: () => setExpandedDirs({}),
        },
      ];
      if (showGitControls) {
        items.push(
          { type: 'divider', id: 'header-div-git' },
          {
            id: 'header-sync-git',
            label: isSyncingGit ? '同步中…' : '同步 Git 仓库',
            icon: <SyncIcon size={14} />,
            disabled: isSyncingGit,
            onSelect: () => {
              void handleSyncGit();
            },
          }
        );
      }
      return items;
    }
    if (contextMenu.kind === 'scratch') {
      const targetPath = contextMenu.path;
      return [
        {
          id: 'scratch-open-tab',
          label: '在标签页中打开',
          icon: <FileDocIcon size={14} />,
          onSelect: () => {
            setSelectedFolderPath(null);
            void openFile(targetPath, { newTab: true });
          },
        },
        {
          id: 'scratch-reveal',
          label: '在访达中显示',
          icon: <OpenFolderIcon size={14} />,
          onSelect: () => {
            void handleRevealInFinder(targetPath);
          },
        },
        {
          id: 'scratch-copy-abs',
          label: '复制绝对路径',
          icon: <CopyIcon size={14} />,
          onSelect: () => {
            void copyPath(targetPath, 'absolute');
          },
        },
        { type: 'divider', id: 'scratch-div-remove' },
        {
          id: 'scratch-remove',
          label: '从临时工作区移除',
          icon: <CloseIcon size={14} />,
          onSelect: () => {
            void removeScratchFile?.(targetPath);
          },
        },
      ];
    }
    if (contextMenu.kind === 'root') {
      return [
        {
          id: 'root-new-note',
          label: '新建笔记',
          icon: <NewNoteIcon size={14} />,
          onSelect: () => openCreateInParent('note', '', false),
        },
        {
          id: 'root-new-folder',
          label: '新建文件夹',
          icon: <NewFolderIcon size={14} />,
          onSelect: () => openCreateInParent('folder', '', false),
        },
      ];
    }

    const { node } = contextMenu;
    const nodeIsDir = isDirNode(node);
    const nodeIsMarkdown =
      !nodeIsDir &&
      Boolean(node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name));
    const copyTargetPath = node.isIcloudPlaceholder
      ? toLogicalIcloudPath(node.path)
      : node.path;

    const items: ContextMenuItem[] = [];
    if (nodeIsDir) {
      items.push(
        {
          id: 'new-note-in-folder',
          label: '新建笔记',
          icon: <NewNoteIcon size={14} />,
          onSelect: () => openCreateInParent('note', node.path, false),
        },
        {
          id: 'new-subfolder',
          label: '新建子文件夹',
          icon: <NewFolderIcon size={14} />,
          onSelect: () => openCreateInParent('folder', node.path, false),
        },
        { type: 'divider', id: 'divider-create' }
      );
    } else if (nodeIsMarkdown) {
      items.push(
        {
          id: 'open-in-new-tab',
          label: '在新标签页打开',
          icon: <FileDocIcon size={14} />,
          onSelect: () => {
            setSelectedFolderPath(null);
            void openFile(node.path, { newTab: true });
          },
        },
        { type: 'divider', id: 'divider-open-tab' }
      );
    }

    items.push({
      id: 'rename',
      label: '重命名',
      icon: <EditPenIcon size={14} />,
      onSelect: () => startRename(node),
    });
    if (!nodeIsDir) {
      items.push({
        id: 'duplicate-entry',
        label: '创建副本',
        icon: <CopyIcon size={14} />,
        disabled: Boolean(node.isIcloudPlaceholder),
        onSelect: () => {
          void duplicateEntry?.(node.path);
        },
      });
    }
    items.push(
      {
        id: 'move-to',
        label: '移动到…',
        icon: <MoveToFolderIcon size={14} />,
        onSelect: () => {
          setContextMenu(null);
          cancelCreate();
          setRenamingNode(null);
          setMovingNode(node);
        },
      },
      { type: 'divider', id: 'divider-1' },
      {
        id: 'copy-relative-path',
        label: '复制相对路径',
        icon: <CopyIcon size={14} />,
        onSelect: () => {
          void copyPath(copyTargetPath, 'relative');
        },
      },
      {
        id: 'copy-absolute-path',
        label: '复制绝对路径',
        icon: <CopyIcon size={14} />,
        onSelect: () => {
          void copyPath(copyTargetPath, 'absolute');
        },
      },
      {
        id: 'reveal-in-finder',
        label: '在 Finder 中显示',
        icon: <OpenFolderIcon size={14} />,
        onSelect: () => {
          void handleRevealInFinder(node.path);
        },
      }
    );
    if (showGitControls) {
      items.push({
        id: 'sync-git',
        label: isSyncingGit ? '同步中…' : '同步',
        icon: <SyncIcon size={14} />,
        disabled: isSyncingGit,
        onSelect: () => {
          void handleSyncGit();
        },
      });
    }
    items.push(
      { type: 'divider', id: 'divider-2' },
      {
        id: 'delete-entry',
        label: '移到废纸篓',
        icon: <TrashIcon size={14} />,
        danger: true,
        onSelect: () => {
          void handleDeleteEntry(node.path);
        },
      }
    );
    return items;
  })();

  const isDraggingNested = Boolean(
    dragVisual &&
      vaultPath &&
      isValidDropTarget(
        dragVisual.sourcePath,
        dragVisual.sourceIsDir,
        normalizePosixPath(vaultPath)
      )
  );

  const renderInlineCreateRow = (depth: number, parentRowIdx?: number) => {
    if (!creatingState) return null;
    const depthStyle = { '--depth': depth } as React.CSSProperties;
    const nextDepth =
      parentRowIdx !== undefined && parentRowIdx + 1 < visibleItems.length
        ? visibleItems[parentRowIdx + 1].depth
        : 0;
    return (
      <div
        className={`beread-tree-create-wrap${depth > 0 ? ' is-nested' : ''}`}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        {depth > 0 && (
          <span className="beread-tree-guides" aria-hidden="true">
            {Array.from({ length: depth }, (_, level) => (
              <span
                key={level}
                className="beread-tree-guide-line"
                data-guide-start={level === depth - 1 ? 'true' : undefined}
                data-guide-end={nextDepth <= level ? 'true' : undefined}
                style={{ '--guide-level': level } as React.CSSProperties}
              />
            ))}
          </span>
        )}
        <div
          className="beread-tree-row beread-tree-create-row"
          data-depth={depth}
          style={depthStyle}
        >
          <span className="beread-tree-create-icon" aria-hidden="true">
            {creatingState.mode === 'note' ? (
              <FileDocIcon size={14} />
            ) : (
              <TivanoFolderIcon size={14} />
            )}
          </span>
          <input
            ref={createInputRef}
            type="text"
            className="beread-tree-inline-input"
            value={createDraft}
            disabled={isCreatingSubmitting}
            placeholder={creatingState.mode === 'note' ? '输入笔记名称…' : '输入文件夹名称…'}
            aria-label={creatingState.mode === 'note' ? '新建笔记名称' : '新建文件夹名称'}
            onChange={(e) => {
              setCreateDraft(e.target.value);
              if (createError) setCreateError(null);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (isImeComposingReactEvent(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void submitCreate();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                createEscapedRef.current = true;
                cancelCreate();
              }
            }}
            onBlur={() => {
              if (createEscapedRef.current) {
                createEscapedRef.current = false;
                return;
              }
              if (isCreatingSubmitting || isCreatingSubmittingRef.current) {
                return;
              }
              if (createDraft.trim()) {
                void submitCreate();
              } else {
                cancelCreate();
              }
            }}
          />
        </div>
        {createError && (
          <div className="beread-tree-create-error" style={depthStyle}>
            {createError}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={`beread-sidebar-slot${open ? '' : ' is-collapsed'}`}>
      <aside
        ref={asideRef}
        className={`beread-sidebar-tray${dragCollapseHint ? ' is-drag-collapse-hint' : ''}`}
        aria-label="Vault 文件栏"
        aria-hidden={!open}
      >
        <div className="beread-tray-top-row" data-tauri-drag-region>
          <button
            type="button"
            className="beread-tray-collapse-btn"
            onClick={toggleLeftSidebar}
            title="收起侧栏 (⌘\)"
            aria-label="收起侧栏"
            tabIndex={open ? 0 : -1}
          >
            <SidebarToggleIcon size={16} />
          </button>
        </div>

        <div className="beread-tray-vault-row">
          <div className="beread-tray-vault-title-wrap">
            <button
              type="button"
              ref={vaultTriggerRef}
              className={`beread-vault-trigger${isVaultSwitcherOpen ? ' is-open' : ''}${isScratchMode ? ' is-scratch-mode' : ''}`}
              onClick={toggleVaultSwitcher}
              aria-haspopup="dialog"
              aria-expanded={isVaultSwitcherOpen}
              title={isScratchMode ? '切换仓库或工作区 (⌘O)' : '切换仓库 (⌘O)'}
              tabIndex={open ? 0 : -1}
            >
              <span
                className="beread-vault-name"
                title={isScratchMode ? '临时工作区' : vaultName}
              >
                {isScratchMode ? '临时工作区' : vaultName || 'BeRead Vault'}
              </span>
              {isScratchMode && scratchFiles.length > 0 && (
                <span className="beread-vault-scratch-count" aria-hidden="true">
                  {scratchFiles.length}
                </span>
              )}
              <ChevronDownIcon size={12} className="beread-vault-chevron" />
            </button>

            {!isScratchMode && isIcloudDrive && (
              <span
                className="beread-vault-icloud-badge"
                title="Vault 存储在 iCloud Drive"
                aria-label="iCloud Drive"
              >
                <CloudBadgeIcon size={10} />
                <span>iCloud</span>
              </span>
            )}

            {!isScratchMode && showGitControls && (
              <button
                type="button"
                className={`beread-git-dot-wrap${isSyncingGit ? ' is-syncing' : ''}`}
                onClick={() => {
                  void handleSyncGit();
                }}
                disabled={isSyncingGit}
                aria-label={gitTooltipText}
                tabIndex={open ? 0 : -1}
              >
                <span className={`beread-git-dot${isGitClean ? ' is-clean' : ''}`} />
                <span className="beread-git-tooltip">{gitTooltipText}</span>
              </button>
            )}
          </div>

          <div className="beread-tray-vault-actions">
            {isScratchMode && (
              <button
                type="button"
                className="beread-sidebar-action-btn beread-scratch-add-btn"
                title="打开外部文档…"
                aria-label="打开外部文档…"
                tabIndex={open ? 0 : -1}
                onClick={() => {
                  void openScratchFilesFromPicker?.();
                }}
              >
                <PlusSmallIcon size={14} />
              </button>
            )}

            <button
              type="button"
              ref={moreBtnRef}
              className={`beread-sidebar-action-btn${contextMenu?.kind === 'header' ? ' is-active' : ''}`}
              title={isScratchMode ? '临时工作区操作' : '文档树操作'}
              aria-label={isScratchMode ? '临时工作区操作' : '文档树操作'}
              aria-haspopup="menu"
              aria-expanded={contextMenu?.kind === 'header'}
              tabIndex={open ? 0 : -1}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setContextMenu((prev) =>
                  prev?.kind === 'header'
                    ? null
                    : { kind: 'header', x: rect.left, y: rect.bottom + 4 }
                );
              }}
            >
              <MoreHorizontalIcon size={15} />
            </button>
          </div>

          {open && isVaultSwitcherOpen && (
            <VaultSwitcherPopover anchor="sidebar" triggerRef={vaultTriggerRef} />
          )}
        </div>

        {isScratchMode ? (
          <div
            className="beread-file-tree beread-scratch-workspace"
            role="region"
            aria-label="临时工作区"
            onScroll={() => {
              if (contextMenu) setContextMenu(null);
            }}
          >
            {scratchFiles.length === 0 ? (
              <div className="beread-scratch-empty-state">
                <div className="beread-scratch-empty-title">暂无外部 Markdown 文档</div>
                <div className="beread-scratch-empty-desc">
                  直接打开并编辑 Vault 之外的独立文档，无需创建新仓库
                </div>
                <button
                  type="button"
                  className="beread-open-folder-btn beread-scratch-empty-btn"
                  tabIndex={open ? 0 : -1}
                  onClick={() => {
                    void openScratchFilesFromPicker?.();
                  }}
                >
                  <PlusSmallIcon size={13} />
                  <span>打开外部文档…</span>
                </button>
              </div>
            ) : (
              <div className="beread-scratch-list" role="list" aria-label="临时工作区文件">
                {scratchFiles.map((filePath) => {
                  const entry: ExternalFileEntry | undefined =
                    scratchFileEntries?.[filePath];
                  const basename =
                    entry?.name || filePath.split('/').filter(Boolean).pop() || filePath;
                  const label = displayFileName(basename);
                  const parentDir =
                    entry?.parentDir || getParentDir(filePath) || '/';
                  const condensedParent = condenseHomePath(parentDir);
                  const isSelected = activeFilePath === filePath;
                  const isOpenInTab = openTabSet.has(filePath);
                  const hasScratchMenu =
                    contextMenu?.kind === 'scratch' && contextMenu.path === filePath;
                  const rowClass = [
                    'beread-tree-row',
                    'is-file',
                    'beread-scratch-row',
                    isSelected ? 'is-selected' : '',
                    isOpenInTab ? 'is-open-in-tab' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  return (
                    <div
                      key={filePath}
                      role="listitem"
                      className={rowClass}
                      data-scratch-path={filePath}
                      data-depth={0}
                      tabIndex={open ? 0 : -1}
                      title={`${label} — ${condensedParent}`}
                      style={{ '--depth': 0 } as React.CSSProperties}
                      onClick={(e) =>
                        handleSelectFile(filePath, { newTab: e.metaKey || e.ctrlKey })
                      }
                      onMouseDown={(e) => {
                        if (e.button === 1) e.preventDefault();
                      }}
                      onAuxClick={(e) => {
                        if (e.button !== 1) return;
                        const targetEl = e.target as HTMLElement | null;
                        if (targetEl?.closest('button')) return;
                        e.preventDefault();
                        handleSelectFile(filePath, { newTab: true });
                      }}
                      onKeyDown={(e) => {
                        if (isImeComposingReactEvent(e)) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleSelectFile(filePath, {
                            newTab: e.metaKey || e.ctrlKey,
                          });
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setContextMenu({
                          kind: 'scratch',
                          path: filePath,
                          x: e.clientX,
                          y: e.clientY,
                        });
                      }}
                    >
                      <span className="beread-scratch-row-main">
                        <span className="beread-tree-label">{label}</span>
                        <span className="beread-scratch-dir">{condensedParent}</span>
                      </span>

                      <span className="beread-tree-trail">
                        <span
                          className={`beread-tree-row-actions${hasScratchMenu ? ' is-visible' : ''}`}
                        >
                          <RowActionButton
                            title="更多操作"
                            ariaLabel={`${label} 更多操作`}
                            ariaExpanded={hasScratchMenu}
                            tabIndex={open ? 0 : -1}
                            onClick={(e) => {
                              const rect = (
                                e.currentTarget as HTMLElement
                              ).getBoundingClientRect();
                              setContextMenu((prev) =>
                                prev?.kind === 'scratch' && prev.path === filePath
                                  ? null
                                  : {
                                      kind: 'scratch',
                                      path: filePath,
                                      x: rect.left,
                                      y: rect.bottom + 4,
                                    }
                              );
                            }}
                          >
                            <MoreHorizontalIcon size={13} />
                          </RowActionButton>
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div
            ref={fileTreeRef}
            className={`beread-file-tree${renamingNode ? ' is-renaming' : ''}${dragVisual ? ' is-dragging' : ''}`}
            role="tree"
            onClick={(e) => {
              if (
                (e.target as HTMLElement).closest(
                  '.beread-tree-row, .beread-tree-create-wrap'
                )
              ) {
                return;
              }
              setSelectedFolderPath(null);
            }}
            onContextMenu={(e) => {
              if (
                (e.target as HTMLElement).closest(
                  '.beread-tree-row, .beread-tree-create-wrap'
                )
              ) {
                return;
              }
              e.preventDefault();
              setSelectedFolderPath(null);
              setContextMenu({ kind: 'root', x: e.clientX, y: e.clientY });
            }}
            onScroll={(e) => {
              if (contextMenu) setContextMenu(null);
              if (isVirtualized) {
                const nextTop = e.currentTarget.scrollTop;
                const nextRow = findVirtualIndexForOffset(
                  virtualLayout.offsets,
                  visibleItems.length,
                  nextTop
                );
                if (nextRow !== lastVirtualScrollRowRef.current) {
                  lastVirtualScrollRowRef.current = nextRow;
                  setTreeScrollTop(nextTop);
                }
              }
            }}
          >
            {creatingState &&
              (!creatingState.parentDirPath || !hasNestedCreateAnchor) &&
              renderInlineCreateRow(0)}

            {visibleItems.length === 0 ? (
              <div className="beread-tree-empty">未找到 Markdown 文档</div>
            ) : (() => {
              const rows = renderedSlice.map((item, sliceIdx) => {
                const idx = virtualStart + sliceIdx;
                const isRowRenaming = renamingNode?.path === item.node.path;
                const isNestedCreateHere =
                  Boolean(creatingState?.parentDirPath) &&
                  creatingState?.parentDirPath === item.node.path;
                return (
                  <React.Fragment key={item.node.path}>
                    <TreeRow
                      item={item}
                      rowIndex={idx}
                      sidebarOpen={open}
                      isSelected={!item.isDir && activeFilePath === item.node.path}
                      isFolderSelected={item.isDir && selectedFolderPath === item.node.path}
                      isOpenInTab={!item.isDir && openTabSet.has(item.node.path)}
                      isAncestor={item.isDir && activeAncestorPaths.has(item.node.path)}
                      isCreatingInside={isNestedCreateHere}
                      hasRootGap={virtualLayout.gaps[idx] === 1}
                      hasContextMenu={
                        contextMenu?.kind === 'tree' && contextMenu.node.path === item.node.path
                      }
                      isDragSource={dragVisual?.sourcePath === item.node.path}
                      isDropTarget={
                        dropTarget?.kind === 'folder' && dropTarget.dirPath === item.node.path
                      }
                      isRenaming={isRowRenaming}
                      renameDraft={isRowRenaming ? renameDraft : ''}
                      renameOriginalExt={isRowRenaming ? renameOriginalExt : ''}
                      renameError={isRowRenaming ? renameError : null}
                      isRenamingSubmitting={isRowRenaming ? isRenamingSubmitting : false}
                      onToggleDir={toggleDir}
                      onSelectEmptyDir={handleSelectEmptyDir}
                      onSelectFile={handleSelectFile}
                      onStartRename={startRename}
                      onChangeRenameDraft={handleChangeRenameDraft}
                      onCommitRename={handleCommitRename}
                      onCancelRename={cancelRename}
                      onOpenContextMenu={handleOpenContextMenu}
                      onTreeKeyNavigate={handleTreeKeyNavigate}
                      onRowPointerDown={handleRowPointerDown}
                    />
                    {isNestedCreateHere && renderInlineCreateRow(item.depth + 1, idx)}
                  </React.Fragment>
                );
              });

              if (!isVirtualized) {
                return rows;
              }
              return (
                <>
                  {topSpacerHeight > 0 && (
                    <div
                      className="beread-tree-virtual-spacer"
                      data-virtual-spacer="top"
                      style={{ height: topSpacerHeight, flexShrink: 0 }}
                      aria-hidden="true"
                    />
                  )}
                  {rows}
                  {bottomSpacerHeight > 0 && (
                    <div
                      className="beread-tree-virtual-spacer"
                      data-virtual-spacer="bottom"
                      style={{ height: bottomSpacerHeight, flexShrink: 0 }}
                      aria-hidden="true"
                    />
                  )}
                </>
              );
            })()}

            {isDraggingNested && (
              <div
                className={`beread-tree-root-drop-zone${dropTarget?.kind === 'root' ? ' is-drop-target' : ''}`}
                aria-hidden="true"
              >
                {dropTarget?.kind === 'root' ? '松开以移动到仓库根目录' : '拖放至此移至仓库根目录'}
              </div>
            )}
          </div>
        )}

        <OverlayScrollbar
          getScrollElement={() =>
            asideRef.current?.querySelector<HTMLElement>('.beread-file-tree') ??
            null
          }
          topInset={4}
          bottomInset={10}
        />

        <div
          className="beread-sidebar-resizer"
          title="拖拽调整侧栏宽度（拖至 110px 以下收起，双击还原默认宽度）"
          onPointerDown={handleResizerPointerDown}
          onPointerMove={handleResizerPointerMove}
          onPointerUp={finishResizerDrag}
          onPointerCancel={finishResizerDrag}
          onDoubleClick={handleResizerDoubleClick}
        />

        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            items={contextMenuItems}
            onClose={() => setContextMenu(null)}
            triggerRef={contextMenu.kind === 'header' ? moreBtnRef : undefined}
            ariaLabel={
              contextMenu.kind === 'root'
                ? '仓库根目录操作菜单'
                : contextMenu.kind === 'header'
                  ? isScratchMode
                    ? '临时工作区操作菜单'
                    : '文档树操作菜单'
                  : contextMenu.kind === 'scratch'
                    ? '临时工作区文件菜单'
                    : `${contextMenu.node.name} 操作菜单`
            }
          />
        )}

        {movingNode !== null && (
          <MoveToModal
            open
            sourceNode={movingNode}
            onClose={() => setMovingNode(null)}
          />
        )}

        {assetManagerOpen && (
          <AssetManagerModal
            open
            onClose={() => setAssetManagerOpen(false)}
          />
        )}

        {dragVisual &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={dragGhostRef}
              className="beread-tree-drag-ghost"
              style={{
                transform: `translate3d(${dragVisual.initialX + 12}px, ${dragVisual.initialY + 12}px, 0)`,
              }}
              aria-hidden="true"
            >
              <span className="beread-tree-drag-ghost-icon">
                {dragVisual.sourceIsDir ? (
                  <TivanoFolderIcon size={14} />
                ) : (
                  <FileDocIcon size={14} />
                )}
              </span>
              <span className="beread-tree-drag-ghost-label">{dragVisual.sourceName}</span>
            </div>,
            document.body
          )}
      </aside>
    </div>
  );
};
