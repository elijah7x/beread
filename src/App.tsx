import React, { Suspense, lazy, memo, useCallback, useEffect, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
import { VaultSidebar } from './components/VaultSidebar';
import { ReadingSurface } from './components/ReadingSurface';
import { AiAssistant } from './components/AiAssistant';
import { WarningTriangleIcon } from './components/ChromeIcons';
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
  syncInstallBlockers,
} from './services/bridge';
import type { PageWidth, ViewMode } from './types';
import { copyRichHtmlToClipboard } from './utils/clipboard';
import { displayFileName } from './utils/fileName';
import { applyPanelOpacity } from './utils/panelOpacity';

const MemoVaultSidebar = memo(VaultSidebar);
const MemoAiAssistant = memo(AiAssistant);

const SourceEditor = lazy(() =>
  import('./components/SourceEditor').then((m) => ({ default: m.SourceEditor }))
);
const LivePreviewEditor = lazy(() =>
  import('./components/LivePreviewEditor').then((m) => ({
    default: m.LivePreviewEditor,
  }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const QuickSwitcherModal = lazy(() =>
  import('./components/QuickSwitcherModal').then((m) => ({
    default: m.QuickSwitcherModal,
  }))
);
const SearchModal = lazy(() =>
  import('./components/SearchModal').then((m) => ({ default: m.SearchModal }))
);

// .beread-settings-overlay transition is 0.14s (140ms) + 50ms safety margin before unmounting
const SETTINGS_CLOSE_UNMOUNT_MS = 190;

function isInsideEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest('.cm-editor')) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  const root = target.getRootNode();
  if (root instanceof ShadowRoot && root.activeElement instanceof HTMLElement) {
    if (root.activeElement.isContentEditable) return true;
  }
  return false;
}

function isErrorStatusMessage(message: string): boolean {
  return /失败|冲突|error|failed|cannot|CONFLICT|PATCH_MISMATCH|STALE_OFFSET/i.test(
    message
  );
}

async function printHtmlInHiddenIframe(html: string): Promise<void> {
  if (typeof document === 'undefined' || !document.body) {
    throw new Error('Document body unavailable for iframe printing');
  }

  for (const stale of Array.from(
    document.querySelectorAll('iframe[data-beread-print-frame="true"]')
  )) {
    stale.remove();
  }

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.dataset.bereadPrintFrame = 'true';
  iframe.style.position = 'fixed';
  iframe.style.top = '-10000px';
  iframe.style.left = '-10000px';
  iframe.style.width = '800px';
  iframe.style.height = '600px';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  iframe.style.pointerEvents = 'none';

  let cleanedUp = false;
  let fallbackTimer: number | null = null;
  let printWindowRef: Window | null = null;
  let printMediaRef: MediaQueryList | null = null;
  let afterPrintHandler: (() => void) | null = null;
  let mediaHandler: ((ev: MediaQueryListEvent) => void) | null = null;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (printWindowRef && afterPrintHandler) {
      printWindowRef.removeEventListener('afterprint', afterPrintHandler);
    }
    if (
      printMediaRef &&
      mediaHandler &&
      typeof printMediaRef.removeEventListener === 'function'
    ) {
      printMediaRef.removeEventListener('change', mediaHandler);
    }
    iframe.remove();
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const loadTimeout = window.setTimeout(() => {
        reject(new Error('Timed out loading print iframe'));
      }, 15_000);

      const handleLoad = () => {
        window.clearTimeout(loadTimeout);
        resolve();
      };
      const handleError = () => {
        window.clearTimeout(loadTimeout);
        reject(new Error('Failed to load print iframe'));
      };

      iframe.addEventListener('load', handleLoad, { once: true });
      iframe.addEventListener('error', handleError, { once: true });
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
      const images = Array.from(printDoc.images);
      if (images.length > 0) {
        await Promise.race([
          Promise.all(
            images.map((img) =>
              img.complete
                ? Promise.resolve()
                : new Promise<void>((res) => {
                    img.addEventListener('load', () => res(), { once: true });
                    img.addEventListener('error', () => res(), { once: true });
                  })
            )
          ),
          new Promise<void>((res) => window.setTimeout(res, 3000)),
        ]);
      }
      if (printDoc.fonts && 'ready' in printDoc.fonts) {
        await Promise.race([
          printDoc.fonts.ready.catch(() => undefined),
          new Promise<void>((res) => window.setTimeout(res, 1500)),
        ]);
      }
    }

    afterPrintHandler = () => cleanup();
    printWindow.addEventListener('afterprint', afterPrintHandler, { once: true });
    if (typeof printWindow.matchMedia === 'function') {
      printMediaRef = printWindow.matchMedia('print');
      if (typeof printMediaRef.addEventListener === 'function') {
        mediaHandler = (ev: MediaQueryListEvent) => {
          if (!ev.matches) {
            cleanup();
          }
        };
        printMediaRef.addEventListener('change', mediaHandler);
      }
    }
    fallbackTimer = window.setTimeout(cleanup, 60_000);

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
    requestIdleCallback?: (
      cb: IdleRequestCallback,
      opts?: IdleRequestOptions
    ) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(() => task(), { timeout: 150 });
    return () => win.cancelIdleCallback?.(id);
  }
  const timer = window.setTimeout(task, 0);
  return () => window.clearTimeout(timer);
}

export const App: React.FC = () => {
  const initVault = useVaultStore((s) => s.initVault);
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const activePath = useVaultStore((s) => s.activePath);
  const openTabs = useVaultStore((s) => s.openTabs);
  const pinnedTabs = useVaultStore((s) => s.pinnedTabs);
  const hasAnyDirtyTab = useVaultStore((s) => s.hasAnyDirtyTab);
  const selectFile = useVaultStore((s) => s.selectFile);
  const closeTab = useVaultStore((s) => s.closeTab);
  const closeOtherTabs = useVaultStore((s) => s.closeOtherTabs);
  const togglePinTab = useVaultStore((s) => s.togglePinTab);
  const copyPath = useVaultStore((s) => s.copyPath);
  const revealInFinder = useVaultStore((s) => s.revealInFinder);
  const statusMessage = useVaultStore((s) => s.statusMessage);
  const statusMessageSeq = useVaultStore((s) => s.statusMessageSeq);
  const activateTabByIndex = useVaultStore((s) => s.activateTabByIndex);
  const cycleTab = useVaultStore((s) => s.cycleTab);
  const externalConflict = useVaultStore((s) => s.externalConflict);
  const saveActiveDocument = useVaultStore((s) => s.saveActiveDocument);
  const undo = useVaultStore((s) => s.undo);
  const redo = useVaultStore((s) => s.redo);
  const resolveExternalConflict = useVaultStore((s) => s.resolveExternalConflict);

  const leftSidebarOpen = useVaultStore((s) => s.leftSidebarOpen);
  const topBarAutoHide = useVaultStore((s) => s.topBarAutoHide);
  const viewMode = useVaultStore((s) => s.viewMode);
  const colorMode = useVaultStore((s) => s.colorMode);
  const isVaultSwitcherOpen = useVaultStore((s) => s.isVaultSwitcherOpen);
  const toggleVaultSwitcher = useVaultStore((s) => s.toggleVaultSwitcher);
  const toggleLeftSidebar = useVaultStore((s) => s.toggleLeftSidebar);
  const setViewMode = useVaultStore((s) => s.setViewMode);
  const focusMode = useVaultStore((s) => s.focusMode);
  const toggleFocusMode = useVaultStore((s) => s.toggleFocusMode);
  const setFocusMode = useVaultStore((s) => s.setFocusMode);
  const goBack = useVaultStore((s) => s.goBack);
  const goForward = useVaultStore((s) => s.goForward);
  const reorderTabs = useVaultStore((s) => s.reorderTabs);

  const refreshProviders = useAgentStore((s) => s.refreshProviders);
  const assistantOpen = useAgentStore((s) => s.assistantOpen);
  const assistantLayout = useAgentStore((s) => s.assistantLayout);
  const isAgentStreaming = useAgentStore((s) => s.isStreaming);
  const updateState = useAppMetaStore((s) => s.updateState);
  const hasPendingBlockEdit = useAppMetaStore((s) => s.hasPendingBlockEdit);
  const hasUpdateAvailable = Boolean(
    updateState?.availableUpdate && updateState?.allowsAppUpdates
  );
  const hasActiveUpdate = Boolean(
    updateState &&
      (updateState.availableUpdate ||
        updateState.stagedVersion ||
        (updateState.installProgress.phase !== 'idle' &&
          updateState.installProgress.phase !== 'failed' &&
          updateState.installProgress.phase !== 'celebrating'))
  );

  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [quickSwitcherNewTab, setQuickSwitcherNewTab] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<
    SettingsTab | undefined
  >(undefined);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  // Top bar is visible at top of document and auto-hides on downward scroll when enabled.
  const [topBarHidden, setTopBarHidden] = useState(false);
  const [topBarContextMenuOpen, setTopBarContextMenuOpen] = useState(false);
  const [isScrolled, setIsScrolled] = useState(false);
  const [sourceToast, setSourceToast] = useState<{
    message: string;
    tone: 'info' | 'error';
  } | null>(null);
  const sourceToastTimerRef = useRef<number | null>(null);
  const prevSourceStatusRef = useRef<{
    message: string | null;
    seq: number;
  }>({ message: statusMessage, seq: statusMessageSeq });

  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  const prevVaultPathRef = useRef<string | null>(null);
  const hookLoadedVaultPathRef = useRef<string | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const lastScrollTopByElRef = useRef(new WeakMap<HTMLElement, number>());
  const beforeReadingModeChangeRef = useRef<(() => Promise<boolean>) | null>(
    null
  );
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

  useEffect(() => {
    topBarAutoHideRef.current = topBarAutoHide;
    if (!topBarAutoHide) {
      setTopBarHidden(false);
    }
  }, [topBarAutoHide]);

  useEffect(() => {
    topBarHiddenRef.current = topBarHidden;
  }, [topBarHidden]);

  useEffect(() => {
    settingsOpenRef.current = settingsOpen;
  }, [settingsOpen]);

  useEffect(() => {
    quickSwitcherOpenRef.current = quickSwitcherOpen;
  }, [quickSwitcherOpen]);

  useEffect(() => {
    searchOpenRef.current = searchOpen;
  }, [searchOpen]);

  // Sync Focus Mode with AI Assistant Sidebar (non-persisted so user preference is preserved)
  useEffect(() => {
    const prev = prevFocusModeRef.current;
    prevFocusModeRef.current = focusMode;
    if (!prev && focusMode) {
      const agentState = useAgentStore.getState();
      preFocusAiOpenRef.current = agentState.assistantOpen;
      if (agentState.assistantOpen) {
        agentState.setAssistantOpen(false, { persist: false });
      }
      if (agentState.capsuleOpen) {
        agentState.setCapsuleOpen(false);
      }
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
      const timer = window.setTimeout(() => {
        setSettingsVisible(true);
      }, 16);
      return () => {
        window.clearTimeout(timer);
      };
    }

    setSettingsVisible(false);
    if (!settingsMounted) return;
    const timer = window.setTimeout(() => {
      setSettingsMounted(false);
    }, SETTINGS_CLOSE_UNMOUNT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [settingsOpen, settingsMounted]);

  useEffect(() => {
    if (viewMode !== 'source' && viewMode !== 'edit') {
      prevSourceStatusRef.current = {
        message: statusMessage,
        seq: statusMessageSeq,
      };
      if (sourceToastTimerRef.current !== null) {
        window.clearTimeout(sourceToastTimerRef.current);
        sourceToastTimerRef.current = null;
      }
      setSourceToast(null);
      return;
    }
    const prev = prevSourceStatusRef.current;
    prevSourceStatusRef.current = {
      message: statusMessage,
      seq: statusMessageSeq,
    };
    if (
      !statusMessage ||
      (statusMessage === prev.message && statusMessageSeq === prev.seq)
    ) {
      return;
    }
    // Silent edit-is-save: only surface error/conflict toasts, never routine save flashes.
    if (!isErrorStatusMessage(statusMessage)) {
      return;
    }
    setSourceToast({ message: statusMessage, tone: 'error' });
    if (sourceToastTimerRef.current !== null) {
      window.clearTimeout(sourceToastTimerRef.current);
    }
    sourceToastTimerRef.current = window.setTimeout(() => {
      setSourceToast(null);
      sourceToastTimerRef.current = null;
    }, 4500);
  }, [viewMode, statusMessage, statusMessageSeq]);

  useEffect(() => {
    return () => {
      if (sourceToastTimerRef.current !== null) {
        window.clearTimeout(sourceToastTimerRef.current);
      }
    };
  }, []);

  const vaultName = vaultPath
    ? vaultPath.split('/').filter(Boolean).pop() ?? vaultPath
    : 'BeRead';

  const resolvedColorMode: 'light' | 'dark' =
    colorMode === 'system' ? (systemDark ? 'dark' : 'light') : colorMode;

  // Listen to macOS system dark/light preference changes
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => {
      setSystemDark(e.matches);
    };
    setSystemDark(mq.matches);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  // Initialize vault, agent detection, global error logging, app meta, and turn-diff listeners on mount
  useEffect(() => {
    let disposed = false;
    let cleanupAppMeta: (() => void) | null = null;
    const uninstallErrorLogging: unknown = installGlobalErrorLogging();

    // In perf-probe mode skip the normal vault restore: it would auto-open the
    // last file (possibly the probe target) and spoil the cold measurement.
    if (!isTauriRuntime()) {
      void initVault();
    } else {
      void invoke<unknown>('perf_config')
        .catch(() => null)
        .then((probe) => {
          if (disposed) return;
          if (probe) {
            void import('./perf/openProbe')
              .then((m) => m.runOpenProbeIfConfigured())
              .catch((err) => {
                console.error('[perf] open probe failed:', err);
              });
          } else {
            void initVault();
          }
        });
    }

    const cancelDeferredStartup = scheduleDeferredStartup(() => {
      if (disposed) return;
      void refreshProviders();
      void Promise.resolve<unknown>(
        useAppMetaStore.getState().initAppMeta()
      ).then((cleanup) => {
        if (typeof cleanup === 'function') {
          if (disposed) {
            (cleanup as () => void)();
          } else {
            cleanupAppMeta = cleanup as () => void;
          }
        }
      });
    });

    const unlistenAgent = initAgentListeners();
    return () => {
      disposed = true;
      cancelDeferredStartup();
      if (typeof uninstallErrorLogging === 'function') {
        (uninstallErrorLogging as () => void)();
      }
      if (cleanupAppMeta) {
        cleanupAppMeta();
        cleanupAppMeta = null;
      }
      unlistenAgent();
    };
  }, [initVault, refreshProviders]);

  // Auto-open version settings page once on launch after a cross-version update
  useEffect(() => {
    if (
      updateState?.openVersionPageOnLaunch &&
      !handledLaunchVersionPageRef.current
    ) {
      handledLaunchVersionPageRef.current = true;
      setQuickSwitcherOpen(false);
      setQuickSwitcherNewTab(false);
      setSearchOpen(false);
      setSettingsInitialTab('version');
      setSettingsOpen(true);
    }
  }, [updateState?.openVersionPageOnLaunch]);

  // Listen to Finder-opened external .md files and window-level external .md drops
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const MD_FILE_RE = /\.(md|markdown|mdx)$/i;

    const handleExternalMdPaths = (rawPaths: unknown) => {
      const list = Array.isArray(rawPaths)
        ? rawPaths
        : rawPaths &&
            typeof rawPaths === 'object' &&
            'paths' in rawPaths &&
            Array.isArray((rawPaths as { paths?: unknown }).paths)
          ? (rawPaths as { paths: unknown[] }).paths
          : [];
      const mdPaths = list.filter(
        (p): p is string => typeof p === 'string' && MD_FILE_RE.test(p.trim())
      );
      if (mdPaths.length > 0) {
        void useVaultStore.getState().addScratchFiles(mdPaths, {
          activateFirst: true,
          openInTab: true,
        });
      }
    };

    if (isTauriRuntime()) {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          if (disposed) return;
          const unlistenOpen = await listen<string[]>(
            'app:open-external-files',
            (event) => {
              handleExternalMdPaths(event.payload);
            }
          );
          if (disposed) {
            unlistenOpen();
            return;
          }
          unlisteners.push(unlistenOpen);

          const unlistenDrop = await listen<
            { paths?: string[] } | string[]
          >('tauri://drag-drop', (event) => {
            handleExternalMdPaths(event.payload);
          });
          if (disposed) {
            unlistenDrop();
            return;
          }
          unlisteners.push(unlistenDrop);
        })
        .catch(() => {
          // Non-fatal in environments without Tauri event plugin
        });
    }

    const extractDroppedMdPaths = (dt: DataTransfer | null): string[] => {
      if (!dt) return [];
      const out: string[] = [];
      if (dt.files && dt.files.length > 0) {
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
            if (!trimmed || trimmed.startsWith('#')) continue;
            if (/^file:\/\//i.test(trimmed)) {
              try {
                const decoded = decodeURIComponent(
                  trimmed.replace(/^file:\/\//i, '')
                );
                if (MD_FILE_RE.test(decoded)) {
                  out.push(decoded);
                }
              } catch {
                // Ignore malformed file URI
              }
            }
          }
        }
      }
      return out;
    };

    const handleWindowDragOver = (event: DragEvent) => {
      if (event.defaultPrevented) return;
      if (event.dataTransfer?.types?.includes('Files')) {
        event.preventDefault();
      }
    };

    const handleWindowDrop = (event: DragEvent) => {
      if (event.defaultPrevented) return;
      const mdPaths = extractDroppedMdPaths(event.dataTransfer);
      if (mdPaths.length > 0) {
        event.preventDefault();
        void useVaultStore.getState().addScratchFiles(mdPaths, {
          activateFirst: true,
          openInTab: true,
        });
      }
    };

    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    return () => {
      disposed = true;
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
      for (const fn of unlisteners) {
        fn();
      }
    };
  }, []);

  // Keep Rust updater aware of live unsaved edits (active, background tabs, or block editor drafts) and active AI turns during updates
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

  const flushFocusedBlockEditor = useCallback(async (): Promise<void> => {
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement &&
      activeEl.closest('.beread-block-editor')
    ) {
      activeEl.blur();
    }
    if (beforeReadingModeChangeRef.current) {
      await beforeReadingModeChangeRef.current();
    }
  }, []);

  // Commit active visual block editor drafts before switching vaults; abort switch if commit fails
  useEffect(() => {
    const unregister = registerBeforeVaultLeaveGuard(async () => {
      if (beforeReadingModeChangeRef.current) {
        return await beforeReadingModeChangeRef.current();
      }
      await flushFocusedBlockEditor();
      return true;
    });
    return () => {
      unregister();
    };
  }, [flushFocusedBlockEditor]);

  // Commit active reading-mode visual block drafts before moving or renaming open entries
  useEffect(() => {
    const unregister: unknown = registerBeforeEntryRenameHook(async (matchesPath) => {
      const current = useVaultStore.getState();
      if (!current.activePath || !matchesPath(current.activePath)) return true;
      if (current.viewMode === 'read' || current.viewMode === 'split') {
        if (beforeReadingModeChangeRef.current) {
          const ok = await beforeReadingModeChangeRef.current();
          if (!ok) return false;
        } else {
          await flushFocusedBlockEditor();
        }
        if (useAppMetaStore.getState().hasPendingBlockEdit) {
          return false;
        }
      }
      return true;
    });
    return () => {
      if (typeof unregister === 'function') {
        (unregister as () => void)();
      }
    };
  }, [flushFocusedBlockEditor]);

  // Load vault-scoped agent conversations after target vault opens and before new vault state commits
  useEffect(() => {
    const unregister: unknown = registerBeforeVaultSwitchHook(async (_fromPath, toPath) => {
      const targetVaultPath = toPath || useVaultStore.getState().vaultPath;
      if (!targetVaultPath) return;
      hookLoadedVaultPathRef.current = targetVaultPath;
      await useAgentStore.getState().loadVaultConversations(targetVaultPath);
    });
    return () => {
      if (typeof unregister === 'function') {
        (unregister as () => void)();
      }
    };
  }, []);

  // Keep agent conversation document references in sync when vault entries are renamed or moved
  useEffect(() => {
    const unregister: unknown = registerEntryPathChangedHook(
      (fromPath: string, toPath: string) => {
        useAgentStore.getState().remapDocumentPaths(fromPath, toPath);
      }
    );
    return () => {
      if (typeof unregister === 'function') {
        (unregister as () => void)();
      }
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
          void useAgentStore
            .getState()
            .loadVaultConversations(targetVaultPath, {
              preserveLocalIfActive: true,
            });
        }
      });
    }
    void useAgentStore.getState().loadVaultConversations(vaultPath);
  }, [vaultPath]);

  // Tag document root with runtime ('tauri' | 'browser') on mount
  useEffect(() => {
    document.documentElement.dataset.runtime = isTauriRuntime()
      ? 'tauri'
      : 'browser';
  }, []);

  // Apply resolved color mode attribute on document.documentElement
  useEffect(() => {
    document.documentElement.setAttribute('data-color-mode', resolvedColorMode);
  }, [resolvedColorMode]);

  // Sync CSS layout tokens directly to documentElement without re-rendering App
  useEffect(() => {
    const root = document.documentElement;
    const applyPageWidth = (pw: PageWidth) => {
      root.dataset.pageWidth = pw;
      if (pw === 'standard') {
        root.style.removeProperty('--beread-active-page-width');
      } else if (pw === 'wide') {
        root.style.setProperty('--beread-active-page-width', '1020px');
      } else {
        root.style.setProperty('--beread-active-page-width', '100%');
      }
    };

    const initial = useVaultStore.getState();
    root.removeAttribute('data-theme');
    root.style.setProperty('--sidebar-w', `${initial.sidebarWidth}px`);
    applyPanelOpacity(root, initial.panelOpacity);
    applyPageWidth(initial.pageWidth);

    return useVaultStore.subscribe((state, prevState) => {
      if (state.sidebarWidth !== prevState.sidebarWidth) {
        root.style.setProperty('--sidebar-w', `${state.sidebarWidth}px`);
      }
      if (state.panelOpacity !== prevState.panelOpacity) {
        applyPanelOpacity(root, state.panelOpacity);
      }
      if (state.pageWidth !== prevState.pageWidth) {
        applyPageWidth(state.pageWidth);
      }
    });
  }, []);

  // Reset top bar visibility when switching documents
  useEffect(() => {
    lastScrollTopByElRef.current = new WeakMap<HTMLElement, number>();
    setIsScrolled(false);
    setTopBarHidden(false);
  }, [activePath]);

  // Keep scroll chrome synced with restored viewport offset on same-file mode switches
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const syncRestoredScrollChrome = () => {
      const scrollers = viewport.querySelectorAll<HTMLElement>(
        '.beread-reading-scroll, .cm-scroller'
      );
      if (scrollers.length === 0) return;
      let primaryScrollTop = 0;
      for (let i = 0; i < scrollers.length; i += 1) {
        const el = scrollers[i];
        const st = Math.max(0, el.scrollTop);
        lastScrollTopByElRef.current.set(el, st);
        if (i === 0) {
          primaryScrollTop = st;
        }
      }
      setIsScrolled(primaryScrollTop > 8);
      if (primaryScrollTop <= 16) {
        setTopBarHidden(false);
      }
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
      if (!(target instanceof HTMLElement)) return;
      if (
        !target.classList.contains('beread-reading-scroll') &&
        !target.classList.contains('cm-scroller')
      ) {
        return;
      }

      latestTarget = target;
      if (rafId !== null) return;

      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const el = latestTarget;
        if (!el) return;

        const st = el.scrollTop;
        const prevScrollTop = lastScrollTopByElRef.current.get(el);
        setIsScrolled(st > 8);

        if (topBarAutoHideRef.current) {
          if (st <= 16) {
            setTopBarHidden(false);
          } else if (
            prevScrollTop !== undefined &&
            !topBarHoveredRef.current &&
            st > prevScrollTop + 4 &&
            st > 36
          ) {
            setTopBarHidden(true);
          } else if (prevScrollTop !== undefined && st < prevScrollTop - 4) {
            setTopBarHidden(false);
          }
        }

        lastScrollTopByElRef.current.set(el, Math.max(0, st));
      });
    };

    viewport.addEventListener('scroll', handleScroll, {
      capture: true,
      passive: true,
    });

    return () => {
      viewport.removeEventListener('scroll', handleScroll, { capture: true });
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  // Reveal auto-hidden TopBar when cursor enters top 12px of window
  useEffect(() => {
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
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  const flushPendingDraft = useCallback(async (): Promise<boolean> => {
    await useVaultStore.getState().runBeforeFlushHooks();
    if (beforeReadingModeChangeRef.current) {
      const ok = await beforeReadingModeChangeRef.current();
      if (!ok) return false;
    } else {
      await flushFocusedBlockEditor();
    }
    if (useAppMetaStore.getState().hasPendingBlockEdit) {
      return false;
    }
    return true;
  }, [flushFocusedBlockEditor]);

  const readNoteContentForExport = useCallback(
    async (absPath: string): Promise<string | null> => {
      const st = useVaultStore.getState();
      if (absPath === st.activePath) {
        return st.content;
      }
      const bgTab = st.tabDocs[absPath];
      if (bgTab?.loaded) {
        return bgTab.content;
      }
      try {
        const doc = await readDocument(absPath);
        return doc.content;
      } catch {
        return null;
      }
    },
    []
  );

  const handleCopyRichText = useCallback(async () => {
    if (!(await flushPendingDraft())) {
      useVaultStore
        .getState()
        .notifyStatus('当前存在未完成或保存失败的编辑，请先处理后再复制');
      return;
    }
    const state = useVaultStore.getState();
    if (!state.activePath) return;
    const activeFilePath = state.activePath;
    const { buildRichClipboardPayloadAsync } = await import(
      './utils/documentExport'
    );
    const payload = await buildRichClipboardPayloadAsync(state.content, {
      filePath: activeFilePath,
      vaultPath: state.vaultPath,
      tree: state.tree,
      readBinaryBase64: readVaultBinaryBase64,
      readNoteContent: readNoteContentForExport,
    });
    const ok = await copyRichHtmlToClipboard(payload.html, payload.plainText);
    state.notifyStatus(
      ok
        ? '已复制富文本，可直接粘贴至飞书或 Notion'
        : '复制富文本失败，请重试'
    );
  }, [flushPendingDraft, readNoteContentForExport]);

  const handleExportHtml = useCallback(async () => {
    if (!(await flushPendingDraft())) {
      useVaultStore
        .getState()
        .notifyStatus('当前存在未完成或保存失败的编辑，请先处理后再导出');
      return;
    }
    const state = useVaultStore.getState();
    if (!state.activePath) return;
    const title = displayFileName(
      state.activePath.split('/').pop() ?? 'Untitled'
    );
    try {
      const { buildStandaloneHtmlDocument } = await import(
        './utils/documentExport'
      );
      const html = await buildStandaloneHtmlDocument({
        title,
        markdown: state.content,
        filePath: state.activePath,
        vaultPath: state.vaultPath,
        tree: state.tree,
        colorMode: resolvedColorMode,
        readBinaryBase64: readVaultBinaryBase64,
        readNoteContent: readNoteContentForExport,
      });
      const saved = await exportHtmlDocument(`${title}.html`, html);
      if (saved) {
        state.notifyStatus(`已导出 HTML：${saved}`);
      }
    } catch (err) {
      console.error('[export] failed to export HTML:', err);
      state.notifyStatus('导出 HTML 失败');
    }
  }, [flushPendingDraft, readNoteContentForExport, resolvedColorMode]);

  const handleExportPdf = useCallback(async () => {
    if (!(await flushPendingDraft())) {
      useVaultStore
        .getState()
        .notifyStatus('当前存在未完成或保存失败的编辑，请先处理后再导出');
      return;
    }
    const state = useVaultStore.getState();
    if (!state.activePath) return;
    const title = displayFileName(
      state.activePath.split('/').pop() ?? 'Untitled'
    );
    try {
      const { buildStandaloneHtmlDocument } = await import(
        './utils/documentExport'
      );
      const html = await buildStandaloneHtmlDocument({
        title,
        markdown: state.content,
        filePath: state.activePath,
        vaultPath: state.vaultPath,
        tree: state.tree,
        colorMode: 'light',
        readBinaryBase64: readVaultBinaryBase64,
        readNoteContent: readNoteContentForExport,
      });
      await printHtmlInHiddenIframe(html);
    } catch (err) {
      console.error(
        '[export] failed to print standalone document via iframe, falling back to window.print():',
        err
      );
      try {
        if (typeof window !== 'undefined' && typeof window.print === 'function') {
          window.print();
        } else {
          state.notifyStatus('打开打印 / PDF 导出失败');
        }
      } catch (fallbackErr) {
        console.error('[export] fallback window.print() failed:', fallbackErr);
        state.notifyStatus('打开打印 / PDF 导出失败');
      }
    }
  }, [flushPendingDraft]);

  const requestViewModeChange = useCallback(
    async (nextMode: ViewMode) => {
      const currentMode = useVaultStore.getState().viewMode;
      if (currentMode === nextMode) return;
      if (currentMode === 'edit' && beforeReadingModeChangeRef.current) {
        const canLeave = await beforeReadingModeChangeRef.current();
        if (!canLeave) return;
      }
      setViewMode(nextMode);
    },
    [setViewMode]
  );

  // Global keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector('.beread-move-modal')) return;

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
        const vaultState = useVaultStore.getState();
        const isAssistantOpen = useAgentStore.getState().assistantOpen;
        if (
          vaultState.focusMode &&
          !isAssistantOpen &&
          !vaultState.isVaultSwitcherOpen &&
          !quickSwitcherOpenRef.current &&
          !searchOpenRef.current &&
          !settingsOpenRef.current &&
          !vaultState.inPageFind.open &&
          !document.querySelector(
            '.beread-outline-popover, .beread-context-menu, .beread-modal-backdrop, .beread-move-modal'
          )
        ) {
          e.preventDefault();
          setFocusMode(false);
          return;
        }
      }

      if (
        !settingsOpenRef.current &&
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !isInsideEditableTarget(e.target)
      ) {
        const digitMatch = /^Digit([1-9])$/.exec(e.code);
        if (digitMatch) {
          const idx = Number(digitMatch[1]) - 1;
          const targetPath = useVaultStore.getState().pinnedVaults[idx];
          if (targetPath) {
            e.preventDefault();
            useVaultStore.getState().setVaultSwitcherOpen(false);
            void useVaultStore.getState().switchVault(targetPath);
          }
          return;
        }
      }

      if (!(e.metaKey || e.ctrlKey)) return;

      const key = e.key.toLowerCase();

      if (e.key === ',') {
        e.preventDefault();
        setQuickSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        setSearchOpen(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        setSettingsInitialTab(undefined);
        setSettingsOpen((prev) => !prev);
        return;
      }

      if (settingsOpenRef.current) return;

      if (e.key === 'Enter' && e.shiftKey && !e.altKey) {
        e.preventDefault();
        toggleFocusMode();
        return;
      }

      if (
        (!e.shiftKey &&
          !e.altKey &&
          (e.code === 'BracketLeft' || e.code === 'BracketRight') &&
          !isInsideEditableTarget(e.target)) ||
        (e.altKey &&
          !e.shiftKey &&
          (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))
      ) {
        e.preventDefault();
        const isBack = e.code === 'BracketLeft' || e.key === 'ArrowLeft';
        void (async () => {
          await flushFocusedBlockEditor();
          await (isBack ? goBack() : goForward());
        })();
        return;
      }

      if (key === 'o' && e.shiftKey && !e.altKey) {
        e.preventDefault();
        useVaultStore.getState().setVaultSwitcherOpen(false);
        void useVaultStore.getState().openFolderPicker();
        return;
      }

      if (key === 'o' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setQuickSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        setSearchOpen(false);
        useVaultStore.getState().toggleVaultSwitcher();
        return;
      }

      if (key === '1' && !e.shiftKey && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        void requestViewModeChange('read');
        return;
      }

      if (key === '2' && !e.shiftKey && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        void requestViewModeChange('edit');
        return;
      }

      if (key === '3' && !e.shiftKey && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        void requestViewModeChange('source');
        return;
      }

      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
        e.preventDefault();
        const delta = e.shiftKey ? -1 : 1;
        void (async () => {
          await flushFocusedBlockEditor();
          await cycleTab(delta);
        })();
        return;
      }

      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const tabIdx = Number(e.key) - 1;
        void (async () => {
          await flushFocusedBlockEditor();
          await activateTabByIndex(tabIdx);
        })();
        return;
      }

      if (e.shiftKey && !e.altKey && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
        e.preventDefault();
        const delta = e.code === 'BracketLeft' ? -1 : 1;
        void (async () => {
          await flushFocusedBlockEditor();
          await cycleTab(delta);
        })();
        return;
      }

      if (key === 'w' && !e.shiftKey && !e.altKey) {
        const state = useVaultStore.getState();
        if (state.openTabs.length > 0 && state.activePath) {
          e.preventDefault();
          const pathToClose = state.activePath;
          void (async () => {
            await flushFocusedBlockEditor();
            await closeTab(pathToClose);
          })();
        }
        return;
      }

      if (key === 't' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setSearchOpen(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        setQuickSwitcherNewTab(true);
        setQuickSwitcherOpen(true);
        return;
      }

      if (key === '\\') {
        e.preventDefault();
        toggleLeftSidebar();
        return;
      }

      if (key === 'j') {
        e.preventDefault();
        useAgentStore.getState().toggleAssistant();
        return;
      }

      if (key === 'e' && e.shiftKey) {
        // ⌘⇧E toggles split view (source + reading).
        e.preventDefault();
        void requestViewModeChange(
          useVaultStore.getState().viewMode === 'split' ? 'read' : 'split'
        );
        return;
      }

      if (key === 'e') {
        e.preventDefault();
        void requestViewModeChange(
          useVaultStore.getState().viewMode === 'read' ? 'source' : 'read'
        );
        return;
      }

      if (key === 'p' && e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleExportPdf();
        return;
      }

      if (key === 'p' && !e.shiftKey) {
        e.preventDefault();
        setSearchOpen(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        setQuickSwitcherOpen((prev) => !prev);
        return;
      }

      if (key === 'c' && e.shiftKey && !e.altKey && !isInsideEditableTarget(e.target)) {
        e.preventDefault();
        void handleCopyRichText();
        return;
      }

      if ((key === 'f' || e.code === 'KeyF') && e.altKey && !e.shiftKey) {
        e.preventDefault();
        const store = useVaultStore.getState();
        store.openInPageFind({ showReplace: store.viewMode !== 'read' });
        return;
      }

      if (key === 'f' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        const selectionText = window.getSelection()?.toString().trim() ?? '';
        const seed =
          selectionText.length > 0 &&
          selectionText.length <= 120 &&
          !selectionText.includes('\n')
            ? selectionText
            : '';
        useVaultStore
          .getState()
          .openInPageFind({ showReplace: false, ...(seed ? { seedQuery: seed } : {}) });
        return;
      }

      if (key === 'f' && e.shiftKey && !e.altKey) {
        e.preventDefault();
        setQuickSwitcherOpen(false);
        setQuickSwitcherNewTab(false);
        useVaultStore.getState().setVaultSwitcherOpen(false);
        setSearchOpen((prev) => !prev);
        return;
      }

      if (key === 's' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        if (useVaultStore.getState().viewMode === 'read') {
          return;
        }
        void (async () => {
          const activeEl = document.activeElement;
          if (
            activeEl instanceof HTMLElement &&
            activeEl.closest(
              '.beread-lp-table-wrap, .beread-block-editor'
            )
          ) {
            activeEl.blur();
          }
          await useVaultStore.getState().runBeforeFlushHooks();
          await saveActiveDocument();
        })();
        return;
      }

      if (key === 'z' && !isInsideEditableTarget(e.target)) {
        if (useVaultStore.getState().viewMode === 'read') {
          return;
        }
        e.preventDefault();
        if (e.shiftKey) {
          void redo();
        } else {
          void undo();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    saveActiveDocument,
    undo,
    redo,
    toggleLeftSidebar,
    requestViewModeChange,
    closeTab,
    activateTabByIndex,
    cycleTab,
    setFocusMode,
    toggleFocusMode,
    goBack,
    goForward,
    handleExportPdf,
    handleCopyRichText,
    flushFocusedBlockEditor,
  ]);

  const handleOpenAiAssistant = useCallback(() => {
    useAgentStore.getState().openAssistant();
  }, []);

  const handleSelectTab = useCallback(
    async (path: string) => {
      await flushFocusedBlockEditor();
      await selectFile(path);
    },
    [flushFocusedBlockEditor, selectFile]
  );

  const handleCloseTab = useCallback(
    async (path: string) => {
      await flushFocusedBlockEditor();
      await closeTab(path);
    },
    [flushFocusedBlockEditor, closeTab]
  );

  const handleCloseOtherTabs = useCallback(
    async (path: string) => {
      await flushFocusedBlockEditor();
      await closeOtherTabs(path);
    },
    [flushFocusedBlockEditor, closeOtherTabs]
  );

  const handleCopyPath = useCallback(
    (path: string, mode: 'relative' | 'absolute') => {
      void copyPath(path, mode);
    },
    [copyPath]
  );

  const handleRevealInFinder = useCallback(
    (path: string) => {
      void revealInFinder(path);
    },
    [revealInFinder]
  );

  const handleTopBarHoverChange = useCallback((hovered: boolean) => {
    topBarHoveredRef.current = hovered;
  }, []);

  const handleSelectViewMode = useCallback(
    (mode: ViewMode) => {
      void requestViewModeChange(mode);
    },
    [requestViewModeChange]
  );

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
    setSettingsInitialTab(undefined);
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

  const handleCloseSearch = useCallback(() => {
    setSearchOpen(false);
  }, []);

  const handleResizingSidebarChange = useCallback((resizing: boolean) => {
    setIsResizingSidebar(resizing);
  }, []);
  const effectiveTopBarHidden =
    topBarAutoHide &&
    topBarHidden &&
    !quickSwitcherOpen &&
    !searchOpen &&
    !settingsOpen &&
    !isVaultSwitcherOpen &&
    !topBarContextMenuOpen;

  const shellClassName = [
    'beread-shell',
    !leftSidebarOpen ? 'is-sidebar-collapsed' : '',
    isResizingSidebar ? 'is-resizing' : '',
    assistantOpen ? 'is-assistant-open' : '',
    assistantOpen && assistantLayout === 'sidebar'
      ? 'is-assistant-sidebar'
      : '',
    settingsOpen ? 'is-settings-open' : '',
    focusMode ? 'is-focus-mode' : '',
    effectiveTopBarHidden ? 'is-topbar-hidden' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={shellClassName}>
      <div className="beread-workspace">
        <MemoVaultSidebar
          open={leftSidebarOpen}
          onResizingChange={handleResizingSidebarChange}
        />

        <main className="beread-main-plane">
          <div
            className={`beread-topbar-hotzone${effectiveTopBarHidden ? ' is-active' : ''}`}
            onMouseEnter={() => {
              if (topBarHidden) setTopBarHidden(false);
            }}
          />

          <TopBar
            vaultPath={vaultPath}
            vaultName={vaultName}
            activeFilePath={activePath}
            isDirty={false}
            openTabs={openTabs}
            pinnedTabs={pinnedTabs}
            leftSidebarOpen={leftSidebarOpen}
            viewMode={viewMode}
            hidden={effectiveTopBarHidden}
            scrolled={isScrolled}
            isVaultSwitcherOpen={isVaultSwitcherOpen}
            onToggleVaultSwitcher={toggleVaultSwitcher}
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onCopyPath={handleCopyPath}
            onRevealInFinder={handleRevealInFinder}
            onTogglePinTab={togglePinTab}
            onCloseOtherTabs={handleCloseOtherTabs}
            onContextMenuOpenChange={setTopBarContextMenuOpen}
            onHoverChange={handleTopBarHoverChange}
            hasUpdateAvailable={hasUpdateAvailable}
            onToggleLeftSidebar={toggleLeftSidebar}
            onSelectViewMode={handleSelectViewMode}
            onOpenQuickSwitcher={handleOpenQuickSwitcher}
            onOpenNewTab={handleOpenNewTab}
            onOpenSettings={handleOpenSettings}
            onReorderTabs={reorderTabs}
            focusMode={focusMode}
            onToggleFocusMode={toggleFocusMode}
            onCopyRichText={handleCopyRichText}
            onExportHtml={handleExportHtml}
            onExportPdf={handleExportPdf}
          />

          {focusMode && !settingsOpen && (
            <button
              type="button"
              className="beread-focus-exit-pill"
              onClick={() => setFocusMode(false)}
              aria-label="退出专注模式"
            >
              退出专注 · Esc
            </button>
          )}

          {externalConflict && (
            <div
              className={`beread-conflict-banner${effectiveTopBarHidden || focusMode ? ' is-topbar-hidden' : ''}`}
              role="alert"
            >
              <div className="beread-conflict-message">
                <WarningTriangleIcon size={15} className="beread-conflict-icon" />
                <span>
                  检测到磁盘文件已被外部修改（<strong>{displayFileName((activePath ?? '').split('/').pop() || '当前文档')}</strong>），而本地仍有未保存编辑。
                </span>
              </div>
              <div className="beread-conflict-actions">
                <button
                  type="button"
                  className="beread-conflict-btn"
                  onClick={() => {
                    void resolveExternalConflict('keep_local');
                  }}
                >
                  保留本地修改
                </button>
                <button
                  type="button"
                  className="beread-conflict-btn is-primary"
                  onClick={() => {
                    void resolveExternalConflict('reload');
                  }}
                >
                  重新加载磁盘版本
                </button>
              </div>
            </div>
          )}

          <div className="beread-editor-viewport" ref={viewportRef}>
            {viewMode === 'read' && (
              <ReadingSurface
                surfaceMode="read"
                beforeModeChangeRef={beforeReadingModeChangeRef}
                onOpenAiSidebar={handleOpenAiAssistant}
              />
            )}
            {viewMode === 'edit' && (
              <Suspense fallback={null}>
                <LivePreviewEditor
                  colorMode={resolvedColorMode}
                  beforeModeChangeRef={beforeReadingModeChangeRef}
                  onOpenAiSidebar={handleOpenAiAssistant}
                />
              </Suspense>
            )}
            {viewMode === 'source' && (
              <Suspense fallback={null}>
                <SourceEditor colorMode={resolvedColorMode} />
              </Suspense>
            )}
            {viewMode === 'split' && (
              <div className="beread-split-pane">
                <Suspense fallback={null}>
                  <SourceEditor colorMode={resolvedColorMode} />
                </Suspense>
                <ReadingSurface
                  surfaceMode="read"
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
          </div>
        </main>

        <MemoAiAssistant />
      </div>

      {settingsMounted && (
        <Suspense fallback={null}>
          <SettingsView
            open={settingsVisible}
            initialTab={settingsInitialTab}
            onClose={handleCloseSettings}
          />
        </Suspense>
      )}

      {quickSwitcherOpen && (
        <Suspense fallback={null}>
          <QuickSwitcherModal
            open={quickSwitcherOpen}
            openInNewTab={quickSwitcherNewTab}
            onClose={handleCloseQuickSwitcher}
          />
        </Suspense>
      )}
      {searchOpen && (
        <Suspense fallback={null}>
          <SearchModal
            open={searchOpen}
            onClose={handleCloseSearch}
          />
        </Suspense>
      )}
    </div>
  );
};

export default App;
