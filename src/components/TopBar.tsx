import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useVaultStore } from '../stores/vaultStore';
import type { ViewMode } from '../types';
import { displayFileName } from '../utils/fileName';
import type { CopyPathMode } from '../utils/vaultPath';
import {
  BookReadIcon,
  CloseIcon,
  CopyIcon,
  CopyRichTextIcon,
  ExportHtmlIcon,
  ExportPdfIcon,
  FocusModeIcon,
  MoreHorizontalIcon,
  OpenFolderIcon,
  SearchIcon,
  SettingsGearIcon,
  SidebarToggleIcon,
  SourceCodeIcon,
  TabPinIcon,
  TabPlusIcon,
  TabsOverviewIcon,
  VisualEditIcon,
} from './ChromeIcons';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { VaultSwitcherPopover } from './VaultSwitcherPopover';
import '../styles/vaultWorkspace.css';

type TopBarContextMenuState =
  | {
      kind: 'tab';
      path: string;
      x: number;
      y: number;
    }
  | {
      kind: 'more';
      x: number;
      y: number;
    };

interface TabDragVisualState {
  dragPath: string;
  overPath: string | null;
  placeAfter: boolean;
}

interface TabsScrollState {
  canScrollLeft: boolean;
  canScrollRight: boolean;
  isOverflowing: boolean;
}

interface PopoverTabEntry {
  path: string;
  label: string;
  parentFolder: string;
  relPath: string;
  isPinned: boolean;
  isActive: boolean;
}

const TABS_POPOVER_FALLBACK_WIDTH = 300;
const TABS_POPOVER_FALLBACK_HEIGHT = 320;
const TABS_POPOVER_VIEWPORT_MARGIN = 12;
const TABS_POPOVER_TRIGGER_GAP = 6;
const SCROLL_EPSILON_PX = 2;

function condenseHomePath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

function getRelativeTabPath(path: string, normalizedVault: string): string {
  if (normalizedVault && path.startsWith(`${normalizedVault}/`)) {
    return path.slice(normalizedVault.length + 1);
  }
  return condenseHomePath(path);
}

function getParentFolderDisplay(
  path: string,
  normalizedVault: string,
  vaultName: string
): string {
  if (normalizedVault && path.startsWith(`${normalizedVault}/`)) {
    const rel = path.slice(normalizedVault.length + 1);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length <= 1) {
      return vaultName || '/';
    }
    return parts.slice(0, -1).join('/');
  }
  const normalized = path.replace(/\/+$/, '');
  const lastSlash = normalized.lastIndexOf('/');
  const parentDir = lastSlash > 0 ? normalized.slice(0, lastSlash) : '/';
  return `临时工作区 · ${condenseHomePath(parentDir)}`;
}

interface TopBarProps {
  vaultPath: string;
  vaultName: string;
  activeFilePath: string | null;
  isDirty?: boolean;
  openTabs: string[];
  pinnedTabs: string[];
  leftSidebarOpen: boolean;
  viewMode: ViewMode;
  hidden: boolean;
  scrolled: boolean;
  isVaultSwitcherOpen: boolean;
  onToggleVaultSwitcher: () => void;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onCopyPath?: (path: string, mode: CopyPathMode) => void;
  onRevealInFinder?: (path: string) => void;
  onTogglePinTab?: (path: string) => void;
  onCloseOtherTabs?: (path: string) => void;
  onContextMenuOpenChange?: (open: boolean) => void;
  onHoverChange?: (hovered: boolean) => void;
  hasUpdateAvailable?: boolean;
  onToggleLeftSidebar: () => void;
  onSelectViewMode: (mode: ViewMode) => void;
  onOpenQuickSwitcher: () => void;
  onOpenNewTab?: () => void;
  onOpenSettings: () => void;
  onReorderTabs?: (fromPath: string, toPath: string, placeAfter?: boolean) => void;
  focusMode?: boolean;
  onToggleFocusMode?: () => void;
  onCopyRichText?: () => void;
  onExportHtml?: () => void;
  onExportPdf?: () => void;
}

const TopBarComponent: React.FC<TopBarProps> = ({
  vaultPath,
  vaultName,
  activeFilePath,
  openTabs,
  pinnedTabs,
  leftSidebarOpen,
  viewMode,
  hidden,
  scrolled,
  isVaultSwitcherOpen,
  onSelectTab,
  onCloseTab,
  onCopyPath,
  onRevealInFinder,
  onTogglePinTab,
  onCloseOtherTabs,
  onContextMenuOpenChange,
  onHoverChange,
  hasUpdateAvailable = false,
  onToggleLeftSidebar,
  onSelectViewMode,
  onOpenQuickSwitcher,
  onOpenNewTab,
  onOpenSettings,
  onReorderTabs,
  focusMode = false,
  onToggleFocusMode,
  onCopyRichText,
  onExportHtml,
  onExportPdf,
}) => {
  const normalizedVault = vaultPath ? vaultPath.replace(/\/+$/, '') : '';

  const isReadActive = viewMode === 'read' || viewMode === 'split';
  const isEditActive = viewMode === 'edit';
  const isSourceActive = viewMode === 'source';

  const showInlineTabs = openTabs.length >= 1;
  const isSingleTab = openTabs.length === 1;
  const pinnedSet = useMemo(() => new Set(pinnedTabs), [pinnedTabs]);
  const orderedTabs = useMemo(() => {
    const pinned: string[] = [];
    const unpinned: string[] = [];
    for (const path of openTabs) {
      if (pinnedSet.has(path)) {
        pinned.push(path);
      } else {
        unpinned.push(path);
      }
    }
    return { pinned, unpinned, list: [...pinned, ...unpinned] };
  }, [openTabs, pinnedSet]);
  const firstUnpinnedPath =
    orderedTabs.pinned.length > 0 && orderedTabs.unpinned.length > 0
      ? orderedTabs.unpinned[0]
      : null;

  const tabsStripRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLDivElement>(null);
  const topVaultTriggerRef = useRef<HTMLButtonElement>(null);
  const tabsListBtnRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const tabsPopoverRef = useRef<HTMLDivElement>(null);
  const tabsSearchInputRef = useRef<HTMLInputElement>(null);

  const [contextMenu, setContextMenu] = useState<TopBarContextMenuState | null>(null);
  const [tabDrag, setTabDrag] = useState<TabDragVisualState | null>(null);
  const [rovingTabPath, setRovingTabPath] = useState<string | null>(null);
  const [scrollState, setScrollState] = useState<TabsScrollState>({
    canScrollLeft: false,
    canScrollRight: false,
    isOverflowing: false,
  });

  const [tabsPopoverOpen, setTabsPopoverOpen] = useState(false);
  const [tabsSearchQuery, setTabsSearchQuery] = useState('');
  const [popoverActiveIdx, setPopoverActiveIdx] = useState(0);
  const [tabsPopoverPos, setTabsPopoverPos] = useState<{ top: number; left: number }>({
    top: 48,
    left: 16,
  });

  const effectiveRovingTabPath =
    rovingTabPath && openTabs.includes(rovingTabPath) ? rovingTabPath : activeFilePath;

  useEffect(() => {
    setRovingTabPath(null);
  }, [activeFilePath]);

  useEffect(() => {
    if (!showInlineTabs && tabsPopoverOpen) {
      setTabsPopoverOpen(false);
    }
  }, [showInlineTabs, tabsPopoverOpen]);

  const onContextMenuOpenChangeRef = useRef(onContextMenuOpenChange);
  onContextMenuOpenChangeRef.current = onContextMenuOpenChange;
  const onReorderTabsRef = useRef(onReorderTabs);
  onReorderTabsRef.current = onReorderTabs;
  const pinnedSetRef = useRef(pinnedSet);
  pinnedSetRef.current = pinnedSet;
  const dragSessionRef = useRef<{
    dragPath: string;
    startX: number;
    active: boolean;
    overPath: string | null;
    placeAfter: boolean;
  } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressNextTabClickRef = useRef(false);
  const isContextMenuOpen = contextMenu !== null;
  const isAnyOverlayOpen = isContextMenuOpen || tabsPopoverOpen;

  useEffect(() => {
    onContextMenuOpenChangeRef.current?.(isAnyOverlayOpen);
  }, [isAnyOverlayOpen]);

  useEffect(() => {
    return () => {
      onContextMenuOpenChangeRef.current?.(false);
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const updateScrollOverflow = useCallback(() => {
    const strip = tabsStripRef.current;
    if (!strip) {
      setScrollState((prev) =>
        !prev.canScrollLeft && !prev.canScrollRight && !prev.isOverflowing
          ? prev
          : { canScrollLeft: false, canScrollRight: false, isOverflowing: false }
      );
      return;
    }
    const maxScroll = strip.scrollWidth - strip.clientWidth;
    const isOverflowing = maxScroll > SCROLL_EPSILON_PX;
    const canScrollLeft = strip.scrollLeft > SCROLL_EPSILON_PX;
    const canScrollRight = isOverflowing && strip.scrollLeft < maxScroll - SCROLL_EPSILON_PX;
    setScrollState((prev) =>
      prev.canScrollLeft === canScrollLeft &&
      prev.canScrollRight === canScrollRight &&
      prev.isOverflowing === isOverflowing
        ? prev
        : { canScrollLeft, canScrollRight, isOverflowing }
    );
  }, []);

  useEffect(() => {
    if (!showInlineTabs) {
      setScrollState({ canScrollLeft: false, canScrollRight: false, isOverflowing: false });
      return;
    }
    const strip = tabsStripRef.current;
    if (!strip) return;

    updateScrollOverflow();

    const handleScroll = () => {
      updateScrollOverflow();
    };

    strip.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', updateScrollOverflow);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        updateScrollOverflow();
      });
      observer.observe(strip);
    }

    const rafId =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(updateScrollOverflow)
        : null;

    return () => {
      strip.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', updateScrollOverflow);
      observer?.disconnect();
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [showInlineTabs, openTabs, pinnedTabs, leftSidebarOpen, updateScrollOverflow]);

  const popoverTabEntries = useMemo<PopoverTabEntry[]>(() => {
    return orderedTabs.list.map((path) => {
      const basename = path.split('/').filter(Boolean).pop() ?? 'Untitled';
      const label = displayFileName(basename);
      const relPath = getRelativeTabPath(path, normalizedVault);
      const parentFolder = getParentFolderDisplay(path, normalizedVault, vaultName);
      return {
        path,
        label,
        parentFolder,
        relPath,
        isPinned: pinnedSet.has(path),
        isActive: path === activeFilePath,
      };
    });
  }, [orderedTabs.list, normalizedVault, vaultName, pinnedSet, activeFilePath]);

  const filteredPopoverTabs = useMemo(() => {
    const q = tabsSearchQuery.trim().toLowerCase();
    if (!q) return popoverTabEntries;
    return popoverTabEntries.filter(
      (entry) =>
        entry.label.toLowerCase().includes(q) ||
        entry.parentFolder.toLowerCase().includes(q) ||
        entry.relPath.toLowerCase().includes(q)
    );
  }, [popoverTabEntries, tabsSearchQuery]);

  const popoverTabEntriesRef = useRef(popoverTabEntries);
  popoverTabEntriesRef.current = popoverTabEntries;

  useEffect(() => {
    if (!tabsPopoverOpen) return;
    setTabsSearchQuery('');
    const activeIdx = popoverTabEntriesRef.current.findIndex((t) => t.isActive);
    setPopoverActiveIdx(activeIdx >= 0 ? activeIdx : 0);
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(() => {
        tabsSearchInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    tabsSearchInputRef.current?.focus();
  }, [tabsPopoverOpen]);

  useEffect(() => {
    if (filteredPopoverTabs.length === 0) {
      setPopoverActiveIdx(0);
    } else if (popoverActiveIdx >= filteredPopoverTabs.length) {
      setPopoverActiveIdx(filteredPopoverTabs.length - 1);
    }
  }, [filteredPopoverTabs.length, popoverActiveIdx]);

  useLayoutEffect(() => {
    if (!tabsPopoverOpen || typeof window === 'undefined') return;
    const triggerRect = tabsListBtnRef.current?.getBoundingClientRect();
    const popRect = tabsPopoverRef.current?.getBoundingClientRect();
    const width = popRect && popRect.width > 0 ? popRect.width : TABS_POPOVER_FALLBACK_WIDTH;
    const height = popRect && popRect.height > 0 ? popRect.height : TABS_POPOVER_FALLBACK_HEIGHT;

    const preferredLeft = triggerRect
      ? triggerRect.right - width
      : TABS_POPOVER_VIEWPORT_MARGIN;
    const preferredTop = triggerRect
      ? triggerRect.bottom + TABS_POPOVER_TRIGGER_GAP
      : 48;

    const maxLeft = Math.max(
      TABS_POPOVER_VIEWPORT_MARGIN,
      window.innerWidth - width - TABS_POPOVER_VIEWPORT_MARGIN
    );
    const maxTop = Math.max(
      TABS_POPOVER_VIEWPORT_MARGIN,
      window.innerHeight - height - TABS_POPOVER_VIEWPORT_MARGIN
    );

    const clampedLeft = Math.max(
      TABS_POPOVER_VIEWPORT_MARGIN,
      Math.min(preferredLeft, maxLeft)
    );
    const clampedTop = Math.max(
      TABS_POPOVER_VIEWPORT_MARGIN,
      Math.min(preferredTop, maxTop)
    );

    setTabsPopoverPos((prev) =>
      prev.left === clampedLeft && prev.top === clampedTop
        ? prev
        : { left: clampedLeft, top: clampedTop }
    );
  }, [tabsPopoverOpen, filteredPopoverTabs.length]);

  useEffect(() => {
    if (!tabsPopoverOpen || typeof window === 'undefined') return;

    const handleOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (tabsPopoverRef.current?.contains(target)) return;
      if (tabsListBtnRef.current?.contains(target)) return;
      setTabsPopoverOpen(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setTabsPopoverOpen(false);
        tabsListBtnRef.current?.focus?.();
      }
    };

    const handleBlur = () => {
      setTabsPopoverOpen(false);
    };

    const handleResize = () => {
      setTabsPopoverOpen(false);
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('resize', handleResize);
    };
  }, [tabsPopoverOpen]);

  const handleTabPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    path: string
  ) => {
    if (e.button !== 0) return;
    const target = e.target;
    const targetEl =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    if (targetEl?.closest('.beread-inline-tab-close, .beread-inline-tab-pin-btn')) {
      return;
    }

    dragCleanupRef.current?.();

    const session = {
      dragPath: path,
      startX: e.clientX,
      active: false,
      overPath: null as string | null,
      placeAfter: false,
    };
    dragSessionRef.current = session;

    const VERTICAL_PROXIMITY_PX = 48;

    const snapshotTabRects = () => {
      const strip = tabsStripRef.current;
      if (!strip) {
        return {
          stripRect: null as DOMRect | null,
          items: [] as Array<{
            path: string;
            left: number;
            right: number;
            width: number;
            midX: number;
          }>,
        };
      }
      const rawStripRect = strip.getBoundingClientRect();
      const hasStripBounds = rawStripRect.width > 0 && rawStripRect.height > 0;
      const tabEls = Array.from(
        strip.querySelectorAll<HTMLElement>('.beread-inline-tab[data-tab-path]')
      );
      const items = tabEls
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const clippedLeft = hasStripBounds
            ? Math.max(rect.left, rawStripRect.left)
            : rect.left;
          const clippedRight = hasStripBounds
            ? Math.min(rect.right, rawStripRect.right)
            : rect.right;
          const clippedWidth = clippedRight - clippedLeft;
          return {
            path: el.dataset.tabPath ?? '',
            left: clippedLeft,
            right: clippedRight,
            width: clippedWidth,
            midX: clippedLeft + clippedWidth / 2,
          };
        })
        .filter((item) => Boolean(item.path) && item.width > 0);
      return {
        stripRect: hasStripBounds ? rawStripRect : null,
        items,
      };
    };

    const { stripRect, items: measured } = snapshotTabRects();
    let moveRafId: number | null = null;
    let pendingMoveEvent: PointerEvent | null = null;

    const resolveDropTarget = (
      moveEvent: PointerEvent
    ): { overPath: string | null; placeAfter: boolean } => {
      if (
        stripRect &&
        (moveEvent.clientY < stripRect.top - VERTICAL_PROXIMITY_PX ||
          moveEvent.clientY > stripRect.bottom + VERTICAL_PROXIMITY_PX)
      ) {
        return { overPath: null, placeAfter: false };
      }

      const dragIsPinned = pinnedSetRef.current.has(session.dragPath);

      if (measured.length > 0) {
        const directHit = measured.find(
          (item) =>
            moveEvent.clientX >= item.left &&
            moveEvent.clientX <= item.right
        );
        if (directHit) {
          if (
            directHit.path === session.dragPath ||
            pinnedSetRef.current.has(directHit.path) !== dragIsPinned
          ) {
            return { overPath: null, placeAfter: false };
          }
          return {
            overPath: directHit.path,
            placeAfter: moveEvent.clientX >= directHit.midX,
          };
        }

        let closest: (typeof measured)[number] | null = null;
        let closestDist = Infinity;
        for (const item of measured) {
          if (pinnedSetRef.current.has(item.path) !== dragIsPinned) continue;
          const dist =
            moveEvent.clientX < item.left
              ? item.left - moveEvent.clientX
              : moveEvent.clientX > item.right
                ? moveEvent.clientX - item.right
                : 0;
          if (dist < closestDist) {
            closestDist = dist;
            closest = item;
          }
        }
        if (closest && closest.path !== session.dragPath) {
          return {
            overPath: closest.path,
            placeAfter: moveEvent.clientX >= closest.midX,
          };
        }
        return { overPath: null, placeAfter: false };
      }

      const evTarget = moveEvent.target;
      const evEl =
        evTarget instanceof Element
          ? evTarget
          : evTarget instanceof Node
            ? evTarget.parentElement
            : null;
      const hitTab = evEl?.closest<HTMLElement>('.beread-inline-tab[data-tab-path]');
      const overPath = hitTab?.dataset.tabPath ?? null;
      if (
        !overPath ||
        overPath === session.dragPath ||
        pinnedSetRef.current.has(overPath) !== dragIsPinned
      ) {
        return { overPath: null, placeAfter: false };
      }
      return {
        overPath,
        placeAfter: moveEvent.clientX >= session.startX,
      };
    };

    const flushPendingMove = () => {
      moveRafId = null;
      const moveEvent = pendingMoveEvent;
      pendingMoveEvent = null;
      const current = dragSessionRef.current;
      if (!current || !current.active || !moveEvent) return;
      const resolved = resolveDropTarget(moveEvent);
      current.overPath = resolved.overPath;
      current.placeAfter = resolved.placeAfter;
      setTabDrag((prev) =>
        prev &&
        prev.dragPath === current.dragPath &&
        prev.overPath === resolved.overPath &&
        prev.placeAfter === resolved.placeAfter
          ? prev
          : {
              dragPath: current.dragPath,
              overPath: resolved.overPath,
              placeAfter: resolved.placeAfter,
            }
      );
    };

    const cleanup = () => {
      if (moveRafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(moveRafId);
      }
      moveRafId = null;
      pendingMoveEvent = null;
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleWindowBlur);
      dragSessionRef.current = null;
      dragCleanupRef.current = null;
      setTabDrag(null);
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (dragSessionRef.current?.active && ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        cleanup();
      }
    };

    const handleWindowBlur = () => {
      cleanup();
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const current = dragSessionRef.current;
      if (!current) return;
      if (!current.active) {
        if (Math.abs(moveEvent.clientX - current.startX) < 5) return;
        current.active = true;
      }
      pendingMoveEvent = moveEvent;
      if (moveRafId === null) {
        if (typeof window.requestAnimationFrame === 'function') {
          moveRafId = window.requestAnimationFrame(flushPendingMove);
        } else {
          flushPendingMove();
        }
      }
    };

    const handlePointerUp = () => {
      if (moveRafId !== null) {
        if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(moveRafId);
        }
        flushPendingMove();
      }
      const current = dragSessionRef.current;
      if (current?.active) {
        suppressNextTabClickRef.current = true;
        window.setTimeout(() => {
          suppressNextTabClickRef.current = false;
        }, 0);
        if (current.overPath && current.overPath !== current.dragPath) {
          const reorder =
            onReorderTabsRef.current ?? useVaultStore.getState().reorderTabs;
          reorder(current.dragPath, current.overPath, current.placeAfter);
        }
      }
      cleanup();
    };

    const handlePointerCancel = () => {
      cleanup();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleWindowBlur);
  };

  useEffect(() => {
    if (!showInlineTabs || !isContextMenuOpen) return;
    const strip = tabsStripRef.current;
    if (!strip) return;
    const handleScroll = () => {
      setContextMenu(null);
    };
    strip.addEventListener('scroll', handleScroll, { passive: true });
    return () => strip.removeEventListener('scroll', handleScroll);
  }, [showInlineTabs, isContextMenuOpen]);

  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!contextMenu) return [];
    if (contextMenu.kind === 'more') {
      const items: ContextMenuItem[] = [
        {
          id: 'quick-switcher',
          label: '快速打开文档…',
          icon: <SearchIcon size={15} />,
          shortcut: '⌘P',
          onSelect: () => {
            onOpenQuickSwitcher();
          },
        },
      ];
      if (onToggleFocusMode) {
        items.push({
          id: 'toggle-focus-mode',
          label: focusMode ? '退出专注模式' : '专注模式',
          icon: <FocusModeIcon size={15} />,
          shortcut: '⌘⇧↩',
          onSelect: () => {
            onToggleFocusMode();
          },
        });
      }
      items.push(
        { type: 'divider', id: 'div-more-export' },
        {
          id: 'copy-rich-text',
          label: '复制为富文本',
          icon: <CopyRichTextIcon size={15} />,
          shortcut: '⌘⇧C',
          disabled: !activeFilePath,
          onSelect: () => {
            onCopyRichText?.();
          },
        },
        {
          id: 'export-html',
          label: '导出 HTML…',
          icon: <ExportHtmlIcon size={15} />,
          disabled: !activeFilePath,
          onSelect: () => {
            onExportHtml?.();
          },
        },
        {
          id: 'export-pdf',
          label: '导出 PDF…',
          icon: <ExportPdfIcon size={15} />,
          disabled: !activeFilePath,
          onSelect: () => {
            onExportPdf?.();
          },
        },
        { type: 'divider', id: 'div-more-settings' },
        {
          id: 'open-settings',
          label: hasUpdateAvailable ? '设置（发现新版本）…' : '设置…',
          icon: <SettingsGearIcon size={15} />,
          shortcut: '⌘,',
          onSelect: () => {
            onOpenSettings();
          },
        }
      );
      return items;
    }

    const targetPath = contextMenu.path;
    const isPinned = pinnedSet.has(targetPath);
    return [
      {
        id: 'copy-relative-path',
        label: '复制相对路径',
        icon: <CopyIcon size={14} />,
        onSelect: () => {
          onCopyPath?.(targetPath, 'relative');
        },
      },
      {
        id: 'copy-absolute-path',
        label: '复制绝对路径',
        icon: <CopyIcon size={14} />,
        onSelect: () => {
          onCopyPath?.(targetPath, 'absolute');
        },
      },
      {
        id: 'reveal-in-finder',
        label: '在 Finder 中显示',
        icon: <OpenFolderIcon size={14} />,
        onSelect: () => {
          onRevealInFinder?.(targetPath);
        },
      },
      { type: 'divider', id: 'divider-tab-actions' },
      {
        id: 'toggle-pin-tab',
        label: isPinned ? '取消固定' : '固定页签',
        icon: <TabPinIcon size={14} />,
        onSelect: () => {
          onTogglePinTab?.(targetPath);
        },
      },
      {
        id: 'close-tab',
        label: '关闭页签',
        icon: <CloseIcon size={14} />,
        onSelect: () => {
          onCloseTab(targetPath);
        },
      },
      {
        id: 'close-other-tabs',
        label: '关闭其他页签',
        disabled: openTabs.length <= 1,
        onSelect: () => {
          onCloseOtherTabs?.(targetPath);
        },
      },
    ];
  }, [
    activeFilePath,
    contextMenu,
    focusMode,
    hasUpdateAvailable,
    onCloseOtherTabs,
    onCloseTab,
    onCopyPath,
    onCopyRichText,
    onExportHtml,
    onExportPdf,
    onOpenQuickSwitcher,
    onOpenSettings,
    onRevealInFinder,
    onToggleFocusMode,
    onTogglePinTab,
    openTabs.length,
    pinnedSet,
  ]);

  useEffect(() => {
    if (!showInlineTabs) return;
    const strip = tabsStripRef.current;
    if (!strip) return;
    const handleWheel = (e: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        strip.scrollLeft += e.deltaY;
        updateScrollOverflow();
      }
    };
    strip.addEventListener('wheel', handleWheel, { passive: false });
    return () => strip.removeEventListener('wheel', handleWheel);
  }, [showInlineTabs, updateScrollOverflow]);

  useEffect(() => {
    if (!showInlineTabs) return;
    activeTabRef.current?.scrollIntoView?.({
      behavior: 'smooth',
      block: 'nearest',
      inline: 'nearest',
    });
    updateScrollOverflow();
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const rafId = window.requestAnimationFrame(updateScrollOverflow);
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [activeFilePath, showInlineTabs, openTabs.length, updateScrollOverflow]);

  const headerClass = [
    'beread-topbar',
    scrolled ? 'is-scrolled' : '',
    hidden ? 'is-hidden' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const popoverStyle = {
    top: `${tabsPopoverPos.top}px`,
    left: `${tabsPopoverPos.left}px`,
  } as React.CSSProperties;

  return (
    <>
      <header
        className={headerClass}
        data-single-tab={isSingleTab ? 'true' : 'false'}
        data-tauri-drag-region
        onMouseEnter={() => onHoverChange?.(true)}
        onMouseLeave={() => onHoverChange?.(false)}
      >
        <div
          className="beread-topbar-left"
          data-tauri-drag-region={showInlineTabs ? undefined : true}
        >
          <div className="beread-topbar-clearance" data-tauri-drag-region />

          <button
            type="button"
            className="beread-topbar-expand-btn"
            onClick={onToggleLeftSidebar}
            title="展开侧栏 (⌘\)"
            aria-label="展开侧栏"
            tabIndex={leftSidebarOpen ? -1 : 0}
          >
            <SidebarToggleIcon size={16} />
          </button>

          {showInlineTabs && (
            <div
              className="beread-inline-tabs-wrap"
              data-single-tab={isSingleTab ? 'true' : 'false'}
              data-can-scroll-left={scrollState.canScrollLeft ? 'true' : 'false'}
              data-can-scroll-right={scrollState.canScrollRight ? 'true' : 'false'}
            >
              <div
                ref={tabsStripRef}
                className="beread-inline-tabs-strip"
                role="tablist"
                aria-label="已打开文档"
              >
                {orderedTabs.list.map((path) => {
                  const isActive = path === activeFilePath;
                  const isPinned = pinnedSet.has(path);
                  const relPathTooltip = getRelativeTabPath(path, normalizedVault);
                  const basename = path.split('/').filter(Boolean).pop() ?? 'Untitled';
                  const label = displayFileName(basename);
                  const isDragging = tabDrag?.dragPath === path;
                  const isDropBefore =
                    tabDrag?.overPath === path && !tabDrag.placeAfter;
                  const isDropAfter =
                    tabDrag?.overPath === path && tabDrag.placeAfter;
                  const tabClassName = [
                    'beread-inline-tab',
                    isActive ? 'is-active' : '',
                    isPinned ? 'is-pinned' : '',
                    isDragging ? 'is-dragging' : '',
                    isDropBefore ? 'is-drop-before' : '',
                    isDropAfter ? 'is-drop-after' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  return (
                    <React.Fragment key={path}>
                      {path === firstUnpinnedPath && (
                        <span
                          className="beread-inline-tabs-group-sep"
                          aria-hidden="true"
                        />
                      )}
                      <div
                        ref={isActive ? activeTabRef : undefined}
                        data-tab-path={path}
                        role="tab"
                        tabIndex={path === effectiveRovingTabPath ? 0 : -1}
                        aria-selected={isActive}
                        className={tabClassName}
                        title={relPathTooltip}
                        onPointerDown={(e) => handleTabPointerDown(e, path)}
                        onClick={() => {
                          if (suppressNextTabClickRef.current) {
                            suppressNextTabClickRef.current = false;
                            return;
                          }
                          if (!isActive) onSelectTab(path);
                        }}
                        onDoubleClick={(e) => {
                          const target = e.target;
                          const targetEl =
                            target instanceof Element
                              ? target
                              : target instanceof Node
                                ? target.parentElement
                                : null;
                          if (
                            targetEl?.closest(
                              '.beread-inline-tab-close, .beread-inline-tab-pin-btn'
                            )
                          ) {
                            return;
                          }
                          onTogglePinTab?.(path);
                        }}
                        onMouseDown={(e) => {
                          if (e.button === 1) e.preventDefault();
                        }}
                        onAuxClick={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            onCloseTab(path);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (
                            e.nativeEvent.isComposing ||
                            e.keyCode === 229 ||
                            e.nativeEvent.keyCode === 229
                          ) {
                            return;
                          }
                          const targetEl = e.target as HTMLElement | null;
                          if (e.key === 'Enter' || e.key === ' ') {
                            if (
                              targetEl?.closest(
                                '.beread-inline-tab-close, .beread-inline-tab-pin-btn'
                              )
                            ) {
                              return;
                            }
                            e.preventDefault();
                            if (!isActive) onSelectTab(path);
                            return;
                          }
                          if (
                            e.key === 'ArrowRight' ||
                            e.key === 'ArrowLeft' ||
                            e.key === 'Home' ||
                            e.key === 'End'
                          ) {
                            const strip = tabsStripRef.current;
                            if (!strip) return;
                            const tabEls = Array.from(
                              strip.querySelectorAll<HTMLElement>(
                                '.beread-inline-tab[role="tab"]'
                              )
                            );
                            if (tabEls.length <= 1) return;
                            const currentIdx = tabEls.indexOf(e.currentTarget);
                            if (currentIdx === -1) return;
                            e.preventDefault();
                            const nextIdx =
                              e.key === 'ArrowRight'
                                ? (currentIdx + 1) % tabEls.length
                                : e.key === 'ArrowLeft'
                                  ? (currentIdx - 1 + tabEls.length) % tabEls.length
                                  : e.key === 'Home'
                                    ? 0
                                    : tabEls.length - 1;
                            const nextTab = tabEls[nextIdx];
                            const nextPath = nextTab?.dataset.tabPath;
                            if (nextTab && nextPath) {
                              setRovingTabPath(nextPath);
                              nextTab.focus();
                              nextTab.scrollIntoView?.({
                                block: 'nearest',
                                inline: 'nearest',
                              });
                            }
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setTabsPopoverOpen(false);
                          setContextMenu({
                            kind: 'tab',
                            path,
                            x: e.clientX,
                            y: e.clientY,
                          });
                        }}
                      >
                        {isPinned ? (
                          <>
                            <button
                              type="button"
                              className="beread-inline-tab-pin-btn"
                              aria-label={`取消固定 ${label}`}
                              title="取消固定页签"
                              onClick={(e) => {
                                e.stopPropagation();
                                onTogglePinTab?.(path);
                              }}
                            >
                              <TabPinIcon size={11} />
                            </button>
                            <span className="beread-inline-tab-title">{label}</span>
                          </>
                        ) : (
                          <>
                            <span className="beread-inline-tab-title">{label}</span>
                            <button
                              type="button"
                              className="beread-inline-tab-close"
                              aria-label={`关闭 ${label}`}
                              title="关闭页签"
                              onClick={(e) => {
                                e.stopPropagation();
                                onCloseTab(path);
                              }}
                            >
                              <CloseIcon size={11} />
                            </button>
                          </>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
              </div>

              <div className="beread-inline-tabs-actions">
                <button
                  type="button"
                  className="beread-inline-add-btn"
                  onClick={() => (onOpenNewTab ?? onOpenQuickSwitcher)()}
                  title="在新标签页打开文档 (⌘T)"
                  aria-label="在新标签页打开文档"
                >
                  <TabPlusIcon size={13} />
                </button>
              </div>
            </div>
          )}

          <div
            className="beread-topbar-drag-spacer"
            data-tauri-drag-region
            aria-hidden="true"
          />
        </div>

        <div className="beread-topbar-right">
          {showInlineTabs && (
            <>
              <button
                type="button"
                ref={tabsListBtnRef}
                className={`beread-inline-tabs-list-btn${tabsPopoverOpen ? ' is-active' : ''}`}
                onClick={() => {
                  setContextMenu(null);
                  setTabsPopoverOpen((prev) => !prev);
                }}
                title="所有已打开页签"
                aria-label="所有已打开页签"
                aria-haspopup="dialog"
                aria-expanded={tabsPopoverOpen}
              >
                <TabsOverviewIcon size={15} />
                {openTabs.length > 1 && (
                  <span className="beread-inline-tabs-count">{openTabs.length}</span>
                )}
              </button>
              <span className="beread-topbar-tabs-divider" aria-hidden="true" />
            </>
          )}
          <div
            className="beread-mode-segmented"
            role="radiogroup"
            aria-label="视图模式"
            data-active-mode={viewMode}
          >
            <button
              type="button"
              role="radio"
              aria-checked={isReadActive}
              aria-label="阅读模式"
              className={`beread-mode-seg-btn${isReadActive ? ' is-active' : ''}`}
              title="阅读模式 · ⌘1"
              onClick={() => onSelectViewMode('read')}
            >
              <BookReadIcon size={13.5} />
              <span className="beread-mode-seg-label">阅读</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={isEditActive}
              aria-label="可视化编辑"
              className={`beread-mode-seg-btn${isEditActive ? ' is-active' : ''}`}
              title="可视化编辑 · ⌘2"
              onClick={() => onSelectViewMode('edit')}
            >
              <VisualEditIcon size={13.5} />
              <span className="beread-mode-seg-label">编辑</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={isSourceActive}
              aria-label="源码模式"
              className={`beread-mode-seg-btn${isSourceActive ? ' is-active' : ''}`}
              title="源码模式 · ⌘3"
              onClick={() => onSelectViewMode('source')}
            >
              <SourceCodeIcon size={13.5} />
              <span className="beread-mode-seg-label">源码</span>
            </button>
          </div>

          <button
            type="button"
            ref={moreBtnRef}
            className={`beread-topbar-icon-btn beread-topbar-more-btn${contextMenu?.kind === 'more' ? ' is-active' : ''}`}
            onClick={(e) => {
              setTabsPopoverOpen(false);
              if (contextMenu?.kind === 'more') {
                setContextMenu(null);
                return;
              }
              const rect = e.currentTarget.getBoundingClientRect();
              setContextMenu({
                kind: 'more',
                x: rect.right,
                y: rect.bottom + 6,
              });
            }}
            data-tooltip={hasUpdateAvailable ? '更多 · 发现新版本' : '更多操作'}
            aria-label={hasUpdateAvailable ? '更多操作（发现新版本）' : '更多操作'}
            aria-haspopup="menu"
            aria-expanded={contextMenu?.kind === 'more'}
          >
            <MoreHorizontalIcon size={16} />
            {hasUpdateAvailable && (
              <span className="beread-topbar-update-dot" aria-hidden="true" />
            )}
          </button>
        </div>

        {!leftSidebarOpen && isVaultSwitcherOpen && (
          <VaultSwitcherPopover anchor="topbar" triggerRef={topVaultTriggerRef} />
        )}
      </header>

      {tabsPopoverOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tabsPopoverRef}
            className="beread-popover-surface beread-tabs-popover"
            role="dialog"
            aria-label="所有已打开页签"
            style={popoverStyle}
            onKeyDown={(e) => {
              if (
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                e.nativeEvent.keyCode === 229
              ) {
                return;
              }
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (filteredPopoverTabs.length > 0) {
                  setPopoverActiveIdx((prev) => (prev + 1) % filteredPopoverTabs.length);
                }
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (filteredPopoverTabs.length > 0) {
                  setPopoverActiveIdx(
                    (prev) =>
                      (prev - 1 + filteredPopoverTabs.length) % filteredPopoverTabs.length
                  );
                }
              } else if (e.key === 'Enter') {
                const chosen = filteredPopoverTabs[popoverActiveIdx];
                if (chosen) {
                  e.preventDefault();
                  if (!chosen.isActive) {
                    onSelectTab(chosen.path);
                  }
                  setTabsPopoverOpen(false);
                }
              }
            }}
          >
            <div className="beread-tabs-popover-head">
              <SearchIcon size={14} className="beread-tabs-popover-search-icon" />
              <input
                ref={tabsSearchInputRef}
                type="text"
                className="beread-tabs-popover-search"
                value={tabsSearchQuery}
                onChange={(e) => {
                  setTabsSearchQuery(e.target.value);
                  setPopoverActiveIdx(0);
                }}
                placeholder="搜索已打开页签…"
                aria-label="搜索已打开页签"
              />
              <span className="beread-tabs-popover-meta">
                {tabsSearchQuery.trim()
                  ? `${filteredPopoverTabs.length}/${orderedTabs.list.length}`
                  : `${orderedTabs.list.length}`}
              </span>
            </div>

            {filteredPopoverTabs.length === 0 ? (
              <div className="beread-tabs-popover-empty">未找到匹配的已打开页签</div>
            ) : (
              <div
                className="beread-tabs-popover-list"
                role="listbox"
                aria-label="已打开页签列表"
              >
                {filteredPopoverTabs.map((entry, idx) => {
                  const isHighlighted = idx === popoverActiveIdx;
                  const itemClassName = [
                    'beread-tabs-popover-item',
                    entry.isActive ? 'is-active' : '',
                    isHighlighted ? 'is-highlighted' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <div
                      key={entry.path}
                      role="option"
                      aria-selected={entry.isActive}
                      data-tab-path={entry.path}
                      className={itemClassName}
                      onMouseEnter={() => setPopoverActiveIdx(idx)}
                      onClick={() => {
                        if (!entry.isActive) {
                          onSelectTab(entry.path);
                        }
                        setTabsPopoverOpen(false);
                      }}
                    >
                      <span className="beread-tabs-popover-dot" aria-hidden="true" />
                      <span className="beread-tabs-popover-text">
                        <span className="beread-tabs-popover-title">
                          {entry.isPinned && (
                            <span
                              className="beread-tabs-popover-pin"
                              title="已固定"
                              aria-label="已固定"
                            >
                              <TabPinIcon size={11} />
                            </span>
                          )}
                          <span className="beread-tabs-popover-title-text">
                            {entry.label}
                          </span>
                        </span>
                        <span className="beread-tabs-popover-folder">
                          {entry.parentFolder}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="beread-tabs-popover-close"
                        aria-label={`关闭 ${entry.label}`}
                        title="关闭页签"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseTab(entry.path);
                        }}
                      >
                        <CloseIcon size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>,
          document.body
        )}

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenuItems}
          onClose={() => setContextMenu(null)}
          ariaLabel={contextMenu.kind === 'more' ? '更多操作菜单' : '文档操作菜单'}
          triggerRef={contextMenu.kind === 'more' ? moreBtnRef : undefined}
        />
      )}
    </>
  );
};

export const TopBar = React.memo(TopBarComponent);
TopBar.displayName = 'TopBar';
