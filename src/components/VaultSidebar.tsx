import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import { useI18n, t } from '../i18n';
import {
  SIDEBAR_COLLAPSE_THRESHOLD,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MIN,
  clampSidebarWidth,
  registerEntryPathChangedHook,
  useVaultStore,
} from '../stores/vaultStore';
import type {
  ExternalFileEntry,
  S3VaultRuntimeState,
  TreeNode,
  TreeSortOrder,
} from '../types';
import { displayFileName } from '../utils/fileName';
import { lazyComponent } from '../utils/lazyComponent';
import { isComposingKeyboardEvent } from '../utils/overlayUtils';
import { formatShortcutTooltip, resolveShortcut } from '../utils/shortcuts';
import {
  normalizePosixPath,
  toLogicalIcloudPath,
  toVaultRelativePath,
  type CopyPathMode,
} from '../utils/vaultPath';
import {
  ChevronDownIcon,
  CloseIcon,
  CloudBadgeIcon,
  CollapseAllIcon,
  CopyIcon,
  DatabaseIcon,
  EditPenIcon,
  FileDocIcon,
  LockClosedIcon,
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

const AssetManagerModal = lazyComponent(() => import('./AssetManagerModal').then((m) => m.AssetManagerModal));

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

function getSortOrderLabel(order: TreeSortOrder): string {
  switch (order) {
    case 'name-asc':
      return t('按名称 (A → Z)', 'File Name (A → Z)');
    case 'name-desc':
      return t('按名称 (Z → A)', 'File Name (Z → A)');
    case 'modified-desc':
      return t('按修改时间 (最新优先)', 'Modified Time (Newest First)');
  }
}
const SORT_ORDER_OPTIONS: TreeSortOrder[] = ['name-asc', 'name-desc', 'modified-desc'];
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

interface VaultSidebarProps {
  open: boolean;
  settingsOpen?: boolean;
  onResizingChange?: (resizing: boolean) => void;
  onOpenVaultSettings?: () => void;
}

type ContextMenuState =
  | { kind: 'tree'; node: TreeNode; x: number; y: number }
  | { kind: 'root'; x: number; y: number }
  | { kind: 'header'; x: number; y: number }
  | { kind: 'scratch'; path: string; x: number; y: number };

type CreatingState = { mode: 'note' | 'folder'; parentDirPath: string } | null;

interface DragVisualState {
  sourcePath: string;
  sourceName: string;
  sourceIsDir: boolean;
  initialX: number;
  initialY: number;
}

type DropTargetState = { kind: 'folder' | 'root'; dirPath: string } | null;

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

const condenseHomePath = (path: string): string => path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');

function getS3RuntimeForVault(
  s3Statuses: Record<string, S3VaultRuntimeState> | undefined,
  vaultPath: string | null | undefined
): S3VaultRuntimeState | null {
  if (!s3Statuses || !vaultPath) return null;
  const trimmed = vaultPath.trim();
  const norm = trimmed.replace(/\/+$/, '') || trimmed;
  return s3Statuses[norm] ?? s3Statuses[trimmed] ?? null;
}

function formatSidebarRelativeSyncTime(timestampMs: number | null | undefined): string {
  if (!timestampMs || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return '';
  }
  const diffMs = Math.max(0, Date.now() - timestampMs);
  if (diffMs < 60_000) return t('刚刚同步', 'Synced just now');
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return t('{count} 分钟前同步', 'Synced {count}m ago', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('{count} 小时前同步', 'Synced {count}h ago', { count: hours });
  const days = Math.floor(hours / 24);
  return t('{count} 天前同步', 'Synced {count}d ago', { count: days });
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
  return isMarkdownFileNode(node) || Boolean(node.children?.some(hasMarkdownDescendant));
}

function splitMarkdownName(name: string, isDir: boolean): { stem: string; ext: string } {
  if (isDir) return { stem: name, ext: '' };
  const match = name.match(MARKDOWN_EXT_RE);
  if (!match || match.index === undefined || match.index === 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, match.index), ext: match[0] };
}

function resolveRenameFinalName(draft: string, originalExt: string): { finalName: string; stem: string } {
  const trimmed = draft.trim();
  if (!trimmed) return { finalName: '', stem: '' };
  if (!originalExt) return { finalName: trimmed, stem: trimmed };
  if (trimmed.toLowerCase().endsWith(originalExt.toLowerCase())) {
    const stem = trimmed.slice(0, trimmed.length - originalExt.length).trim();
    return stem ? { finalName: `${stem}${originalExt}`, stem } : { finalName: '', stem: '' };
  }
  return { finalName: `${trimmed}${originalExt}`, stem: trimmed };
}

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

function collectVaultAncestorDirs(startDir: string, normalizedVault: string): string[] {
  const dirs: string[] = [];
  let curr = normalizePosixPath(startDir);
  while (curr && curr !== normalizedVault) {
    if (normalizedVault && !curr.startsWith(`${normalizedVault}/`)) break;
    dirs.push(curr);
    if (!normalizedVault) break;
    curr = getParentDir(curr);
  }
  return dirs;
}

function findRenderedTreeRow(container: HTMLElement | null, targetPath: string): HTMLElement | null {
  if (!container) return null;
  for (const row of container.querySelectorAll<HTMLElement>('.beread-tree-row')) {
    if (row.getAttribute('data-node-path') === targetPath) return row;
  }
  return null;
}

function useInlineInputGuard() {
  const composingRef = useRef(false);
  const escapedRef = useRef(false);
  const committedRef = useRef(false);

  const reset = useCallback(() => {
    composingRef.current = false;
    escapedRef.current = false;
    committedRef.current = false;
  }, []);

  const onCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(() => {
    composingRef.current = false;
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>, onCommit: () => void, onCancel: () => void) => {
      e.stopPropagation();
      if (isComposingKeyboardEvent(e) || composingRef.current || e.key === 'Process') return;
      if (e.key === 'Enter') {
        e.preventDefault();
        committedRef.current = true;
        onCommit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        escapedRef.current = true;
        onCancel();
      }
    },
    []
  );

  const handleBlur = useCallback(
    (isSubmitting: boolean, shouldCommit: () => boolean, onCommit: () => void, onCancel: () => void) => {
      if (escapedRef.current) {
        escapedRef.current = false;
        return;
      }
      if (committedRef.current || isSubmitting) return;
      if (composingRef.current) {
        composingRef.current = false;
        onCancel();
        return;
      }
      if (shouldCommit()) {
        committedRef.current = true;
        onCommit();
      } else {
        onCancel();
      }
    },
    []
  );

  const markEdited = useCallback(() => {
    committedRef.current = false;
  }, []);

  return useMemo(
    () => ({ reset, markEdited, onCompositionStart, onCompositionEnd, handleKeyDown, handleBlur }),
    [reset, markEdited, onCompositionStart, onCompositionEnd, handleKeyDown, handleBlur]
  );
}

function useRefocusOnSubmitError(
  active: boolean,
  isSubmitting: boolean,
  error: string | null,
  inputRef: React.RefObject<HTMLInputElement | null>,
  onBeforeRefocus: () => void
): void {
  const prevSubmittingRef = useRef(isSubmitting);
  const onBeforeRefocusRef = useRef(onBeforeRefocus);
  onBeforeRefocusRef.current = onBeforeRefocus;

  useEffect(() => {
    const wasSubmitting = prevSubmittingRef.current;
    prevSubmittingRef.current = isSubmitting;
    if (!active || isSubmitting || !wasSubmitting || !error) return;
    onBeforeRefocusRef.current();
    const refocus = () => {
      const input = inputRef.current;
      if (input && !input.disabled) input.focus();
    };
    refocus();
    queueMicrotask(refocus);
    const rafId = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame(refocus) : null;
    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
    };
  }, [active, isSubmitting, error, inputRef]);
}

function computeAutoScrollDelta(treeEl: HTMLElement, pos: { x: number; y: number }): number {
  const rect = treeEl.getBoundingClientRect();
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    pos.x < rect.left ||
    pos.x > rect.right ||
    pos.y < rect.top ||
    pos.y > rect.bottom
  ) {
    return 0;
  }
  const distTop = pos.y - rect.top;
  if (distTop < DRAG_AUTO_SCROLL_EDGE_PX && treeEl.scrollTop > 0) {
    return -Math.ceil((1 - Math.max(0, distTop) / DRAG_AUTO_SCROLL_EDGE_PX) * DRAG_AUTO_SCROLL_MAX_SPEED_PX);
  }
  const distBottom = rect.bottom - pos.y;
  if (distBottom < DRAG_AUTO_SCROLL_EDGE_PX && treeEl.scrollTop + treeEl.clientHeight < treeEl.scrollHeight) {
    return Math.ceil((1 - Math.max(0, distBottom) / DRAG_AUTO_SCROLL_EDGE_PX) * DRAG_AUTO_SCROLL_MAX_SPEED_PX);
  }
  return 0;
}

export function filterVisibleSidebarTree(nodes: TreeNode[]): TreeNode[] {
  if (nodes.length === 0) return nodes;
  let changed = false;
  const result: TreeNode[] = [];
  for (const node of nodes) {
    if (isDirNode(node) && node.name.toLowerCase() === 'assets' && !hasMarkdownDescendant(node)) {
      changed = true;
      continue;
    }
    if (node.children?.length) {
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

const compareNameAsc = (a: TreeNode, b: TreeNode): number => NAME_COLLATOR.compare(a.name, b.name);

function getEffectiveModifiedMs(node: TreeNode, cache: WeakMap<TreeNode, number>): number {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  let maxMtime = node.modifiedMs ?? 0;
  if (node.children?.length) {
    for (const child of node.children) {
      const childMtime = getEffectiveModifiedMs(child, cache);
      if (childMtime > maxMtime) maxMtime = childMtime;
    }
  }
  cache.set(node, maxMtime);
  return maxMtime;
}

export function sortTreeNodes(nodes: TreeNode[], sortOrder: TreeSortOrder, isRoot = true): TreeNode[] {
  if (nodes.length === 0) return nodes;
  const mtimeCache = new WeakMap<TreeNode, number>();
  const sortLevel = (levelNodes: TreeNode[], rootLevel: boolean): TreeNode[] => {
    const mapped = levelNodes.map((node) =>
      node.children?.length ? { ...node, children: sortLevel(node.children, false) } : node
    );
    mapped.sort((a, b) => {
      const aDir = isDirNode(a);
      const bDir = isDirNode(b);
      if (aDir !== bDir) return aDir ? -1 : 1;
      if (sortOrder === 'name-desc') return compareNameAsc(b, a);
      if (sortOrder === 'modified-desc') {
        return getEffectiveModifiedMs(b, mtimeCache) - getEffectiveModifiedMs(a, mtimeCache) || compareNameAsc(a, b);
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

function getParentFolderInsideVault(filePath: string, vaultPath: string): string {
  const normalizedVault = normalizePosixPath(vaultPath);
  const parent = getParentDir(filePath);
  if (!parent || !normalizedVault || parent === normalizedVault) return '';
  return parent.startsWith(`${normalizedVault}/`) ? parent : '';
}

function isValidDropTarget(sourcePath: string, sourceIsDir: boolean, targetDirPath: string): boolean {
  const normSrc = normalizePosixPath(sourcePath);
  const normDest = normalizePosixPath(targetDirPath);
  if (!normSrc || !normDest || normDest === getParentDir(normSrc)) return false;
  return !(sourceIsDir && (normDest === normSrc || normDest.startsWith(`${normSrc}/`)));
}

function countDescendantFilesCached(node: TreeNode, cache: WeakMap<TreeNode, number>): number {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  let count = 0;
  if (node.children?.length) {
    for (const child of node.children) {
      count += isDirNode(child) ? countDescendantFilesCached(child, cache) : 1;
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
  if (item.depth <= 0) return { guideStartLevel: -1, guideEndFromLevel: 0 };
  const prev = idx > 0 ? items[idx - 1] : null;
  const next = idx + 1 < items.length ? items[idx + 1] : null;
  const prevHasInlineCreate = Boolean(creatingParentDirPath) && prev !== null && creatingParentDirPath === prev.node.path;
  const selfHasInlineCreate = Boolean(creatingParentDirPath) && creatingParentDirPath === item.node.path;
  return {
    guideStartLevel: prev !== null && prev.depth < item.depth && !prevHasInlineCreate ? prev.depth : -1,
    guideEndFromLevel: selfHasInlineCreate ? item.depth : next === null ? 0 : next.depth,
  };
}

const treeCountCaches = new WeakMap<TreeNode[], WeakMap<TreeNode, number>>();
function getTreeCountCache(nodes: TreeNode[]): WeakMap<TreeNode, number> {
  let cache = treeCountCaches.get(nodes);
  if (!cache) {
    cache = new WeakMap<TreeNode, number>();
    treeCountCaches.set(nodes, cache);
  }
  return cache;
}

export function flattenVisibleTree(
  nodes: TreeNode[],
  expandedDirs: Record<string, boolean>,
  creatingParentDirPath = '',
  countCache: WeakMap<TreeNode, number> = getTreeCountCache(nodes)
): VisibleTreeItem[] {
  const acc: VisibleTreeItem[] = [];
  const walk = (levelNodes: TreeNode[], depth: number) => {
    for (const node of levelNodes) {
      const isDir = isDirNode(node);
      const isEmptyDir = isDir && (!node.children || node.children.length === 0);
      const isExpanded = isDir && !isEmptyDir ? Boolean(expandedDirs[node.path]) : false;
      const collapsedCount = isDir && !isEmptyDir ? countDescendantFilesCached(node, countCache) : 0;
      acc.push({ node, depth, isDir, isEmptyDir, isExpanded, collapsedCount, guideStartLevel: -1, guideEndFromLevel: depth });
      if (isDir && isExpanded && node.children?.length) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  for (let idx = 0; idx < acc.length; idx++) {
    const bounds = computeGuideBoundsForIndex(acc, idx, creatingParentDirPath);
    acc[idx].guideStartLevel = bounds.guideStartLevel;
    acc[idx].guideEndFromLevel = bounds.guideEndFromLevel;
  }
  return acc;
}

function itemHasRootGap(items: VisibleTreeItem[], idx: number): boolean {
  const item = items[idx];
  return item.depth === 0 && idx > 0 && (item.isDir || items[idx - 1].isDir || items[idx - 1].depth > 0);
}

function findVirtualIndexForOffset(offsets: Float64Array, count: number, y: number): number {
  if (count <= 0 || y <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

interface SidebarContextMenuContext {
  isScratchMode: boolean;
  scratchCount: number;
  treeSortOrder: TreeSortOrder;
  hasExpandedDirs: boolean;
  showGitControls: boolean;
  isSyncingGit: boolean;
  showS3Controls: boolean;
  isSyncingS3: boolean;
  isS3LockedE2ee: boolean;
  onCreateInHeader: (mode: 'note' | 'folder') => void;
  onCreateInParent: (mode: 'note' | 'folder', parentDirPath: string) => void;
  onOpenExternal: () => void;
  onClearScratch: () => void;
  onOpenAssetManager: () => void;
  onSetSortOrder: (order: TreeSortOrder) => void;
  onCollapseAll: () => void;
  onSyncGit: () => void;
  onSyncS3: () => void;
  onOpenNewTab: (path: string) => void;
  onRevealInFinder: (path: string) => void;
  onCopyPath: (path: string, mode: CopyPathMode) => void;
  onRemoveScratch: (path: string) => void;
  onStartRename: (node: TreeNode) => void;
  onDuplicateEntry: (path: string) => void;
  onStartMove: (node: TreeNode) => void;
  onDeleteEntry: (path: string) => void;
}

function buildSidebarContextMenu(
  menu: ContextMenuState,
  ctx: SidebarContextMenuContext
): { items: ContextMenuItem[]; ariaLabel: string } {
  const div = (id: string): ContextMenuItem => ({ type: 'divider', id });
  const makeCreateItems = (
    noteId: string,
    folderId: string,
    folderLabel: string,
    onCreate: (mode: 'note' | 'folder') => void
  ): ContextMenuItem[] => [
    {
      id: noteId,
      label: t('新建笔记', 'New Note'),
      icon: <NewNoteIcon size={14} />,
      onSelect: () => onCreate('note'),
    },
    {
      id: folderId,
      label: folderLabel,
      icon: <NewFolderIcon size={14} />,
      onSelect: () => onCreate('folder'),
    },
  ];
  const makeGitSyncItem = (id: string, idleLabel: string): ContextMenuItem => ({
    id,
    label: ctx.isSyncingGit ? t('同步中…', 'Syncing…') : idleLabel,
    icon: <SyncIcon size={14} />,
    disabled: ctx.isSyncingGit,
    onSelect: ctx.onSyncGit,
  });

  if (menu.kind === 'header') {
    if (ctx.isScratchMode) {
      const items: ContextMenuItem[] = [
        {
          id: 'scratch-header-open-external',
          label: t('打开外部文档…', 'Open External File…'),
          icon: <OpenFolderIcon size={14} />,
          onSelect: ctx.onOpenExternal,
        },
      ];
      if (ctx.scratchCount > 0) {
        items.push(div('scratch-header-div-clear'), {
          id: 'scratch-header-clear',
          label: t('清空临时工作区', 'Clear Scratch Workspace'),
          icon: <TrashIcon size={14} />,
          danger: true,
          onSelect: ctx.onClearScratch,
        });
      }
      return { items, ariaLabel: t('临时工作区操作菜单', 'Scratch Workspace Menu') };
    }
    const items: ContextMenuItem[] = [
      ...makeCreateItems(
        'header-new-note',
        'header-new-folder',
        t('新建文件夹', 'New Folder'),
        ctx.onCreateInHeader
      ),
      div('header-div-external'),
      {
        id: 'header-open-external',
        label: t('打开外部文档…', 'Open External File…'),
        icon: <OpenFolderIcon size={14} />,
        onSelect: ctx.onOpenExternal,
      },
      {
        id: 'header-manage-assets',
        label: t('管理附件资源…', 'Manage Attachments…'),
        icon: <DatabaseIcon size={14} />,
        onSelect: ctx.onOpenAssetManager,
      },
      div('header-div-sort'),
      { type: 'header', id: 'header-sec-sort', label: t('排序方式', 'Sort By') },
      ...SORT_ORDER_OPTIONS.map((order) => ({
        id: `sort-${order}`,
        label: getSortOrderLabel(order),
        icon: <SortOrderIcon size={14} />,
        checked: ctx.treeSortOrder === order,
        onSelect: () => ctx.onSetSortOrder(order),
      })),
      div('header-div-collapse'),
      {
        id: 'header-collapse-all',
        label: t('折叠全部文件夹', 'Collapse All Folders'),
        icon: <CollapseAllIcon size={14} />,
        disabled: !ctx.hasExpandedDirs,
        onSelect: ctx.onCollapseAll,
      },
    ];
    if (ctx.showGitControls) {
      items.push(
        div('header-div-git'),
        makeGitSyncItem('header-sync-git', t('同步 Git 仓库', 'Sync Git Repository'))
      );
    }
    if (ctx.showS3Controls) {
      items.push(div('header-div-s3'), {
        id: 'header-sync-s3',
        label: ctx.isS3LockedE2ee
          ? t('解锁 S3 端到端加密…', 'Unlock S3 Encryption…')
          : ctx.isSyncingS3
            ? t('S3 同步中…', 'Syncing S3…')
            : t('立即同步 S3', 'Sync S3 Now'),
        icon: ctx.isS3LockedE2ee ? <LockClosedIcon size={14} /> : <SyncIcon size={14} />,
        disabled: !ctx.isS3LockedE2ee && ctx.isSyncingS3,
        onSelect: ctx.onSyncS3,
      });
    }
    return { items, ariaLabel: t('文档树操作菜单', 'File Tree Menu') };
  }

  if (menu.kind === 'scratch') {
    const p = menu.path;
    return {
      ariaLabel: t('临时工作区文件菜单', 'Scratch File Menu'),
      items: [
        {
          id: 'scratch-open-tab',
          label: t('在标签页中打开', 'Open in New Tab'),
          icon: <FileDocIcon size={14} />,
          onSelect: () => ctx.onOpenNewTab(p),
        },
        {
          id: 'scratch-reveal',
          label: t('在访达中显示', 'Reveal in Finder'),
          icon: <OpenFolderIcon size={14} />,
          onSelect: () => ctx.onRevealInFinder(p),
        },
        {
          id: 'scratch-copy-abs',
          label: t('复制绝对路径', 'Copy Absolute Path'),
          icon: <CopyIcon size={14} />,
          onSelect: () => ctx.onCopyPath(p, 'absolute'),
        },
        div('scratch-div-remove'),
        {
          id: 'scratch-remove',
          label: t('从临时工作区移除', 'Remove from Scratch Workspace'),
          icon: <CloseIcon size={14} />,
          onSelect: () => ctx.onRemoveScratch(p),
        },
      ],
    };
  }

  if (menu.kind === 'root') {
    return {
      ariaLabel: t('仓库根目录操作菜单', 'Vault Root Menu'),
      items: makeCreateItems(
        'root-new-note',
        'root-new-folder',
        t('新建文件夹', 'New Folder'),
        (mode) => ctx.onCreateInParent(mode, '')
      ),
    };
  }

  const { node } = menu;
  const nodeIsDir = isDirNode(node);
  const copyTargetPath = node.isIcloudPlaceholder ? toLogicalIcloudPath(node.path) : node.path;
  const items: ContextMenuItem[] = [];

  if (nodeIsDir) {
    items.push(
      ...makeCreateItems(
        'new-note-in-folder',
        'new-subfolder',
        t('新建子文件夹', 'New Subfolder'),
        (mode) => ctx.onCreateInParent(mode, node.path)
      ),
      div('divider-create')
    );
  } else if (isMarkdownFileNode(node)) {
    items.push(
      {
        id: 'open-in-new-tab',
        label: t('在新标签页打开', 'Open in New Tab'),
        icon: <FileDocIcon size={14} />,
        onSelect: () => ctx.onOpenNewTab(node.path),
      },
      div('divider-open-tab')
    );
  }

  items.push({
    id: 'rename',
    label: t('重命名', 'Rename'),
    icon: <EditPenIcon size={14} />,
    onSelect: () => ctx.onStartRename(node),
  });
  if (!nodeIsDir) {
    items.push({
      id: 'duplicate-entry',
      label: t('创建副本', 'Duplicate'),
      icon: <CopyIcon size={14} />,
      disabled: Boolean(node.isIcloudPlaceholder),
      onSelect: () => ctx.onDuplicateEntry(node.path),
    });
  }
  items.push(
    {
      id: 'move-to',
      label: t('移动到…', 'Move to…'),
      icon: <MoveToFolderIcon size={14} />,
      onSelect: () => ctx.onStartMove(node),
    },
    div('divider-1'),
    {
      id: 'copy-relative-path',
      label: t('复制相对路径', 'Copy Relative Path'),
      icon: <CopyIcon size={14} />,
      onSelect: () => ctx.onCopyPath(copyTargetPath, 'relative'),
    },
    {
      id: 'copy-absolute-path',
      label: t('复制绝对路径', 'Copy Absolute Path'),
      icon: <CopyIcon size={14} />,
      onSelect: () => ctx.onCopyPath(copyTargetPath, 'absolute'),
    },
    {
      id: 'reveal-in-finder',
      label: t('在 Finder 中显示', 'Reveal in Finder'),
      icon: <OpenFolderIcon size={14} />,
      onSelect: () => ctx.onRevealInFinder(node.path),
    }
  );
  if (ctx.showGitControls) items.push(makeGitSyncItem('sync-git', t('同步', 'Sync')));
  items.push(div('divider-2'), {
    id: 'delete-entry',
    label: t('移到废纸篓', 'Move to Trash'),
    icon: <TrashIcon size={14} />,
    danger: true,
    onSelect: () => ctx.onDeleteEntry(node.path),
  });
  return {
    items,
    ariaLabel: t('{name} 操作菜单', 'Actions for {name}', { name: node.name }),
  };
}

const TreeGuides: React.FC<{ depth: number; startLevel: number; endFromLevel: number }> = ({
  depth,
  startLevel,
  endFromLevel,
}) =>
  depth > 0 ? (
    <span className="beread-tree-guides" aria-hidden="true">
      {Array.from({ length: depth }, (_, level) => (
        <span
          key={level}
          className="beread-tree-guide-line"
          data-guide-start={level === startLevel ? 'true' : undefined}
          data-guide-end={level >= endFromLevel ? 'true' : undefined}
          style={{ '--guide-level': level } as React.CSSProperties}
        />
      ))}
    </span>
  ) : null;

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

let treeRowRenderObserverForTest: ((path: string) => void) | null = null;
export function setTreeRowRenderObserverForTest(observer: ((path: string) => void) | null): void {
  treeRowRenderObserverForTest = observer;
}

interface TreeRowProps {
  path: string;
  name: string;
  depth: number;
  isDir: boolean;
  isEmptyDir: boolean;
  isExpanded: boolean;
  collapsedCount: number;
  guideStartLevel: number;
  guideEndFromLevel: number;
  isIcloudPlaceholder: boolean;
  sidebarOpen: boolean;
  isSelected: boolean;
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
  onSelectFile: (path: string, options?: { newTab?: boolean }) => void;
  onStartRename: (path: string) => void;
  onChangeRenameDraft: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onOpenContextMenu: (path: string, x: number, y: number, toggle?: boolean) => void;
  onTreeKeyNavigate: (path: string, key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight') => void;
  onRowPointerDown: (e: React.PointerEvent<HTMLDivElement>, path: string, name: string, isDir: boolean) => void;
}

const TreeRow: React.FC<TreeRowProps> = React.memo(({
  path,
  name,
  depth,
  isDir,
  isEmptyDir,
  isExpanded,
  collapsedCount,
  guideStartLevel,
  guideEndFromLevel,
  isIcloudPlaceholder,
  sidebarOpen,
  isSelected,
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
  onSelectFile,
  onStartRename,
  onChangeRenameDraft,
  onCommitRename,
  onCancelRename,
  onOpenContextMenu,
  onTreeKeyNavigate,
  onRowPointerDown,
}) => {
  const { t } = useI18n();
  treeRowRenderObserverForTest?.(path);
  const effectivelyEmpty = isDir && isEmptyDir && !isCreatingInside;
  const displayName = isDir ? name : displayFileName(name);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const inputGuard = useInlineInputGuard();

  useEffect(() => {
    if (!isRenaming) return;
    inputGuard.reset();
    const input = renameInputRef.current;
    if (!input) return;
    input.focus();
    const dotIdx = !isDir && !renameOriginalExt ? name.lastIndexOf('.') : -1;
    if (dotIdx > 0) input.setSelectionRange(0, dotIdx);
    else input.select();
  }, [isRenaming, isDir, name, renameOriginalExt, inputGuard]);

  useRefocusOnSubmitError(isRenaming, isRenamingSubmitting, renameError, renameInputRef, inputGuard.reset);

  const handleRowActivate = (newTab = false) => {
    if (isRenaming) return;
    if (isDir) {
      if (!isEmptyDir) onToggleDir(path);
    } else if (newTab) {
      onSelectFile(path, { newTab: true });
    } else {
      onSelectFile(path);
    }
  };

  const rowClassName = [
    'beread-tree-row',
    isDir ? 'is-folder' : 'is-file',
    isDir && isExpanded ? 'is-expanded' : '',
    effectivelyEmpty ? 'is-empty-folder' : '',
    isAncestor ? 'is-ancestor' : '',
    isSelected ? 'is-selected' : '',
    isOpenInTab ? 'is-open-in-tab' : '',
    isRenaming ? 'is-renaming' : '',
    isDragSource ? 'is-drag-source' : '',
    isDropTarget ? 'is-drop-target' : '',
    isIcloudPlaceholder ? 'is-icloud-placeholder' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const depthStyle = { '--depth': depth } as React.CSSProperties;

  return (
    <div className={`beread-tree-item-wrap${hasRootGap ? ' has-root-gap' : ''}`}>
      <TreeGuides depth={depth} startLevel={guideStartLevel} endFromLevel={guideEndFromLevel} />
      <div
        role="treeitem"
        tabIndex={sidebarOpen ? 0 : -1}
        aria-label={displayName}
        aria-selected={isSelected}
        aria-expanded={isDir ? (effectivelyEmpty ? undefined : isExpanded) : undefined}
        data-depth={depth}
        data-node-path={path}
        data-node-dir={isDir ? 'true' : 'false'}
        data-empty={isDir ? (effectivelyEmpty ? 'true' : 'false') : undefined}
        className={rowClassName}
        style={depthStyle}
        onPointerDown={(e) => { if (!isRenaming) onRowPointerDown(e, path, name, isDir); }}
        onMouseDown={(e) => { if (!isRenaming && !isDir && e.button === 1) e.preventDefault(); }}
        onAuxClick={(e) => {
          if (isRenaming || isDir || e.button !== 1) return;
          if ((e.target as HTMLElement | null)?.closest('button, input, textarea, select')) return;
          e.preventDefault();
          onSelectFile(path, { newTab: true });
        }}
        onClick={(e) => handleRowActivate(e.metaKey || e.ctrlKey)}
        onKeyDown={(e) => {
          if (isRenaming || isComposingKeyboardEvent(e) || e.key === 'Process') return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleRowActivate(e.metaKey || e.ctrlKey);
          } else if (e.key === 'F2') {
            e.preventDefault();
            onStartRename(path);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            onTreeKeyNavigate(path, e.key);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenContextMenu(path, e.clientX, e.clientY);
        }}
        title={path}
      >
        {isRenaming ? (
          <input
            ref={renameInputRef}
            type="text"
            className="beread-tree-inline-input"
            value={renameDraft}
            disabled={isRenamingSubmitting}
            aria-label={t('重命名 {name}', 'Rename {name}', { name })}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onCompositionStart={inputGuard.onCompositionStart}
            onCompositionEnd={inputGuard.onCompositionEnd}
            onChange={(e) => {
              inputGuard.markEdited();
              onChangeRenameDraft(e.target.value);
            }}
            onKeyDown={(e) => inputGuard.handleKeyDown(e, onCommitRename, onCancelRename)}
            onBlur={() =>
              inputGuard.handleBlur(
                isRenamingSubmitting,
                () => {
                  const originalStem = splitMarkdownName(name, isDir).stem;
                  const resolved = resolveRenameFinalName(renameDraft, renameOriginalExt);
                  return Boolean(resolved.stem && resolved.stem !== originalStem);
                },
                onCommitRename,
                onCancelRename
              )
            }
          />
        ) : (
          <>
            <span className="beread-tree-label">{displayName}</span>
            {isIcloudPlaceholder && (
              <span
                className="beread-tree-cloud-icon"
                title={t('存储在 iCloud 中 — 点击下载', 'Stored in iCloud — Click to Download')}
                aria-label={t('iCloud 占位文件', 'iCloud Placeholder File')}
              >
                <CloudBadgeIcon size={12} />
              </span>
            )}
            <span className="beread-tree-trail">
              {isDir && !effectivelyEmpty && !isExpanded && collapsedCount > 0 && (
                <span className="beread-tree-count" aria-hidden="true">{collapsedCount}</span>
              )}
              <span className={`beread-tree-row-actions${hasContextMenu ? ' is-visible' : ''}`}>
                <RowActionButton
                  title={t('更多操作', 'More Actions')}
                  ariaLabel={t('{name} 更多操作', 'More actions for {name}', { name })}
                  ariaExpanded={hasContextMenu}
                  tabIndex={sidebarOpen ? 0 : -1}
                  onClick={(e) => {
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    onOpenContextMenu(path, rect.left, rect.bottom + 4, true);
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
        <div className="beread-tree-inline-error" style={depthStyle}>{renameError}</div>
      )}
    </div>
  );
});

export const VaultSidebar: React.FC<VaultSidebarProps> = ({
  open,
  settingsOpen = false,
  onResizingChange,
  onOpenVaultSettings,
}) => {
  const { t, resolvedLocale } = useI18n();
  const {
    vaultPath,
    storeVaultName,
    isIcloudDrive,
    gitStatus,
    s3Statuses,
    tree,
    treeSortOrder,
    activeFilePath,
    openTabs,
    sidebarWidth,
    isVaultSwitcherOpen,
    vaultSyncConfigs,
    rawScratchFiles,
    scratchFileEntries,
    sidebarWorkspaceMode,
    shortcutOverrides,
  } = useVaultStore(
    useShallow((s) => ({
      vaultPath: s.vaultPath,
      storeVaultName: s.vaultName,
      isIcloudDrive: s.isIcloudDrive,
      gitStatus: s.gitStatus,
      s3Statuses: s.s3Statuses,
      tree: s.tree,
      treeSortOrder: s.treeSortOrder ?? ('name-asc' as TreeSortOrder),
      activeFilePath: s.activePath,
      openTabs: s.openTabs,
      sidebarWidth: s.sidebarWidth,
      isVaultSwitcherOpen: s.isVaultSwitcherOpen,
      vaultSyncConfigs: s.vaultSyncConfigs,
      rawScratchFiles: s.scratchFiles,
      scratchFileEntries: s.scratchFileEntries,
      sidebarWorkspaceMode: s.sidebarWorkspaceMode ?? 'vault',
      shortcutOverrides: s.shortcutOverrides,
    }))
  );

  const {
    setTreeSortOrder,
    selectFile: openFile,
    toggleVaultSwitcher,
    createNote,
    createFolder,
    renameEntry,
    duplicateEntry,
    moveEntry,
    deleteEntry,
    revealInFinder,
    syncGit,
    syncVaultGit,
    syncVaultS3,
    getVaultSyncConfig,
    openScratchFilesFromPicker,
    removeScratchFile,
    clearScratchFiles,
    copyPath,
    toggleLeftSidebar,
    setLeftSidebarOpen,
    setSidebarWidth,
  } = useVaultStore(
    useShallow((s) => ({
      setTreeSortOrder: s.setTreeSortOrder,
      selectFile: s.selectFile,
      toggleVaultSwitcher: s.toggleVaultSwitcher,
      createNote: s.createNote,
      createFolder: s.createFolder,
      renameEntry: s.renameEntry,
      duplicateEntry: s.duplicateEntry,
      moveEntry: s.moveEntry,
      deleteEntry: s.deleteEntry,
      revealInFinder: s.revealInFinder,
      syncGit: s.syncGit,
      syncVaultGit: s.syncVaultGit,
      syncVaultS3: s.syncVaultS3,
      getVaultSyncConfig: s.getVaultSyncConfig,
      openScratchFilesFromPicker: s.openScratchFilesFromPicker,
      removeScratchFile: s.removeScratchFile,
      clearScratchFiles: s.clearScratchFiles,
      copyPath: s.copyPath,
      toggleLeftSidebar: s.toggleLeftSidebar,
      setLeftSidebarOpen: s.setLeftSidebarOpen,
      setSidebarWidth: s.setSidebarWidth,
    }))
  );

  const scratchFiles = rawScratchFiles ?? EMPTY_STRING_LIST;
  const isScratchMode = sidebarWorkspaceMode === 'scratch';
  const activeVaultSyncMode = useMemo(
    () => (typeof getVaultSyncConfig === 'function' ? getVaultSyncConfig(vaultPath)?.mode : vaultSyncConfigs?.[vaultPath]?.mode) ?? 'local',
    [getVaultSyncConfig, vaultSyncConfigs, vaultPath]
  );
  const showGitControls = Boolean(gitStatus?.isRepo && activeVaultSyncMode === 'git');
  const showS3Controls = activeVaultSyncMode === 's3';
  const activeS3Status = useMemo(
    () => getS3RuntimeForVault(s3Statuses, vaultPath),
    [s3Statuses, vaultPath]
  );
  const vaultName = storeVaultName || (vaultPath ? vaultPath.split('/').filter(Boolean).pop() ?? vaultPath : 'BeRead Vault');

  const expandedKey = vaultPath ? `${EXPANDED_DIRS_STORAGE_PREFIX}${vaultPath}` : null;
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>(() => loadExpandedDirs(expandedKey));
  const [creatingState, setCreatingState] = useState<CreatingState>(null);
  const [createDraft, setCreateDraft] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [isCreatingSubmitting, setIsCreatingSubmitting] = useState(false);
  const createInputRef = useRef<HTMLInputElement>(null);
  const createInputGuard = useInlineInputGuard();
  const isCreatingSubmittingRef = useRef(false);
  const [movingNode, setMovingNode] = useState<TreeNode | null>(null);
  const [assetManagerOpen, setAssetManagerOpen] = useState(false);
  const [renamingNode, setRenamingNode] = useState<TreeNode | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameOriginalExt, setRenameOriginalExt] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [isRenamingSubmitting, setIsRenamingSubmitting] = useState(false);
  const isRenamingSubmittingRef = useRef(false);
  const renameSessionSeqRef = useRef(0);

  const loadedExpandedKeyRef = useRef(expandedKey);
  const expandedWriteTimerRef = useRef<number | null>(null);
  const pendingExpandedWriteRef = useRef<{ key: string; dirs: Record<string, boolean> } | null>(null);

  const flushExpandedDirsWrite = useCallback(() => {
    if (expandedWriteTimerRef.current !== null) {
      window.clearTimeout(expandedWriteTimerRef.current);
      expandedWriteTimerRef.current = null;
    }
    const pending = pendingExpandedWriteRef.current;
    if (!pending) return;
    pendingExpandedWriteRef.current = null;
    try {
      localStorage.setItem(pending.key, JSON.stringify(Object.keys(pending.dirs).filter((k) => pending.dirs[k])));
    } catch {
      /* storage unavailable */
    }
  }, []);

  const createSessionSeqRef = useRef(0);
  const cancelCreate = useCallback(() => {
    createSessionSeqRef.current += 1;
    setCreatingState(null);
    setCreateDraft('');
    setCreateError(null);
  }, []);

  const cancelRename = useCallback(() => {
    renameSessionSeqRef.current += 1;
    setRenamingNode(null);
    setRenameDraft('');
    setRenameOriginalExt('');
    setRenameError(null);
  }, []);

  useEffect(() => {
    if (loadedExpandedKeyRef.current === expandedKey) return;
    flushExpandedDirsWrite();
    loadedExpandedKeyRef.current = expandedKey;
    setExpandedDirs(loadExpandedDirs(expandedKey));
    cancelCreate();
    cancelRename();
    setMovingNode(null);
  }, [expandedKey, flushExpandedDirsWrite, cancelCreate, cancelRename]);

  useEffect(() => {
    if (!expandedKey || loadedExpandedKeyRef.current !== expandedKey) return;
    pendingExpandedWriteRef.current = { key: expandedKey, dirs: expandedDirs };
    if (expandedWriteTimerRef.current !== null) window.clearTimeout(expandedWriteTimerRef.current);
    expandedWriteTimerRef.current = window.setTimeout(flushExpandedDirsWrite, EXPANDED_DIRS_WRITE_DEBOUNCE_MS);
  }, [expandedKey, expandedDirs, flushExpandedDirsWrite]);

  useEffect(() => () => flushExpandedDirsWrite(), [flushExpandedDirsWrite]);

  const vaultPathRef = useRef(vaultPath);
  vaultPathRef.current = vaultPath;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const moveEntryRef = useRef(moveEntry);
  moveEntryRef.current = moveEntry;

  useEffect(() => {
    const unregister: unknown = registerEntryPathChangedHook((fromPath: string, toPath: string) => {
      const normFrom = normalizePosixPath(fromPath);
      const normTo = normalizePosixPath(toPath);
      const fromParent = getParentDir(normFrom);
      const toParent = getParentDir(normTo);
      const normalizedVault = normalizePosixPath(vaultPathRef.current);
      const remapIfMatched = (p: string): string => {
        const normP = normalizePosixPath(p);
        if (normP === normFrom) return normTo;
        return normP.startsWith(`${normFrom}/`) ? `${normTo}${normP.slice(normFrom.length)}` : p;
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
          for (const dir of collectVaultAncestorDirs(toParent, normalizedVault)) {
            if (!next[dir]) {
              next[dir] = true;
              changed = true;
            }
          }
        }
        return changed ? next : prev;
      });
    });
    return () => {
      if (typeof unregister === 'function') (unregister as () => void)();
    };
  }, []);

  const visibleSidebarTree = useMemo(() => filterVisibleSidebarTree(tree), [tree]);
  const sortedTree = useMemo(() => sortTreeNodes(visibleSidebarTree, treeSortOrder, true), [visibleSidebarTree, treeSortOrder]);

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
    if (!found) return;
    revealedPathRef.current = activeFilePath;
    if (parents.length === 0) return;
    setExpandedDirs((prev) =>
      parents.every((p) => prev[p]) ? prev : { ...prev, ...Object.fromEntries(parents.map((p) => [p, true])) }
    );
  }, [activeFilePath, sortedTree]);

  const openTabSet = useMemo(() => new Set(openTabs), [openTabs]);

  const [dragCollapseHint, setDragCollapseHint] = useState(false);
  const resizerRafRef = useRef<number | null>(null);
  const resizerPendingXRef = useRef<number | null>(null);
  const resizerBlurCleanupRef = useRef<(() => void) | null>(null);
  const dragStateRef = useRef({
    dragging: false,
    startX: 0,
    startWidth: SIDEBAR_WIDTH_DEFAULT,
    rawWidth: SIDEBAR_WIDTH_DEFAULT,
    lastValidWidth: SIDEBAR_WIDTH_DEFAULT,
  });

  const [dragVisual, setDragVisual] = useState<DragVisualState | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTargetState>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const fileTreeRef = useRef<HTMLDivElement>(null);
  const dragGhostRef = useRef<HTMLDivElement>(null);
  const dropTargetRef = useRef<DropTargetState>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const autoExpandTimerRef = useRef<number | null>(null);
  const autoExpandPathRef = useRef<string | null>(null);

  const [treeScrollTop, setTreeScrollTop] = useState(0);
  const [treeViewportHeight, setTreeViewportHeight] = useState(600);
  const lastVirtualScrollRowRef = useRef(-1);
  const scrolledToActivePathRef = useRef<string | null>(null);
  const focusedCreateSessionRef = useRef(0);
  const pendingFocusPathRef = useRef<string | null>(null);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const vaultTriggerRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const hoverSuppressedRef = useRef(false);
  const wasContextMenuOpenRef = useRef(false);

  const suppressTreeHover = useCallback(() => {
    hoverSuppressedRef.current = true;
    fileTreeRef.current?.classList.add('is-hover-suppressed');
  }, []);

  const restoreTreeHover = useCallback(() => {
    if (!hoverSuppressedRef.current) return;
    hoverSuppressedRef.current = false;
    fileTreeRef.current?.classList.remove('is-hover-suppressed');
  }, []);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) suppressTreeHover();
    };
    window.addEventListener('blur', suppressTreeHover);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('blur', suppressTreeHover);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [suppressTreeHover]);

  useEffect(() => {
    if (wasContextMenuOpenRef.current && !contextMenu) {
      suppressTreeHover();
    }
    wasContextMenuOpenRef.current = contextMenu !== null;
  }, [contextMenu, suppressTreeHover]);

  // Git & S3 sync state
  const [isSyncingGit, setIsSyncingGit] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [isTriggeringS3, setIsTriggeringS3] = useState(false);

  const clearTransientEditing = useCallback(() => {
    cancelRename();
    cancelCreate();
    setContextMenu(null);
    dragCleanupRef.current?.();
  }, [cancelCreate, cancelRename]);

  useEffect(() => {
    const aside = asideRef.current;
    if (aside) {
      if (open) aside.removeAttribute('inert');
      else aside.setAttribute('inert', '');
    }
    if (!open) clearTransientEditing();
  }, [open, clearTransientEditing]);

  useEffect(() => {
    if (!settingsOpen) return;
    setContextMenu(null);
  }, [settingsOpen]);

  useEffect(() => {
    if (!isScratchMode) return;
    clearTransientEditing();
  }, [isScratchMode, clearTransientEditing]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      resizerBlurCleanupRef.current?.();
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      if (resizerRafRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(resizerRafRef.current);
        resizerRafRef.current = null;
      }
      resizerPendingXRef.current = null;
    };
  }, []);

  const creatingParentDirPath = creatingState?.parentDirPath ?? '';
  const treeCountCache = useMemo(() => getTreeCountCache(sortedTree), [sortedTree]);
  const baseVisibleItems = useMemo(
    () => flattenVisibleTree(sortedTree, expandedDirs, '', treeCountCache),
    [sortedTree, expandedDirs, treeCountCache]
  );

  const visibleItems = useMemo(() => {
    if (!creatingParentDirPath) return baseVisibleItems;
    return baseVisibleItems.map((item, idx) => {
      const { guideStartLevel, guideEndFromLevel } = computeGuideBoundsForIndex(baseVisibleItems, idx, creatingParentDirPath);
      return guideStartLevel === item.guideStartLevel && guideEndFromLevel === item.guideEndFromLevel
        ? item
        : { ...item, guideStartLevel, guideEndFromLevel };
    });
  }, [baseVisibleItems, creatingParentDirPath]);

  const visibleItemIndexByPath = useMemo(() => {
    const index = new Map<string, number>();
    for (let i = 0; i < visibleItems.length; i++) index.set(visibleItems[i].node.path, i);
    return index;
  }, [visibleItems]);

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
  const visibleItemIndexByPathRef = useRef(visibleItemIndexByPath);
  visibleItemIndexByPathRef.current = visibleItemIndexByPath;
  const virtualLayoutRef = useRef(virtualLayout);
  virtualLayoutRef.current = virtualLayout;
  const isVirtualizedRef = useRef(isVirtualized);
  isVirtualizedRef.current = isVirtualized;
  const treeViewportHeightRef = useRef(treeViewportHeight);
  treeViewportHeightRef.current = treeViewportHeight;
  const treeScrollTopRef = useRef(treeScrollTop);
  treeScrollTopRef.current = treeScrollTop;

  const scrollTreeIndexIntoView = useCallback(
    (
      idx: number,
      options: { align: 'center' | 'nearest'; forceCenter?: boolean; requireClientHeight?: boolean; virtualOnly?: boolean }
    ): number | null => {
      const items = visibleItemsRef.current;
      if (idx < 0 || idx >= items.length) return null;
      const container = fileTreeRef.current;
      if (!isVirtualizedRef.current) {
        if (!options.virtualOnly) {
          findRenderedTreeRow(container, items[idx].node.path)?.scrollIntoView?.({ block: 'nearest' });
        }
        return null;
      }
      const layout = virtualLayoutRef.current;
      const clientH = container?.clientHeight ?? 0;
      if (options.requireClientHeight && clientH <= 0) return null;
      const viewportH = clientH > 0 ? clientH : treeViewportHeightRef.current > 0 ? treeViewportHeightRef.current : 600;
      const rowTop = layout.offsets[idx];
      const rowBottom = layout.offsets[idx + 1];
      const viewTop = container ? container.scrollTop : treeScrollTopRef.current;
      const viewBottom = viewTop + viewportH;

      let nextTop: number | null = null;
      if (options.align === 'center') {
        if (options.forceCenter || rowTop < viewTop || rowBottom > viewBottom) {
          nextTop = Math.max(0, rowTop - Math.max(0, (viewportH - (rowBottom - rowTop)) / 2));
        }
      } else if (rowTop < viewTop) {
        nextTop = rowTop;
      } else if (rowBottom > viewBottom) {
        nextTop = Math.max(0, rowBottom - viewportH);
      }

      if (nextTop === null) return null;
      if (container) container.scrollTop = nextTop;
      lastVirtualScrollRowRef.current = findVirtualIndexForOffset(layout.offsets, items.length, nextTop);
      setTreeScrollTop(nextTop);
      return nextTop;
    },
    []
  );

  useEffect(() => {
    if (renamingNode && !visibleItemIndexByPath.has(renamingNode.path)) cancelRename();
  }, [renamingNode, visibleItemIndexByPath, cancelRename]);

  useEffect(() => {
    const el = fileTreeRef.current;
    if (!el || !isVirtualized || isScratchMode) return;
    const syncHeight = () => {
      const h = el.clientHeight;
      if (h > 0) setTreeViewportHeight((prev) => (prev === h ? prev : h));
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
    if (isScratchMode || !activeFilePath || scrolledToActivePathRef.current === activeFilePath) return;
    const container = fileTreeRef.current;
    if (!container) return;
    const activeIdx = visibleItemIndexByPath.get(activeFilePath);
    if (activeIdx === undefined || visibleItems[activeIdx]?.isDir) return;
    scrolledToActivePathRef.current = activeFilePath;
    if (container.clientHeight <= 0) return;
    scrollTreeIndexIntoView(activeIdx, { align: 'center', requireClientHeight: true });
  }, [activeFilePath, visibleItems, visibleItemIndexByPath, virtualLayout, isScratchMode, scrollTreeIndexIntoView]);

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
    ? Math.max(0, findVirtualIndexForOffset(virtualLayout.offsets, visibleItems.length, treeScrollTop) - VIRTUAL_OVERSCAN)
    : 0;
  const virtualEnd = isVirtualized
    ? Math.min(
        visibleItems.length,
        findVirtualIndexForOffset(virtualLayout.offsets, visibleItems.length, treeScrollTop + effectiveViewportHeight) +
          1 +
          VIRTUAL_OVERSCAN
      )
    : visibleItems.length;
  const topSpacerHeight = isVirtualized ? virtualLayout.offsets[virtualStart] : 0;
  const bottomSpacerHeight = isVirtualized ? Math.max(0, virtualLayout.totalHeight - virtualLayout.offsets[virtualEnd]) : 0;
  const renderedSlice = isVirtualized ? visibleItems.slice(virtualStart, virtualEnd) : visibleItems;

  const hasNestedCreateAnchor = Boolean(
    creatingState?.parentDirPath && renderedSlice.some((item) => item.node.path === creatingState.parentDirPath)
  );

  useEffect(() => {
    if (!creatingState) {
      focusedCreateSessionRef.current = 0;
      return;
    }
    const sessionSeq = createSessionSeqRef.current;
    if (focusedCreateSessionRef.current === sessionSeq) return;
    if (creatingState.parentDirPath) {
      const parentIdx = visibleItemIndexByPath.get(creatingState.parentDirPath);
      if (parentIdx !== undefined) {
        const nextTop = scrollTreeIndexIntoView(parentIdx, { align: 'center', forceCenter: !hasNestedCreateAnchor });
        if (nextTop !== null && nextTop !== treeScrollTop) return;
      }
    }
    createInputGuard.reset();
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
    visibleItemIndexByPath,
    scrollTreeIndexIntoView,
    createInputGuard,
  ]);

  useRefocusOnSubmitError(Boolean(creatingState), isCreatingSubmitting, createError, createInputRef, createInputGuard.reset);

  useEffect(() => {
    const targetPath = pendingFocusPathRef.current;
    if (!targetPath) return;
    const row = findRenderedTreeRow(fileTreeRef.current, targetPath);
    if (row) {
      pendingFocusPathRef.current = null;
      row.focus();
    }
  }, [virtualStart, virtualEnd, visibleItems]);

  const expandDirWithAncestors = useCallback((dirPath: string) => {
    const dirsToExpand = collectVaultAncestorDirs(dirPath, normalizePosixPath(vaultPathRef.current));
    if (dirsToExpand.length === 0) return;
    setExpandedDirs((prev) => {
      if (dirsToExpand.every((d) => prev[d])) return prev;
      const next = { ...prev };
      for (const d of dirsToExpand) next[d] = true;
      return next;
    });
  }, []);

  const toggleDir = useCallback((path: string) => {
    if (suppressNextClickRef.current) return;
    setExpandedDirs((prev) => ({ ...prev, [path]: !(prev[path] ?? false) }));
  }, []);

  const handleSelectFile = useCallback(
    (path: string, options?: { newTab?: boolean }) => {
      if (suppressNextClickRef.current) return;
      void (options?.newTab ? openFile(path, { newTab: true }) : openFile(path));
    },
    [openFile]
  );

  const focusTreeRowAtIndex = useCallback(
    (targetIdx: number) => {
      const items = visibleItemsRef.current;
      if (targetIdx < 0 || targetIdx >= items.length || !fileTreeRef.current) return;
      const targetPath = items[targetIdx].node.path;
      scrollTreeIndexIntoView(targetIdx, { align: 'nearest', virtualOnly: true });
      const row = findRenderedTreeRow(fileTreeRef.current, targetPath);
      if (row) {
        pendingFocusPathRef.current = null;
        row.focus();
        if (!isVirtualizedRef.current) row.scrollIntoView?.({ block: 'nearest' });
        return;
      }
      pendingFocusPathRef.current = targetPath;
    },
    [scrollTreeIndexIntoView]
  );

  const handleTreeKeyNavigate = useCallback(
    (path: string, key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight') => {
      const items = visibleItemsRef.current;
      const rowIndex = visibleItemIndexByPathRef.current.get(path);
      if (rowIndex === undefined) return;
      const item = items[rowIndex];
      if (!item) return;

      if (key === 'ArrowDown' || key === 'ArrowUp') {
        const nextIdx = rowIndex + (key === 'ArrowDown' ? 1 : -1);
        if (nextIdx >= 0 && nextIdx < items.length) focusTreeRowAtIndex(nextIdx);
        return;
      }
      if (key === 'ArrowRight') {
        if (item.isDir && !item.isExpanded) {
          if (!item.isEmptyDir) setExpandedDirs((prev) => ({ ...prev, [item.node.path]: true }));
        } else if (item.isDir && item.isExpanded && rowIndex + 1 < items.length && items[rowIndex + 1].depth > item.depth) {
          focusTreeRowAtIndex(rowIndex + 1);
        }
        return;
      }
      if (item.isDir && item.isExpanded) {
        setExpandedDirs((prev) => ({ ...prev, [item.node.path]: false }));
      } else if (item.depth > 0) {
        for (let j = rowIndex - 1; j >= 0; j--) {
          if (items[j].depth < item.depth) {
            focusTreeRowAtIndex(j);
            break;
          }
        }
      }
    },
    [focusTreeRowAtIndex]
  );

  const openCreateInParent = useCallback(
    (mode: 'note' | 'folder', parentDirPath: string, allowToggle = false) => {
      setContextMenu(null);
      cancelRename();
      createSessionSeqRef.current += 1;
      focusedCreateSessionRef.current = 0;
      setCreatingState((prev) =>
        allowToggle && prev && prev.mode === mode && prev.parentDirPath === parentDirPath ? null : { mode, parentDirPath }
      );
      if (parentDirPath) {
        expandDirWithAncestors(parentDirPath);
        const parentIdx = visibleItemIndexByPathRef.current.get(parentDirPath);
        if (parentIdx !== undefined) scrollTreeIndexIntoView(parentIdx, { align: 'center', virtualOnly: true });
      }
      setCreateDraft('');
      setCreateError(null);
    },
    [cancelRename, expandDirWithAncestors, scrollTreeIndexIntoView]
  );

  const handleHeaderCreateClick = (mode: 'note' | 'folder') => {
    const targetParent = activeFilePath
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
    const sessionSeq = createSessionSeqRef.current;
    const parentRel = creatingState.parentDirPath ? toVaultRelativePath(creatingState.parentDirPath, vaultPath) : '';
    const relTarget = parentRel ? `${parentRel}/${trimmed}` : trimmed;

    isCreatingSubmittingRef.current = true;
    setIsCreatingSubmitting(true);
    setCreateError(null);
    try {
      if (creatingState.mode === 'note') await createNote(relTarget);
      else await createFolder(relTarget);
      if (createSessionSeqRef.current === sessionSeq) {
        setCreatingState(null);
        setCreateDraft('');
      }
    } catch (err) {
      if (createSessionSeqRef.current === sessionSeq) {
        setCreateError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      isCreatingSubmittingRef.current = false;
      setIsCreatingSubmitting(false);
    }
  };

  const handleRowPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, sourcePath: string, rawName: string, isDir: boolean) => {
      if (e.button !== 0 || (e.target as HTMLElement | null)?.closest('button, input, textarea, select')) return;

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
        if (prev?.kind === next?.kind && prev?.dirPath === next?.dirPath) return;
        dropTargetRef.current = next;
        setDropTarget(next);
      };

      const resolveVaultRootTarget = (): DropTargetState => {
        const normalizedVault = normalizePosixPath(vaultPathRef.current);
        return normalizedVault && isValidDropTarget(sourcePath, isDir, normalizedVault)
          ? { kind: 'root', dirPath: normalizedVault }
          : null;
      };

      const stepAutoScroll = () => {
        autoScrollRafId = null;
        const treeEl = fileTreeRef.current;
        if (!active || !latestPointerPos || !treeEl) return;
        const delta = computeAutoScrollDelta(treeEl, latestPointerPos);
        if (delta === 0) return;
        const prevScrollTop = treeEl.scrollTop;
        treeEl.scrollTop += delta;
        if (treeEl.scrollTop === prevScrollTop) {
          stopAutoScroll();
          return;
        }
        pendingMovePos = { ...latestPointerPos };
        processPendingMove();
      };

      const ensureAutoScroll = (pos: { x: number; y: number }) => {
        if (!fileTreeRef.current || !active || computeAutoScrollDelta(fileTreeRef.current, pos) === 0) {
          stopAutoScroll();
          return;
        }
        if (autoScrollRafId === null && typeof window.requestAnimationFrame === 'function') {
          autoScrollRafId = window.requestAnimationFrame(stepAutoScroll);
        }
      };

      const processPendingMove = () => {
        moveRafId = null;
        const pos = pendingMovePos;
        pendingMovePos = null;
        if (!pos || !active) return;

        const hitEl = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(pos.x, pos.y) : null;
        const rowEl = hitEl?.closest('.beread-tree-row') as HTMLElement | null;
        const rootDropZoneEl = hitEl?.closest('.beread-tree-root-drop-zone') as HTMLElement | null;

        let nextTarget: DropTargetState = null;
        if (rowEl) {
          const targetPath = rowEl.getAttribute('data-node-path');
          if (rowEl.getAttribute('data-node-dir') === 'true' && targetPath && isValidDropTarget(sourcePath, isDir, targetPath)) {
            nextTarget = { kind: 'folder', dirPath: targetPath };
          }
        } else if (rootDropZoneEl) {
          nextTarget = resolveVaultRootTarget();
        } else if (fileTreeRef.current && hitEl && fileTreeRef.current.contains(hitEl)) {
          const hasBottomSpacer = fileTreeRef.current.querySelector('[data-virtual-spacer="bottom"]') !== null;
          const itemWraps = fileTreeRef.current.querySelectorAll<HTMLElement>('.beread-tree-item-wrap');
          if (!hasBottomSpacer && (itemWraps.length === 0 || pos.y > itemWraps[itemWraps.length - 1].getBoundingClientRect().bottom)) {
            nextTarget = resolveVaultRootTarget();
          }
        }

        updateDropTarget(nextTarget);
        ensureAutoScroll(pos);

        // Write style.transform after all layout reads to avoid forced reflow
        if (dragGhostRef.current) {
          dragGhostRef.current.style.transform = `translate3d(${pos.x + 12}px, ${pos.y + 12}px, 0)`;
        }

        if (nextTarget?.kind === 'folder') {
          const targetDirPath = nextTarget.dirPath;
          const targetIdx = visibleItemIndexByPathRef.current.get(targetDirPath);
          const targetItem = targetIdx !== undefined ? visibleItemsRef.current[targetIdx] : undefined;
          if (autoExpandPathRef.current !== targetDirPath) {
            clearAutoExpandTimer();
            if (!targetItem?.isEmptyDir && !expandedDirsRef.current[targetDirPath]) {
              autoExpandPathRef.current = targetDirPath;
              autoExpandTimerRef.current = window.setTimeout(() => {
                autoExpandTimerRef.current = null;
                if (dropTargetRef.current?.kind === 'folder' && dropTargetRef.current.dirPath === targetDirPath) {
                  setExpandedDirs((prev) => (prev[targetDirPath] ? prev : { ...prev, [targetDirPath]: true }));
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
        document.removeEventListener('visibilitychange', onVisibilityChange);
        clearAutoExpandTimer();
        dragCleanupRef.current = null;
        dropTargetRef.current = null;
        setDragVisual(null);
        setDropTarget(null);
        if (suppressClick) {
          suppressNextClickRef.current = true;
          if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
          suppressClickTimerRef.current = window.setTimeout(() => {
            suppressClickTimerRef.current = null;
            suppressNextClickRef.current = false;
          }, 0);
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!active) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
          active = true;
          setContextMenu(null);
          window.getSelection?.()?.removeAllRanges();
          setDragVisual({
            sourcePath,
            sourceName: isDir ? rawName : displayFileName(rawName),
            sourceIsDir: isDir,
            initialX: ev.clientX,
            initialY: ev.clientY,
          });
        }
        latestPointerPos = { x: ev.clientX, y: ev.clientY };
        pendingMovePos = latestPointerPos;
        if (moveRafId === null) {
          if (typeof window.requestAnimationFrame === 'function') moveRafId = window.requestAnimationFrame(processPendingMove);
          else processPendingMove();
        }
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (isComposingKeyboardEvent(ev)) return;
        if (active && ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          teardown(false);
        }
      };

      const onWindowBlur = () => teardown(false);
      const onVisibilityChange = () => {
        if (document.hidden) teardown(false);
      };

      const onPointerUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (moveRafId !== null) {
          if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(moveRafId);
          processPendingMove();
        }
        const finalTarget = active ? dropTargetRef.current : null;
        const wasActive = active;
        teardown(wasActive);
        if (wasActive && finalTarget) {
          void Promise.resolve(moveEntryRef.current(sourcePath, finalTarget.dirPath)).catch(() => undefined);
        }
      };

      const onPointerCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== undefined && ev.pointerId !== 0 && pointerId !== 0 && ev.pointerId !== pointerId) return;
        teardown(active);
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('blur', onWindowBlur);
      document.addEventListener('visibilitychange', onVisibilityChange);
      dragCleanupRef.current = () => teardown(false);
    },
    []
  );

  const startRename = useCallback(
    (node: TreeNode) => {
      setContextMenu(null);
      cancelCreate();
      renameSessionSeqRef.current += 1;
      const { stem, ext } = splitMarkdownName(node.name, isDirNode(node));
      setRenamingNode(node);
      setRenameOriginalExt(ext);
      setRenameDraft(stem);
      setRenameError(null);
    },
    [cancelCreate]
  );

  const lookupVisibleNode = (path: string): TreeNode | undefined => {
    const rowIndex = visibleItemIndexByPathRef.current.get(path);
    return rowIndex !== undefined ? visibleItemsRef.current[rowIndex]?.node : undefined;
  };

  const handleStartRenameByPath = useCallback(
    (path: string) => {
      const node = lookupVisibleNode(path);
      if (node) startRename(node);
    },
    [startRename]
  );

  const handleChangeRenameDraft = useCallback((val: string) => {
    setRenameDraft(val);
    setRenameError((prev) => (prev ? null : prev));
  }, []);

  const renameStateRef = useRef({ renamingNode, renameDraft, renameOriginalExt, isRenamingSubmitting });
  renameStateRef.current = { renamingNode, renameDraft, renameOriginalExt, isRenamingSubmitting };

  const commitRename = useCallback(async () => {
    const { renamingNode: currentNode, renameDraft: currentDraft, renameOriginalExt: currentExt, isRenamingSubmitting: submitting } =
      renameStateRef.current;
    if (!currentNode || submitting || isRenamingSubmittingRef.current) return;
    const originalStem = splitMarkdownName(currentNode.name, isDirNode(currentNode)).stem;
    const resolved = resolveRenameFinalName(currentDraft, currentExt);
    if (!resolved.stem || resolved.stem === originalStem || !resolved.finalName) {
      cancelRename();
      return;
    }
    const parent = getParentDir(currentNode.path);
    const toPath = parent ? `${parent}/${resolved.finalName}` : resolved.finalName;
    const sessionSeq = renameSessionSeqRef.current;

    isRenamingSubmittingRef.current = true;
    setIsRenamingSubmitting(true);
    setRenameError(null);
    try {
      await renameEntry(currentNode.path, toPath);
      if (renameSessionSeqRef.current === sessionSeq) cancelRename();
    } catch (err) {
      if (renameSessionSeqRef.current === sessionSeq) {
        setRenameError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      isRenamingSubmittingRef.current = false;
      setIsRenamingSubmitting(false);
    }
  }, [cancelRename, renameEntry]);

  const handleCommitRename = useCallback(() => { void commitRename(); }, [commitRename]);

  const handleDeleteEntry = useCallback(async (path: string) => {
    setContextMenu(null);
    try {
      await deleteEntry(path);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err ?? '');
      useVaultStore
        .getState()
        .notifyStatus(
          detail
            ? t('删除失败：{detail}', 'Failed to move to Trash: {detail}', { detail })
            : t('删除失败', 'Failed to move to Trash')
        );
    }
  }, [deleteEntry, t]);

  const handleRevealInFinder = useCallback(async (path: string) => {
    setContextMenu(null);
    try {
      await revealInFinder(path);
    } catch {
      // Ignore platform errors outside macOS
    }
  }, [revealInFinder]);

  const handleSyncGit = async () => {
    setContextMenu(null);
    if (isSyncingGit) return;
    setIsSyncingGit(true);
    setGitError(null);
    try {
      if (typeof syncVaultGit === 'function') await syncVaultGit(vaultPath);
      else await syncGit();
    } catch (err) {
      setGitError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSyncingGit(false);
    }
  };

  const isSyncingS3 = Boolean(isTriggeringS3 || activeS3Status?.phase === 'syncing');
  const isS3LockedE2ee = Boolean(
    activeS3Status?.encryptionMode === 'e2ee' && activeS3Status?.e2eeUnlocked === false
  );
  const isS3Error = activeS3Status?.phase === 'error';

  const handleSyncS3 = async () => {
    setContextMenu(null);
    if (isS3LockedE2ee) {
      onOpenVaultSettings?.();
      return;
    }
    if (isSyncingS3) return;
    setIsTriggeringS3(true);
    try {
      await syncVaultS3?.();
    } catch {
      // Store surfaces S3 sync errors via runtime state & status toast
    } finally {
      setIsTriggeringS3(false);
    }
  };

  const handleOpenContextMenu = useCallback((path: string, x: number, y: number, toggle = false) => {
    const node = lookupVisibleNode(path);
    if (!node) return;
    setContextMenu((prev) =>
      toggle && prev?.kind === 'tree' && prev.node.path === node.path ? null : { kind: 'tree', node, x, y }
    );
  }, []);

  const getSidebarScrollElement = useCallback(
    () => asideRef.current?.querySelector<HTMLElement>('.beread-file-tree') ?? null,
    []
  );
  const handleCloseContextMenu = useCallback(() => setContextMenu(null), []);
  const handleCloseMoveToModal = useCallback(() => setMovingNode(null), []);
  const handleCloseAssetManager = useCallback(() => setAssetManagerOpen(false), []);

  const endResizerDrag = useCallback((el?: HTMLDivElement, pointerId?: number) => {
    const drag = dragStateRef.current;
    if (!drag.dragging) return;
    resizerBlurCleanupRef.current?.();
    if (resizerRafRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(resizerRafRef.current);
      resizerRafRef.current = null;
    }
    if (resizerPendingXRef.current !== null) {
      drag.rawWidth = drag.startWidth + (resizerPendingXRef.current - drag.startX);
      if (drag.rawWidth >= SIDEBAR_COLLAPSE_THRESHOLD) drag.lastValidWidth = clampSidebarWidth(drag.rawWidth);
      resizerPendingXRef.current = null;
    }
    drag.dragging = false;
    onResizingChange?.(false);
    setDragCollapseHint(false);
    if (el && pointerId !== undefined && el.hasPointerCapture?.(pointerId)) {
      el.releasePointerCapture(pointerId);
    }
    if (drag.rawWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
      slotRef.current?.style.setProperty('--sidebar-w', `${drag.startWidth}px`);
      setLeftSidebarOpen(false);
    } else {
      slotRef.current?.style.setProperty('--sidebar-w', `${drag.lastValidWidth}px`);
      setSidebarWidth(drag.lastValidWidth);
    }
  }, [onResizingChange, setLeftSidebarOpen, setSidebarWidth]);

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
    resizerBlurCleanupRef.current?.();
    const onBlur = () => endResizerDrag();
    window.addEventListener('blur', onBlur);
    resizerBlurCleanupRef.current = () => {
      window.removeEventListener('blur', onBlur);
      resizerBlurCleanupRef.current = null;
    };
  };

  const applyPendingResizerMove = useCallback(() => {
    resizerRafRef.current = null;
    const drag = dragStateRef.current;
    const clientX = resizerPendingXRef.current;
    resizerPendingXRef.current = null;
    if (!drag.dragging || clientX === null) return;
    drag.rawWidth = drag.startWidth + (clientX - drag.startX);
    if (drag.rawWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
      setDragCollapseHint((prev) => (prev ? prev : true));
      slotRef.current?.style.setProperty('--sidebar-w', `${SIDEBAR_WIDTH_MIN}px`);
    } else {
      setDragCollapseHint((prev) => (prev ? false : prev));
      const clamped = clampSidebarWidth(drag.rawWidth);
      drag.lastValidWidth = clamped;
      slotRef.current?.style.setProperty('--sidebar-w', `${clamped}px`);
    }
  }, []);

  const handleResizerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStateRef.current.dragging) return;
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
    endResizerDrag(e.currentTarget, e.pointerId);
  };

  const handleResizerDoubleClick = () => {
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    slotRef.current?.style.setProperty('--sidebar-w', `${SIDEBAR_WIDTH_DEFAULT}px`);
  };

  const isGitClean = Boolean(gitStatus && gitStatus.dirtyCount === 0 && gitStatus.ahead === 0 && gitStatus.behind === 0);

  const gitTooltipText = useMemo(() => {
    if (!gitStatus?.isRepo) return '';
    const branch = gitStatus.branch || 'HEAD';
    if (isSyncingGit) return t('{branch} · 同步中…', '{branch} · Syncing…', { branch });
    if (gitError) {
      return t('{branch} · 同步失败：{error}', '{branch} · Sync failed: {error}', {
        branch,
        error: gitError,
      });
    }
    const parts: string[] = [branch];
    if (gitStatus.dirtyCount > 0) {
      parts.push(
        t(
          '{count} 处改动',
          gitStatus.dirtyCount === 1 ? '{count} change' : '{count} changes',
          { count: gitStatus.dirtyCount }
        )
      );
    }
    if (gitStatus.ahead > 0) {
      parts.push(t('领先 {count}', '{count} ahead', { count: gitStatus.ahead }));
    }
    if (gitStatus.behind > 0) {
      parts.push(t('落后 {count}', '{count} behind', { count: gitStatus.behind }));
    }
    if (parts.length === 1) parts.push(t('工作区干净', 'Working tree clean'));
    parts.push(t('点击同步', 'Click to sync'));
    return parts.join(' · ');
  }, [gitStatus, isSyncingGit, gitError, resolvedLocale, t]);

  const s3TooltipText = useMemo(() => {
    if (!showS3Controls) return '';
    if (isSyncingS3) return t('S3 对象存储 · 正在同步…', 'S3 Object Storage · Syncing…');
    if (isS3LockedE2ee) {
      return t(
        '端到端加密待解锁 · 点击输入密码继续同步',
        'End-to-end encryption locked · Click to enter password'
      );
    }
    if (isS3Error) {
      return activeS3Status?.lastError
        ? t(
            'S3 对象存储 · 同步异常：{error} · 点击重试',
            'S3 Object Storage · Sync error: {error} · Click to retry',
            { error: activeS3Status.lastError }
          )
        : t(
            'S3 对象存储 · 同步异常 · 点击立即同步',
            'S3 Object Storage · Sync error · Click to sync now'
          );
    }
    const age = formatSidebarRelativeSyncTime(activeS3Status?.lastSyncedAtMs);
    return age
      ? t(
          'S3 对象存储 · {age} · 点击立即同步',
          'S3 Object Storage · {age} · Click to sync now',
          { age }
        )
      : t('S3 对象存储 · 点击立即同步', 'S3 Object Storage · Click to sync now');
  }, [showS3Controls, isSyncingS3, isS3LockedE2ee, isS3Error, activeS3Status, resolvedLocale, t]);

  const activeContextMenu = contextMenu
    ? buildSidebarContextMenu(contextMenu, {
        isScratchMode,
        scratchCount: scratchFiles.length,
        treeSortOrder,
        hasExpandedDirs: Object.keys(expandedDirs).some((k) => expandedDirs[k]),
        showGitControls,
        isSyncingGit,
        showS3Controls,
        isSyncingS3,
        isS3LockedE2ee,
        onCreateInHeader: handleHeaderCreateClick,
        onCreateInParent: (mode, parentDirPath) => openCreateInParent(mode, parentDirPath, false),
        onOpenExternal: () => { void openScratchFilesFromPicker?.(); },
        onClearScratch: () => { void clearScratchFiles?.(); },
        onOpenAssetManager: () => setAssetManagerOpen(true),
        onSetSortOrder: (order) => setTreeSortOrder?.(order),
        onCollapseAll: () => setExpandedDirs({}),
        onSyncGit: () => { void handleSyncGit(); },
        onSyncS3: () => { void handleSyncS3(); },
        onOpenNewTab: (path) => {
          void openFile(path, { newTab: true });
        },
        onRevealInFinder: (path) => { void handleRevealInFinder(path); },
        onCopyPath: (path, mode) => { void copyPath(path, mode); },
        onRemoveScratch: (path) => { void removeScratchFile?.(path); },
        onStartRename: startRename,
        onDuplicateEntry: (path) => { void duplicateEntry?.(path); },
        onStartMove: (node) => {
          setContextMenu(null);
          cancelCreate();
          cancelRename();
          setMovingNode(node);
        },
        onDeleteEntry: (path) => { void handleDeleteEntry(path); },
      })
    : null;

  const isDraggingNested = Boolean(
    dragVisual && vaultPath && isValidDropTarget(dragVisual.sourcePath, dragVisual.sourceIsDir, normalizePosixPath(vaultPath))
  );

  const renderInlineCreateRow = (depth: number, parentRowIdx?: number) => {
    if (!creatingState) return null;
    const depthStyle = { '--depth': depth } as React.CSSProperties;
    const nextDepth = parentRowIdx !== undefined && parentRowIdx + 1 < visibleItems.length ? visibleItems[parentRowIdx + 1].depth : 0;
    return (
      <div
        className={`beread-tree-create-wrap${depth > 0 ? ' is-nested' : ''}`}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        <TreeGuides depth={depth} startLevel={depth - 1} endFromLevel={nextDepth} />
        <div className="beread-tree-row beread-tree-create-row" data-depth={depth} style={depthStyle}>
          <span className="beread-tree-create-icon" aria-hidden="true">
            {creatingState.mode === 'note' ? <FileDocIcon size={14} /> : <TivanoFolderIcon size={14} />}
          </span>
          <input
            ref={createInputRef}
            type="text"
            className="beread-tree-inline-input"
            value={createDraft}
            disabled={isCreatingSubmitting}
            placeholder={
              creatingState.mode === 'note'
                ? t('输入笔记名称…', 'Note name…')
                : t('输入文件夹名称…', 'Folder name…')
            }
            aria-label={
              creatingState.mode === 'note'
                ? t('新建笔记名称', 'New note name')
                : t('新建文件夹名称', 'New folder name')
            }
            onCompositionStart={createInputGuard.onCompositionStart}
            onCompositionEnd={createInputGuard.onCompositionEnd}
            onChange={(e) => {
              createInputGuard.markEdited();
              setCreateDraft(e.target.value);
              if (createError) setCreateError(null);
            }}
            onKeyDown={(e) => createInputGuard.handleKeyDown(e, () => { void submitCreate(); }, cancelCreate)}
            onBlur={() =>
              createInputGuard.handleBlur(
                isCreatingSubmitting || isCreatingSubmittingRef.current,
                () => Boolean(createDraft.trim()),
                () => { void submitCreate(); },
                cancelCreate
              )
            }
          />
        </div>
        {createError && <div className="beread-tree-create-error" style={depthStyle}>{createError}</div>}
      </div>
    );
  };

  return (
    <div
      ref={slotRef}
      className={`beread-sidebar-slot${open ? '' : ' is-collapsed'}`}
      data-tauri-drag-region
      style={{ '--sidebar-w': `${sidebarWidth}px` } as React.CSSProperties}
    >
      <aside
        ref={asideRef}
        className={`beread-sidebar-tray${dragCollapseHint ? ' is-drag-collapse-hint' : ''}`}
        aria-label={t('Vault 文件栏', 'Vault Sidebar')}
        aria-hidden={!open}
      >
        <div className="beread-tray-top-row" data-tauri-drag-region>
          <button
            type="button"
            className="beread-tray-collapse-btn"
            onClick={toggleLeftSidebar}
            title={formatShortcutTooltip(
              t('收起侧栏', 'Hide Sidebar'),
              resolveShortcut('toggleLeftSidebar', shortcutOverrides)
            )}
            aria-label={t('收起侧栏', 'Hide Sidebar')}
            tabIndex={open ? 0 : -1}
          >
            <SidebarToggleIcon size={16} />
          </button>
        </div>

        <div className="beread-tray-vault-row" data-tauri-drag-region>
          <div className="beread-tray-vault-title-wrap" data-tauri-drag-region>
            <button
              type="button"
              ref={vaultTriggerRef}
              className={`beread-vault-trigger${isVaultSwitcherOpen ? ' is-open' : ''}${isScratchMode ? ' is-scratch-mode' : ''}`}
              onClick={toggleVaultSwitcher}
              aria-haspopup="dialog"
              aria-expanded={isVaultSwitcherOpen}
              title={formatShortcutTooltip(
                isScratchMode
                  ? t('切换仓库或工作区', 'Switch Vault or Workspace')
                  : t('切换仓库', 'Switch Vault'),
                resolveShortcut('toggleVaultSwitcher', shortcutOverrides)
              )}
              tabIndex={open ? 0 : -1}
            >
              <span
                className="beread-vault-name"
                title={isScratchMode ? t('临时工作区', 'Scratch Workspace') : vaultName}
              >
                {isScratchMode ? t('临时工作区', 'Scratch Workspace') : vaultName || 'BeRead Vault'}
              </span>
              {isScratchMode && scratchFiles.length > 0 && (
                <span className="beread-vault-scratch-count" aria-hidden="true">{scratchFiles.length}</span>
              )}
              <ChevronDownIcon size={12} className="beread-vault-chevron" />
            </button>

            {!isScratchMode && isIcloudDrive && !showS3Controls && !showGitControls && (
              <span
                className="beread-vault-icloud-badge"
                title={t('Vault 存储在 iCloud Drive', 'Vault stored in iCloud Drive')}
                aria-label="iCloud Drive"
              >
                <CloudBadgeIcon size={10} />
                <span>iCloud</span>
              </span>
            )}
          </div>

          <div className="beread-tray-vault-actions">
            {!isScratchMode && showGitControls && (
              <button
                type="button"
                className={`beread-git-dot-wrap${isSyncingGit ? ' is-syncing' : ''}${gitError ? ' is-error' : ''}`}
                onClick={() => { void handleSyncGit(); }}
                disabled={isSyncingGit}
                aria-label={gitTooltipText}
                tabIndex={open ? 0 : -1}
              >
                <span className="beread-sync-b-layer beread-sync-b-dot-layer" aria-hidden="true">
                  <span
                    className={`beread-git-dot${isGitClean ? ' is-clean' : ''}${gitError ? ' is-error' : ''}`}
                  />
                </span>
                <span className="beread-sync-b-layer beread-sync-b-glyph-layer" aria-hidden="true">
                  <SyncIcon size={13} />
                </span>
                <span className="beread-git-tooltip beread-sync-tooltip" aria-hidden="true">
                  {gitTooltipText}
                </span>
              </button>
            )}

            {!isScratchMode && showS3Controls && (
              <button
                type="button"
                className={`beread-s3-sync-btn${isSyncingS3 ? ' is-syncing' : ''}${isS3Error || isS3LockedE2ee ? ' is-error' : ''}${isS3LockedE2ee ? ' is-locked' : ''}`}
                onClick={() => { void handleSyncS3(); }}
                disabled={isSyncingS3 && !isS3LockedE2ee}
                aria-label={s3TooltipText}
                tabIndex={open ? 0 : -1}
              >
                <span className="beread-sync-b-layer beread-sync-b-dot-layer" aria-hidden="true">
                  <span
                    className={`beread-s3-status-dot${isSyncingS3 ? ' is-syncing' : isS3Error || isS3LockedE2ee ? ' is-error' : activeS3Status?.configured ? ' is-ok' : ''}${isS3LockedE2ee ? ' is-locked' : ''}`}
                  />
                </span>
                <span className="beread-sync-b-layer beread-sync-b-glyph-layer" aria-hidden="true">
                  {isS3LockedE2ee ? <LockClosedIcon size={13} /> : <SyncIcon size={13} />}
                </span>
                <span className="beread-git-tooltip beread-sync-tooltip" aria-hidden="true">
                  {s3TooltipText}
                </span>
              </button>
            )}

            {isScratchMode && (
              <button
                type="button"
                className="beread-sidebar-action-btn beread-scratch-add-btn"
                title={t('打开外部文档…', 'Open External File…')}
                aria-label={t('打开外部文档…', 'Open External File…')}
                tabIndex={open ? 0 : -1}
                onClick={() => { void openScratchFilesFromPicker?.(); }}
              >
                <PlusSmallIcon size={14} />
              </button>
            )}
            <button
              type="button"
              ref={moreBtnRef}
              className={`beread-sidebar-action-btn${contextMenu?.kind === 'header' ? ' is-active' : ''}`}
              title={
                isScratchMode
                  ? t('临时工作区操作', 'Scratch Workspace Actions')
                  : t('文档树操作', 'File Tree Actions')
              }
              aria-label={
                isScratchMode
                  ? t('临时工作区操作', 'Scratch Workspace Actions')
                  : t('文档树操作', 'File Tree Actions')
              }
              aria-haspopup="menu"
              aria-expanded={contextMenu?.kind === 'header'}
              tabIndex={open ? 0 : -1}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setContextMenu((prev) =>
                  prev?.kind === 'header' ? null : { kind: 'header', x: rect.left, y: rect.bottom + 4 }
                );
              }}
            >
              <MoreHorizontalIcon size={15} />
            </button>
          </div>

          {open && isVaultSwitcherOpen && <VaultSwitcherPopover anchor="sidebar" triggerRef={vaultTriggerRef} />}
        </div>

        {isScratchMode ? (
          <div
            className="beread-file-tree beread-scratch-workspace"
            role="region"
            aria-label={t('临时工作区', 'Scratch Workspace')}
            onScroll={() => { if (contextMenu) setContextMenu(null); }}
          >
            {scratchFiles.length === 0 ? (
              <div className="beread-scratch-empty-state">
                <div className="beread-scratch-empty-title">
                  {t('暂无外部 Markdown 文档', 'No External Markdown Files')}
                </div>
                <div className="beread-scratch-empty-desc">
                  {t(
                    '直接打开并编辑 Vault 之外的独立文档，无需创建新仓库',
                    'Open and edit standalone Markdown files outside your Vault without creating a new one.'
                  )}
                </div>
                <button
                  type="button"
                  className="beread-open-folder-btn beread-scratch-empty-btn"
                  tabIndex={open ? 0 : -1}
                  onClick={() => { void openScratchFilesFromPicker?.(); }}
                >
                  <PlusSmallIcon size={13} />
                  <span>{t('打开外部文档…', 'Open External File…')}</span>
                </button>
              </div>
            ) : (
              <div
                className="beread-scratch-list"
                role="list"
                aria-label={t('临时工作区文件', 'Scratch Workspace Files')}
              >
                {scratchFiles.map((filePath) => {
                  const entry: ExternalFileEntry | undefined = scratchFileEntries?.[filePath];
                  const basename = entry?.name || filePath.split('/').filter(Boolean).pop() || filePath;
                  const label = displayFileName(basename);
                  const condensedParent = condenseHomePath(entry?.parentDir || getParentDir(filePath) || '/');
                  const isSelected = activeFilePath === filePath;
                  const isOpenInTab = openTabSet.has(filePath);
                  const hasScratchMenu = contextMenu?.kind === 'scratch' && contextMenu.path === filePath;
                  const rowClass = ['beread-tree-row', 'is-file', 'beread-scratch-row', isSelected ? 'is-selected' : '', isOpenInTab ? 'is-open-in-tab' : '']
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
                      onClick={(e) => handleSelectFile(filePath, { newTab: e.metaKey || e.ctrlKey })}
                      onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                      onAuxClick={(e) => {
                        if (e.button !== 1 || (e.target as HTMLElement | null)?.closest('button')) return;
                        e.preventDefault();
                        handleSelectFile(filePath, { newTab: true });
                      }}
                      onKeyDown={(e) => {
                        if (isComposingKeyboardEvent(e) || e.key === 'Process') return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleSelectFile(filePath, { newTab: e.metaKey || e.ctrlKey });
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setContextMenu({ kind: 'scratch', path: filePath, x: e.clientX, y: e.clientY });
                      }}
                    >
                      <span className="beread-scratch-row-main">
                        <span className="beread-tree-label">{label}</span>
                        <span className="beread-scratch-dir">{condensedParent}</span>
                      </span>
                      <span className="beread-tree-trail">
                        <span className={`beread-tree-row-actions${hasScratchMenu ? ' is-visible' : ''}`}>
                          <RowActionButton
                            title={t('更多操作', 'More Actions')}
                            ariaLabel={t('{name} 更多操作', 'More actions for {name}', {
                              name: label,
                            })}
                            ariaExpanded={hasScratchMenu}
                            tabIndex={open ? 0 : -1}
                            onClick={(e) => {
                              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                              setContextMenu((prev) =>
                                prev?.kind === 'scratch' && prev.path === filePath
                                  ? null
                                  : { kind: 'scratch', path: filePath, x: rect.left, y: rect.bottom + 4 }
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
            onContextMenu={(e) => {
              if ((e.target as HTMLElement).closest('.beread-tree-row, .beread-tree-create-wrap')) return;
              e.preventDefault();
              setContextMenu({ kind: 'root', x: e.clientX, y: e.clientY });
            }}
            onPointerMove={restoreTreeHover}
            onPointerLeave={suppressTreeHover}
            onScroll={(e) => {
              suppressTreeHover();
              if (contextMenu) setContextMenu(null);
              if (!isVirtualized) return;
              const nextTop = e.currentTarget.scrollTop;
              const nextRow = findVirtualIndexForOffset(virtualLayout.offsets, visibleItems.length, nextTop);
              if (nextRow !== lastVirtualScrollRowRef.current) {
                lastVirtualScrollRowRef.current = nextRow;
                setTreeScrollTop(nextTop);
              }
            }}
          >
            {creatingState && (!creatingState.parentDirPath || !hasNestedCreateAnchor) && renderInlineCreateRow(0)}

            {visibleItems.length === 0 ? (
              <div className="beread-tree-empty">
                {t('未找到 Markdown 文档', 'No Markdown files found')}
              </div>
            ) : (
              <>
                {isVirtualized && topSpacerHeight > 0 && (
                  <div
                    className="beread-tree-virtual-spacer"
                    data-virtual-spacer="top"
                    style={{ height: topSpacerHeight, flexShrink: 0 }}
                    aria-hidden="true"
                  />
                )}
                {renderedSlice.map((item, localIdx) => {
                  const idx = virtualStart + localIdx;
                  const isRowRenaming = renamingNode?.path === item.node.path;
                  const isNestedCreateHere = Boolean(creatingState && creatingState.parentDirPath === item.node.path);
                  return (
                    <React.Fragment key={item.node.path}>
                      <TreeRow
                        path={item.node.path}
                        name={item.node.name}
                        depth={item.depth}
                        isDir={item.isDir}
                        isEmptyDir={item.isEmptyDir}
                        isExpanded={item.isExpanded}
                        collapsedCount={item.collapsedCount}
                        guideStartLevel={item.guideStartLevel}
                        guideEndFromLevel={item.guideEndFromLevel}
                        isIcloudPlaceholder={Boolean(item.node.isIcloudPlaceholder)}
                        sidebarOpen={open}
                        isSelected={!item.isDir && activeFilePath === item.node.path}
                        isOpenInTab={!item.isDir && openTabSet.has(item.node.path)}
                        isAncestor={item.isDir && activeAncestorPaths.has(item.node.path)}
                        isCreatingInside={isNestedCreateHere}
                        hasRootGap={virtualLayout.gaps[idx] === 1}
                        hasContextMenu={contextMenu?.kind === 'tree' && contextMenu.node.path === item.node.path}
                        isDragSource={dragVisual?.sourcePath === item.node.path}
                        isDropTarget={dropTarget?.kind === 'folder' && dropTarget.dirPath === item.node.path}
                        isRenaming={isRowRenaming}
                        renameDraft={isRowRenaming ? renameDraft : ''}
                        renameOriginalExt={isRowRenaming ? renameOriginalExt : ''}
                        renameError={isRowRenaming ? renameError : null}
                        isRenamingSubmitting={isRowRenaming ? isRenamingSubmitting : false}
                        onToggleDir={toggleDir}
                        onSelectFile={handleSelectFile}
                        onStartRename={handleStartRenameByPath}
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
                })}
                {isVirtualized && bottomSpacerHeight > 0 && (
                  <div
                    className="beread-tree-virtual-spacer"
                    data-virtual-spacer="bottom"
                    style={{ height: bottomSpacerHeight, flexShrink: 0 }}
                    aria-hidden="true"
                  />
                )}
              </>
            )}

            {isDraggingNested && (
              <div
                className={`beread-tree-root-drop-zone${dropTarget?.kind === 'root' ? ' is-drop-target' : ''}`}
                aria-hidden="true"
              >
                {dropTarget?.kind === 'root'
                  ? t('松开以移动到仓库根目录', 'Release to move to Vault root')
                  : t('拖放至此移至仓库根目录', 'Drop here to move to Vault root')}
              </div>
            )}
          </div>
        )}

        <OverlayScrollbar getScrollElement={getSidebarScrollElement} topInset={4} bottomInset={10} />

        <div
          className="beread-sidebar-resizer"
          title={t(
            '拖拽调整侧栏宽度（拖至 110px 以下收起，双击还原默认宽度）',
            'Drag to resize sidebar (drag below 110px to collapse, double-click to reset)'
          )}
          onPointerDown={handleResizerPointerDown}
          onPointerMove={handleResizerPointerMove}
          onPointerUp={finishResizerDrag}
          onPointerCancel={finishResizerDrag}
          onLostPointerCapture={finishResizerDrag}
          onDoubleClick={handleResizerDoubleClick}
        />

        {contextMenu && activeContextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            items={activeContextMenu.items}
            onClose={handleCloseContextMenu}
            triggerRef={contextMenu.kind === 'header' ? moreBtnRef : undefined}
            ariaLabel={activeContextMenu.ariaLabel}
          />
        )}
        {movingNode !== null && <MoveToModal open sourceNode={movingNode} onClose={handleCloseMoveToModal} />}
        {assetManagerOpen && <AssetManagerModal open onClose={handleCloseAssetManager} />}

        {dragVisual &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={dragGhostRef}
              className="beread-tree-drag-ghost"
              style={{ transform: `translate3d(${dragVisual.initialX + 12}px, ${dragVisual.initialY + 12}px, 0)` }}
              aria-hidden="true"
            >
              <span className="beread-tree-drag-ghost-icon">
                {dragVisual.sourceIsDir ? <TivanoFolderIcon size={14} /> : <FileDocIcon size={14} />}
              </span>
              <span className="beread-tree-drag-ghost-label">{dragVisual.sourceName}</span>
            </div>,
            document.body
          )}
      </aside>
    </div>
  );
};
