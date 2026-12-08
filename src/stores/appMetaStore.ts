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
  diagnosticsError: string | null;
  logInfo: LogInfo | null;
  updateCacheUsage: StorageUsageInfo | null;
  recentLogs: LogEntry[];
  isLoadingLogs: boolean;
  isCleaningLogs: boolean;
  isCleaningCache: boolean;
  hasPendingBlockEdit: boolean;
  initialized: boolean;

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

export const useAppMetaStore = create<AppMetaState>((set, get) => ({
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

  setHasPendingBlockEdit: (pending: boolean) => {
    if (get().hasPendingBlockEdit !== pending) {
      set({ hasPendingBlockEdit: pending });
    }
  },

  initAppMeta: async () => {
    let disposed = false;
    let unlistenUpdater: (() => void) | null = null;

    const applySnapshot = (snapshot: AppUpdateSnapshot) => {
      if (disposed) return;
      set((state) => ({
        updateState: snapshot,
        isCheckingUpdate: snapshot.checkStatus === 'checking',
        isInstallingUpdate: isInstallPhaseActive(snapshot.installProgress.phase),
        updateActionError:
          snapshot.checkStatus === 'upToDate' ||
          snapshot.checkStatus === 'updateAvailable'
            ? null
            : state.updateActionError,
      }));
    };

    try {
      const unlisten = await bridge.listenUpdaterState(applySnapshot);
      if (disposed) {
        unlisten();
      } else {
        unlistenUpdater = unlisten;
      }
    } catch (err) {
      logWarn('updater', `Failed to subscribe updater state: ${toErrorMessage(err)}`);
    }

    try {
      const snapshot = await bridge.getAppUpdateState();
      applySnapshot(snapshot);
    } catch (err) {
      const msg = toErrorMessage(err);
      logWarn('updater', `Failed to fetch initial app update state: ${msg}`);
      if (!disposed) {
        set({ updateActionError: msg });
      }
    } finally {
      if (!disposed) {
        set({ initialized: true });
      }
    }

    const handleWindowFocus = () => {
      if (disposed) return;
      const { updateState, isCheckingUpdate, isInstallingUpdate } = get();
      if (
        !updateState ||
        !updateState.allowsAppUpdates ||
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
      if (unlistenUpdater) {
        unlistenUpdater();
        unlistenUpdater = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleWindowFocus);
      }
    };
  },

  checkForUpdates: async (manual = true) => {
    if (get().isCheckingUpdate) {
      return get().updateState;
    }
    set({
      isCheckingUpdate: true,
      ...(manual ? { updateActionError: null } : {}),
    });
    try {
      const snapshot = await bridge.checkForUpdates(manual);
      set({
        updateState: snapshot,
        isCheckingUpdate: snapshot.checkStatus === 'checking',
        isInstallingUpdate: isInstallPhaseActive(snapshot.installProgress.phase),
        updateActionError: manual ? snapshot.lastError : null,
      });
      return snapshot;
    } catch (err) {
      const msg = toErrorMessage(err);
      logWarn('updater', `Check for updates failed: ${msg}`);
      set((state) => ({
        isCheckingUpdate: false,
        updateActionError: manual ? msg : state.updateActionError,
      }));
      return null;
    }
  },

  setAutoUpdateEnabled: async (enabled: boolean) => {
    set({ updateActionError: null });
    try {
      const snapshot = await bridge.setAutoUpdateEnabled(enabled);
      set({
        updateState: snapshot,
        isCheckingUpdate: snapshot.checkStatus === 'checking',
        isInstallingUpdate: isInstallPhaseActive(snapshot.installProgress.phase),
      });
    } catch (err) {
      const msg = toErrorMessage(err);
      logError('updater', `Failed to set auto update (${enabled}): ${msg}`);
      set({ updateActionError: msg });
    }
  },

  setUpdateChannel: async (channel: UpdateChannel) => {
    if (get().isInstallingUpdate) {
      return;
    }
    set({ updateActionError: null });
    try {
      const snapshot = await bridge.setUpdateChannel(channel);
      set({
        updateState: snapshot,
        isCheckingUpdate: snapshot.checkStatus === 'checking',
        isInstallingUpdate: isInstallPhaseActive(snapshot.installProgress.phase),
      });
    } catch (err) {
      const msg = toErrorMessage(err);
      logError('updater', `Failed to set update channel (${channel}): ${msg}`);
      set({ updateActionError: msg });
    }
  },

  installAvailableUpdate: async (
    hasUnsavedEdits: boolean,
    hasActiveAgentTurn: boolean
  ) => {
    if (get().isInstallingUpdate) {
      return;
    }
    set({ isInstallingUpdate: true, updateActionError: null });
    try {
      const snapshot = await bridge.installAvailableUpdate(
        hasUnsavedEdits,
        hasActiveAgentTurn
      );
      set({
        updateState: snapshot,
        isCheckingUpdate: snapshot.checkStatus === 'checking',
        isInstallingUpdate: isInstallPhaseActive(snapshot.installProgress.phase),
        updateActionError:
          snapshot.installProgress.phase === 'failed'
            ? snapshot.installProgress.message ?? snapshot.lastError
            : null,
      });
    } catch (err) {
      const msg = toErrorMessage(err);
      logError('updater', `Install available update failed: ${msg}`);
      set({
        isInstallingUpdate: false,
        updateActionError: msg,
      });
    }
  },

  dismissWhatsNew: async () => {
    const state = get().updateState;
    const version = state?.whatsNew?.toVersion ?? state?.currentVersion;
    if (!version) return;
    try {
      const snapshot = await bridge.dismissWhatsNew(version);
      set({
        updateState: snapshot,
        isCheckingUpdate: snapshot.checkStatus === 'checking',
        isInstallingUpdate: isInstallPhaseActive(snapshot.installProgress.phase),
      });
    } catch (err) {
      const msg = toErrorMessage(err);
      logWarn('updater', `Dismiss what's new failed: ${msg}`);
      set({ updateActionError: msg });
    }
  },

  openReleasePage: async (url: string) => {
    try {
      await bridge.openReleasePage(url);
    } catch (err) {
      const msg = toErrorMessage(err);
      logWarn('updater', `Open release page failed: ${msg}`);
      set({ updateActionError: msg });
    }
  },

  refreshDiagnostics: async () => {
    const [logRes, cacheRes] = await Promise.allSettled([
      bridge.getLogInfo(),
      bridge.getUpdateCacheUsage(),
    ]);
    const patch: Partial<AppMetaState> = {};
    if (logRes.status === 'fulfilled') {
      patch.logInfo = logRes.value;
    } else {
      logWarn('diagnostics', `Failed to get log info: ${toErrorMessage(logRes.reason)}`);
    }
    if (cacheRes.status === 'fulfilled') {
      patch.updateCacheUsage = cacheRes.value;
    } else {
      logWarn(
        'diagnostics',
        `Failed to get update cache usage: ${toErrorMessage(cacheRes.reason)}`
      );
    }
    if (Object.keys(patch).length > 0) {
      set(patch);
    }
  },

  setLogLevel: async (level: LogLevel) => {
    try {
      const logInfo = await bridge.setLogLevel(level);
      setCachedFrontendLogLevel(logInfo.level ?? level);
      set({ logInfo });
    } catch (err) {
      logWarn('diagnostics', `Failed to set log level (${level}): ${toErrorMessage(err)}`);
    }
  },

  loadRecentLogs: async (maxLines?: number, minLevel?: LogLevel) => {
    set({ isLoadingLogs: true });
    try {
      const recentLogs = await bridge.readRecentLogs(maxLines, minLevel);
      set({ recentLogs });
    } catch (err) {
      logWarn('diagnostics', `Failed to load recent logs: ${toErrorMessage(err)}`);
    } finally {
      set({ isLoadingLogs: false });
    }
  },

  openLogDir: async () => {
    try {
      await bridge.openLogDir();
    } catch (err) {
      logWarn('diagnostics', `Failed to open log dir: ${toErrorMessage(err)}`);
    }
  },

  clearOldLogs: async () => {
    if (get().isCleaningLogs) return;
    set({ isCleaningLogs: true, diagnosticsError: null });
    try {
      const logInfo = await bridge.clearOldLogs();
      set({ logInfo, recentLogs: [] });
    } catch (err) {
      const msg = toErrorMessage(err);
      logWarn('diagnostics', `Failed to clear old logs: ${msg}`);
      set({ diagnosticsError: msg });
      throw err;
    } finally {
      set({ isCleaningLogs: false });
    }
  },

  clearUpdateCache: async () => {
    if (get().isCleaningCache) return;
    set({ isCleaningCache: true, diagnosticsError: null });
    try {
      const updateCacheUsage = await bridge.clearUpdateCache();
      set({ updateCacheUsage });
    } catch (err) {
      const msg = toErrorMessage(err);
      logWarn('diagnostics', `Failed to clear update cache: ${msg}`);
      set({ diagnosticsError: msg });
      throw err;
    } finally {
      set({ isCleaningCache: false });
    }
  },

  copyDiagnosticsSummary: async () => {
    try {
      const summary = await bridge.getDiagnosticsSummary();
      const copied = await copyTextToClipboard(summary);
      if (!copied) {
        logWarn('diagnostics', 'Clipboard copy returned false');
      }
      return copied;
    } catch (err) {
      logWarn(
        'diagnostics',
        `Failed to copy diagnostics summary: ${toErrorMessage(err)}`
      );
      return false;
    }
  },

  exportDiagnosticsLog: async () => {
    set({ diagnosticsError: null });
    try {
      return await bridge.exportDiagnosticsLog();
    } catch (err) {
      const msg = toErrorMessage(err);
      logWarn('diagnostics', `Failed to export diagnostics log: ${msg}`);
      set({ diagnosticsError: msg });
      throw err;
    }
  },
}));
