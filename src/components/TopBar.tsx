import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n, t } from '../i18n';
import { useVaultStore } from '../stores/vaultStore';
import type { CustomizableShortcutId, ViewMode } from '../types';
import { displayFileName } from '../utils/fileName';
import {
  isComposingKeyboardEvent,
  useOverlayDismiss,
  useOverlayPosition,
} from '../utils/overlayUtils';
import {
  formatShortcutForDisplay,
  formatShortcutTooltip,
  resolveShortcut,
} from '../utils/shortcuts';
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
  PinIcon,
  PlusSmallIcon,
  SearchIcon,
  SettingsGearIcon,
  SidebarToggleIcon,
  SourceCodeIcon,
  TabsOverviewIcon,
  VisualEditIcon,
} from './ChromeIcons';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { VaultSwitcherPopover } from './VaultSwitcherPopover';

type TopBarContextMenuState =
  | { kind: 'tab'; path: string; x: number; y: number }
  | { kind: 'more'; x: number; y: number };

interface TabDragVisualState {
  dragPath: string;
  overPath: string | null;
  placeAfter: boolean;
}

interface TabsScrollState {
  canScrollLeft: boolean;
  canScrollRight: boolean;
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
const TAB_ACTION_SELECTOR = '.beread-inline-tab-close, .beread-inline-tab-pin-btn';

const VIEW_MODE_BUTTONS: ReadonlyArray<{
  mode: 'read' | 'edit' | 'source';
  shortcutId: CustomizableShortcutId;
  ariaLabelZh: string;
  ariaLabelEn: string;
  shortLabelZh: string;
  shortLabelEn: string;
  Icon: React.FC<{ size?: number }>;
}> = [
  {
    mode: 'read',
    shortcutId: 'viewModeRead',
    ariaLabelZh: '阅读模式',
    ariaLabelEn: 'Read Mode',
    shortLabelZh: '阅读',
    shortLabelEn: 'Read',
    Icon: BookReadIcon,
  },
  {
    mode: 'edit',
    shortcutId: 'viewModeEdit',
    ariaLabelZh: '可视化编辑',
    ariaLabelEn: 'Live Preview',
    shortLabelZh: '编辑',
    shortLabelEn: 'Edit',
    Icon: VisualEditIcon,
  },
  {
    mode: 'source',
    shortcutId: 'viewModeSource',
    ariaLabelZh: '源码模式',
    ariaLabelEn: 'Source Mode',
    shortLabelZh: '源码',
    shortLabelEn: 'Source',
    Icon: SourceCodeIcon,
  },
];

function toElement(target: EventTarget | null): Element | null {
  return target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
}

function isTabActionTarget(target: EventTarget | null): boolean {
  return Boolean(toElement(target)?.closest(TAB_ACTION_SELECTOR));
}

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
    return parts.length <= 1 ? vaultName || '/' : parts.slice(0, -1).join('/');
  }
  const normalized = path.replace(/\/+$/, '');
  const lastSlash = normalized.lastIndexOf('/');
  const parentDir = lastSlash > 0 ? normalized.slice(0, lastSlash) : '/';
  return t('临时工作区 · {dir}', 'Scratch Workspace · {dir}', {
    dir: condenseHomePath(parentDir),
  });
}

interface TopBarProps {
  vaultPath: string;
  vaultName: string;
  activeFilePath: string | null;
  openTabs: string[];
  pinnedTabs: string[];
  leftSidebarOpen: boolean;
  viewMode: ViewMode;
  hidden: boolean;
  scrolled: boolean;
  isVaultSwitcherOpen: boolean;
  settingsOpen?: boolean;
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
  settingsOpen = false,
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
  const { t, resolvedLocale } = useI18n();
  const normalizedVault = vaultPath ? vaultPath.replace(/\/+$/, '') : '';
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);

  const toggleLeftSidebarBinding = resolveShortcut('toggleLeftSidebar', shortcutOverrides);
  const newTabBinding = resolveShortcut('newTab', shortcutOverrides);
  const viewModeBindings: Record<'read' | 'edit' | 'source', string | null> = {
    read: resolveShortcut('viewModeRead', shortcutOverrides),
    edit: resolveShortcut('viewModeEdit', shortcutOverrides),
    source: resolveShortcut('viewModeSource', shortcutOverrides),
  };
  const quickSwitcherBinding = resolveShortcut('quickSwitcher', shortcutOverrides);
  const toggleFocusModeBinding = resolveShortcut('toggleFocusMode', shortcutOverrides);
  const copyRichTextBinding = resolveShortcut('copyRichText', shortcutOverrides);
  const exportPdfBinding = resolveShortcut('exportPdf', shortcutOverrides);
  const toggleSettingsBinding = resolveShortcut('toggleSettings', shortcutOverrides);

  const showInlineTabs = openTabs.length >= 1;
  const isSingleTab = openTabs.length === 1;
  const pinnedSet = useMemo(() => new Set(pinnedTabs), [pinnedTabs]);

  const tabsStripRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLDivElement>(null);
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
  });

  const [tabsPopoverOpen, setTabsPopoverOpen] = useState(false);
  const [tabsSearchQuery, setTabsSearchQuery] = useState('');
  const [popoverActiveIdx, setPopoverActiveIdx] = useState(0);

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

  useEffect(() => {
    if (!settingsOpen) return;
    setTabsPopoverOpen(false);
    setContextMenu(null);
  }, [settingsOpen]);

  const onContextMenuOpenChangeRef = useRef(onContextMenuOpenChange);
  onContextMenuOpenChangeRef.current = onContextMenuOpenChange;
  const onReorderTabsRef = useRef(onReorderTabs);
  onReorderTabsRef.current = onReorderTabs;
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

  const resetScrollState = useCallback(() => {
    setScrollState((prev) =>
      !prev.canScrollLeft && !prev.canScrollRight
        ? prev
        : { canScrollLeft: false, canScrollRight: false }
    );
  }, []);

  const updateScrollOverflow = useCallback(() => {
    const strip = tabsStripRef.current;
    if (!strip) {
      resetScrollState();
      return;
    }
    const maxScroll = strip.scrollWidth - strip.clientWidth;
    const canScrollLeft = strip.scrollLeft > SCROLL_EPSILON_PX;
    const canScrollRight =
      maxScroll > SCROLL_EPSILON_PX && strip.scrollLeft < maxScroll - SCROLL_EPSILON_PX;
    setScrollState((prev) =>
      prev.canScrollLeft === canScrollLeft && prev.canScrollRight === canScrollRight
        ? prev
        : { canScrollLeft, canScrollRight }
    );
  }, [resetScrollState]);

  useEffect(() => {
    if (!showInlineTabs) {
      resetScrollState();
      return;
    }
    const strip = tabsStripRef.current;
    if (!strip) return;

    updateScrollOverflow();
    strip.addEventListener('scroll', updateScrollOverflow, { passive: true });
    window.addEventListener('resize', updateScrollOverflow);

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateScrollOverflow) : null;
    observer?.observe(strip);

    const rafId =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(updateScrollOverflow)
        : null;

    return () => {
      strip.removeEventListener('scroll', updateScrollOverflow);
      window.removeEventListener('resize', updateScrollOverflow);
      observer?.disconnect();
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [showInlineTabs, openTabs, pinnedTabs, leftSidebarOpen, resetScrollState, updateScrollOverflow]);

  const popoverTabEntries = useMemo<PopoverTabEntry[]>(() => {
    if (!tabsPopoverOpen) return [];
    return openTabs.map((path) => {
      const basename = path.split('/').filter(Boolean).pop() ?? t('未命名', 'Untitled');
      return {
        path,
        label: displayFileName(basename),
        parentFolder: getParentFolderDisplay(path, normalizedVault, vaultName),
        relPath: getRelativeTabPath(path, normalizedVault),
        isPinned: pinnedSet.has(path),
        isActive: path === activeFilePath,
      };
    });
  }, [tabsPopoverOpen, openTabs, normalizedVault, vaultName, pinnedSet, activeFilePath, resolvedLocale, t]);

  const filteredPopoverTabs = useMemo(() => {
    if (!tabsPopoverOpen) return [];
    const q = tabsSearchQuery.trim().toLowerCase();
    if (!q) return popoverTabEntries;
    return popoverTabEntries.filter(
      (entry) =>
        entry.label.toLowerCase().includes(q) ||
        entry.parentFolder.toLowerCase().includes(q) ||
        entry.relPath.toLowerCase().includes(q)
    );
  }, [tabsPopoverOpen, popoverTabEntries, tabsSearchQuery]);

  const popoverTabEntriesRef = useRef(popoverTabEntries);
  popoverTabEntriesRef.current = popoverTabEntries;

  useEffect(() => {
    if (!tabsPopoverOpen) return;
    setTabsSearchQuery('');
    const activeIdx = popoverTabEntriesRef.current.findIndex((t) => t.isActive);
    setPopoverActiveIdx(activeIdx >= 0 ? activeIdx : 0);
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(() => tabsSearchInputRef.current?.focus());
      return () => window.cancelAnimationFrame(frame);
    }
    tabsSearchInputRef.current?.focus();
  }, [tabsPopoverOpen]);

  const effectivePopoverActiveIdx =
    filteredPopoverTabs.length === 0
      ? 0
      : Math.min(popoverActiveIdx, filteredPopoverTabs.length - 1);

  const tabsPopoverPos = useOverlayPosition({
    enabled: tabsPopoverOpen,
    containerRef: tabsPopoverRef,
    triggerRef: tabsListBtnRef,
    initial: { x: TABS_POPOVER_VIEWPORT_MARGIN, y: 48 },
    fallbackWidth: TABS_POPOVER_FALLBACK_WIDTH,
    fallbackHeight: TABS_POPOVER_FALLBACK_HEIGHT,
    margin: TABS_POPOVER_VIEWPORT_MARGIN,
    gap: TABS_POPOVER_TRIGGER_GAP,
    align: 'right',
    flipVertical: false,
    repositionKey: filteredPopoverTabs.length,
  });

  useOverlayDismiss({
    enabled: tabsPopoverOpen,
    containerRef: tabsPopoverRef,
    triggerRef: tabsListBtnRef,
    onDismiss: (reason) => {
      setTabsPopoverOpen(false);
      if (reason === 'escape') {
        tabsListBtnRef.current?.focus?.();
      }
    },
    dismissOnOutsidePointerDown: true,
    dismissOnEscape: true,
    escapeCapture: true,
    dismissOnBlur: true,
    dismissOnResize: true,
  });

  const handleTabPointerDown = (e: React.PointerEvent<HTMLDivElement>, path: string) => {
    if (e.button !== 0 || isTabActionTarget(e.target)) return;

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
          items: [] as Array<{ path: string; left: number; right: number; width: number; midX: number }>,
        };
      }
      const rawStripRect = strip.getBoundingClientRect();
      const hasStripBounds = rawStripRect.width > 0 && rawStripRect.height > 0;
      const items = Array.from(
        strip.querySelectorAll<HTMLElement>('.beread-inline-tab[data-tab-path]')
      )
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const left = hasStripBounds ? Math.max(rect.left, rawStripRect.left) : rect.left;
          const right = hasStripBounds ? Math.min(rect.right, rawStripRect.right) : rect.right;
          const width = right - left;
          return { path: el.dataset.tabPath ?? '', left, right, width, midX: left + width / 2 };
        })
        .filter((item) => Boolean(item.path) && item.width > 0);
      return { stripRect: hasStripBounds ? rawStripRect : null, items };
    };

    let dragGeometry: ReturnType<typeof snapshotTabRects> | null = null;
    let moveRafId: number | null = null;
    let pendingMoveEvent: PointerEvent | null = null;

    const resolveDropTarget = (
      moveEvent: PointerEvent
    ): { overPath: string | null; placeAfter: boolean } => {
      const stripRect = dragGeometry?.stripRect ?? null;
      const measured = dragGeometry?.items ?? [];
      if (
        stripRect &&
        (moveEvent.clientY < stripRect.top - VERTICAL_PROXIMITY_PX ||
          moveEvent.clientY > stripRect.bottom + VERTICAL_PROXIMITY_PX)
      ) {
        return { overPath: null, placeAfter: false };
      }

      if (measured.length > 0) {
        const directHit = measured.find(
          (item) => moveEvent.clientX >= item.left && moveEvent.clientX <= item.right
        );
        if (directHit) {
          return directHit.path !== session.dragPath
            ? { overPath: directHit.path, placeAfter: moveEvent.clientX >= directHit.midX }
            : { overPath: null, placeAfter: false };
        }

        let closest: (typeof measured)[number] | null = null;
        let closestDist = Infinity;
        for (const item of measured) {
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
        return closest && closest.path !== session.dragPath
          ? { overPath: closest.path, placeAfter: moveEvent.clientX >= closest.midX }
          : { overPath: null, placeAfter: false };
      }

      const hitTab = toElement(moveEvent.target)?.closest<HTMLElement>(
        '.beread-inline-tab[data-tab-path]'
      );
      const overPath = hitTab?.dataset.tabPath ?? null;
      if (!overPath || overPath === session.dragPath) {
        return { overPath: null, placeAfter: false };
      }
      return { overPath, placeAfter: moveEvent.clientX >= session.startX };
    };

    const flushPendingMove = () => {
      moveRafId = null;
      const moveEvent = pendingMoveEvent;
      pendingMoveEvent = null;
      const current = dragSessionRef.current;
      if (!current?.active || !moveEvent) return;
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
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', cleanup);
      dragSessionRef.current = null;
      dragCleanupRef.current = null;
      setTabDrag(null);
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (isComposingKeyboardEvent(ev)) return;
      if (dragSessionRef.current?.active && ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        cleanup();
      }
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const current = dragSessionRef.current;
      if (!current) return;
      if (!current.active) {
        if (Math.abs(moveEvent.clientX - current.startX) < 5) return;
        current.active = true;
        dragGeometry = snapshotTabRects();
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
          const reorder = onReorderTabsRef.current ?? useVaultStore.getState().reorderTabs;
          reorder(current.dragPath, current.overPath, current.placeAfter);
        }
      }
      cleanup();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', cleanup);
  };

  useEffect(() => {
    if (!showInlineTabs || !isContextMenuOpen) return;
    const strip = tabsStripRef.current;
    if (!strip) return;
    const handleScroll = () => setContextMenu(null);
    strip.addEventListener('scroll', handleScroll, { passive: true });
    return () => strip.removeEventListener('scroll', handleScroll);
  }, [showInlineTabs, isContextMenuOpen]);

  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!contextMenu) return [];
    if (contextMenu.kind === 'more') {
      const items: ContextMenuItem[] = [
        {
          id: 'quick-switcher',
          label: t('快速打开文档…', 'Quick Open…'),
          icon: <SearchIcon size={15} />,
          shortcut: quickSwitcherBinding
            ? formatShortcutForDisplay(quickSwitcherBinding)
            : undefined,
          onSelect: () => onOpenQuickSwitcher(),
        },
      ];
      if (onToggleFocusMode) {
        items.push({
          id: 'toggle-focus-mode',
          label: focusMode ? t('退出专注模式', 'Exit Focus Mode') : t('专注模式', 'Focus Mode'),
          icon: <FocusModeIcon size={15} />,
          shortcut: toggleFocusModeBinding
            ? formatShortcutForDisplay(toggleFocusModeBinding, { enterSymbol: true })
            : undefined,
          onSelect: () => onToggleFocusMode(),
        });
      }
      items.push(
        { type: 'divider', id: 'div-more-export' },
        {
          id: 'copy-rich-text',
          label: t('复制为富文本', 'Copy as Rich Text'),
          icon: <CopyRichTextIcon size={15} />,
          shortcut: copyRichTextBinding
            ? formatShortcutForDisplay(copyRichTextBinding)
            : undefined,
          disabled: !activeFilePath,
          onSelect: () => onCopyRichText?.(),
        },
        {
          id: 'export-html',
          label: t('导出 HTML…', 'Export HTML…'),
          icon: <ExportHtmlIcon size={15} />,
          disabled: !activeFilePath,
          onSelect: () => onExportHtml?.(),
        },
        {
          id: 'export-pdf',
          label: t('导出 PDF…', 'Export PDF…'),
          icon: <ExportPdfIcon size={15} />,
          shortcut: exportPdfBinding
            ? formatShortcutForDisplay(exportPdfBinding)
            : undefined,
          disabled: !activeFilePath,
          onSelect: () => onExportPdf?.(),
        },
        { type: 'divider', id: 'div-more-settings' },
        {
          id: 'open-settings',
          label: hasUpdateAvailable
            ? t('设置（发现新版本）…', 'Settings (Update Available)…')
            : t('设置…', 'Settings…'),
          icon: <SettingsGearIcon size={15} />,
          shortcut: toggleSettingsBinding
            ? formatShortcutForDisplay(toggleSettingsBinding)
            : undefined,
          onSelect: () => onOpenSettings(),
        }
      );
      return items;
    }

    const targetPath = contextMenu.path;
    const isPinned = pinnedSet.has(targetPath);
    return [
      {
        id: 'copy-relative-path',
        label: t('复制相对路径', 'Copy Relative Path'),
        icon: <CopyIcon size={14} />,
        onSelect: () => onCopyPath?.(targetPath, 'relative'),
      },
      {
        id: 'copy-absolute-path',
        label: t('复制绝对路径', 'Copy Absolute Path'),
        icon: <CopyIcon size={14} />,
        onSelect: () => onCopyPath?.(targetPath, 'absolute'),
      },
      {
        id: 'reveal-in-finder',
        label: t('在 Finder 中显示', 'Reveal in Finder'),
        icon: <OpenFolderIcon size={14} />,
        onSelect: () => onRevealInFinder?.(targetPath),
      },
      { type: 'divider', id: 'divider-tab-actions' },
      {
        id: 'toggle-pin-tab',
        label: isPinned ? t('取消固定', 'Unpin Tab') : t('固定页签', 'Pin Tab'),
        icon: <PinIcon size={14} />,
        onSelect: () => onTogglePinTab?.(targetPath),
      },
      {
        id: 'close-tab',
        label: t('关闭页签', 'Close Tab'),
        icon: <CloseIcon size={14} />,
        onSelect: () => onCloseTab(targetPath),
      },
      {
        id: 'close-other-tabs',
        label: t('关闭其他页签', 'Close Other Tabs'),
        disabled: openTabs.length <= 1,
        onSelect: () => onCloseOtherTabs?.(targetPath),
      },
    ];
  }, [
    activeFilePath,
    contextMenu,
    copyRichTextBinding,
    exportPdfBinding,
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
    quickSwitcherBinding,
    resolvedLocale,
    t,
    toggleFocusModeBinding,
    toggleSettingsBinding,
  ]);

  useEffect(() => {
    if (!showInlineTabs) return;
    const strip = tabsStripRef.current;
    if (!strip) return;
    const handleWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (strip.scrollWidth <= strip.clientWidth) return;
      e.preventDefault();
      strip.scrollLeft += e.deltaY;
      updateScrollOverflow();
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
    top: `${tabsPopoverPos.y}px`,
    left: `${tabsPopoverPos.x}px`,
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
          data-tauri-drag-region
        >
          <div className="beread-topbar-clearance" data-tauri-drag-region />

          <button
            type="button"
            className="beread-topbar-expand-btn"
            onClick={onToggleLeftSidebar}
            title={formatShortcutTooltip(t('展开侧栏', 'Show Sidebar'), toggleLeftSidebarBinding)}
            aria-label={t('展开侧栏', 'Show Sidebar')}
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
              data-tauri-drag-region
            >
              <div
                ref={tabsStripRef}
                className="beread-inline-tabs-strip"
                role="tablist"
                aria-label={t('已打开文档', 'Open Documents')}
                data-tauri-drag-region
              >
                {openTabs.map((path) => {
                  const isActive = path === activeFilePath;
                  const isPinned = pinnedSet.has(path);
                  const relPathTooltip = getRelativeTabPath(path, normalizedVault);
                  const basename = path.split('/').filter(Boolean).pop() ?? t('未命名', 'Untitled');
                  const label = displayFileName(basename);
                  const isDragging = tabDrag?.dragPath === path;
                  const isDropBefore = tabDrag?.overPath === path && !tabDrag.placeAfter;
                  const isDropAfter = tabDrag?.overPath === path && tabDrag.placeAfter;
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
                    <div
                      key={path}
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
                        if (isTabActionTarget(e.target)) return;
                        onTogglePinTab?.(path);
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 1) e.preventDefault();
                      }}
                      onAuxClick={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          if (!isPinned) onCloseTab(path);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (isComposingKeyboardEvent(e)) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          if (isTabActionTarget(e.target)) return;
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
                            strip.querySelectorAll<HTMLElement>('.beread-inline-tab[role="tab"]')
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
                            nextTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
                          }
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setTabsPopoverOpen(false);
                        setContextMenu({ kind: 'tab', path, x: e.clientX, y: e.clientY });
                      }}
                    >
                      <span className="beread-inline-tab-title">{label}</span>
                      {isPinned ? (
                        <button
                          type="button"
                          className="beread-inline-tab-pin-btn"
                          aria-label={t('取消固定 {name}', 'Unpin {name}', { name: label })}
                          title={t('已固定 · 点击取消固定', 'Pinned · Click to Unpin')}
                          onClick={(e) => {
                            e.stopPropagation();
                            onTogglePinTab?.(path);
                          }}
                        >
                          <span className="beread-inline-tab-pin-dot" aria-hidden="true" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="beread-inline-tab-close"
                          aria-label={t('关闭 {name}', 'Close {name}', { name: label })}
                          title={t('关闭页签', 'Close Tab')}
                          onClick={(e) => {
                            e.stopPropagation();
                            onCloseTab(path);
                          }}
                        >
                          <CloseIcon size={11} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="beread-inline-tabs-actions" data-tauri-drag-region>
                <button
                  type="button"
                  className="beread-inline-add-btn"
                  onClick={() => (onOpenNewTab ?? onOpenQuickSwitcher)()}
                  title={formatShortcutTooltip(
                    t('在新标签页打开文档', 'Open Document in New Tab'),
                    newTabBinding
                  )}
                  aria-label={t('在新标签页打开文档', 'Open Document in New Tab')}
                >
                  <PlusSmallIcon size={13} />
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

        <div className="beread-topbar-right" data-tauri-drag-region>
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
                title={t('所有已打开页签', 'All Open Tabs')}
                aria-label={t('所有已打开页签', 'All Open Tabs')}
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
            aria-label={t('视图模式', 'View Mode')}
            data-active-mode={viewMode}
          >
            {VIEW_MODE_BUTTONS.map(({ mode, ariaLabelZh, ariaLabelEn, shortLabelZh, shortLabelEn, Icon }) => {
              const active =
                mode === 'read' ? viewMode === 'read' || viewMode === 'split' : viewMode === mode;
              const ariaLabel = t(ariaLabelZh, ariaLabelEn);
              const shortLabel = t(shortLabelZh, shortLabelEn);
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={ariaLabel}
                  className={`beread-mode-seg-btn${active ? ' is-active' : ''}`}
                  title={formatShortcutTooltip(ariaLabel, viewModeBindings[mode], 'dot')}
                  onClick={() => onSelectViewMode(mode)}
                >
                  <Icon size={13.5} />
                  <span className="beread-mode-seg-label">{shortLabel}</span>
                </button>
              );
            })}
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
              setContextMenu({ kind: 'more', x: rect.right, y: rect.bottom + 6 });
            }}
            data-tooltip={
              hasUpdateAvailable
                ? t('更多 · 发现新版本', 'More · Update Available')
                : t('更多操作', 'More Actions')
            }
            aria-label={
              hasUpdateAvailable
                ? t('更多操作（发现新版本）', 'More Actions (Update Available)')
                : t('更多操作', 'More Actions')
            }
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
          <VaultSwitcherPopover anchor="topbar" />
        )}
      </header>

      {tabsPopoverOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tabsPopoverRef}
            className="beread-popover-surface beread-tabs-popover"
            role="dialog"
            aria-label={t('所有已打开页签', 'All Open Tabs')}
            style={popoverStyle}
            onKeyDown={(e) => {
              if (isComposingKeyboardEvent(e)) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const len = filteredPopoverTabs.length;
                if (len > 0) {
                  const delta = e.key === 'ArrowDown' ? 1 : -1;
                  setPopoverActiveIdx((prev) => (Math.min(prev, len - 1) + delta + len) % len);
                }
              } else if (e.key === 'Enter') {
                const chosen = filteredPopoverTabs[effectivePopoverActiveIdx];
                if (chosen) {
                  e.preventDefault();
                  if (!chosen.isActive) onSelectTab(chosen.path);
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
                placeholder={t('搜索已打开页签…', 'Search open tabs…')}
                aria-label={t('搜索已打开页签', 'Search Open Tabs')}
              />
              <span className="beread-tabs-popover-meta">
                {tabsSearchQuery.trim()
                  ? `${filteredPopoverTabs.length}/${openTabs.length}`
                  : `${openTabs.length}`}
              </span>
            </div>

            {filteredPopoverTabs.length === 0 ? (
              <div className="beread-tabs-popover-empty">
                {t('未找到匹配的已打开页签', 'No matching open tabs')}
              </div>
            ) : (
              <div
                className="beread-tabs-popover-list"
                role="listbox"
                aria-label={t('已打开页签列表', 'Open Tabs List')}
              >
                {filteredPopoverTabs.map((entry, idx) => {
                  const isHighlighted = idx === effectivePopoverActiveIdx;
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
                        if (!entry.isActive) onSelectTab(entry.path);
                        setTabsPopoverOpen(false);
                      }}
                    >
                      <span className="beread-tabs-popover-dot" aria-hidden="true" />
                      <span className="beread-tabs-popover-text">
                        <span className="beread-tabs-popover-title">
                          {entry.isPinned && (
                            <span
                              className="beread-tabs-popover-pin"
                              title={t('已固定', 'Pinned')}
                              aria-label={t('已固定', 'Pinned')}
                            >
                              <span
                                className="beread-tabs-popover-pin-dot"
                                aria-hidden="true"
                              />
                            </span>
                          )}
                          <span className="beread-tabs-popover-title-text">{entry.label}</span>
                        </span>
                        <span className="beread-tabs-popover-folder">{entry.parentFolder}</span>
                      </span>
                      <button
                        type="button"
                        className="beread-tabs-popover-close"
                        aria-label={t('关闭 {name}', 'Close {name}', { name: entry.label })}
                        title={t('关闭页签', 'Close Tab')}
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
          ariaLabel={
            contextMenu.kind === 'more'
              ? t('更多操作菜单', 'More Actions Menu')
              : t('文档操作菜单', 'Tab Actions Menu')
          }
          triggerRef={contextMenu.kind === 'more' ? moreBtnRef : undefined}
        />
      )}
    </>
  );
};

export const TopBar = React.memo(TopBarComponent);
TopBar.displayName = 'TopBar';
