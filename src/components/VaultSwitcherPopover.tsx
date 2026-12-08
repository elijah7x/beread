import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useVaultStore } from '../stores/vaultStore';
import type { GitStatusInfo, VaultSessionSnapshot, VaultSummary } from '../types';
import {
  CloseIcon,
  CloudBadgeIcon,
  PinIcon,
  PlusSmallIcon,
  SearchIcon,
  TivanoFolderIcon,
} from './ChromeIcons';
import '../styles/vaultWorkspace.css';

const EMPTY_STRING_LIST: string[] = [];

const LooseDocumentsIcon: React.FC<{ size?: number; className?: string }> = ({
  size = 16,
  className,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.6}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect
      className="beread-ic-tone beread-ic-tone-subtle"
      fill="currentColor"
      stroke="none"
      fillOpacity={0.14}
      x="4.5"
      y="5.5"
      width="12"
      height="15"
      rx="2.6"
    />
    <path d="M8.5 3.5H16.9C18.34 3.5 19.5 4.66 19.5 6.1V16.5" opacity={0.55} />
    <rect x="4.5" y="5.5" width="12" height="15" rx="2.6" />
    <path className="beread-ic-hier" opacity={0.5} d="M7.8 10.4H13.2" />
    <path className="beread-ic-hier" opacity={0.5} d="M7.8 13.8H11.8" />
  </svg>
);

export interface VaultSwitcherPopoverProps {
  anchor: 'sidebar' | 'topbar';
  triggerRef?: React.RefObject<HTMLElement | null>;
}

interface VaultRowItem {
  path: string;
  name: string;
  condensedPath: string;
  isCurrentVault: boolean;
  isActive: boolean;
  isPinned: boolean;
  pinShortcut: string | null;
  exists: boolean;
  isIcloud: boolean;
  gitStatus: GitStatusInfo | null;
  branch: string;
  tabCount: number;
}

type SwitcherListItem =
  | { kind: 'vault'; item: VaultRowItem }
  | { kind: 'scratch' };

const POPOVER_FALLBACK_WIDTH = 336;
const POPOVER_FALLBACK_HEIGHT = 320;
const VIEWPORT_MARGIN = 12;
const TRIGGER_GAP = 6;

function getVaultBaseName(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function condenseVaultPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

export const VaultSwitcherPopover: React.FC<VaultSwitcherPopoverProps> = ({
  anchor,
  triggerRef,
}) => {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const storeVaultName = useVaultStore((s) => s.vaultName);
  const liveIsIcloudDrive = useVaultStore((s) => s.isIcloudDrive);
  const liveGitStatus = useVaultStore((s) => s.gitStatus);
  const openTabs = useVaultStore((s) => s.openTabs);
  const recentPaths = useVaultStore((s) => s.recentPaths);
  const pinnedVaults = useVaultStore((s) => s.pinnedVaults);
  const vaultSessions = useVaultStore((s) => s.vaultSessions);
  const vaultSummaries = useVaultStore((s) => s.vaultSummaries);
  const isVaultSwitcherOpen = useVaultStore((s) => s.isVaultSwitcherOpen);
  const isSwitchingVault = useVaultStore((s) => s.isSwitchingVault);
  const setVaultSwitcherOpen = useVaultStore((s) => s.setVaultSwitcherOpen);
  const switchVault = useVaultStore((s) => s.switchVault);
  const togglePinVault = useVaultStore((s) => s.togglePinVault);
  const removeRecentVault = useVaultStore((s) => s.removeRecentVault);
  const refreshVaultSummaries = useVaultStore((s) => s.refreshVaultSummaries);
  const openFolderPicker = useVaultStore((s) => s.openFolderPicker);
  const rawScratchFiles = useVaultStore((s) => s.scratchFiles);
  const sidebarWorkspaceMode = useVaultStore((s) => s.sidebarWorkspaceMode ?? 'vault');
  const setSidebarWorkspaceMode = useVaultStore((s) => s.setSidebarWorkspaceMode);
  const openScratchFilesFromPicker = useVaultStore((s) => s.openScratchFilesFromPicker);

  const scratchFiles = rawScratchFiles ?? EMPTY_STRING_LIST;

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<{ top: number; left: number }>({
    top: anchor === 'sidebar' ? 76 : 44,
    left: anchor === 'sidebar' ? 10 : 114,
  });

  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);

  useEffect(() => {
    if (!isVaultSwitcherOpen) return;
    setQuery('');
    setActiveIndex(0);
    void refreshVaultSummaries();
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isVaultSwitcherOpen, refreshVaultSummaries]);

  useEffect(() => {
    if (!isVaultSwitcherOpen) return;

    const handleOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      setVaultSwitcherOpen(false);
    };

    const handleEscape = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setVaultSwitcherOpen(false);
        triggerRef?.current?.focus?.();
      }
    };

    const handleBlur = () => {
      setVaultSwitcherOpen(false);
    };

    const handleResize = () => {
      setVaultSwitcherOpen(false);
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleEscape);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleEscape);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('resize', handleResize);
    };
  }, [isVaultSwitcherOpen, setVaultSwitcherOpen, triggerRef]);

  const { pinnedItems, recentItems } = useMemo(() => {
    const pinnedSet = new Set<string>();
    const pinnedList: string[] = [];
    for (const p of pinnedVaults) {
      if (p && !pinnedSet.has(p)) {
        pinnedSet.add(p);
        pinnedList.push(p);
      }
    }

    const recentSet = new Set<string>();
    const recentList: string[] = [];
    if (vaultPath && !pinnedSet.has(vaultPath)) {
      recentSet.add(vaultPath);
      recentList.push(vaultPath);
    }
    for (const p of recentPaths) {
      if (p && !pinnedSet.has(p) && !recentSet.has(p)) {
        recentSet.add(p);
        recentList.push(p);
      }
    }

    const buildRow = (path: string, pinIndex: number | null): VaultRowItem => {
      const isCurrentVault = path === vaultPath;
      const isActive = isCurrentVault && sidebarWorkspaceMode === 'vault';
      const summary: VaultSummary | undefined = vaultSummaries[path];
      const session: VaultSessionSnapshot | undefined = vaultSessions[path];
      const name =
        (isCurrentVault ? storeVaultName : summary?.name) || getVaultBaseName(path);
      const effectiveGitStatus: GitStatusInfo | null = isCurrentVault
        ? liveGitStatus ?? summary?.gitStatus ?? null
        : summary?.gitStatus ?? null;
      const branch = effectiveGitStatus?.isRepo
        ? effectiveGitStatus.branch || 'HEAD'
        : '';
      const tabCount = isCurrentVault
        ? openTabs.length
        : session?.openTabs?.length ?? 0;

      return {
        path,
        name,
        condensedPath: condenseVaultPath(path),
        isCurrentVault,
        isActive,
        isPinned: pinIndex !== null,
        pinShortcut: pinIndex !== null && pinIndex < 9 ? `⌥${pinIndex + 1}` : null,
        exists: summary ? summary.exists !== false : true,
        isIcloud: isCurrentVault ? liveIsIcloudDrive : Boolean(summary?.isIcloudDrive),
        gitStatus: effectiveGitStatus,
        branch,
        tabCount,
      };
    };

    return {
      pinnedItems: pinnedList.map((p, idx) => buildRow(p, idx)),
      recentItems: recentList.map((p) => buildRow(p, null)),
    };
  }, [
    pinnedVaults,
    recentPaths,
    vaultPath,
    sidebarWorkspaceMode,
    storeVaultName,
    liveIsIcloudDrive,
    liveGitStatus,
    openTabs.length,
    vaultSummaries,
    vaultSessions,
  ]);

  const { filteredPinned, filteredRecent, showScratchRow, allFiltered } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (item: VaultRowItem) => {
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.path.toLowerCase().includes(q) ||
        item.condensedPath.toLowerCase().includes(q) ||
        item.branch.toLowerCase().includes(q)
      );
    };

    const matchesScratch = (() => {
      if (!q) return true;
      if (
        '临时工作区'.includes(q) ||
        '外部'.includes(q) ||
        'scratch'.includes(q) ||
        '工作区'.includes(q)
      ) {
        return true;
      }
      return scratchFiles.some((filePath) => {
        const base = getVaultBaseName(filePath).toLowerCase();
        return base.includes(q) || filePath.toLowerCase().includes(q);
      });
    })();

    const nextPinned = pinnedItems.filter(matches);
    const nextRecent = recentItems.filter(matches);
    const nextAll: SwitcherListItem[] = [
      ...nextPinned.map((item): SwitcherListItem => ({ kind: 'vault', item })),
      ...nextRecent.map((item): SwitcherListItem => ({ kind: 'vault', item })),
      ...(matchesScratch ? [{ kind: 'scratch' as const }] : []),
    ];
    return {
      filteredPinned: nextPinned,
      filteredRecent: nextRecent,
      showScratchRow: matchesScratch,
      allFiltered: nextAll,
    };
  }, [pinnedItems, recentItems, scratchFiles, query]);

  useLayoutEffect(() => {
    if (!isVaultSwitcherOpen || typeof window === 'undefined') return;
    const triggerRect = triggerRef?.current?.getBoundingClientRect();
    const popoverRect = popoverRef.current?.getBoundingClientRect();
    const width =
      popoverRect && popoverRect.width > 0
        ? popoverRect.width
        : Math.min(POPOVER_FALLBACK_WIDTH, Math.max(200, window.innerWidth - VIEWPORT_MARGIN * 2));
    const height =
      popoverRect && popoverRect.height > 0 ? popoverRect.height : POPOVER_FALLBACK_HEIGHT;

    let rawLeft: number;
    let rawTop: number;
    if (triggerRect && (triggerRect.width > 0 || triggerRect.height > 0)) {
      rawLeft = triggerRect.left;
      rawTop = triggerRect.bottom + TRIGGER_GAP;
      if (
        rawTop + height > window.innerHeight - VIEWPORT_MARGIN &&
        triggerRect.top - TRIGGER_GAP - height >= VIEWPORT_MARGIN
      ) {
        rawTop = triggerRect.top - TRIGGER_GAP - height;
      }
    } else {
      rawLeft = anchor === 'sidebar' ? 10 : 114;
      rawTop = anchor === 'sidebar' ? 76 : 44;
    }

    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
    const clampedLeft = Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, maxLeft));
    const clampedTop = Math.max(VIEWPORT_MARGIN, Math.min(rawTop, maxTop));

    setPosition((prev) =>
      prev.left === clampedLeft && prev.top === clampedTop
        ? prev
        : { top: clampedTop, left: clampedLeft }
    );
  }, [isVaultSwitcherOpen, anchor, triggerRef, allFiltered.length]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (allFiltered.length > 0 && activeIndex >= allFiltered.length) {
      setActiveIndex(allFiltered.length - 1);
    }
  }, [allFiltered.length, activeIndex]);

  useEffect(() => {
    if (!isVaultSwitcherOpen) return;
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, isVaultSwitcherOpen]);

  if (!isVaultSwitcherOpen || typeof document === 'undefined') {
    return null;
  }

  const handleSelectVault = (item: VaultRowItem) => {
    if (isSwitchingVault) return;
    setVaultSwitcherOpen(false);
    if (item.path === vaultPath) {
      if (sidebarWorkspaceMode === 'scratch') {
        setSidebarWorkspaceMode('vault');
      }
      return;
    }
    void switchVault(item.path);
  };

  const handleSelectScratch = () => {
    if (isSwitchingVault) return;
    setSidebarWorkspaceMode('scratch');
    setVaultSwitcherOpen(false);
  };

  const handleSelectItem = (entry: SwitcherListItem) => {
    if (entry.kind === 'scratch') {
      handleSelectScratch();
    } else {
      handleSelectVault(entry.item);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) {
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setVaultSwitcherOpen(false);
      triggerRef?.current?.focus?.();
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (allFiltered.length > 0) {
        setActiveIndex((prev) => (prev + 1) % allFiltered.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (allFiltered.length > 0) {
        setActiveIndex((prev) => (prev - 1 + allFiltered.length) % allFiltered.length);
      }
      return;
    }

    if (e.key === 'Enter') {
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      if (targetEl && targetEl.closest('button')) {
        return;
      }
      e.preventDefault();
      const target = allFiltered[activeIndex];
      if (target) {
        handleSelectItem(target);
      }
    }
  };

  const pinnedShortcutCount = Math.min(pinnedItems.length, 9);
  const pinnedHeaderHint =
    pinnedShortcutCount > 1
      ? `⌥1..⌥${pinnedShortcutCount}`
      : pinnedShortcutCount === 1
        ? '⌥1'
        : null;

  let flatIndex = 0;

  const renderRow = (item: VaultRowItem) => {
    const idx = flatIndex;
    flatIndex += 1;
    const isHighlighted = idx === activeIndex;

    const gitDotClass = (() => {
      if (!item.gitStatus?.isRepo) return '';
      if (item.gitStatus.dirtyCount > 0) return 'is-dirty';
      if (item.gitStatus.ahead > 0 || item.gitStatus.behind > 0) return 'is-accent';
      return 'is-clean';
    })();

    const rowClass = [
      'beread-vault-switcher-row',
      item.isActive ? 'is-active' : '',
      isHighlighted ? 'is-highlighted' : '',
      !item.exists ? 'is-missing' : '',
      isSwitchingVault ? 'is-switching' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div
        key={item.path}
        ref={(el) => {
          itemRefs.current[idx] = el;
        }}
        role="option"
        aria-selected={isHighlighted}
        tabIndex={-1}
        className={rowClass}
        onMouseEnter={() => setActiveIndex(idx)}
        onClick={() => handleSelectVault(item)}
      >
        <span className="beread-vault-switcher-folder beread-vault-monogram" aria-hidden="true">
          <TivanoFolderIcon size={16} />
        </span>

        <div className="beread-vault-switcher-info">
          <div className="beread-vault-switcher-line1">
            <span className="beread-vault-switcher-name" title={item.name}>
              {item.name}
            </span>

            {!item.exists ? (
              <span className="beread-vault-switcher-pill is-warning">
                目录不存在
              </span>
            ) : item.gitStatus?.isRepo ? (
              <span
                className="beread-vault-switcher-pill is-git"
                title={item.branch}
              >
                <span className={`beread-vault-switcher-dot ${gitDotClass}`} />
                <span className="beread-vault-switcher-branch">
                  {item.branch}
                </span>
              </span>
            ) : item.isIcloud ? (
              <span className="beread-vault-switcher-pill is-icloud">
                <CloudBadgeIcon size={10} />
                <span>iCloud</span>
              </span>
            ) : null}
          </div>

          <div className="beread-vault-switcher-line2">
            <span className="beread-vault-switcher-path" title={item.path}>
              {item.condensedPath}
            </span>
            {item.tabCount > 0 && (
              <span className="beread-vault-switcher-tabs">
                {item.tabCount} 页签
              </span>
            )}
          </div>
        </div>

        <div className="beread-vault-switcher-trail">
          {item.pinShortcut && (
            <kbd className="beread-kbd-cap beread-vault-switcher-kbd">
              {item.pinShortcut}
            </kbd>
          )}

          <div className="beread-vault-switcher-actions">
            <button
              type="button"
              className={`beread-vault-switcher-action-btn${item.isPinned ? ' is-pinned' : ''}`}
              title={item.isPinned ? '取消固定' : '固定仓库'}
              aria-label={item.isPinned ? `取消固定 ${item.name}` : `固定 ${item.name}`}
              aria-pressed={item.isPinned}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                togglePinVault(item.path);
              }}
            >
              <PinIcon size={11} />
            </button>

            {!item.isCurrentVault && (
              <button
                type="button"
                className="beread-vault-switcher-action-btn is-danger"
                title="从最近列表移除"
                aria-label={`移除 ${item.name}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  removeRecentVault(item.path);
                }}
              >
                <CloseIcon size={11} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="切换仓库"
      className={`beread-popover-surface beread-vault-switcher is-${anchor} is-portal`}
      style={{
        position: 'fixed',
        top: `${position.top}px`,
        left: `${position.left}px`,
        right: 'auto',
        zIndex: 130,
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="beread-vault-switcher-search">
        <SearchIcon size={14} className="beread-vault-switcher-search-icon" />
        <input
          ref={inputRef}
          type="text"
          className="beread-vault-switcher-input"
          value={query}
          placeholder="搜索仓库名、路径或分支…"
          aria-label="搜索仓库"
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div
        className="beread-vault-switcher-list"
        role="listbox"
        aria-label="仓库列表"
      >
        {allFiltered.length === 0 ? (
          <div className="beread-vault-switcher-empty">未找到匹配的仓库</div>
        ) : (
          <>
            {filteredPinned.length > 0 && (
              <div className="beread-vault-switcher-section">
                <div className="beread-vault-switcher-section-header">
                  <span>已固定</span>
                  {pinnedHeaderHint && (
                    <span className="beread-vault-switcher-section-hint">
                      {pinnedHeaderHint}
                    </span>
                  )}
                </div>
                {filteredPinned.map(renderRow)}
              </div>
            )}

            {filteredRecent.length > 0 && (
              <div className="beread-vault-switcher-section">
                <div className="beread-vault-switcher-section-header">
                  <span>最近打开</span>
                </div>
                {filteredRecent.map(renderRow)}
              </div>
            )}

            {showScratchRow && (() => {
              const idx = flatIndex;
              flatIndex += 1;
              const isHighlighted = idx === activeIndex;
              const isScratchActive = sidebarWorkspaceMode === 'scratch';
              const scratchRowClass = [
                'beread-vault-switcher-row',
                'beread-vault-switcher-scratch-row',
                isScratchActive ? 'is-active' : '',
                isHighlighted ? 'is-highlighted' : '',
                isSwitchingVault ? 'is-switching' : '',
              ]
                .filter(Boolean)
                .join(' ');

              return (
                <div className="beread-vault-switcher-section beread-vault-switcher-workspace-section">
                  <div className="beread-vault-switcher-section-header">
                    <span>工作区</span>
                  </div>
                  <div
                    key="__scratch_workspace__"
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    role="option"
                    aria-selected={isHighlighted}
                    data-workspace-mode="scratch"
                    tabIndex={-1}
                    className={scratchRowClass}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={handleSelectScratch}
                  >
                    <span
                      className="beread-vault-switcher-folder beread-vault-monogram beread-vault-switcher-scratch-icon"
                      aria-hidden="true"
                    >
                      <LooseDocumentsIcon size={16} />
                    </span>

                    <div className="beread-vault-switcher-info">
                      <div className="beread-vault-switcher-line1">
                        <span className="beread-vault-switcher-name">临时工作区</span>
                        {isScratchActive && (
                          <span className="beread-vault-switcher-pill is-scratch-active">
                            当前视图
                          </span>
                        )}
                      </div>
                      <div className="beread-vault-switcher-line2">
                        <span className="beread-vault-switcher-path">
                          {scratchFiles.length > 0
                            ? '散落于 Vault 外的独立 Markdown'
                            : '打开并编辑任意外部 Markdown 文件'}
                        </span>
                      </div>
                    </div>

                    <div className="beread-vault-switcher-trail">
                      <span className="beread-vault-switcher-scratch-badge">
                        {scratchFiles.length} 篇文档
                      </span>
                    </div>
                  </div>
                </div>
              );
            })()}
          </>
        )}
      </div>

      <div className="beread-vault-switcher-footer beread-vault-switcher-footer-row">
        <button
          type="button"
          className="beread-vault-switcher-open-btn"
          disabled={isSwitchingVault}
          onClick={() => {
            setVaultSwitcherOpen(false);
            void openFolderPicker();
          }}
        >
          <span
            className="beread-vault-switcher-open-label"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <PlusSmallIcon size={13} />
            <span>打开本地目录…</span>
          </span>
          <kbd className="beread-kbd-cap">⌘⇧O</kbd>
        </button>

        <button
          type="button"
          className="beread-vault-switcher-external-btn"
          aria-label="打开外部文档"
          title="打开外部 Markdown 文档…"
          disabled={isSwitchingVault}
          onClick={() => {
            setVaultSwitcherOpen(false);
            void openScratchFilesFromPicker();
          }}
        >
          <PlusSmallIcon size={12} />
          <span>外部文档…</span>
        </button>
      </div>
    </div>,
    document.body
  );
};
