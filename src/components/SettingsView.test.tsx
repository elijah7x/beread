import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCALE_STORAGE_KEY, resetLocaleForTests } from '../i18n';
import * as bridge from '../services/bridge';
import {
  PANEL_OPACITY_DEFAULT,
  SIDEBAR_WIDTH_DEFAULT,
  useVaultStore,
  type VaultState,
} from '../stores/vaultStore';
import { AGENT_PREFS_STORAGE_KEY, useAgentStore } from '../stores/agentStore';
import { useAppMetaStore, type AppMetaState } from '../stores/appMetaStore';
import type {
  AiProvidersConfigView,
  AppUpdateSnapshot,
  AvailableUpdateInfo,
  BuiltinVendor,
  CustomAcpConfigView,
  SaveBuiltinAiConfigInput,
  UpdateChannel,
  VaultAssetEntry,
  VaultSyncMode,
} from '../types';
import {
  SHORTCUT_DEFINITIONS,
  formatShortcutForDisplay,
  resolveShortcut,
} from '../utils/shortcuts';
import {
  AssetManagerModal,
  rewriteNoteAssetLinks,
  scanNoteReferences,
} from './AssetManagerModal';
import { SettingsView } from './SettingsView';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const memoryStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
  const g = globalThis as unknown as {
    window?: { localStorage?: typeof memoryStorage };
    localStorage?: typeof memoryStorage;
  };
  if (typeof g.window === 'undefined') {
    g.window = { localStorage: memoryStorage };
  } else if (typeof g.window.localStorage?.getItem !== 'function') {
    Object.defineProperty(g.window, 'localStorage', {
      value: memoryStorage,
      configurable: true,
      writable: true,
    });
  }
});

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

  const makeDefaultAiProvidersConfig = (): AiProvidersConfigView => ({
    builtin: {
      vendor: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: '',
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
      vendors: {
        openrouter: {
          baseUrl: 'https://openrouter.ai/api/v1',
          defaultModel: '',
          hasApiKey: false,
          maskedApiKey: null,
          authMethod: 'none',
        },
        openai: {
          baseUrl: 'https://api.openai.com/v1',
          defaultModel: '',
          hasApiKey: false,
          maskedApiKey: null,
          authMethod: 'none',
        },
        anthropic: {
          baseUrl: 'https://api.anthropic.com/v1',
          defaultModel: '',
          hasApiKey: false,
          maskedApiKey: null,
          authMethod: 'none',
        },
        gemini: {
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          defaultModel: '',
          hasApiKey: false,
          maskedApiKey: null,
          authMethod: 'none',
        },
        deepseek: {
          baseUrl: 'https://api.deepseek.com/v1',
          defaultModel: '',
          hasApiKey: false,
          maskedApiKey: null,
          authMethod: 'none',
        },
        ollama: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          defaultModel: '',
          hasApiKey: false,
          maskedApiKey: null,
          authMethod: 'none',
        },
        custom_openai: {
          baseUrl: '',
          defaultModel: '',
          hasApiKey: false,
          maskedApiKey: null,
          authMethod: 'none',
        },
      },
    },
    customAcp: {
      command: '',
      args: [],
      displayLabel: '',
    },
  });

  return {
    ...actual,
    isTauriRuntime: vi.fn(() => false),
    stopAgentSession: vi.fn(async () => undefined),
    invalidateCachedAgentSessions: vi.fn(),
    detectAgents: vi.fn(async () => [
      {
        id: 'builtin' as const,
        label: 'BeRead 内置助手',
        available: false,
        capabilities: { supportsFullAccess: false },
      },
      {
        id: 'claude' as const,
        label: 'Claude Code (CLI)',
        available: true,
        binaryPath: '/usr/local/bin/claude',
        version: '1.0.0',
      },
      {
        id: 'codex' as const,
        label: 'Codex (CLI)',
        available: true,
        binaryPath: '/usr/local/bin/codex',
        version: '0.40.0',
      },
      {
        id: 'agy' as const,
        label: 'Agy (CLI)',
        available: false,
      },
      {
        id: 'pi' as const,
        label: 'pi (CLI)',
        available: false,
      },
      {
        id: 'dsh' as const,
        label: 'DSH (CLI)',
        available: true,
        binaryPath: '/opt/homebrew/bin/dsh',
        version: '0.2.0',
      },
      {
        id: 'tivano' as const,
        label: 'Tivano',
        available: false,
      },
      {
        id: 'custom_acp' as const,
        label: '自定义 ACP 助手',
        available: false,
      },
    ]),
    getAiProvidersConfig: vi.fn(async () => makeDefaultAiProvidersConfig()),
    saveBuiltinAiConfig: vi.fn(async (input: SaveBuiltinAiConfigInput) => {
      const cfg = makeDefaultAiProvidersConfig();
      const prev = cfg.builtin.vendors[input.vendor];
      const hasKey =
        input.vendor === 'ollama'
          ? false
          : typeof input.apiKey === 'string'
            ? input.apiKey.trim().length > 0
            : prev.hasApiKey;
      const masked =
        hasKey && typeof input.apiKey === 'string'
          ? `${input.apiKey.trim().slice(0, 5)}••••`
          : hasKey
            ? prev.maskedApiKey
            : null;
      const updatedVendor = {
        baseUrl: input.baseUrl ?? prev.baseUrl,
        defaultModel: input.defaultModel ?? prev.defaultModel,
        hasApiKey: hasKey,
        maskedApiKey: masked,
        authMethod: hasKey ? ('api_key' as const) : ('none' as const),
      };
      cfg.builtin = {
        vendor: input.vendor,
        ...updatedVendor,
        vendors: {
          ...cfg.builtin.vendors,
          [input.vendor]: updatedVendor,
        },
      };
      return cfg;
    }),
    testBuiltinAiConnection: vi.fn(async () => [
      { id: 'model-a', label: 'Model A', isDefault: true },
      { id: 'model-b', label: 'Model B', isDefault: false },
    ]),
    startOpenRouterPkceLogin: vi.fn(async () => {
      const cfg = makeDefaultAiProvidersConfig();
      const openrouter = {
        ...cfg.builtin.vendors.openrouter,
        hasApiKey: true,
        maskedApiKey: 'sk-or-••••1234',
        authMethod: 'openrouter_pkce' as const,
      };
      cfg.builtin = {
        vendor: 'openrouter',
        ...openrouter,
        vendors: {
          ...cfg.builtin.vendors,
          openrouter,
        },
      };
      return cfg;
    }),
    cancelOpenRouterPkceLogin: vi.fn(async () => undefined),
    saveCustomAcpConfig: vi.fn(async (input: CustomAcpConfigView) => {
      const cfg = makeDefaultAiProvidersConfig();
      cfg.customAcp = {
        command: input.command,
        args: [...input.args],
        displayLabel: input.displayLabel,
      };
      return cfg;
    }),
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
    s3GetVaultConfig: vi.fn(async () => null),
    s3SaveVaultConfig: vi.fn(async (_vaultPath: string, input: Record<string, unknown>) => ({
      ...input,
      hasSecret: true,
    })),
    s3UnlockE2eeVault: vi.fn(async () => null),
    s3LockE2eeVault: vi.fn(async () => null),
    s3ChangeE2eePassphrase: vi.fn(async () => null),
    s3MigrateVaultToE2ee: vi.fn(async () => null),
    s3CleanupLegacyPlaintext: vi.fn(async () => null),
    s3DeleteVaultConfig: vi.fn(async () => undefined),
    s3TestConnection: vi.fn(async () => ({
      ok: true,
      latencyMs: 95,
      remoteFileCount: 12,
      hasExistingVault: true,
    })),
    s3ListBuckets: vi.fn(async () => ['notes-bucket', 'backup-bucket']),
    s3SyncVault: vi.fn(async () => ({
      uploaded: 1,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: [],
      summary: '已同步 1 个文件',
    })),
    s3GetVaultStatus: vi.fn(async () => ({
      configured: false,
      provider: 'cloudflare-r2',
      bucket: '',
      prefix: '',
      autoSyncEnabled: true,
      lastSyncedAtMs: null,
      trackedFileCount: 0,
    })),
    s3ExportSyncKey: vi.fn(async () => 'BRS1-PAIR-KEY-123'),
    s3ParseSmartPaste: vi.fn(async () => ({})),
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
    s3Statuses: {},
    isSwitchingVault: false,
    tree: [],
    isDirty: false,
    hasAnyDirtyTab: false,
    dirtyTabPaths: [],
    tabDocs: {},
    colorMode: 'system',
    pageWidth: 'standard',
    topBarAutoHide: false,
    sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
    panelOpacity: PANEL_OPACITY_DEFAULT,
    shortcutOverrides: {},
    refreshVaultSummaries: vi.fn(async () => undefined),
    refreshS3VaultStatus: vi.fn(async () => null),
    syncVaultS3: vi.fn(async () => null),
    disconnectVaultS3: vi.fn(async () => true),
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

  useAgentStore.setState({
    providers: [],
    activeProvider: 'claude',
    modelByProvider: {},
    permissionMode: 'full_access',
    defaultAssistantLayout: 'floating',
    assistantLayout: 'floating',
    loadedVaultPath: null,
    activeConversationId: null,
    conversations: [],
    messages: [],
    turnDiffsByTurnId: {},
    isStreaming: false,
  });
}

describe('SettingsView left sidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete document.body.dataset.bereadShortcutRecording;
    try {
      localStorage.clear();
    } catch {
      // Ignore if storage is unavailable
    }
    resetLocaleForTests();
    resetStores();
  });

  afterEach(() => {
    cleanup();
    delete document.body.dataset.bereadShortcutRecording;
    document.documentElement.style.removeProperty('--beread-doc-font-size');
    resetLocaleForTests();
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
      '关于',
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
    expect(screen.getByRole('tabpanel', { name: '快捷键' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '快捷键' })).toBeNull();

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

  it('shows .beread-update-dot on the 关于 tab only when availableUpdate is truthy and allowsAppUpdates is true', () => {
    render(<SettingsView open onClose={vi.fn()} />);

    const tablist = screen.getByRole('tablist');
    const tabs = within(tablist).getAllByRole('tab');
    const versionTab = tabs[4];
    expect(versionTab.textContent?.trim()).toBe('关于');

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

  it('omits .beread-settings-tray-footer across vault states while keeping .beread-settings-hushwood-btn in .beread-settings-tray-bottom', () => {
    const { container } = render(<SettingsView open onClose={vi.fn()} />);

    const assertCleanTrayBottom = () => {
      expect(container.querySelector('.beread-settings-tray-footer')).toBeNull();
      expect(container.querySelector('.beread-settings-footer-dot')).toBeNull();
      const trayBottom = container.querySelector(
        '.beread-settings-tray-bottom'
      ) as HTMLElement;
      const hushwoodBtn = container.querySelector(
        '.beread-settings-hushwood-btn'
      ) as HTMLButtonElement;
      expect(trayBottom).toBeTruthy();
      expect(hushwoodBtn).toBeTruthy();
      expect(trayBottom.children).toHaveLength(1);
      expect(trayBottom.firstElementChild).toBe(hushwoodBtn);
    };

    // Empty vault
    assertCleanTrayBottom();

    // Local clean vault
    act(() => {
      useVaultStore.setState({
        vaultPath: '/Users/test/Notes',
        vaultName: 'Notes',
        isIcloudDrive: false,
        gitStatus: null,
      });
    });
    assertCleanTrayBottom();

    // iCloud vault
    act(() => {
      useVaultStore.setState({
        vaultPath:
          '/Users/test/Library/Mobile Documents/com~apple~CloudDocs/Notes',
        vaultName: 'Notes',
        isIcloudDrive: true,
        gitStatus: null,
      });
    });
    assertCleanTrayBottom();

    // Dirty Git & S3 connected vault states
    act(() => {
      useVaultStore.setState({
        vaultPath: '/Users/test/Notes',
        vaultName: 'Notes',
        isIcloudDrive: false,
        vaultSyncConfigs: { '/Users/test/Notes': { mode: 's3' } },
        gitStatus: {
          isRepo: true,
          branch: 'main',
          dirtyCount: 2,
          ahead: 0,
          behind: 0,
        },
      });
    });
    assertCleanTrayBottom();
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
    expect(screen.getByRole('tabpanel', { name: '外观' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '外观' })).toBeNull();

    // Switch to 关于 tab and click the version trigger 4 times (still locked)
    fireEvent.click(within(tablist).getByRole('tab', { name: '关于' }));
    await screen.findByText('更新偏好');

    const versionBadge = container.querySelector('.beread-about-version-trigger') as HTMLElement;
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
    await screen.findByRole('tabpanel', { name: '日志与诊断' });
    expect(screen.queryByRole('heading', { name: '日志与诊断' })).toBeNull();

    // Closing and reopening resets session-only unlock and falls back to appearance
    rerender(<SettingsView open={false} onClose={vi.fn()} />);
    rerender(<SettingsView open onClose={vi.fn()} />);

    const reopenedTablist = screen.getByRole('tablist');
    expect(within(reopenedTablist).getAllByRole('tab')).toHaveLength(5);
    expect(within(reopenedTablist).queryByRole('tab', { name: '日志与诊断' })).toBeNull();
    expect(
      within(reopenedTablist).getByRole('tab', { name: '外观' }).getAttribute('aria-selected')
    ).toBe('true');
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
    await screen.findByRole('tabpanel', { name: '日志与诊断' });
  });

  it('renders flat three-section Vault 管理 without 更换目录…, supports header popover switching, per-vault sync modes including enabled S3, and 管理附件…', async () => {
    const activeVault = '/vaults/alpha';
    const secondVault = '/vaults/beta';
    const switchVaultMock = vi.fn(async () => true);
    const togglePinVaultMock = vi.fn();
    const removeRecentVaultMock = vi.fn();
    const addVaultFromPickerMock = vi.fn(async () => null);
    const syncVaultGitMock = vi.fn(async () => ({
      committed: true,
      pulled: true,
      pushed: true,
      summary: '已同步 Beta',
    }));
    const setVaultSyncModeSpy = vi.fn((targetPath: string, mode: VaultSyncMode) => {
      useVaultStore.setState((state) => ({
        vaultSyncConfigs: {
          ...(state.vaultSyncConfigs ?? {}),
          [targetPath]: { mode },
        },
      }));
    });

    vi.mocked(bridge.gitStatus)
      .mockResolvedValueOnce({
        isRepo: true,
        branch: 'docs-main',
        dirtyCount: 1,
        ahead: 2,
        behind: 0,
      })
      .mockResolvedValueOnce({
        isRepo: true,
        branch: 'docs-main',
        dirtyCount: 0,
        ahead: 0,
        behind: 0,
      });

    useVaultStore.setState({
      vaultPath: activeVault,
      vaultName: 'Alpha',
      isIcloudDrive: true,
      gitStatus: null,
      recentPaths: [activeVault, secondVault],
      pinnedVaults: [activeVault],
      vaultSummaries: {
        [activeVault]: {
          path: activeVault,
          rootPath: activeVault,
          name: 'Alpha',
          exists: true,
          isIcloudDrive: true,
          gitStatus: null,
        },
        [secondVault]: {
          path: secondVault,
          rootPath: secondVault,
          name: 'Beta',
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

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );

    expect(screen.getByRole('tabpanel', { name: 'Vault 管理' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Vault 管理' })).toBeNull();
    expect(container.querySelector('.beread-settings-page-title')).toBeNull();
    expect(screen.queryByText(/单卡专注配置/)).toBeNull();
    expect(container.querySelectorAll('.beread-v2a-stage-card')).toHaveLength(0);
    expect(container.querySelectorAll('.beread-settings-section')).toHaveLength(3);
    expect(screen.getByRole('heading', { name: '工作库' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '数据同步' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '附件管理' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '更换目录…' })).toBeNull();
    expect(screen.getByText('当前工作库')).toBeTruthy();

    // Data Sync disclosure tray is collapsed by default for healthy iCloud/local vaults
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn).toBeTruthy();
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-title')?.textContent
    ).toBe('iCloud Drive');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-subtitle')?.textContent
    ).toBe('位于 iCloud Drive 云盘目录，由系统云盘自动同步');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-summary')?.textContent
    ).toBe('已开启');
    expect(screen.queryByRole('radiogroup', { name: '同步引擎' })).toBeNull();

    // Quick '+' Add Vault button calls addVaultFromPicker({ switchTo: false })
    fireEvent.click(screen.getByRole('button', { name: '添加 Vault' }));
    await waitFor(() => {
      expect(addVaultFromPickerMock).toHaveBeenCalledWith({ switchTo: false });
    });

    // Asset management entry opens AssetManagerModal when viewing the current active vault
    const assetsBtn = screen.getByRole('button', { name: '管理附件…' }) as HTMLButtonElement;
    expect(assetsBtn.disabled).toBe(false);
    fireEvent.click(assetsBtn);
    const assetDialog = await screen.findByRole('dialog', { name: '管理附件资源' });
    expect(assetDialog).toBeTruthy();
    fireEvent.click(within(assetDialog).getByRole('button', { name: '关闭附件资源管理' }));

    // Click to expand Data Sync tray -> mounts segmented sync engine control
    fireEvent.click(syncDisclosureBtn);
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('true');

    // Flat segmented sync engine control includes local, git, and enabled S3 without 即将支持
    const syncGroup = screen.getByRole('radiogroup', { name: '同步引擎' });
    expect(syncGroup.classList.contains('beread-mac-segmented')).toBe(true);
    const localRadio = within(syncGroup).getByRole('radio', { name: /本地 \/ 云盘/ });
    const s3Radio = within(syncGroup).getByRole('radio', { name: /S3 存储/ }) as HTMLButtonElement;
    expect(localRadio.classList.contains('beread-mac-segmented-btn')).toBe(true);
    expect(localRadio.getAttribute('aria-checked')).toBe('true');
    expect(s3Radio.disabled).toBe(false);
    expect(s3Radio.textContent).not.toContain('即将支持');

    // Open Header-Right Popover Switcher
    const switcherTrigger = screen.getByRole('button', { name: /切换工作库 \(2\)/ });
    expect(switcherTrigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(switcherTrigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(switcherTrigger);
    expect(switcherTrigger.getAttribute('aria-expanded')).toBe('true');

    const popover = screen.getByRole('dialog', { name: '全部工作库' });
    const vaultList = within(popover).getByRole('listbox', { name: '已添加的 Vault' });
    const vaultOptions = within(vaultList).getAllByRole('option');
    expect(vaultOptions).toHaveLength(2);
    expect(vaultOptions[0].textContent).toContain('Alpha');
    expect(vaultOptions[0].textContent).toContain('当前');
    expect(vaultOptions[1].textContent).toContain('Beta');

    // Select second (non-active) vault in popover -> closes popover, resets sync disclosure to collapsed, shows 正在配置 & 切换至此库
    fireEvent.click(vaultOptions[1]);
    expect(screen.queryByRole('dialog', { name: '全部工作库' })).toBeNull();
    expect(screen.getByText('正在配置')).toBeTruthy();
    expect(screen.queryByText('当前工作库')).toBeNull();
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');

    await waitFor(() => {
      expect(bridge.gitStatus).toHaveBeenCalledWith(secondVault);
      expect(
        syncDisclosureBtn.querySelector('.beread-disclosure-subtitle')?.textContent
      ).toContain('docs-main');
    });
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-title')?.textContent
    ).toBe('Git 仓库');

    // Expand Beta's Data Sync tray to inspect Git controls
    fireEvent.click(syncDisclosureBtn);
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('true');
    const betaSyncGroup = screen.getByRole('radiogroup', { name: '同步引擎' });
    expect(
      within(betaSyncGroup)
        .getByRole('radio', { name: /Git 仓库/ })
        .getAttribute('aria-checked')
    ).toBe('true');
    expect(screen.getByText('docs-main')).toBeTruthy();

    // Assets button is disabled with clear tooltip when inspecting a non-active vault
    const disabledAssetsBtn = screen.getByRole('button', { name: '管理附件…' }) as HTMLButtonElement;
    expect(disabledAssetsBtn.disabled).toBe(true);
    expect(disabledAssetsBtn.title).toBe('请先切换至此工作库后再管理附件');

    // Trigger Git sync on selected non-active vault
    fireEvent.click(screen.getByRole('button', { name: '立即同步' }));
    await waitFor(() => {
      expect(syncVaultGitMock).toHaveBeenCalledWith(secondVault);
      expect(screen.getByText('已同步 Beta')).toBeTruthy();
    });

    // Switch second vault sync mode back to local
    fireEvent.click(
      within(betaSyncGroup).getByRole('radio', { name: /本地 \/ 云盘/ })
    );
    expect(setVaultSyncModeSpy).toHaveBeenCalledWith(secondVault, 'local');

    // Click primary capsule '切换至此库' in card header
    fireEvent.click(screen.getByRole('button', { name: '切换至此库' }));
    expect(switchVaultMock).toHaveBeenCalledWith(secondVault);

    // Reopen popover and verify row actions: pin & remove on non-active vault
    fireEvent.click(screen.getByRole('button', { name: /切换工作库 \(2\)/ }));
    const reopenedPopover = screen.getByRole('dialog', { name: '全部工作库' });
    const reopenedOptions = within(reopenedPopover).getAllByRole('option');

    fireEvent.click(within(reopenedOptions[1]).getByRole('button', { name: '固定 Beta' }));
    expect(togglePinVaultMock).toHaveBeenCalledWith(secondVault);

    fireEvent.click(within(reopenedOptions[1]).getByRole('button', { name: '移除 Beta' }));
    expect(removeRecentVaultMock).toHaveBeenCalledWith(secondVault);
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

  it('renders 正式版 / 预览版 / 测试版 channel switcher, build badge, non-downgrade graduation notice, and disables switching during active download', async () => {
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

    const { container } = render(<SettingsView open initialTab="version" onClose={vi.fn()} />);
    await screen.findByText('更新偏好');

    // Displays plain version, (build), and non-stable channel tag in the Colophon header
    expect(screen.getByText('0.2.0-beta.1')).toBeTruthy();
    expect(screen.getByText('(42)')).toBeTruthy();
    expect(container.querySelector('.beread-about-channel-tag')?.textContent?.trim()).toBe('测试版');

    // Expand the 更新偏好 disclosure tray to access the channel switcher
    fireEvent.click(screen.getByRole('button', { name: /更新偏好/ }));

    const channelGroup = screen.getByRole('radiogroup', { name: '更新渠道' });
    const stableRadio = within(channelGroup).getByRole('radio', { name: '正式版' }) as HTMLButtonElement;
    const previewRadio = within(channelGroup).getByRole('radio', { name: '预览版' }) as HTMLButtonElement;
    const betaRadio = within(channelGroup).getByRole('radio', { name: '测试版' }) as HTMLButtonElement;

    expect(betaRadio.getAttribute('aria-checked')).toBe('true');
    expect(stableRadio.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/BeRead 不会降级/)).toBeNull();

    // Switching 测试版 -> 正式版 shows non-downgrade graduation notice
    fireEvent.click(stableRadio);
    await waitFor(() => {
      expect(bridge.setUpdateChannel).toHaveBeenCalledWith('stable');
      expect(stableRadio.getAttribute('aria-checked')).toBe('true');
    });
    expect(screen.getByText(/当前运行\s*测试版\s*版本，已选择\s*正式版\s*渠道。BeRead 不会降级/)).toBeTruthy();

    // Switching to 预览版 while running 测试版 also shows non-downgrade graduation notice
    fireEvent.click(previewRadio);
    await waitFor(() => {
      expect(bridge.setUpdateChannel).toHaveBeenCalledWith('preview');
      expect(previewRadio.getAttribute('aria-checked')).toBe('true');
    });
    expect(screen.getByText(/当前运行\s*测试版\s*版本，已选择\s*预览版\s*渠道。BeRead 不会降级/)).toBeTruthy();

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

  it('renders AI 助手 默认展示位置 segmented control and updates defaultAssistantLayout', () => {
    render(<SettingsView open initialTab="ai" onClose={vi.fn()} />);

    expect(screen.getByText('默认展示位置')).toBeTruthy();
    expect(
      screen.getByText(
        '启动应用或恢复默认状态时 AI 助手的初始位置；当前会话中仍可在面板顶栏临时切换'
      )
    ).toBeTruthy();

    const layoutGroup = screen.getByRole('radiogroup', { name: '默认展示位置' });
    const floatingRadio = within(layoutGroup).getByRole('radio', { name: '悬浮窗' });
    const sidebarRadio = within(layoutGroup).getByRole('radio', { name: '右侧边栏' });

    expect(floatingRadio.getAttribute('aria-checked')).toBe('true');
    expect(sidebarRadio.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(sidebarRadio);
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');
    expect(sidebarRadio.getAttribute('aria-checked')).toBe('true');
    expect(floatingRadio.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(floatingRadio);
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(floatingRadio.getAttribute('aria-checked')).toBe('true');
    expect(sidebarRadio.getAttribute('aria-checked')).toBe('false');
  });

  it('renders 4 shortcut categories, supports click-to-record rebinding, Escape cancel, Backspace/清空 unbinding, per-item 恢复默认, and 恢复全部默认', () => {
    const singles = SHORTCUT_DEFINITIONS.filter((def) => def.kind === 'single');
    expect(singles.length).toBeGreaterThanOrEqual(2);
    const [firstDef, secondDef] = singles;
    const firstDefaultBinding = resolveShortcut(firstDef.id, {});
    const secondDefaultBinding = resolveShortcut(secondDef.id, {});
    expect(firstDefaultBinding).not.toBeNull();
    expect(secondDefaultBinding).not.toBeNull();
    const firstDefaultDisplay = formatShortcutForDisplay(firstDefaultBinding!);
    const secondDefaultDisplay = formatShortcutForDisplay(secondDefaultBinding!);

    render(<SettingsView open initialTab="shortcuts" onClose={vi.fn()} />);

    for (const title of ['阅读与视图', '文档与页签', '导航与搜索', 'AI 与工作区']) {
      expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    }

    expect(screen.getByText('撤销')).toBeTruthy();
    expect(screen.getByText('⌘Z')).toBeTruthy();
    expect(screen.getByText('重做')).toBeTruthy();
    expect(screen.getByText('⌘⇧Z')).toBeTruthy();
    expect(screen.queryByText('系统默认')).toBeNull();
    expect(screen.getByText('循环切换到下一个页签')).toBeTruthy();
    expect(screen.getByText('⌃Tab')).toBeTruthy();

    expect(screen.getByText('⌃1–9')).toBeTruthy();
    expect(screen.getByText('⌥1–9')).toBeTruthy();

    const resetAllBtn = screen.getByRole('button', {
      name: '恢复全部默认',
    }) as HTMLButtonElement;
    expect(resetAllBtn.disabled).toBe(true);

    const getFirstPill = () => {
      const resolved = resolveShortcut(
        firstDef.id,
        useVaultStore.getState().shortcutOverrides
      );
      const display =
        resolved === null
          ? '未设置'
          : formatShortcutForDisplay(resolved) || '未设置';
      return screen.getByRole('button', {
        name: `修改 ${firstDef.label} 快捷键，当前 ${display}`,
      });
    };

    // Click to enter recording mode
    fireEvent.click(getFirstPill());
    expect(document.body.dataset.bereadShortcutRecording).toBe('true');
    expect(getFirstPill().textContent).toBe('按下快捷键…');
    expect(getFirstPill().classList.contains('is-recording')).toBe(true);

    // Invalid bare key shows calm hint and keeps waiting
    fireEvent.keyDown(window, { key: 'a', code: 'KeyA' });
    expect(
      screen.getByText('请配合 ⌘ / ⌃ / ⌥ / ⇧ 组合键，或按 Delete 留空、Esc 取消')
    ).toBeTruthy();
    expect(document.body.dataset.bereadShortcutRecording).toBe('true');

    // Modifier-only key is ignored and keeps waiting
    fireEvent.keyDown(window, { key: 'Meta', code: 'MetaLeft', metaKey: true });
    expect(document.body.dataset.bereadShortcutRecording).toBe('true');

    // Escape cancels recording and clears hint
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
    expect(document.body.dataset.bereadShortcutRecording).toBeUndefined();
    expect(
      screen.queryByText('请配合 ⌘ / ⌃ / ⌥ / ⇧ 组合键，或按 Delete 留空、Esc 取消')
    ).toBeNull();
    expect(getFirstPill().textContent).toBe(firstDefaultDisplay);

    // Record a valid shortcut combo
    fireEvent.click(getFirstPill());
    fireEvent.keyDown(window, {
      key: 'k',
      code: 'KeyK',
      metaKey: true,
      altKey: true,
      shiftKey: true,
    });
    expect(document.body.dataset.bereadShortcutRecording).toBeUndefined();
    const reboundBinding = useVaultStore.getState().shortcutOverrides[firstDef.id];
    expect(reboundBinding).toBeTruthy();
    expect(getFirstPill().textContent).toBe(
      formatShortcutForDisplay(reboundBinding!)
    );
    expect(resetAllBtn.disabled).toBe(false);

    // Backspace during recording unbinds shortcut to 未设置
    fireEvent.click(getFirstPill());
    fireEvent.keyDown(window, { key: 'Backspace', code: 'Backspace' });
    expect(document.body.dataset.bereadShortcutRecording).toBeUndefined();
    expect(useVaultStore.getState().shortcutOverrides[firstDef.id]).toBeNull();
    expect(getFirstPill().textContent).toBe('未设置');
    expect(getFirstPill().classList.contains('is-unbound')).toBe(true);
    expect(
      screen.queryByRole('button', { name: `清空 ${firstDef.label} 快捷键` })
    ).toBeNull();

    // Clicking 清空 button sets secondDef to 未设置
    fireEvent.click(
      screen.getByRole('button', { name: `清空 ${secondDef.label} 快捷键` })
    );
    expect(useVaultStore.getState().shortcutOverrides[secondDef.id]).toBeNull();
    const secondPillUnbound = screen.getByRole('button', {
      name: `修改 ${secondDef.label} 快捷键，当前 未设置`,
    });
    expect(secondPillUnbound.textContent).toBe('未设置');
    expect(secondPillUnbound.classList.contains('is-unbound')).toBe(true);

    // Per-item 恢复默认 restores firstDef only
    fireEvent.click(
      screen.getByRole('button', { name: `恢复 ${firstDef.label} 默认快捷键` })
    );
    expect(
      Object.prototype.hasOwnProperty.call(
        useVaultStore.getState().shortcutOverrides,
        firstDef.id
      )
    ).toBe(false);
    expect(getFirstPill().textContent).toBe(firstDefaultDisplay);
    expect(useVaultStore.getState().shortcutOverrides[secondDef.id]).toBeNull();
    expect(resetAllBtn.disabled).toBe(false);

    // 恢复全部默认 resets remaining overrides and disables button
    fireEvent.click(resetAllBtn);
    expect(useVaultStore.getState().shortcutOverrides).toEqual({});
    expect(resetAllBtn.disabled).toBe(true);
    expect(
      screen.getByRole('button', {
        name: `修改 ${secondDef.label} 快捷键，当前 ${secondDefaultDisplay}`,
      }).textContent
    ).toBe(secondDefaultDisplay);
  }, 15_000);

  it('auto-unbinds conflicting shortcuts with an inline notice, supports family shortcut clear/reset, and cleans up recording flag on close', () => {
    const singles = SHORTCUT_DEFINITIONS.filter((def) => def.kind === 'single');
    const familyDef = SHORTCUT_DEFINITIONS.find(
      (def) => def.id === 'switchTabByIndex'
    );
    expect(singles.length).toBeGreaterThanOrEqual(2);
    expect(familyDef).toBeTruthy();
    const [firstDef, secondDef] = singles;

    const { rerender } = render(
      <SettingsView open initialTab="shortcuts" onClose={vi.fn()} />
    );

    const secondInitialDisplay = formatShortcutForDisplay(
      resolveShortcut(secondDef.id, {})!
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: `修改 ${secondDef.label} 快捷键，当前 ${secondInitialDisplay}`,
      })
    );
    fireEvent.keyDown(window, {
      key: 'j',
      code: 'KeyJ',
      metaKey: true,
      altKey: true,
      shiftKey: true,
    });
    const sharedBinding = useVaultStore.getState().shortcutOverrides[secondDef.id]!;
    expect(sharedBinding).toBeTruthy();
    const sharedDisplay = formatShortcutForDisplay(sharedBinding);

    const firstInitialDisplay = formatShortcutForDisplay(
      resolveShortcut(firstDef.id, useVaultStore.getState().shortcutOverrides)!
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: `修改 ${firstDef.label} 快捷键，当前 ${firstInitialDisplay}`,
      })
    );
    fireEvent.keyDown(window, {
      key: 'j',
      code: 'KeyJ',
      metaKey: true,
      altKey: true,
      shiftKey: true,
    });

    expect(useVaultStore.getState().shortcutOverrides[secondDef.id]).toBeNull();
    expect(
      screen.getByText(
        `已绑定为 ${sharedDisplay}，原冲突项「${secondDef.label}」已自动设为未设置`
      )
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: `修改 ${secondDef.label} 快捷键，当前 未设置`,
      })
    ).toBeTruthy();

    // Family shortcut rebinding, clear & reset
    const familyPill = screen.getByRole('button', {
      name: `修改 ${familyDef!.label} 快捷键，当前 ⌃1–9`,
    });
    fireEvent.click(familyPill);
    expect(familyPill.textContent).toBe('按下修饰键 + 1–9…');
    fireEvent.keyDown(window, {
      key: '2',
      code: 'Digit2',
      metaKey: true,
      shiftKey: true,
    });
    expect(useVaultStore.getState().shortcutOverrides[familyDef!.id]).toBe(
      'Mod+Shift+Digit1-9'
    );
    expect(screen.getByText('⌘⇧1–9')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: `清空 ${familyDef!.label} 快捷键` })
    );
    expect(useVaultStore.getState().shortcutOverrides[familyDef!.id]).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: `恢复 ${familyDef!.label} 默认快捷键` })
    );
    expect(
      Object.prototype.hasOwnProperty.call(
        useVaultStore.getState().shortcutOverrides,
        familyDef!.id
      )
    ).toBe(false);
    expect(screen.getByText('⌃1–9')).toBeTruthy();

    // Editor formatting conflict notice when binding sendSelectionToAi to ⌘B
    fireEvent.click(
      screen.getByRole('button', {
        name: '修改 将当前选区发送到 AI 快捷键，当前 ⌘L',
      })
    );
    fireEvent.keyDown(window, {
      key: 'b',
      code: 'KeyB',
      metaKey: true,
    });
    expect(
      screen.getByText(
        '已绑定为 ⌘B，可视化编辑器内将优先执行此操作并覆盖「加粗」格式快捷键'
      )
    ).toBeTruthy();

    // Closing Settings while recording removes body dataset flag
    fireEvent.click(
      screen.getByRole('button', {
        name: `修改 ${firstDef.label} 快捷键，当前 ${sharedDisplay}`,
      })
    );
    expect(document.body.dataset.bereadShortcutRecording).toBe('true');

    rerender(<SettingsView open={false} initialTab="shortcuts" onClose={vi.fn()} />);
    expect(document.body.dataset.bereadShortcutRecording).toBeUndefined();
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

    await screen.findByRole('tabpanel', { name: '日志与诊断' });
    expect(
      screen.getByText('1 MB × 2 自动轮转与隐私脱敏（上限 2 MB）')
    ).toBeTruthy();

    const exportBtn = screen.getByRole('button', { name: '导出脱敏诊断…' });
    fireEvent.click(exportBtn);

    await waitFor(() => {
      expect(bridge.exportDiagnosticsLog).toHaveBeenCalledTimes(1);
      expect(bridge.exportDiagnosticsLog).toHaveBeenCalledWith();
      expect(screen.getByText('已导出')).toBeTruthy();
    });
  });

  it('validates a new encrypted vault and shows its one-time recovery key', async () => {
    const path = '/Users/reader/Notes';
    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 'local' } },
    } as Partial<VaultState>);
    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(null as never);
    vi.mocked(bridge.s3SaveVaultConfig).mockResolvedValueOnce({
      provider: 'cloudflare-r2',
      endpoint: 'https://example.com',
      bucket: 'notes',
      accessKeyId: 'access',
      hasSecret: true,
      encryptionMode: 'e2ee',
      e2eeUnlocked: true,
      generatedRecoveryKey: 'BRK2-TEST-KEY',
    } as never);
    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    fireEvent.click(
      container.querySelector('.beread-disclosure-header') as HTMLButtonElement
    );
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: '同步引擎' })).getByRole('radio', {
        name: /S3 存储/,
      })
    );
    await screen.findByRole('button', { name: '智能粘贴配置或配对码' });
    fireEvent.change(screen.getByLabelText('R2 Account ID 或 Endpoint'), {
      target: { value: 'https://example.com' },
    });
    fireEvent.change(screen.getByLabelText('Access Key ID'), {
      target: { value: 'access' },
    });
    fireEvent.change(screen.getByLabelText('Secret Access Key'), {
      target: { value: 'secret' },
    });
    fireEvent.change(screen.getByLabelText('存储桶（Bucket）'), {
      target: { value: 'notes' },
    });
    // S3 setup defaults to E2EE matching the 推荐 badge
    expect(
      within(screen.getByRole('radiogroup', { name: '同步加密模式' }))
        .getByRole('radio', { name: /端到端加密/ })
        .getAttribute('aria-checked')
    ).toBe('true');
    expect(
      screen.getByText(
        /文档与附件分块使用 ChaCha20-Poly1305 加密，路径清单与密钥信封使用 XChaCha20-Poly1305 加密后上传/
      )
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText('同步加密密码'), {
      target: { value: 'short' },
    });
    fireEvent.click(screen.getByRole('button', { name: '验证并开启同步' }));
    expect(screen.getByText('同步加密密码长度至少为 8 位')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('同步加密密码'), {
      target: { value: 'password1' },
    });
    fireEvent.change(screen.getByLabelText('确认加密密码'), {
      target: { value: 'password2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '验证并开启同步' }));
    expect(screen.getByText('两次输入的同步加密密码不一致')).toBeTruthy();
    expect(bridge.s3SaveVaultConfig).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('确认加密密码'), {
      target: { value: 'password1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '验证并开启同步' }));
    await waitFor(() =>
      expect(bridge.s3SaveVaultConfig).toHaveBeenCalledWith(
        path,
        expect.objectContaining({
          encryptionMode: 'e2ee',
          e2eePassphrase: 'password1',
        }),
        true
      )
    );
    const card = await screen.findByLabelText('恢复密钥备份');
    expect(within(card).getByText('BRK2-TEST-KEY')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '我已妥善保存' }));
    expect(screen.queryByLabelText('恢复密钥备份')).toBeNull();
  });

  it('switches to encrypted unlock mode when a bereadsync2 pairing code is pasted', async () => {
    const path = '/Users/reader/Notes';
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: vi.fn(async () => 'bereadsync2:YWJj') },
    });
    try {
      useVaultStore.setState({
        vaultPath: path,
        vaultName: 'Notes',
        recentPaths: [path],
        vaultSyncConfigs: { [path]: { mode: 'local' } },
      } as Partial<VaultState>);
      vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(null as never);
      vi.mocked(bridge.s3ParseSmartPaste).mockResolvedValueOnce({} as never);
      const { container } = render(
        <SettingsView open initialTab="vault" onClose={vi.fn()} />
      );
      fireEvent.click(
        container.querySelector('.beread-disclosure-header') as HTMLButtonElement
      );
      fireEvent.click(
        within(screen.getByRole('radiogroup', { name: '同步引擎' })).getByRole(
          'radio',
          { name: /S3 存储/ }
        )
      );
      fireEvent.click(
        await screen.findByRole('button', { name: '智能粘贴配置或配对码' })
      );
      await waitFor(() =>
        expect(
          within(
            screen.getByRole('radiogroup', { name: '加密库连接方式' })
          )
            .getByRole('radio', { name: '连接已有加密库' })
            .getAttribute('aria-checked')
        ).toBe('true')
      );
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('switches to existing encrypted vault credentials when probing an encrypted remote', async () => {
    const path = '/Users/reader/Notes';
    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 'local' } },
    } as Partial<VaultState>);
    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(null as never);
    vi.mocked(bridge.s3TestConnection).mockResolvedValueOnce({
      ok: true,
      remoteEncryption: 'e2ee-v2',
    } as never);
    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    fireEvent.click(
      container.querySelector('.beread-disclosure-header') as HTMLButtonElement
    );
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: '同步引擎' })).getByRole('radio', {
        name: /S3 存储/,
      })
    );
    await screen.findByRole('button', { name: '测试连接' });
    fireEvent.change(screen.getByLabelText('R2 Account ID 或 Endpoint'), {
      target: { value: 'https://example.com' },
    });
    fireEvent.change(screen.getByLabelText('Access Key ID'), {
      target: { value: 'access' },
    });
    fireEvent.change(screen.getByLabelText('Secret Access Key'), {
      target: { value: 'secret' },
    });
    fireEvent.change(screen.getByLabelText('存储桶（Bucket）'), {
      target: { value: 'notes' },
    });
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('radiogroup', { name: '加密库连接方式' }))
          .getByRole('radio', { name: '连接已有加密库' })
          .getAttribute('aria-checked')
      ).toBe('true')
    );
  });

  it('unlocks a connected encrypted vault and starts a sync', async () => {
    const path = '/Users/reader/Notes';
    const config = {
      provider: 'cloudflare-r2',
      endpoint: 'https://example.com',
      bucket: 'notes',
      accessKeyId: 'access',
      hasSecret: true,
      encryptionMode: 'e2ee',
      e2eeUnlocked: false,
    };
    const sync = vi.fn(async () => null);
    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 's3' } },
      syncVaultS3: sync,
    } as Partial<VaultState>);
    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(config as never);
    vi.mocked(bridge.s3UnlockE2eeVault).mockResolvedValueOnce({
      ...config,
      e2eeUnlocked: true,
    } as never);
    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    // Locked E2EE vault auto-expands Data Sync disclosure tray with warning summary
    const unlock = await screen.findByRole('button', { name: '解锁并同步' });
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('true');
    const summaryEl = syncDisclosureBtn.querySelector(
      '.beread-disclosure-summary'
    );
    expect(summaryEl?.textContent).toBe('待解锁');
    expect(summaryEl?.classList.contains('is-warning')).toBe(true);
    fireEvent.change(screen.getByLabelText('加密密码'), {
      target: { value: 'password1' },
    });
    fireEvent.click(unlock);
    await waitFor(() => {
      expect(bridge.s3UnlockE2eeVault).toHaveBeenCalledWith(
        path,
        expect.objectContaining({ passphrase: 'password1' })
      );
      expect(sync).toHaveBeenCalledWith(path);
    });
  });

  it('changes the passphrase and locks a connected encrypted vault', async () => {
    const path = '/Users/reader/Notes';
    const config = {
      provider: 'cloudflare-r2',
      endpoint: 'https://example.com',
      bucket: 'notes',
      accessKeyId: 'access',
      hasSecret: true,
      encryptionMode: 'e2ee',
      e2eeUnlocked: true,
    };
    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 's3' } },
    } as Partial<VaultState>);
    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(config as never);
    vi.mocked(bridge.s3ChangeE2eePassphrase).mockResolvedValueOnce(config as never);
    vi.mocked(bridge.s3LockE2eeVault).mockResolvedValueOnce({
      ...config,
      e2eeUnlocked: false,
    } as never);
    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    await waitFor(() =>
      expect(bridge.s3GetVaultConfig).toHaveBeenCalledWith(path)
    );
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(syncDisclosureBtn);
    fireEvent.click(await screen.findByRole('button', { name: '修改加密密码' }));
    const panel = screen.getByLabelText('修改加密密码');
    fireEvent.change(within(panel).getByPlaceholderText('输入当前同步加密密码'), {
      target: { value: 'password1' },
    });
    fireEvent.change(within(panel).getByPlaceholderText('至少 8 位字符'), {
      target: { value: 'password2' },
    });
    fireEvent.change(within(panel).getByPlaceholderText('再次输入新加密密码'), {
      target: { value: 'password2' },
    });
    fireEvent.click(within(panel).getByRole('button', { name: '保存新密码' }));
    await waitFor(() =>
      expect(bridge.s3ChangeE2eePassphrase).toHaveBeenCalledWith(path, {
        currentPassphrase: 'password1',
        newPassphrase: 'password2',
      })
    );
    fireEvent.click(screen.getByRole('button', { name: '锁定密钥' }));
    await waitFor(() => expect(bridge.s3LockE2eeVault).toHaveBeenCalledWith(path));
    expect(await screen.findByRole('button', { name: '解锁并同步' })).toBeTruthy();
  });

  it('migrates a connected standard vault and displays its recovery key', async () => {
    const path = '/Users/reader/Notes';
    const config = {
      provider: 'cloudflare-r2',
      endpoint: 'https://example.com',
      bucket: 'notes',
      accessKeyId: 'access',
      hasSecret: true,
      encryptionMode: 'standard',
    };
    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 's3' } },
    } as Partial<VaultState>);
    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(config as never);
    vi.mocked(bridge.s3MigrateVaultToE2ee).mockResolvedValueOnce({
      config: { ...config, encryptionMode: 'e2ee', e2eeUnlocked: true },
      recoveryKey: 'BRK2-MIGRATED',
      newPrefix: 'notes-e2ee/',
    } as never);
    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    await waitFor(() =>
      expect(bridge.s3GetVaultConfig).toHaveBeenCalledWith(path)
    );
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(syncDisclosureBtn);
    fireEvent.click(await screen.findByRole('button', { name: '升级为端到端加密' }));
    const panel = screen.getByLabelText('升级为端到端加密');
    fireEvent.change(within(panel).getByPlaceholderText('至少 8 位字符'), {
      target: { value: 'password1' },
    });
    fireEvent.change(within(panel).getByPlaceholderText('再次输入加密密码'), {
      target: { value: 'password1' },
    });
    fireEvent.click(within(panel).getByRole('button', { name: '确认升级并迁移' }));
    await waitFor(() =>
      expect(bridge.s3MigrateVaultToE2ee).toHaveBeenCalledWith(
        path,
        expect.objectContaining({ passphrase: 'password1' })
      )
    );
    expect(
      within(await screen.findByLabelText('恢复密钥备份')).getByText('BRK2-MIGRATED')
    ).toBeTruthy();
    expect(
      screen.getByText(
        '已升级为端到端加密；其他已连接设备下次同步时将自动切换，仅需输入一次加密密码即可继续同步。'
      )
    ).toBeTruthy();
  });

  it('refreshes s3Config on background migration follow, auto-focuses the passphrase input, and unlocks with Enter', async () => {
    const path = '/Users/reader/Notes';
    const standardConfig = {
      configured: true,
      provider: 'cloudflare-r2',
      endpoint: 'https://example.com',
      region: 'auto',
      bucket: 'notes',
      prefix: 'beread/notes/',
      accessKeyId: 'access',
      hasSecretKey: true,
      autoSyncEnabled: true,
      encryptionMode: 'standard',
      e2eeUnlocked: true,
    };
    const lockedE2eeConfig = {
      ...standardConfig,
      prefix: 'beread/notes-e2ee/',
      encryptionMode: 'e2ee',
      e2eeUnlocked: false,
    };
    const syncMock = vi.fn(async () => null);
    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 's3' } },
      s3Statuses: {
        [path]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'notes',
          prefix: 'beread/notes/',
          autoSyncEnabled: true,
          encryptionMode: 'standard',
          e2eeUnlocked: true,
          phase: 'synced',
          lastSyncedAtMs: 1700000000000,
          trackedFileCount: 5,
          lastSummary: null,
          lastError: null,
        },
      },
      syncVaultS3: syncMock,
    } as Partial<VaultState>);

    vi.mocked(bridge.s3GetVaultConfig)
      .mockResolvedValueOnce(standardConfig as never)
      .mockResolvedValueOnce(lockedE2eeConfig as never);
    vi.mocked(bridge.s3UnlockE2eeVault).mockResolvedValueOnce({
      ...lockedE2eeConfig,
      e2eeUnlocked: true,
    } as never);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    await waitFor(() =>
      expect(bridge.s3GetVaultConfig).toHaveBeenCalledTimes(1)
    );
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-subtitle')?.textContent
    ).toBe('notes / beread/notes · 自动同步');

    // Background migration auto-follow updates store encryptionMode & prefix
    act(() => {
      useVaultStore.setState((state) => ({
        s3Statuses: {
          ...state.s3Statuses,
          [path]: {
            ...state.s3Statuses[path],
            encryptionMode: 'e2ee',
            e2eeUnlocked: false,
            prefix: 'beread/notes-e2ee/',
            phase: 'idle',
            lastError: null,
            migrationFollowedNotice: true,
          },
        },
      }));
    });

    await waitFor(() => {
      expect(bridge.s3GetVaultConfig).toHaveBeenCalledTimes(2);
      expect(screen.getByText('notes / beread/notes-e2ee')).toBeTruthy();
      const passInput = screen.getByLabelText('加密密码') as HTMLInputElement;
      expect(document.activeElement).toBe(passInput);
    });

    const passInput = screen.getByLabelText('加密密码') as HTMLInputElement;
    fireEvent.change(passInput, { target: { value: 'password1' } });
    fireEvent.keyDown(passInput, { key: 'Enter' });

    await waitFor(() => {
      expect(bridge.s3UnlockE2eeVault).toHaveBeenCalledWith(
        path,
        expect.objectContaining({ passphrase: 'password1' })
      );
      expect(syncMock).toHaveBeenCalledWith(path);
      expect(useVaultStore.getState().s3Statuses[path]?.e2eeUnlocked).toBe(true);
      expect(
        useVaultStore.getState().s3Statuses[path]?.migrationFollowedNotice
      ).toBe(false);
    });
  });

  it('renders legacy plaintext cleanup row for unlocked E2EE vaults and clears legacyPlaintextPrefix after inline confirm', async () => {
    const path = '/Users/reader/Notes';
    const configWithLegacy = {
      configured: true,
      provider: 'cloudflare-r2',
      endpoint: 'https://example.com',
      region: 'auto',
      bucket: 'notes',
      prefix: 'beread/notes-e2ee/',
      accessKeyId: 'access',
      hasSecretKey: true,
      autoSyncEnabled: true,
      encryptionMode: 'e2ee',
      e2eeUnlocked: true,
      legacyPlaintextPrefix: 'beread/notes/',
    };
    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 's3' } },
    } as Partial<VaultState>);

    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(
      configWithLegacy as never
    );
    vi.mocked(bridge.s3CleanupLegacyPlaintext).mockResolvedValueOnce({
      ...configWithLegacy,
      legacyPlaintextPrefix: null,
    } as never);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    await waitFor(() =>
      expect(bridge.s3GetVaultConfig).toHaveBeenCalledWith(path)
    );
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(syncDisclosureBtn);

    expect(await screen.findByText('旧明文云端副本')).toBeTruthy();
    expect(
      screen.getByText('旧路径 beread/notes/ 下仍保留迁移前的明文备份')
    ).toBeTruthy();

    const cleanTriggerBtn = screen.getByRole('button', { name: '清理旧明文' });
    expect(cleanTriggerBtn.classList.contains('is-danger-hover')).toBe(true);
    expect(cleanTriggerBtn.classList.contains('is-danger')).toBe(false);
    fireEvent.click(cleanTriggerBtn);
    expect(bridge.s3CleanupLegacyPlaintext).not.toHaveBeenCalled();

    const confirmCleanBtn = screen.getByRole('button', { name: '确认清理' });
    expect(confirmCleanBtn.classList.contains('is-danger-hover')).toBe(true);
    expect(confirmCleanBtn.classList.contains('is-danger')).toBe(false);
    fireEvent.click(confirmCleanBtn);
    await waitFor(() => {
      expect(bridge.s3CleanupLegacyPlaintext).toHaveBeenCalledWith(path);
    });

    expect(
      await screen.findByText(
        '已清理云端旧明文副本（保留升级信标供其他设备自动接入）'
      )
    ).toBeTruthy();
    expect(screen.queryByText('旧明文云端副本')).toBeNull();
  });

  it('enables S3 setup with smart-paste autofill, bucket discovery, connection test, and verify-and-save flow', async () => {
    const activeVault = '/Users/reader/Notes';
    const syncVaultS3Mock = vi.fn(async () => null);
    const setVaultSyncModeSpy = vi.fn((targetPath: string, mode: VaultSyncMode) => {
      useVaultStore.setState((state) => ({
        vaultSyncConfigs: {
          ...(state.vaultSyncConfigs ?? {}),
          [targetPath]: { mode },
        },
      }));
    });

    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(async () => 'bereadsync1:IMPORTED'),
        writeText: vi.fn(async () => undefined),
      },
    });

    try {
      vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(null as never);
      vi.mocked(bridge.s3ParseSmartPaste).mockResolvedValueOnce({
        provider: 'cloudflare-r2',
        endpoint: 'https://abc123.r2.cloudflarestorage.com',
        region: 'auto',
        bucket: 'my-r2-notes',
        prefix: 'beread/notes/',
        accessKeyId: 'AKIA-DEMO',
        secretAccessKey: 'SECRET-DEMO',
        addressingStyle: 'auto',
        autoSyncEnabled: true,
        encryptionMode: 'standard',
      } as never);
      vi.mocked(bridge.s3ListBuckets).mockResolvedValueOnce([
        'my-r2-notes',
        'archive-bucket',
      ] as never);
      vi.mocked(bridge.s3TestConnection).mockResolvedValueOnce({
        ok: true,
        latencyMs: 84,
        remoteFileCount: 7,
        hasExistingVault: true,
      } as never);
      vi.mocked(bridge.s3SaveVaultConfig).mockResolvedValueOnce({
        provider: 'cloudflare-r2',
        endpoint: 'https://abc123.r2.cloudflarestorage.com',
        region: 'auto',
        bucket: 'archive-bucket',
        prefix: 'beread/notes/',
        accessKeyId: 'AKIA-DEMO',
        addressingStyle: 'auto',
        autoSyncEnabled: true,
        hasSecret: true,
      } as never);

      useVaultStore.setState({
        vaultPath: activeVault,
        vaultName: 'Notes',
        recentPaths: [activeVault],
        vaultSyncConfigs: { [activeVault]: { mode: 'local' } },
        setVaultSyncMode: setVaultSyncModeSpy,
        syncVaultS3: syncVaultS3Mock,
      } as Partial<VaultState>);

      const { container } = render(
        <SettingsView open initialTab="vault" onClose={vi.fn()} />
      );
      fireEvent.click(
        container.querySelector('.beread-disclosure-header') as HTMLButtonElement
      );

      const syncGroup = screen.getByRole('radiogroup', { name: '同步引擎' });
      const s3Radio = within(syncGroup).getByRole('radio', { name: /S3 存储/ });
      fireEvent.click(s3Radio);

      await waitFor(() => {
        expect(bridge.s3GetVaultConfig).toHaveBeenCalledWith(activeVault);
        expect(screen.getByRole('button', { name: '智能粘贴配置或配对码' })).toBeTruthy();
      });

      // Smart paste auto-populates fields from clipboard
      fireEvent.click(screen.getByRole('button', { name: '智能粘贴配置或配对码' }));
      await waitFor(() => {
        expect(bridge.s3ParseSmartPaste).toHaveBeenCalledWith(
          'bereadsync1:IMPORTED',
          'Notes'
        );
      });
      expect(
        (screen.getByLabelText('R2 Account ID 或 Endpoint') as HTMLInputElement).value
      ).toBe('https://abc123.r2.cloudflarestorage.com');
      expect(
        (screen.getByLabelText('Access Key ID') as HTMLInputElement).value
      ).toBe('AKIA-DEMO');
      expect(
        (screen.getByLabelText('存储桶（Bucket）') as HTMLInputElement).value
      ).toBe('my-r2-notes');

      // Bucket discovery lists clickable chips
      fireEvent.click(screen.getByRole('button', { name: '获取列表' }));
      const bucketChip = await screen.findByRole('option', { name: 'archive-bucket' });
      fireEvent.click(bucketChip);
      expect(
        (screen.getByLabelText('存储桶（Bucket）') as HTMLInputElement).value
      ).toBe('archive-bucket');

      // Test connection displays latency and remote file count
      fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
      await waitFor(() => {
        expect(bridge.s3TestConnection).toHaveBeenCalledWith(
          activeVault,
          expect.objectContaining({
            provider: 'cloudflare-r2',
            endpoint: 'https://abc123.r2.cloudflarestorage.com',
            bucket: 'archive-bucket',
            accessKeyId: 'AKIA-DEMO',
            secretAccessKey: 'SECRET-DEMO',
          })
        );
      });
      expect(screen.getByText(/延迟 84 ms/)).toBeTruthy();
      expect(screen.getByText(/远端 7 个文件/)).toBeTruthy();

      // Verify and enable saves with verify=true, switches to Connected Summary Card, and triggers initial sync
      fireEvent.click(screen.getByRole('button', { name: '验证并开启同步' }));
      await waitFor(() => {
        expect(bridge.s3SaveVaultConfig).toHaveBeenCalledWith(
          activeVault,
          expect.objectContaining({
            bucket: 'archive-bucket',
            accessKeyId: 'AKIA-DEMO',
            secretAccessKey: 'SECRET-DEMO',
            useExistingSecret: false,
          }),
          true
        );
        expect(syncVaultS3Mock).toHaveBeenCalledWith(activeVault);
      });

      const syncBody = container.querySelector(
        '.beread-disclosure-body'
      ) as HTMLElement;
      expect(await within(syncBody).findByText('已连接')).toBeTruthy();
      expect(
        within(syncBody).getByText('archive-bucket / beread/notes')
      ).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('renders flat connected S3 rows without redundant sync stats, footer status, auto-sync toggle, copy-only pairing panel without QR/iOS copy, edit secret preservation, and disconnect flow', async () => {
    const activeVault = '/Users/reader/Notes';
    const syncVaultS3Mock = vi.fn(async () => null);
    const disconnectVaultS3Mock = vi.fn(async () => true);
    const savedConfig = {
      provider: 'cloudflare-r2' as const,
      endpoint: 'https://acct123.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'team-vault',
      prefix: 'beread/notes/',
      accessKeyId: 'AKIA-SAVED',
      addressingStyle: 'auto' as const,
      autoSyncEnabled: true,
      hasSecret: true,
    };

    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(savedConfig as never);
    vi.mocked(bridge.s3ExportSyncKey).mockResolvedValueOnce('BRS1-PAIR-KEY-123' as never);
    vi.mocked(bridge.s3SaveVaultConfig).mockResolvedValueOnce({
      ...savedConfig,
      autoSyncEnabled: false,
    } as never);

    useVaultStore.setState({
      vaultPath: activeVault,
      vaultName: 'Notes',
      recentPaths: [activeVault],
      vaultSyncConfigs: { [activeVault]: { mode: 's3' } },
      s3Statuses: {
        [activeVault]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'team-vault',
          prefix: 'beread/notes/',
          autoSyncEnabled: true,
          phase: 'synced',
          lastSyncedAtMs: Date.now() - 3 * 60_000,
          trackedFileCount: 24,
          lastSummary: '已同步',
          lastError: null,
        },
      },
      syncVaultS3: syncVaultS3Mock,
      disconnectVaultS3: disconnectVaultS3Mock,
    } as Partial<VaultState>);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );

    // Vault header omits redundant S3 badge and left-sidebar omits legacy tray sync footer
    expect(container.querySelector('.beread-settings-vault-badge.is-s3')).toBeNull();
    expect(container.querySelector('.beread-settings-tray-footer')).toBeNull();
    expect(container.querySelector('.beread-settings-hushwood-btn')).toBeTruthy();

    // Healthy connected S3 starts collapsed with summary header
    await waitFor(() =>
      expect(bridge.s3GetVaultConfig).toHaveBeenCalledWith(activeVault)
    );
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-title')?.textContent
    ).toBe('Cloudflare R2');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-subtitle')?.textContent
    ).toBe('team-vault / beread/notes · 自动同步');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-summary')?.textContent
    ).toBe('已连接');
    expect(screen.queryByRole('button', { name: '立即同步' })).toBeNull();

    // Expand disclosure tray to inspect connected S3 controls
    fireEvent.click(syncDisclosureBtn);
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('true');
    const syncBody = container.querySelector(
      '.beread-disclosure-body'
    ) as HTMLElement;

    // Flat S3 rows render provider, status, bucket/prefix, auto-sync, and cross-device rows without file-count/time stats
    expect(await within(syncBody).findByText('Cloudflare R2')).toBeTruthy();
    expect(within(syncBody).getByText('已连接')).toBeTruthy();
    expect(within(syncBody).getByText('team-vault / beread/notes')).toBeTruthy();
    expect(within(syncBody).getByText('自动同步')).toBeTruthy();
    expect(within(syncBody).getByText('跨端与安全')).toBeTruthy();
    expect(screen.queryByText(/3 分钟前/)).toBeNull();
    expect(screen.queryByText(/已追踪 24 个文件/)).toBeNull();

    // Primary 立即同步 triggers syncVaultS3
    fireEvent.click(screen.getByRole('button', { name: '立即同步' }));
    await waitFor(() => {
      expect(syncVaultS3Mock).toHaveBeenCalledWith(activeVault);
    });

    // Inline 自动同步 switch saves with useExistingSecret: true and verify: false
    const autoSyncSwitch = screen.getByRole('switch', { name: '自动同步' });
    fireEvent.click(autoSyncSwitch);
    await waitFor(() => {
      expect(bridge.s3SaveVaultConfig).toHaveBeenCalledWith(
        activeVault,
        expect.objectContaining({
          useExistingSecret: true,
          autoSyncEnabled: false,
        }),
        false
      );
    });

    // Expand 跨端配对 panel -> fetches key on demand & renders copy-only panel without dead QR/iOS copy
    fireEvent.click(screen.getByRole('button', { name: '跨端配对' }));
    await waitFor(() => {
      expect(bridge.s3ExportSyncKey).toHaveBeenCalledWith(activeVault);
      expect(screen.getByRole('button', { name: '复制配对码' })).toBeTruthy();
    });
    expect(screen.queryByRole('img', { name: /二维码/ })).toBeNull();
    expect(screen.queryByText(/iOS/)).toBeNull();
    expect(
      screen.getByText(
        '安全提示：配对码包含此 S3 存储桶的连接凭证与访问密钥（Access Key / Secret Key），请勿分享给他人，仅在本人设备间粘贴使用。'
      )
    ).toBeTruthy();

    // Edit mode preserves existing secret placeholder on unchanged endpoint + accessKeyId
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const secretInput = screen.getByLabelText('Secret Access Key') as HTMLInputElement;
    expect(secretInput.placeholder).toBe('已保存密钥（留空保持不变）');

    // Changing Access Key ID requires entering a new Secret Access Key
    fireEvent.change(screen.getByLabelText('Access Key ID'), {
      target: { value: 'AKIA-NEW' },
    });
    expect(secretInput.placeholder).toBe('请输入新的 Secret Access Key');

    // Exit edit mode and test two-step disconnect confirmation
    fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '断开' }));
    fireEvent.click(screen.getByRole('button', { name: '确认断开' }));
    await waitFor(() => {
      expect(disconnectVaultS3Mock).toHaveBeenCalledWith(activeVault);
    });
  });

  it('states plaintext bucket storage clearly and requires explicit confirmation when connecting to an occupied remote prefix', async () => {
    const activeVault = '/Users/reader/SecondNotes';
    const syncVaultS3Mock = vi.fn(async () => null);
    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(null as never);
    vi.mocked(bridge.s3SaveVaultConfig)
      .mockRejectedValueOnce({
        code: 'EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED',
        message:
          '远端前缀 "beread/shared/" 已存在知识库「TeamNotes」（含 12 个已同步文件）。',
      })
      .mockResolvedValueOnce({
        configured: true,
        provider: 'cloudflare-r2',
        endpoint: 'https://abc123.r2.cloudflarestorage.com',
        region: 'auto',
        bucket: 'team-bucket',
        prefix: 'beread/shared/',
        addressingStyle: 'auto',
        accessKeyId: 'AKIA-DEMO',
        accessKeyIdPreview: 'AKIA...DEMO',
        hasSecretKey: true,
        autoSyncEnabled: true,
        deviceId: 'dev-2',
        deviceName: 'Mac',
        lastSyncedAtMs: null,
        trackedFileCount: 0,
      });

    useVaultStore.setState({
      vaultPath: activeVault,
      vaultName: 'SecondNotes',
      recentPaths: [activeVault],
      vaultSyncConfigs: { [activeVault]: { mode: 'local' } },
      syncVaultS3: syncVaultS3Mock,
    } as Partial<VaultState>);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );
    fireEvent.click(
      container.querySelector('.beread-disclosure-header') as HTMLButtonElement
    );

    const syncGroup = screen.getByRole('radiogroup', { name: '同步引擎' });
    fireEvent.click(within(syncGroup).getByRole('radio', { name: /S3 存储/ }));

    await screen.findByLabelText('R2 Account ID 或 Endpoint');
    // Defaults to E2EE; switch to standard mode to verify plaintext storage disclosure
    const modeGroup = screen.getByRole('radiogroup', { name: '同步加密模式' });
    expect(
      within(modeGroup)
        .getByRole('radio', { name: /端到端加密/ })
        .getAttribute('aria-checked')
    ).toBe('true');
    fireEvent.click(
      within(modeGroup).getByRole('radio', { name: /标准同步（明文）/ })
    );

    expect(
      screen.getByText(/HTTPS 传输，存储桶内明文存储/)
    ).toBeTruthy();
    expect(
      screen.getByText(/传输经 HTTPS 保护，存储桶内按明文存放/)
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText('R2 Account ID 或 Endpoint'), {
      target: { value: 'https://abc123.r2.cloudflarestorage.com' },
    });
    fireEvent.change(screen.getByLabelText('Access Key ID'), {
      target: { value: 'AKIA-DEMO' },
    });
    fireEvent.change(screen.getByLabelText('Secret Access Key'), {
      target: { value: 'SECRET-DEMO' },
    });
    fireEvent.change(screen.getByLabelText('存储桶（Bucket）'), {
      target: { value: 'team-bucket' },
    });

    fireEvent.click(screen.getByRole('button', { name: '验证并开启同步' }));

    const confirmBtn = await screen.findByRole('button', {
      name: '确认连接已有远端库',
    });
    expect(screen.getByText(/已存在知识库「TeamNotes」/)).toBeTruthy();

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(bridge.s3SaveVaultConfig).toHaveBeenLastCalledWith(
        activeVault,
        expect.objectContaining({
          bucket: 'team-bucket',
          allowExistingRemoteVault: true,
        }),
        true
      );
      expect(syncVaultS3Mock).toHaveBeenCalledWith(activeVault);
    });
  });

  it('renders flat empty state when no vaults exist and calls addVaultFromPicker on click', async () => {
    const addVaultFromPickerMock = vi.fn(async () => null);
    useVaultStore.setState({
      vaultPath: '',
      vaultName: '',
      recentPaths: [],
      pinnedVaults: [],
      addVaultFromPicker: addVaultFromPickerMock,
    } as Partial<VaultState>);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );

    expect(screen.getByRole('tabpanel', { name: 'Vault 管理' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '工作库' })).toBeTruthy();
    expect(container.querySelectorAll('.beread-settings-section')).toHaveLength(1);
    expect(screen.getByText('尚未添加工作库')).toBeTruthy();
    expect(screen.getByText('选择一个本地 Markdown 目录作为工作库')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '添加 Vault…' }));
    await waitFor(() => {
      expect(addVaultFromPickerMock).toHaveBeenCalledWith({ switchTo: false });
    });
  });

  it('closes only the Vault popover on Escape without closing Settings, and closes on outside pointerdown', async () => {
    const onClose = vi.fn();
    const alphaPath = '/vaults/alpha';
    const betaPath = '/vaults/beta';
    const gammaPath = '/vaults/gamma';
    const addVaultFromPickerMock = vi.fn(async () => null);

    useVaultStore.setState({
      vaultPath: alphaPath,
      vaultName: 'Alpha',
      recentPaths: [alphaPath, betaPath, gammaPath],
      pinnedVaults: [alphaPath],
      vaultSummaries: {
        [alphaPath]: {
          path: alphaPath,
          rootPath: alphaPath,
          name: 'Alpha',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
        [betaPath]: {
          path: betaPath,
          rootPath: betaPath,
          name: 'Beta',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
        [gammaPath]: {
          path: gammaPath,
          rootPath: gammaPath,
          name: 'Gamma',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
      },
      vaultSyncConfigs: {
        [alphaPath]: { mode: 'local' },
        [betaPath]: { mode: 'local' },
        [gammaPath]: { mode: 'local' },
      },
      addVaultFromPicker: addVaultFromPickerMock,
    } as Partial<VaultState>);

    // Mirror App.tsx global bubble Escape handler for Settings overlay
    const handleAppEscape = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleAppEscape);

    try {
      const { container } = render(
        <SettingsView open initialTab="vault" onClose={onClose} />
      );

      const trigger = screen.getByRole('button', { name: /切换工作库 \(3\)/ });
      expect(trigger.classList.contains('beread-vault-picker-btn')).toBe(true);
      expect(trigger.querySelectorAll('.beread-v2a-mini-dot')).toHaveLength(0);

      // Open popover
      fireEvent.click(trigger);
      const popover = screen.getByRole('dialog', { name: '全部工作库' });
      expect(within(popover).getByText('全部工作库 · 3')).toBeTruthy();

      // Escape closes ONLY the popover and does NOT propagate to Settings onClose
      fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
      expect(screen.queryByRole('dialog', { name: '全部工作库' })).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(onClose).not.toHaveBeenCalled();

      // Second Escape (with popover closed) reaches Settings onClose
      fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Reopen popover and dismiss via outside pointerdown
      fireEvent.click(trigger);
      expect(screen.getByRole('dialog', { name: '全部工作库' })).toBeTruthy();
      const vaultPanel = screen.getByRole('tabpanel', { name: 'Vault 管理' });
      expect(container.querySelector('.beread-settings-page-title')).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Vault 管理' })).toBeNull();
      fireEvent.pointerDown(vaultPanel);
      expect(screen.queryByRole('dialog', { name: '全部工作库' })).toBeNull();

      // Reopen popover and trigger footer '+ 添加本地 Vault…'
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole('button', { name: '添加本地 Vault…' }));
      expect(screen.queryByRole('dialog', { name: '全部工作库' })).toBeNull();
      await waitFor(() => {
        expect(addVaultFromPickerMock).toHaveBeenCalledWith({ switchTo: false });
      });
    } finally {
      window.removeEventListener('keydown', handleAppEscape);
    }
  });

  it('reflects dynamic pinnedVaultJump shortcut prefix and unbound fallback on pin toggle pills and popover header', () => {
    const alphaPath = '/vaults/alpha';
    const betaPath = '/vaults/beta';
    const togglePinVaultMock = vi.fn();

    useVaultStore.setState({
      vaultPath: alphaPath,
      vaultName: 'Alpha',
      recentPaths: [alphaPath, betaPath],
      pinnedVaults: [alphaPath, betaPath],
      vaultSummaries: {
        [alphaPath]: {
          path: alphaPath,
          rootPath: alphaPath,
          name: 'Alpha',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
        [betaPath]: {
          path: betaPath,
          rootPath: betaPath,
          name: 'Beta',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
      },
      vaultSyncConfigs: {
        [alphaPath]: { mode: 'local' },
        [betaPath]: { mode: 'local' },
      },
      shortcutOverrides: {},
      togglePinVault: togglePinVaultMock,
    } as Partial<VaultState>);

    render(<SettingsView open initialTab="vault" onClose={vi.fn()} />);

    // Default Alt+Digit1-9 -> ⌥1 on header pin pill
    const headerPinBtn = screen.getByRole('button', { name: '取消固定 Alpha' });
    expect(headerPinBtn.getAttribute('aria-pressed')).toBe('true');
    expect(headerPinBtn.textContent).toContain('⌥1');

    fireEvent.click(headerPinBtn);
    expect(togglePinVaultMock).toHaveBeenCalledWith(alphaPath);

    // Custom override Ctrl+Shift+Digit1-9 -> ⌃⇧1 on header & ⌃⇧2 on second pinned row in popover
    act(() => {
      useVaultStore.setState({
        shortcutOverrides: { pinnedVaultJump: 'Ctrl+Shift+Digit1-9' },
      });
    });
    expect(screen.getByRole('button', { name: '取消固定 Alpha' }).textContent).toContain('⌃⇧1');

    fireEvent.click(screen.getByRole('button', { name: /切换工作库 \(2\)/ }));
    const popover = screen.getByRole('dialog', { name: '全部工作库' });
    expect(within(popover).getByText(/⌃⇧1–9 快捷切换/)).toBeTruthy();
    expect(within(popover).getByRole('button', { name: '取消固定 Beta' }).textContent).toContain(
      '⌃⇧2'
    );

    // Pressing the advertised pinnedVaultJump shortcut while Settings & popover are open actually switches vault and closes popover
    const switchSpy = vi.fn(async () => true);
    act(() => {
      useVaultStore.setState({ switchVault: switchSpy } as Partial<VaultState>);
    });
    fireEvent.keyDown(window, {
      key: '2',
      code: 'Digit2',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(switchSpy).toHaveBeenCalledWith(betaPath);
    expect(screen.queryByRole('dialog', { name: '全部工作库' })).toBeNull();

    // Reopen popover and verify unbound pinnedVaultJump falls back to '已固定'
    fireEvent.click(screen.getByRole('button', { name: /切换工作库 \(2\)/ }));
    const reopenedPopover = screen.getByRole('dialog', { name: '全部工作库' });
    act(() => {
      useVaultStore.setState({
        shortcutOverrides: { pinnedVaultJump: null },
      });
    });
    expect(screen.getAllByRole('button', { name: '取消固定 Beta' })[0].textContent).toContain(
      '已固定'
    );
    expect(
      within(reopenedPopover).getByRole('button', { name: '取消固定 Beta' }).textContent
    ).toContain('已固定');
  });

  it('supports flat SettingsSegmentedSelect sync engine switching and compact popover activation (使用) for non-active vaults', () => {
    const alphaPath = '/vaults/alpha';
    const betaPath = '/vaults/beta';
    const switchVaultMock = vi.fn(async () => true);
    const setVaultSyncModeSpy = vi.fn((targetPath: string, mode: VaultSyncMode) => {
      useVaultStore.setState((state) => ({
        vaultSyncConfigs: {
          ...(state.vaultSyncConfigs ?? {}),
          [targetPath]: { mode },
        },
      }));
    });

    useVaultStore.setState({
      vaultPath: alphaPath,
      vaultName: 'Alpha',
      isIcloudDrive: false,
      recentPaths: [alphaPath, betaPath],
      pinnedVaults: [],
      vaultSummaries: {
        [alphaPath]: {
          path: alphaPath,
          rootPath: alphaPath,
          name: 'Alpha',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
        [betaPath]: {
          path: betaPath,
          rootPath: betaPath,
          name: 'Beta',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
      },
      vaultSyncConfigs: {
        [alphaPath]: { mode: 'local' },
        [betaPath]: { mode: 'local' },
      },
      switchVault: switchVaultMock,
      setVaultSyncMode: setVaultSyncModeSpy,
    } as Partial<VaultState>);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );

    // Collapsed disclosure subtitle reflects local direct read/write and Dropbox cloud path recognition
    const syncDisclosureBtn = container.querySelector(
      '.beread-disclosure-header'
    ) as HTMLButtonElement;
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-title')?.textContent
    ).toBe('本地存储');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-subtitle')?.textContent
    ).toBe('直接读写本地 Markdown 文件，未启用内置同步');

    const dropboxPath = '/Users/demo/Library/CloudStorage/Dropbox/Notes';
    act(() => {
      useVaultStore.setState({
        vaultPath: dropboxPath,
        vaultName: 'Notes',
        recentPaths: [dropboxPath, alphaPath, betaPath],
      });
    });
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-title')?.textContent
    ).toBe('Dropbox');
    expect(
      syncDisclosureBtn.querySelector('.beread-disclosure-subtitle')?.textContent
    ).toBe('位于 Dropbox 云盘目录，由系统云盘自动同步');
    act(() => {
      useVaultStore.setState({
        vaultPath: alphaPath,
        vaultName: 'Alpha',
        recentPaths: [alphaPath, betaPath],
      });
    });

    // Unpinned header pin button has accessible label '固定 Alpha'
    const pinAlpha = screen.getByRole('button', { name: '固定 Alpha' });
    expect(pinAlpha.getAttribute('aria-pressed')).toBe('false');

    // Expand sync disclosure tray and switch sync engine via flat SettingsSegmentedSelect
    fireEvent.click(syncDisclosureBtn);
    expect(syncDisclosureBtn.getAttribute('aria-expanded')).toBe('true');
    const syncGroup = screen.getByRole('radiogroup', { name: '同步引擎' });
    expect(syncGroup.classList.contains('beread-mac-segmented')).toBe(true);
    const gitRadio = within(syncGroup).getByRole('radio', { name: /Git 仓库/ });
    expect(gitRadio.classList.contains('beread-mac-segmented-btn')).toBe(true);
    expect(gitRadio.classList.contains('beread-v2a-choice-pill')).toBe(false);
    fireEvent.click(gitRadio);
    expect(setVaultSyncModeSpy).toHaveBeenCalledWith(alphaPath, 'git');
    expect(gitRadio.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getByText('通过 Git 分支提交、拉取与推送笔记变更')
    ).toBeTruthy();

    // Open popover and click compact '使用' button on Beta row
    fireEvent.click(screen.getByRole('button', { name: /切换工作库 \(2\)/ }));
    const popover = screen.getByRole('dialog', { name: '全部工作库' });
    const betaOption = within(popover).getAllByRole('option')[1];
    fireEvent.click(within(betaOption).getByRole('button', { name: '使用' }));
    expect(switchVaultMock).toHaveBeenCalledWith(betaPath);
    expect(screen.queryByRole('dialog', { name: '全部工作库' })).toBeNull();
  });

  it('stays rendered while closing so the fade can play, and opens on 外观 again after unmounting', () => {
    const { container, rerender, unmount } = render(
      <SettingsView open initialTab="shortcuts" onClose={vi.fn()} />
    );
    const overlay = container.querySelector('.beread-settings-overlay');
    expect(overlay?.classList.contains('is-open')).toBe(true);
    expect(screen.getByRole('tabpanel', { name: '快捷键' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '快捷键' })).toBeNull();

    rerender(<SettingsView open={false} initialTab="shortcuts" onClose={vi.fn()} />);
    expect(container.querySelector('.beread-settings-overlay')).toBe(overlay);
    expect(overlay?.classList.contains('is-open')).toBe(false);
    expect(overlay?.getAttribute('aria-hidden')).toBe('true');

    unmount();
    render(<SettingsView open onClose={vi.fn()} />);
    expect(
      screen.getByRole('tab', { name: '外观' }).getAttribute('aria-selected')
    ).toBe('true');
  });

  it('VersionSettingsTab derives unsaved-edit blocker from vaultStore.hasAnyDirtyTab instead of scanning tabDocs', async () => {
    useAppMetaStore.setState({
      updateState: createUpdateSnapshot({
        allowsAppUpdates: true,
        availableUpdate: MOCK_AVAILABLE_UPDATE,
        checkStatus: 'updateAvailable',
      }),
    });

    render(<SettingsView open initialTab="version" onClose={vi.fn()} />);
    await screen.findByText(/发现新版本 0\.2\.0/);

    const updateBtn = screen.getByRole('button', {
      name: '立即更新',
    }) as HTMLButtonElement;
    expect(updateBtn.disabled).toBe(false);
    expect(
      screen.queryByText('当前存在未保存的文档更改，保存后再重启安装')
    ).toBeNull();

    // Direct hasAnyDirtyTab=true blocks update installation
    act(() => {
      useVaultStore.setState({ hasAnyDirtyTab: true } as Partial<VaultState>);
    });
    expect(updateBtn.disabled).toBe(true);
    expect(
      screen.getByText('当前存在未保存的文档更改，保存后再重启安装')
    ).toBeTruthy();

    // Explicitly keeping hasAnyDirtyTab=false with a dirty tabDocs entry proves the selector reads s.hasAnyDirtyTab
    act(() => {
      useVaultStore.setState({
        dirtyTabPaths: [],
        hasAnyDirtyTab: false,
        tabDocs: {
          '/vault/other.md': {
            path: '/vault/other.md',
            content: 'edited',
            savedContent: 'orig',
            lastDiskContent: 'orig',
            sha256: 'sha-1',
            isDirty: true,
            loaded: true,
            externalConflict: null,
            undoStack: [],
            redoStack: [],
            rev: 1,
          },
        },
      } as unknown as Partial<VaultState>);
    });
    expect(updateBtn.disabled).toBe(false);
    expect(
      screen.queryByText('当前存在未保存的文档更改，保存后再重启安装')
    ).toBeNull();
  });

  it('renders shared SettingsPrimitives with visual appearance cards, human-friendly page widths, and working AI controls', () => {
    const { container } = render(<SettingsView open onClose={vi.fn()} />);

    const sections = container.querySelectorAll('.beread-settings-section');
    expect(sections).toHaveLength(2);
    expect(
      container.querySelectorAll('.beread-settings-section-title')
    ).toHaveLength(2);
    expect(container.querySelectorAll('.beread-settings-card')).toHaveLength(2);
    expect(container.querySelectorAll('.beread-settings-row')).toHaveLength(5);

    // 3-card visual Appearance Picker: 明暗模式 ('跟随系统' / '浅色' / '深色')
    const colorGroup = screen.getByRole('radiogroup', { name: '明暗模式' });
    expect(colorGroup.classList.contains('beread-appearance-picker')).toBe(true);
    const systemRadio = within(colorGroup).getByRole('radio', {
      name: '跟随系统',
    });
    const lightRadio = within(colorGroup).getByRole('radio', { name: '浅色' });
    const darkRadio = within(colorGroup).getByRole('radio', { name: '深色' });
    expect(systemRadio.getAttribute('aria-checked')).toBe('true');
    expect(systemRadio.classList.contains('is-active')).toBe(true);

    fireEvent.click(lightRadio);
    expect(useVaultStore.getState().colorMode).toBe('light');
    expect(lightRadio.classList.contains('is-active')).toBe(true);
    expect(lightRadio.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(darkRadio);
    expect(useVaultStore.getState().colorMode).toBe('dark');
    expect(darkRadio.classList.contains('is-active')).toBe(true);
    expect(darkRadio.getAttribute('aria-checked')).toBe('true');

    // Segmented control: 正文字号 right above 页宽
    const appearanceRows = Array.from(
      container.querySelectorAll('.beread-settings-row-label')
    ).map((el) => el.textContent?.trim());
    expect(appearanceRows.indexOf('正文字号')).toBeGreaterThanOrEqual(0);
    expect(appearanceRows.indexOf('正文字号')).toBeLessThan(
      appearanceRows.indexOf('页宽')
    );

    const fontSizeGroup = screen.getByRole('radiogroup', { name: '正文字号' });
    const smallFontRadio = within(fontSizeGroup).getByRole('radio', { name: '小' });
    const standardFontRadio = within(fontSizeGroup).getByRole('radio', { name: '标准' });
    const comfortFontRadio = within(fontSizeGroup).getByRole('radio', { name: '舒适' });
    const largeFontRadio = within(fontSizeGroup).getByRole('radio', { name: '大' });
    expect(standardFontRadio.getAttribute('aria-checked')).toBe('true');
    expect(
      document.documentElement.style.getPropertyValue('--beread-doc-font-size')
    ).toBe('15px');

    fireEvent.click(comfortFontRadio);
    expect(comfortFontRadio.getAttribute('aria-checked')).toBe('true');
    expect(window.localStorage.getItem('beread.docFontSize.v1')).toBe('16');
    expect(
      document.documentElement.style.getPropertyValue('--beread-doc-font-size')
    ).toBe('16px');

    fireEvent.click(smallFontRadio);
    expect(window.localStorage.getItem('beread.docFontSize.v1')).toBe('14');
    expect(
      document.documentElement.style.getPropertyValue('--beread-doc-font-size')
    ).toBe('14px');

    fireEvent.click(largeFontRadio);
    expect(window.localStorage.getItem('beread.docFontSize.v1')).toBe('17');
    expect(
      document.documentElement.style.getPropertyValue('--beread-doc-font-size')
    ).toBe('17px');

    // Segmented control: 页宽 ('标准' / '宽屏' / '全宽')
    expect(
      screen.getByText(
        '控制正文的最大宽度（标准 820px · 宽屏 1020px · 全宽 100%）'
      )
    ).toBeTruthy();
    const widthGroup = screen.getByRole('radiogroup', { name: '页宽' });
    const standardWidthRadio = within(widthGroup).getByRole('radio', {
      name: '标准',
    });
    const wideWidthRadio = within(widthGroup).getByRole('radio', {
      name: '宽屏',
    });
    const fullWidthRadio = within(widthGroup).getByRole('radio', {
      name: '全宽',
    });
    expect(standardWidthRadio.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(wideWidthRadio);
    expect(useVaultStore.getState().pageWidth).toBe('wide');
    expect(wideWidthRadio.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(fullWidthRadio);
    expect(useVaultStore.getState().pageWidth).toBe('full');

    // Toggle switch: 顶栏自动隐藏
    const autoHideSwitch = screen.getByRole('switch', { name: '顶栏自动隐藏' });
    expect(autoHideSwitch.classList.contains('beread-mac-switch')).toBe(true);
    expect(autoHideSwitch.querySelector('.beread-mac-switch-knob')).toBeTruthy();
    expect(autoHideSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(autoHideSwitch);
    expect(useVaultStore.getState().topBarAutoHide).toBe(true);
    expect(autoHideSwitch.getAttribute('aria-checked')).toBe('true');

    // Menu picker button in AI 助手 tab
    fireEvent.click(screen.getByRole('tab', { name: 'AI 助手' }));
    const providerBtn = screen.getByRole('button', { name: '默认助手' });
    expect(providerBtn.classList.contains('beread-provider-picker-btn')).toBe(true);
    expect(providerBtn.getAttribute('aria-haspopup')).toBe('menu');
    expect(providerBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('sets --sidebar-w on the settings overlay from the current sidebar width', () => {
    useVaultStore.setState({ sidebarWidth: 320 });
    const { container } = render(<SettingsView open onClose={vi.fn()} />);

    const overlay = container.querySelector('.beread-settings-overlay') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(overlay.style.getPropertyValue('--sidebar-w')).toBe('320px');

    act(() => {
      useVaultStore.setState({ sidebarWidth: 240 });
    });
    expect(overlay.style.getPropertyValue('--sidebar-w')).toBe('240px');
  });

  it('shows updated local snapshot note and clears agentStore revert state after confirming 清理快照', async () => {
    const vaultRoot = '/vault-snap-test';
    const origClear = useAgentStore.getState().clearVaultSnapshotRevertState;

    useVaultStore.setState({
      vaultPath: vaultRoot,
      vaultName: 'vault-snap-test',
    });
    useAgentStore.setState({
      loadedVaultPath: vaultRoot,
      activeConversationId: 'conv-snap',
      isStreaming: false,
      turnDiffsByTurnId: {
        'turn-snap-1': [
          {
            path: `${vaultRoot}/note.md`,
            relPath: 'note.md',
            diffs: [
              {
                blockId: 'diff-1',
                blockIndex: 0,
                kind: 'modified',
                blockType: 'markdown',
                oldStartByte: 0,
                oldEndByte: 3,
                newStartByte: 0,
                newEndByte: 3,
                oldText: 'old',
                newText: 'new',
              },
            ],
          },
        ],
      },
      conversations: [
        {
          id: 'conv-snap',
          title: 'Snap Conv',
          createdAt: 1,
          updatedAt: 1,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [],
          messages: [
            {
              id: 'a-snap',
              role: 'assistant',
              displayContent: 'Edited',
              turnId: 'turn-snap-1',
              canRevert: true,
            },
          ],
        },
      ],
      messages: [
        {
          id: 'a-snap',
          role: 'assistant',
          displayContent: 'Edited',
          turnId: 'turn-snap-1',
          canRevert: true,
        },
      ],
    });

    const clearSpy = vi.spyOn(useAgentStore.getState(), 'clearVaultSnapshotRevertState');

    try {
      vi.mocked(bridge.getSnapshotStorageUsage).mockResolvedValueOnce({
        dirPath: '/app-support/turn-snapshots/0123456789abcdef',
        totalBytes: 4096,
        cleanableBytes: 4096,
        fileCount: 2,
        cleanableCount: 2,
      });
      vi.mocked(bridge.clearSnapshotStorage).mockResolvedValueOnce({
        dirPath: '/app-support/turn-snapshots/0123456789abcdef',
        totalBytes: 0,
        cleanableBytes: 0,
        fileCount: 0,
        cleanableCount: 0,
      });

      const { container } = render(
        <SettingsView open initialTab="ai" onClose={vi.fn()} />
      );

      // AI cache & snapshot disclosure tray starts collapsed by default with combined byte summary
      const cacheDisclosureBtn = screen.getByRole('button', {
        name: /AI 对话与撤销快照/,
      });
      expect(cacheDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
      expect(
        cacheDisclosureBtn.querySelector('.beread-disclosure-subtitle')
          ?.textContent
      ).toBe('保存在本地应用目录，不写入工作库');
      expect(screen.queryByRole('button', { name: '清理快照' })).toBeNull();

      await waitFor(() => {
        expect(
          cacheDisclosureBtn.querySelector('.beread-disclosure-summary')
            ?.textContent
        ).toBe('共 4.0 KB');
      });

      // Expand disclosure tray to access storage cleanup rows
      fireEvent.click(cacheDisclosureBtn);
      expect(cacheDisclosureBtn.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('.beread-disclosure-body')).toBeTruthy();

      expect(
        screen.getByText(
          '保存在本地应用目录，不写入 Vault；仅记录被修改文件的增量快照，自动按最近 20 轮、7 天或 100 MB 上限清理'
        )
      ).toBeTruthy();

      const triggerBtn = await waitFor(() => {
        const btn = screen.getByRole('button', { name: '清理快照' }) as HTMLButtonElement;
        expect(btn.disabled).toBe(false);
        return btn;
      });
      expect(triggerBtn.classList.contains('is-danger-hover')).toBe(true);
      expect(triggerBtn.classList.contains('is-danger')).toBe(false);

      fireEvent.click(triggerBtn);
      const confirmBtn = screen.getByRole('button', { name: '确认清理' });
      expect(confirmBtn.classList.contains('is-danger-hover')).toBe(true);
      expect(confirmBtn.classList.contains('is-danger')).toBe(false);
      fireEvent.click(confirmBtn);

      await waitFor(() => {
        expect(bridge.clearSnapshotStorage).toHaveBeenCalledWith(vaultRoot);
        expect(clearSpy).toHaveBeenCalledWith(vaultRoot);
        expect(
          cacheDisclosureBtn.querySelector('.beread-disclosure-summary')
            ?.textContent
        ).toBe('暂无缓存');
      });

      expect(useAgentStore.getState().turnDiffsByTurnId).toEqual({});
      expect(useAgentStore.getState().messages[0]?.canRevert).toBe(false);
      expect(useAgentStore.getState().conversations[0]?.messages[0]?.canRevert).toBe(false);
    } finally {
      clearSpy.mockRestore();
      useAgentStore.setState({ clearVaultSnapshotRevertState: origClear });
    }
  });

  it('auto-probes 8 AI providers and loads config on opening AI 助手 tab, displays status/path, supports 重新检测 and switching providers without extra noise for CLI', async () => {
    render(<SettingsView open initialTab="ai" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(bridge.detectAgents).toHaveBeenCalledTimes(1);
      expect(bridge.getAiProvidersConfig).toHaveBeenCalledTimes(1);
      expect(screen.getByText('/usr/local/bin/claude')).toBeTruthy();
    });
    expect(screen.getByText('/usr/local/bin/claude').tagName).toBe('SPAN');
    expect(screen.getByText('已就绪')).toBeTruthy();
    expect(screen.queryByLabelText('内置助手模型服务配置')).toBeNull();
    expect(screen.queryByLabelText('自定义 ACP 助手配置')).toBeNull();

    // Open provider dropdown -> grouped into 内置助手 / 已检测到的本地 CLI / collapsible 更多外部 CLI
    const providerBtn = screen.getByRole('button', { name: '默认助手' });
    expect(providerBtn.textContent).toContain('Claude Code (CLI)');
    fireEvent.click(providerBtn);

    const menu = screen.getByRole('menu', { name: '默认助手' });
    expect(within(menu).getByText('内置助手')).toBeTruthy();
    expect(within(menu).getByText('已检测到的本地 CLI')).toBeTruthy();
    const collapsedItems = within(menu).getAllByRole('menuitem');
    expect(collapsedItems.map((el) => el.textContent?.trim())).toEqual([
      'BeRead 内置助手（未配置）',
      'Claude Code (CLI)',
      'Codex (CLI)',
      'DSH (CLI)',
      '更多外部 CLI（4）',
    ]);
    // Uninstalled CLIs are collapsed by default
    expect(within(menu).queryByRole('menuitem', { name: /Agy/ })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: /pi \(CLI\)/ })).toBeNull();

    // Expanding 更多外部 CLI keeps menu open and reveals uninstalled CLIs
    fireEvent.click(
      within(menu).getByRole('menuitem', { name: '更多外部 CLI（4）' })
    );
    const expandedMenu = screen.getByRole('menu', { name: '默认助手' });
    const expandedItems = within(expandedMenu).getAllByRole('menuitem');
    expect(expandedItems.map((el) => el.textContent?.trim())).toEqual([
      'BeRead 内置助手（未配置）',
      'Claude Code (CLI)',
      'Codex (CLI)',
      'DSH (CLI)',
      '收起更多外部 CLI',
      'Agy (CLI)（未安装）',
      'pi (CLI)（未安装）',
      'Tivano（需要安装并更新 Tivano）',
      '自定义 ACP 助手（未配置）',
    ]);
    expect(expandedMenu.querySelectorAll('.beread-provider-status-dot')).toHaveLength(8);
    expect(expandedMenu.querySelectorAll('.beread-provider-status-dot.is-off')).toHaveLength(5);

    // Switch to DSH (CLI) -> updates activeProvider, localStorage, and detected binary path
    fireEvent.click(within(expandedMenu).getByRole('menuitem', { name: 'DSH (CLI)' }));
    expect(useAgentStore.getState().activeProvider).toBe('dsh');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}').providerId
    ).toBe('dsh');
    expect(screen.getByText('/opt/homebrew/bin/dsh')).toBeTruthy();
    expect(screen.queryByLabelText('内置助手模型服务配置')).toBeNull();

    // Reopen dropdown -> 更多外部 CLI resets to collapsed; expand and switch to unavailable Agy (CLI)
    fireEvent.click(screen.getByRole('button', { name: '默认助手' }));
    const agyMenu = screen.getByRole('menu', { name: '默认助手' });
    fireEvent.click(within(agyMenu).getByRole('menuitem', { name: '更多外部 CLI（4）' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: 'Agy (CLI)（未安装）',
      })
    );
    expect(useAgentStore.getState().activeProvider).toBe('agy');
    expect(screen.getByText('未检测到')).toBeTruthy();
    expect(screen.getByText(/未检测到 agy CLI/)).toBeTruthy();

    // Clicking 重新检测 while Agy is STILL unavailable preserves user's Agy selection (does NOT jump back to Claude)
    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      {
        id: 'builtin',
        label: 'BeRead 内置助手',
        available: false,
        capabilities: { supportsFullAccess: false },
      },
      {
        id: 'claude',
        label: 'Claude Code (CLI)',
        available: true,
        binaryPath: '/usr/local/bin/claude',
      },
      { id: 'codex', label: 'Codex (CLI)', available: true, binaryPath: '/usr/local/bin/codex' },
      { id: 'agy', label: 'Agy (CLI)', available: false },
      { id: 'pi', label: 'pi (CLI)', available: false },
      { id: 'dsh', label: 'DSH (CLI)', available: true, binaryPath: '/opt/homebrew/bin/dsh' },
      { id: 'tivano', label: 'Tivano', available: false },
      { id: 'custom_acp', label: '自定义 ACP 助手', available: false },
    ]);
    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));
    await waitFor(() => {
      expect(bridge.detectAgents).toHaveBeenCalledTimes(2);
    });
    expect(useAgentStore.getState().activeProvider).toBe('agy');
    expect(screen.getByText('未检测到')).toBeTruthy();

    // Clicking 重新检测 after Agy becomes installed updates status/path to 已就绪
    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      {
        id: 'builtin',
        label: 'BeRead 内置助手',
        available: false,
        capabilities: { supportsFullAccess: false },
      },
      {
        id: 'claude',
        label: 'Claude Code (CLI)',
        available: true,
        binaryPath: '/usr/local/bin/claude',
      },
      {
        id: 'codex',
        label: 'Codex (CLI)',
        available: true,
        binaryPath: '/usr/local/bin/codex',
      },
      {
        id: 'agy',
        label: 'Agy (CLI)',
        available: true,
        binaryPath: '/Users/me/.local/bin/agy',
      },
      { id: 'pi', label: 'pi (CLI)', available: false },
      { id: 'dsh', label: 'DSH (CLI)', available: true, binaryPath: '/opt/homebrew/bin/dsh' },
      { id: 'tivano', label: 'Tivano', available: false },
      { id: 'custom_acp', label: '自定义 ACP 助手', available: false },
    ]);

    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));
    await waitFor(() => {
      expect(bridge.detectAgents).toHaveBeenCalledTimes(3);
      expect(screen.getByText('/Users/me/.local/bin/agy')).toBeTruthy();
    });
    expect(screen.getByText('已就绪')).toBeTruthy();
  });

  it('supports builtin OpenRouter PKCE one-click login, cancel, disconnect, Ollama & API key save/test flows', async () => {
    const createAuthorizedConfig = (
      vendor: BuiltinVendor = 'openrouter'
    ): AiProvidersConfigView => ({
      builtin: {
        vendor,
        baseUrl: 'https://openrouter.ai/api/v1',
        defaultModel: 'anthropic/claude-sonnet-4',
        hasApiKey: true,
        maskedApiKey: 'sk-or-••••1234',
        authMethod: 'openrouter_pkce',
        vendors: {
          openrouter: {
            baseUrl: 'https://openrouter.ai/api/v1',
            defaultModel: 'anthropic/claude-sonnet-4',
            hasApiKey: true,
            maskedApiKey: 'sk-or-••••1234',
            authMethod: 'openrouter_pkce',
          },
          openai: {
            baseUrl: 'https://api.openai.com/v1',
            defaultModel: '',
            hasApiKey: false,
            maskedApiKey: null,
            authMethod: 'none',
          },
          anthropic: {
            baseUrl: 'https://api.anthropic.com/v1',
            defaultModel: '',
            hasApiKey: false,
            maskedApiKey: null,
            authMethod: 'none',
          },
          gemini: {
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            defaultModel: '',
            hasApiKey: false,
            maskedApiKey: null,
            authMethod: 'none',
          },
          deepseek: {
            baseUrl: 'https://api.deepseek.com/v1',
            defaultModel: '',
            hasApiKey: false,
            maskedApiKey: null,
            authMethod: 'none',
          },
          ollama: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            defaultModel: '',
            hasApiKey: false,
            maskedApiKey: null,
            authMethod: 'none',
          },
          custom_openai: {
            baseUrl: '',
            defaultModel: '',
            hasApiKey: false,
            maskedApiKey: null,
            authMethod: 'none',
          },
        },
      },
      customAcp: { command: '', args: [], displayLabel: '' },
    });

    render(<SettingsView open initialTab="ai" onClose={vi.fn()} />);
    await waitFor(() => {
      expect(bridge.detectAgents).toHaveBeenCalledTimes(1);
    });

    // Switch to BeRead 内置助手
    fireEvent.click(screen.getByRole('button', { name: '默认助手' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: 'BeRead 内置助手（未配置）',
      })
    );
    expect(useAgentStore.getState().activeProvider).toBe('builtin');
    const configBlock = screen.getByLabelText('内置助手模型服务配置');
    expect(configBlock).toBeTruthy();

    // Access permission locks to 仅当前库 for builtin
    expect(screen.getByRole('button', { name: '访问权限' }).textContent).toContain('仅当前库');

    // 1. OpenRouter PKCE waiting state + cancel
    let resolvePendingPkce!: (cfg: AiProvidersConfigView) => void;
    vi.mocked(bridge.startOpenRouterPkceLogin).mockImplementationOnce(
      () =>
        new Promise<AiProvidersConfigView>((resolve) => {
          resolvePendingPkce = resolve;
        })
    );
    fireEvent.click(screen.getByRole('button', { name: '通过 OpenRouter 一键登录' }));
    expect(screen.getByText('正在等待浏览器完成授权…')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(bridge.cancelOpenRouterPkceLogin).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('已取消 OpenRouter 授权')).toBeTruthy();
    // Late resolution of cancelled login is ignored
    resolvePendingPkce(createAuthorizedConfig());
    await Promise.resolve();

    // 2. OpenRouter PKCE login success (with live builtin session + existing messages)
    useAgentStore.setState({
      sessionIdByProvider: { builtin: 'builtin-live-sess-1' },
      messages: [{ id: 'u1', role: 'user', displayContent: '你好' }],
      pendingHandoffReason: null,
    });
    vi.mocked(bridge.startOpenRouterPkceLogin).mockResolvedValueOnce(
      createAuthorizedConfig()
    );
    fireEvent.click(screen.getByRole('button', { name: '通过 OpenRouter 一键登录' }));
    await waitFor(() => {
      expect(
        screen.getByText('已通过 OpenRouter 授权 · sk-or-••••1234')
      ).toBeTruthy();
      expect(bridge.stopAgentSession).toHaveBeenCalledWith('builtin-live-sess-1');
      expect(bridge.invalidateCachedAgentSessions).toHaveBeenCalledWith({
        providerId: 'builtin',
      });
    });
    expect(useAgentStore.getState().sessionIdByProvider.builtin).toBeUndefined();
    expect(useAgentStore.getState().pendingHandoffReason).toBe('provider_switch');
    expect(screen.getByRole('button', { name: '重新授权' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '断开' })).toBeTruthy();

    // 3. Disconnect OpenRouter
    fireEvent.click(screen.getByRole('button', { name: '断开' }));
    await waitFor(() => {
      expect(bridge.saveBuiltinAiConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          vendor: 'openrouter',
          apiKey: '',
        })
      );
      expect(
        screen.getByRole('button', { name: '通过 OpenRouter 一键登录' })
      ).toBeTruthy();
    });

    // 4. Switch to 本地 Ollama (no API key input) and test connection
    const vendorGroup = within(configBlock).getByRole('radiogroup', {
      name: '服务提供方',
    });
    fireEvent.click(within(vendorGroup).getByRole('radio', { name: '本地 Ollama' }));
    expect(screen.queryByLabelText('API Key')).toBeNull();
    const ollamaUrlInput = screen.getByLabelText('服务地址') as HTMLInputElement;
    expect(ollamaUrlInput.value).toBe('http://127.0.0.1:11434/v1');
    fireEvent.change(screen.getByLabelText('默认模型（可选）'), {
      target: { value: 'qwen2.5:14b' },
    });
    fireEvent.click(screen.getByRole('button', { name: '测试连接并刷新模型' }));
    await waitFor(() => {
      expect(bridge.saveBuiltinAiConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          vendor: 'ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          defaultModel: 'qwen2.5:14b',
        })
      );
      expect(bridge.testBuiltinAiConnection).toHaveBeenCalledTimes(1);
      expect(screen.getByText('连接成功，已加载 2 个可用模型')).toBeTruthy();
    });

    // 5. Switch to Anthropic and verify default /v1 base URL, then OpenAI save API Key & test connection
    fireEvent.click(within(vendorGroup).getByRole('radio', { name: 'Anthropic' }));
    expect(screen.getByText('https://api.anthropic.com/v1')).toBeTruthy();

    fireEvent.click(within(vendorGroup).getByRole('radio', { name: 'OpenAI' }));
    const apiKeyInput = screen.getByLabelText('API Key') as HTMLInputElement;
    fireEvent.change(apiKeyInput, { target: { value: 'sk-openai-secret-9999' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(bridge.saveBuiltinAiConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          vendor: 'openai',
          apiKey: 'sk-openai-secret-9999',
        })
      );
      expect(screen.getByText('内置助手配置已保存')).toBeTruthy();
    });
    expect(apiKeyInput.placeholder).toContain('sk-op••••');

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => {
      expect(bridge.testBuiltinAiConnection).toHaveBeenCalledTimes(2);
      expect(screen.getByText('连接成功，已加载 2 个可用模型')).toBeTruthy();
    });
  });

  it('saves and detects custom ACP assistant command, args, and optional display label', async () => {
    render(<SettingsView open initialTab="ai" onClose={vi.fn()} />);
    await waitFor(() => {
      expect(bridge.detectAgents).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: '默认助手' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: /更多外部 CLI/,
      })
    );
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: '自定义 ACP 助手（未配置）',
      })
    );
    expect(useAgentStore.getState().activeProvider).toBe('custom_acp');
    expect(screen.getByLabelText('自定义 ACP 助手配置')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('可执行文件 / 命令'), {
      target: { value: '/opt/homebrew/bin/goose' },
    });
    fireEvent.change(screen.getByLabelText('启动参数'), {
      target: { value: 'acp --stdio' },
    });
    fireEvent.change(screen.getByLabelText('显示名称（可选）'), {
      target: { value: 'Goose ACP' },
    });

    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      {
        id: 'builtin',
        label: 'BeRead 内置助手',
        available: false,
        capabilities: { supportsFullAccess: false },
      },
      { id: 'claude', label: 'Claude Code (CLI)', available: true },
      { id: 'codex', label: 'Codex (CLI)', available: true },
      { id: 'agy', label: 'Agy (CLI)', available: false },
      { id: 'pi', label: 'pi (CLI)', available: false },
      { id: 'dsh', label: 'DSH (CLI)', available: true },
      { id: 'tivano', label: 'Tivano', available: false },
      {
        id: 'custom_acp',
        label: 'Goose ACP',
        available: true,
        binaryPath: '/opt/homebrew/bin/goose',
      },
    ]);

    useAgentStore.setState({
      sessionIdByProvider: { custom_acp: 'custom-acp-sess-old' },
      activeConversationId: 'conv-acp-1',
      conversations: [
        {
          id: 'conv-acp-1',
          title: 'ACP Chat',
          createdAt: 1,
          updatedAt: 1,
          providerId: 'custom_acp',
          model: null,
          externalSessionIds: { custom_acp: 'ext-goose-1' },
          associatedDocs: [],
          messages: [{ id: 'u-acp', role: 'user', displayContent: '整理当前文档' }],
        },
      ],
      messages: [{ id: 'u-acp', role: 'user', displayContent: '整理当前文档' }],
      pendingHandoffReason: null,
    });

    fireEvent.click(screen.getByRole('button', { name: '保存并检测' }));

    await waitFor(() => {
      expect(bridge.saveCustomAcpConfig).toHaveBeenCalledWith({
        command: '/opt/homebrew/bin/goose',
        args: ['acp', '--stdio'],
        displayLabel: 'Goose ACP',
      });
      expect(bridge.stopAgentSession).toHaveBeenCalledWith('custom-acp-sess-old');
      expect(bridge.invalidateCachedAgentSessions).toHaveBeenCalledWith({
        providerId: 'custom_acp',
      });
      expect(
        screen.getByText('已保存并检测到可执行文件：/opt/homebrew/bin/goose')
      ).toBeTruthy();
    });
    expect(useAgentStore.getState().sessionIdByProvider.custom_acp).toBeUndefined();
    expect(useAgentStore.getState().pendingHandoffReason).toBe('provider_switch');
    expect(
      useAgentStore.getState().conversations[0]?.externalSessionIds.custom_acp
    ).toBeUndefined();
    expect(screen.getByText('已就绪')).toBeTruthy();
  });

  it('auto-expands Data Sync disclosure on unconfigured S3 and S3 sync error states, and collapses configured AI provider credentials by default', async () => {
    const vaultA = '/vaults/unconfigured-s3';
    const vaultB = '/vaults/error-s3';

    vi.mocked(bridge.s3GetVaultConfig)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({
        configured: true,
        provider: 'aliyun-oss',
        endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
        region: 'oss-cn-hangzhou',
        bucket: 'team-oss',
        prefix: 'beread/team/',
        accessKeyId: 'AKIA-OSS',
        hasSecretKey: true,
        autoSyncEnabled: true,
        encryptionMode: 'e2ee',
        e2eeUnlocked: true,
      } as never);

    useVaultStore.setState({
      vaultPath: vaultA,
      vaultName: 'VaultA',
      recentPaths: [vaultA, vaultB],
      vaultSummaries: {
        [vaultA]: {
          path: vaultA,
          rootPath: vaultA,
          name: 'VaultA',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
        [vaultB]: {
          path: vaultB,
          rootPath: vaultB,
          name: 'VaultB',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
      },
      vaultSyncConfigs: {
        [vaultA]: { mode: 's3' },
        [vaultB]: { mode: 's3' },
      },
      s3Statuses: {
        [vaultB]: {
          configured: true,
          provider: 'aliyun-oss',
          bucket: 'team-oss',
          prefix: 'beread/team/',
          autoSyncEnabled: true,
          encryptionMode: 'e2ee',
          e2eeUnlocked: true,
          phase: 'error',
          lastSyncedAtMs: null,
          trackedFileCount: 8,
          lastSummary: null,
          lastError: '网络连接超时',
        },
      },
    } as Partial<VaultState>);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );

    // 1. Unconfigured S3 auto-expands so the setup form is immediately actionable
    await waitFor(() => {
      const syncBtn = container.querySelector(
        '.beread-disclosure-header'
      ) as HTMLButtonElement;
      expect(syncBtn.getAttribute('aria-expanded')).toBe('true');
      expect(
        syncBtn.querySelector('.beread-disclosure-title')?.textContent
      ).toBe('S3 存储');
      expect(
        syncBtn.querySelector('.beread-disclosure-summary')?.textContent
      ).toBe('未开启');
    });
    expect(
      screen.getByRole('button', { name: '智能粘贴配置或配对码' })
    ).toBeTruthy();

    // 2. Switch to VaultB with phase === 'error' -> auto-expands with error summaryTone
    fireEvent.click(screen.getByRole('button', { name: /切换工作库 \(2\)/ }));
    const popover = screen.getByRole('dialog', { name: '全部工作库' });
    fireEvent.click(within(popover).getAllByRole('option')[1]);

    await waitFor(() => {
      const syncBtn = container.querySelector(
        '.beread-disclosure-header'
      ) as HTMLButtonElement;
      expect(syncBtn.getAttribute('aria-expanded')).toBe('true');
      expect(
        syncBtn.querySelector('.beread-disclosure-title')?.textContent
      ).toBe('阿里云 OSS');
      const summary = syncBtn.querySelector('.beread-disclosure-summary');
      expect(summary?.textContent).toBe('同步异常');
      expect(summary?.classList.contains('is-error')).toBe(true);
    });
    expect(screen.getByText('网络连接超时')).toBeTruthy();

    // 3. Already-configured builtin AI provider collapses 服务与密钥配置 by default and expands on click
    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      {
        id: 'builtin',
        label: 'BeRead 内置助手',
        available: true,
        capabilities: { supportsFullAccess: false },
      },
      { id: 'claude', label: 'Claude Code (CLI)', available: true },
      { id: 'codex', label: 'Codex (CLI)', available: true },
      { id: 'agy', label: 'Agy (CLI)', available: false },
      { id: 'pi', label: 'pi (CLI)', available: false },
      { id: 'dsh', label: 'DSH (CLI)', available: true },
      { id: 'tivano', label: 'Tivano', available: false },
      {
        id: 'custom_acp',
        label: 'Goose ACP',
        available: true,
        binaryPath: '/opt/homebrew/bin/goose',
      },
    ]);
    act(() => {
      useAgentStore.setState({ activeProvider: 'builtin' });
    });

    fireEvent.click(screen.getByRole('tab', { name: 'AI 助手' }));

    const serviceDisclosureBtn = await screen.findByRole('button', {
      name: /服务与密钥配置/,
    });
    await waitFor(() => {
      expect(serviceDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
      expect(
        serviceDisclosureBtn.querySelector('.beread-disclosure-summary')
          ?.textContent
      ).toBe('已配置');
    });
    expect(screen.queryByLabelText('内置助手模型服务配置')).toBeNull();

    fireEvent.click(serviceDisclosureBtn);
    expect(serviceDisclosureBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('内置助手模型服务配置')).toBeTruthy();

    // Switching to already-configured custom_acp also starts collapsed and expands on click
    act(() => {
      useAgentStore.setState({ activeProvider: 'custom_acp' });
    });
    expect(serviceDisclosureBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('自定义 ACP 助手配置')).toBeNull();
    fireEvent.click(serviceDisclosureBtn);
    expect(serviceDisclosureBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('自定义 ACP 助手配置')).toBeTruthy();
  });

  it('pins the hushwood brand entry at the bottom of the sidebar and renders all 7 canonical tool links', async () => {
    render(<SettingsView open onClose={vi.fn()} />);

    const brandBtn = screen.getByRole('button', { name: 'hushwood' });
    expect(brandBtn).toBeTruthy();
    fireEvent.click(brandBtn);

    expect(
      await screen.findByText(
        '一间专注打磨小而美工具的源码开放工作室，愿让日常创作更简单、更惬意。'
      )
    ).toBeTruthy();
    expect(screen.getByRole('heading', { name: '源码开放作品' })).toBeTruthy();
    expect(screen.queryByText(/开源/)).toBeNull();

    const hushwoodPanel = screen.getByRole('tabpanel', { name: 'hushwood' });
    const peerList = within(hushwoodPanel).getByRole('list');
    const peerButtons = within(peerList)
      .getAllByRole('listitem')
      .map((item) => within(item).getByRole('button'));

    expect(
      peerButtons.map((btn) => ({
        title: btn.getAttribute('title'),
        slogan: btn.querySelector('.beread-hushwood-peer-desc')?.textContent,
      }))
    ).toEqual([
      {
        title: 'hushwood.io/tivano/',
        slogan: 'macOS 纯原生 ADE，让创造更舒心、更惬意',
      },
      {
        title: 'hushwood.io/beread/',
        slogan: 'AI 时代的阅读器，智能体创作，你专注阅读',
      },
      {
        title: 'hushwood.io/haustyle/',
        slogan: '沉淀与管理你的审美资产，让智能体懂你的设计理念',
      },
      {
        title: 'hushwood.io/token-taken/',
        slogan: '风格化的 Token 看板，回顾和分享你的投入',
      },
      {
        title: 'hushwood.io/jing/',
        slogan: '优雅、略带禅意的 macOS 清理与卸载工具',
      },
      {
        title: 'hushwood.io/markode/',
        slogan: '随时截取灵感暂存，稍后传递给你的 ADE',
      },
      {
        title: 'hushwood.io/turna/',
        slogan: '常驻菜单栏，多模型服务商轻巧切号',
      },
    ]);

    fireEvent.click(screen.getByRole('button', { name: /联系作者/ }));
    expect(screen.getByText('desk@hushwood.io')).toBeTruthy();
  });

  it('shows accurate SHA-256 verification status, auto-update copy, and whatsNew read-state lifecycle', async () => {
    const dismissSpy = vi.fn(async () => undefined);
    const whatsNewPayload = {
      fromVersion: '0.1.0',
      toVersion: '0.1.1',
      dismissed: false,
      entries: [
        {
          version: '0.1.1',
          date: '2026-12-20',
          body: '### 优化改进\n- 改进本地体验',
        },
      ],
    };

    // Unstaged available update with sha256 + unread whatsNew:
    // (1) must NOT claim SHA-256 verified before staging;
    // (2) closing Settings while viewing incoming notes must NOT dismiss unread whatsNew.
    useAppMetaStore.setState({
      updateState: createUpdateSnapshot({
        currentVersion: '0.1.1',
        allowsAppUpdates: true,
        autoUpdateEnabled: true,
        availableUpdate: { ...MOCK_AVAILABLE_UPDATE, sha256: 'deadbeef' },
        stagedVersion: null,
        whatsNew: whatsNewPayload,
        checkStatus: 'updateAvailable',
      }),
      dismissWhatsNew: dismissSpy,
    } as Partial<AppMetaState>);

    const { rerender } = render(
      <SettingsView open initialTab="version" onClose={vi.fn()} />
    );
    await screen.findByText(/安装时校验签名与 SHA-256/);
    expect(screen.queryByText(/SHA-256 校验通过/)).toBeNull();

    // Auto-update description matches real updater behavior in both states
    fireEvent.click(screen.getByRole('button', { name: /更新偏好/ }));
    expect(
      screen.getByText('定期在后台检查并预下载新版本，退出应用时自动安装已就绪的更新')
    ).toBeTruthy();

    act(() => {
      useAppMetaStore.setState({
        updateState: createUpdateSnapshot({
          currentVersion: '0.1.1',
          allowsAppUpdates: true,
          autoUpdateEnabled: false,
          availableUpdate: { ...MOCK_AVAILABLE_UPDATE, sha256: 'deadbeef' },
          stagedVersion: '0.2.0-b12',
          whatsNew: whatsNewPayload,
          checkStatus: 'updateAvailable',
        }),
      });
    });
    expect(screen.getByText(/签名与 SHA-256 校验通过/)).toBeTruthy();
    expect(
      screen.getByText('关闭后台定期检查与自动下载，仅在你手动检查时获取并安装更新')
    ).toBeTruthy();

    // Closing while incoming notes are shown keeps unread whatsNew intact
    rerender(<SettingsView open={false} initialTab="version" onClose={vi.fn()} />);
    expect(dismissSpy).not.toHaveBeenCalled();

    // When viewing installed whatsNew notes, switching away to another tab dismisses it on unmount
    useAppMetaStore.setState({
      updateState: createUpdateSnapshot({
        currentVersion: '0.1.1',
        allowsAppUpdates: true,
        availableUpdate: null,
        whatsNew: whatsNewPayload,
        checkStatus: 'upToDate',
      }),
      dismissWhatsNew: dismissSpy,
    } as Partial<AppMetaState>);

    rerender(<SettingsView open initialTab="version" onClose={vi.fn()} />);
    await screen.findByText('0.1.1 新增内容');
    fireEvent.click(screen.getByRole('tab', { name: '外观' }));
    expect(dismissSpy).toHaveBeenCalledTimes(1);
  });

  it('renders the renamed 许可 tray with MITNC-1.0 summary, opens the full LICENSE modal, and omits the removed tech-stack grid', async () => {
    const { container } = render(
      <SettingsView open initialTab="version" onClose={vi.fn()} />
    );

    const licenseTrayBtn = await screen.findByRole('button', { name: /许可/ });
    expect(
      licenseTrayBtn.querySelector('.beread-mist-tray-title')?.textContent
    ).toBe('许可');
    expect(
      licenseTrayBtn.querySelector('.beread-mist-tray-summary')?.textContent
    ).toBe('MITNC-1.0');
    expect(screen.queryByText('致谢与许可')).toBeNull();
    expect(screen.queryByText('MITNC-1.0 · 开源声明')).toBeNull();

    // Expand the 许可 tray
    expect(licenseTrayBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(licenseTrayBtn);
    expect(licenseTrayBtn.getAttribute('aria-expanded')).toBe('true');

    expect(screen.getByText('MIT + NO CLAUDE License (MITNC-1.0)')).toBeTruthy();
    expect(
      screen.getByText('BeRead 源代码遵循 MITNC-1.0 源码开放许可协议发布')
    ).toBeTruthy();

    // Removed curated tech-stack grid, items, and footnote must not be rendered
    expect(container.querySelector('.beread-about-credits-grid')).toBeNull();
    expect(container.querySelector('.beread-about-credit-item')).toBeNull();
    expect(container.querySelector('.beread-about-credits-note')).toBeNull();
    expect(screen.queryByText(/感谢上述开源项目与社区维护者/)).toBeNull();
    for (const removedName of [
      'Tauri',
      'CodeMirror',
      'React',
      'Vite',
      'DOMPurify',
      'KaTeX',
      'Mermaid',
    ]) {
      expect(screen.queryByText(removedName)).toBeNull();
    }

    // Clicking 查看 opens the full-text LICENSE modal and close button dismisses it
    fireEvent.click(screen.getByRole('button', { name: '查看' }));
    const dialog = screen.getByRole('dialog', { name: 'MITNC-1.0 源码开放许可协议' });
    expect(dialog).toBeTruthy();
    expect(
      within(dialog).getByText(/SPDX-License-Identifier: LicenseRef-MITNC-1\.0/)
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭许可协议' }));
    expect(
      screen.queryByRole('dialog', { name: 'MITNC-1.0 源码开放许可协议' })
    ).toBeNull();
  });

  it('shows 同步失败 feedback when syncVaultGit returns null or throws, never falling back to 已完成同步', async () => {
    const repoVault = '/vaults/git-fail';
    const syncVaultGitMock = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('remote rejected'));

    useVaultStore.setState({
      vaultPath: repoVault,
      vaultName: 'GitFail',
      gitStatus: {
        isRepo: true,
        branch: 'main',
        dirtyCount: 1,
        ahead: 0,
        behind: 0,
      },
      recentPaths: [repoVault],
      vaultSummaries: {
        [repoVault]: {
          path: repoVault,
          rootPath: repoVault,
          name: 'GitFail',
          exists: true,
          isIcloudDrive: false,
          gitStatus: {
            isRepo: true,
            branch: 'main',
            dirtyCount: 1,
            ahead: 0,
            behind: 0,
          },
        },
      },
      vaultSyncConfigs: { [repoVault]: { mode: 'git' } },
      syncVaultGit: syncVaultGitMock,
    } as Partial<VaultState>);

    const { container } = render(
      <SettingsView open initialTab="vault" onClose={vi.fn()} />
    );

    fireEvent.click(
      container.querySelector('.beread-disclosure-header') as HTMLButtonElement
    );

    // 1. syncVaultGit returns null -> shows 同步失败..., never 已完成同步
    fireEvent.click(screen.getByRole('button', { name: '立即同步' }));
    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toMatch(/^同步失败/);
    });
    expect(screen.queryByText('已完成同步')).toBeNull();

    // 2. syncVaultGit rejects -> shows 同步失败：remote rejected
    fireEvent.click(screen.getByRole('button', { name: '立即同步' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('同步失败：remote rejected');
    });
  });

  it('preserves unsaved Custom ACP edits when saving Built-in AI and vice versa', async () => {
    render(<SettingsView open initialTab="ai" onClose={vi.fn()} />);
    await waitFor(() => {
      expect(bridge.getAiProvidersConfig).toHaveBeenCalledTimes(1);
    });

    // Draft unsaved Custom ACP edits
    fireEvent.click(screen.getByRole('button', { name: '默认助手' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: /更多外部 CLI/,
      })
    );
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: '自定义 ACP 助手（未配置）',
      })
    );
    fireEvent.change(screen.getByLabelText('可执行文件 / 命令'), {
      target: { value: '/tmp/my-draft-acp' },
    });
    fireEvent.change(screen.getByLabelText('启动参数'), {
      target: { value: '--draft-arg' },
    });

    // Switch to Built-in AI and save Ollama config
    fireEvent.click(screen.getByRole('button', { name: '默认助手' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: 'BeRead 内置助手（未配置）',
      })
    );
    const configBlock = screen.getByLabelText('内置助手模型服务配置');
    fireEvent.click(
      within(
        within(configBlock).getByRole('radiogroup', { name: '服务提供方' })
      ).getByRole('radio', { name: '本地 Ollama' })
    );
    fireEvent.change(screen.getByLabelText('默认模型（可选）'), {
      target: { value: 'qwen2.5:7b' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('内置助手配置已保存');

    // Type another unsaved edit in Built-in AI, then switch back to Custom ACP and verify draft survived
    fireEvent.change(screen.getByLabelText('默认模型（可选）'), {
      target: { value: 'unsaved-ollama-draft' },
    });

    fireEvent.click(screen.getByRole('button', { name: '默认助手' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: /更多外部 CLI/,
      })
    );
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: '自定义 ACP 助手（未配置）',
      })
    );
    expect(
      (screen.getByLabelText('可执行文件 / 命令') as HTMLInputElement).value
    ).toBe('/tmp/my-draft-acp');
    expect((screen.getByLabelText('启动参数') as HTMLInputElement).value).toBe(
      '--draft-arg'
    );

    // Save Custom ACP and verify unsaved Built-in AI draft survived after save completes
    fireEvent.click(screen.getByRole('button', { name: '保存并检测' }));
    await waitFor(() => {
      expect(bridge.saveCustomAcpConfig).toHaveBeenCalledTimes(1);
    });
    await screen.findByText(/配置已保存|已保存并检测到可执行文件/);
    fireEvent.click(screen.getByRole('button', { name: '默认助手' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '默认助手' })).getByRole('menuitem', {
        name: 'BeRead 内置助手（未配置）',
      })
    );
    expect(
      (screen.getByLabelText('默认模型（可选）') as HTMLInputElement).value
    ).toBe('unsaved-ollama-draft');
  });

  it('disables S3 form inputs while saving and restores persisted 正文字号 from localStorage', async () => {
    window.localStorage.setItem('beread.docFontSize.v1', '16');
    const path = '/Users/reader/Notes';
    let resolveSave!: (value: unknown) => void;
    vi.mocked(bridge.s3GetVaultConfig).mockResolvedValueOnce(null as never);
    vi.mocked(bridge.s3SaveVaultConfig).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }) as never
    );

    useVaultStore.setState({
      vaultPath: path,
      vaultName: 'Notes',
      recentPaths: [path],
      vaultSyncConfigs: { [path]: { mode: 's3' } },
    } as Partial<VaultState>);

    const { container } = render(
      <SettingsView open initialTab="appearance" onClose={vi.fn()} />
    );

    // Persisted font size 16px -> 舒适 checked & CSS variable applied
    const fontSizeGroup = screen.getByRole('radiogroup', { name: '正文字号' });
    expect(
      within(fontSizeGroup)
        .getByRole('radio', { name: '舒适' })
        .getAttribute('aria-checked')
    ).toBe('true');
    expect(
      document.documentElement.style.getPropertyValue('--beread-doc-font-size')
    ).toBe('16px');

    // Switch to Vault tab and test S3 input disabling during in-flight save
    fireEvent.click(screen.getByRole('tab', { name: 'Vault 管理' }));
    const endpointInput = (await screen.findByLabelText(
      'R2 Account ID 或 Endpoint'
    )) as HTMLInputElement;
    const bucketInput = screen.getByLabelText('存储桶（Bucket）') as HTMLInputElement;
    fireEvent.change(endpointInput, { target: { value: 'https://example.com' } });
    fireEvent.change(screen.getByLabelText('Access Key ID'), {
      target: { value: 'access' },
    });
    fireEvent.change(screen.getByLabelText('Secret Access Key'), {
      target: { value: 'secret' },
    });
    fireEvent.change(bucketInput, { target: { value: 'notes' } });
    fireEvent.change(screen.getByLabelText('同步加密密码'), {
      target: { value: 'password1' },
    });
    fireEvent.change(screen.getByLabelText('确认加密密码'), {
      target: { value: 'password1' },
    });

    fireEvent.click(screen.getByRole('button', { name: '验证并开启同步' }));
    expect(endpointInput.disabled).toBe(true);
    expect(bucketInput.disabled).toBe(true);

    act(() => {
      resolveSave({
        provider: 'cloudflare-r2',
        endpoint: 'https://example.com',
        bucket: 'notes',
        accessKeyId: 'access',
        hasSecret: true,
        encryptionMode: 'e2ee',
        e2eeUnlocked: true,
      });
    });
    const syncBody = container.querySelector(
      '.beread-disclosure-body'
    ) as HTMLElement;
    expect(await within(syncBody).findByText('已连接')).toBeTruthy();
  });

  it('uses hover-only destructive styling (is-danger-hover) on AssetManagerModal unused cleanup trigger and confirm buttons', async () => {
    const vaultRoot = '/Users/reader/Notes';
    const unusedPng: VaultAssetEntry = {
      name: 'orphan.png',
      path: `${vaultRoot}/assets/orphan.png`,
      relPath: 'assets/orphan.png',
      sizeBytes: 512,
      modifiedMs: 1700000000000,
      inRootAssets: true,
    };
    vi.mocked(bridge.listVaultAssets).mockResolvedValueOnce([unusedPng]);
    useVaultStore.setState({
      vaultPath: vaultRoot,
      vaultName: 'Notes',
      tree: [],
      tabDocs: {},
    } as Partial<VaultState>);

    render(<AssetManagerModal open onClose={vi.fn()} />);

    const triggerBtn = await screen.findByRole('button', {
      name: '清理未引用附件 (1)',
    });
    expect(triggerBtn.classList.contains('is-danger-hover')).toBe(true);
    expect(triggerBtn.classList.contains('is-danger')).toBe(false);

    fireEvent.click(triggerBtn);
    const confirmBtn = screen.getByRole('button', {
      name: '确认移入废纸篓 (1)',
    });
    expect(confirmBtn.classList.contains('is-danger-hover')).toBe(true);
    expect(confirmBtn.classList.contains('is-danger')).toBe(false);
  });

  it('switches Settings sidebar tabs and labels to English when clicking English in Appearance -> Language and persists beread.locale.v1', async () => {
    render(<SettingsView open onClose={vi.fn()} />);

    const langGroup = screen.getByRole('radiogroup', { name: '语言' });
    expect(within(langGroup).getByRole('radio', { name: '跟随系统' }).getAttribute('aria-checked')).toBe('true');
    expect(within(langGroup).getByRole('radio', { name: '简体中文' }).getAttribute('aria-checked')).toBe('false');
    const englishRadio = within(langGroup).getByRole('radio', { name: 'English' });
    expect(englishRadio.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(englishRadio);

    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en-US');
    expect(document.documentElement.lang).toBe('en');

    const tablist = screen.getByRole('tablist', { name: 'Settings categories' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      'Appearance',
      'AI Assistant',
      'Vault',
      'Shortcuts',
      'About',
    ]);

    expect(screen.getByRole('button', { name: 'Back to Workspace' }).textContent?.trim()).toBe('Workspace');
    expect(screen.getByRole('tabpanel', { name: 'Appearance' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Color Mode' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Page & Top Bar' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Language' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Font Size' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Page Width' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Auto-Hide Top Bar' })).toBeTruthy();

    // Shortcut categories & actions dynamically localize in English too
    fireEvent.click(within(tablist).getByRole('tab', { name: 'Shortcuts' }));
    expect(screen.getByRole('tabpanel', { name: 'Shortcuts' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Reading & View' })).toBeTruthy();
    expect(screen.getByText('Undo')).toBeTruthy();

    // About tab renders Check Now and English release notes by default when locale is en-US
    act(() => {
      useAppMetaStore.setState({
        updateState: createUpdateSnapshot({
          changelogEntries: [
            {
              version: '0.1.0',
              date: '2026-12-01',
              body: '## English\n### New features\n- Native bilingual interface\n## 简体中文\n### 新功能\n- 原生双语界面',
            },
          ],
        }),
      });
    });
    fireEvent.click(within(tablist).getByRole('tab', { name: 'About' }));
    expect(await screen.findByRole('button', { name: 'Check Now' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Release Notes/ }));
    expect(screen.getByText('Native bilingual interface')).toBeTruthy();
  });
});
