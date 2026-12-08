import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/settings.css';
import {
  PANEL_OPACITY_DEFAULT,
  PANEL_OPACITY_MAX,
  PANEL_OPACITY_MIN,
  clampPanelOpacity,
  useVaultStore,
} from '../stores/vaultStore';
import {
  supportsProviderFullAccess,
  useAgentStore,
} from '../stores/agentStore';
import { useAppMetaStore } from '../stores/appMetaStore';
import * as bridge from '../services/bridge';
import type {
  AgentPermissionMode,
  AgentProviderId,
  ColorMode,
  GitStatusInfo,
  PageWidth,
  StorageUsageInfo,
  VaultSyncMode,
} from '../types';
import { formatBytes } from '../utils/releaseNotes';
import { applyPanelOpacity } from '../utils/panelOpacity';
import { AssetManagerModal } from './AssetManagerModal';
import {
  ChevronDownIcon,
  CloseIcon,
  PinIcon,
  PlusSmallIcon,
  ResetCounterClockwiseIcon,
  SettingsBackMark,
} from './ChromeIcons';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { OverlayScrollbar } from './OverlayScrollbar';

const DiagnosticsSettingsTab = lazy(() =>
  import('./DiagnosticsSettingsTab').then((m) => ({
    default: m.DiagnosticsSettingsTab,
  }))
);

const VersionSettingsTab = lazy(() =>
  import('./VersionSettingsTab').then((m) => ({ default: m.VersionSettingsTab }))
);

export type SettingsTab =
  | 'appearance'
  | 'ai'
  | 'vault'
  | 'shortcuts'
  | 'diagnostics'
  | 'version';

interface SettingsViewProps {
  open: boolean;
  initialTab?: SettingsTab;
  enableDevDiagnostics?: boolean;
  onClose: () => void;
}

const NAV_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'appearance', label: '外观' },
  { id: 'ai', label: 'AI 助手' },
  { id: 'vault', label: 'Vault 管理' },
  { id: 'shortcuts', label: '快捷键' },
  { id: 'version', label: '版本' },
];

const EMPTY_STRING_ARRAY: string[] = [];

function condenseVaultPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

function getVaultDisplayName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

const SYNC_MODE_OPTIONS: Array<{
  id: VaultSyncMode;
  title: string;
  desc: string;
  disabled?: boolean;
  badge?: string;
}> = [
  {
    id: 'local',
    title: '本地 / 系统云盘',
    desc: '纯本地 Markdown 文件，兼容 iCloud Drive / Dropbox 等系统盘自动同步',
  },
  {
    id: 'git',
    title: 'Git 仓库同步',
    desc: '通过 Git 分支提交、拉取与推送改动，并在侧栏显示分支同步状态',
  },
  {
    id: 's3',
    title: 'S3 对象存储',
    desc: '预留云端对象存储同步配置位，后续支持 S3 / R2 / MinIO 增量同步',
    disabled: true,
    badge: '即将支持',
  },
];

const DEV_DIAGNOSTICS_TAB: { id: SettingsTab; label: string } = {
  id: 'diagnostics',
  label: '日志与诊断',
};

const SETTINGS_NAV_ROW_HEIGHT = 28;
const SETTINGS_NAV_ROW_GAP = 1;
const SETTINGS_NAV_PITCH = SETTINGS_NAV_ROW_HEIGHT + SETTINGS_NAV_ROW_GAP;

const COLOR_OPTIONS: Array<{ id: ColorMode; label: string }> = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '亮' },
  { id: 'dark', label: '暗' },
];

const PAGE_WIDTH_OPTIONS: Array<{ id: PageWidth; label: string }> = [
  { id: 'standard', label: '820' },
  { id: 'wide', label: '1020' },
  { id: 'full', label: '全宽' },
];

const FALLBACK_PROVIDERS: Array<{ id: AgentProviderId; label: string }> = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex CLI' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'tivano', label: 'Tivano' },
];

const PERMISSION_MODE_OPTIONS: Array<{
  id: AgentPermissionMode;
  label: string;
  menuLabel: string;
}> = [
  {
    id: 'full_access',
    label: '完全访问',
    menuLabel: '完全访问（允许外部目录与终端命令）',
  },
  {
    id: 'vault_only',
    label: '仅当前库',
    menuLabel: '仅当前库（仅读写当前库，禁用终端）',
  },
];

const SHORTCUTS_LIST: Array<{ action: string; keys: string }> = [
  { action: '展开 / 收起左侧栏托盘', keys: '⌘\\' },
  { action: '切换仓库', keys: '⌘O' },
  { action: '打开本地目录', keys: '⌘⇧O' },
  { action: '直达已固定仓库', keys: '⌥1–9' },
  { action: '阅读 + AI 模式', keys: '⌘1' },
  { action: '可视化编辑模式', keys: '⌘2' },
  { action: '源码模式', keys: '⌘3' },
  { action: '切换阅读 / 源码模式', keys: '⌘E' },
  { action: '切换分栏模式（源码 + 阅读）', keys: '⌘⇧E' },
  { action: '专注阅读模式', keys: '⌘⇧Enter' },
  { action: '快速跳转文件', keys: '⌘P' },
  { action: '页内查找', keys: '⌘F' },
  { action: '页内查找与替换', keys: '⌘⌥F' },
  { action: '全 Vault 搜索', keys: '⌘⇧F' },
  { action: '后退 / 前进阅读历史', keys: '⌘[ / ⌘]' },
  { action: '打开 / 收起 AI 助手', keys: '⌘J' },
  { action: '将当前选区发送到 AI', keys: '⌘L' },
  { action: '保存当前文档', keys: '⌘S' },
  { action: '复制为飞书 / Notion 富文本', keys: '⌘⇧C' },
  { action: '打印 / 导出 PDF', keys: '⌘⇧P' },
  { action: '撤销 / 重做', keys: '⌘Z / ⌘⇧Z' },
  { action: '打开 / 关闭设置', keys: '⌘,' },
  { action: '新建 / 打开页签', keys: '⌘T' },
  { action: '关闭当前页签', keys: '⌘W' },
  { action: '切换到第 1–9 个页签', keys: '⌃1–9' },
  { action: '切换上 / 下一个页签', keys: '⌘⇧[ / ⌘⇧] 或 ⌃Tab' },
];

interface PanelOpacityControlProps {
  open: boolean;
}

const PanelOpacityControl = React.memo<PanelOpacityControlProps>(({ open }) => {
  const panelOpacity = useVaultStore((s) => s.panelOpacity);
  const setPanelOpacity = useVaultStore((s) => s.setPanelOpacity);
  const [draftPanelOpacity, setDraftPanelOpacity] = useState<number>(panelOpacity);
  const draftPanelOpacityRef = useRef<number>(panelOpacity);
  const hasPendingOpacityCommitRef = useRef(false);
  const pendingPanelOpacityPreviewRef = useRef<number | null>(null);
  const panelOpacityPreviewRafRef = useRef<number | null>(null);

  const clearPanelOpacityPreview = useCallback(() => {
    if (panelOpacityPreviewRafRef.current !== null) {
      window.cancelAnimationFrame(panelOpacityPreviewRafRef.current);
      panelOpacityPreviewRafRef.current = null;
    }
    pendingPanelOpacityPreviewRef.current = null;
    document.documentElement.removeAttribute('data-panel-opacity-preview');
  }, []);

  const commitPanelOpacity = useCallback(() => {
    const next = draftPanelOpacityRef.current;
    const hasPendingCommit = hasPendingOpacityCommitRef.current;
    clearPanelOpacityPreview();
    if (!hasPendingCommit) return;

    hasPendingOpacityCommitRef.current = false;
    applyPanelOpacity(document.documentElement, next);
    if (next !== useVaultStore.getState().panelOpacity) {
      setPanelOpacity(next);
    }
  }, [clearPanelOpacityPreview, setPanelOpacity]);

  useEffect(() => {
    clearPanelOpacityPreview();
    draftPanelOpacityRef.current = panelOpacity;
    hasPendingOpacityCommitRef.current = false;
    setDraftPanelOpacity(panelOpacity);
  }, [panelOpacity, clearPanelOpacityPreview]);

  useEffect(() => {
    if (!open) {
      commitPanelOpacity();
    }
  }, [open, commitPanelOpacity]);

  useEffect(() => {
    return () => {
      commitPanelOpacity();
    };
  }, [commitPanelOpacity]);

  const handlePanelOpacityChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextOpacity = clampPanelOpacity(Number(e.target.value));
    draftPanelOpacityRef.current = nextOpacity;
    hasPendingOpacityCommitRef.current = true;
    pendingPanelOpacityPreviewRef.current = nextOpacity;
    setDraftPanelOpacity(nextOpacity);
    document.documentElement.setAttribute('data-panel-opacity-preview', 'true');

    if (panelOpacityPreviewRafRef.current !== null) return;
    panelOpacityPreviewRafRef.current = window.requestAnimationFrame(() => {
      panelOpacityPreviewRafRef.current = null;
      const pendingOpacity = pendingPanelOpacityPreviewRef.current;
      if (pendingOpacity === null) return;

      pendingPanelOpacityPreviewRef.current = null;
      applyPanelOpacity(document.documentElement, pendingOpacity);
    });
  };

  const handleResetPanelOpacity = () => {
    clearPanelOpacityPreview();
    draftPanelOpacityRef.current = PANEL_OPACITY_DEFAULT;
    hasPendingOpacityCommitRef.current = false;
    setDraftPanelOpacity(PANEL_OPACITY_DEFAULT);
    applyPanelOpacity(document.documentElement, PANEL_OPACITY_DEFAULT);
    setPanelOpacity(PANEL_OPACITY_DEFAULT);
  };

  const isDefaultPanelOpacity =
    Math.abs(draftPanelOpacity - PANEL_OPACITY_DEFAULT) < 0.005;

  return (
    <div className="beread-settings-range-wrap">
      <input
        type="range"
        className="beread-settings-range"
        min={PANEL_OPACITY_MIN}
        max={PANEL_OPACITY_MAX}
        step={0.01}
        value={draftPanelOpacity}
        aria-label="窗口不透明度"
        onChange={handlePanelOpacityChange}
        onPointerUp={commitPanelOpacity}
        onPointerCancel={commitPanelOpacity}
        onKeyUp={commitPanelOpacity}
        onBlur={commitPanelOpacity}
      />
      <span className="beread-settings-range-value">
        {`${Math.round(draftPanelOpacity * 100)}%`}
      </span>
      <button
        type="button"
        className="beread-mac-btn beread-settings-range-reset"
        title="恢复默认不透明度"
        aria-label="恢复默认窗口不透明度"
        disabled={isDefaultPanelOpacity}
        onClick={handleResetPanelOpacity}
      >
        <ResetCounterClockwiseIcon size={14} />
      </button>
    </div>
  );
});
PanelOpacityControl.displayName = 'PanelOpacityControl';

export const SettingsView: React.FC<SettingsViewProps> = ({
  open,
  initialTab,
  enableDevDiagnostics = false,
  onClose,
}) => {
  const [devDiagnosticsUnlocked, setDevDiagnosticsUnlocked] = useState(false);
  const showDiagnosticsTab = Boolean(enableDevDiagnostics || devDiagnosticsUnlocked);
  const visibleNavTabs = useMemo(
    () => (showDiagnosticsTab ? [...NAV_TABS, DEV_DIAGNOSTICS_TAB] : NAV_TABS),
    [showDiagnosticsTab]
  );

  const [activeTab, setActiveTab] = useState<SettingsTab>(
    initialTab && (initialTab !== 'diagnostics' || enableDevDiagnostics)
      ? initialTab
      : 'appearance'
  );
  const [hoveredNavIndex, setHoveredNavIndex] = useState<number | null>(null);
  const navItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);
  const [assetManagerOpen, setAssetManagerOpen] = useState(false);
  const [chatUsage, setChatUsage] = useState<StorageUsageInfo | null>(null);
  const [snapshotUsage, setSnapshotUsage] = useState<StorageUsageInfo | null>(null);
  const [confirmClearChat, setConfirmClearChat] = useState(false);
  const [confirmClearSnapshots, setConfirmClearSnapshots] = useState(false);
  const [isClearingChat, setIsClearingChat] = useState(false);
  const [isClearingSnapshots, setIsClearingSnapshots] = useState(false);
  const [storageFeedback, setStorageFeedback] = useState<string | null>(null);
  const prevOpenRef = useRef(open);
  const providerBtnRef = useRef<HTMLButtonElement>(null);
  const permissionBtnRef = useRef<HTMLButtonElement>(null);
  const detailScrollRef = useRef<HTMLDivElement>(null);

  const handleUnlockDiagnostics = useCallback(() => {
    setDevDiagnosticsUnlocked(true);
  }, []);

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      if (initialTab) {
        setActiveTab(
          initialTab === 'diagnostics' && !showDiagnosticsTab
            ? 'appearance'
            : initialTab
        );
      } else if (activeTab === 'diagnostics' && !showDiagnosticsTab) {
        setActiveTab('appearance');
      }
    }
    prevOpenRef.current = open;
  }, [open, initialTab, showDiagnosticsTab, activeTab]);

  useEffect(() => {
    if (!open) {
      setHoveredNavIndex(null);
      setDevDiagnosticsUnlocked(false);
    }
  }, [open]);

  useEffect(() => {
    if (!showDiagnosticsTab && activeTab === 'diagnostics') {
      setActiveTab('appearance');
    }
  }, [showDiagnosticsTab, activeTab]);

  const updateState = useAppMetaStore((s) => s.updateState);
  const hasVersionUpdateDot = Boolean(
    updateState?.availableUpdate && updateState?.allowsAppUpdates
  );

  const colorMode = useVaultStore((s) => s.colorMode);
  const setColorMode = useVaultStore((s) => s.setColorMode);
  const pageWidth = useVaultStore((s) => s.pageWidth);
  const setPageWidth = useVaultStore((s) => s.setPageWidth);
  const [providerMenuPos, setProviderMenuPos] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [permissionMenuPos, setPermissionMenuPos] = useState<{
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    if (!open || activeTab !== 'ai') {
      setProviderMenuPos(null);
      setPermissionMenuPos(null);
    }
  }, [open, activeTab]);
  const topBarAutoHide = useVaultStore((s) => s.topBarAutoHide);
  const setTopBarAutoHide = useVaultStore((s) => s.setTopBarAutoHide);

  const vaultPath = useVaultStore((s) => s.vaultPath);
  const storeVaultName = useVaultStore((s) => s.vaultName);
  const isIcloudDrive = useVaultStore((s) => s.isIcloudDrive);
  const gitStatus = useVaultStore((s) => s.gitStatus);
  const rawRecentPaths = useVaultStore((s) => s.recentPaths);
  const rawPinnedVaults = useVaultStore((s) => s.pinnedVaults);
  const vaultSummaries = useVaultStore((s) => s.vaultSummaries);
  const vaultSyncConfigs = useVaultStore((s) => s.vaultSyncConfigs);
  const getVaultSyncConfig = useVaultStore((s) => s.getVaultSyncConfig);
  const setVaultSyncMode = useVaultStore((s) => s.setVaultSyncMode);
  const switchVault = useVaultStore((s) => s.switchVault);
  const togglePinVault = useVaultStore((s) => s.togglePinVault);
  const removeRecentVault = useVaultStore((s) => s.removeRecentVault);
  const refreshVaultSummaries = useVaultStore((s) => s.refreshVaultSummaries);
  const addVaultFromPicker = useVaultStore((s) => s.addVaultFromPicker);
  const syncVaultGit = useVaultStore((s) => s.syncVaultGit);
  const syncGit = useVaultStore((s) => s.syncGit);
  const isSwitchingVault = useVaultStore((s) => s.isSwitchingVault);

  const recentPaths = rawRecentPaths ?? EMPTY_STRING_ARRAY;
  const pinnedVaults = rawPinnedVaults ?? EMPTY_STRING_ARRAY;

  const knownVaultItems = useMemo(() => {
    const pinnedSet = new Set<string>();
    const ordered: string[] = [];
    const seen = new Set<string>();

    for (const p of pinnedVaults) {
      if (p && !seen.has(p)) {
        pinnedSet.add(p);
        seen.add(p);
        ordered.push(p);
      }
    }
    if (vaultPath && !seen.has(vaultPath)) {
      seen.add(vaultPath);
      ordered.push(vaultPath);
    }
    for (const p of recentPaths) {
      if (p && !seen.has(p)) {
        seen.add(p);
        ordered.push(p);
      }
    }

    return ordered.map((path) => {
      const isActive = path === vaultPath;
      const summary = vaultSummaries?.[path];
      const name =
        (isActive ? storeVaultName : summary?.name) || getVaultDisplayName(path);
      const syncMode: VaultSyncMode =
        typeof getVaultSyncConfig === 'function'
          ? getVaultSyncConfig(path)?.mode ?? 'local'
          : vaultSyncConfigs?.[path]?.mode ?? 'local';
      const itemGitStatus = isActive
        ? gitStatus ?? summary?.gitStatus ?? null
        : summary?.gitStatus ?? null;
      return {
        path,
        name,
        condensedPath: condenseVaultPath(path),
        isActive,
        isPinned: pinnedSet.has(path),
        isIcloud: isActive ? isIcloudDrive : Boolean(summary?.isIcloudDrive),
        exists: summary ? summary.exists !== false : true,
        syncMode,
        gitStatus: itemGitStatus,
      };
    });
  }, [
    pinnedVaults,
    vaultPath,
    recentPaths,
    vaultSummaries,
    storeVaultName,
    getVaultSyncConfig,
    vaultSyncConfigs,
    gitStatus,
    isIcloudDrive,
  ]);

  const [selectedVaultPath, setSelectedVaultPath] = useState<string>(vaultPath);
  const [inspectedGitStatus, setInspectedGitStatus] = useState<GitStatusInfo | null>(
    null
  );
  const [isLoadingSelectedGit, setIsLoadingSelectedGit] = useState(false);

  useEffect(() => {
    if (!selectedVaultPath) {
      if (vaultPath) {
        setSelectedVaultPath(vaultPath);
      } else if (knownVaultItems.length > 0) {
        setSelectedVaultPath(knownVaultItems[0].path);
      }
      return;
    }
    const stillKnown = knownVaultItems.some((item) => item.path === selectedVaultPath);
    if (!stillKnown) {
      setSelectedVaultPath(vaultPath || knownVaultItems[0]?.path || '');
    }
  }, [vaultPath, knownVaultItems, selectedVaultPath]);

  const prevVaultPathRef = useRef(vaultPath);
  useEffect(() => {
    if (vaultPath && vaultPath !== prevVaultPathRef.current) {
      setSelectedVaultPath(vaultPath);
    }
    prevVaultPathRef.current = vaultPath;
  }, [vaultPath]);

  const effectiveSelectedVaultPath = selectedVaultPath || vaultPath || '';
  const selectedVaultItem = useMemo(
    () =>
      knownVaultItems.find((item) => item.path === effectiveSelectedVaultPath) ?? null,
    [knownVaultItems, effectiveSelectedVaultPath]
  );

  const selectedSyncMode: VaultSyncMode = useMemo(() => {
    if (!effectiveSelectedVaultPath) return 'local';
    if (typeof getVaultSyncConfig === 'function') {
      return getVaultSyncConfig(effectiveSelectedVaultPath)?.mode ?? 'local';
    }
    return vaultSyncConfigs?.[effectiveSelectedVaultPath]?.mode ?? 'local';
  }, [getVaultSyncConfig, vaultSyncConfigs, effectiveSelectedVaultPath]);

  useEffect(() => {
    if (!open || activeTab !== 'vault') return;
    void refreshVaultSummaries?.();
  }, [open, activeTab, refreshVaultSummaries]);

  useEffect(() => {
    if (!open || activeTab !== 'vault' || !effectiveSelectedVaultPath) {
      setInspectedGitStatus(null);
      setIsLoadingSelectedGit(false);
      return;
    }
    if (effectiveSelectedVaultPath === vaultPath) {
      setInspectedGitStatus(gitStatus);
      setIsLoadingSelectedGit(false);
      return;
    }
    if (selectedSyncMode !== 'git') {
      setInspectedGitStatus(
        vaultSummaries?.[effectiveSelectedVaultPath]?.gitStatus ?? null
      );
      setIsLoadingSelectedGit(false);
      return;
    }

    let cancelled = false;
    setIsLoadingSelectedGit(true);
    void bridge
      .gitStatus(effectiveSelectedVaultPath)
      .then((status) => {
        if (cancelled) return;
        setInspectedGitStatus(status);
      })
      .catch(() => {
        if (cancelled) return;
        setInspectedGitStatus(null);
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingSelectedGit(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    activeTab,
    effectiveSelectedVaultPath,
    vaultPath,
    gitStatus,
    selectedSyncMode,
    vaultSummaries,
  ]);

  const selectedGitStatus: GitStatusInfo | null =
    effectiveSelectedVaultPath === vaultPath ? gitStatus : inspectedGitStatus;

  useEffect(() => {
    setSyncFeedback(null);
  }, [
    effectiveSelectedVaultPath,
    selectedSyncMode,
    selectedGitStatus?.isRepo,
    selectedGitStatus?.branch,
    selectedGitStatus?.dirtyCount,
    selectedGitStatus?.ahead,
    selectedGitStatus?.behind,
  ]);

  const providers = useAgentStore((s) => s.providers);
  const activeProvider = useAgentStore((s) => s.activeProvider);
  const setActiveProvider = useAgentStore((s) => s.setActiveProvider);
  const permissionMode = useAgentStore((s) => s.permissionMode);
  const setPermissionMode = useAgentStore((s) => s.setPermissionMode);
  const isAgentStreaming = useAgentStore((s) => s.isStreaming);

  useEffect(() => {
    if (isAgentStreaming) {
      setConfirmClearSnapshots(false);
      setProviderMenuPos(null);
      setPermissionMenuPos(null);
    }
  }, [isAgentStreaming]);

  useEffect(() => {
    if (!open || activeTab !== 'vault') {
      setConfirmClearChat(false);
      setConfirmClearSnapshots(false);
      return;
    }
    if (!vaultPath) {
      setChatUsage(null);
      setSnapshotUsage(null);
      return;
    }

    let cancelled = false;
    setStorageFeedback(null);
    void Promise.all([
      bridge.getChatHistoryStorageUsage(vaultPath),
      bridge.getSnapshotStorageUsage(vaultPath),
    ])
      .then(([chatInfo, snapInfo]) => {
        if (cancelled) return;
        setChatUsage(chatInfo);
        setSnapshotUsage(snapInfo);
      })
      .catch((err) => {
        if (cancelled) return;
        setStorageFeedback(
          `读取存储占用失败：${err instanceof Error ? err.message : String(err)}`
        );
      });

    return () => {
      cancelled = true;
    };
  }, [open, activeTab, vaultPath]);

  const chatTotalBytes = chatUsage?.totalBytes ?? 0;
  const chatFileCount = chatUsage?.fileCount ?? 0;
  const hasClearableChat =
    Boolean(vaultPath) &&
    (chatTotalBytes > 0 || chatFileCount > 0 || (chatUsage?.cleanableBytes ?? 0) > 0);

  const snapshotTotalBytes = snapshotUsage?.totalBytes ?? 0;
  const snapshotFileCount = snapshotUsage?.fileCount ?? 0;
  const hasClearableSnapshots =
    Boolean(vaultPath) &&
    (snapshotTotalBytes > 0 ||
      snapshotFileCount > 0 ||
      (snapshotUsage?.cleanableBytes ?? 0) > 0);

  const handleConfirmClearChat = async () => {
    if (!vaultPath || isClearingChat) return;
    setIsClearingChat(true);
    setStorageFeedback(null);
    try {
      const refreshed = await useAgentStore
        .getState()
        .clearAllVaultConversations(vaultPath);
      setChatUsage(refreshed);
      setConfirmClearChat(false);
    } catch (err) {
      setStorageFeedback(
        `清理 AI 对话历史失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setIsClearingChat(false);
    }
  };

  const handleConfirmClearSnapshots = async () => {
    if (!vaultPath || isClearingSnapshots || isAgentStreaming) return;
    setIsClearingSnapshots(true);
    setStorageFeedback(null);
    try {
      const refreshed = await bridge.clearSnapshotStorage(vaultPath);
      setSnapshotUsage(refreshed);
      setConfirmClearSnapshots(false);
    } catch (err) {
      setStorageFeedback(
        `清理 AI 撤销快照失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setIsClearingSnapshots(false);
    }
  };

  const isGitClean =
    !!gitStatus &&
    gitStatus.dirtyCount === 0 &&
    gitStatus.ahead === 0 &&
    gitStatus.behind === 0;

  const vaultBasename = vaultPath
    ? vaultPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
    : '';
  const footerText = vaultBasename
    ? `${vaultBasename} · ${isIcloudDrive ? 'iCloud .md' : '本地 .md'}`
    : '本地 .md · 原文件直读';
  const footerDotClass = !vaultPath
    ? 'is-idle'
    : gitStatus?.isRepo && !isGitClean
      ? 'is-warning'
      : 'is-ok';

  const updateHoveredNavByClientY = useCallback(
    (navEl: HTMLElement, clientY: number) => {
      if (!Number.isFinite(clientY)) return;
      const rect = navEl.getBoundingClientRect();
      const y = clientY - rect.top;
      const totalHeight =
        visibleNavTabs.length * SETTINGS_NAV_PITCH - SETTINGS_NAV_ROW_GAP;
      if (!Number.isFinite(y) || y < 0 || y > totalHeight) {
        setHoveredNavIndex(null);
        return;
      }
      setHoveredNavIndex(
        Math.min(
          Math.max(0, Math.floor(y / SETTINGS_NAV_PITCH)),
          visibleNavTabs.length - 1
        )
      );
    },
    [visibleNavTabs.length]
  );

  const handleNavPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      updateHoveredNavByClientY(e.currentTarget, e.clientY);
    },
    [updateHoveredNavByClientY]
  );

  const handleNavMouseMove = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      updateHoveredNavByClientY(e.currentTarget, e.clientY);
    },
    [updateHoveredNavByClientY]
  );

  const handleNavKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      const currentIndex = visibleNavTabs.findIndex((tab) => tab.id === activeTab);
      if (currentIndex === -1) return;

      let nextIndex: number | null = null;
      if (e.key === 'ArrowDown') {
        nextIndex = (currentIndex + 1) % visibleNavTabs.length;
      } else if (e.key === 'ArrowUp') {
        nextIndex = (currentIndex - 1 + visibleNavTabs.length) % visibleNavTabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = visibleNavTabs.length - 1;
      }

      if (nextIndex === null) return;
      e.preventDefault();
      setActiveTab(visibleNavTabs[nextIndex].id);
      navItemRefs.current[nextIndex]?.focus();
    },
    [activeTab, visibleNavTabs]
  );

  const isSelectedGitClean =
    !!selectedGitStatus &&
    selectedGitStatus.dirtyCount === 0 &&
    selectedGitStatus.ahead === 0 &&
    selectedGitStatus.behind === 0;

  const gitStatusDesc = (() => {
    if (!effectiveSelectedVaultPath) return '请先选择或添加一个 Vault';
    if (isLoadingSelectedGit) return '正在检测 Git 仓库状态…';
    if (!selectedGitStatus?.isRepo) return '该目录不是 Git 仓库';
    if (syncFeedback) return syncFeedback;
    const parts: string[] = [];
    if (selectedGitStatus.dirtyCount > 0) {
      parts.push(`${selectedGitStatus.dirtyCount} 处未提交变更`);
    }
    if (selectedGitStatus.ahead > 0) {
      parts.push(`领先远端 ${selectedGitStatus.ahead} 个提交`);
    }
    if (selectedGitStatus.behind > 0) {
      parts.push(`落后远端 ${selectedGitStatus.behind} 个提交`);
    }
    return parts.length > 0 ? parts.join(' · ') : '工作区干净 · 与远端同步';
  })();

  const handleAddVault = async () => {
    if (typeof addVaultFromPicker !== 'function') return;
    const addedPath = await addVaultFromPicker({ switchTo: false });
    if (addedPath) {
      setSelectedVaultPath(addedPath);
      void refreshVaultSummaries?.();
    }
  };

  const handleSyncNow = async () => {
    if (isSyncing || !effectiveSelectedVaultPath || !selectedGitStatus?.isRepo) return;
    setIsSyncing(true);
    setSyncFeedback(null);
    try {
      const res =
        typeof syncVaultGit === 'function'
          ? await syncVaultGit(effectiveSelectedVaultPath)
          : await syncGit();
      if (effectiveSelectedVaultPath !== vaultPath) {
        try {
          const refreshed = await bridge.gitStatus(effectiveSelectedVaultPath);
          setInspectedGitStatus(refreshed);
        } catch {
          // Ignore refresh errors after sync
        }
      }
      setSyncFeedback(res?.summary || '已完成同步');
    } catch (err) {
      setSyncFeedback(`同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsSyncing(false);
    }
  };

  const providerOptions =
    providers.length > 0
      ? providers.map((p) => ({
          id: p.id,
          label: p.available
            ? p.label
            : p.id === 'tivano'
              ? `${p.label}（需要安装并更新 Tivano）`
              : `${p.label}（未检测到）`,
        }))
      : FALLBACK_PROVIDERS;

  const activeProviderLabel =
    providerOptions.find((opt) => opt.id === activeProvider)?.label ??
    activeProvider;

  const providerMenuItems: ContextMenuItem[] = providerOptions.map((opt) => ({
    id: opt.id,
    label: opt.label,
    checked: opt.id === activeProvider,
    onSelect: () => setActiveProvider(opt.id),
  }));

  const fullAccessSupported = supportsProviderFullAccess(
    activeProvider,
    providers
  );
  const effectivePermissionMode: AgentPermissionMode = fullAccessSupported
    ? permissionMode
    : 'vault_only';

  const activePermissionLabel =
    PERMISSION_MODE_OPTIONS.find((opt) => opt.id === effectivePermissionMode)
      ?.label ?? '完全访问';

  const permissionMenuItems: ContextMenuItem[] = PERMISSION_MODE_OPTIONS.map(
    (opt) => {
      const disabled = opt.id === 'full_access' && !fullAccessSupported;
      return {
        id: opt.id,
        label: disabled ? `${opt.menuLabel} · 需更新 Tivano` : opt.menuLabel,
        checked: opt.id === effectivePermissionMode,
        disabled,
        onSelect: () => {
          if (!disabled) {
            setPermissionMode(opt.id);
          }
        },
      };
    }
  );

  return (
    <section
      className={`beread-settings-overlay${open ? ' is-open' : ''}`}
      aria-label="应用设置"
      aria-hidden={!open}
    >
      <div className="beread-settings-drag-bar" data-tauri-drag-region />

      <div className="beread-settings-tray-slot">
        <div className="beread-settings-tray">
          <button
            type="button"
            className="beread-settings-back-btn"
            onClick={onClose}
            title="返回阅读工作区 (Esc)"
            aria-label="返回主界面"
            tabIndex={open ? 0 : -1}
          >
            <span className="beread-settings-back-mark" aria-hidden="true">
              <SettingsBackMark />
            </span>
            <span className="beread-settings-back-label">主界面</span>
          </button>

          <nav
            className={`beread-settings-nav${hoveredNavIndex !== null ? ' is-hovering' : ''}`}
            role="tablist"
            aria-orientation="vertical"
            aria-label="设置分类"
            onPointerMove={handleNavPointerMove}
            onMouseMove={handleNavMouseMove}
            onPointerLeave={() => setHoveredNavIndex(null)}
            onMouseLeave={() => setHoveredNavIndex(null)}
            onKeyDown={handleNavKeyDown}
          >
            {visibleNavTabs.map((tab, index) => {
              const active = activeTab === tab.id;
              const showUpdateDot = tab.id === 'version' && hasVersionUpdateDot;
              const hoverDistance =
                hoveredNavIndex !== null
                  ? Math.abs(index - hoveredNavIndex)
                  : null;
              const isHovered = hoverDistance === 0;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    navItemRefs.current[index] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-hover-distance={
                    hoverDistance !== null && hoverDistance <= 1
                      ? String(hoverDistance)
                      : undefined
                  }
                  className={`beread-settings-nav-item${active ? ' is-active' : ''}${isHovered ? ' is-hovered' : ''}`}
                  onMouseEnter={() => setHoveredNavIndex(index)}
                  onClick={() => setActiveTab(tab.id)}
                  tabIndex={open ? (active ? 0 : -1) : -1}
                >
                  <span className="beread-settings-nav-label">{tab.label}</span>
                  {showUpdateDot && (
                    <span
                      className="beread-update-dot"
                      aria-label="有可用更新"
                    />
                  )}
                </button>
              );
            })}
            <div className="beread-settings-tick-scale" aria-hidden="true">
              {visibleNavTabs.map((tab, index) => {
                const active = activeTab === tab.id;
                const distance =
                  hoveredNavIndex !== null
                    ? Math.abs(index - hoveredNavIndex)
                    : null;
                const tickState =
                  distance === 0
                    ? 'hovered'
                    : active
                      ? 'active'
                      : distance === 1
                        ? 'neighbor'
                        : 'far';
                return (
                  <React.Fragment key={tab.id}>
                    <span
                      className={`beread-settings-tick-major is-${tickState}`}
                      style={{
                        top: `${index * SETTINGS_NAV_PITCH + (SETTINGS_NAV_ROW_HEIGHT - 2) / 2}px`,
                      }}
                    />
                    {index < visibleNavTabs.length - 1 && (
                      <span
                        className="beread-settings-tick-minor"
                        style={{
                          top: `${index * SETTINGS_NAV_PITCH + SETTINGS_NAV_ROW_HEIGHT + (SETTINGS_NAV_ROW_GAP - 1.5) / 2}px`,
                        }}
                      />
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          </nav>

          <div
            className="beread-settings-tray-footer"
            title={vaultPath || '文档始终以纯本地 Markdown 文件存储在文件系统中'}
          >
            <span
              className={`beread-settings-footer-dot ${footerDotClass}`}
              aria-hidden="true"
            />
            <span className="beread-settings-footer-text">{footerText}</span>
          </div>
        </div>
      </div>

      <div ref={detailScrollRef} className="beread-settings-detail-scroll">
        <div className="beread-settings-detail-inner">
          {activeTab === 'appearance' && (
            <div className="beread-settings-panel" role="tabpanel">
              <h2 className="beread-settings-page-title">外观</h2>

              <div className="beread-settings-section">
                <h3 className="beread-settings-section-title">明暗模式</h3>
                <div className="beread-settings-card">
                  <div className="beread-settings-row">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">界面外观</div>
                      <div className="beread-settings-row-desc">
                        切换浅色或深色界面，或自动跟随 macOS 系统设置
                      </div>
                    </div>
                    <div
                      className="beread-mac-segmented"
                      role="radiogroup"
                      aria-label="明暗模式"
                    >
                      {COLOR_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={colorMode === opt.id}
                          className={`beread-mac-segmented-btn${colorMode === opt.id ? ' is-active' : ''}`}
                          onClick={() => setColorMode(opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              <div className="beread-settings-section">
                <h3 className="beread-settings-section-title">页面与顶栏</h3>
                <div className="beread-settings-card">
                  <div className="beread-settings-row">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">页宽</div>
                      <div className="beread-settings-row-desc">
                        控制正文的最大宽度
                      </div>
                    </div>
                    <div
                      className="beread-mac-segmented"
                      role="radiogroup"
                      aria-label="页宽"
                    >
                      {PAGE_WIDTH_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={pageWidth === opt.id}
                          className={`beread-mac-segmented-btn${pageWidth === opt.id ? ' is-active' : ''}`}
                          onClick={() => setPageWidth(opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="beread-settings-row">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">窗口不透明度</div>
                      <div className="beread-settings-row-desc">
                        主窗口背景可调，侧栏保持相对稳定；0% 为透明磨砂，100% 为实色背景
                      </div>
                    </div>
                    <PanelOpacityControl open={open} />
                  </div>

                  <div className="beread-settings-row">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">顶栏自动隐藏</div>
                      <div className="beread-settings-row-desc">
                        向下滚动阅读时自动收起顶栏，上滚或光标移至顶部边缘时重新显示
                      </div>
                    </div>
                    <button
                      type="button"
                      className="beread-mac-switch"
                      role="switch"
                      aria-checked={topBarAutoHide}
                      aria-label="顶栏自动隐藏"
                      onClick={() => setTopBarAutoHide(!topBarAutoHide)}
                    >
                      <span className="beread-mac-switch-knob" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'ai' && (
            <div className="beread-settings-panel" role="tabpanel">
              <h2 className="beread-settings-page-title">AI 助手</h2>

              <div className="beread-settings-section">
                <h3 className="beread-settings-section-title">默认后端</h3>
                <div className="beread-settings-card">
                  <div className="beread-settings-row">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">默认助手</div>
                      <div className="beread-settings-row-desc">
                        选择执行文档问答与编辑的本地 CLI 后端
                      </div>
                    </div>
                    <button
                      type="button"
                      ref={providerBtnRef}
                      className={`beread-provider-picker-btn${providerMenuPos !== null ? ' is-open' : ''}`}
                      aria-label="默认助手"
                      aria-haspopup="menu"
                      aria-expanded={providerMenuPos !== null}
                      disabled={isAgentStreaming}
                      title={
                        isAgentStreaming
                          ? 'AI 正在回复，完成后可切换默认助手'
                          : undefined
                      }
                      onClick={(e) => {
                        if (isAgentStreaming) return;
                        setPermissionMenuPos(null);
                        if (providerMenuPos !== null) {
                          setProviderMenuPos(null);
                          return;
                        }
                        const rect = e.currentTarget.getBoundingClientRect();
                        setProviderMenuPos({
                          x: rect.left,
                          y: rect.bottom + 6,
                        });
                      }}
                    >
                      <span>{activeProviderLabel}</span>
                      <ChevronDownIcon size={12} />
                    </button>
                  </div>

                  <div className="beread-settings-row">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">访问权限</div>
                      <div className="beread-settings-row-desc">
                        控制 AI 助手是否可访问当前库以外的外部目录及执行本地命令
                      </div>
                    </div>
                    <button
                      type="button"
                      ref={permissionBtnRef}
                      className={`beread-provider-picker-btn${permissionMenuPos !== null ? ' is-open' : ''}`}
                      aria-label="访问权限"
                      aria-haspopup="menu"
                      aria-expanded={permissionMenuPos !== null}
                      disabled={isAgentStreaming}
                      title={
                        isAgentStreaming
                          ? 'AI 正在回复，完成后可切换访问权限'
                          : undefined
                      }
                      onClick={(e) => {
                        if (isAgentStreaming) return;
                        setProviderMenuPos(null);
                        if (permissionMenuPos !== null) {
                          setPermissionMenuPos(null);
                          return;
                        }
                        const rect = e.currentTarget.getBoundingClientRect();
                        setPermissionMenuPos({
                          x: rect.left,
                          y: rect.bottom + 6,
                        });
                      }}
                    >
                      <span>{activePermissionLabel}</span>
                      <ChevronDownIcon size={12} />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'vault' && (
            <div className="beread-settings-panel" role="tabpanel">
              <h2 className="beread-settings-page-title">Vault 管理</h2>

              <div className="beread-settings-section">
                <div className="beread-settings-section-head">
                  <h3 className="beread-settings-section-title">当前工作库与已添加的 Vault</h3>
                  <button
                    type="button"
                    className="beread-mac-btn"
                    onClick={() => {
                      void handleAddVault();
                    }}
                  >
                    <PlusSmallIcon size={13} />
                    <span>添加 Vault…</span>
                  </button>
                </div>

                <div className="beread-settings-card" role="listbox" aria-label="已添加的 Vault">
                  {knownVaultItems.length === 0 ? (
                    <div className="beread-settings-row">
                      <div className="beread-settings-row-info">
                        <div className="beread-settings-row-label">尚未添加 Vault</div>
                        <div className="beread-settings-row-desc">
                          点击右上角「添加 Vault…」选择一个本地 Markdown 目录；外观、AI 与快捷键为全局共享配置。
                        </div>
                      </div>
                    </div>
                  ) : (
                    knownVaultItems.map((item) => {
                      const isSelected = item.path === effectiveSelectedVaultPath;
                      const rowClass = [
                        'beread-settings-row',
                        'beread-vault-mgr-row',
                        item.isActive ? 'is-active' : '',
                        isSelected ? 'is-selected' : '',
                      ]
                        .filter(Boolean)
                        .join(' ');
                      return (
                        <div
                          key={item.path}
                          role="option"
                          aria-selected={isSelected}
                          tabIndex={0}
                          className={rowClass}
                          onClick={() => setSelectedVaultPath(item.path)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedVaultPath(item.path);
                            }
                          }}
                        >
                          <div className="beread-vault-mgr-main">
                            <div className="beread-vault-mgr-title-row">
                              <span className="beread-vault-mgr-name">{item.name}</span>
                              {item.isActive && (
                                <span className="beread-vault-mgr-pill is-current">
                                  当前使用
                                </span>
                              )}
                              {item.isIcloud && (
                                <span className="beread-vault-icloud-badge is-inline">
                                  iCloud
                                </span>
                              )}
                              {item.syncMode === 'git' && (
                                <span className="beread-vault-mgr-pill is-git">
                                  Git{item.gitStatus?.isRepo && item.gitStatus.branch ? ` · ${item.gitStatus.branch}` : ''}
                                </span>
                              )}
                              {!item.exists && (
                                <span className="beread-vault-mgr-pill is-warning">
                                  目录不存在
                                </span>
                              )}
                            </div>
                            <div className="beread-vault-mgr-path" title={item.path}>
                              {item.condensedPath}
                            </div>
                          </div>

                          <div
                            className="beread-vault-mgr-actions"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {!item.isActive && (
                              <button
                                type="button"
                                className="beread-mac-btn"
                                disabled={isSwitchingVault}
                                onClick={() => {
                                  void switchVault(item.path);
                                }}
                              >
                                切换至此库
                              </button>
                            )}
                            <button
                              type="button"
                              className={`beread-vault-mgr-icon-btn${item.isPinned ? ' is-pinned' : ''}`}
                              title={item.isPinned ? '取消固定' : '固定 Vault'}
                              aria-label={item.isPinned ? `取消固定 ${item.name}` : `固定 ${item.name}`}
                              aria-pressed={item.isPinned}
                              onClick={() => togglePinVault(item.path)}
                            >
                              <PinIcon size={13} />
                            </button>
                            {!item.isActive && (
                              <button
                                type="button"
                                className="beread-vault-mgr-icon-btn is-danger"
                                title="从列表移除"
                                aria-label={`从列表移除 ${item.name}`}
                                onClick={() => removeRecentVault(item.path)}
                              >
                                <CloseIcon size={12} />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="beread-settings-section">
                <div className="beread-settings-section-head">
                  <h3 className="beread-settings-section-title">同步方式</h3>
                  {selectedVaultItem && (
                    <span className="beread-vault-sync-scope-label">
                      正在配置：{selectedVaultItem.name}
                    </span>
                  )}
                </div>

                <div className="beread-settings-card">
                  <div className="beread-sync-mode-wrap">
                    <div
                      className="beread-sync-mode-grid"
                      role="radiogroup"
                      aria-label="同步方式"
                    >
                      {SYNC_MODE_OPTIONS.map((opt) => {
                        const checked = selectedSyncMode === opt.id;
                        const disabled =
                          Boolean(opt.disabled) || !effectiveSelectedVaultPath;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            aria-disabled={disabled}
                            disabled={disabled}
                            className={`beread-sync-mode-card${checked ? ' is-active' : ''}${opt.disabled ? ' is-reserved' : ''}`}
                            onClick={() => {
                              if (!disabled && effectiveSelectedVaultPath) {
                                setVaultSyncMode?.(effectiveSelectedVaultPath, opt.id);
                              }
                            }}
                          >
                            <div className="beread-sync-mode-card-head">
                              <span className="beread-sync-mode-title">{opt.title}</span>
                              {opt.badge && (
                                <span className="beread-sync-soon-badge">{opt.badge}</span>
                              )}
                            </div>
                            <span className="beread-sync-mode-desc">{opt.desc}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {selectedSyncMode === 'git' && effectiveSelectedVaultPath && (
                    <>
                      <div className="beread-settings-row">
                        <div className="beread-settings-row-info">
                          <div className="beread-settings-row-label">Git 分支状态</div>
                          <div className="beread-settings-row-desc">{gitStatusDesc}</div>
                        </div>
                        {selectedGitStatus?.isRepo && (
                          <span className="beread-git-branch-pill">
                            <span
                              className={`beread-git-dot${isSelectedGitClean ? ' is-clean' : ''}`}
                            />
                            <span>{selectedGitStatus.branch || 'HEAD'}</span>
                          </span>
                        )}
                      </div>

                      <div className="beread-settings-row">
                        <div className="beread-settings-row-info">
                          <div className="beread-settings-row-label">手动同步</div>
                          <div className="beread-settings-row-desc">
                            提交该 Vault 本地改动并与远端仓库拉取推送
                          </div>
                        </div>
                        <button
                          type="button"
                          className="beread-mac-btn is-primary"
                          disabled={
                            !selectedGitStatus?.isRepo || isSyncing || isLoadingSelectedGit
                          }
                          onClick={() => {
                            void handleSyncNow();
                          }}
                        >
                          {isSyncing ? '同步中…' : '立即同步'}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>

              <div className="beread-settings-section">
                <h3 className="beread-settings-section-title">附件与存储</h3>
                <div className="beread-settings-card">
                  <div className="beread-settings-row is-align-top">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">附件资源（assets）</div>
                      <div className="beread-settings-row-desc">
                        粘贴或插入的图片、视频与 PDF 统一归集至当前 Vault 根目录 assets/，保持笔记目录整洁
                      </div>
                    </div>
                    <button
                      type="button"
                      className="beread-mac-btn"
                      disabled={!vaultPath}
                      onClick={() => setAssetManagerOpen(true)}
                    >
                      管理附件…
                    </button>
                  </div>

                  <div className="beread-settings-row is-align-top">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">AI 对话历史</div>
                      <div className="beread-settings-row-desc is-storage-stat">
                        {chatUsage
                          ? `共 ${formatBytes(chatTotalBytes)}（${chatFileCount} 个会话文件）`
                          : vaultPath
                            ? '正在读取占用…'
                            : '未打开 Vault'}
                      </div>
                      <div className="beread-settings-row-desc">
                        保存在本地应用目录，不写入 Vault；默认最多保留 50 个会话或 30 天记录
                      </div>
                    </div>

                    <div className="beread-diag-row-actions">
                      {confirmClearChat ? (
                        <div className="beread-inline-confirm">
                          <button
                            type="button"
                            className="beread-mac-btn is-danger"
                            disabled={isClearingChat}
                            onClick={() => {
                              void handleConfirmClearChat();
                            }}
                          >
                            {isClearingChat ? '清理中…' : '确认清理'}
                          </button>
                          <button
                            type="button"
                            className="beread-mac-btn"
                            disabled={isClearingChat}
                            onClick={() => setConfirmClearChat(false)}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="beread-mac-btn"
                          disabled={!hasClearableChat || isClearingChat}
                          onClick={() => setConfirmClearChat(true)}
                        >
                          清理对话历史
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="beread-settings-row is-align-top">
                    <div className="beread-settings-row-info">
                      <div className="beread-settings-row-label">AI 撤销快照</div>
                      <div className="beread-settings-row-desc is-storage-stat">
                        {snapshotUsage
                          ? `共 ${formatBytes(snapshotTotalBytes)}（${snapshotFileCount} 个文件）`
                          : vaultPath
                            ? '正在读取占用…'
                            : '未打开 Vault'}
                      </div>
                      <div className="beread-settings-row-desc">
                        保存在 .beread/snapshots/ 目录，自动按最近 20 轮、7 天或 100 MB 上限清理
                      </div>
                    </div>

                    <div className="beread-diag-row-actions">
                      {confirmClearSnapshots ? (
                        <div className="beread-inline-confirm">
                          <button
                            type="button"
                            className="beread-mac-btn is-danger"
                            disabled={isClearingSnapshots || isAgentStreaming}
                            title={isAgentStreaming ? 'AI 正在回复，完成后可清理快照' : undefined}
                            onClick={() => {
                              void handleConfirmClearSnapshots();
                            }}
                          >
                            {isClearingSnapshots ? '清理中…' : '确认清理'}
                          </button>
                          <button
                            type="button"
                            className="beread-mac-btn"
                            disabled={isClearingSnapshots}
                            onClick={() => setConfirmClearSnapshots(false)}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="beread-mac-btn"
                          disabled={!hasClearableSnapshots || isClearingSnapshots || isAgentStreaming}
                          title={isAgentStreaming ? 'AI 正在回复，完成后可清理快照' : undefined}
                          onClick={() => setConfirmClearSnapshots(true)}
                        >
                          清理快照
                        </button>
                      )}
                    </div>
                  </div>

                  {storageFeedback && (
                    <div className="beread-blocker-notice is-error" role="alert">
                      <div className="beread-blocker-notice-line">{storageFeedback}</div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'shortcuts' && (
            <div className="beread-settings-panel" role="tabpanel">
              <h2 className="beread-settings-page-title">快捷键</h2>

              <div className="beread-settings-section">
                <h3 className="beread-settings-section-title">全局与文档导航</h3>
                <div className="beread-settings-card">
                  <table className="beread-shortcut-table">
                    <thead className="beread-sr-only">
                      <tr>
                        <th>操作</th>
                        <th>快捷键</th>
                      </tr>
                    </thead>
                    <tbody>
                      {SHORTCUTS_LIST.map((row) => (
                        <tr key={row.action}>
                          <td>{row.action}</td>
                          <td>
                            <span className="beread-kbd-cap">{row.keys}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {showDiagnosticsTab && activeTab === 'diagnostics' && (
            <Suspense fallback={null}>
              <DiagnosticsSettingsTab isOpen={open} />
            </Suspense>
          )}

          {activeTab === 'version' && (
            <Suspense fallback={null}>
              <VersionSettingsTab
                isOpen={open}
                onUnlockDiagnostics={handleUnlockDiagnostics}
              />
            </Suspense>
          )}
        </div>
      </div>

      <OverlayScrollbar
        scrollRef={detailScrollRef}
        topInset={8}
        bottomInset={14}
      />

      {providerMenuPos !== null && (
        <ContextMenu
          x={providerMenuPos.x}
          y={providerMenuPos.y}
          items={providerMenuItems}
          ariaLabel="默认助手"
          triggerRef={providerBtnRef}
          onClose={() => setProviderMenuPos(null)}
        />
      )}

      {permissionMenuPos !== null && (
        <ContextMenu
          x={permissionMenuPos.x}
          y={permissionMenuPos.y}
          items={permissionMenuItems}
          ariaLabel="访问权限"
          triggerRef={permissionBtnRef}
          onClose={() => setPermissionMenuPos(null)}
        />
      )}

      {assetManagerOpen && (
        <AssetManagerModal
          open
          onClose={() => setAssetManagerOpen(false)}
        />
      )}
    </section>
  );
};
