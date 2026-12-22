import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from './i18n';
import { TopBar } from './components/TopBar';
import { VaultSidebar } from './components/VaultSidebar';
import { ReadingSurface } from './components/ReadingSurface';
import { AiAssistant } from './components/AiAssistant';
import { LockClosedIcon, WarningTriangleIcon } from './components/ChromeIcons';
import type { SettingsTab } from './components/SettingsView';
import {
  registerBeforeEntryRenameHook,
  registerBeforeVaultLeaveGuard,
  registerBeforeVaultSwitchHook,
  registerEntryPathChangedHook,
  useVaultStore,
} from './stores/vaultStore';
import { initAgentListeners, useAgentStore } from './stores/agentStore';
import { useAppMetaStore } from './stores/appMetaStore';
import { installGlobalErrorLogging } from './services/logger';
import { invoke } from '@tauri-apps/api/core';
import {
  exportHtmlDocument,
  isTauriRuntime,
  readDocument,
  readVaultBinaryBase64,
  setWindowAppearance,
  syncInstallBlockers,
} from './services/bridge';
import type { PageWidth, ViewMode } from './types';
import { copyRichHtmlToClipboard } from './utils/clipboard';
import { displayFileName } from './utils/fileName';
import { lazyComponent } from './utils/lazyComponent';
import { isComposingKeyboardEvent } from './utils/overlayUtils';
import { applyPanelOpacity } from './utils/panelOpacity';
import {
  matchesIndexedFamilyShortcut,
  matchesShortcut,
  resolveShortcut,
} from './utils/shortcuts';

const MemoVaultSidebar = memo(VaultSidebar);
const MemoAiAssistant = memo(AiAssistant);

const SourceEditor = lazyComponent(() => import('./components/SourceEditor').then((m) => m.SourceEditor));
const LivePreviewEditor = lazyComponent(() => import('./components/LivePreviewEditor').then((m) => m.LivePreviewEditor));
const SettingsView = lazyComponent(() => import('./components/SettingsView').then((m) => m.SettingsView));
const QuickSwitcherModal = lazyComponent(() => import('./components/QuickSwitcherModal').then((m) => m.QuickSwitcherModal));
const SearchModal = lazyComponent(() => import('./components/SearchModal').then((m) => m.SearchModal));

// .beread-settings-overlay transition is 0.14s (140ms) + 50ms safety margin before unmounting
const SETTINGS_CLOSE_UNMOUNT_MS = 190;
const MD_FILE_RE = /\.(md|markdown|mdx)$/i;
const FUNCTION_KEY_EVENT_RE = /^F([1-9]|1[0-2])$/i;

function isInsideEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest('.cm-editor') || target.isContentEditable) return true;
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true;
  const root = target.getRootNode();
  return root instanceof ShadowRoot && root.activeElement instanceof HTMLElement && root.activeElement.isContentEditable;
}

function blurWorkspaceActiveElement(): void {
  if (typeof document === 'undefined') return;
  const activeEl = document.activeElement;
  if (activeEl instanceof HTMLElement && activeEl.closest('.beread-workspace')) {
    activeEl.blur();
  }
}

function isBlockingModalBackdrop(el: Element): boolean {
  return (
    el.classList.contains('beread-modal-backdrop') &&
    !el.querySelector('.beread-quick-switcher, .beread-search-modal')
  );
}

function isErrorStatusMessage(message: string): boolean {
  return /失败|冲突|error|failed|cannot|CONFLICT|PATCH_MISMATCH|STALE_OFFSET/i.test(message);
}

function waitWithTimeout(promise: Promise<unknown>, ms: number, timers: Set<number>): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timerId);
      timers.delete(timerId);
      resolve();
    };
    const timerId = window.setTimeout(finish, ms);
    timers.add(timerId);
    promise.then(finish, finish);
  });
}

async function printHtmlInHiddenIframe(html: string): Promise<void> {
  if (typeof document === 'undefined' || !document.body) {
    throw new Error('Document body unavailable for iframe printing');
  }

  document.querySelectorAll('iframe[data-beread-print-frame="true"]').forEach((stale) => stale.remove());

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.dataset.bereadPrintFrame = 'true';
  Object.assign(iframe.style, {
    position: 'fixed',
    top: '-10000px',
    left: '-10000px',
    width: '800px',
    height: '600px',
    border: '0',
    opacity: '0',
    pointerEvents: 'none',
  });

  const activeTimers = new Set<number>();
  let cleaned = false;
  let printWindowRef: Window | null = null;
  let onLoadRef: (() => void) | null = null;
  let onErrorRef: (() => void) | null = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const id of activeTimers) window.clearTimeout(id);
    activeTimers.clear();
    if (onLoadRef) iframe.removeEventListener('load', onLoadRef);
    if (onErrorRef) iframe.removeEventListener('error', onErrorRef);
    onLoadRef = null;
    onErrorRef = null;
    if (printWindowRef) {
      try {
        printWindowRef.removeEventListener('afterprint', cleanup);
      } catch {
        // Ignore detached print window errors
      }
      printWindowRef = null;
    }
    window.removeEventListener('beforeunload', cleanup);
    window.removeEventListener('pagehide', cleanup);
    try {
      iframe.srcdoc = '';
    } catch {
      // Ignore srcdoc reset errors on detached iframe
    }
    iframe.remove();
  };

  window.addEventListener('beforeunload', cleanup, { once: true });
  window.addEventListener('pagehide', cleanup, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(loadTimeout);
        activeTimers.delete(loadTimeout);
        if (onLoadRef) iframe.removeEventListener('load', onLoadRef);
        if (onErrorRef) iframe.removeEventListener('error', onErrorRef);
        onLoadRef = null;
        onErrorRef = null;
        if (err) reject(err);
        else resolve();
      };
      const loadTimeout = window.setTimeout(() => settle(new Error('Timed out loading print iframe')), 15_000);
      activeTimers.add(loadTimeout);
      onLoadRef = () => settle();
      onErrorRef = () => settle(new Error('Failed to load print iframe'));
      iframe.addEventListener('load', onLoadRef, { once: true });
      iframe.addEventListener('error', onErrorRef, { once: true });
      iframe.srcdoc = html;
      document.body.appendChild(iframe);
    });

    const printWindow = iframe.contentWindow;
    const printDoc = iframe.contentDocument;
    if (!printWindow || typeof printWindow.print !== 'function') {
      throw new Error('Print iframe contentWindow unavailable');
    }
    printWindowRef = printWindow;

    if (printDoc) {
      const pendingImages = Array.from(printDoc.images).filter((img) => !img.complete);
      if (pendingImages.length > 0) {
        await waitWithTimeout(
          Promise.all(
            pendingImages.map(
              (img) =>
                new Promise<void>((res) => {
                  img.addEventListener('load', () => res(), { once: true });
                  img.addEventListener('error', () => res(), { once: true });
                })
            )
          ),
          3000,
          activeTimers
        );
      }
      if (printDoc.fonts && 'ready' in printDoc.fonts) {
        await waitWithTimeout(printDoc.fonts.ready.catch(() => undefined), 1500, activeTimers);
      }
    }

    if (cleaned) return;
    printWindow.addEventListener('afterprint', cleanup, { once: true });
    const fallbackTimer = window.setTimeout(cleanup, 60_000);
    activeTimers.add(fallbackTimer);
    printWindow.focus();
    printWindow.print();
  } catch (err) {
    cleanup();
    throw err;
  }
}

function scheduleDeferredStartup(task: () => void): () => void {
  if (typeof window === 'undefined') {
    const timer = setTimeout(task, 0);
    return () => clearTimeout(timer);
  }
  const win = window as Window & {
    requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(() => task(), { timeout: 150 });
    return () => win.cancelIdleCallback?.(id);
  }
  const timer = window.setTimeout(task, 0);
  return () => window.clearTimeout(timer);
}

function extractDroppedMdPaths(dt: DataTransfer | null): string[] {
  if (!dt) return [];
  const out: string[] = [];
  if (dt.files?.length) {
    for (const file of Array.from(dt.files)) {
      const fsPath = (file as File & { path?: unknown }).path;
      if (typeof fsPath === 'string' && MD_FILE_RE.test(fsPath.trim())) {
        out.push(fsPath.trim());
      }
    }
  }
  if (out.length === 0) {
    const uriList = dt.getData('text/uri-list');
    if (uriList) {
      for (const rawLine of uriList.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || !/^file:\/\//i.test(trimmed)) continue;
        try {
          const decoded = decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
          if (MD_FILE_RE.test(decoded)) out.push(decoded);
        } catch {
          // Ignore malformed file URI
        }
      }
    }
  }
  return out;
}

export const App: React.FC = () => {
  const { t } = useI18n();
  const {
    vaultPath,
    activePath,
    openTabs,
    pinnedTabs,
    hasAnyDirtyTab,
    hasExternalConflict,
    leftSidebarOpen,
    topBarAutoHide,
    viewMode,
    colorMode,
    isVaultSwitcherOpen,
    focusMode,
    showE2eeMigrationBanner,
    needsOnboarding,
    vaultUnavailable,
    isSwitchingVault,
    isVaultSwitchLocked,
    activeSyncMode,
  } = useVaultStore(
    useShallow((s) => {
      const trimmedVault = (s.vaultPath || '').trim();
      const normVault = trimmedVault.replace(/\/+$/, '') || trimmedVault;
      const activeS3Status = normVault
        ? (s.s3Statuses?.[normVault] ?? s.s3Statuses?.[trimmedVault] ?? null)
        : null;
      const activeSyncMode = normVault
        ? (s.vaultSyncConfigs?.[normVault]?.mode ?? s.vaultSyncConfigs?.[trimmedVault]?.mode ?? 'local')
        : 'local';
      return {
        vaultPath: s.vaultPath,
        activePath: s.activePath,
        openTabs: s.openTabs,
        pinnedTabs: s.pinnedTabs,
        hasAnyDirtyTab: s.hasAnyDirtyTab,
        hasExternalConflict: Boolean(s.externalConflict),
        leftSidebarOpen: s.leftSidebarOpen,
        topBarAutoHide: s.topBarAutoHide,
        viewMode: s.viewMode,
        colorMode: s.colorMode,
        isVaultSwitcherOpen: s.isVaultSwitcherOpen,
        focusMode: s.focusMode,
        showE2eeMigrationBanner: Boolean(
          activeS3Status?.migrationFollowedNotice && activeS3Status?.e2eeUnlocked === false
        ),
        needsOnboarding: s.needsOnboarding,
        vaultUnavailable: s.vaultUnavailable,
        isSwitchingVault: s.isSwitchingVault,
        isVaultSwitchLocked: s.isVaultSwitchLocked,
        activeSyncMode,
      };
    })
  );

  const { assistantOpen, assistantLayout, assistantSidebarWidth, isAgentStreaming } = useAgentStore(
    useShallow((s) => ({
      assistantOpen: s.assistantOpen,
      assistantLayout: s.assistantLayout,
      assistantSidebarWidth: s.assistantSidebarWidth,
      isAgentStreaming: s.isStreaming,
    }))
  );

  const { hasPendingBlockEdit, hasUpdateAvailable, hasActiveUpdate, openVersionPageOnLaunch } =
    useAppMetaStore(
      useShallow((s) => {
        const u = s.updateState;
        return {
          hasPendingBlockEdit: s.hasPendingBlockEdit,
          hasUpdateAvailable: Boolean(u?.availableUpdate && u?.allowsAppUpdates),
          hasActiveUpdate: Boolean(
            u &&
              (u.availableUpdate ||
                u.stagedVersion ||
                (u.installProgress.phase !== 'idle' &&
                  u.installProgress.phase !== 'failed' &&
                  u.installProgress.phase !== 'celebrating'))
          ),
          openVersionPageOnLaunch: Boolean(u?.openVersionPageOnLaunch),
        };
      })
    );

  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [quickSwitcherNewTab, setQuickSwitcherNewTab] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab | undefined>(undefined);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  // Top bar is visible at top of document and auto-hides on downward scroll when enabled.
  const [topBarHidden, setTopBarHidden] = useState(false);
  const [topBarContextMenuOpen, setTopBarContextMenuOpen] = useState(false);
  const [isScrolled, setIsScrolled] = useState(false);
  const [sourceToast, setSourceToast] = useState<{ message: string; tone: 'info' | 'error' } | null>(null);
  const sourceToastTimerRef = useRef<number | null>(null);

  const [systemDark, setSystemDark] = useState<boolean>(
    () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  );

  const prevVaultPathRef = useRef<string | null>(null);
  const hookLoadedVaultPathRef = useRef<string | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const lastScrollTopByElRef = useRef(
    new WeakMap<HTMLElement, { scrollTop: number; maxScroll: number }>()
  );
  const beforeReadingModeChangeRef = useRef<(() => Promise<boolean>) | null>(null);
  const pendingExitFlushRef = useRef<Promise<boolean> | null>(null);
  const topBarAutoHideRef = useRef(topBarAutoHide);
  const topBarHiddenRef = useRef(topBarHidden);
  const topBarHoveredRef = useRef(false);
  const settingsOpenRef = useRef(settingsOpen);
  const quickSwitcherOpenRef = useRef(quickSwitcherOpen);
  const searchOpenRef = useRef(searchOpen);
  const preFocusAiOpenRef = useRef<boolean | null>(null);
  const prevFocusModeRef = useRef<boolean>(focusMode);
  const handledLaunchVersionPageRef = useRef(false);
  const sentInstallBlockerRef = useRef(false);
  const blockingModalOpenRef = useRef(false);
  const bodyOverlayOpenRef = useRef(false);

  useEffect(() => {
    topBarAutoHideRef.current = topBarAutoHide;
    topBarHiddenRef.current = topBarHidden;
    settingsOpenRef.current = settingsOpen;
    quickSwitcherOpenRef.current = quickSwitcherOpen;
    searchOpenRef.current = searchOpen;
    if (!topBarAutoHide && topBarHidden) setTopBarHidden(false);
  }, [topBarAutoHide, topBarHidden, settingsOpen, quickSwitcherOpen, searchOpen]);

  // Sync Focus Mode with AI Assistant Sidebar (non-persisted so user preference is preserved)
  useEffect(() => {
    const prev = prevFocusModeRef.current;
    prevFocusModeRef.current = focusMode;
    if (!prev && focusMode) {
      const agentState = useAgentStore.getState();
      preFocusAiOpenRef.current = agentState.assistantOpen;
      if (agentState.assistantOpen) agentState.setAssistantOpen(false, { persist: false });
      if (agentState.capsuleOpen) agentState.setCapsuleOpen(false);
    } else if (prev && !focusMode) {
      if (preFocusAiOpenRef.current === true) {
        useAgentStore.getState().setAssistantOpen(true, { persist: false });
      }
      preFocusAiOpenRef.current = null;
    }
  }, [focusMode]);

  useEffect(() => {
    if (settingsOpen) {
      if (!settingsMounted) {
        setSettingsMounted(true);
        return;
      }
      const timer = window.setTimeout(() => setSettingsVisible(true), 16);
      return () => window.clearTimeout(timer);
    }
    setSettingsVisible(false);
    if (!settingsMounted) return;
    const timer = window.setTimeout(() => setSettingsMounted(false), SETTINGS_CLOSE_UNMOUNT_MS);
    return () => window.clearTimeout(timer);
  }, [settingsOpen, settingsMounted]);

  useEffect(() => {
    if (viewMode !== 'source' && viewMode !== 'edit') {
      if (sourceToastTimerRef.current !== null) {
        window.clearTimeout(sourceToastTimerRef.current);
        sourceToastTimerRef.current = null;
      }
      setSourceToast(null);
      return;
    }
    return useVaultStore.subscribe((state, prevState) => {
      if (state.statusMessage === prevState.statusMessage && state.statusMessageSeq === prevState.statusMessageSeq) {
        return;
      }
      // Silent edit-is-save: only surface error/conflict toasts, never routine save flashes.
      if (!state.statusMessage || !isErrorStatusMessage(state.statusMessage)) return;
      setSourceToast({ message: state.statusMessage, tone: 'error' });
      if (sourceToastTimerRef.current !== null) window.clearTimeout(sourceToastTimerRef.current);
      sourceToastTimerRef.current = window.setTimeout(() => {
        setSourceToast(null);
        sourceToastTimerRef.current = null;
      }, 4500);
    });
  }, [viewMode]);

  useEffect(() => () => {
    if (sourceToastTimerRef.current !== null) window.clearTimeout(sourceToastTimerRef.current);
  }, []);

  const vaultName = vaultPath ? vaultPath.split('/').filter(Boolean).pop() ?? vaultPath : 'BeRead';
  const resolvedColorMode: 'light' | 'dark' =
    colorMode === 'system' ? (systemDark ? 'dark' : 'light') : colorMode;

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    try {
      const saved = window.localStorage.getItem('beread.docFontSize.v1');
      if (saved === '14' || saved === '15' || saved === '16' || saved === '17') {
        document.documentElement.style.setProperty('--beread-doc-font-size', `${saved}px`);
      }
    } catch {
      // Ignore storage access errors
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  // Initialize vault, agent detection, global error logging, app meta, and turn-diff listeners on mount
  useEffect(() => {
    let disposed = false;
    let cleanupAppMeta: (() => void) | null = null;
    const uninstallErrorLogging: unknown = installGlobalErrorLogging();

    void useVaultStore.getState().initVault();

    if (__ENABLE_PERF_PROBE__ && isTauriRuntime()) {
      void invoke<unknown>('perf_config')
        .catch(() => null)
        .then((probe) => {
          if (disposed || !probe) return;
          void import('./perf/openProbe')
            .then((m) => m.runOpenProbeIfConfigured())
            .catch((err) => console.error('[perf] open probe failed:', err));
        });
    }

    const cancelDeferredStartup = scheduleDeferredStartup(() => {
      if (disposed) return;
      void Promise.resolve<unknown>(useAppMetaStore.getState().initAppMeta()).then((cleanup) => {
        if (typeof cleanup !== 'function') return;
        if (disposed) (cleanup as () => void)();
        else cleanupAppMeta = cleanup as () => void;
      });
    });

    const unlistenAgent = initAgentListeners();
    return () => {
      disposed = true;
      cancelDeferredStartup();
      if (typeof uninstallErrorLogging === 'function') (uninstallErrorLogging as () => void)();
      cleanupAppMeta?.();
      cleanupAppMeta = null;
      unlistenAgent();
    };
  }, []);

  const flushFocusedBlockEditor = useCallback(async (): Promise<void> => {
    if (beforeReadingModeChangeRef.current) {
      await beforeReadingModeChangeRef.current();
    }
  }, []);

  const flushAllPendingForExit = useCallback((): Promise<boolean> => {
    if (pendingExitFlushRef.current) return pendingExitFlushRef.current;
    let task: Promise<boolean> | null = null;
    task = (async () => {
      let ok = true;
      try {
        if (beforeReadingModeChangeRef.current) {
          try {
            const committed = await Promise.resolve(beforeReadingModeChangeRef.current());
            if (committed === false) ok = false;
          } catch (err) {
            ok = false;
            console.error('[quit] failed to flush active editor before exit:', err);
          }
        }
        try {
          await Promise.resolve(useVaultStore.getState().runBeforeFlushHooks());
        } catch (err) {
          ok = false;
          console.error('[quit] failed to run beforeFlushHooks before exit:', err);
        }
        try {
          await Promise.resolve(useVaultStore.getState().flushAllDirtyTabs());
        } catch (err) {
          ok = false;
          console.error('[quit] failed to flush dirty tabs before exit:', err);
        }
        const vs = useVaultStore.getState();
        const hasRemainingUnsaved =
          vs.isDirty ||
          vs.hasAnyDirtyTab ||
          Object.values(vs.tabDocs).some((t) => Boolean(t?.isDirty || t?.externalConflict)) ||
          useAppMetaStore.getState().hasPendingBlockEdit;
        if (hasRemainingUnsaved) {
          ok = false;
        }
        return ok;
      } finally {
        if (pendingExitFlushRef.current === task) {
          pendingExitFlushRef.current = null;
        }
      }
    })();
    pendingExitFlushRef.current = task;
    return task;
  }, []);

  // Flush dirty tabs and pending editor drafts reliably on beforeunload, pagehide, and native app quit
  useEffect(() => {
    let disposed = false;
    let handlingQuit = false;
    let unlisten: (() => void) | null = null;

    const triggerUnloadFlush = () => {
      const vs = useVaultStore.getState();
      if (
        vs.hasAnyDirtyTab ||
        vs.isDirty ||
        useAppMetaStore.getState().hasPendingBlockEdit ||
        beforeReadingModeChangeRef.current !== null
      ) {
        void flushAllPendingForExit();
      }
    };

    window.addEventListener('beforeunload', triggerUnloadFlush);
    window.addEventListener('pagehide', triggerUnloadFlush);

    if (isTauriRuntime()) {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          if (disposed) return;
          const stop = await listen('app://quit-requested', async () => {
            if (handlingQuit) return;
            handlingQuit = true;
            let timeoutId: number | null = null;
            let flushOutcome: boolean | 'timeout' = false;
            try {
              const timeoutPromise = new Promise<'timeout'>((resolve) => {
                timeoutId = window.setTimeout(() => resolve('timeout'), 4000);
              });
              flushOutcome = await Promise.race([flushAllPendingForExit(), timeoutPromise]);
            } finally {
              if (timeoutId !== null) window.clearTimeout(timeoutId);
            }
            try {
              if (flushOutcome === true) {
                await invoke('confirm_app_exit');
              } else {
                await invoke('cancel_app_exit');
                const vs = useVaultStore.getState();
                const conflictedPath = Object.values(vs.tabDocs).find((t) => Boolean(t?.externalConflict))?.path;
                if (conflictedPath && conflictedPath !== vs.activePath) {
                  void vs.selectFile(conflictedPath);
                }
                vs.notifyStatus(
                  conflictedPath
                    ? t(
                        '存在未解决的外部修改冲突，已取消退出，请先处理冲突',
                        'Unresolved external modification conflict — quit cancelled. Please resolve the conflict first.'
                      )
                    : t(
                        '退出前保存未完成或失败，已保留窗口，请检查并保存未提交修改',
                        'Save incomplete or failed before quitting — window kept open. Please check unsaved changes.'
                      )
                );
              }
            } catch (err) {
              console.error('[quit] exit handshake command failed:', err);
            } finally {
              handlingQuit = false;
            }
          });
          if (disposed) {
            stop();
            return;
          }
          unlisten = stop;
        })
        .catch(() => undefined);
    }

    return () => {
      disposed = true;
      window.removeEventListener('beforeunload', triggerUnloadFlush);
      window.removeEventListener('pagehide', triggerUnloadFlush);
      unlisten?.();
    };
  }, [flushAllPendingForExit]);

  // Auto-open version settings page once on launch after a cross-version update
  useEffect(() => {
    if (openVersionPageOnLaunch && !handledLaunchVersionPageRef.current) {
      handledLaunchVersionPageRef.current = true;
      setQuickSwitcherOpen(false);
      setQuickSwitcherNewTab(false);
      setSearchOpen(false);
      useVaultStore.getState().setVaultSwitcherOpen(false);
      blurWorkspaceActiveElement();
      setSettingsInitialTab('version');
      setSettingsOpen(true);
    }
  }, [openVersionPageOnLaunch]);

  // Listen to Finder-opened external .md files and window-level external .md drops
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    const handleExternalMdPaths = (rawPaths: unknown) => {
      const list = Array.isArray(rawPaths)
        ? rawPaths
        : rawPaths &&
            typeof rawPaths === 'object' &&
            'paths' in rawPaths &&
            Array.isArray((rawPaths as { paths?: unknown }).paths)
          ? (rawPaths as { paths: unknown[] }).paths
          : [];
      const mdPaths = list.filter((p): p is string => typeof p === 'string' && MD_FILE_RE.test(p.trim()));
      if (mdPaths.length > 0) {
        void useVaultStore.getState().addScratchFiles(mdPaths, { activateFirst: true, openInTab: true });
      }
    };

    if (isTauriRuntime()) {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          if (disposed) return;
          for (const eventName of ['app:open-external-files', 'tauri://drag-drop'] as const) {
            const stop = await listen<{ paths?: string[] } | string[]>(eventName, (event) => {
              handleExternalMdPaths(event.payload);
            });
            if (disposed) {
              stop();
              return;
            }
            unlisteners.push(stop);
          }
        })
        .catch(() => undefined);
    }

    const handleWindowDragOver = (event: DragEvent) => {
      if (!event.defaultPrevented && event.dataTransfer?.types?.includes('Files')) {
        event.preventDefault();
      }
    };
    const handleWindowDrop = (event: DragEvent) => {
      if (event.defaultPrevented) return;
      const mdPaths = extractDroppedMdPaths(event.dataTransfer);
      if (mdPaths.length > 0) {
        event.preventDefault();
        void useVaultStore.getState().addScratchFiles(mdPaths, { activateFirst: true, openInTab: true });
      }
    };

    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    return () => {
      disposed = true;
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
      for (const fn of unlisteners) fn();
    };
  }, []);

  // Keep Rust updater aware of live unsaved edits and active AI turns during updates
  const hasAnyUnsavedEdits = hasPendingBlockEdit || hasAnyDirtyTab;
  useEffect(() => {
    const hasBlocker = hasAnyUnsavedEdits || isAgentStreaming;
    if (!hasActiveUpdate) {
      if (!sentInstallBlockerRef.current) return;
      sentInstallBlockerRef.current = false;
      void syncInstallBlockers(false, false);
      return;
    }
    sentInstallBlockerRef.current = hasBlocker;
    void syncInstallBlockers(hasAnyUnsavedEdits, isAgentStreaming);
  }, [hasActiveUpdate, hasAnyUnsavedEdits, isAgentStreaming]);

  // Commit active visual block editor drafts before switching vaults or moving/renaming open entries
  useEffect(() => {
    const unregisterLeave = registerBeforeVaultLeaveGuard(async () => {
      if (beforeReadingModeChangeRef.current) return await beforeReadingModeChangeRef.current();
      await flushFocusedBlockEditor();
      return true;
    });
    const unregisterRename: unknown = registerBeforeEntryRenameHook(async (matchesPath) => {
      const current = useVaultStore.getState();
      if (!current.activePath || !matchesPath(current.activePath)) return true;
      if (current.viewMode === 'read' || current.viewMode === 'split') {
        if (beforeReadingModeChangeRef.current) {
          if (!(await beforeReadingModeChangeRef.current())) return false;
        } else {
          await flushFocusedBlockEditor();
        }
        if (useAppMetaStore.getState().hasPendingBlockEdit) return false;
      }
      return true;
    });
    return () => {
      unregisterLeave();
      if (typeof unregisterRename === 'function') (unregisterRename as () => void)();
    };
  }, [flushFocusedBlockEditor]);

  // Keep vault-scoped agent conversations & document references synced on vault switch and entry rename/move
  useEffect(() => {
    const unregisterSwitch: unknown = registerBeforeVaultSwitchHook(async (_fromPath, toPath) => {
      const targetVaultPath = toPath || useVaultStore.getState().vaultPath;
      if (!targetVaultPath) return;
      hookLoadedVaultPathRef.current = targetVaultPath;
      await useAgentStore.getState().loadVaultConversations(targetVaultPath);
    });
    const unregisterPathChanged: unknown = registerEntryPathChangedHook((fromPath: string, toPath: string) => {
      useAgentStore.getState().remapDocumentPaths(fromPath, toPath);
    });
    return () => {
      if (typeof unregisterSwitch === 'function') (unregisterSwitch as () => void)();
      if (typeof unregisterPathChanged === 'function') (unregisterPathChanged as () => void)();
    };
  }, []);

  // Load vault-scoped agent conversations on vault init and when switching vaults
  useEffect(() => {
    if (!vaultPath) return;
    const prevVaultPath = prevVaultPathRef.current;
    prevVaultPathRef.current = vaultPath;
    if (hookLoadedVaultPathRef.current === vaultPath) {
      hookLoadedVaultPathRef.current = null;
      return;
    }
    if (prevVaultPath === vaultPath) return;
    if (prevVaultPath === null) {
      const targetVaultPath = vaultPath;
      return scheduleDeferredStartup(() => {
        if (
          useVaultStore.getState().vaultPath === targetVaultPath &&
          useAgentStore.getState().loadedVaultPath !== targetVaultPath
        ) {
          void useAgentStore.getState().loadVaultConversations(targetVaultPath, { preserveLocalIfActive: true });
        }
      });
    }
    void useAgentStore.getState().loadVaultConversations(vaultPath);
  }, [vaultPath]);

  // Hydrate S3 vault status when needed and run background S3 auto-sync only while active vault uses S3 and window is visible
  useEffect(() => {
    if (!vaultPath || activeSyncMode !== 's3' || typeof window === 'undefined') return;

    const S3_AUTO_SYNC_INTERVAL_MS = 45_000;
    const S3_AUTO_SYNC_MIN_AGE_MS = 8_000;
    const TRIGGER_COOLDOWN_MS = 2_000;
    let lastTriggeredAt = 0;
    let intervalId: number | null = null;

    const getActiveS3SyncMode = (
      state: ReturnType<typeof useVaultStore.getState>,
      targetVault: string
    ) =>
      typeof state.getVaultSyncConfig === 'function'
        ? state.getVaultSyncConfig(targetVault)?.mode
        : state.vaultSyncConfigs?.[targetVault]?.mode;

    const initialState = useVaultStore.getState();
    const trimmedInit = vaultPath.trim();
    const normInit = trimmedInit.replace(/\/+$/, '') || trimmedInit;
    const existingRuntime =
      initialState.s3Statuses?.[normInit] ?? initialState.s3Statuses?.[trimmedInit];
    if (!existingRuntime) {
      void initialState.refreshS3VaultStatus?.(normInit);
    }

    const maybeAutoSyncS3 = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastTriggeredAt < TRIGGER_COOLDOWN_MS) return;

      const state = useVaultStore.getState();
      const activeVault = state.vaultPath;
      if (!activeVault) return;

      if (getActiveS3SyncMode(state, activeVault) !== 's3') return;

      const trimmed = activeVault.trim();
      const normVault = trimmed.replace(/\/+$/, '') || trimmed;
      const runtime =
        state.s3Statuses?.[normVault] ?? state.s3Statuses?.[trimmed];
      if (!runtime) {
        void state.refreshS3VaultStatus?.(normVault);
        return;
      }
      if (!runtime.configured || !runtime.autoSyncEnabled) return;
      if (runtime.encryptionMode === 'e2ee' && runtime.e2eeUnlocked === false) return;
      if (runtime.phase === 'syncing') return;

      const lastSynced = runtime.lastSyncedAtMs ?? 0;
      if (lastSynced > 0 && now - lastSynced <= S3_AUTO_SYNC_MIN_AGE_MS) return;

      lastTriggeredAt = now;
      void state.syncVaultS3?.(undefined, { silent: true });
    };

    const stopInterval = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startIntervalIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        stopInterval();
        return;
      }
      if (intervalId === null) {
        intervalId = window.setInterval(maybeAutoSyncS3, S3_AUTO_SYNC_INTERVAL_MS);
      }
    };

    const handleWindowFocus = () => {
      startIntervalIfVisible();
      maybeAutoSyncS3();
    };
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        startIntervalIfVisible();
        maybeAutoSyncS3();
      } else {
        stopInterval();
      }
    };

    window.addEventListener('focus', handleWindowFocus);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    startIntervalIfVisible();

    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      stopInterval();
    };
  }, [vaultPath, activeSyncMode]);

  useEffect(() => {
    document.documentElement.dataset.runtime = isTauriRuntime() ? 'tauri' : 'browser';
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-color-mode', resolvedColorMode);
  }, [resolvedColorMode]);

  useEffect(() => {
    void setWindowAppearance(colorMode);
  }, [colorMode]);

  // Sync CSS layout tokens directly to documentElement without re-rendering App
  useEffect(() => {
    const root = document.documentElement;
    const applyPageWidth = (pw: PageWidth) => {
      root.dataset.pageWidth = pw;
      if (pw === 'standard') root.style.removeProperty('--beread-active-page-width');
      else root.style.setProperty('--beread-active-page-width', pw === 'wide' ? '1020px' : '100%');
    };
    const initial = useVaultStore.getState();
    root.removeAttribute('data-theme');
    applyPanelOpacity(root, initial.panelOpacity);
    applyPageWidth(initial.pageWidth);
    return useVaultStore.subscribe((state, prevState) => {
      if (state.panelOpacity !== prevState.panelOpacity) applyPanelOpacity(root, state.panelOpacity);
      if (state.pageWidth !== prevState.pageWidth) applyPageWidth(state.pageWidth);
    });
  }, []);

  // Reset top bar visibility when switching documents
  useEffect(() => {
    lastScrollTopByElRef.current = new WeakMap<
      HTMLElement,
      { scrollTop: number; maxScroll: number }
    >();
    setIsScrolled(false);
    setTopBarHidden(false);
  }, [activePath]);

  // Keep scroll chrome synced with restored viewport offset on same-file mode switches
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const syncRestoredScrollChrome = () => {
      const scrollers = viewport.querySelectorAll<HTMLElement>('.beread-reading-scroll, .cm-scroller');
      if (scrollers.length === 0) return;
      let primaryScrollTop = 0;
      for (let i = 0; i < scrollers.length; i += 1) {
        const scroller = scrollers[i];
        const hasLayout = scroller.scrollHeight > 0 || scroller.clientHeight > 0;
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const st = hasLayout ? Math.max(0, Math.min(scroller.scrollTop, maxScroll)) : Math.max(0, scroller.scrollTop);
        lastScrollTopByElRef.current.set(scroller, { scrollTop: st, maxScroll });
        if (i === 0) primaryScrollTop = st;
      }
      setIsScrolled(primaryScrollTop > 8);
      if (primaryScrollTop <= 16) setTopBarHidden(false);
    };
    syncRestoredScrollChrome();
    const rafId = window.requestAnimationFrame(syncRestoredScrollChrome);
    return () => window.cancelAnimationFrame(rafId);
  }, [viewMode]);

  // Passive capture-phase scroll listener with rAF throttle for auto-hiding TopBar
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let rafId: number | null = null;
    let latestTarget: HTMLElement | null = null;

    const handleScroll = (e: Event) => {
      const target = e.target;
      if (
        !(target instanceof HTMLElement) ||
        (!target.classList.contains('beread-reading-scroll') && !target.classList.contains('cm-scroller'))
      ) {
        return;
      }
      latestTarget = target;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const el = latestTarget;
        if (!el) return;
        const rawScrollTop = el.scrollTop;
        const hasLayout = el.scrollHeight > 0 || el.clientHeight > 0;
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        const st = hasLayout ? Math.max(0, Math.min(rawScrollTop, maxScroll)) : Math.max(0, rawScrollTop);
        const prev = lastScrollTopByElRef.current.get(el);
        setIsScrolled(st > 8);
        if (topBarAutoHideRef.current) {
          if (st <= 16) setTopBarHidden(false);
          else if (prev !== undefined && !topBarHoveredRef.current && st > prev.scrollTop + 4 && st > 36) {
            setTopBarHidden(true);
          } else if (prev !== undefined && st < prev.scrollTop - 4) {
            const isBottomShrinkClamp =
              prev.scrollTop >= prev.maxScroll - 8 &&
              maxScroll < prev.maxScroll - 2 &&
              st >= maxScroll - 8;
            if (!isBottomShrinkClamp) {
              setTopBarHidden(false);
            }
          }
        }
        if (prev === undefined || st <= 8 || Math.abs(st - prev.scrollTop) > 4) {
          lastScrollTopByElRef.current.set(el, { scrollTop: st, maxScroll });
        }
      });
    };

    viewport.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    return () => {
      viewport.removeEventListener('scroll', handleScroll, { capture: true });
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, []);

  // Reveal auto-hidden TopBar when cursor enters top 12px of window
  useEffect(() => {
    if (!topBarAutoHide) return;
    let rafId: number | null = null;
    let latestY = 999;
    const handleMouseMove = (e: MouseEvent) => {
      if (!topBarHiddenRef.current || settingsOpenRef.current) return;
      latestY = e.clientY;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (latestY <= 12 && topBarHiddenRef.current && !settingsOpenRef.current) {
          setTopBarHidden(false);
        }
      });
    };
    window.addEventListener('mousemove', handleMouseMove, { passive: true });
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [topBarAutoHide]);

  const flushPendingDraft = useCallback(async (): Promise<boolean> => {
    await useVaultStore.getState().runBeforeFlushHooks();
    if (beforeReadingModeChangeRef.current) {
      if (!(await beforeReadingModeChangeRef.current())) return false;
    } else {
      await flushFocusedBlockEditor();
    }
    return !useAppMetaStore.getState().hasPendingBlockEdit;
  }, [flushFocusedBlockEditor]);

  const readNoteContentForExport = useCallback(async (absPath: string): Promise<string | null> => {
    const st = useVaultStore.getState();
    if (absPath === st.activePath) return st.content;
    const bgTab = st.tabDocs[absPath];
    if (bgTab?.loaded) return bgTab.content;
    try {
      return (await readDocument(absPath)).content;
    } catch {
      return null;
    }
  }, []);

  const handleCopyRichText = useCallback(async () => {
    if (!(await flushPendingDraft())) {
      useVaultStore
        .getState()
        .notifyStatus(
          t(
            '当前存在未完成或保存失败的编辑，请先处理后再复制',
            'Pending or failed edits detected. Please resolve them before copying.'
          )
        );
      return;
    }
    const state = useVaultStore.getState();
    if (!state.activePath) return;
    const { buildRichClipboardPayloadAsync } = await import('./utils/documentExport');
    const payload = await buildRichClipboardPayloadAsync(state.content, {
      filePath: state.activePath,
      vaultPath: state.vaultPath,
      tree: state.tree,
      readBinaryBase64: readVaultBinaryBase64,
      readNoteContent: readNoteContentForExport,
    });
    const ok = await copyRichHtmlToClipboard(payload.html, payload.plainText);
    state.notifyStatus(
      ok
        ? t(
            '已复制富文本，可直接粘贴至飞书或 Notion',
            'Copied as rich text — ready to paste into Feishu or Notion'
          )
        : t('复制富文本失败，请重试', 'Failed to copy rich text. Please try again.')
    );
  }, [flushPendingDraft, readNoteContentForExport, t]);

  const buildActiveStandaloneHtml = useCallback(
    async (exportColorMode: 'light' | 'dark'): Promise<{ title: string; html: string } | null> => {
      if (!(await flushPendingDraft())) {
        useVaultStore
          .getState()
          .notifyStatus(
            t(
              '当前存在未完成或保存失败的编辑，请先处理后再导出',
              'Pending or failed edits detected. Please resolve them before exporting.'
            )
          );
        return null;
      }
      const state = useVaultStore.getState();
      if (!state.activePath) return null;
      const title = displayFileName(state.activePath.split('/').pop() ?? t('未命名', 'Untitled'));
      const { buildStandaloneHtmlDocument } = await import('./utils/documentExport');
      const html = await buildStandaloneHtmlDocument({
        title,
        markdown: state.content,
        filePath: state.activePath,
        vaultPath: state.vaultPath,
        tree: state.tree,
        colorMode: exportColorMode,
        readBinaryBase64: readVaultBinaryBase64,
        readNoteContent: readNoteContentForExport,
      });
      return { title, html };
    },
    [flushPendingDraft, readNoteContentForExport, t]
  );

  const handleExportHtml = useCallback(async () => {
    try {
      const built = await buildActiveStandaloneHtml(resolvedColorMode);
      if (!built) return;
      const saved = await exportHtmlDocument(`${built.title}.html`, built.html);
      if (saved) {
        useVaultStore
          .getState()
          .notifyStatus(t('已导出 HTML：{path}', 'Exported HTML: {path}', { path: saved }));
      }
    } catch (err) {
      console.error('[export] failed to export HTML:', err);
      useVaultStore.getState().notifyStatus(t('导出 HTML 失败', 'Failed to export HTML'));
    }
  }, [buildActiveStandaloneHtml, resolvedColorMode, t]);

  const handleExportPdf = useCallback(async () => {
    try {
      const built = await buildActiveStandaloneHtml('light');
      if (!built) return;
      await printHtmlInHiddenIframe(built.html);
    } catch (err) {
      console.error('[export] failed to print standalone document via iframe, falling back to window.print():', err);
      const state = useVaultStore.getState();
      try {
        if (typeof window !== 'undefined' && typeof window.print === 'function') window.print();
        else state.notifyStatus(t('打开打印 / PDF 导出失败', 'Failed to open Print / Export PDF'));
      } catch (fallbackErr) {
        console.error('[export] fallback window.print() failed:', fallbackErr);
        state.notifyStatus(t('打开打印 / PDF 导出失败', 'Failed to open Print / Export PDF'));
      }
    }
  }, [buildActiveStandaloneHtml, t]);

  const requestViewModeChange = useCallback(async (nextMode: ViewMode) => {
    const store = useVaultStore.getState();
    if (store.viewMode === nextMode) return;
    await store.runBeforeFlushHooks();
    if (beforeReadingModeChangeRef.current && !(await beforeReadingModeChangeRef.current())) return;
    store.setViewMode(nextMode);
  }, []);

  // Track portal-mounted modals and context menus via refs to avoid per-keydown DOM queries
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return;
    const syncBodyOverlays = () => {
      let hasBlockingModal = false;
      let hasBodyOverlay = false;
      for (const child of Array.from(document.body.children)) {
        const isBackdrop = child.classList.contains('beread-modal-backdrop');
        if (
          child.classList.contains('beread-move-modal') ||
          (isBackdrop && isBlockingModalBackdrop(child))
        ) {
          hasBlockingModal = true;
          hasBodyOverlay = true;
        } else if (
          isBackdrop ||
          child.classList.contains('beread-context-menu') ||
          child.classList.contains('beread-outline-popover')
        ) {
          hasBodyOverlay = true;
        }
      }
      blockingModalOpenRef.current = hasBlockingModal;
      bodyOverlayOpenRef.current = hasBodyOverlay;
    };
    syncBodyOverlays();
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(syncBodyOverlays);
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, []);

  // Global customizable keyboard shortcuts (ordered by precedence)
  useEffect(() => {
    const flushAndRun = (fn: (store: ReturnType<typeof useVaultStore.getState>) => Promise<unknown>) => {
      void (async () => {
        await flushFocusedBlockEditor();
        await fn(useVaultStore.getState());
      })();
    };

    const allowsHistoryKeyInEditor = (binding: string | null) =>
      binding !== 'Mod+BracketLeft' && binding !== 'Mod+BracketRight';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKeyboardEvent(e) || e.key === 'Process') return;
      if (document.body?.dataset?.bereadShortcutRecording === 'true') return;
      if (
        e.key !== 'Escape' &&
        !e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !FUNCTION_KEY_EVENT_RE.test(e.key) &&
        !FUNCTION_KEY_EVENT_RE.test(e.code)
      ) {
        return;
      }
      const targetBackdrop =
        e.target instanceof Element ? e.target.closest('.beread-modal-backdrop') : null;
      if (
        blockingModalOpenRef.current ||
        (e.target instanceof Element && e.target.closest('.beread-move-modal')) ||
        (targetBackdrop && isBlockingModalBackdrop(targetBackdrop)) ||
        document.querySelector('.beread-move-modal') ||
        Array.from(document.querySelectorAll('.beread-modal-backdrop')).some(isBlockingModalBackdrop)
      ) {
        return;
      }

      if (e.key === 'Escape' && settingsOpenRef.current) {
        e.preventDefault();
        setSettingsOpen(false);
        setSettingsInitialTab(undefined);
        return;
      }

      if (
        e.key === 'Escape' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        const vs = useVaultStore.getState();
        if (
          vs.focusMode &&
          !useAgentStore.getState().assistantOpen &&
          !vs.isVaultSwitcherOpen &&
          !quickSwitcherOpenRef.current &&
          !searchOpenRef.current &&
          !settingsOpenRef.current &&
          !vs.inPageFind.open &&
          !bodyOverlayOpenRef.current &&
          !viewportRef.current?.querySelector('.beread-outline-popover')
        ) {
          e.preventDefault();
          vs.setFocusMode(false);
          return;
        }
      }

      let editableCached: boolean | undefined;
      const isEditable = () => (editableCached ??= isInsideEditableTarget(e.target));
      const overrides = useVaultStore.getState().shortcutOverrides;

      if (matchesShortcut(e, resolveShortcut('toggleSettings', overrides))) {
        e.preventDefault();
        const willOpen = !settingsOpenRef.current;
        setQuickSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        setSearchOpen(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        if (willOpen) {
          blurWorkspaceActiveElement();
        }
        setSettingsInitialTab(undefined);
        setSettingsOpen((prev) => !prev);
        return;
      }

      if (!settingsOpenRef.current) {
        const pinnedVaultBinding = resolveShortcut('pinnedVaultJump', overrides);
        if (pinnedVaultBinding && !isEditable()) {
          const pinnedDigit = matchesIndexedFamilyShortcut(e, pinnedVaultBinding);
          if (pinnedDigit !== null) {
            const targetPath = useVaultStore.getState().pinnedVaults[pinnedDigit - 1];
            if (targetPath) {
              e.preventDefault();
              useVaultStore.getState().setVaultSwitcherOpen(false);
              void useVaultStore.getState().switchVault(targetPath);
              return;
            }
          }
        }
      }

      if (settingsOpenRef.current) return;

      const switchTabByIndexBinding = resolveShortcut('switchTabByIndex', overrides);
      const tabDigit = matchesIndexedFamilyShortcut(e, switchTabByIndexBinding);
      if (tabDigit !== null) {
        e.preventDefault();
        const tabIdx = tabDigit - 1;
        flushAndRun((s) => s.activateTabByIndex(tabIdx));
        return;
      }

      if (matchesShortcut(e, resolveShortcut('toggleFocusMode', overrides))) {
        e.preventDefault();
        useVaultStore.getState().toggleFocusMode();
        return;
      }

      const navBackBinding = resolveShortcut('navBack', overrides);
      const navForwardBinding = resolveShortcut('navForward', overrides);
      const navBackAltBinding = resolveShortcut('navBackAlt', overrides);
      const navForwardAltBinding = resolveShortcut('navForwardAlt', overrides);

      const matchedNavBack =
        (matchesShortcut(e, navBackBinding) &&
          (allowsHistoryKeyInEditor(navBackBinding) || !isEditable())) ||
        (matchesShortcut(e, navBackAltBinding) &&
          (allowsHistoryKeyInEditor(navBackAltBinding) || !isEditable()));
      const matchedNavForward =
        (matchesShortcut(e, navForwardBinding) &&
          (allowsHistoryKeyInEditor(navForwardBinding) || !isEditable())) ||
        (matchesShortcut(e, navForwardAltBinding) &&
          (allowsHistoryKeyInEditor(navForwardAltBinding) || !isEditable()));

      if (matchedNavBack || matchedNavForward) {
        e.preventDefault();
        const isBack = matchedNavBack;
        flushAndRun((s) => (isBack ? s.goBack() : s.goForward()));
        return;
      }

      if (matchesShortcut(e, resolveShortcut('openFolderPicker', overrides))) {
        e.preventDefault();
        useVaultStore.getState().setVaultSwitcherOpen(false);
        void useVaultStore.getState().openFolderPicker();
        return;
      }

      if (matchesShortcut(e, resolveShortcut('toggleVaultSwitcher', overrides))) {
        e.preventDefault();
        setQuickSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        setSearchOpen(false);
        useVaultStore.getState().toggleVaultSwitcher();
        return;
      }

      if (matchesShortcut(e, resolveShortcut('viewModeRead', overrides))) {
        e.preventDefault();
        void requestViewModeChange('read');
        return;
      }

      if (matchesShortcut(e, resolveShortcut('viewModeEdit', overrides))) {
        e.preventDefault();
        void requestViewModeChange('edit');
        return;
      }

      if (matchesShortcut(e, resolveShortcut('viewModeSource', overrides))) {
        e.preventDefault();
        void requestViewModeChange('source');
        return;
      }

      const prevTabBinding = resolveShortcut('prevTab', overrides);
      const nextTabBinding = resolveShortcut('nextTab', overrides);
      const prevTabCycleBinding = resolveShortcut('prevTabCycle', overrides);
      const nextTabCycleBinding = resolveShortcut('nextTabCycle', overrides);

      if (matchesShortcut(e, prevTabBinding) || matchesShortcut(e, prevTabCycleBinding)) {
        e.preventDefault();
        flushAndRun((s) => s.cycleTab(-1));
        return;
      }

      if (matchesShortcut(e, nextTabBinding) || matchesShortcut(e, nextTabCycleBinding)) {
        e.preventDefault();
        flushAndRun((s) => s.cycleTab(1));
        return;
      }

      if (matchesShortcut(e, resolveShortcut('closeTab', overrides))) {
        const state = useVaultStore.getState();
        if (state.openTabs.length > 0 && state.activePath) {
          e.preventDefault();
          if (state.pinnedTabs.includes(state.activePath)) {
            return;
          }
          const pathToClose = state.activePath;
          flushAndRun((s) => s.closeTab(pathToClose));
        }
        return;
      }

      if (matchesShortcut(e, resolveShortcut('newTab', overrides))) {
        e.preventDefault();
        setSearchOpen(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        setQuickSwitcherNewTab(true);
        setQuickSwitcherOpen(true);
        return;
      }

      if (matchesShortcut(e, resolveShortcut('toggleLeftSidebar', overrides))) {
        e.preventDefault();
        useVaultStore.getState().toggleLeftSidebar();
        return;
      }

      if (matchesShortcut(e, resolveShortcut('toggleAiAssistant', overrides))) {
        e.preventDefault();
        useAgentStore.getState().toggleAssistant();
        return;
      }

      if (matchesShortcut(e, resolveShortcut('toggleSplitMode', overrides))) {
        // Toggle split view (source + reading).
        e.preventDefault();
        void requestViewModeChange(useVaultStore.getState().viewMode === 'split' ? 'read' : 'split');
        return;
      }

      if (matchesShortcut(e, resolveShortcut('toggleReadSource', overrides))) {
        e.preventDefault();
        void requestViewModeChange(useVaultStore.getState().viewMode === 'read' ? 'source' : 'read');
        return;
      }

      if (matchesShortcut(e, resolveShortcut('exportPdf', overrides))) {
        e.preventDefault();
        void handleExportPdf();
        return;
      }

      if (matchesShortcut(e, resolveShortcut('quickSwitcher', overrides))) {
        e.preventDefault();
        setSearchOpen(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        setQuickSwitcherOpen((prev) => !prev);
        return;
      }

      if (matchesShortcut(e, resolveShortcut('copyRichText', overrides)) && !isEditable()) {
        e.preventDefault();
        void handleCopyRichText();
        return;
      }

      if (matchesShortcut(e, resolveShortcut('findAndReplace', overrides))) {
        e.preventDefault();
        const store = useVaultStore.getState();
        store.openInPageFind({ showReplace: store.viewMode !== 'read' });
        return;
      }

      if (matchesShortcut(e, resolveShortcut('findInPage', overrides))) {
        e.preventDefault();
        const sel = window.getSelection()?.toString().trim() ?? '';
        const seed = sel.length > 0 && sel.length <= 120 && !sel.includes('\n') ? sel : '';
        useVaultStore.getState().openInPageFind({ showReplace: false, ...(seed ? { seedQuery: seed } : {}) });
        return;
      }

      if (matchesShortcut(e, resolveShortcut('searchVault', overrides))) {
        e.preventDefault();
        setQuickSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        setSearchOpen((prev) => !prev);
        return;
      }

      if (matchesShortcut(e, resolveShortcut('saveDocument', overrides))) {
        e.preventDefault();
        if (useVaultStore.getState().viewMode === 'read') return;
        void (async () => {
          const activeEl = document.activeElement;
          if (activeEl instanceof HTMLElement && activeEl.closest('.beread-lp-table-wrap')) {
            activeEl.blur();
          }
          await useVaultStore.getState().runBeforeFlushHooks();
          await useVaultStore.getState().saveActiveDocument();
        })();
        return;
      }

      const redoBinding = resolveShortcut('redo', overrides);
      if (matchesShortcut(e, redoBinding) && !isEditable()) {
        if (useVaultStore.getState().viewMode === 'read') return;
        e.preventDefault();
        void useVaultStore.getState().redo();
        return;
      }

      const undoBinding = resolveShortcut('undo', overrides);
      if (matchesShortcut(e, undoBinding) && !isEditable()) {
        if (useVaultStore.getState().viewMode === 'read') return;
        e.preventDefault();
        void useVaultStore.getState().undo();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [requestViewModeChange, handleExportPdf, handleCopyRichText, flushFocusedBlockEditor]);

  const handleOpenAiAssistant = useCallback(() => useAgentStore.getState().openAssistant(), []);
  const handleSelectTab = useCallback(async (path: string) => { await flushFocusedBlockEditor(); await useVaultStore.getState().selectFile(path); }, [flushFocusedBlockEditor]);
  const handleCloseTab = useCallback(async (path: string) => { await flushFocusedBlockEditor(); await useVaultStore.getState().closeTab(path); }, [flushFocusedBlockEditor]);
  const handleCloseOtherTabs = useCallback(async (path: string) => { await flushFocusedBlockEditor(); await useVaultStore.getState().closeOtherTabs(path); }, [flushFocusedBlockEditor]);
  const handleCopyPath = useCallback((path: string, mode: 'relative' | 'absolute') => { void useVaultStore.getState().copyPath(path, mode); }, []);
  const handleRevealInFinder = useCallback((path: string) => { void useVaultStore.getState().revealInFinder(path); }, []);
  const handleTogglePinTab = useCallback((path: string) => useVaultStore.getState().togglePinTab(path), []);
  const handleToggleLeftSidebar = useCallback(() => useVaultStore.getState().toggleLeftSidebar(), []);
  const handleReorderTabs = useCallback((fromPath: string, toPath: string, placeAfter?: boolean) => useVaultStore.getState().reorderTabs(fromPath, toPath, placeAfter), []);
  const handleToggleFocusMode = useCallback(() => useVaultStore.getState().toggleFocusMode(), []);
  const handleTopBarHoverChange = useCallback((hovered: boolean) => { topBarHoveredRef.current = hovered; }, []);
  const handleSelectViewMode = useCallback((mode: ViewMode) => { void requestViewModeChange(mode); }, [requestViewModeChange]);
  const handleResizingSidebarChange = useCallback((resizing: boolean) => setIsResizingSidebar(resizing), []);
  const handleCloseSearch = useCallback(() => setSearchOpen(false), []);
  const handleOpenQuickSwitcher = useCallback(() => {
    setSearchOpen(false);
    setQuickSwitcherNewTab(false);
    setQuickSwitcherOpen(true);
  }, []);
  const handleOpenNewTab = useCallback(() => {
    setSearchOpen(false);
    useVaultStore.getState().setVaultSwitcherOpen(false);
    setQuickSwitcherNewTab(true);
    setQuickSwitcherOpen(true);
  }, []);
  const handleOpenSettings = useCallback(() => {
    setQuickSwitcherOpen(false);
    setQuickSwitcherNewTab(false);
    setSearchOpen(false);
    useVaultStore.getState().setVaultSwitcherOpen(false);
    blurWorkspaceActiveElement();
    setSettingsInitialTab(undefined);
    setSettingsOpen(true);
  }, []);
  const handleOpenVaultSettings = useCallback(() => {
    setQuickSwitcherOpen(false);
    setQuickSwitcherNewTab(false);
    setSearchOpen(false);
    useVaultStore.getState().setVaultSwitcherOpen(false);
    blurWorkspaceActiveElement();
    setSettingsInitialTab('vault');
    setSettingsOpen(true);
  }, []);
  const handleOpenAiSettings = useCallback(() => {
    setQuickSwitcherOpen(false);
    setQuickSwitcherNewTab(false);
    setSearchOpen(false);
    useVaultStore.getState().setVaultSwitcherOpen(false);
    blurWorkspaceActiveElement();
    setSettingsInitialTab('ai');
    setSettingsOpen(true);
  }, []);
  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsInitialTab(undefined);
  }, []);
  const handleCloseQuickSwitcher = useCallback(() => {
    setQuickSwitcherOpen(false);
    setQuickSwitcherNewTab(false);
  }, []);

  const effectiveTopBarHidden =
    topBarAutoHide &&
    topBarHidden &&
    !quickSwitcherOpen &&
    !searchOpen &&
    !settingsOpen &&
    !isVaultSwitcherOpen &&
    !topBarContextMenuOpen &&
    !hasExternalConflict &&
    !showE2eeMigrationBanner;

  const shellClassName = [
    'beread-shell',
    !leftSidebarOpen ? 'is-sidebar-collapsed' : '',
    isResizingSidebar ? 'is-resizing' : '',
    assistantOpen ? 'is-assistant-open' : '',
    assistantOpen && assistantLayout === 'sidebar' ? 'is-assistant-sidebar' : '',
    settingsOpen ? 'is-settings-open' : '',
    focusMode ? 'is-focus-mode' : '',
    effectiveTopBarHidden ? 'is-topbar-hidden' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const shellStyle = {
    '--ai-dock-w': `${assistantSidebarWidth}px`,
  } as React.CSSProperties;

  return (
    <div className={shellClassName} style={shellStyle}>
      <div
        className="beread-workspace"
        aria-hidden={settingsOpen || undefined}
        inert={settingsOpen || undefined}
      >
        <div
          className="beread-window-top-drag-strip"
          data-tauri-drag-region
          aria-hidden="true"
        />

        <MemoVaultSidebar
          open={leftSidebarOpen}
          settingsOpen={settingsOpen}
          onResizingChange={handleResizingSidebarChange}
          onOpenVaultSettings={handleOpenVaultSettings}
        />

        <main className="beread-main-plane">
          <div
            className={`beread-topbar-hotzone${effectiveTopBarHidden ? ' is-active' : ''}`}
            data-tauri-drag-region
            onMouseEnter={() => {
              if (topBarHidden) setTopBarHidden(false);
            }}
          />

          <TopBar
            vaultPath={vaultPath}
            vaultName={vaultName}
            activeFilePath={activePath}
            openTabs={openTabs}
            pinnedTabs={pinnedTabs}
            leftSidebarOpen={leftSidebarOpen}
            viewMode={viewMode}
            hidden={effectiveTopBarHidden}
            scrolled={isScrolled}
            isVaultSwitcherOpen={isVaultSwitcherOpen}
            settingsOpen={settingsOpen}
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onCopyPath={handleCopyPath}
            onRevealInFinder={handleRevealInFinder}
            onTogglePinTab={handleTogglePinTab}
            onCloseOtherTabs={handleCloseOtherTabs}
            onContextMenuOpenChange={setTopBarContextMenuOpen}
            onHoverChange={handleTopBarHoverChange}
            hasUpdateAvailable={hasUpdateAvailable}
            onToggleLeftSidebar={handleToggleLeftSidebar}
            onSelectViewMode={handleSelectViewMode}
            onOpenQuickSwitcher={handleOpenQuickSwitcher}
            onOpenNewTab={handleOpenNewTab}
            onOpenSettings={handleOpenSettings}
            onReorderTabs={handleReorderTabs}
            focusMode={focusMode}
            onToggleFocusMode={handleToggleFocusMode}
            onCopyRichText={handleCopyRichText}
            onExportHtml={handleExportHtml}
            onExportPdf={handleExportPdf}
          />

          {focusMode && !settingsOpen && (
            <button
              type="button"
              className="beread-focus-exit-pill"
              onClick={() => useVaultStore.getState().setFocusMode(false)}
              aria-label={t('退出专注模式', 'Exit Focus Mode')}
            >
              {t('退出专注 · Esc', 'Exit Focus Mode · Esc')}
            </button>
          )}

          {hasExternalConflict && (
            <div
              className={`beread-conflict-banner${effectiveTopBarHidden || focusMode ? ' is-topbar-hidden' : ''}`}
              role="alert"
            >
              <div className="beread-conflict-message">
                <WarningTriangleIcon size={15} className="beread-conflict-icon" />
                <span>
                  {t('检测到磁盘文件已被外部修改（', 'External changes detected on disk (')}
                  <strong>
                    {displayFileName(
                      (activePath ?? '').split('/').pop() || t('当前文档', 'Current Document')
                    )}
                  </strong>
                  {t('），而本地仍有未保存编辑。', ') while you have unsaved local edits.')}
                </span>
              </div>
              <div className="beread-conflict-actions">
                <button
                  type="button"
                  className="beread-conflict-btn"
                  onClick={() => { void useVaultStore.getState().resolveExternalConflict('keep_local'); }}
                >
                  {t('保留本地修改', 'Keep Local Changes')}
                </button>
                <button
                  type="button"
                  className="beread-conflict-btn is-primary"
                  onClick={() => { void useVaultStore.getState().resolveExternalConflict('reload'); }}
                >
                  {t('重新加载磁盘版本', 'Reload from Disk')}
                </button>
              </div>
            </div>
          )}

          {showE2eeMigrationBanner && !settingsOpen && (
            <div
              className={`beread-conflict-banner beread-e2ee-migration-banner${effectiveTopBarHidden || focusMode ? ' is-topbar-hidden' : ''}`}
              style={hasExternalConflict ? { marginTop: 0 } : undefined}
              role="status"
            >
              <div className="beread-conflict-message">
                <LockClosedIcon size={15} className="beread-conflict-icon" />
                <span>
                  {t(
                    '当前工作库已在其他设备升级为端到端加密，输入同步密码即可继续同步。',
                    'This vault was upgraded to end-to-end encryption on another device. Enter your sync password to resume syncing.'
                  )}
                </span>
              </div>
              <div className="beread-conflict-actions">
                <button
                  type="button"
                  className="beread-conflict-btn"
                  onClick={() => { useVaultStore.getState().dismissS3MigrationNotice(); }}
                >
                  {t('稍后', 'Later')}
                </button>
                <button
                  type="button"
                  className="beread-conflict-btn is-primary"
                  onClick={handleOpenVaultSettings}
                >
                  {t('输入密码解锁', 'Unlock with Password')}
                </button>
              </div>
            </div>
          )}

          <div className="beread-editor-viewport" ref={viewportRef} inert={isVaultSwitchLocked}>
            {vaultUnavailable ? (
              <section
                className="beread-vault-recovery-view"
                aria-label={t('无法打开工作库', 'Unable to Open Vault')}
                style={{
                  display: 'flex',
                  flex: 1,
                  height: '100%',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '32px 24px',
                }}
              >
                <div
                  style={{
                    width: '100%',
                    maxWidth: 460,
                    padding: '28px 28px 24px',
                    borderRadius: 'var(--beread-radius-lg)',
                    background: 'var(--beread-bg-tray)',
                    border: '1px solid var(--beread-rim-tray)',
                    boxShadow: 'var(--beread-tray-shadow)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 14,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <WarningTriangleIcon size={18} className="beread-conflict-icon" />
                    <h2
                      style={{
                        margin: 0,
                        fontSize: 17,
                        fontWeight: 600,
                        color: 'var(--beread-text-primary)',
                        letterSpacing: '-0.01em',
                      }}
                    >
                      {t('无法打开上次的工作库', 'Unable to Open Previous Vault')}
                    </h2>
                  </div>
                  <p
                    style={{
                      margin: 0,
                      fontSize: 13.5,
                      lineHeight: 1.55,
                      color: 'var(--beread-text-secondary)',
                    }}
                  >
                    {t(
                      '已保留你的工作库配置，未覆盖或重置任何设置。请确认目录所在磁盘已连接并具备访问权限，或选择其他工作库。',
                      'Your vault settings have been preserved without changes. Make sure the drive is connected and accessible, or choose another vault.'
                    )}
                  </p>
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: 'var(--beread-radius-sm)',
                      background: 'var(--beread-bg-card)',
                      border: '1px solid var(--beread-border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div
                      style={{
                        fontFamily: 'var(--beread-font-mono)',
                        fontSize: 12,
                        color: 'var(--beread-text-primary)',
                        wordBreak: 'break-all',
                      }}
                    >
                      {vaultUnavailable.path}
                    </div>
                    {vaultUnavailable.error && (
                      <div
                        style={{
                          fontSize: 12,
                          lineHeight: 1.45,
                          color: 'var(--beread-text-secondary)',
                          wordBreak: 'break-word',
                        }}
                      >
                        {vaultUnavailable.error}
                      </div>
                    )}
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      marginTop: 4,
                    }}
                  >
                    <button
                      type="button"
                      disabled={isSwitchingVault}
                      onClick={() => {
                        void useVaultStore.getState().retryUnavailableVault();
                      }}
                      style={{
                        height: 32,
                        padding: '0 14px',
                        borderRadius: 'var(--beread-radius-sm)',
                        border: 0,
                        background: 'var(--beread-action-bg)',
                        color: 'var(--beread-on-action)',
                        fontFamily: 'inherit',
                        fontSize: 13,
                        fontWeight: 500,
                        cursor: isSwitchingVault ? 'default' : 'pointer',
                        opacity: isSwitchingVault ? 0.6 : 1,
                      }}
                    >
                      {t('重试打开', 'Retry')}
                    </button>
                    <button
                      type="button"
                      disabled={isSwitchingVault}
                      onClick={() => {
                        void useVaultStore.getState().addVaultFromPicker();
                      }}
                      style={{
                        height: 32,
                        padding: '0 14px',
                        borderRadius: 'var(--beread-radius-sm)',
                        border: '1px solid var(--beread-border-button)',
                        background: 'var(--beread-btn-bg)',
                        color: 'var(--beread-text-primary)',
                        fontFamily: 'inherit',
                        fontSize: 13,
                        fontWeight: 500,
                        cursor: isSwitchingVault ? 'default' : 'pointer',
                        opacity: isSwitchingVault ? 0.6 : 1,
                      }}
                    >
                      {t('选择其他工作库', 'Choose Another Vault')}
                    </button>
                  </div>
                </div>
              </section>
            ) : needsOnboarding && !activePath ? (
              <section
                className="beread-onboarding-view"
                aria-label={t('欢迎使用 BeRead', 'Welcome to BeRead')}
                style={{
                  display: 'flex',
                  flex: 1,
                  height: '100%',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '32px 24px',
                }}
              >
                <div
                  style={{
                    width: '100%',
                    maxWidth: 420,
                    padding: '32px 28px 26px',
                    borderRadius: 'var(--beread-radius-lg)',
                    background: 'var(--beread-bg-tray)',
                    border: '1px solid var(--beread-rim-tray)',
                    boxShadow: 'var(--beread-tray-shadow)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 18,
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <h1
                      style={{
                        margin: 0,
                        fontSize: 20,
                        fontWeight: 600,
                        color: 'var(--beread-text-primary)',
                        letterSpacing: '-0.02em',
                      }}
                    >
                      {t('欢迎使用 BeRead', 'Welcome to BeRead')}
                    </h1>
                    <p
                      style={{
                        margin: 0,
                        fontSize: 13.5,
                        lineHeight: 1.6,
                        color: 'var(--beread-text-secondary)',
                      }}
                    >
                      {t(
                        '选择本地 Markdown 文件夹作为工作库，或直接打开单个笔记文件开始阅读与协作。',
                        'Choose a local Markdown folder as your vault, or open an individual note to start reading and collaborating.'
                      )}
                    </p>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <button
                      type="button"
                      disabled={isSwitchingVault}
                      onClick={() => {
                        void useVaultStore.getState().addVaultFromPicker();
                      }}
                      style={{
                        height: 36,
                        padding: '0 16px',
                        borderRadius: 'var(--beread-radius-sm)',
                        border: 0,
                        background: 'var(--beread-action-bg)',
                        color: 'var(--beread-on-action)',
                        fontFamily: 'inherit',
                        fontSize: 13.5,
                        fontWeight: 500,
                        cursor: isSwitchingVault ? 'default' : 'pointer',
                        opacity: isSwitchingVault ? 0.6 : 1,
                      }}
                    >
                      {t('打开文件夹', 'Open Existing Vault')}
                    </button>
                    <button
                      type="button"
                      disabled={isSwitchingVault}
                      onClick={() => {
                        void useVaultStore.getState().openScratchFilesFromPicker();
                      }}
                      style={{
                        height: 36,
                        padding: '0 16px',
                        borderRadius: 'var(--beread-radius-sm)',
                        border: '1px solid var(--beread-border-button)',
                        background: 'var(--beread-btn-bg)',
                        color: 'var(--beread-text-primary)',
                        fontFamily: 'inherit',
                        fontSize: 13.5,
                        fontWeight: 500,
                        cursor: isSwitchingVault ? 'default' : 'pointer',
                        opacity: isSwitchingVault ? 0.6 : 1,
                      }}
                    >
                      {t('打开单个 Markdown 文件', 'Open Markdown File')}
                    </button>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 2 }}>
                    <button
                      type="button"
                      disabled={isSwitchingVault}
                      onClick={() => {
                        void useVaultStore.getState().openDemoVault();
                      }}
                      style={{
                        padding: '4px 10px',
                        border: 0,
                        borderRadius: 'var(--beread-radius-xs)',
                        background: 'transparent',
                        color: 'var(--beread-text-secondary)',
                        fontFamily: 'inherit',
                        fontSize: 12.5,
                        cursor: isSwitchingVault ? 'default' : 'pointer',
                        opacity: isSwitchingVault ? 0.5 : 1,
                      }}
                    >
                      {t('体验临时示例笔记', 'Try Sample Notes')}
                    </button>
                  </div>
                </div>
              </section>
            ) : (
              <>
                {viewMode === 'read' && (
                  <ReadingSurface
                    beforeModeChangeRef={beforeReadingModeChangeRef}
                    onOpenAiSidebar={handleOpenAiAssistant}
                  />
                )}
                {viewMode === 'edit' && (
                  <LivePreviewEditor
                    colorMode={resolvedColorMode}
                    beforeModeChangeRef={beforeReadingModeChangeRef}
                    onOpenAiSidebar={handleOpenAiAssistant}
                  />
                )}
                {viewMode === 'source' && <SourceEditor colorMode={resolvedColorMode} />}
                {viewMode === 'split' && (
                  <div className="beread-split-pane">
                    <SourceEditor colorMode={resolvedColorMode} />
                    <ReadingSurface
                      beforeModeChangeRef={beforeReadingModeChangeRef}
                      previewDebounceMs={200}
                      onOpenAiSidebar={handleOpenAiAssistant}
                    />
                  </div>
                )}
                {(viewMode === 'source' || viewMode === 'edit') && sourceToast && (
                  <div
                    className={`beread-status-toast${sourceToast.tone === 'error' ? ' is-error' : ''}`}
                    role={sourceToast.tone === 'error' ? 'alert' : 'status'}
                    aria-live={sourceToast.tone === 'error' ? 'assertive' : 'polite'}
                  >
                    <span className="beread-status-toast-dot" />
                    <span>{sourceToast.message}</span>
                  </div>
                )}
              </>
            )}
          </div>
        </main>

        <MemoAiAssistant onOpenAiSettings={handleOpenAiSettings} />
      </div>

      {settingsMounted && (
        <SettingsView
          open={settingsVisible}
          initialTab={settingsInitialTab}
          onClose={handleCloseSettings}
        />
      )}
      {quickSwitcherOpen && (
        <QuickSwitcherModal
          open={quickSwitcherOpen}
          openInNewTab={quickSwitcherNewTab}
          onClose={handleCloseQuickSwitcher}
        />
      )}
      {searchOpen && <SearchModal open={searchOpen} onClose={handleCloseSearch} />}
    </div>
  );
};

export default App;
