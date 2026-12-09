import { create } from 'zustand';
import type {
  AppUpdateSnapshot,
  LogEntry,
  LogInfo,
  LogLevel,
  StorageUsageInfo,
  UpdateChannel,
  UpdateInstallPhase,
} from '../types';
import * as bridge from '../services/bridge';
import {
  logError,
  logWarn,
  setCachedFrontendLogLevel,
} from '../services/logger';
import { copyTextToClipboard } from '../utils/clipboard';

const FOCUS_RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const ACTIVE_INSTALL_PHASES: ReadonlySet<UpdateInstallPhase> = new Set([
  'preparing',
  'downloading',
  'verifying',
  'staging',
  'handoff',
]);

function isInstallPhaseActive(phase: UpdateInstallPhase): boolean {
  return ACTIVE_INSTALL_PHASES.has(phase);
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim()) {
    return err.trim();
  }
  return '操作失败，请稍后重试';
}

export interface AppMetaState {
  updateState: AppUpdateSnapshot | null;
  isCheckingUpdate: boolean;
  isInstallingUpdate: boolean;
  updateActionError: string | null;
  logInfo: LogInfo | null;
  updateCacheUsage: StorageUsageInfo | null;
  recentLogs: LogEntry[];
  isLoadingLogs: boolean;
  hasPendingBlockEdit: boolean;

  setHasPendingBlockEdit: (pending: boolean) => void;
  initAppMeta: () => Promise<() => void>;
  checkForUpdates: (manual?: boolean) => Promise<AppUpdateSnapshot | null>;
  setAutoUpdateEnabled: (enabled: boolean) => Promise<void>;
  setUpdateChannel: (channel: UpdateChannel) => Promise<void>;
  installAvailableUpdate: (
    hasUnsavedEdits: boolean,
    hasActiveAgentTurn: boolean
  ) => Promise<void>;
  dismissWhatsNew: () => Promise<void>;
  openReleasePage: (url: string) => Promise<void>;
  refreshDiagnostics: () => Promise<void>;
  setLogLevel: (level: LogLevel) => Promise<void>;
  loadRecentLogs: (maxLines?: number, minLevel?: LogLevel) => Promise<void>;
  openLogDir: () => Promise<void>;
  clearOldLogs: () => Promise<void>;
  clearUpdateCache: () => Promise<void>;
  copyDiagnosticsSummary: () => Promise<boolean>;
  exportDiagnosticsLog: () => Promise<string | null>;
}

export const useAppMetaStore = create<AppMetaState>((set, get) => {
  const inFlight = { logs: false, cache: false };

  const applyUpdateSnapshot = (
    snapshot: AppUpdateSnapshot,
    extra?:
      | Partial<AppMetaState>
      | ((state: AppMetaState) => Partial<AppMetaState>)
  ) => {
    const base: Partial<AppMetaState> = {
      updateState: snapshot,
      isCheckingUpdate: snapshot.checkStatus === 'checking',
      isInstallingUpdate: isInstallPhaseActive(snapshot.installProgress.phase),
    };
    set(
      typeof extra === 'function'
        ? (state) => ({ ...base, ...extra(state) })
        : extra
          ? { ...base, ...extra }
          : base
    );
  };

  const runMetaAction = async <T>(
    scope: 'updater' | 'diagnostics',
    errorPrefix: string,
    fn: () => Promise<T>,
    opts?: {
      level?: 'warn' | 'error';
      setUpdateError?: boolean;
      onError?: (msg: string) => void;
      rethrow?: boolean;
      fallback?: T;
    }
  ): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      const msg = toErrorMessage(err);
      (opts?.level === 'error' ? logError : logWarn)(scope, `${errorPrefix}: ${msg}`);
      if (opts?.setUpdateError) set({ updateActionError: msg });
      opts?.onError?.(msg);
      if (opts?.rethrow) throw err;
      return opts?.fallback as T;
    }
  };

  const runExclusiveCleanup = async (
    key: keyof typeof inFlight,
    errorPrefix: string,
    fn: () => Promise<void>
  ) => {
    if (inFlight[key]) return;
    inFlight[key] = true;
    try {
      await runMetaAction('diagnostics', errorPrefix, fn, { rethrow: true });
    } finally {
      inFlight[key] = false;
    }
  };

  return {
    updateState: null,
    isCheckingUpdate: false,
    isInstallingUpdate: false,
    updateActionError: null,
    logInfo: null,
    updateCacheUsage: null,
    recentLogs: [],
    isLoadingLogs: false,
    hasPendingBlockEdit: false,

    setHasPendingBlockEdit: (pending: boolean) => {
      if (get().hasPendingBlockEdit !== pending) set({ hasPendingBlockEdit: pending });
    },

    initAppMeta: async () => {
      let disposed = false;
      let unlistenUpdater: (() => void) | null = null;

      const applySnapshot = (snapshot: AppUpdateSnapshot) => {
        if (disposed) return;
        applyUpdateSnapshot(snapshot, (state) => ({
          updateActionError:
            snapshot.checkStatus === 'upToDate' ||
            snapshot.checkStatus === 'updateAvailable'
              ? null
              : state.updateActionError,
        }));
      };

      await runMetaAction('updater', 'Failed to subscribe updater state', async () => {
        const unlisten = await bridge.listenUpdaterState(applySnapshot);
        if (disposed) unlisten();
        else unlistenUpdater = unlisten;
      });

      await runMetaAction(
        'updater',
        'Failed to fetch initial app update state',
        async () => applySnapshot(await bridge.getAppUpdateState()),
        { onError: (msg) => { if (!disposed) set({ updateActionError: msg }); } }
      );

      const handleWindowFocus = () => {
        if (disposed) return;
        const { updateState, isCheckingUpdate, isInstallingUpdate } = get();
        if (
          !updateState?.allowsAppUpdates ||
          !updateState.autoUpdateEnabled ||
          isCheckingUpdate ||
          isInstallingUpdate
        ) {
          return;
        }
        const lastCheckedMs = updateState.lastCheckedAt
          ? Date.parse(updateState.lastCheckedAt)
          : Number.NaN;
        const elapsed = Number.isFinite(lastCheckedMs)
          ? Date.now() - lastCheckedMs
          : Number.POSITIVE_INFINITY;
        if (elapsed >= FOCUS_RECHECK_INTERVAL_MS) {
          void get().checkForUpdates(false);
        }
      };

      if (typeof window !== 'undefined') {
        window.addEventListener('focus', handleWindowFocus);
      }

      return () => {
        disposed = true;
        unlistenUpdater?.();
        unlistenUpdater = null;
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', handleWindowFocus);
        }
      };
    },

    checkForUpdates: async (manual = true) => {
      if (get().isCheckingUpdate) return get().updateState;
      set({ isCheckingUpdate: true, ...(manual ? { updateActionError: null } : {}) });
      return runMetaAction<AppUpdateSnapshot | null>(
        'updater',
        'Check for updates failed',
        async () => {
          const snapshot = await bridge.checkForUpdates(manual);
          applyUpdateSnapshot(snapshot, {
            updateActionError: manual ? snapshot.lastError : null,
          });
          return snapshot;
        },
        {
          fallback: null,
          onError: (msg) =>
            set((state) => ({
              isCheckingUpdate: false,
              updateActionError: manual ? msg : state.updateActionError,
            })),
        }
      );
    },

    setAutoUpdateEnabled: async (enabled: boolean) => {
      set({ updateActionError: null });
      await runMetaAction(
        'updater',
        `Failed to set auto update (${enabled})`,
        async () => applyUpdateSnapshot(await bridge.setAutoUpdateEnabled(enabled)),
        { level: 'error', setUpdateError: true }
      );
    },

    setUpdateChannel: async (channel: UpdateChannel) => {
      if (get().isInstallingUpdate) return;
      set({ updateActionError: null });
      await runMetaAction(
        'updater',
        `Failed to set update channel (${channel})`,
        async () => applyUpdateSnapshot(await bridge.setUpdateChannel(channel)),
        { level: 'error', setUpdateError: true }
      );
    },

    installAvailableUpdate: async (hasUnsavedEdits, hasActiveAgentTurn) => {
      if (get().isInstallingUpdate) return;
      set({ isInstallingUpdate: true, updateActionError: null });
      await runMetaAction(
        'updater',
        'Install available update failed',
        async () => {
          const snapshot = await bridge.installAvailableUpdate(
            hasUnsavedEdits,
            hasActiveAgentTurn
          );
          applyUpdateSnapshot(snapshot, {
            updateActionError:
              snapshot.installProgress.phase === 'failed'
                ? snapshot.installProgress.message ?? snapshot.lastError
                : null,
          });
        },
        {
          level: 'error',
          onError: (msg) => set({ isInstallingUpdate: false, updateActionError: msg }),
        }
      );
    },

    dismissWhatsNew: async () => {
      const state = get().updateState;
      const version = state?.whatsNew?.toVersion ?? state?.currentVersion;
      if (!version) return;
      await runMetaAction(
        'updater',
        "Dismiss what's new failed",
        async () => applyUpdateSnapshot(await bridge.dismissWhatsNew(version)),
        { setUpdateError: true }
      );
    },

    openReleasePage: async (url: string) => {
      await runMetaAction(
        'updater',
        'Open release page failed',
        () => bridge.openReleasePage(url),
        { setUpdateError: true }
      );
    },

    refreshDiagnostics: async () => {
      const [logRes, cacheRes] = await Promise.allSettled([
        bridge.getLogInfo(),
        bridge.getUpdateCacheUsage(),
      ]);
      const patch: Partial<AppMetaState> = {};
      if (logRes.status === 'fulfilled') patch.logInfo = logRes.value;
      else logWarn('diagnostics', `Failed to get log info: ${toErrorMessage(logRes.reason)}`);
      if (cacheRes.status === 'fulfilled') patch.updateCacheUsage = cacheRes.value;
      else logWarn('diagnostics', `Failed to get update cache usage: ${toErrorMessage(cacheRes.reason)}`);
      if (Object.keys(patch).length > 0) set(patch);
    },

    setLogLevel: async (level: LogLevel) => {
      await runMetaAction('diagnostics', `Failed to set log level (${level})`, async () => {
        const logInfo = await bridge.setLogLevel(level);
        setCachedFrontendLogLevel(logInfo.level ?? level);
        set({ logInfo });
      });
    },

    loadRecentLogs: async (maxLines?: number, minLevel?: LogLevel) => {
      set({ isLoadingLogs: true });
      try {
        await runMetaAction('diagnostics', 'Failed to load recent logs', async () => {
          set({ recentLogs: await bridge.readRecentLogs(maxLines, minLevel) });
        });
      } finally {
        set({ isLoadingLogs: false });
      }
    },

    openLogDir: async () => {
      await runMetaAction('diagnostics', 'Failed to open log dir', () => bridge.openLogDir());
    },

    clearOldLogs: () =>
      runExclusiveCleanup('logs', 'Failed to clear old logs', async () => {
        const logInfo = await bridge.clearOldLogs();
        set({ logInfo, recentLogs: [] });
      }),

    clearUpdateCache: () =>
      runExclusiveCleanup('cache', 'Failed to clear update cache', async () => {
        set({ updateCacheUsage: await bridge.clearUpdateCache() });
      }),

    copyDiagnosticsSummary: () =>
      runMetaAction(
        'diagnostics',
        'Failed to copy diagnostics summary',
        async () => {
          const copied = await copyTextToClipboard(await bridge.getDiagnosticsSummary());
          if (!copied) logWarn('diagnostics', 'Clipboard copy returned false');
          return copied;
        },
        { fallback: false }
      ),

    exportDiagnosticsLog: () =>
      runMetaAction(
        'diagnostics',
        'Failed to export diagnostics log',
        () => bridge.exportDiagnosticsLog(),
        { rethrow: true }
      ),
  };
});
