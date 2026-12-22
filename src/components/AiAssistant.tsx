import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useI18n } from '../i18n';
import {
  ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
  ASSISTANT_SIDEBAR_WIDTH_MAX,
  ASSISTANT_SIDEBAR_WIDTH_MIN,
  clampAssistantSidebarWidth,
  useAgentStore,
  type AgentMessage,
} from '../stores/agentStore';
import { useVaultStore } from '../stores/vaultStore';
import { lazyComponent } from '../utils/lazyComponent';
import { isComposingKeyboardEvent } from '../utils/overlayUtils';
import {
  formatShortcutForDisplay,
  formatShortcutTooltip,
  resolveShortcut,
} from '../utils/shortcuts';
import type { AiAssistantPanelHandle } from './AiAssistantPanel';
import { SparklesAiIcon } from './ChromeIcons';

const LazyAiAssistantPanel = lazyComponent(() =>
  import('./AiAssistantPanel').then((m) => m.default)
);

export const preloadAiAssistantPanel = LazyAiAssistantPanel.preload;

const OUTSIDE_CLICK_IGNORE_SELECTOR = [
  '.beread-orb-wrap',
  '.beread-context-menu',
  '.beread-popover-menu',
  '.beread-vault-switcher',
  '.beread-modal-backdrop',
  '[role="dialog"]',
  '.beread-settings-overlay',
  '[data-fm-action="ask-ai"]',
  '.beread-ai-mod-gutter',
  '.beread-html-toolbar-btn',
  '.beread-lp-bubble',
  '.beread-tree-drag-ghost',
].join(', ');

const BLOCKING_OVERLAY_SELECTOR = [
  '.beread-modal-backdrop',
  '.beread-settings-overlay.is-open',
  '.beread-context-menu',
  '.beread-popover-menu',
  '.beread-vault-switcher',
  '.beread-find-bar',
  '.beread-outline-rail:not(.is-pinned) .beread-outline-popover',
  '[data-blocking-overlay="true"]',
].join(', ');

const MIN_MAIN_PLANE_WIDTH = 360;
const PANEL_CLOSE_UNMOUNT_MS = 350;

function readLeftSidebarOccupiedWidth(shellEl: HTMLElement | null): number {
  if (!shellEl || shellEl.classList.contains('is-sidebar-collapsed')) {
    return 0;
  }
  const slotEl = shellEl.querySelector<HTMLElement>('.beread-sidebar-slot');
  if (!slotEl || slotEl.classList.contains('is-collapsed')) {
    return 0;
  }
  const measuredWidth = slotEl.getBoundingClientRect().width;
  if (Number.isFinite(measuredWidth) && measuredWidth > 0) {
    return measuredWidth;
  }
  const inlineVar = slotEl.style.getPropertyValue('--sidebar-w').trim();
  const computedVar =
    inlineVar ||
    (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(slotEl).getPropertyValue('--sidebar-w').trim()
      : '');
  const parsedVar = Number.parseFloat(computedVar);
  if (Number.isFinite(parsedVar) && parsedVar > 0) {
    return parsedVar + 8;
  }
  const storeWidth = useVaultStore.getState().sidebarWidth;
  if (Number.isFinite(storeWidth) && storeWidth > 0) {
    return storeWidth + 8;
  }
  return 276;
}

function clampDockedWidthForViewport(
  rawWidth: number,
  leftOccupiedWidth: number
): number {
  const baseClamped = clampAssistantSidebarWidth(rawWidth);
  if (
    typeof window === 'undefined' ||
    !Number.isFinite(window.innerWidth) ||
    window.innerWidth <= 0
  ) {
    return baseClamped;
  }
  const maxAllowedByViewport = Math.max(
    ASSISTANT_SIDEBAR_WIDTH_MIN,
    Math.min(
      ASSISTANT_SIDEBAR_WIDTH_MAX,
      Math.floor(window.innerWidth - leftOccupiedWidth - MIN_MAIN_PLANE_WIDTH)
    )
  );
  return Math.min(baseClamped, maxAllowedByViewport);
}

export interface AiAssistantProps {
  onOpenAiSettings?: () => void;
}

export const AiAssistant: React.FC<AiAssistantProps> = ({ onOpenAiSettings }) => {
  const { t } = useI18n();
  const assistantOpen = useAgentStore((s) => s.assistantOpen);
  const assistantLayout = useAgentStore((s) => s.assistantLayout);
  const assistantSidebarWidth = useAgentStore((s) => s.assistantSidebarWidth);
  const openAssistant = useAgentStore((s) => s.openAssistant);
  const closeAssistant = useAgentStore((s) => s.closeAssistant);
  const setAssistantSidebarWidth = useAgentStore((s) => s.setAssistantSidebarWidth);
  const activeTurnId = useAgentStore((s) => s.activeTurnId);
  const activeConversationId = useAgentStore((s) => s.activeConversationId);
  const isStreaming = useAgentStore((s) => s.isStreaming);
  const revertTurn = useAgentStore((s) => s.revertTurn);
  const pendingPermissionsCount = useAgentStore(
    (s) => s.pendingPermissions.filter((req) => !req.status || req.status === 'pending').length
  );
  const hasAnyPendingPermissions = useAgentStore((s) => s.pendingPermissions.length > 0);

  const activeFilePath = useVaultStore((s) => s.activePath);
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);
  const toggleAiBinding = resolveShortcut('toggleAiAssistant', shortcutOverrides);
  const toggleAiDisplay = toggleAiBinding
    ? formatShortcutForDisplay(toggleAiBinding)
    : null;

  const isDocked = assistantOpen && assistantLayout === 'sidebar';

  // Mount the heavy chat panel on open and unmount after close transition when idle
  const [panelMounted, setPanelMounted] = useState(assistantOpen);
  const shouldMountPanel = panelMounted || assistantOpen;

  // Completion toast when a turn finishes while collapsed to the orb
  const [toastTurnId, setToastTurnId] = useState<string | null>(null);
  const [toastVisible, setToastVisible] = useState(false);
  const [isResizing, setIsResizing] = useState(false);

  const toastTurnDiffs = useAgentStore((s) =>
    toastTurnId ? s.turnDiffsByTurnId[toastTurnId] : undefined
  );

  const panelHandleRef = useRef<AiAssistantPanelHandle>(null);
  const dockRef = useRef<HTMLElement>(null);
  const composerDraftRef = useRef('');
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const lastResizeWidthRef = useRef(assistantSidebarWidth);
  const prevStreamingRef = useRef(isStreaming);
  const streamingTurnIdRef = useRef<string | null>(activeTurnId);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleDraftChange = useCallback((nextDraft: string) => {
    composerDraftRef.current = nextDraft;
  }, []);

  useEffect(() => {
    if (!isResizing) {
      lastResizeWidthRef.current = assistantSidebarWidth;
    }
  }, [assistantSidebarWidth, isResizing]);

  useEffect(() => {
    if (!isDocked) {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      if (dockRef.current) {
        dockRef.current.style.width = '';
      }
    }
  }, [isDocked]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (assistantOpen) {
      setPanelMounted(true);
      if (useAgentStore.getState().providers.length === 0) {
        void useAgentStore.getState().refreshProviders();
      }
      return;
    }
    if (!panelMounted || isStreaming || hasAnyPendingPermissions) {
      return;
    }
    const timer = setTimeout(() => {
      setPanelMounted(false);
    }, PANEL_CLOSE_UNMOUNT_MS);
    return () => clearTimeout(timer);
  }, [assistantOpen, panelMounted, isStreaming, hasAnyPendingPermissions]);

  // Keep active document chip synced when switching documents or closing the last tab
  useEffect(() => {
    const { contextChips, removeContextChip, addContextChip } =
      useAgentStore.getState();
    if (!activeFilePath) {
      for (const chip of contextChips) {
        if (chip.kind === 'active_doc') {
          removeContextChip(chip.id);
        }
      }
      return;
    }
    const hasActiveChip = contextChips.some(
      (c) => c.kind === 'active_doc' && c.path === activeFilePath
    );
    if (!hasActiveChip) {
      for (const chip of contextChips) {
        if (chip.kind === 'active_doc') {
          removeContextChip(chip.id);
        }
      }
      addContextChip({
        id: `active_doc:${activeFilePath}`,
        kind: 'active_doc',
        path: activeFilePath,
      });
    }
  }, [activeFilePath]);

  // Dismiss toast when opening panel or switching conversations
  useEffect(() => {
    if (assistantOpen) {
      setToastVisible(false);
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    }
  }, [assistantOpen]);

  const prevConversationIdRef = useRef(activeConversationId);
  useEffect(() => {
    if (prevConversationIdRef.current !== activeConversationId) {
      prevConversationIdRef.current = activeConversationId;
      setToastVisible(false);
      setToastTurnId(null);
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    }
  }, [activeConversationId]);

  // Track active streaming turn ID
  useEffect(() => {
    if (activeTurnId) {
      streamingTurnIdRef.current = activeTurnId;
    }
  }, [activeTurnId]);

  // Detect turn completion (isStreaming true -> false) while collapsed in orb state
  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = isStreaming;

    if (isStreaming) {
      setToastVisible(false);
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      return;
    }

    if (wasStreaming && !isStreaming) {
      const trackedTurnId = streamingTurnIdRef.current;
      streamingTurnIdRef.current = null;

      if (assistantOpen) {
        return;
      }

      const state = useAgentStore.getState();
      const currentMessages = state.messages;
      if (currentMessages.length === 0) return;

      let finishedMsg: AgentMessage | null = null;
      if (trackedTurnId) {
        for (let i = currentMessages.length - 1; i >= 0; i--) {
          const m = currentMessages[i];
          if (m.role === 'assistant' && m.turnId === trackedTurnId) {
            finishedMsg = m;
            break;
          }
        }
      } else {
        for (let i = currentMessages.length - 1; i >= 0; i--) {
          const m = currentMessages[i];
          if (m.role === 'assistant' && m.turnId) {
            finishedMsg = m;
            break;
          }
        }
      }
      if (!finishedMsg || finishedMsg.turnStatus !== 'complete') {
        return;
      }
      if (finishedMsg.surface === 'capsule') {
        return;
      }
      const finishedTurnId = finishedMsg.turnId ?? trackedTurnId ?? null;
      if (
        finishedTurnId &&
        state.capsuleOpen &&
        state.capsuleActiveTurnId === finishedTurnId
      ) {
        return;
      }
      if (finishedTurnId) {
        setToastTurnId(finishedTurnId);
        setToastVisible(true);
        if (toastTimerRef.current) {
          clearTimeout(toastTimerRef.current);
        }
        toastTimerRef.current = setTimeout(() => {
          setToastVisible(false);
          toastTimerRef.current = null;
        }, 8000);
      }
    }
  }, [isStreaming, assistantOpen]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Safe outside-click collapse on capture-phase document pointerdown (floating mode only)
  useEffect(() => {
    if (!assistantOpen || assistantLayout !== 'floating') return;
    const handleDocumentPointerDown = (event: PointerEvent) => {
      if (document.documentElement.dataset.spotlightActive === 'dragging') {
        return;
      }
      const targetEl =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      if (!targetEl) return;
      if (panelHandleRef.current?.containsTarget(targetEl)) return;
      if (targetEl.closest(OUTSIDE_CLICK_IGNORE_SELECTOR)) return;
      if (panelHandleRef.current?.dismissOverlays()) return;
      closeAssistant();
    };
    document.addEventListener('pointerdown', handleDocumentPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handleDocumentPointerDown, true);
    };
  }, [assistantOpen, assistantLayout, closeAssistant]);

  // Window-level Escape dismissal: close child menus first; in floating mode also collapse tray
  useEffect(() => {
    if (!assistantOpen) return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isComposingKeyboardEvent(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (document.querySelector(BLOCKING_OVERLAY_SELECTOR)) {
        return;
      }
      const dialogs = document.querySelectorAll(
        '[role="dialog"], [role="alertdialog"]'
      );
      for (const el of dialogs) {
        if (!panelHandleRef.current?.containsTarget(el)) {
          return;
        }
      }
      if (panelHandleRef.current?.dismissOverlays()) {
        e.preventDefault();
        return;
      }
      if (assistantLayout === 'sidebar') {
        return;
      }
      e.preventDefault();
      closeAssistant();
    };
    window.addEventListener('keydown', handleWindowKeyDown);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown);
    };
  }, [assistantOpen, assistantLayout, closeAssistant]);

  const handleResizerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      resizeCleanupRef.current?.();

      const resizerEl = e.currentTarget;
      const pointerId = e.pointerId;
      if (typeof resizerEl.setPointerCapture === 'function') {
        try {
          resizerEl.setPointerCapture(pointerId);
        } catch {
          // Ignore synthetic pointer events without active capture support.
        }
      }

      const shellEl = dockRef.current?.closest<HTMLElement>('.beread-shell') ?? null;
      const leftOccupiedWidth = readLeftSidebarOccupiedWidth(shellEl);

      lastResizeWidthRef.current = clampDockedWidthForViewport(
        assistantSidebarWidth,
        leftOccupiedWidth
      );
      setIsResizing(true);
      document.body.classList.add('is-resizing-ai');

      let rafId: number | null = null;
      let finished = false;

      const applyPendingWidth = () => {
        rafId = null;
        const nextWidthPx = `${lastResizeWidthRef.current}px`;
        if (dockRef.current) {
          dockRef.current.style.width = nextWidthPx;
        }
        shellEl?.style.setProperty('--ai-dock-w', nextWidthPx);
      };

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (!Number.isFinite(moveEvent.clientX)) return;
        lastResizeWidthRef.current = clampDockedWidthForViewport(
          window.innerWidth - moveEvent.clientX,
          leftOccupiedWidth
        );
        if (rafId === null) {
          rafId = window.requestAnimationFrame(applyPendingWidth);
        }
      };

      const teardownDrag = (commit: boolean): void => {
        if (finished) return;
        finished = true;
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', finishDrag);
        window.removeEventListener('pointercancel', finishDrag);
        window.removeEventListener('blur', finishDrag);
        resizeCleanupRef.current = null;
        document.body.classList.remove('is-resizing-ai');
        setIsResizing(false);
        if (typeof resizerEl.releasePointerCapture === 'function') {
          try {
            if (resizerEl.hasPointerCapture?.(pointerId)) {
              resizerEl.releasePointerCapture(pointerId);
            }
          } catch {
            // Ignore release errors.
          }
        }
        if (commit) {
          const finalWidth = lastResizeWidthRef.current;
          const finalWidthPx = `${finalWidth}px`;
          if (dockRef.current && dockRef.current.style.width !== finalWidthPx) {
            dockRef.current.style.width = finalWidthPx;
          }
          shellEl?.style.setProperty('--ai-dock-w', finalWidthPx);
          setAssistantSidebarWidth(finalWidth);
        } else {
          shellEl?.style.setProperty('--ai-dock-w', `${assistantSidebarWidth}px`);
        }
      };

      const finishDrag = (): void => {
        teardownDrag(true);
      };

      resizeCleanupRef.current = () => {
        teardownDrag(false);
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', finishDrag);
      window.addEventListener('pointercancel', finishDrag);
      window.addEventListener('blur', finishDrag);
    },
    [assistantSidebarWidth, setAssistantSidebarWidth]
  );

  const handleResizerDoubleClick = useCallback(() => {
    const shellEl = dockRef.current?.closest<HTMLElement>('.beread-shell') ?? null;
    const resetWidth = clampDockedWidthForViewport(
      ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
      readLeftSidebarOccupiedWidth(shellEl)
    );
    const resetWidthPx = `${resetWidth}px`;
    if (dockRef.current) {
      dockRef.current.style.width = resetWidthPx;
    }
    shellEl?.style.setProperty('--ai-dock-w', resetWidthPx);
    setAssistantSidebarWidth(resetWidth);
  }, [setAssistantSidebarWidth]);

  const toastDiffCount = useMemo(() => {
    if (!toastTurnDiffs) return 0;
    return toastTurnDiffs.reduce((sum, fd) => sum + fd.diffs.length, 0);
  }, [toastTurnDiffs]);

  const showToast = toastVisible && !assistantOpen;
  const toastCanRevert = useAgentStore((s) => {
    if (!showToast || !toastTurnId) return false;
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i];
      if (m.role === 'assistant' && m.turnId === toastTurnId) {
        return Boolean(m.canRevert);
      }
    }
    return false;
  });

  const orbStreaming = isStreaming && !assistantOpen;
  const hasPendingPermissions = pendingPermissionsCount > 0;
  const orbPendingTitle = hasPendingPermissions
    ? t('{count} 项权限待确认', '{count} permission(s) pending', {
        count: pendingPermissionsCount,
      })
    : undefined;
  const orbAriaLabel = hasPendingPermissions
    ? formatShortcutTooltip(
        t('问 AI（{count} 项待确认）', 'Ask AI ({count} pending)', {
          count: pendingPermissionsCount,
        }),
        toggleAiBinding
      )
    : formatShortcutTooltip(t('问 AI', 'Ask AI'), toggleAiBinding);

  const dismissToast = () => {
    setToastVisible(false);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  };

  return (
    <aside
      ref={dockRef}
      className={
        isDocked
          ? `beread-assistant-dock${isResizing ? ' is-resizing' : ''}`
          : 'beread-assistant-layer beread-assistant-root'
      }
      style={isDocked ? { width: `${assistantSidebarWidth}px` } : undefined}
      data-tauri-drag-region={isDocked ? '' : undefined}
      role={isDocked ? undefined : 'presentation'}
      aria-label={isDocked ? t('AI 助手侧边栏', 'AI Assistant sidebar') : undefined}
    >
      {isDocked && (
        <div
          className="beread-ai-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('调整 AI 侧边栏宽度', 'Resize AI sidebar')}
          aria-valuemin={ASSISTANT_SIDEBAR_WIDTH_MIN}
          aria-valuemax={ASSISTANT_SIDEBAR_WIDTH_MAX}
          aria-valuenow={assistantSidebarWidth}
          title={t(
            '拖拽调整 AI 侧边栏宽度（双击还原默认宽度）',
            'Drag to resize AI sidebar (double-click to reset)'
          )}
          onPointerDown={handleResizerPointerDown}
          onDoubleClick={handleResizerDoubleClick}
        />
      )}

      {/* Collapsed Orb + Left Slide-Out Completion Toast */}
      {!isDocked && (
        <div className="beread-orb-wrap">
          <div
            className={`beread-orb-toast${toastVisible && !assistantOpen ? ' is-visible' : ''}`}
            role="status"
            aria-live="polite"
          >
            <span className="beread-orb-toast-dot" aria-hidden="true" />
            <span>
              {toastDiffCount > 0
                ? t('改了 {count} 处', '{count} edit(s)', { count: toastDiffCount })
                : t('已完成', 'Done')}
            </span>
            <span className="beread-orb-toast-sep">·</span>
            <button
              type="button"
              className="beread-orb-toast-link"
              onClick={() => {
                dismissToast();
                openAssistant();
              }}
            >
              {t('查看', 'View')}
            </button>
            {(toastDiffCount > 0 || toastCanRevert) && toastTurnId && (
              <>
                <span className="beread-orb-toast-sep">·</span>
                <button
                  type="button"
                  className="beread-orb-toast-link is-muted"
                  onClick={() => {
                    const tid = toastTurnId;
                    dismissToast();
                    void revertTurn(tid);
                  }}
                >
                  {t('撤销', 'Undo')}
                </button>
              </>
            )}
          </div>

          <button
            type="button"
            className={`beread-orb-btn${assistantOpen ? ' is-concealed' : ''}${hasPendingPermissions ? ' has-pending-permission' : ''}`}
            aria-label={orbAriaLabel}
            title={orbPendingTitle}
            aria-expanded={assistantOpen}
            onClick={() => openAssistant()}
          >
            <SparklesAiIcon size={20} className="beread-orb-icon" />
            {hasPendingPermissions ? (
              <span className="beread-orb-pending-badge" aria-hidden="true">
                {pendingPermissionsCount}
              </span>
            ) : orbStreaming ? (
              <span className="beread-orb-stream-dot" aria-hidden="true" />
            ) : null}
            <span className="beread-orb-tooltip">
              {hasPendingPermissions ? (
                orbPendingTitle
              ) : orbStreaming ? (
                t('AI 思考中…', 'AI is thinking…')
              ) : (
                <>
                  {t('问 AI', 'Ask AI')}
                  {toggleAiDisplay && <kbd>{toggleAiDisplay}</kbd>}
                </>
              )}
            </span>
          </button>
        </div>
      )}

      {/* Lazy-mounted Panel (unmounted after close transition when idle; draft preserved in ref) */}
      {shouldMountPanel && (
        <LazyAiAssistantPanel
          ref={panelHandleRef}
          assistantOpen={assistantOpen}
          layout={assistantLayout}
          initialDraft={composerDraftRef.current}
          onDraftChange={handleDraftChange}
          onOpenAiSettings={onOpenAiSettings}
        />
      )}
    </aside>
  );
};

export default AiAssistant;
