import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { useVaultStore } from '../stores/vaultStore';
import type {
  GitStatusInfo,
  VaultSummary,
  VaultSyncMode,
} from '../types';
import {
  isComposingKeyboardEvent,
  useOverlayDismiss,
  useOverlayPosition,
} from '../utils/overlayUtils';
import {
  formatFamilyModifierPrefix,
  formatShortcutForDisplay,
  resolveShortcut,
} from '../utils/shortcuts';
import {
  CloseIcon,
  PinIcon,
  PlusSmallIcon,
  SearchIcon,
  TivanoFolderIcon,
} from './ChromeIcons';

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
  syncMode: VaultSyncMode;
  gitStatus: GitStatusInfo | null;
  branch: string;
}

type SwitcherListItem =
  | { kind: 'vault'; item: VaultRowItem }
  | { kind: 'scratch' };

const POPOVER_FALLBACK_WIDTH = 336;
const POPOVER_FALLBACK_HEIGHT = 320;
const VIEWPORT_MARGIN = 12;
const TRIGGER_GAP = 6;
const SCRATCH_KEYWORDS = [
  '临时工作区',
  '外部',
  'scratch',
  'scratch workspace',
  'external',
  'workspace',
  '工作区',
];

function getVaultBaseName(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function condenseVaultPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

function getGitDotClass(gitStatus: GitStatusInfo | null): string {
  if (!gitStatus?.isRepo) return '';
  if (gitStatus.dirtyCount > 0) return 'is-dirty';
  if (gitStatus.ahead > 0 || gitStatus.behind > 0) return 'is-accent';
  return 'is-clean';
}

export const VaultSwitcherPopover: React.FC<VaultSwitcherPopoverProps> = ({
  anchor,
  triggerRef,
}) => {
  const { t } = useI18n();
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const storeVaultName = useVaultStore((s) => s.vaultName);
  const liveIsIcloudDrive = useVaultStore((s) => s.isIcloudDrive);
  const liveGitStatus = useVaultStore((s) => s.gitStatus);
  const recentPaths = useVaultStore((s) => s.recentPaths);
  const pinnedVaults = useVaultStore((s) => s.pinnedVaults);
  const vaultSummaries = useVaultStore((s) => s.vaultSummaries);
  const vaultSyncConfigs = useVaultStore((s) => s.vaultSyncConfigs);
  const getVaultSyncConfig = useVaultStore((s) => s.getVaultSyncConfig);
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
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);

  const pinnedShortcutPrefix = formatFamilyModifierPrefix(
    resolveShortcut('pinnedVaultJump', shortcutOverrides)
  );
  const openFolderPickerBinding = resolveShortcut(
    'openFolderPicker',
    shortcutOverrides
  );
  const openFolderPickerShortcut = openFolderPickerBinding
    ? formatShortcutForDisplay(openFolderPickerBinding)
    : null;

  const scratchFiles = rawScratchFiles ?? EMPTY_STRING_LIST;

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);

  const closeAndRefocusTrigger = () => {
    setVaultSwitcherOpen(false);
    triggerRef?.current?.focus?.();
  };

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

  useOverlayDismiss({
    enabled: isVaultSwitcherOpen,
    containerRef: popoverRef,
    triggerRef,
    onDismiss: (reason) => {
      if (reason === 'escape') {
        closeAndRefocusTrigger();
      } else {
        setVaultSwitcherOpen(false);
      }
    },
    dismissOnOutsidePointerDown: true,
    dismissOnEscape: true,
    escapeCapture: false,
    dismissOnBlur: true,
    dismissOnResize: true,
  });

  const { pinnedItems, recentItems } = useMemo(() => {
    const seen = new Set<string>();
    const takeUnique = (paths: Iterable<string>) => {
      const out: string[] = [];
      for (const p of paths) {
        if (p && !seen.has(p)) {
          seen.add(p);
          out.push(p);
        }
      }
      return out;
    };

    const pinnedList = takeUnique(pinnedVaults);
    const recentList = takeUnique(vaultPath ? [vaultPath, ...recentPaths] : recentPaths);

    const buildRow = (path: string, pinIndex: number | null): VaultRowItem => {
      const isCurrentVault = path === vaultPath;
      const summary: VaultSummary | undefined = vaultSummaries[path];
      const effectiveGitStatus: GitStatusInfo | null = isCurrentVault
        ? liveGitStatus ?? summary?.gitStatus ?? null
        : summary?.gitStatus ?? null;
      const syncMode: VaultSyncMode =
        typeof getVaultSyncConfig === 'function'
          ? getVaultSyncConfig(path)?.mode ?? 'local'
          : vaultSyncConfigs?.[path]?.mode ?? 'local';

      return {
        path,
        name: (isCurrentVault ? storeVaultName : summary?.name) || getVaultBaseName(path),
        condensedPath: condenseVaultPath(path),
        isCurrentVault,
        isActive: isCurrentVault && sidebarWorkspaceMode === 'vault',
        isPinned: pinIndex !== null,
        pinShortcut:
          pinnedShortcutPrefix && pinIndex !== null && pinIndex < 9
            ? `${pinnedShortcutPrefix}${pinIndex + 1}`
            : null,
        exists: summary ? summary.exists !== false : true,
        isIcloud: isCurrentVault ? liveIsIcloudDrive : Boolean(summary?.isIcloudDrive),
        syncMode,
        gitStatus: effectiveGitStatus,
        branch: effectiveGitStatus?.isRepo ? effectiveGitStatus.branch || 'HEAD' : '',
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
    vaultSummaries,
    vaultSyncConfigs,
    getVaultSyncConfig,
    pinnedShortcutPrefix,
  ]);

  const { filteredPinned, filteredRecent, showScratchRow, allFiltered } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (item: VaultRowItem) =>
      !q ||
      item.name.toLowerCase().includes(q) ||
      item.path.toLowerCase().includes(q) ||
      item.condensedPath.toLowerCase().includes(q) ||
      item.branch.toLowerCase().includes(q);

    const matchesScratch =
      !q ||
      SCRATCH_KEYWORDS.some((kw) => kw.includes(q)) ||
      scratchFiles.some(
        (filePath) =>
          getVaultBaseName(filePath).toLowerCase().includes(q) ||
          filePath.toLowerCase().includes(q)
      );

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

  const position = useOverlayPosition({
    enabled: isVaultSwitcherOpen,
    containerRef: popoverRef,
    triggerRef,
    initial: {
      x: anchor === 'sidebar' ? 10 : 114,
      y: anchor === 'sidebar' ? 76 : 44,
    },
    fallbackWidth: (vw) =>
      Math.min(POPOVER_FALLBACK_WIDTH, Math.max(200, vw - VIEWPORT_MARGIN * 2)),
    fallbackHeight: POPOVER_FALLBACK_HEIGHT,
    margin: VIEWPORT_MARGIN,
    gap: TRIGGER_GAP,
    repositionKey: `${anchor}:${allFiltered.length}`,
  });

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

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isComposingKeyboardEvent(e)) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeAndRefocusTrigger();
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (allFiltered.length > 0) {
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((prev) => (prev + delta + allFiltered.length) % allFiltered.length);
      }
      return;
    }

    if (e.key === 'Enter') {
      if (e.target instanceof HTMLElement && e.target.closest('button')) return;
      e.preventDefault();
      const target = allFiltered[activeIndex];
      if (!target) return;
      if (target.kind === 'scratch') {
        handleSelectScratch();
      } else {
        handleSelectVault(target.item);
      }
    }
  };

  const pinnedShortcutCount = Math.min(pinnedItems.length, 9);
  const pinnedHeaderHint =
    pinnedShortcutPrefix && pinnedShortcutCount > 1
      ? `${pinnedShortcutPrefix}1..${pinnedShortcutPrefix}${pinnedShortcutCount}`
      : pinnedShortcutPrefix && pinnedShortcutCount === 1
        ? `${pinnedShortcutPrefix}1`
        : null;

  let flatIndex = 0;

  const renderRow = (item: VaultRowItem) => {
    const idx = flatIndex++;
    const isHighlighted = idx === activeIndex;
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
                {t('目录不存在', 'Folder Missing')}
              </span>
            ) : item.syncMode === 's3' ? (
              <span
                className="beread-vault-switcher-pill is-s3"
                title={t('S3 对象存储同步', 'S3 Object Storage Sync')}
              >
                S3
              </span>
            ) : item.gitStatus?.isRepo ? (
              <span className="beread-vault-switcher-pill is-git" title={item.branch}>
                <span className={`beread-vault-switcher-dot ${getGitDotClass(item.gitStatus)}`} />
                <span className="beread-vault-switcher-branch">{item.branch}</span>
              </span>
            ) : item.isIcloud ? (
              <span className="beread-vault-switcher-pill is-icloud">
                iCloud
              </span>
            ) : null}
          </div>

          <div className="beread-vault-switcher-line2">
            <span className="beread-vault-switcher-path" title={item.path}>
              {item.condensedPath}
            </span>
          </div>
        </div>

        <div className="beread-vault-switcher-trail">
          {item.pinShortcut && (
            <kbd className="beread-kbd-cap beread-vault-switcher-kbd">{item.pinShortcut}</kbd>
          )}

          <div className="beread-vault-switcher-actions">
            <button
              type="button"
              className={`beread-vault-switcher-action-btn${item.isPinned ? ' is-pinned' : ''}`}
              title={item.isPinned ? t('取消固定', 'Unpin') : t('固定仓库', 'Pin Vault')}
              aria-label={
                item.isPinned
                  ? t('取消固定 {name}', 'Unpin {name}', { name: item.name })
                  : t('固定 {name}', 'Pin {name}', { name: item.name })
              }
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
                title={t('从最近列表移除', 'Remove from Recent')}
                aria-label={t('移除 {name}', 'Remove {name}', { name: item.name })}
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
      aria-label={t('切换仓库', 'Switch Vault')}
      className={`beread-popover-surface beread-vault-switcher is-${anchor} is-portal`}
      style={{
        position: 'fixed',
        top: `${position.y}px`,
        left: `${position.x}px`,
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
          placeholder={t('搜索工作库…', 'Search vaults…')}
          aria-label={t('搜索仓库', 'Search Vaults')}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div
        className="beread-vault-switcher-list"
        role="listbox"
        aria-label={t('仓库列表', 'Vaults')}
      >
        {allFiltered.length === 0 ? (
          <div className="beread-vault-switcher-empty">
            {t('未找到匹配的仓库', 'No matching vaults')}
          </div>
        ) : (
          <>
            {filteredPinned.length > 0 && (
              <div className="beread-vault-switcher-section">
                <div className="beread-vault-switcher-section-header">
                  <span>{t('已固定', 'Pinned')}</span>
                  {pinnedHeaderHint && (
                    <span className="beread-vault-switcher-section-hint">{pinnedHeaderHint}</span>
                  )}
                </div>
                {filteredPinned.map(renderRow)}
              </div>
            )}

            {filteredRecent.length > 0 && (
              <div className="beread-vault-switcher-section">
                {filteredPinned.length > 0 && (
                  <div className="beread-vault-switcher-section-header">
                    <span>{t('最近打开', 'Recent')}</span>
                  </div>
                )}
                {filteredRecent.map(renderRow)}
              </div>
            )}

            {showScratchRow &&
              (() => {
                const idx = flatIndex++;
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
                          <span className="beread-vault-switcher-name">
                            {t('临时工作区', 'Scratch Workspace')}
                          </span>
                          {isScratchActive && (
                            <span className="beread-vault-switcher-pill is-scratch-active">
                              {t('当前视图', 'Current View')}
                            </span>
                          )}
                        </div>
                        <div className="beread-vault-switcher-line2">
                          <span className="beread-vault-switcher-path">
                            {t('独立外部 Markdown 文档', 'Standalone external Markdown files')}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}
          </>
        )}
      </div>

      <div className="beread-vault-switcher-footer">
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
            <span>{t('打开目录或文档…', 'Open Vault or File…')}</span>
          </span>
          {openFolderPickerShortcut && (
            <kbd className="beread-kbd-cap">{openFolderPickerShortcut}</kbd>
          )}
        </button>
      </div>
    </div>,
    document.body
  );
};
