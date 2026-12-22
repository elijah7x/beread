import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentPermissionMode,
  AgentProviderInfo,
  ContextChip,
  FileBlockDiffs,
  UnifiedAgentEvent,
} from '../types';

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

vi.mock('../services/bridge', () => ({
  isTauriRuntime: vi.fn(),
  detectAgents: vi.fn(),
  sendAgentTurn: vi.fn(),
  cancelAgentTurn: vi.fn(),
  respondAgentPermission: vi.fn(),
  stopAgentSession: vi.fn(),
  invalidateCachedAgentSessions: vi.fn(),
  captureTurnSnapshot: vi.fn(),
  revertTurnSnapshot: vi.fn(),
  computeTurnDiffs: vi.fn(),
  rejectBlockDiff: vi.fn(),
  acceptBlockDiff: vi.fn(),
  acceptAllBlockDiffs: vi.fn(),
  listenTurnDiffs: vi.fn(),
  loadVaultChatSessions: vi.fn(),
  saveVaultChatSession: vi.fn(),
  saveVaultChatSessions: vi.fn(),
  clearChatHistoryStorage: vi.fn(),
  pruneVaultSnapshots: vi.fn(),
  openVault: vi.fn(),
  inspectVaults: vi.fn(),
  listVaultTree: vi.fn(),
  watchVault: vi.fn(),
  readDocument: vi.fn(),
  writeDocumentAtomic: vi.fn(),
  patchDocumentBytes: vi.fn(),
  createVaultFile: vi.fn(),
  createVaultFolder: vi.fn(),
  renameVaultEntry: vi.fn(),
  duplicateVaultFile: vi.fn(),
  deleteVaultEntry: vi.fn(),
  revealInFinder: vi.fn(),
  downloadIcloudFile: vi.fn(),
  saveUnsavedBackup: vi.fn(),
  readVaultBinaryBase64: vi.fn(),
  exportHtmlDocument: vi.fn(),
  printCurrentWindow: vi.fn(),
  gitStatus: vi.fn(),
  gitSync: vi.fn(),
  pickVaultFolder: vi.fn(),
}));

import * as bridge from '../services/bridge';
import {
  AGENT_PREFS_STORAGE_KEY,
  ALL_PROVIDER_IDS,
  ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
  DEFAULT_AGENT_PERMISSION_MODE,
  DEFAULT_ASSISTANT_LAYOUT,
  FALLBACK_PROVIDERS,
  buildConversationHandoff,
  clampAssistantSidebarWidth,
  formatAgentModelPillLabel,
  getModelsForProvider,
  matchesFilePath,
  resetPendingVaultPersistsForTests,
  supportsProviderFullAccess,
  toCanonicalProviderId,
  useAgentStore,
  type AssistantLayoutMode,
} from './agentStore';
import { useVaultStore } from './vaultStore';

const VAULT_ROOT = '/test-vault';
const FILE_A = `${VAULT_ROOT}/note.md`;
const FILE_SUB = `${VAULT_ROOT}/sub/note.md`;

const DEFAULT_PROVIDERS: AgentProviderInfo[] = [
  {
    id: 'claude',
    label: 'Claude Code (CLI)',
    available: true,
    capabilities: { supportsModelSwitch: true, supportsResume: true },
  },
  {
    id: 'codex',
    label: 'Codex (CLI)',
    available: true,
    capabilities: { supportsModelSwitch: true, supportsResume: true },
  },
  {
    id: 'agy',
    label: 'Agy (CLI)',
    available: true,
    capabilities: { supportsModelSwitch: true, supportsResume: true },
  },
  {
    id: 'pi',
    label: 'pi (CLI)',
    available: true,
    capabilities: { supportsModelSwitch: true, supportsResume: true },
  },
  {
    id: 'dsh',
    label: 'DSH (CLI)',
    available: true,
    capabilities: { supportsModelSwitch: true, supportsResume: true },
  },
  {
    id: 'tivano',
    label: 'Tivano',
    available: true,
    capabilities: {
      supportsModelSwitch: true,
      supportsResume: true,
      supportsFullAccess: true,
      supportsSystemPrompt: true,
    },
    models: [
      { id: 'claude/sonnet', label: 'Sonnet', isDefault: true },
      { id: 'antigravity/gemini-4-neon', label: 'Gemini 4 Neon', isDefault: false },
    ],
  },
];

function resetStores(): void {
  resetPendingVaultPersistsForTests();
  useVaultStore.setState({
    vaultPath: VAULT_ROOT,
    vaultName: 'test-vault',
    tree: [
      { name: 'note.md', path: FILE_A, isDir: false, isMarkdown: true },
      {
        name: 'sub',
        path: `${VAULT_ROOT}/sub`,
        isDir: true,
        children: [
          { name: 'note.md', path: FILE_SUB, isDir: false, isMarkdown: true },
        ],
      },
    ],
    openTabs: [FILE_A, FILE_SUB],
    pinnedTabs: [],
    tabDocs: {
      [FILE_A]: {
        path: FILE_A,
        content: '# Root note',
        savedContent: '# Root note',
        lastDiskContent: '# Root note',
        sha256: 'sha-a',
        isDirty: false,
        externalConflict: null,
        undoStack: [],
        redoStack: [],
        loaded: true,
      },
      [FILE_SUB]: {
        path: FILE_SUB,
        content: '# Sub note',
        savedContent: '# Sub note',
        lastDiskContent: '# Sub note',
        sha256: 'sha-sub',
        isDirty: false,
        externalConflict: null,
        undoStack: [],
        redoStack: [],
        loaded: true,
      },
    },
    activePath: FILE_A,
    content: '# Root note',
    savedContent: '# Root note',
    lastDiskContent: '# Root note',
    sha256: 'sha-a',
    isDirty: false,
    externalConflict: null,
    undoStack: [],
    redoStack: [],
    statusMessage: null,
  });

  useAgentStore.setState({
    assistantOpen: false,
    defaultAssistantLayout: DEFAULT_ASSISTANT_LAYOUT,
    assistantLayout: DEFAULT_ASSISTANT_LAYOUT,
    assistantSidebarWidth: ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
    capsuleOpen: false,
    capsuleActiveTurnId: null,
    providers: DEFAULT_PROVIDERS,
    activeProvider: 'claude',
    modelByProvider: { claude: 'sonnet', dsh: null, tivano: 'claude/sonnet' },
    permissionMode: DEFAULT_AGENT_PERMISSION_MODE,
    sessionIdByProvider: {},
    activeConversationId: null,
    conversations: [],
    loadedVaultPath: VAULT_ROOT,
    pendingHandoffReason: null,
    messages: [],
    activeTurnId: null,
    isStreaming: false,
    contextChips: [
      { id: `active_doc:${FILE_A}`, kind: 'active_doc', path: FILE_A },
    ],
    turnDiffsByTurnId: {},
    pendingPermissions: [],
    lastError: null,
  });
}

describe('agentStore dual-surface, lifecycle, handoff, and diff/revert safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(true);
    vi.mocked(bridge.captureTurnSnapshot).mockResolvedValue(undefined);
    vi.mocked(bridge.saveVaultChatSession).mockResolvedValue(undefined);
    vi.mocked(bridge.saveVaultChatSessions).mockResolvedValue(undefined);
    vi.mocked(bridge.loadVaultChatSessions).mockResolvedValue({
      version: 1,
      vaultPath: VAULT_ROOT,
      activeSessionId: null,
      sessions: [],
    });
    vi.mocked(bridge.stopAgentSession).mockResolvedValue(undefined);
    vi.mocked(bridge.cancelAgentTurn).mockResolvedValue(undefined);
    vi.mocked(bridge.acceptBlockDiff).mockResolvedValue(undefined);
    vi.mocked(bridge.acceptAllBlockDiffs).mockResolvedValue(undefined);
    vi.mocked(bridge.rejectBlockDiff).mockResolvedValue(undefined);
    vi.mocked(bridge.revertTurnSnapshot).mockResolvedValue({
      turnId: 'turn-1',
      revertedPaths: [],
    });
    vi.mocked(bridge.readDocument).mockImplementation(async (p: string) => ({
      path: p,
      content: p === FILE_A ? '# Root note' : '# Sub note',
      sha256: p === FILE_A ? 'sha-a-reloaded' : 'sha-sub-reloaded',
    }));
    vi.mocked(bridge.writeDocumentAtomic).mockImplementation(
      async (p: string) => ({ path: p, sha256: 'sha-written' })
    );
    vi.mocked(bridge.listVaultTree).mockResolvedValue([]);
    vi.mocked(bridge.pruneVaultSnapshots).mockResolvedValue({
      dirPath: '',
      totalBytes: 0,
      cleanableBytes: 0,
      fileCount: 0,
      cleanableCount: 0,
    });
    resetStores();
  });

  it('enforces mutual exclusion between assistantOpen and capsuleOpen across all actions and permission_request', async () => {
    useAgentStore.getState().setCapsuleOpen(true);
    expect(useAgentStore.getState().capsuleOpen).toBe(true);
    expect(useAgentStore.getState().assistantOpen).toBe(false);

    useAgentStore.getState().openAssistant();
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(useAgentStore.getState().capsuleOpen).toBe(false);

    useAgentStore.getState().setCapsuleOpen(true);
    expect(useAgentStore.getState().capsuleOpen).toBe(true);
    expect(useAgentStore.getState().assistantOpen).toBe(false);

    useAgentStore.getState().toggleAssistant();
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(useAgentStore.getState().capsuleOpen).toBe(false);

    useAgentStore.getState().setCapsuleOpen(true);
    useAgentStore.getState().setAssistantOpen(true);
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(useAgentStore.getState().capsuleOpen).toBe(false);

    // Closing capsule clears capsuleActiveTurnId
    useAgentStore.setState({
      capsuleOpen: true,
      assistantOpen: false,
      capsuleActiveTurnId: 'turn-xyz',
    });
    useAgentStore.getState().setCapsuleOpen(false);
    expect(useAgentStore.getState().capsuleOpen).toBe(false);
    expect(useAgentStore.getState().capsuleActiveTurnId).toBeNull();

    // permission_request closes capsule and opens sidebar
    useAgentStore.getState().setCapsuleOpen(true);
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({
        type: 'permission_request',
        turnId: req.turnId,
        requestId: 'perm-1',
        action: 'write',
        target: FILE_A,
        detail: 'Edit note.md',
      });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-1';
    });

    await useAgentStore.getState().sendPrompt('Edit file', { surface: 'capsule' });
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(useAgentStore.getState().capsuleOpen).toBe(false);
  });

  it('reopens a sidebar closed mid-turn for a pending permission without changing the saved preference', async () => {
    useAgentStore.getState().openAssistant();
    const states: ReturnType<typeof useAgentStore.getState>[] = [];
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      useAgentStore.getState().closeAssistant();
      states.push(useAgentStore.getState());
      onEvent({
        type: 'permission_request',
        turnId: req.turnId,
        requestId: 'perm-collapsed',
        action: 'write',
        target: FILE_A,
        detail: 'Edit while collapsed',
      });
      states.push(useAgentStore.getState());
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-2';
    });
    await useAgentStore.getState().sendPrompt('Edit note', { surface: 'sidebar' });
    expect(states[0]).toMatchObject({ isStreaming: true, assistantOpen: false });
    expect(states[1]).toMatchObject({
      assistantOpen: true,
      capsuleOpen: false,
      pendingPermissions: [{ requestId: 'perm-collapsed', status: 'pending' }],
    });
    expect(JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}').assistantOpen).toBe(false);
  });

  it('synchronously binds capsuleActiveTurnId on capsule sendPrompt, clears on sidebar sendPrompt, and aborts cleanly if pre-AI flush fails', async () => {
    let capturedSurface: string | undefined;
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      capturedSurface = req.surface;
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Done' });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-cap';
    });

    const p = useAgentStore
      .getState()
      .sendPrompt('Summarize', { surface: 'capsule' });
    // Synchronously set before awaiting
    const syncTurnId = useAgentStore.getState().capsuleActiveTurnId;
    expect(syncTurnId).toBeTruthy();
    expect(useAgentStore.getState().isStreaming).toBe(true);

    const returnedTurnId = await p;
    expect(returnedTurnId).toBe(syncTurnId);
    expect(capturedSurface).toBe('capsule');
    expect(useAgentStore.getState().messages.at(-1)?.surface).toBe('capsule');

    // Sending from sidebar clears capsuleActiveTurnId
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Sidebar reply' });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-cap';
    });
    const sidebarTurn = await useAgentStore
      .getState()
      .sendPrompt('Next question', { surface: 'sidebar' });
    expect(sidebarTurn).toBeTruthy();
    expect(useAgentStore.getState().capsuleActiveTurnId).toBeNull();

    // Failing pre-AI flush aborts turn cleanly without calling sendAgentTurn
    useVaultStore.getState().updateContentFromEditor('# Root note\nUnsaved edit');
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('Disk write failed')
    );
    const prevMsgCount = useAgentStore.getState().messages.length;
    vi.mocked(bridge.sendAgentTurn).mockClear();

    const aborted = await useAgentStore
      .getState()
      .sendPrompt('Should abort', { surface: 'capsule' });
    expect(aborted).toBeNull();
    expect(bridge.sendAgentTurn).not.toHaveBeenCalled();
    expect(useAgentStore.getState().isStreaming).toBe(false);
    expect(useAgentStore.getState().activeTurnId).toBeNull();
    expect(useAgentStore.getState().capsuleActiveTurnId).toBeNull();
    expect(useAgentStore.getState().messages).toHaveLength(prevMsgCount);
    expect(useAgentStore.getState().lastError?.message).toContain(
      'Disk write failed'
    );
  });

  it('enforces strict turn lifecycle: filters wrong turnId, preserves tool summary, handles turn_diffs, sets empty vs complete, and handles CANCELLED', async () => {
    // 1. Mismatched turnId ignored, tool_call_end summary preserved, turn_diffs populated before turn_complete, empty vs complete
    const diffPayload: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'blk-1',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 11,
            newStartByte: 0,
            newEndByte: 14,
            oldText: '# Root note',
            newText: '# Updated note',
          },
        ],
      },
    ];

    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({ type: 'text_delta', turnId: 'other-turn', text: 'NOPE' });
      onEvent({
        type: 'tool_call_start',
        turnId: req.turnId,
        callId: 'c-1',
        toolName: 'Edit',
        inputPreview: FILE_A,
      });
      onEvent({
        type: 'tool_call_end',
        turnId: req.turnId,
        callId: 'c-1',
        ok: true,
        summary: 'Updated heading',
      });
      onEvent({
        type: 'permission_request',
        turnId: req.turnId,
        requestId: 'p-1',
        action: 'write',
        target: FILE_A,
        detail: 'write',
      });
      onEvent({
        type: 'turn_diffs',
        turnId: req.turnId,
        vaultRoot: VAULT_ROOT,
        diffs: diffPayload,
      });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      // Post-termination event must be ignored
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'LATE' });
      return 'sess-1';
    });

    const tid1 = await useAgentStore.getState().sendPrompt('Update heading');
    expect(tid1).toBeTruthy();
    const msg1 = useAgentStore.getState().messages.at(-1)!;
    expect(msg1.displayContent).toBe('');
    expect(msg1.toolCalls?.[0]?.summary).toBe('Updated heading');
    expect(msg1.turnStatus).toBe('complete'); // diffs present => complete, not empty
    expect(msg1.canRevert).toBe(true);
    expect(useAgentStore.getState().turnDiffsByTurnId[tid1!]).toEqual(diffPayload);
    expect(useAgentStore.getState().pendingPermissions).toEqual([]);

    // 2. Empty turn_complete (no text, no touchedPaths, no diffs) => turnStatus: 'empty'
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-1';
    });
    await useAgentStore.getState().sendPrompt('Say nothing');
    expect(useAgentStore.getState().messages.at(-1)?.turnStatus).toBe('empty');

    // 3. turn_error with code 'CANCELLED' => turnStatus: 'cancelled', no displayContent pollution, no lastError
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Partial' });
      onEvent({
        type: 'permission_request',
        turnId: req.turnId,
        requestId: 'p-cancel',
        action: 'write',
        target: FILE_A,
        detail: 'write',
      });
      onEvent({
        type: 'turn_error',
        turnId: req.turnId,
        code: 'CANCELLED',
        message: 'User cancelled',
        recoverable: true,
      });
      return 'sess-1';
    });
    await useAgentStore.getState().sendPrompt('Will cancel');
    const cancelledMsg = useAgentStore.getState().messages.at(-1)!;
    expect(cancelledMsg.turnStatus).toBe('cancelled');
    expect(cancelledMsg.displayContent).toBe('Partial');
    expect(useAgentStore.getState().lastError).toBeNull();
    expect(useAgentStore.getState().pendingPermissions).toEqual([]);
  });

  it('keeps streaming after startup resolves and accepts later terminal events', async () => {
    let emitEvent!: (ev: UnifiedAgentEvent) => void;
    let startedTurnId = '';
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      startedTurnId = req.turnId;
      emitEvent = onEvent;
      return 'sess-1';
    });

    const turnId = await useAgentStore.getState().sendPrompt('Stream after startup');
    expect(turnId).toBe(startedTurnId);
    expect(useAgentStore.getState().isStreaming).toBe(true);
    expect(useAgentStore.getState().activeTurnId).toBe(startedTurnId);
    expect(useAgentStore.getState().messages.at(-1)?.turnStatus).toBe('streaming');

    emitEvent({
      type: 'text_delta',
      turnId: startedTurnId,
      text: 'Reply received after startup',
    });
    emitEvent({ type: 'turn_complete', turnId: startedTurnId });

    expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe(
      'Reply received after startup'
    );
    expect(useAgentStore.getState().messages.at(-1)?.turnStatus).toBe('complete');
    expect(useAgentStore.getState().isStreaming).toBe(false);
    expect(useAgentStore.getState().activeTurnId).toBeNull();
  });

  it('formats CommandError startup failures with their code and message without duplicating English error text in displayContent', async () => {
    const message = 'Another AI turn is already running in this vault';
    useAgentStore.setState({
      sessionIdByProvider: { claude: 'sess-stale' },
    });
    vi.mocked(bridge.sendAgentTurn).mockRejectedValueOnce({
      code: 'TURN_IN_PROGRESS',
      message,
    });

    const turnId = await useAgentStore.getState().sendPrompt('Retry while running');

    const state = useAgentStore.getState();
    expect(state.lastError?.message).toBe(`[TURN_IN_PROGRESS] ${message}`);
    expect(state.lastError?.message).not.toContain('[object Object]');
    expect(state.lastError?.turnId).toBe(turnId);
    expect(state.lastError?.retryPrompt).toBe('Retry while running');
    expect(state.messages.at(-1)?.displayContent).toBe('');
    expect(state.messages.at(-1)?.turnStatus).toBe('error');
    expect(state.sessionIdByProvider.claude).toBeUndefined();
    expect(bridge.invalidateCachedAgentSessions).toHaveBeenCalled();
    expect(state.isStreaming).toBe(false);
    expect(state.activeTurnId).toBeNull();
  });

  it('does not overwrite terminal state when startup rejects after completion', async () => {
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({
        type: 'text_delta',
        turnId: req.turnId,
        text: 'Completed reply',
      });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      throw { code: 'LATE_STARTUP_REJECT', message: 'Must not replace completion' };
    });

    await useAgentStore.getState().sendPrompt('Complete before rejection');

    const state = useAgentStore.getState();
    expect(state.messages.at(-1)?.displayContent).toBe('Completed reply');
    expect(state.messages.at(-1)?.turnStatus).toBe('complete');
    expect(state.lastError).toBeNull();
    expect(state.isStreaming).toBe(false);
    expect(state.activeTurnId).toBeNull();
  });

  it('cancelActiveTurn finalizes running tool calls, sets turnStatus cancelled, and clears pending permissions', async () => {
    let resolveTurn!: (sid: string) => void;
    let emitEvent!: (ev: UnifiedAgentEvent) => void;
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce((req, onEvent) => {
      emitEvent = onEvent;
      onEvent({
        type: 'tool_call_start',
        turnId: req.turnId,
        callId: 'call-running',
        toolName: 'Read',
        inputPreview: FILE_A,
      });
      onEvent({
        type: 'permission_request',
        turnId: req.turnId,
        requestId: 'perm-running',
        action: 'write',
        target: FILE_A,
        detail: 'edit',
      });
      return new Promise<string>((resolve) => {
        resolveTurn = resolve;
      });
    });

    const turnPromise = useAgentStore.getState().sendPrompt('Long task');
    await Promise.resolve();
    await Promise.resolve();
    const activeTurnId = useAgentStore.getState().activeTurnId!;
    expect(activeTurnId).toBeTruthy();

    await useAgentStore.getState().cancelActiveTurn();

    const msg = useAgentStore.getState().messages.at(-1)!;
    expect(useAgentStore.getState().isStreaming).toBe(false);
    expect(useAgentStore.getState().activeTurnId).toBeNull();
    expect(useAgentStore.getState().pendingPermissions).toEqual([]);
    expect(msg.turnStatus).toBe('cancelled');
    expect(msg.toolCalls?.[0]).toEqual({
      callId: 'call-running',
      toolName: 'Read',
      inputPreview: FILE_A,
      done: true,
      ok: false,
      summary: '已停止',
    });

    // Late event after cancellation must be ignored
    emitEvent({ type: 'text_delta', turnId: activeTurnId, text: 'STALE' });
    resolveTurn('sess-1');
    await turnPromise;
    expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe('');
  });

  it('blocks provider/model/conversation actions while streaming, invalidates sessions on switch, clears transient chips, and includes tool-only turns in handoff', async () => {
    const selectionChip: ContextChip = {
      id: 'selection:1',
      kind: 'selection',
      path: FILE_A,
      startLine: 1,
      endLine: 2,
      excerpt: 'hello',
    };
    useAgentStore.setState({
      isStreaming: true,
      activeProvider: 'claude',
      activeConversationId: 'conv-1',
      sessionIdByProvider: { claude: 'sess-live' },
      contextChips: [
        { id: `active_doc:${FILE_A}`, kind: 'active_doc', path: FILE_A },
        selectionChip,
      ],
      conversations: [
        {
          id: 'conv-1',
          title: 'Conv 1',
          createdAt: 1,
          updatedAt: 1,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: { claude: 'ext-1', dsh: 'ext-dsh' },
          associatedDocs: [FILE_A],
          messages: [
            { id: 'u1', role: 'user', displayContent: 'Edit note' },
            {
              id: 'a1',
              role: 'assistant',
              displayContent: '',
              canRevert: true,
              toolCalls: [
                {
                  callId: 'tc1',
                  toolName: 'Edit',
                  inputPreview: FILE_A,
                  done: true,
                  ok: true,
                },
              ],
            },
          ],
        },
        {
          id: 'conv-2',
          title: 'Conv 2',
          createdAt: 2,
          updatedAt: 2,
          providerId: 'dsh',
          model: null,
          externalSessionIds: {},
          associatedDocs: [],
          messages: [],
        },
      ],
      messages: [
        { id: 'u1', role: 'user', displayContent: 'Edit note' },
        {
          id: 'a1',
          role: 'assistant',
          displayContent: '',
          canRevert: true,
          toolCalls: [
            {
              callId: 'tc1',
              toolName: 'Edit',
              inputPreview: FILE_A,
              done: true,
              ok: true,
            },
          ],
        },
      ],
    });

    // All blocked while streaming
    useAgentStore.getState().setActiveProvider('dsh');
    useAgentStore.getState().setActiveModel('opus');
    await useAgentStore.getState().startNewConversation();
    await useAgentStore.getState().switchConversation('conv-2');
    await useAgentStore.getState().deleteConversation('conv-1');

    expect(useAgentStore.getState().activeProvider).toBe('claude');
    expect(useAgentStore.getState().modelByProvider.claude).toBe('sonnet');
    expect(useAgentStore.getState().activeConversationId).toBe('conv-1');
    expect(useAgentStore.getState().conversations).toHaveLength(2);

    // Handoff includes tool-only assistant turn as '[已执行文档修改]'
    const handoff = buildConversationHandoff(useAgentStore.getState().messages, [
      FILE_A,
    ]);
    expect(handoff).toContain('User: Edit note');
    expect(handoff).toContain('Assistant: [已执行文档修改]');

    // Stop streaming -> switching model invalidates live session & cache
    useAgentStore.setState({ isStreaming: false });
    useAgentStore.getState().setActiveModel('opus');
    expect(bridge.stopAgentSession).toHaveBeenCalledWith('sess-live');
    expect(bridge.invalidateCachedAgentSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'claude',
        vaultPath: VAULT_ROOT,
        conversationKey: 'conv-1',
      })
    );
    expect(useAgentStore.getState().sessionIdByProvider.claude).toBeUndefined();

    // Switching conversation clears transient non-active_doc contextChips
    await useAgentStore.getState().switchConversation('conv-2');
    expect(useAgentStore.getState().activeConversationId).toBe('conv-2');
    expect(useAgentStore.getState().contextChips).toEqual([
      { id: `active_doc:${FILE_A}`, kind: 'active_doc', path: FILE_A },
    ]);

    // Adding transient chip then starting new conversation clears it
    useAgentStore.getState().addContextChip(selectionChip);
    await useAgentStore.getState().startNewConversation();
    expect(useAgentStore.getState().contextChips).toEqual([
      { id: `active_doc:${FILE_A}`, kind: 'active_doc', path: FILE_A },
    ]);
  });

  it('matchesFilePath normalizes vault-relative paths exactly without loose endsWith collisions', () => {
    expect(matchesFilePath(FILE_SUB, 'sub/note.md', 'note.md', VAULT_ROOT)).toBe(false);
    expect(matchesFilePath(FILE_A, 'note.md', FILE_SUB, VAULT_ROOT)).toBe(false);
    expect(matchesFilePath(FILE_SUB, 'sub/note.md', 'sub/note.md', VAULT_ROOT)).toBe(true);
    expect(matchesFilePath(FILE_SUB, 'sub/note.md', FILE_SUB, VAULT_ROOT)).toBe(true);
    expect(matchesFilePath(FILE_A, 'note.md', './note.md', VAULT_ROOT)).toBe(true);
    expect(matchesFilePath(FILE_A, 'note.md', '/other-vault/note.md', VAULT_ROOT)).toBe(false);
  });

  it('wires acceptBlock to bridge.acceptBlockDiff, passes expectedSha256 in rejectBlock, and handles revertTurn errors + multi-tab reloads', async () => {
    const turnDiffs: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'blk-a1',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 5,
            newStartByte: 0,
            newEndByte: 5,
            oldText: 'old-a',
            newText: 'new-a',
          },
        ],
      },
      {
        path: FILE_SUB,
        relPath: 'sub/note.md',
        diffs: [
          {
            blockId: 'blk-s1',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 5,
            newStartByte: 0,
            newEndByte: 5,
            oldText: 'old-s',
            newText: 'new-s',
          },
        ],
      },
    ];

    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-diff': turnDiffs },
      messages: [
        {
          id: 'a-diff',
          role: 'assistant',
          displayContent: 'Edited two files',
          turnId: 'turn-diff',
          canRevert: true,
        },
      ],
    });

    // acceptBlock calls bridge.acceptBlockDiff and only removes the exact matched file's block
    await useAgentStore.getState().acceptBlock('turn-diff', 'note.md', 0);
    expect(bridge.acceptBlockDiff).toHaveBeenCalledWith(
      VAULT_ROOT,
      'turn-diff',
      FILE_A,
      'blk-a1'
    );
    expect(useAgentStore.getState().turnDiffsByTurnId['turn-diff']).toHaveLength(1);
    expect(useAgentStore.getState().turnDiffsByTurnId['turn-diff']?.[0]?.path).toBe(
      FILE_SUB
    );

    // rejectBlock passes expectedSha256 for sub/note.md
    await useAgentStore.getState().rejectBlock('turn-diff', 'sub/note.md', 0);
    expect(bridge.rejectBlockDiff).toHaveBeenCalledWith(
      'turn-diff',
      'sub/note.md',
      0,
      'blk-s1',
      'sha-sub'
    );
    expect(useAgentStore.getState().turnDiffsByTurnId['turn-diff']).toBeUndefined();

    // revertTurn catches errors cleanly into lastError
    vi.mocked(bridge.revertTurnSnapshot).mockRejectedValueOnce(
      new Error('SNAPSHOT_NOT_FOUND')
    );
    await useAgentStore.getState().revertTurn('turn-diff');
    expect(useAgentStore.getState().lastError?.message).toBe('SNAPSHOT_NOT_FOUND');

    // revertTurn reloads active tab AND invalidates affected background tab
    vi.mocked(bridge.revertTurnSnapshot).mockResolvedValueOnce({
      turnId: 'turn-diff',
      revertedPaths: ['note.md', 'sub/note.md'],
    });
    vi.mocked(bridge.readDocument).mockClear();
    await useAgentStore.getState().revertTurn('turn-diff');

    expect(bridge.readDocument).toHaveBeenCalledWith(FILE_A);
    expect(useVaultStore.getState().tabDocs[FILE_SUB]?.loaded).toBe(false);
    expect(useAgentStore.getState().messages[0]?.reverted).toBe(true);
    expect(useAgentStore.getState().messages[0]?.canRevert).toBe(false);
  });

  it('skips handleExternalFileChange on read-only turns while still refreshing on file-modifying turns', async () => {
    const handleExternalSpy = vi
      .spyOn(useVaultStore.getState(), 'handleExternalFileChange')
      .mockResolvedValue(undefined);

    try {
      // 1. Read-only Q&A turn (including read-only file_touched) must NOT trigger handleExternalFileChange
      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
        onEvent({
          type: 'file_touched',
          turnId: req.turnId,
          path: FILE_A,
          kind: 'read',
        });
        onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Just answering your question.' });
        onEvent({ type: 'turn_complete', turnId: req.turnId });
        return 'sess-ro';
      });

      await useAgentStore.getState().sendPrompt('Explain this note');
      expect(handleExternalSpy).not.toHaveBeenCalled();

      // 2. File-modifying turn via file_touched(write) triggers handleExternalFileChange
      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
        onEvent({
          type: 'file_touched',
          turnId: req.turnId,
          path: FILE_SUB,
          kind: 'write',
        });
        onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Updated sub note.' });
        onEvent({ type: 'turn_complete', turnId: req.turnId });
        return 'sess-rw';
      });

      await useAgentStore.getState().sendPrompt('Edit sub note');
      expect(handleExternalSpy).toHaveBeenCalledTimes(1);
      expect(handleExternalSpy).toHaveBeenCalledWith(
        expect.arrayContaining([FILE_SUB, FILE_A])
      );

      // 3. File-modifying turn via turn_diffs triggers handleExternalFileChange
      handleExternalSpy.mockClear();
      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
        onEvent({
          type: 'turn_diffs',
          turnId: req.turnId,
          vaultRoot: VAULT_ROOT,
          diffs: [
            {
              path: FILE_A,
              relPath: 'note.md',
              diffs: [
                {
                  blockId: 'blk-1',
                  blockIndex: 0,
                  kind: 'modified',
                  blockType: 'markdown',
                  oldStartByte: 0,
                  oldEndByte: 5,
                  newStartByte: 0,
                  newEndByte: 6,
                  oldText: 'Hello',
                  newText: 'Edited',
                },
              ],
            },
          ],
        });
        onEvent({ type: 'turn_complete', turnId: req.turnId });
        return 'sess-diff';
      });

      await useAgentStore.getState().sendPrompt('Edit active note');
      expect(handleExternalSpy).toHaveBeenCalledTimes(1);
      expect(handleExternalSpy).toHaveBeenCalledWith(
        expect.arrayContaining([FILE_A])
      );
    } finally {
      handleExternalSpy.mockRestore();
    }
  });

  it('uses saveVaultChatSession for single-session updates and saveVaultChatSessions for deletions', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(bridge.saveVaultChatSession).mockClear();
      vi.mocked(bridge.saveVaultChatSessions).mockClear();

      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
        onEvent({
          type: 'external_session_bound',
          sessionId: 'sess-single',
          providerId: 'claude',
          externalSessionId: 'ext-single',
        });
        onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Hi' });
        onEvent({ type: 'turn_complete', turnId: req.turnId });
        return 'sess-single';
      });

      await useAgentStore.getState().sendPrompt('Single session update');
      await vi.advanceTimersByTimeAsync(400);

      const convId = useAgentStore.getState().activeConversationId!;
      expect(convId).toBeTruthy();
      expect(bridge.saveVaultChatSession).toHaveBeenCalled();
      expect(bridge.saveVaultChatSession).toHaveBeenLastCalledWith(
        VAULT_ROOT,
        expect.objectContaining({
          id: convId,
          externalSessionIds: expect.objectContaining({ claude: 'ext-single' }),
        }),
        convId
      );
      expect(bridge.saveVaultChatSessions).not.toHaveBeenCalled();

      // Deleting a conversation must persist via full saveVaultChatSessions
      vi.mocked(bridge.saveVaultChatSession).mockClear();
      vi.mocked(bridge.saveVaultChatSessions).mockClear();

      await useAgentStore.getState().deleteConversation(convId);
      await vi.advanceTimersByTimeAsync(400);

      expect(bridge.saveVaultChatSessions).toHaveBeenCalledTimes(1);
      expect(bridge.saveVaultChatSessions).toHaveBeenCalledWith(
        VAULT_ROOT,
        expect.objectContaining({
          vaultPath: VAULT_ROOT,
          activeSessionId: null,
          sessions: [],
        })
      );
      expect(bridge.saveVaultChatSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores dirty session markers when saveVaultChatSession fails and retries them merged on the next save', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(bridge.saveVaultChatSession).mockRejectedValue(
        new Error('Transient disk error')
      );
      vi.mocked(bridge.saveVaultChatSessions).mockClear();

      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
        onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Reply A' });
        onEvent({ type: 'turn_complete', turnId: req.turnId });
        return 'sess-a';
      });

      await useAgentStore.getState().sendPrompt('Prompt A');
      await vi.advanceTimersByTimeAsync(400);
      const convA = useAgentStore.getState().activeConversationId!;
      expect(convA).toBeTruthy();
      expect(bridge.saveVaultChatSession).toHaveBeenCalled();

      // Switch to a new conversation while disk is still failing for A, then recover disk
      await useAgentStore.getState().startNewConversation();
      await vi.advanceTimersByTimeAsync(400);

      // Disk recovers before Session B is created -> failed Session A marker must merge with B.
      vi.mocked(bridge.saveVaultChatSession).mockResolvedValue(undefined);
      vi.mocked(bridge.saveVaultChatSession).mockClear();
      vi.mocked(bridge.saveVaultChatSessions).mockClear();

      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
        onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Reply B' });
        onEvent({ type: 'turn_complete', turnId: req.turnId });
        return 'sess-b';
      });

      await useAgentStore.getState().sendPrompt('Prompt B');
      await vi.advanceTimersByTimeAsync(400);
      const convB = useAgentStore.getState().activeConversationId!;
      expect(convB).not.toBe(convA);

      // Merged persist must invoke saveVaultChatSessions including both A and B.
      expect(bridge.saveVaultChatSessions).toHaveBeenCalled();
      const lastFullCall = vi.mocked(bridge.saveVaultChatSessions).mock.calls.at(-1)!;
      const persistedIds = lastFullCall[1].sessions.map((s) => s.id);
      expect(persistedIds).toContain(convA);
      expect(persistedIds).toContain(convB);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves an active local turn and merges disk history when deferred loadVaultConversations finishes late', async () => {
    // Simulate cold startup before initial conversations finished loading.
    useAgentStore.setState({
      loadedVaultPath: null,
      conversations: [],
      activeConversationId: null,
      messages: [],
      activeTurnId: null,
      isStreaming: false,
    });

    let resolveDiskLoad!: (val: {
      version: number;
      vaultPath: string;
      activeSessionId: string | null;
      sessions: Array<{
        id: string;
        title: string;
        createdAt: number;
        updatedAt: number;
        providerId: 'claude';
        model: string | null;
        externalSessionIds: Record<string, string>;
        associatedDocs: string[];
        messages: [];
      }>;
    }) => void;
    vi.mocked(bridge.loadVaultChatSessions).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDiskLoad = resolve;
        })
    );

    const loadPromise = useAgentStore
      .getState()
      .loadVaultConversations(VAULT_ROOT, { preserveLocalIfActive: true });

    // User starts a live streaming turn while initial disk load is still in flight.
    let finishLiveTurn!: () => void;
    let capturedOnEvent!: (ev: UnifiedAgentEvent) => void;
    let capturedTurnId = '';
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce((req, onEvent) => {
      capturedOnEvent = onEvent;
      capturedTurnId = req.turnId;
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Live stream' });
      return new Promise<string>((resolve) => {
        finishLiveTurn = () => {
          capturedOnEvent({ type: 'turn_complete', turnId: capturedTurnId });
          resolve('sess-live');
        };
      });
    });

    const promptPromise = useAgentStore.getState().sendPrompt('Early user prompt');
    // Flush microtasks so sendPrompt enters streaming state (past flushDirtyBeforeAiTurn).
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const beforeResolve = useAgentStore.getState();
    expect(beforeResolve.isStreaming).toBe(true);
    expect(beforeResolve.activeTurnId).toBeTruthy();
    const liveConvId = beforeResolve.activeConversationId!;

    // Disk load now completes with an older persisted conversation.
    resolveDiskLoad({
      version: 1,
      vaultPath: VAULT_ROOT,
      activeSessionId: 'disk-old-1',
      sessions: [
        {
          id: 'disk-old-1',
          title: 'Older chat',
          createdAt: 1000,
          updatedAt: 2000,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [],
          messages: [],
        },
      ],
    });
    await loadPromise;

    const afterResolve = useAgentStore.getState();
    expect(afterResolve.isStreaming).toBe(true);
    expect(afterResolve.activeTurnId).toBe(beforeResolve.activeTurnId);
    expect(afterResolve.activeConversationId).toBe(liveConvId);
    expect(
      afterResolve.messages.some((m) => m.displayContent === 'Early user prompt')
    ).toBe(true);
    expect(afterResolve.conversations.map((c) => c.id)).toEqual([
      liveConvId,
      'disk-old-1',
    ]);
    expect(bridge.stopAgentSession).not.toHaveBeenCalled();

    finishLiveTurn();
    await promptPromise;
  });

  it('batches acceptAllDiffs into a single bridge.acceptAllBlockDiffs(turnId) call instead of per-block acceptBlockDiff', async () => {
    const turnDiffs: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'blk-1',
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
          {
            blockId: 'blk-2',
            blockIndex: 1,
            kind: 'added',
            blockType: 'markdown',
            oldStartByte: 3,
            oldEndByte: 3,
            newStartByte: 3,
            newEndByte: 8,
            oldText: '',
            newText: 'extra',
          },
        ],
      },
      {
        path: FILE_SUB,
        relPath: 'sub/note.md',
        diffs: [
          {
            blockId: 'blk-3',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 4,
            newStartByte: 0,
            newEndByte: 4,
            oldText: 'sub1',
            newText: 'sub2',
          },
        ],
      },
    ];

    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-bulk': turnDiffs },
    });

    await useAgentStore.getState().acceptAllDiffs('turn-bulk');

    expect(bridge.acceptAllBlockDiffs).toHaveBeenCalledTimes(1);
    expect(bridge.acceptAllBlockDiffs).toHaveBeenCalledWith('turn-bulk', VAULT_ROOT);
    expect(bridge.acceptBlockDiff).not.toHaveBeenCalled();
    expect(useAgentStore.getState().turnDiffsByTurnId['turn-bulk']).toBeUndefined();

    // If bulk accept fails (e.g. vault mismatch), diffs must NOT be silently dismissed.
    vi.mocked(bridge.acceptAllBlockDiffs).mockRejectedValueOnce(
      new Error('VAULT_MISMATCH')
    );
    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-bulk-fail': turnDiffs },
      lastError: null,
    });

    await useAgentStore.getState().acceptAllDiffs('turn-bulk-fail');
    expect(useAgentStore.getState().turnDiffsByTurnId['turn-bulk-fail']).toEqual(
      turnDiffs
    );
    expect(useAgentStore.getState().lastError?.message).toContain('VAULT_MISMATCH');
  });

  it('reloads already-loaded clean active files on revertTurn and rejectBlock via handleExternalFileChange, and surfaces externalConflict when dirty', async () => {
    const activeTurnDiffs: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'blk-active-1',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 11,
            newStartByte: 0,
            newEndByte: 14,
            oldText: '# Root note',
            newText: '# AI edited',
          },
        ],
      },
    ];

    // 1. Clean active file + rejectBlock -> reloads reverted disk content cleanly
    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-reject-clean': activeTurnDiffs },
    });
    vi.mocked(bridge.readDocument).mockResolvedValueOnce({
      path: FILE_A,
      content: '# Reverted by rejectBlock',
      sha256: 'sha-a-reject-clean',
    });

    await useAgentStore.getState().rejectBlock('turn-reject-clean', 'note.md', 0);

    expect(bridge.readDocument).toHaveBeenCalledWith(FILE_A);
    expect(useVaultStore.getState().content).toBe('# Reverted by rejectBlock');
    expect(useVaultStore.getState().savedContent).toBe('# Reverted by rejectBlock');
    expect(useVaultStore.getState().sha256).toBe('sha-a-reject-clean');
    expect(useVaultStore.getState().isDirty).toBe(false);
    expect(useVaultStore.getState().externalConflict).toBeNull();

    // 2. Dirty active file + rejectBlock -> preserves local unsaved edits and sets externalConflict
    useVaultStore.getState().updateContentFromEditor('# Unsaved local edit');
    expect(useVaultStore.getState().isDirty).toBe(true);
    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-reject-dirty': activeTurnDiffs },
    });
    vi.mocked(bridge.readDocument).mockResolvedValueOnce({
      path: FILE_A,
      content: '# Disk version after reject',
      sha256: 'sha-a-reject-dirty',
    });

    await useAgentStore.getState().rejectBlock('turn-reject-dirty', 'note.md', 0);

    expect(useVaultStore.getState().content).toBe('# Unsaved local edit');
    expect(useVaultStore.getState().isDirty).toBe(true);
    expect(useVaultStore.getState().externalConflict).toEqual({
      diskContent: '# Disk version after reject',
    });

    // 3. Clean active file + revertTurn -> reloads reverted disk content cleanly
    resetStores();
    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-revert-clean': activeTurnDiffs },
      messages: [
        {
          id: 'm-revert-clean',
          role: 'assistant',
          displayContent: 'Edited note',
          turnId: 'turn-revert-clean',
          canRevert: true,
        },
      ],
    });
    vi.mocked(bridge.revertTurnSnapshot).mockResolvedValueOnce({
      turnId: 'turn-revert-clean',
      revertedPaths: ['note.md'],
    });
    vi.mocked(bridge.readDocument).mockResolvedValueOnce({
      path: FILE_A,
      content: '# Reverted by revertTurn',
      sha256: 'sha-a-revert-clean',
    });

    await useAgentStore.getState().revertTurn('turn-revert-clean');

    expect(useVaultStore.getState().content).toBe('# Reverted by revertTurn');
    expect(useVaultStore.getState().savedContent).toBe('# Reverted by revertTurn');
    expect(useVaultStore.getState().sha256).toBe('sha-a-revert-clean');
    expect(useVaultStore.getState().isDirty).toBe(false);
    expect(useVaultStore.getState().externalConflict).toBeNull();

    // 4. Dirty active file + revertTurn -> preserves local unsaved edits and sets externalConflict
    useVaultStore.getState().updateContentFromEditor('# Local dirty draft');
    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-revert-dirty': activeTurnDiffs },
      messages: [
        {
          id: 'm-revert-dirty',
          role: 'assistant',
          displayContent: 'Edited note again',
          turnId: 'turn-revert-dirty',
          canRevert: true,
        },
      ],
    });
    vi.mocked(bridge.revertTurnSnapshot).mockResolvedValueOnce({
      turnId: 'turn-revert-dirty',
      revertedPaths: ['note.md'],
    });
    vi.mocked(bridge.readDocument).mockResolvedValueOnce({
      path: FILE_A,
      content: '# Disk version after revertTurn',
      sha256: 'sha-a-revert-dirty',
    });

    await useAgentStore.getState().revertTurn('turn-revert-dirty');

    expect(useVaultStore.getState().content).toBe('# Local dirty draft');
    expect(useVaultStore.getState().isDirty).toBe(true);
    expect(useVaultStore.getState().externalConflict).toEqual({
      diskContent: '# Disk version after revertTurn',
    });
  });

  it('defaults permissionMode to vault_only, forwards permissionMode in sendPrompt, and persists across pref updates', async () => {
    expect(DEFAULT_AGENT_PERMISSION_MODE).toBe('vault_only');
    expect(useAgentStore.getState().permissionMode).toBe('vault_only');

    const sentModes: Array<AgentPermissionMode | undefined> = [];
    vi.mocked(bridge.sendAgentTurn).mockImplementation(async (req, onEvent) => {
      sentModes.push(req.permissionMode);
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'ok' });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-perm';
    });

    await useAgentStore.getState().sendPrompt('First prompt');
    expect(sentModes).toEqual(['vault_only']);

    useAgentStore.getState().setPermissionMode('full_access');
    expect(useAgentStore.getState().permissionMode).toBe('full_access');

    const savedAfterToggle = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(savedAfterToggle).toEqual({
      providerId: 'claude',
      modelByProvider: { claude: 'sonnet', dsh: null, tivano: 'claude/sonnet' },
      permissionMode: 'full_access',
      defaultAssistantLayout: 'floating',
      assistantSidebarWidth: 388,
    });

    // Changing model and provider must preserve permissionMode in persisted prefs
    useAgentStore.getState().setActiveModel('opus');
    const savedAfterModel = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(savedAfterModel.permissionMode).toBe('full_access');
    expect(savedAfterModel.modelByProvider.claude).toBe('opus');

    useAgentStore.getState().setActiveProvider('dsh');
    const savedAfterProvider = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(savedAfterProvider.permissionMode).toBe('full_access');
    expect(savedAfterProvider.providerId).toBe('dsh');

    await useAgentStore.getState().sendPrompt('Second prompt');
    expect(sentModes).toEqual(['vault_only', 'full_access']);
  });

  it('setPermissionMode guards invalid/same/streaming calls, stops & invalidates sessions, clears codex/agy/pi/dsh externalSessionIds, and sets handoff when needed', async () => {
    useAgentStore.setState({
      isStreaming: true,
      permissionMode: 'full_access',
      activeProvider: 'codex',
      activeConversationId: 'conv-perm',
      sessionIdByProvider: {
        claude: 'sess-claude-live',
        codex: 'sess-codex-live',
      },
      conversations: [
        {
          id: 'conv-perm',
          title: 'Active Perm Conv',
          createdAt: 1,
          updatedAt: 1,
          providerId: 'codex',
          model: null,
          externalSessionIds: {
            claude: 'ext-claude',
            codex: 'ext-codex',
            agy: 'ext-agy',
            pi: 'ext-pi',
            dsh: 'ext-dsh',
            tivano: 'ext-tivano',
          },
          associatedDocs: [FILE_A],
          messages: [{ id: 'u1', role: 'user', displayContent: 'Hello' }],
        },
        {
          id: 'conv-other',
          title: 'Inactive Conv',
          createdAt: 2,
          updatedAt: 2,
          providerId: 'codex',
          model: null,
          externalSessionIds: { codex: 'ext-other-codex' },
          associatedDocs: [],
          messages: [],
        },
      ],
      messages: [{ id: 'u1', role: 'user', displayContent: 'Hello' }],
      pendingHandoffReason: null,
    });

    // Blocked while streaming
    useAgentStore.getState().setPermissionMode('vault_only');
    expect(useAgentStore.getState().permissionMode).toBe('full_access');
    expect(bridge.stopAgentSession).not.toHaveBeenCalled();

    // Unblock streaming; invalid mode and same mode are no-ops
    useAgentStore.setState({ isStreaming: false });
    useAgentStore
      .getState()
      .setPermissionMode('invalid_mode' as unknown as AgentPermissionMode);
    useAgentStore.getState().setPermissionMode('full_access');
    expect(useAgentStore.getState().permissionMode).toBe('full_access');
    expect(bridge.stopAgentSession).not.toHaveBeenCalled();
    expect(bridge.invalidateCachedAgentSessions).not.toHaveBeenCalled();

    // Valid switch on codex with messages stops all live sessions, invalidates vault cache,
    // clears codex/opencode externalSessionIds while preserving claude/tivano, persists, and sets handoff.
    vi.useFakeTimers();
    try {
      useAgentStore.getState().setPermissionMode('vault_only');
      await vi.advanceTimersByTimeAsync(0);

      expect(useAgentStore.getState().permissionMode).toBe('vault_only');
      expect(useAgentStore.getState().sessionIdByProvider).toEqual({});
      expect(bridge.stopAgentSession).toHaveBeenCalledWith('sess-claude-live');
      expect(bridge.stopAgentSession).toHaveBeenCalledWith('sess-codex-live');
      expect(bridge.invalidateCachedAgentSessions).toHaveBeenCalledWith({
        vaultPath: VAULT_ROOT,
      });

      const activeConv = useAgentStore
        .getState()
        .conversations.find((c) => c.id === 'conv-perm')!;
      expect(activeConv.externalSessionIds).toEqual({
        claude: 'ext-claude',
        tivano: 'ext-tivano',
      });
      expect(activeConv.permissionMode).toBe('vault_only');
      const otherConv = useAgentStore
        .getState()
        .conversations.find((c) => c.id === 'conv-other')!;
      expect(otherConv.externalSessionIds).toEqual({});
      expect(otherConv.permissionMode).toBe('vault_only');
      expect(useAgentStore.getState().pendingHandoffReason).toBe('provider_switch');
      await vi.advanceTimersByTimeAsync(350);
      expect(bridge.saveVaultChatSessions).toHaveBeenCalledWith(
        VAULT_ROOT,
        expect.objectContaining({
          activeSessionId: 'conv-perm',
          sessions: expect.arrayContaining([
            expect.objectContaining({
              id: 'conv-perm',
              permissionMode: 'vault_only',
              externalSessionIds: {
                claude: 'ext-claude',
                tivano: 'ext-tivano',
              },
            }),
            expect.objectContaining({
              id: 'conv-other',
              permissionMode: 'vault_only',
              externalSessionIds: {},
            }),
          ]),
        })
      );
    } finally {
      vi.useRealTimers();
    }

    // Switching on claude with messages does NOT set pendingHandoffReason
    useAgentStore.setState({
      activeProvider: 'claude',
      pendingHandoffReason: null,
      sessionIdByProvider: { claude: 'sess-claude-2' },
    });
    vi.mocked(bridge.stopAgentSession).mockClear();
    vi.mocked(bridge.invalidateCachedAgentSessions).mockClear();

    useAgentStore.getState().setPermissionMode('full_access');
    expect(useAgentStore.getState().permissionMode).toBe('full_access');
    expect(useAgentStore.getState().pendingHandoffReason).toBeNull();
    expect(bridge.stopAgentSession).toHaveBeenCalledWith('sess-claude-2');
    expect(bridge.invalidateCachedAgentSessions).toHaveBeenCalledWith({
      vaultPath: VAULT_ROOT,
    });

    // Legacy Tivano without supportsSystemPrompt / supportsFullAccess clears tivano session on switch and clamps sendPrompt to vault_only
    useAgentStore.setState({
      activeProvider: 'tivano',
      providers: [
        {
          id: 'tivano',
          label: 'Tivano',
          available: true,
          capabilities: {
            supportsModelSwitch: true,
            supportsResume: true,
            supportsFullAccess: false,
            supportsSystemPrompt: false,
          },
        },
      ],
      pendingHandoffReason: null,
    });
    useAgentStore.getState().setPermissionMode('vault_only');
    const afterLegacySwitch = useAgentStore
      .getState()
      .conversations.find((c) => c.id === 'conv-perm')!;
    expect(afterLegacySwitch.externalSessionIds).toEqual({
      claude: 'ext-claude',
    });
    expect(useAgentStore.getState().pendingHandoffReason).toBe('provider_switch');

    useAgentStore.setState({ permissionMode: 'full_access' });
    let capturedLegacyMode: AgentPermissionMode | undefined;
    vi.mocked(bridge.sendAgentTurn).mockImplementation(async (req, onEv) => {
      capturedLegacyMode = req.permissionMode;
      onEv({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-legacy-tv';
    });
    await useAgentStore.getState().sendPrompt('Legacy turn');
    expect(capturedLegacyMode).toBe('vault_only');
  });

  it('formatAgentModelPillLabel returns only the model name with default/provider fallbacks', () => {
    const tivanoProvider = DEFAULT_PROVIDERS.find((p) => p.id === 'tivano')!;
    const claudeProvider = DEFAULT_PROVIDERS.find((p) => p.id === 'claude')!;

    expect(
      formatAgentModelPillLabel(tivanoProvider, 'antigravity/gemini-4-neon')
    ).toBe('Gemini 4 Neon');
    expect(formatAgentModelPillLabel(tivanoProvider, null)).toBe('Sonnet');
    expect(formatAgentModelPillLabel(tivanoProvider, '')).toBe('Sonnet');
    expect(formatAgentModelPillLabel(claudeProvider, 'opus')).toBe('opus');
    expect(formatAgentModelPillLabel(claudeProvider, null)).toBe('Claude Code (CLI)');
    expect(formatAgentModelPillLabel(undefined, null)).toBe('默认');
  });

  it('promoteCapsuleTurnToSidebar and sidebar open actions clear capsuleActiveTurnId and promote surface to sidebar', () => {
    useAgentStore.setState({
      assistantOpen: false,
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-cap-1',
      activeConversationId: 'conv-cap',
      messages: [
        {
          id: 'u-cap',
          role: 'user',
          turnId: 'turn-cap-1',
          surface: 'capsule',
          displayContent: 'Explain selection',
        },
        {
          id: 'a-cap',
          role: 'assistant',
          turnId: 'turn-cap-1',
          surface: 'capsule',
          displayContent: 'Explanation',
          turnStatus: 'complete',
        },
      ],
      conversations: [
        {
          id: 'conv-cap',
          title: 'Explain selection',
          createdAt: 1,
          updatedAt: 1,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [FILE_A],
          messages: [
            {
              id: 'u-cap',
              role: 'user',
              turnId: 'turn-cap-1',
              surface: 'capsule',
              displayContent: 'Explain selection',
            },
            {
              id: 'a-cap',
              role: 'assistant',
              turnId: 'turn-cap-1',
              surface: 'capsule',
              displayContent: 'Explanation',
              turnStatus: 'complete',
            },
          ],
        },
      ],
    });

    useAgentStore.getState().promoteCapsuleTurnToSidebar('turn-cap-1');
    const afterPromote = useAgentStore.getState();
    expect(afterPromote.assistantOpen).toBe(true);
    expect(afterPromote.capsuleOpen).toBe(false);
    expect(afterPromote.capsuleActiveTurnId).toBeNull();
    expect(afterPromote.messages.every((m) => m.surface === 'sidebar')).toBe(true);
    expect(
      afterPromote.conversations[0].messages.every((m) => m.surface === 'sidebar')
    ).toBe(true);

    useAgentStore.setState({
      assistantOpen: false,
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-cap-2',
    });
    useAgentStore.getState().openAssistant();
    expect(useAgentStore.getState().capsuleActiveTurnId).toBeNull();

    useAgentStore.setState({
      assistantOpen: false,
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-cap-3',
    });
    useAgentStore.getState().toggleAssistant();
    expect(useAgentStore.getState().capsuleActiveTurnId).toBeNull();

    useAgentStore.setState({
      assistantOpen: false,
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-cap-4',
    });
    useAgentStore.getState().setAssistantOpen(true);
    expect(useAgentStore.getState().capsuleActiveTurnId).toBeNull();
  });

  it('aborts sendPrompt cleanly if cancelled during flushDirtyBeforeAiTurn', async () => {
    let resolveFlush!: () => void;
    const flushSpy = vi
      .spyOn(useVaultStore.getState(), 'flushDirtyBeforeAiTurn')
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFlush = resolve;
          })
      );

    try {
      const promptPromise = useAgentStore.getState().sendPrompt('Cancel mid-flush');
      expect(useAgentStore.getState().isStreaming).toBe(true);
      await useAgentStore.getState().cancelActiveTurn();
      resolveFlush();
      const result = await promptPromise;

      expect(result).toBeNull();
      expect(bridge.sendAgentTurn).not.toHaveBeenCalled();
      expect(useAgentStore.getState().isStreaming).toBe(false);
      expect(useAgentStore.getState().activeTurnId).toBeNull();
    } finally {
      flushSpy.mockRestore();
    }
  });

  it('matches effective permissionMode on session_ready, gates post-termination session events, finalizes pending tools, and avoids duplicate error text', async () => {
    useAgentStore.setState({
      activeProvider: 'tivano',
      permissionMode: 'full_access',
      providers: [
        {
          id: 'tivano',
          label: 'Tivano',
          available: true,
          capabilities: {
            supportsModelSwitch: true,
            supportsResume: true,
            supportsFullAccess: false,
            supportsSystemPrompt: false,
          },
        },
      ],
    });

    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({
        type: 'session_ready',
        sessionId: 'sess-clamped',
        providerId: 'tivano',
      });
      onEvent({
        type: 'tool_call_start',
        turnId: req.turnId,
        callId: 'call-unfinished',
        toolName: 'read',
        inputPreview: '{"path":"note.md"}',
      });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      // Late session event after turn_complete must be ignored
      onEvent({
        type: 'external_session_bound',
        sessionId: 'sess-clamped',
        providerId: 'tivano',
        externalSessionId: 'ext-late-ignored',
      });
      return 'sess-clamped';
    });

    await useAgentStore.getState().sendPrompt('Test clamped session_ready');
    expect(useAgentStore.getState().sessionIdByProvider.tivano).toBe('sess-clamped');
    expect(useAgentStore.getState().messages.at(-1)?.toolCalls?.[0]).toMatchObject({
      callId: 'call-unfinished',
      done: true,
      ok: true,
    });
    expect(
      useAgentStore.getState().conversations[0]?.externalSessionIds.tivano
    ).toBeUndefined();

    // turn_error finalizes unfinished tool calls and does not append English 'Error (...):'
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({
        type: 'tool_call_start',
        turnId: req.turnId,
        callId: 'call-fail',
        toolName: 'edit',
        inputPreview: '{"path":"note.md"}',
      });
      onEvent({
        type: 'turn_error',
        turnId: req.turnId,
        code: 'PROVIDER_FAIL',
        message: 'Provider timed out',
        recoverable: true,
      });
      return 'sess-clamped';
    });

    const errTurnId = await useAgentStore.getState().sendPrompt('Trigger error');
    const errMsg = useAgentStore.getState().messages.at(-1)!;
    expect(errMsg.turnStatus).toBe('error');
    expect(errMsg.displayContent).toBe('');
    expect(errMsg.toolCalls?.[0]).toMatchObject({
      callId: 'call-fail',
      done: true,
      ok: false,
    });
    expect(useAgentStore.getState().lastError).toMatchObject({
      message: 'Provider timed out',
      turnId: errTurnId,
      retryPrompt: 'Trigger error',
      retrySurface: 'sidebar',
    });
  });

  it('respects removed active_doc chip, preserves active chips when deleting a background conversation, stops sessions before clearing storage, and avoids unavailable provider reversion', async () => {
    // 1. Removed active_doc chip must not inject Active document or activePath
    useAgentStore.setState({ contextChips: [] });
    let capturedPrompt = '';
    let capturedActivePath: string | undefined = 'sentinel';
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      capturedPrompt = req.prompt;
      capturedActivePath = req.activePath;
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-no-active-doc';
    });

    await useAgentStore.getState().sendPrompt('General question');
    expect(capturedPrompt).not.toContain('Active document:');
    expect(capturedActivePath).toBeUndefined();

    // 2. Deleting a background conversation preserves active conversation contextChips
    const customChip: ContextChip = {
      id: `file:${FILE_SUB}`,
      kind: 'file',
      path: FILE_SUB,
    };
    useAgentStore.setState({
      activeConversationId: 'conv-active',
      contextChips: [customChip],
      conversations: [
        {
          id: 'conv-active',
          title: 'Active',
          createdAt: 1,
          updatedAt: 2,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [],
          messages: [],
        },
        {
          id: 'conv-bg',
          title: 'Background',
          createdAt: 1,
          updatedAt: 1,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [],
          messages: [],
        },
      ],
    });
    await useAgentStore.getState().deleteConversation('conv-bg');
    expect(useAgentStore.getState().contextChips).toEqual([customChip]);

    // 3. clearAllVaultConversations stops live sessions before calling clearChatHistoryStorage
    const callOrder: string[] = [];
    vi.mocked(bridge.stopAgentSession).mockImplementationOnce(async () => {
      callOrder.push('stopAgentSession');
    });
    vi.mocked(bridge.clearChatHistoryStorage).mockImplementationOnce(async () => {
      callOrder.push('clearChatHistoryStorage');
      return {
        dirPath: '',
        totalBytes: 0,
        cleanableBytes: 0,
        fileCount: 0,
        cleanableCount: 0,
      };
    });
    useAgentStore.setState({
      sessionIdByProvider: { claude: 'sess-before-clear' },
    });
    await useAgentStore.getState().clearAllVaultConversations(VAULT_ROOT);
    expect(callOrder).toEqual(['stopAgentSession', 'clearChatHistoryStorage']);

    // 4. loadVaultConversations does not revert activeProvider to an unavailable provider
    useAgentStore.setState({
      activeProvider: 'claude',
      providers: [
        { id: 'claude', label: 'Claude Code (CLI)', available: true },
        { id: 'codex', label: 'Codex (CLI)', available: false },
      ],
    });
    vi.mocked(bridge.loadVaultChatSessions).mockResolvedValueOnce({
      version: 1,
      vaultPath: VAULT_ROOT,
      activeSessionId: 'conv-unavail',
      sessions: [
        {
          id: 'conv-unavail',
          title: 'Old Codex chat',
          createdAt: 10,
          updatedAt: 20,
          providerId: 'codex',
          model: null,
          externalSessionIds: {},
          associatedDocs: [FILE_A],
          messages: [{ id: 'u1', role: 'user', displayContent: 'Hi' }],
        },
      ],
    });
    await useAgentStore.getState().loadVaultConversations(VAULT_ROOT);
    expect(useAgentStore.getState().activeProvider).toBe('claude');
    expect(useAgentStore.getState().pendingHandoffReason).toBe('provider_switch');

    // 5. refreshProviders preserves an explicitly saved provider selection by default, and
    //    preserveSelection: false allows non-persisted first-launch fallback without clobbering localStorage
    window.localStorage.setItem(
      AGENT_PREFS_STORAGE_KEY,
      JSON.stringify({
        providerId: 'tivano',
        modelByProvider: { tivano: 'claude/sonnet' },
        permissionMode: 'full_access',
      })
    );
    useAgentStore.setState({ activeProvider: 'tivano' });
    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      { id: 'claude', label: 'Claude Code (CLI)', available: true },
      { id: 'tivano', label: 'Tivano', available: false },
    ]);
    await useAgentStore.getState().refreshProviders({ persistPrefs: false, preserveSelection: true });
    expect(useAgentStore.getState().activeProvider).toBe('tivano');

    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      { id: 'claude', label: 'Claude Code (CLI)', available: true },
      { id: 'tivano', label: 'Tivano', available: false },
    ]);
    await useAgentStore.getState().refreshProviders({ persistPrefs: false, preserveSelection: false });
    expect(useAgentStore.getState().activeProvider).toBe('claude');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .providerId
    ).toBe('tivano');
  });

  it('keys acceptBlock/rejectBlock by stable blockId and refreshes live computeTurnDiffs after rejectBlock', async () => {
    const initialDiffs: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'blk-1',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 5,
            newStartByte: 0,
            newEndByte: 10,
            oldText: 'Hello',
            newText: 'Hello Long',
          },
          {
            blockId: 'blk-2',
            blockIndex: 1,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 20,
            oldEndByte: 25,
            newStartByte: 25,
            newEndByte: 31,
            oldText: 'World',
            newText: 'Worlds',
          },
        ],
      },
    ];

    useAgentStore.setState({
      turnDiffsByTurnId: { 'turn-shift': initialDiffs },
    });

    const refreshedAfterReject: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'blk-2',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 20,
            oldEndByte: 25,
            newStartByte: 20,
            newEndByte: 26,
            oldText: 'World',
            newText: 'Worlds',
          },
        ],
      },
    ];
    vi.mocked(bridge.computeTurnDiffs).mockResolvedValueOnce(refreshedAfterReject);

    await useAgentStore
      .getState()
      .rejectBlock('turn-shift', FILE_A, 0, 'blk-1');

    expect(bridge.computeTurnDiffs).toHaveBeenCalledWith('turn-shift');
    expect(
      useAgentStore.getState().turnDiffsByTurnId['turn-shift']?.[0]?.diffs
    ).toEqual(refreshedAfterReject[0].diffs);

    // Accepting by stable blockId removes blk-2 even if stale positional index 1 is passed
    await useAgentStore
      .getState()
      .acceptBlock('turn-shift', FILE_A, 1, 'blk-2');
    expect(bridge.acceptBlockDiff).toHaveBeenCalledWith(
      VAULT_ROOT,
      'turn-shift',
      FILE_A,
      'blk-2'
    );
    expect(
      useAgentStore.getState().turnDiffsByTurnId['turn-shift']
    ).toBeUndefined();
  });

  it('persists defaultAssistantLayout, assistantOpen, and clamped assistantSidebarWidth while keeping session layout toggles in memory', () => {
    expect(DEFAULT_ASSISTANT_LAYOUT).toBe('floating');
    expect(clampAssistantSidebarWidth(200)).toBe(320);
    expect(clampAssistantSidebarWidth(700)).toBe(560);
    expect(clampAssistantSidebarWidth(412.6)).toBe(413);
    expect(clampAssistantSidebarWidth(Number.NaN)).toBe(388);
    expect(clampAssistantSidebarWidth(Number.POSITIVE_INFINITY)).toBe(388);

    useAgentStore.setState({
      assistantOpen: false,
      defaultAssistantLayout: 'floating',
      assistantLayout: 'floating',
      assistantSidebarWidth: 388,
    });
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);

    // openAssistant persists assistantOpen: true and defaultAssistantLayout by default
    useAgentStore.getState().openAssistant();
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    const afterOpen = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(afterOpen).toMatchObject({
      defaultAssistantLayout: 'floating',
      assistantOpen: true,
      assistantSidebarWidth: 388,
    });
    expect(afterOpen.assistantLayout).toBeUndefined();

    // toggleAssistantLayout switches floating <-> sidebar in memory only without mutating defaultAssistantLayout or storage
    useAgentStore.getState().toggleAssistantLayout();
    expect(useAgentStore.getState().assistantLayout).toBe('sidebar');
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
    ).toMatchObject({
      defaultAssistantLayout: 'floating',
      assistantOpen: true,
    });

    // setAssistantSidebarWidth clamps to 320..560 and persists defaultAssistantLayout (not transient session layout)
    useAgentStore.getState().setAssistantSidebarWidth(640);
    expect(useAgentStore.getState().assistantSidebarWidth).toBe(560);
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .assistantSidebarWidth
    ).toBe(560);

    useAgentStore.getState().setAssistantSidebarWidth(250);
    expect(useAgentStore.getState().assistantSidebarWidth).toBe(320);

    // Temporary programmatic hide ({ persist: false }) must NOT overwrite persisted assistantOpen: true
    useAgentStore.getState().closeAssistant({ persist: false });
    expect(useAgentStore.getState().assistantOpen).toBe(false);
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .assistantOpen
    ).toBe(true);

    // Subsequent unrelated pref write must still preserve persisted assistantOpen: true and defaultAssistantLayout: 'floating'
    useAgentStore.getState().setAssistantSidebarWidth(420);
    const afterWidth = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(afterWidth).toMatchObject({
      defaultAssistantLayout: 'floating',
      assistantOpen: true,
      assistantSidebarWidth: 420,
    });
    expect(afterWidth.assistantLayout).toBeUndefined();

    // Explicit closeAssistant() persists assistantOpen: false
    useAgentStore.getState().setAssistantOpen(true, { persist: false });
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    useAgentStore.getState().closeAssistant();
    expect(useAgentStore.getState().assistantOpen).toBe(false);
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .assistantOpen
    ).toBe(false);

    // setAssistantOpen(true, { persist: false }) does not overwrite persisted false
    useAgentStore.getState().setAssistantOpen(true, { persist: false });
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .assistantOpen
    ).toBe(false);

    // toggleAssistant() persists the new open state
    useAgentStore.getState().toggleAssistant();
    expect(useAgentStore.getState().assistantOpen).toBe(false);
    useAgentStore.getState().toggleAssistant();
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .assistantOpen
    ).toBe(true);

    // setAssistantLayout switches live layout in memory only without modifying defaultAssistantLayout or storage
    useAgentStore.getState().setAssistantLayout('floating');
    expect(useAgentStore.getState().assistantLayout).toBe('floating');
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('floating');

    // setDefaultAssistantLayout updates both defaultAssistantLayout and live assistantLayout and persists
    useAgentStore.getState().setDefaultAssistantLayout('sidebar');
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');
    expect(useAgentStore.getState().assistantLayout).toBe('sidebar');
    const afterDefaultChange = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(afterDefaultChange.defaultAssistantLayout).toBe('sidebar');
    expect(afterDefaultChange.assistantLayout).toBeUndefined();

    // Invalid defaultAssistantLayout values are ignored
    useAgentStore
      .getState()
      .setDefaultAssistantLayout('invalid' as unknown as AssistantLayoutMode);
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');
    expect(useAgentStore.getState().assistantLayout).toBe('sidebar');
  });

  it('flushes the first delta of a turn immediately and batches subsequent deltas on animation frames at least ~32 ms apart', async () => {
    vi.useFakeTimers();
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame');
    try {
      let emitEvent!: (ev: UnifiedAgentEvent) => void;
      let startedTurnId = '';
      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
        startedTurnId = req.turnId;
        emitEvent = onEvent;
        return 'sess-stream';
      });

      await useAgentStore.getState().sendPrompt('Stream batching');
      expect(startedTurnId).toBeTruthy();

      const contentSnapshots: string[] = [];
      const unsubscribe = useAgentStore.subscribe((state, prevState) => {
        const curText = state.messages.at(-1)?.displayContent ?? '';
        const prevText = prevState.messages.at(-1)?.displayContent ?? '';
        if (curText !== prevText) {
          contentSnapshots.push(curText);
        }
      });

      try {
        // First delta flushes synchronously without waiting for a timer or frame
        emitEvent({ type: 'text_delta', turnId: startedTurnId, text: 'Hello' });
        expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe('Hello');
        expect(contentSnapshots).toEqual(['Hello']);

        // Subsequent deltas within < 32ms are buffered
        vi.advanceTimersByTime(10);
        emitEvent({ type: 'text_delta', turnId: startedTurnId, text: ', ' });
        vi.advanceTimersByTime(10);
        emitEvent({ type: 'text_delta', turnId: startedTurnId, text: 'world' });
        vi.advanceTimersByTime(10); // total 30ms since first flush (< 32ms)
        expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe('Hello');
        expect(contentSnapshots).toEqual(['Hello']);

        // After >= 32ms + next animation frame, buffered deltas flush once together
        vi.advanceTimersByTime(20); // total 50ms: 32ms timer + 16ms rAF
        expect(rafSpy).toHaveBeenCalled();
        expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe('Hello, world');
        expect(contentSnapshots).toEqual(['Hello', 'Hello, world']);

        // After >= 32ms idle, multiple deltas in the same frame batch into a single rAF flush
        vi.advanceTimersByTime(40);
        const rafCountBefore = rafSpy.mock.calls.length;
        emitEvent({ type: 'text_delta', turnId: startedTurnId, text: '!' });
        emitEvent({ type: 'text_delta', turnId: startedTurnId, text: ' How' });
        emitEvent({ type: 'thinking_delta', turnId: startedTurnId, text: 'plan' });
        expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe('Hello, world');
        expect(rafSpy.mock.calls.length).toBe(rafCountBefore + 1);

        vi.advanceTimersByTime(16);
        expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe(
          'Hello, world! How'
        );
        expect(useAgentStore.getState().messages.at(-1)?.thinking).toBe('plan');
        expect(contentSnapshots).toEqual([
          'Hello',
          'Hello, world',
          'Hello, world! How',
        ]);

        // turn_complete synchronously flushes any remaining buffered delta
        emitEvent({ type: 'text_delta', turnId: startedTurnId, text: ' are you?' });
        emitEvent({ type: 'turn_complete', turnId: startedTurnId });
        expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe(
          'Hello, world! How are you?'
        );
        expect(useAgentStore.getState().messages.at(-1)?.turnStatus).toBe('complete');
      } finally {
        unsubscribe();
      }
    } finally {
      rafSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('settles streaming state and surfaces error on the turn when captureTurnSnapshot throws', async () => {
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(false);
    vi.mocked(bridge.captureTurnSnapshot).mockRejectedValueOnce(
      new Error('Snapshot disk full')
    );

    const prevMsgCount = useAgentStore.getState().messages.length;
    const aborted = await useAgentStore
      .getState()
      .sendPrompt('Edit with snapshot error', { surface: 'capsule' });

    expect(aborted).toBeNull();
    expect(bridge.sendAgentTurn).not.toHaveBeenCalled();
    const state = useAgentStore.getState();
    expect(state.isStreaming).toBe(false);
    expect(state.activeTurnId).toBeNull();
    expect(state.capsuleActiveTurnId).toBeNull();
    expect(state.messages).toHaveLength(prevMsgCount);
    expect(state.lastError).toMatchObject({
      recoverable: true,
      retryPrompt: 'Edit with snapshot error',
      retrySurface: 'capsule',
    });
    expect(state.lastError?.turnId).toBeTruthy();
    expect(state.lastError?.message).toContain('Snapshot disk full');

    // UI is not deadlocked: a subsequent prompt succeeds once snapshot works
    vi.mocked(bridge.captureTurnSnapshot).mockResolvedValueOnce(undefined);
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Recovered' });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-recovered';
    });
    const nextTurnId = await useAgentStore.getState().sendPrompt('Try again');
    expect(nextTurnId).toBeTruthy();
    expect(useAgentStore.getState().isStreaming).toBe(false);
    expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe('Recovered');
  });

  it('keeps permission card actionable and surfaces error when respondPermission IPC fails, then removes it on retry success', async () => {
    let emitEvent!: (ev: UnifiedAgentEvent) => void;
    let startedTurnId = '';
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      startedTurnId = req.turnId;
      emitEvent = onEvent;
      onEvent({
        type: 'session_ready',
        sessionId: 'sess-perm-card',
        providerId: 'claude',
      });
      onEvent({
        type: 'permission_request',
        turnId: req.turnId,
        requestId: 'perm-retry-1',
        action: 'write',
        target: FILE_A,
        detail: 'Edit note.md',
      });
      return 'sess-perm-card';
    });

    await useAgentStore.getState().sendPrompt('Need approval');
    expect(useAgentStore.getState().pendingPermissions).toHaveLength(1);
    expect(useAgentStore.getState().pendingPermissions[0]?.requestId).toBe('perm-retry-1');

    // First attempt fails -> card stays pending/actionable and lastError surfaces failure
    vi.mocked(bridge.respondAgentPermission).mockRejectedValueOnce(
      new Error('IPC channel closed')
    );
    await useAgentStore.getState().respondPermission('perm-retry-1', true);

    const afterFail = useAgentStore.getState();
    expect(afterFail.pendingPermissions).toHaveLength(1);
    expect(afterFail.pendingPermissions[0]).toMatchObject({
      requestId: 'perm-retry-1',
      status: 'pending',
    });
    expect(afterFail.lastError?.message).toContain('IPC channel closed');
    expect(afterFail.lastError?.turnId).toBe(startedTurnId);

    // Retry succeeds -> card is removed and permission error clears
    vi.mocked(bridge.respondAgentPermission).mockResolvedValueOnce(undefined);
    await useAgentStore.getState().respondPermission('perm-retry-1', true);

    expect(bridge.respondAgentPermission).toHaveBeenCalledTimes(2);
    expect(bridge.respondAgentPermission).toHaveBeenNthCalledWith(
      1,
      'sess-perm-card',
      'perm-retry-1',
      true
    );
    expect(bridge.respondAgentPermission).toHaveBeenNthCalledWith(
      2,
      'sess-perm-card',
      'perm-retry-1',
      true
    );
    expect(useAgentStore.getState().pendingPermissions).toEqual([]);
    expect(useAgentStore.getState().lastError).toBeNull();

    emitEvent({ type: 'turn_complete', turnId: startedTurnId });
  });

  it('drops late async results when vault path or session id changes mid-flight', async () => {
    const VAULT_B = '/other-vault';

    // 1. Vault switch during flushDirtyBeforeAiTurn aborts without writing to Vault B
    let resolveFlush!: () => void;
    const flushSpy = vi
      .spyOn(useVaultStore.getState(), 'flushDirtyBeforeAiTurn')
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFlush = resolve;
          })
      );

    try {
      const pFlush = useAgentStore.getState().sendPrompt('Vault A before flush');
      useVaultStore.setState({ vaultPath: VAULT_B, activePath: `${VAULT_B}/b.md` });
      useAgentStore.setState({
        loadedVaultPath: VAULT_B,
        conversations: [],
        activeConversationId: null,
        messages: [],
        sessionIdByProvider: {},
        activeTurnId: null,
        isStreaming: false,
        lastError: null,
      });
      resolveFlush();
      const flushResult = await pFlush;

      expect(flushResult).toBeNull();
      expect(bridge.sendAgentTurn).not.toHaveBeenCalled();
      expect(useAgentStore.getState().loadedVaultPath).toBe(VAULT_B);
      expect(useAgentStore.getState().messages).toEqual([]);
      expect(useAgentStore.getState().conversations).toEqual([]);
      expect(useAgentStore.getState().lastError).toBeNull();
    } finally {
      flushSpy.mockRestore();
    }

    // 2. Vault switch while sendAgentTurn is streaming drops all late events and resolution
    resetStores();
    const handleExternalSpy = vi
      .spyOn(useVaultStore.getState(), 'handleExternalFileChange')
      .mockResolvedValue(undefined);

    try {
      let capturedVaultPath = '';
      let emitEvent!: (ev: UnifiedAgentEvent) => void;
      let resolveSend!: (sid: string) => void;
      let startedTurnId = '';
      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce((req, onEvent) => {
        capturedVaultPath = req.vaultPath;
        startedTurnId = req.turnId;
        emitEvent = onEvent;
        return new Promise<string>((resolve) => {
          resolveSend = resolve;
        });
      });

      const pStream = useAgentStore.getState().sendPrompt('Vault A streaming');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(capturedVaultPath).toBe(VAULT_ROOT);

      // Switch to Vault B while turn is in flight
      useVaultStore.setState({ vaultPath: VAULT_B, activePath: `${VAULT_B}/b.md` });
      useAgentStore.setState({
        loadedVaultPath: VAULT_B,
        conversations: [],
        activeConversationId: null,
        messages: [],
        sessionIdByProvider: {},
        turnDiffsByTurnId: {},
        pendingPermissions: [],
        activeTurnId: null,
        isStreaming: false,
        lastError: null,
      });

      emitEvent({ type: 'text_delta', turnId: startedTurnId, text: 'Late from A' });
      emitEvent({
        type: 'permission_request',
        turnId: startedTurnId,
        requestId: 'perm-stale-a',
        action: 'write',
        target: FILE_A,
        detail: 'stale',
      });
      emitEvent({
        type: 'turn_diffs',
        turnId: startedTurnId,
        vaultRoot: VAULT_ROOT,
        diffs: [],
      });
      emitEvent({
        type: 'file_touched',
        turnId: startedTurnId,
        path: FILE_A,
        kind: 'write',
      });
      emitEvent({ type: 'turn_complete', turnId: startedTurnId });
      resolveSend('sess-from-a');
      await pStream;

      const vaultBState = useAgentStore.getState();
      expect(vaultBState.loadedVaultPath).toBe(VAULT_B);
      expect(vaultBState.messages).toEqual([]);
      expect(vaultBState.conversations).toEqual([]);
      expect(vaultBState.sessionIdByProvider).toEqual({});
      expect(vaultBState.pendingPermissions).toEqual([]);
      expect(vaultBState.turnDiffsByTurnId).toEqual({});
      expect(vaultBState.lastError).toBeNull();
      expect(handleExternalSpy).not.toHaveBeenCalled();

      // 3. Session id change mid-flight drops late events/errors from the old session
      resetStores();
      useAgentStore.setState({
        sessionIdByProvider: { claude: 'sess-origin' },
      });
      let emitOldSessionEvent!: (ev: UnifiedAgentEvent) => void;
      let resolveOldSession!: (sid: string) => void;
      let oldTurnId = '';
      vi.mocked(bridge.sendAgentTurn).mockImplementationOnce((req, onEvent) => {
        oldTurnId = req.turnId;
        emitOldSessionEvent = onEvent;
        return new Promise<string>((resolve) => {
          resolveOldSession = resolve;
        });
      });

      const pOldSess = useAgentStore.getState().sendPrompt('Old session turn');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Replace live session id for activeProvider while turn is in flight
      useAgentStore.setState({
        sessionIdByProvider: { claude: 'sess-replaced' },
      });

      emitOldSessionEvent({
        type: 'text_delta',
        turnId: oldTurnId,
        text: 'Must be dropped',
      });
      emitOldSessionEvent({
        type: 'turn_error',
        turnId: oldTurnId,
        code: 'STALE_ERROR',
        message: 'Old session failed',
        recoverable: true,
      });
      resolveOldSession('sess-origin');
      await pOldSess;

      expect(useAgentStore.getState().sessionIdByProvider.claude).toBe('sess-replaced');
      expect(useAgentStore.getState().lastError).toBeNull();
      expect(useAgentStore.getState().messages.at(-1)?.displayContent).toBe('');

      // 4. Vault switch during revertTurn drops late state write and file refresh
      resetStores();
      let resolveRevert!: (res: { turnId: string; revertedPaths: string[] }) => void;
      vi.mocked(bridge.revertTurnSnapshot).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRevert = resolve;
          })
      );
      useAgentStore.setState({
        turnDiffsByTurnId: {
          'turn-a': [
            { path: FILE_A, relPath: 'note.md', diffs: [] },
          ],
        },
      });
      const pRevert = useAgentStore.getState().revertTurn('turn-a');

      const vaultBDiffs: FileBlockDiffs[] = [
        { path: `${VAULT_B}/b.md`, relPath: 'b.md', diffs: [] },
      ];
      useVaultStore.setState({ vaultPath: VAULT_B, activePath: `${VAULT_B}/b.md` });
      useAgentStore.setState({
        loadedVaultPath: VAULT_B,
        turnDiffsByTurnId: { 'turn-b': vaultBDiffs },
        messages: [],
        conversations: [],
        lastError: null,
      });

      resolveRevert({ turnId: 'turn-a', revertedPaths: ['note.md'] });
      await pRevert;

      expect(useAgentStore.getState().turnDiffsByTurnId).toEqual({
        'turn-b': vaultBDiffs,
      });
      expect(useAgentStore.getState().lastError).toBeNull();
      expect(handleExternalSpy).not.toHaveBeenCalled();
    } finally {
      handleExternalSpy.mockRestore();
    }
  });
});

describe('agentStore permissionMode localStorage hydration', () => {
  afterEach(() => {
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    vi.resetModules();
  });

  it('hydrates valid permissionMode from localStorage and defaults invalid or missing values to vault_only and builtin provider', async () => {
    window.localStorage.setItem(
      AGENT_PREFS_STORAGE_KEY,
      JSON.stringify({
        providerId: 'codex',
        modelByProvider: {},
        permissionMode: 'full_access',
      })
    );
    vi.resetModules();
    const modFullAccess = await import('./agentStore');
    expect(modFullAccess.useAgentStore.getState().permissionMode).toBe('full_access');
    expect(modFullAccess.useAgentStore.getState().activeProvider).toBe('codex');

    window.localStorage.setItem(
      AGENT_PREFS_STORAGE_KEY,
      JSON.stringify({
        providerId: 'claude',
        permissionMode: 'not_a_mode',
      })
    );
    vi.resetModules();
    const modInvalid = await import('./agentStore');
    expect(modInvalid.useAgentStore.getState().permissionMode).toBe('vault_only');

    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    vi.resetModules();
    const modDefault = await import('./agentStore');
    expect(modDefault.useAgentStore.getState().permissionMode).toBe('vault_only');
    expect(modDefault.useAgentStore.getState().activeProvider).toBe('builtin');
  });

  it('defaults native cold-start layout to floating and ignores legacy transient assistantLayout key', async () => {
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    vi.resetModules();
    const modFresh = await import('./agentStore');
    expect(modFresh.DEFAULT_ASSISTANT_LAYOUT).toBe('floating');
    expect(modFresh.useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(modFresh.useAgentStore.getState().assistantLayout).toBe('floating');

    // Legacy transient assistantLayout: 'sidebar' without defaultAssistantLayout must NOT override native floating default
    window.localStorage.setItem(
      AGENT_PREFS_STORAGE_KEY,
      JSON.stringify({
        providerId: 'claude',
        assistantLayout: 'sidebar',
        assistantOpen: true,
        assistantSidebarWidth: 452,
      })
    );
    vi.resetModules();
    const modLegacy = await import('./agentStore');
    expect(modLegacy.useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(modLegacy.useAgentStore.getState().assistantLayout).toBe('floating');
    expect(modLegacy.useAgentStore.getState().assistantOpen).toBe(true);
    expect(modLegacy.useAgentStore.getState().assistantSidebarWidth).toBe(452);

    // Invalid defaultAssistantLayout falls back to floating and clamps width
    window.localStorage.setItem(
      AGENT_PREFS_STORAGE_KEY,
      JSON.stringify({
        defaultAssistantLayout: 'invalid-layout',
        assistantOpen: 'yes',
        assistantSidebarWidth: 999,
      })
    );
    vi.resetModules();
    const modClamped = await import('./agentStore');
    expect(modClamped.useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(modClamped.useAgentStore.getState().assistantLayout).toBe('floating');
    expect(modClamped.useAgentStore.getState().assistantOpen).toBe(false);
    expect(modClamped.useAgentStore.getState().assistantSidebarWidth).toBe(560);
  });

  it('keeps panel toggleAssistantLayout transient across simulated cold reload while restoring defaultAssistantLayout', async () => {
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    vi.resetModules();
    const modFirst = await import('./agentStore');
    expect(modFirst.useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(modFirst.useAgentStore.getState().assistantLayout).toBe('floating');

    // In-session panel toggle switches to sidebar without changing persisted defaultAssistantLayout
    modFirst.useAgentStore.getState().toggleAssistantLayout();
    expect(modFirst.useAgentStore.getState().assistantLayout).toBe('sidebar');
    expect(modFirst.useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY)).toBeNull();

    // Even if another pref write happens while temporarily in sidebar, defaultAssistantLayout stays floating
    modFirst.useAgentStore.getState().setAssistantSidebarWidth(440);
    const saved = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(saved.defaultAssistantLayout).toBe('floating');
    expect(saved.assistantLayout).toBeUndefined();

    // Simulated cold restart restores defaultAssistantLayout ('floating')
    vi.resetModules();
    const modReloaded = await import('./agentStore');
    expect(modReloaded.useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(modReloaded.useAgentStore.getState().assistantLayout).toBe('floating');
    expect(modReloaded.useAgentStore.getState().assistantSidebarWidth).toBe(440);
  });

  it('persists setDefaultAssistantLayout("sidebar") for both live session and cold restarts', async () => {
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    vi.resetModules();
    const modFirst = await import('./agentStore');

    modFirst.useAgentStore.getState().setDefaultAssistantLayout('sidebar');
    expect(modFirst.useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');
    expect(modFirst.useAgentStore.getState().assistantLayout).toBe('sidebar');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .defaultAssistantLayout
    ).toBe('sidebar');

    // Simulated cold restart hydrates both defaultAssistantLayout and assistantLayout as 'sidebar'
    vi.resetModules();
    const modRestarted = await import('./agentStore');
    expect(modRestarted.useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');
    expect(modRestarted.useAgentStore.getState().assistantLayout).toBe('sidebar');

    // Temporary in-session toggle to floating does not overwrite defaultAssistantLayout: 'sidebar'
    modRestarted.useAgentStore.getState().toggleAssistantLayout();
    expect(modRestarted.useAgentStore.getState().assistantLayout).toBe('floating');
    expect(modRestarted.useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');

    vi.resetModules();
    const modRestartedAgain = await import('./agentStore');
    expect(modRestartedAgain.useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');
    expect(modRestartedAgain.useAgentStore.getState().assistantLayout).toBe('sidebar');
  });

  it('migrates legacy opencode prefs to builtin and preserves saved non-static provider models before probe returns', async () => {
    window.localStorage.setItem(
      AGENT_PREFS_STORAGE_KEY,
      JSON.stringify({
        providerId: 'opencode',
        modelByProvider: {
          opencode: 'old-oc-model',
          codex: ' o4-mini ',
          agy: 'gemini-3-pro',
          pi: 'claude-sonnet-4',
          'deepseek-harness': 'deepseek-reasoner',
          tivano: 'claude/sonnet',
        },
      })
    );
    vi.resetModules();
    const modMigrated = await import('./agentStore');
    const coldState = modMigrated.useAgentStore.getState();
    expect(coldState.activeProvider).toBe('builtin');
    expect(coldState.modelByProvider).toEqual({
      codex: 'o4-mini',
      agy: 'gemini-3-pro',
      pi: 'claude-sonnet-4',
      dsh: 'deepseek-reasoner',
      tivano: 'claude/sonnet',
    });
  });
});

describe('agentStore turn snapshot diff hydration & revert state cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useVaultStore.setState({ vaultPath: VAULT_ROOT, activePath: FILE_A });
    useAgentStore.setState({
      loadedVaultPath: null,
      activeConversationId: null,
      conversations: [],
      messages: [],
      turnDiffsByTurnId: {},
      isStreaming: false,
      activeTurnId: null,
      lastError: null,
    });
  });

  it('hydrates turnDiffsByTurnId on loadVaultConversations and switchConversation, flips canRevert on SNAPSHOT_NOT_FOUND, and ignores stale vault results', async () => {
    const turnADiffs: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'diff-1',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 11,
            newStartByte: 0,
            newEndByte: 15,
            oldText: '# Root note',
            newText: '# Hydrated note',
          },
        ],
      },
    ];
    const turnBDiffs: FileBlockDiffs[] = [
      {
        path: FILE_SUB,
        relPath: 'sub/note.md',
        diffs: [
          {
            blockId: 'diff-2',
            blockIndex: 0,
            kind: 'added',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 0,
            newStartByte: 0,
            newEndByte: 10,
            oldText: '',
            newText: 'Added line',
          },
        ],
      },
    ];

    vi.mocked(bridge.loadVaultChatSessions).mockResolvedValueOnce({
      version: 1,
      vaultPath: VAULT_ROOT,
      activeSessionId: 'conv-1',
      sessions: [
        {
          id: 'conv-1',
          title: 'Conv 1',
          createdAt: 100,
          updatedAt: 200,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [FILE_A],
          messages: [
            { id: 'u1', role: 'user', displayContent: 'Edit note' },
            {
              id: 'a1',
              role: 'assistant',
              displayContent: 'Done',
              turnId: 'turn-live',
              canRevert: true,
              reverted: false,
            },
            {
              id: 'a2',
              role: 'assistant',
              displayContent: 'Expired',
              turnId: 'turn-missing',
              canRevert: true,
              reverted: false,
            },
            {
              id: 'a3',
              role: 'assistant',
              displayContent: 'Already reverted',
              turnId: 'turn-reverted',
              canRevert: true,
              reverted: true,
            },
          ],
        },
        {
          id: 'conv-2',
          title: 'Conv 2',
          createdAt: 150,
          updatedAt: 180,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [FILE_SUB],
          messages: [
            {
              id: 'a4',
              role: 'assistant',
              displayContent: 'Edited sub',
              turnId: 'turn-conv-2',
              canRevert: true,
              reverted: false,
            },
          ],
        },
      ],
    });

    vi.mocked(bridge.computeTurnDiffs).mockImplementation(async (turnId: string) => {
      if (turnId === 'turn-live') return turnADiffs;
      if (turnId === 'turn-missing') {
        throw { code: 'SNAPSHOT_NOT_FOUND', message: 'Unknown turn snapshot: turn-missing' };
      }
      if (turnId === 'turn-conv-2') return turnBDiffs;
      return [];
    });

    await useAgentStore.getState().loadVaultConversations(VAULT_ROOT);
    await vi.waitFor(() => {
      expect(useAgentStore.getState().turnDiffsByTurnId['turn-live']).toEqual(turnADiffs);
      const missingMsg = useAgentStore
        .getState()
        .messages.find((m) => m.id === 'a2');
      expect(missingMsg?.canRevert).toBe(false);
    });

    // Reverted message was skipped; live message stayed canRevert: true; missing flipped in both messages and conversations.
    expect(bridge.computeTurnDiffs).toHaveBeenCalledWith('turn-live');
    expect(bridge.computeTurnDiffs).toHaveBeenCalledWith('turn-missing');
    expect(bridge.computeTurnDiffs).not.toHaveBeenCalledWith('turn-reverted');
    expect(
      useAgentStore.getState().messages.find((m) => m.id === 'a1')?.canRevert
    ).toBe(true);
    expect(
      useAgentStore
        .getState()
        .conversations.find((c) => c.id === 'conv-1')
        ?.messages.find((m) => m.id === 'a2')?.canRevert
    ).toBe(false);

    // Switching to conv-2 hydrates conv-2's revertible turn diffs.
    await useAgentStore.getState().switchConversation('conv-2');
    await vi.waitFor(() => {
      expect(useAgentStore.getState().turnDiffsByTurnId['turn-conv-2']).toEqual(
        turnBDiffs
      );
    });

    // Late hydration resolution after switching vaults must not pollute the new vault state.
    let resolveStale!: (diffs: FileBlockDiffs[]) => void;
    vi.mocked(bridge.computeTurnDiffs).mockImplementationOnce(
      () =>
        new Promise<FileBlockDiffs[]>((resolve) => {
          resolveStale = resolve;
        })
    );
    await useAgentStore.getState().switchConversation('conv-1');
    useAgentStore.setState({ loadedVaultPath: '/other-vault', turnDiffsByTurnId: {} });
    resolveStale(turnADiffs);
    await Promise.resolve();
    await Promise.resolve();
    expect(useAgentStore.getState().turnDiffsByTurnId['turn-live']).toBeUndefined();
  });

  it('clearVaultSnapshotRevertState clears turnDiffsByTurnId and canRevert only for matching vault', () => {
    const sampleDiffs: FileBlockDiffs[] = [
      {
        path: FILE_A,
        relPath: 'note.md',
        diffs: [
          {
            blockId: 'diff-1',
            blockIndex: 0,
            kind: 'modified',
            blockType: 'markdown',
            oldStartByte: 0,
            oldEndByte: 4,
            newStartByte: 0,
            newEndByte: 4,
            oldText: 'old\n',
            newText: 'new\n',
          },
        ],
      },
    ];

    useAgentStore.setState({
      loadedVaultPath: VAULT_ROOT,
      activeConversationId: 'conv-1',
      turnDiffsByTurnId: { 'turn-1': sampleDiffs },
      conversations: [
        {
          id: 'conv-1',
          title: 'Conv 1',
          createdAt: 1,
          updatedAt: 1,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [FILE_A],
          messages: [
            { id: 'u1', role: 'user', displayContent: 'Edit' },
            {
              id: 'a1',
              role: 'assistant',
              displayContent: 'Edited',
              turnId: 'turn-1',
              canRevert: true,
            },
          ],
        },
        {
          id: 'conv-2',
          title: 'Conv 2',
          createdAt: 2,
          updatedAt: 2,
          providerId: 'claude',
          model: 'sonnet',
          externalSessionIds: {},
          associatedDocs: [],
          messages: [
            {
              id: 'a2',
              role: 'assistant',
              displayContent: 'Other edit',
              turnId: 'turn-2',
              canRevert: true,
            },
          ],
        },
      ],
      messages: [
        { id: 'u1', role: 'user', displayContent: 'Edit' },
        {
          id: 'a1',
          role: 'assistant',
          displayContent: 'Edited',
          turnId: 'turn-1',
          canRevert: true,
        },
      ],
    });

    // Different vault path is a no-op.
    useAgentStore.getState().clearVaultSnapshotRevertState('/different-vault');
    expect(useAgentStore.getState().turnDiffsByTurnId['turn-1']).toEqual(sampleDiffs);
    expect(useAgentStore.getState().messages[1]?.canRevert).toBe(true);
    expect(useAgentStore.getState().conversations[1]?.messages[0]?.canRevert).toBe(true);

    // Matching vault path clears turnDiffsByTurnId and sets canRevert: false across active messages and all conversations.
    useAgentStore.getState().clearVaultSnapshotRevertState(`${VAULT_ROOT}/`);
    expect(useAgentStore.getState().turnDiffsByTurnId).toEqual({});
    expect(useAgentStore.getState().messages[1]?.canRevert).toBe(false);
    expect(useAgentStore.getState().conversations[0]?.messages[1]?.canRevert).toBe(false);
    expect(useAgentStore.getState().conversations[1]?.messages[0]?.canRevert).toBe(false);
  });

  it('keeps settings global activeProvider & model on loadVaultConversations and switchConversation while marking provider_switch handoff', async () => {
    window.localStorage.setItem(
      AGENT_PREFS_STORAGE_KEY,
      JSON.stringify({
        providerId: 'claude',
        modelByProvider: { claude: 'opus' },
        permissionMode: 'full_access',
      })
    );
    useAgentStore.setState({
      providers: DEFAULT_PROVIDERS,
      activeProvider: 'claude',
      modelByProvider: { claude: 'opus' },
      pendingHandoffReason: null,
    });

    vi.mocked(bridge.loadVaultChatSessions).mockResolvedValueOnce({
      version: 1,
      vaultPath: VAULT_ROOT,
      activeSessionId: 'conv-dsh',
      sessions: [
        {
          id: 'conv-dsh',
          title: 'DSH session',
          createdAt: 100,
          updatedAt: 200,
          providerId: 'dsh',
          model: 'deepseek-reasoner',
          externalSessionIds: { dsh: 'ext-dsh-1' },
          associatedDocs: [FILE_A],
          messages: [{ id: 'u-dsh', role: 'user', displayContent: 'Review draft' }],
        },
        {
          id: 'conv-claude-haiku',
          title: 'Claude Haiku session',
          createdAt: 90,
          updatedAt: 150,
          providerId: 'claude',
          model: 'haiku',
          externalSessionIds: { claude: 'ext-claude-1' },
          associatedDocs: [FILE_A],
          messages: [{ id: 'u-c', role: 'user', displayContent: 'Old Claude turn' }],
        },
        {
          id: 'conv-codex-empty',
          title: 'Empty Codex session',
          createdAt: 80,
          updatedAt: 100,
          providerId: 'codex',
          model: 'o4-mini',
          externalSessionIds: {},
          associatedDocs: [],
          messages: [],
        },
      ],
    });

    // Loading a non-empty DSH conversation while global default is Claude keeps Claude + opus and flags provider_switch
    await useAgentStore.getState().loadVaultConversations(VAULT_ROOT);
    const afterLoad = useAgentStore.getState();
    expect(afterLoad.activeProvider).toBe('claude');
    expect(afterLoad.modelByProvider.claude).toBe('opus');
    expect(afterLoad.modelByProvider.dsh).toBe('deepseek-reasoner');
    expect(afterLoad.pendingHandoffReason).toBe('provider_switch');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}').providerId
    ).toBe('claude');

    // Switching to another Claude conversation restores that conversation's saved model ('haiku')
    // so its bound externalSessionId matches, and clears handoff
    await useAgentStore.getState().switchConversation('conv-claude-haiku');
    const afterSameProvider = useAgentStore.getState();
    expect(afterSameProvider.activeProvider).toBe('claude');
    expect(afterSameProvider.modelByProvider.claude).toBe('haiku');
    expect(afterSameProvider.pendingHandoffReason).toBeNull();

    // Switching to a non-empty DSH conversation keeps global Claude (and its current model 'haiku')
    // and flags provider_switch without mutating localStorage
    await useAgentStore.getState().switchConversation('conv-dsh');
    const afterSwitchOther = useAgentStore.getState();
    expect(afterSwitchOther.activeProvider).toBe('claude');
    expect(afterSwitchOther.modelByProvider.claude).toBe('haiku');
    expect(afterSwitchOther.modelByProvider.dsh).toBe('deepseek-reasoner');
    expect(afterSwitchOther.pendingHandoffReason).toBe('provider_switch');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}').providerId
    ).toBe('claude');

    // Switching to an empty conversation from another provider does NOT flag provider_switch
    await useAgentStore.getState().switchConversation('conv-codex-empty');
    expect(useAgentStore.getState().activeProvider).toBe('claude');
    expect(useAgentStore.getState().modelByProvider.codex).toBe('o4-mini');
    expect(useAgentStore.getState().pendingHandoffReason).toBeNull();

    // Only when no explicit providerId was persisted in localStorage does an unavailable activeProvider fall back to first available
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    useAgentStore.setState({
      activeProvider: 'agy',
      providers: [
        { id: 'claude', label: 'Claude Code (CLI)', available: false },
        { id: 'codex', label: 'Codex (CLI)', available: true },
        { id: 'agy', label: 'Agy (CLI)', available: false },
      ],
    });
    await useAgentStore.getState().switchConversation('conv-dsh');
    expect(useAgentStore.getState().activeProvider).toBe('codex');
    expect(useAgentStore.getState().pendingHandoffReason).toBe('provider_switch');
  });

  it('exposes the 8 providers, canonicalizes aliases/opencode, enforces builtin vault_only safety, preserves explicit builtin/custom_acp selection, and supports dynamic models across all providers', async () => {
    expect(ALL_PROVIDER_IDS).toEqual([
      'builtin',
      'claude',
      'codex',
      'agy',
      'pi',
      'dsh',
      'tivano',
      'custom_acp',
    ]);
    expect(FALLBACK_PROVIDERS.map((p) => [p.id, p.label])).toEqual([
      ['builtin', 'BeRead 内置助手'],
      ['claude', 'Claude Code (CLI)'],
      ['codex', 'Codex (CLI)'],
      ['agy', 'Agy (CLI)'],
      ['pi', 'pi (CLI)'],
      ['dsh', 'DSH (CLI)'],
      ['tivano', 'Tivano'],
      ['custom_acp', '自定义 ACP 助手'],
    ]);

    expect(toCanonicalProviderId('builtin')).toBe('builtin');
    expect(toCanonicalProviderId('built-in')).toBe('builtin');
    expect(toCanonicalProviderId('claude')).toBe('claude');
    expect(toCanonicalProviderId('claude-code')).toBe('claude');
    expect(toCanonicalProviderId('codex')).toBe('codex');
    expect(toCanonicalProviderId('agy')).toBe('agy');
    expect(toCanonicalProviderId('antigravity')).toBe('agy');
    expect(toCanonicalProviderId('pi')).toBe('pi');
    expect(toCanonicalProviderId('dsh')).toBe('dsh');
    expect(toCanonicalProviderId('deepseek-harness')).toBe('dsh');
    expect(toCanonicalProviderId('tivano')).toBe('tivano');
    expect(toCanonicalProviderId('custom_acp')).toBe('custom_acp');
    expect(toCanonicalProviderId('custom-acp')).toBe('custom_acp');
    expect(toCanonicalProviderId('opencode')).toBe('builtin');
    expect(toCanonicalProviderId('unknown-agent')).toBe('builtin');

    // Builtin microkernel never allows full_access (converges to vault_only)
    expect(supportsProviderFullAccess('builtin')).toBe(false);
    expect(
      supportsProviderFullAccess('builtin', [
        {
          id: 'builtin',
          label: 'BeRead 内置助手',
          available: true,
          capabilities: { supportsFullAccess: false },
        },
      ])
    ).toBe(false);
    expect(supportsProviderFullAccess('custom_acp')).toBe(true);

    // Explicit switch to builtin / custom_acp persists in localStorage and is preserved across refreshProviders
    useAgentStore.getState().setActiveProvider('builtin');
    expect(useAgentStore.getState().activeProvider).toBe('builtin');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}').providerId
    ).toBe('builtin');
    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      { id: 'builtin', label: 'BeRead 内置助手', available: false, capabilities: { supportsFullAccess: false } },
      { id: 'claude', label: 'Claude Code (CLI)', available: true },
    ]);
    await useAgentStore.getState().refreshProviders({ persistPrefs: false });
    expect(useAgentStore.getState().activeProvider).toBe('builtin');

    // Builtin turn converges permissionMode to vault_only even when global permissionMode is full_access
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(true);
    vi.mocked(bridge.saveVaultChatSession).mockResolvedValue(undefined);
    vi.mocked(bridge.saveVaultChatSessions).mockResolvedValue(undefined);
    useAgentStore.setState({
      permissionMode: 'full_access',
      providers: [
        {
          id: 'builtin',
          label: 'BeRead 内置助手',
          available: true,
          capabilities: { supportsFullAccess: false, supportsModelSwitch: true },
        },
      ],
    });
    let capturedPermissionMode: AgentPermissionMode | undefined;
    vi.mocked(bridge.sendAgentTurn).mockImplementationOnce(async (req, onEvent) => {
      capturedPermissionMode = req.permissionMode;
      onEvent({ type: 'text_delta', turnId: req.turnId, text: 'Builtin reply' });
      onEvent({ type: 'turn_complete', turnId: req.turnId });
      return 'sess-builtin';
    });
    await useAgentStore.getState().sendPrompt('Check builtin permission');
    expect(capturedPermissionMode).toBe('vault_only');

    useAgentStore.getState().setActiveProvider('custom_acp');
    expect(useAgentStore.getState().activeProvider).toBe('custom_acp');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}').providerId
    ).toBe('custom_acp');

    // Reset back to claude for subsequent assertions in this test
    resetPendingVaultPersistsForTests();
    useAgentStore.setState({
      activeProvider: 'claude',
      messages: [],
      conversations: [],
      activeConversationId: null,
      sessionIdByProvider: {},
    });
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);

    // Dynamic models across any provider: isDefault first + unavailable selectedId preserved
    const dynamicProviders: AgentProviderInfo[] = [
      {
        id: 'dsh',
        label: 'DSH (CLI)',
        available: true,
        models: [
          { id: 'deepseek-reasoner', label: 'DeepSeek R1', isDefault: false },
          { id: 'deepseek-chat', label: 'DeepSeek V3', isDefault: true },
        ],
      },
      {
        id: 'codex',
        label: 'Codex (CLI)',
        available: true,
        models: [],
      },
      {
        id: 'claude',
        label: 'Claude Code (CLI)',
        available: true,
        models: [],
      },
    ];

    expect(getModelsForProvider('dsh', dynamicProviders, 'legacy-r0')).toEqual([
      { id: null, label: '默认' },
      { id: 'deepseek-chat', label: 'DeepSeek V3' },
      { id: 'deepseek-reasoner', label: 'DeepSeek R1' },
      { id: 'legacy-r0', label: 'legacy-r0（不可用）' },
    ]);

    // Empty models fallback: claude uses CLAUDE_MODELS + custom selectedId; non-claude uses DEFAULT_ONLY_MODELS + selectedId
    expect(getModelsForProvider('claude', dynamicProviders, 'claude-custom')).toEqual([
      { id: null, label: '默认' },
      { id: 'opus', label: 'opus' },
      { id: 'sonnet', label: 'sonnet' },
      { id: 'haiku', label: 'haiku' },
      { id: 'claude-custom', label: 'claude-custom' },
    ]);
    expect(getModelsForProvider('codex', dynamicProviders, 'o4-mini')).toEqual([
      { id: null, label: '默认' },
      { id: 'o4-mini', label: 'o4-mini' },
    ]);
    expect(getModelsForProvider('pi', [], 'anthropic/sonnet')).toEqual([
      { id: null, label: '默认' },
      { id: 'anthropic/sonnet', label: 'anthropic/sonnet' },
    ]);

    // Legacy persisted 'opencode' conversation migrates cleanly to 'claude' and drops opencode externalSessionId
    useAgentStore.setState({
      providers: DEFAULT_PROVIDERS,
      activeProvider: 'claude',
      modelByProvider: { claude: 'sonnet' },
    });
    vi.mocked(bridge.loadVaultChatSessions).mockResolvedValueOnce({
      version: 1,
      vaultPath: VAULT_ROOT,
      activeSessionId: 'conv-legacy-oc',
      sessions: [
        {
          id: 'conv-legacy-oc',
          title: 'Legacy OpenCode',
          createdAt: 10,
          updatedAt: 20,
          providerId: 'opencode' as unknown as 'claude',
          model: 'opencode/some-model',
          externalSessionIds: {
            opencode: 'ext-oc-old',
            claude: 'ext-claude-keep',
          } as unknown as Record<string, string>,
          associatedDocs: [FILE_A],
          messages: [{ id: 'u-oc', role: 'user', displayContent: 'Legacy hello' }],
        },
      ],
    });

    await useAgentStore.getState().loadVaultConversations(VAULT_ROOT);
    const migrated = useAgentStore
      .getState()
      .conversations.find((c) => c.id === 'conv-legacy-oc')!;
    expect(migrated.providerId).toBe('builtin');
    expect(migrated.model).toBeNull();
    expect(migrated.externalSessionIds).toEqual({ claude: 'ext-claude-keep' });
  });

  it('falls back activeProvider to builtin when no CLI is detected and lazily refreshes providers on first assistant or capsule open', async () => {
    window.localStorage.removeItem(AGENT_PREFS_STORAGE_KEY);
    useAgentStore.setState({
      providers: [],
      activeProvider: 'claude',
      assistantOpen: false,
      capsuleOpen: false,
    });
    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      { id: 'builtin', label: 'BeRead 内置助手', available: false, capabilities: { supportsFullAccess: false } },
      { id: 'claude', label: 'Claude Code (CLI)', available: false },
      { id: 'codex', label: 'Codex (CLI)', available: false },
    ]);

    useAgentStore.getState().openAssistant({ persist: false });
    await vi.waitFor(() => {
      expect(bridge.detectAgents).toHaveBeenCalledTimes(1);
      expect(useAgentStore.getState().providers).toHaveLength(3);
    });
    expect(useAgentStore.getState().activeProvider).toBe('builtin');

    // Subsequent open when providers are already populated does not re-probe
    vi.mocked(bridge.detectAgents).mockClear();
    useAgentStore.getState().setCapsuleOpen(true);
    await Promise.resolve();
    expect(bridge.detectAgents).not.toHaveBeenCalled();

    // Opening capsule with empty providers triggers lazy probe
    useAgentStore.setState({ providers: [], capsuleOpen: false });
    vi.mocked(bridge.detectAgents).mockResolvedValueOnce([
      { id: 'builtin', label: 'BeRead 内置助手', available: false, capabilities: { supportsFullAccess: false } },
      { id: 'claude', label: 'Claude Code (CLI)', available: true },
    ]);
    useAgentStore.getState().setCapsuleOpen(true);
    await vi.waitFor(() => {
      expect(bridge.detectAgents).toHaveBeenCalledTimes(1);
      expect(useAgentStore.getState().activeProvider).toBe('claude');
    });
  });
});
