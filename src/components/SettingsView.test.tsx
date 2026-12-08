import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from '../services/bridge';
import {
  PANEL_OPACITY_DEFAULT,
  useVaultStore,
  type VaultState,
} from '../stores/vaultStore';
import { useAppMetaStore, type AppMetaState } from '../stores/appMetaStore';
import type {
  AppUpdateSnapshot,
  AvailableUpdateInfo,
  UpdateChannel,
  VaultAssetEntry,
  VaultSyncMode,
} from '../types';
import {
  AssetManagerModal,
  rewriteNoteAssetLinks,
  scanNoteReferences,
} from './AssetManagerModal';
import { SettingsView } from './SettingsView';

vi.mock('../services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/bridge')>();
  const emptyStorageUsage = {
    dirPath: '',
    totalBytes: 0,
    cleanableBytes: 0,
    fileCount: 0,
    cleanableCount: 0,
  };
  const fallbackUpdateSnapshot: AppUpdateSnapshot = {
    currentVersion: '0.1.0',
    currentBuild: 0,
    edition: 'release',
    runningChannel: 'stable',
    updateChannel: 'stable',
    allowsAppUpdates: false,
    autoUpdateEnabled: true,
    checkStatus: 'upToDate',
    lastCheckedAt: null,
    lastError: null,
    availableUpdate: null,
    stagedVersion: null,
    installProgress: {
      phase: 'idle',
      targetVersion: null,
      downloadedBytes: 0,
      totalBytes: null,
      fraction: 0,
      message: null,
    },
    whatsNew: null,
    changelogEntries: [],
    openVersionPageOnLaunch: false,
  };

  return {
    ...actual,
    isTauriRuntime: vi.fn(() => false),
    listVaultAssets: vi.fn(async () => []),
    readDocument: vi.fn(async (path: string) => ({ path, content: '', sha256: 'sha-empty' })),
    writeDocumentAtomic: vi.fn(async (path: string) => ({ path, sha256: 'sha-next' })),
    renameVaultEntry: vi.fn(async () => undefined),
    deleteVaultEntry: vi.fn(async () => undefined),
    deleteEmptyVaultDir: vi.fn(async () => true),
    listVaultTree: vi.fn(async () => []),
    gitStatus: vi.fn(async () => ({
      isRepo: false,
      branch: '',
      dirtyCount: 0,
      ahead: 0,
      behind: 0,
    })),
    getChatHistoryStorageUsage: vi.fn(async () => ({ ...emptyStorageUsage })),
    getSnapshotStorageUsage: vi.fn(async () => ({ ...emptyStorageUsage })),
    clearSnapshotStorage: vi.fn(async () => ({ ...emptyStorageUsage })),
    getLogInfo: vi.fn(async () => ({
      logDir: '',
      currentLogPath: '',
      level: 'info' as const,
      totalBytes: 0,
      cleanableBytes: 0,
      fileCount: 0,
      cleanableCount: 0,
    })),
    getUpdateCacheUsage: vi.fn(async () => ({ ...emptyStorageUsage })),
    readRecentLogs: vi.fn(async () => []),
    getAppUpdateState: vi.fn(async () => ({ ...fallbackUpdateSnapshot })),
    checkForUpdates: vi.fn(async () => ({ ...fallbackUpdateSnapshot })),
    setUpdateChannel: vi.fn(async (channel: UpdateChannel) => ({
      ...fallbackUpdateSnapshot,
      updateChannel: channel,
    })),
    exportDiagnosticsLog: vi.fn(async () => '/tmp/beread-diagnostics.log'),
    logFrontendEvent: vi.fn(async () => undefined),
  };
});

const MOCK_AVAILABLE_UPDATE: AvailableUpdateInfo = {
  version: '0.2.0',
  build: 12,
  tagName: 'v0.2.0',
  name: 'BeRead 0.2.0',
  body: '### 新功能\n- 优化设置侧栏',
  publishedAt: '2026-12-01T00:00:00Z',
  releaseUrl: 'https://example.com/releases/v0.2.0',
  assetName: 'BeRead-0.2.0.dmg',
  downloadUrl: 'https://example.com/downloads/BeRead-0.2.0.dmg',
  assetSize: 1024 * 1024,
  sha256: null,
  prerelease: false,
  source: 'github',
};

function createUpdateSnapshot(
  overrides: Partial<AppUpdateSnapshot> = {}
): AppUpdateSnapshot {
  return {
    currentVersion: '0.1.0',
    currentBuild: 0,
    edition: 'release',
    runningChannel: 'stable',
    updateChannel: 'stable',
    allowsAppUpdates: false,
    autoUpdateEnabled: true,
    checkStatus: 'upToDate',
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
    availableUpdate: null,
    stagedVersion: null,
    installProgress: {
      phase: 'idle',
      targetVersion: null,
      downloadedBytes: 0,
      totalBytes: null,
      fraction: 0,
      message: null,
    },
    whatsNew: null,
    changelogEntries: [],
    openVersionPageOnLaunch: false,
    ...overrides,
  };
}

function resetStores() {
  useVaultStore.setState({
    vaultPath: '',
    vaultName: '',
    isIcloudDrive: false,
    gitStatus: null,
    recentPaths: [],
    pinnedVaults: [],
    vaultSummaries: {},
    vaultSyncConfigs: {},
    isSwitchingVault: false,
    tree: [],
    isDirty: false,
    tabDocs: {},
    colorMode: 'system',
    pageWidth: 'standard',
    topBarAutoHide: false,
    panelOpacity: PANEL_OPACITY_DEFAULT,
    refreshVaultSummaries: vi.fn(async () => undefined),
    getVaultSyncConfig: (targetPath?: string) => {
      const key = targetPath ?? useVaultStore.getState().vaultPath;
      return useVaultStore.getState().vaultSyncConfigs?.[key] ?? { mode: 'local' };
    },
    setVaultSyncMode: (targetPath: string, mode: VaultSyncMode) => {
      useVaultStore.setState((state) => ({
        vaultSyncConfigs: {
          ...(state.vaultSyncConfigs ?? {}),
          [targetPath]: { mode },
        },
      }));
    },
  } as Partial<VaultState>);

  useAppMetaStore.setState({
    updateState: null,
    isCheckingUpdate: false,
    isInstallingUpdate: false,
    updateActionError: null,
    diagnosticsError: null,
    logInfo: null,
    updateCacheUsage: null,
    recentLogs: [],
    isLoadingLogs: false,
    isCleaningLogs: false,
    isCleaningCache: false,
    hasPendingBlockEdit: false,
    initialized: false,
  } as Partial<AppMetaState>);
}

describe('SettingsView left sidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    try {
      localStorage.clear();
    } catch {
      // Ignore if storage is unavailable
    }
    resetStores();
  });

  afterEach(() => {
    cleanup();
    resetStores();
    try {
      localStorage.clear();
    } catch {
      // Ignore if storage is unavailable
    }
  });

  it('renders the back button with SettingsBackMark SVG and invokes onClose on click', () => {
    const onClose = vi.fn();
    render(<SettingsView open onClose={onClose} />);

    const backBtn = screen.getByRole('button', { name: '返回主界面' });
    expect(backBtn.getAttribute('aria-label')).toBe('返回主界面');
    expect(backBtn.textContent?.trim()).toBe('主界面');

    const backMark = backBtn.querySelector('.beread-settings-back-mark');
    expect(backMark).toBeTruthy();
    expect(backMark?.querySelector('svg')).toBeTruthy();

    fireEvent.click(backBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders the 5 user-facing text-only category tabs by default without 日志与诊断, switches active tab on click, and maintains roving tabIndex', () => {
    const { container, rerender } = render(<SettingsView open onClose={vi.fn()} />);

    const tablist = screen.getByRole('tablist');
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs).toHaveLength(5);
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      '外观',
      'AI 助手',
      'Vault 管理',
      '快捷键',
      '版本',
    ]);
    expect(within(tablist).queryByRole('tab', { name: '日志与诊断' })).toBeNull();

    const navItems = Array.from(container.querySelectorAll('.beread-settings-nav-item'));
    expect(navItems).toHaveLength(5);
    for (const item of navItems) {
      expect(item.querySelectorAll('svg')).toHaveLength(0);
    }

    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].classList.contains('is-active')).toBe(true);
    expect(tabs[0].tabIndex).toBe(0);
    for (let i = 1; i < tabs.length; i += 1) {
      expect(tabs[i].getAttribute('aria-selected')).toBe('false');
      expect(tabs[i].classList.contains('is-active')).toBe(false);
      expect(tabs[i].tabIndex).toBe(-1);
    }

    fireEvent.click(tabs[3]);
    expect(tabs[3].getAttribute('aria-selected')).toBe('true');
    expect(tabs[3].classList.contains('is-active')).toBe(true);
    expect(tabs[3].tabIndex).toBe(0);
    for (let i = 0; i < tabs.length; i += 1) {
      if (i === 3) continue;
      expect(tabs[i].getAttribute('aria-selected')).toBe('false');
      expect(tabs[i].classList.contains('is-active')).toBe(false);
      expect(tabs[i].tabIndex).toBe(-1);
    }
    expect(screen.getByRole('heading', { name: '快捷键' })).toBeTruthy();

    rerender(<SettingsView open={false} onClose={vi.fn()} />);
    for (const tab of tabs) {
      expect(tab.tabIndex).toBe(-1);
    }
  });

  it('supports ArrowDown, ArrowUp, Home, and End keyboard navigation with wrapping', () => {
    render(<SettingsView open onClose={vi.fn()} />);

    const tablist = screen.getByRole('tablist');
    const tabs = within(tablist).getAllByRole('tab');

    tabs[0].focus();
    expect(document.activeElement).toBe(tabs[0]);

    // ArrowDown: 0 -> 1
    fireEvent.keyDown(tabs[0], { key: 'ArrowDown' });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(tabs[1]);

    // End: 1 -> 4
    fireEvent.keyDown(tabs[1], { key: 'End' });
    expect(tabs[4].getAttribute('aria-selected')).toBe('true');
    expect(tabs[1].getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(tabs[4]);

    // ArrowDown wraps from last to first (4 -> 0)
    fireEvent.keyDown(tabs[4], { key: 'ArrowDown' });
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[4].getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(tabs[0]);

    // ArrowUp wraps from first to last (0 -> 4)
    fireEvent.keyDown(tabs[0], { key: 'ArrowUp' });
    expect(tabs[4].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(tabs[4]);

    // ArrowUp: 4 -> 3
    fireEvent.keyDown(tabs[4], { key: 'ArrowUp' });
    expect(tabs[3].getAttribute('aria-selected')).toBe('true');
    expect(tabs[4].getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(tabs[3]);

    // Home: 3 -> 0
    fireEvent.keyDown(tabs[3], { key: 'Home' });
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[3].getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('tracks continuous pointer hover distances and tick classes, and clears state on pointerLeave', () => {
    const { container } = render(<SettingsView open onClose={vi.fn()} />);

    const nav = container.querySelector('.beread-settings-nav') as HTMLElement;
    expect(nav).toBeTruthy();
    const tabs = within(nav).getAllByRole('tab');
    const majorTicks = Array.from(
      container.querySelectorAll('.beread-settings-tick-major')
    );
    expect(majorTicks).toHaveLength(5);

    const rectSpy = vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      left: 0,
      right: 240,
      bottom: 244,
      width: 240,
      height: 144,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });

    try {
      expect(nav.classList.contains('is-hovering')).toBe(false);

      fireEvent.mouseMove(nav, { clientX: 80, clientY: 135 });

      expect(nav.classList.contains('is-hovering')).toBe(true);
      expect(tabs[1].getAttribute('data-hover-distance')).toBe('0');
      expect(tabs[0].getAttribute('data-hover-distance')).toBe('1');
      expect(tabs[2].getAttribute('data-hover-distance')).toBe('1');

      expect(majorTicks[0].classList.contains('is-active')).toBe(true);
      expect(majorTicks[1].classList.contains('is-hovered')).toBe(true);
      expect(majorTicks[2].classList.contains('is-neighbor')).toBe(true);
      expect(majorTicks[3].classList.contains('is-far')).toBe(true);
      expect(majorTicks[4].classList.contains('is-far')).toBe(true);

      fireEvent.mouseLeave(nav);

      expect(nav.classList.contains('is-hovering')).toBe(false);
      for (const tab of tabs) {
        expect(tab.getAttribute('data-hover-distance')).toBeNull();
      }
      expect(majorTicks[0].classList.contains('is-active')).toBe(true);
      for (const tick of majorTicks) {
        expect(tick.classList.contains('is-hovered')).toBe(false);
        expect(tick.classList.contains('is-neighbor')).toBe(false);
      }
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('shows .beread-update-dot on the 版本 tab only when availableUpdate is truthy and allowsAppUpdates is true', () => {
    render(<SettingsView open onClose={vi.fn()} />);

    const tablist = screen.getByRole('tablist');
    const tabs = within(tablist).getAllByRole('tab');
    const versionTab = tabs[4];
    expect(versionTab.textContent?.trim()).toBe('版本');

    // updateState is null
    expect(versionTab.querySelector('.beread-update-dot')).toBeNull();

    // allowsAppUpdates is true but availableUpdate is null
    act(() => {
      useAppMetaStore.setState({
        updateState: createUpdateSnapshot({
          allowsAppUpdates: true,
          availableUpdate: null,
        }),
      });
    });
    expect(versionTab.querySelector('.beread-update-dot')).toBeNull();

    // availableUpdate is present but allowsAppUpdates is false
    act(() => {
      useAppMetaStore.setState({
        updateState: createUpdateSnapshot({
          allowsAppUpdates: false,
          availableUpdate: MOCK_AVAILABLE_UPDATE,
        }),
      });
    });
    expect(versionTab.querySelector('.beread-update-dot')).toBeNull();

    // Both availableUpdate and allowsAppUpdates are truthy
    act(() => {
      useAppMetaStore.setState({
        updateState: createUpdateSnapshot({
          allowsAppUpdates: true,
          availableUpdate: MOCK_AVAILABLE_UPDATE,
          checkStatus: 'updateAvailable',
        }),
      });
    });
    expect(versionTab.querySelector('.beread-update-dot')).toBeTruthy();
    for (let i = 0; i < 4; i += 1) {
      expect(tabs[i].querySelector('.beread-update-dot')).toBeNull();
    }
  });

  it('updates tray footer text and status dot class across empty, local clean, iCloud, and dirty Git vault states', () => {
    const { container } = render(<SettingsView open onClose={vi.fn()} />);

    const getFooterAndDot = () => {
      const footer = container.querySelector('.beread-settings-tray-footer');
      const dot = container.querySelector('.beread-settings-footer-dot');
      expect(footer).toBeTruthy();
      expect(dot).toBeTruthy();
      return { footer: footer as HTMLElement, dot: dot as HTMLElement };
    };

    // Empty vault
    {
      const { footer, dot } = getFooterAndDot();
      expect(footer.textContent?.trim()).toContain('本地 .md · 原文件直读');
      expect(dot.classList.contains('is-idle')).toBe(true);
      expect(dot.classList.contains('is-ok')).toBe(false);
      expect(dot.classList.contains('is-warning')).toBe(false);
    }

    // Local clean vault
    act(() => {
      useVaultStore.setState({
        vaultPath: '/Users/test/Notes',
        vaultName: 'Notes',
        isIcloudDrive: false,
        gitStatus: null,
      });
    });
    {
      const { footer, dot } = getFooterAndDot();
      expect(footer.textContent?.trim()).toContain('Notes · 本地 .md');
      expect(dot.classList.contains('is-ok')).toBe(true);
      expect(dot.classList.contains('is-idle')).toBe(false);
      expect(dot.classList.contains('is-warning')).toBe(false);
    }

    // iCloud vault
    act(() => {
      useVaultStore.setState({
        vaultPath: '/Users/test/Library/Mobile Documents/com~apple~CloudDocs/Notes',
        vaultName: 'Notes',
        isIcloudDrive: true,
        gitStatus: null,
      });
    });
    {
      const { footer, dot } = getFooterAndDot();
      expect(footer.textContent?.trim()).toContain('Notes · iCloud .md');
      expect(dot.classList.contains('is-ok')).toBe(true);
      expect(dot.classList.contains('is-idle')).toBe(false);
      expect(dot.classList.contains('is-warning')).toBe(false);
    }

    // Dirty Git vault
    act(() => {
      useVaultStore.setState({
        vaultPath: '/Users/test/Notes',
        vaultName: 'Notes',
        isIcloudDrive: false,
        gitStatus: {
          isRepo: true,
          branch: 'main',
          dirtyCount: 2,
          ahead: 0,
          behind: 0,
        },
      });
    });
    {
      const { dot } = getFooterAndDot();
      expect(dot.classList.contains('is-warning')).toBe(true);
      expect(dot.classList.contains('is-ok')).toBe(false);
      expect(dot.classList.contains('is-idle')).toBe(false);
    }
  });

  it('keeps 日志与诊断 hidden by default, falls back from initialTab="diagnostics", unlocks after 5 version badge clicks, and resets on close', async () => {
    const { container, rerender } = render(
      <SettingsView open initialTab="diagnostics" onClose={vi.fn()} />
    );

    const tablist = screen.getByRole('tablist');
    expect(within(tablist).getAllByRole('tab')).toHaveLength(5);
    expect(within(tablist).queryByRole('tab', { name: '日志与诊断' })).toBeNull();

    // initialTab="diagnostics" falls back to appearance when not unlocked
    expect(within(tablist).getByRole('tab', { name: '外观' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    expect(screen.getByRole('heading', { name: '外观' })).toBeTruthy();

    // Switch to 版本 tab and click the version badge 4 times (still locked)
    fireEvent.click(within(tablist).getByRole('tab', { name: '版本' }));
    await screen.findByText('版本信息');

    const versionBadge = container.querySelector('.beread-version-pill.is-identity') as HTMLElement;
    expect(versionBadge).toBeTruthy();

    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(versionBadge);
    }
    expect(within(tablist).queryByRole('tab', { name: '日志与诊断' })).toBeNull();

    // 5th click unlocks 日志与诊断 for the current modal session
    fireEvent.click(versionBadge);
    const diagnosticsTab = within(tablist).getByRole('tab', { name: '日志与诊断' });
    expect(diagnosticsTab).toBeTruthy();
    expect(within(tablist).getAllByRole('tab')).toHaveLength(6);

    fireEvent.click(diagnosticsTab);
    expect(diagnosticsTab.getAttribute('aria-selected')).toBe('true');
    await screen.findByRole('heading', { name: '日志与诊断' });

    // Closing and reopening resets session-only unlock and falls back to appearance
    rerender(<SettingsView open={false} onClose={vi.fn()} />);
    rerender(<SettingsView open onClose={vi.fn()} />);

    expect(within(tablist).getAllByRole('tab')).toHaveLength(5);
    expect(within(tablist).queryByRole('tab', { name: '日志与诊断' })).toBeNull();
    expect(within(tablist).getByRole('tab', { name: '外观' }).getAttribute('aria-selected')).toBe(
      'true'
    );
  });

  it('shows 日志与诊断 when enableDevDiagnostics is explicitly opted in', async () => {
    render(
      <SettingsView
        open
        initialTab="diagnostics"
        enableDevDiagnostics
        onClose={vi.fn()}
      />
    );

    const tablist = screen.getByRole('tablist');
    expect(within(tablist).getAllByRole('tab')).toHaveLength(6);
    const diagnosticsTab = within(tablist).getByRole('tab', { name: '日志与诊断' });
    expect(diagnosticsTab.getAttribute('aria-selected')).toBe('true');
    await screen.findByRole('heading', { name: '日志与诊断' });
  });

  it('renders Vault 管理 without 更换目录…, supports multi-vault switching, per-vault sync modes, disabled S3, and 管理附件…', async () => {
    const activeVault = '/Users/reader/Notes';
    const secondVault = '/Users/reader/WorkDocs';
    const switchVaultMock = vi.fn(async () => true);
    const togglePinVaultMock = vi.fn();
    const removeRecentVaultMock = vi.fn();
    const addVaultFromPickerMock = vi.fn(async () => null);
    const syncVaultGitMock = vi.fn(async () => ({
      committed: true,
      pulled: true,
      pushed: true,
      summary: '已同步 WorkDocs',
    }));
    const setVaultSyncModeSpy = vi.fn((targetPath: string, mode: VaultSyncMode) => {
      useVaultStore.setState((state) => ({
        vaultSyncConfigs: {
          ...(state.vaultSyncConfigs ?? {}),
          [targetPath]: { mode },
        },
      }));
    });

    vi.mocked(bridge.gitStatus).mockResolvedValueOnce({
      isRepo: true,
      branch: 'docs-main',
      dirtyCount: 1,
      ahead: 2,
      behind: 0,
    });

    useVaultStore.setState({
      vaultPath: activeVault,
      vaultName: 'Notes',
      isIcloudDrive: true,
      gitStatus: null,
      recentPaths: [activeVault, secondVault],
      pinnedVaults: [activeVault],
      vaultSummaries: {
        [activeVault]: {
          path: activeVault,
          rootPath: activeVault,
          name: 'Notes',
          exists: true,
          isIcloudDrive: true,
          gitStatus: null,
        },
        [secondVault]: {
          path: secondVault,
          rootPath: secondVault,
          name: 'WorkDocs',
          exists: true,
          isIcloudDrive: false,
          gitStatus: { isRepo: true, branch: 'docs-main', dirtyCount: 1, ahead: 2, behind: 0 },
        },
      },
      vaultSyncConfigs: {
        [activeVault]: { mode: 'local' },
        [secondVault]: { mode: 'git' },
      },
      switchVault: switchVaultMock,
      togglePinVault: togglePinVaultMock,
      removeRecentVault: removeRecentVaultMock,
      addVaultFromPicker: addVaultFromPickerMock,
      syncVaultGit: syncVaultGitMock,
      setVaultSyncMode: setVaultSyncModeSpy,
    } as Partial<VaultState>);

    render(<SettingsView open initialTab="vault" onClose={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'Vault 管理' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '更换目录…' })).toBeNull();

    // Add Vault calls addVaultFromPicker({ switchTo: false })
    fireEvent.click(screen.getByRole('button', { name: '添加 Vault…' }));
    await waitFor(() => {
      expect(addVaultFromPickerMock).toHaveBeenCalledWith({ switchTo: false });
    });

    const vaultList = screen.getByRole('listbox', { name: '已添加的 Vault' });
    const vaultOptions = within(vaultList).getAllByRole('option');
    expect(vaultOptions).toHaveLength(2);
    expect(vaultOptions[0].textContent).toContain('Notes');
    expect(vaultOptions[0].textContent).toContain('当前使用');
    expect(vaultOptions[1].textContent).toContain('WorkDocs');

    // Sync radio cards include local, git, and disabled S3 with 即将支持
    const syncGroup = screen.getByRole('radiogroup', { name: '同步方式' });
    const localRadio = within(syncGroup).getByRole('radio', { name: /本地 \/ 系统云盘/ });
    const gitRadio = within(syncGroup).getByRole('radio', { name: /Git 仓库同步/ });
    const s3Radio = within(syncGroup).getByRole('radio', { name: /S3 对象存储/ }) as HTMLButtonElement;
    expect(localRadio.getAttribute('aria-checked')).toBe('true');
    expect(s3Radio.disabled).toBe(true);
    expect(s3Radio.textContent).toContain('即将支持');

    // Select second (non-active) vault to inspect its Git status via bridge.gitStatus(secondVault)
    fireEvent.click(vaultOptions[1]);
    await waitFor(() => {
      expect(bridge.gitStatus).toHaveBeenCalledWith(secondVault);
      expect(screen.getByText('docs-main')).toBeTruthy();
    });
    expect(gitRadio.getAttribute('aria-checked')).toBe('true');

    // Trigger sync on selected non-active vault
    fireEvent.click(screen.getByRole('button', { name: '立即同步' }));
    await waitFor(() => {
      expect(syncVaultGitMock).toHaveBeenCalledWith(secondVault);
    });

    // Switch second vault sync mode back to local
    fireEvent.click(localRadio);
    expect(setVaultSyncModeSpy).toHaveBeenCalledWith(secondVault, 'local');

    // Vault row actions: switch, pin, remove
    fireEvent.click(within(vaultOptions[1]).getByRole('button', { name: '切换至此库' }));
    expect(switchVaultMock).toHaveBeenCalledWith(secondVault);

    fireEvent.click(within(vaultOptions[1]).getByRole('button', { name: '固定 WorkDocs' }));
    expect(togglePinVaultMock).toHaveBeenCalledWith(secondVault);

    fireEvent.click(within(vaultOptions[1]).getByRole('button', { name: '从列表移除 WorkDocs' }));
    expect(removeRecentVaultMock).toHaveBeenCalledWith(secondVault);

    // Asset management entry opens AssetManagerModal
    fireEvent.click(screen.getByRole('button', { name: '管理附件…' }));
    expect(await screen.findByRole('dialog', { name: '管理附件资源' })).toBeTruthy();
  });

  it('scans and rewrites reference-style Markdown asset definitions while skipping fenced code blocks', () => {
    const vaultRoot = '/Users/reader/Notes';
    const notePath = `${vaultRoot}/guides/intro.md`;
    const asset: VaultAssetEntry = {
      name: 'cover.png',
      path: `${vaultRoot}/guides/assets/cover.png`,
      relPath: 'guides/assets/cover.png',
      sizeBytes: 2048,
      modifiedMs: 1700000000000,
      inRootAssets: false,
    };
    const byAbs = new Map([[asset.path, asset]]);
    const byRel = new Map([[asset.relPath.toLowerCase(), asset]]);
    const byBase = new Map([['cover.png', [asset]]]);

    const markdown = [
      '# Intro',
      '![Hero][hero]',
      '',
      '```markdown',
      '[hero]: ./assets/cover.png "Code Sample"',
      '```',
      '',
      '[hero]: ./assets/cover.png "Hero Cover"',
      '',
    ].join('\n');

    const refs = scanNoteReferences(markdown, notePath, vaultRoot, byAbs, byRel, byBase);
    expect(Array.from(refs)).toEqual([asset.path]);

    const codeOnly = ['```markdown', '[hero]: ./assets/cover.png', '```'].join('\n');
    expect(
      scanNoteReferences(codeOnly, notePath, vaultRoot, byAbs, byRel, byBase).size
    ).toBe(0);

    const movedRec = {
      oldAsset: asset,
      newAbsPath: `${vaultRoot}/assets/cover.png`,
      newRelPath: 'assets/cover.png',
      newName: 'cover.png',
    };
    const rewritten = rewriteNoteAssetLinks(
      markdown,
      notePath,
      vaultRoot,
      new Map([[asset.path, movedRec]]),
      new Map([[asset.relPath.toLowerCase(), movedRec]]),
      new Map([['cover.png', [movedRec]]])
    );

    expect(rewritten).toContain('[hero]: ../assets/cover.png "Hero Cover"');
    expect(rewritten).toContain('```markdown\n[hero]: ./assets/cover.png "Code Sample"\n```');
  });

  it('consolidates scattered media safely: flushes dirty tabs with verified sha256, ignores non-media files, cleans via deleteEmptyVaultDir, and rolls back moves on write failure', async () => {
    const vaultRoot = '/Users/reader/Notes';
    const notePath = `${vaultRoot}/sub/post.md`;
    const scatteredPng: VaultAssetEntry = {
      name: 'diagram.png',
      path: `${vaultRoot}/sub/assets/diagram.png`,
      relPath: 'sub/assets/diagram.png',
      sizeBytes: 1024,
      modifiedMs: 1700000000000,
      inRootAssets: false,
    };
    const nonMediaScript: VaultAssetEntry = {
      name: 'build.sh',
      path: `${vaultRoot}/sub/assets/build.sh`,
      relPath: 'sub/assets/build.sh',
      sizeBytes: 128,
      modifiedMs: 1700000000000,
      inRootAssets: false,
    };

    const initialBody = '# Post\n\n![Diagram][fig]\n\n[fig]: ./assets/diagram.png\n';
    let diskDoc = { content: initialBody, sha256: 'sha-disk-before-flush' };

    vi.mocked(bridge.listVaultAssets).mockResolvedValue([scatteredPng, nonMediaScript]);
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => ({
      path,
      ...diskDoc,
    }));
    vi.mocked(bridge.renameVaultEntry).mockClear();
    vi.mocked(bridge.writeDocumentAtomic).mockClear();
    vi.mocked(bridge.deleteEmptyVaultDir).mockClear();
    vi.mocked(bridge.deleteVaultEntry).mockClear();

    const saveSurgicalMock = vi.fn(async (target?: string) => {
      expect(target).toBe(notePath);
      diskDoc = {
        content: `${initialBody}\nEdited paragraph\n`,
        sha256: 'sha-flushed-v2',
      };
      useVaultStore.setState({
        content: diskDoc.content,
        savedContent: diskDoc.content,
        lastDiskContent: diskDoc.content,
        sha256: diskDoc.sha256,
        isDirty: false,
      });
      return true;
    });

    useVaultStore.setState({
      vaultPath: vaultRoot,
      vaultName: 'Notes',
      tree: [
        {
          name: 'sub',
          path: `${vaultRoot}/sub`,
          isDir: true,
          children: [
            { name: 'post.md', path: notePath, isDir: false, isMarkdown: true },
          ],
        },
      ],
      activePath: notePath,
      content: `${initialBody}\nEdited paragraph\n`,
      savedContent: initialBody,
      lastDiskContent: initialBody,
      sha256: 'sha-disk-before-flush',
      isDirty: true,
      externalConflict: null,
      tabDocs: {},
      refreshTree: vi.fn(async () => undefined),
      saveDocumentSurgical: saveSurgicalMock,
    } as unknown as Partial<VaultState>);

    render(<AssetManagerModal open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('diagram.png')).toBeTruthy();
    });
    expect(screen.queryByText('build.sh')).toBeNull();

    // First attempt: simulate writeDocumentAtomic failure and verify move rollback
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('CONFLICT: external modification')
    );

    fireEvent.click(
      screen.getByRole('button', { name: /一键归集到根目录 assets\// })
    );

    await waitFor(() => {
      expect(saveSurgicalMock).toHaveBeenCalledWith(notePath);
      expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
        notePath,
        expect.stringContaining('[fig]: ../assets/diagram.png'),
        'sha-flushed-v2'
      );
      // Forward move followed by rollback move in reverse
      expect(bridge.renameVaultEntry).toHaveBeenNthCalledWith(
        1,
        `${vaultRoot}/sub/assets/diagram.png`,
        `${vaultRoot}/assets/diagram.png`
      );
      expect(bridge.renameVaultEntry).toHaveBeenNthCalledWith(
        2,
        `${vaultRoot}/assets/diagram.png`,
        `${vaultRoot}/sub/assets/diagram.png`
      );
    });
    expect(bridge.deleteEmptyVaultDir).not.toHaveBeenCalled();

    // Second attempt: succeeds and uses deleteEmptyVaultDir instead of deleteVaultEntry
    vi.mocked(bridge.renameVaultEntry).mockClear();
    vi.mocked(bridge.writeDocumentAtomic).mockResolvedValueOnce({
      path: notePath,
      sha256: 'sha-rewritten-v3',
    });

    fireEvent.click(
      screen.getByRole('button', { name: /一键归集到根目录 assets\// })
    );

    await waitFor(() => {
      expect(bridge.renameVaultEntry).toHaveBeenCalledTimes(1);
      expect(bridge.deleteEmptyVaultDir).toHaveBeenCalledWith(
        `${vaultRoot}/sub/assets`
      );
    });
    expect(bridge.deleteVaultEntry).not.toHaveBeenCalled();
  });

  it('renders Stable / Preview / Beta channel switcher, build badge, non-downgrade graduation notice, and disables switching during active download', async () => {
    const betaSnapshot = createUpdateSnapshot({
      currentVersion: '0.2.0-beta.1',
      currentBuild: 42,
      edition: 'preview',
      runningChannel: 'beta',
      updateChannel: 'beta',
      allowsAppUpdates: true,
    });

    vi.mocked(bridge.setUpdateChannel).mockImplementation(async (channel) => ({
      ...betaSnapshot,
      updateChannel: channel,
    }));

    useAppMetaStore.setState({
      updateState: betaSnapshot,
    });

    render(<SettingsView open initialTab="version" onClose={vi.fn()} />);
    await screen.findByText('版本信息');

    // Displays channel + build badge next to v<currentVersion>
    expect(screen.getByText('v0.2.0-beta.1')).toBeTruthy();
    expect(screen.getByText('Beta · b42')).toBeTruthy();

    const channelGroup = screen.getByRole('radiogroup', { name: '更新渠道' });
    const stableRadio = within(channelGroup).getByRole('radio', { name: 'Stable' }) as HTMLButtonElement;
    const previewRadio = within(channelGroup).getByRole('radio', { name: 'Preview' }) as HTMLButtonElement;
    const betaRadio = within(channelGroup).getByRole('radio', { name: 'Beta' }) as HTMLButtonElement;

    expect(betaRadio.getAttribute('aria-checked')).toBe('true');
    expect(stableRadio.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/BeRead 不会降级/)).toBeNull();

    // Switching Beta -> Stable shows non-downgrade graduation notice
    fireEvent.click(stableRadio);
    await waitFor(() => {
      expect(bridge.setUpdateChannel).toHaveBeenCalledWith('stable');
      expect(stableRadio.getAttribute('aria-checked')).toBe('true');
    });
    expect(screen.getByText(/当前运行 Beta 版本，已选择 Stable 渠道。BeRead 不会降级/)).toBeTruthy();

    // Switching to Preview while running Beta also shows non-downgrade graduation notice
    fireEvent.click(previewRadio);
    await waitFor(() => {
      expect(bridge.setUpdateChannel).toHaveBeenCalledWith('preview');
      expect(previewRadio.getAttribute('aria-checked')).toBe('true');
    });
    expect(screen.getByText(/当前运行 Beta 版本，已选择 Preview 渠道。BeRead 不会降级/)).toBeTruthy();

    // Active download disables all channel switcher radios
    act(() => {
      useAppMetaStore.setState({
        isInstallingUpdate: true,
        updateState: createUpdateSnapshot({
          ...betaSnapshot,
          updateChannel: 'preview',
          installProgress: {
            phase: 'downloading',
            targetVersion: '0.2.0',
            downloadedBytes: 512,
            totalBytes: 1024,
            fraction: 0.5,
            message: '正在下载…',
          },
        }),
      });
    });

    expect(stableRadio.disabled).toBe(true);
    expect(previewRadio.disabled).toBe(true);
    expect(betaRadio.disabled).toBe(true);
  });

  it('shows 1 MB x 2 log storage subtitle and exports redacted diagnostics from 日志与诊断 tab', async () => {
    render(
      <SettingsView
        open
        initialTab="diagnostics"
        enableDevDiagnostics
        onClose={vi.fn()}
      />
    );

    await screen.findByRole('heading', { name: '日志与诊断' });
    expect(
      screen.getByText('1 MB × 2 自动轮转与隐私脱敏（上限 2 MB）')
    ).toBeTruthy();

    const exportBtn = screen.getByRole('button', { name: '导出脱敏诊断…' });
    fireEvent.click(exportBtn);

    await waitFor(() => {
      expect(bridge.exportDiagnosticsLog).toHaveBeenCalledTimes(1);
      expect(screen.getByText('已导出')).toBeTruthy();
    });
  });
});
