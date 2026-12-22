import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiskChangeEvent, UnifiedAgentEvent } from '../types';

const {
  mockInvoke,
  mockListen,
  emitTauriEvent,
  tauriEventListeners,
  FakeChannel,
} = vi.hoisted(() => {
  type RawChannelMessage = { index: number; message?: unknown; end?: boolean };
  const activeCallbacks = new Map<number, (raw: RawChannelMessage) => void>();
  let nextId = 1;

  class HoistedFakeChannel<T = unknown> {
    id: number;
    onmessage: (msg: T) => void;
    private nextMessageIndex = 0;
    private messageEndIndex: number | undefined;

    constructor(onmessage?: (msg: T) => void) {
      this.onmessage = onmessage ?? (() => {});
      this.id = nextId++;
      activeCallbacks.set(this.id, (raw: RawChannelMessage) => {
        if ('end' in raw) {
          if (raw.index === this.nextMessageIndex) {
            activeCallbacks.delete(this.id);
          } else {
            this.messageEndIndex = raw.index;
          }
          return;
        }
        if (raw.index === this.nextMessageIndex) {
          this.onmessage(raw.message as T);
          this.nextMessageIndex += 1;
          if (this.nextMessageIndex === this.messageEndIndex) {
            activeCallbacks.delete(this.id);
          }
        }
      });
    }

    static deliver(id: number, raw: RawChannelMessage): boolean {
      const cb = activeCallbacks.get(id);
      if (!cb) return false;
      cb(raw);
      return true;
    }

    static isRegistered(id: number): boolean {
      return activeCallbacks.has(id);
    }

    static reset() {
      activeCallbacks.clear();
      nextId = 1;
    }
  }

  const eventListeners = new Map<
    string,
    Set<(event: { payload: unknown }) => void>
  >();
  const listenMock = vi.fn(
    async (
      eventName: string,
      handler: (event: { payload: unknown }) => void
    ) => {
      let set = eventListeners.get(eventName);
      if (!set) {
        set = new Set();
        eventListeners.set(eventName, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    }
  );
  const emitEvent = (eventName: string, payload: unknown) => {
    const handlers = eventListeners.get(eventName);
    if (!handlers) return;
    for (const handler of Array.from(handlers)) {
      handler({ payload });
    }
  };

  return {
    mockInvoke: vi.fn(),
    mockListen: listenMock,
    emitTauriEvent: emitEvent,
    tauriEventListeners: eventListeners,
    FakeChannel: HoistedFakeChannel,
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  Channel: FakeChannel,
  convertFileSrc: (path: string) => path,
  invoke: mockInvoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mockListen,
}));

import {
  acceptAllBlockDiffs,
  acceptBlockDiff,
  cancelAgentTurn,
  createVaultFile,
  deleteEmptyVaultDir,
  deleteVaultEntry,
  exportDiagnosticsLog,
  invalidateCachedAgentSessions,
  patchDocumentBytes,
  pickLocalVaultOrFiles,
  readDocument,
  rejectBlockDiff,
  resolveLocalAssetUrl,
  s3ChangeE2eePassphrase,
  s3DeleteVaultConfig,
  s3ExportSyncKey,
  s3GetVaultConfig,
  s3GetVaultStatus,
  s3ListBuckets,
  s3LockE2eeVault,
  s3MigrateVaultToE2ee,
  s3ParseSmartPaste,
  s3SaveVaultConfig,
  s3SyncVault,
  s3TestConnection,
  s3UnlockE2eeVault,
  savePastedMediaToVault,
  sendAgentTurn,
  setUpdateChannel,
  statVaultFile,
  stripContextFromPrompt,
  watchVault,
  writeVaultBinaryAsset,
} from './bridge';
import { setOpenVaultTree } from '../utils/markdownLink';

describe('sendAgentTurn Tauri Channel lifecycle', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    FakeChannel.reset();
    tauriEventListeners.clear();
    mockListen.mockClear();
    mockInvoke.mockReset();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { __TAURI_INTERNALS__: {} },
    });
    mockInvoke.mockResolvedValue(undefined);
    invalidateCachedAgentSessions();
    mockInvoke.mockReset();
  });

  afterEach(() => {
    tauriEventListeners.clear();
    mockInvoke.mockResolvedValue(undefined);
    invalidateCachedAgentSessions();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
    });
  });

  it('uses distinct channels for start_agent_session and send_agent_turn so turn events arrive after session channel drop', async () => {
    let sessionChannelId: number | null = null;
    let turnChannelId: number | null = null;

    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'start_agent_session') {
        const ch = args.onEvent as InstanceType<typeof FakeChannel>;
        sessionChannelId = ch.id;
        // Mirrors Rust `start_agent_session`: sends SessionReady at index 0, then drops Channel (end at index 1).
        FakeChannel.deliver(ch.id, {
          index: 0,
          message: {
            type: 'session_ready',
            sessionId: 'sess-1',
            providerId: 'tivano',
            model: 'antigravity/gemini-4-neon',
          },
        });
        FakeChannel.deliver(ch.id, { index: 1, end: true });
        return 'sess-1';
      }
      if (cmd === 'send_agent_turn') {
        const ch = args.onEvent as InstanceType<typeof FakeChannel>;
        turnChannelId = ch.id;
        // Mirrors Rust `send_agent_turn`: starts a fresh Rust Channel at index 0.
        expect(FakeChannel.isRegistered(ch.id)).toBe(true);
        expect(
          FakeChannel.deliver(ch.id, {
            index: 0,
            message: {
              type: 'text_delta',
              turnId: 'turn-1',
              text: 'OK',
            },
          })
        ).toBe(true);
        expect(
          FakeChannel.deliver(ch.id, {
            index: 1,
            message: {
              type: 'turn_complete',
              turnId: 'turn-1',
              usage: null,
            },
          })
        ).toBe(true);
        FakeChannel.deliver(ch.id, { index: 2, end: true });
        return 'turn-1';
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const received: UnifiedAgentEvent[] = [];
    const sessionId = await sendAgentTurn(
      {
        turnId: 'turn-1',
        providerId: 'tivano',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-1',
        prompt: 'hello',
        contextChips: [],
        model: 'antigravity/gemini-4-neon',
      },
      (ev) => received.push(ev)
    );

    expect(sessionId).toBe('sess-1');
    expect(sessionChannelId).not.toBeNull();
    expect(turnChannelId).not.toBeNull();
    expect(turnChannelId).not.toBe(sessionChannelId);
    expect(received.map((e) => e.type)).toEqual([
      'session_ready',
      'text_delta',
      'turn_complete',
    ]);
  });

  it('retains turn-to-session mapping when cancel_agent_turn rejects so cancellation can be retried', async () => {
    let cancelCalls = 0;
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'start_agent_session') return 'sess-cancel-1';
      if (cmd === 'send_agent_turn') return 'turn-cancel-1';
      if (cmd === 'cancel_agent_turn') {
        cancelCalls += 1;
        if (cancelCalls === 1) {
          throw new Error('cancel rejected');
        }
        return undefined;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    await sendAgentTurn(
      {
        turnId: 'turn-cancel-1',
        providerId: 'tivano',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-cancel-1',
        prompt: 'hello',
        contextChips: [],
        model: 'antigravity/gemini-4-neon',
      },
      () => {}
    );

    await expect(cancelAgentTurn('turn-cancel-1')).rejects.toThrow('cancel rejected');
    await expect(cancelAgentTurn('turn-cancel-1')).resolves.toBeUndefined();
    expect(cancelCalls).toBe(2);
  });

  it('includes model in tauriSessions cache key, evicts old live session via stop_agent_session, and supports invalidateCachedAgentSessions', async () => {
    const startedConfigs: Array<{ model: string | null; permissionMode?: string }> = [];
    const stoppedSessions: string[] = [];
    let nextSess = 1;

    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'start_agent_session') {
        const cfg = args.config as { model: string | null; permissionMode?: string };
        startedConfigs.push({ model: cfg.model, permissionMode: cfg.permissionMode });
        return `sess-${nextSess++}`;
      }
      if (cmd === 'send_agent_turn') {
        return args.turnId;
      }
      if (cmd === 'stop_agent_session') {
        stoppedSessions.push(String(args.sessionId));
        return undefined;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const sid1 = await sendAgentTurn(
      {
        turnId: 'turn-m1',
        providerId: 'claude',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-model',
        prompt: 'first',
        contextChips: [],
        model: 'sonnet',
      },
      () => {}
    );
    expect(sid1).toBe('sess-1');

    // Same model reuses cached session
    const sid1Again = await sendAgentTurn(
      {
        turnId: 'turn-m2',
        providerId: 'claude',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-model',
        prompt: 'second',
        contextChips: [],
        model: 'sonnet',
      },
      () => {}
    );
    expect(sid1Again).toBe('sess-1');
    expect(startedConfigs).toEqual([{ model: 'sonnet', permissionMode: 'full_access' }]);

    // Switching model starts a new session and stops the old cached session
    const sid2 = await sendAgentTurn(
      {
        turnId: 'turn-m3',
        providerId: 'claude',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-model',
        prompt: 'third',
        contextChips: [],
        model: 'opus',
      },
      () => {}
    );
    expect(sid2).toBe('sess-2');
    expect(startedConfigs).toEqual([
      { model: 'sonnet', permissionMode: 'full_access' },
      { model: 'opus', permissionMode: 'full_access' },
    ]);
    expect(stoppedSessions).toEqual(['sess-1']);

    // Explicit invalidation evicts sess-2 and stops it in Rust
    invalidateCachedAgentSessions({
      providerId: 'claude',
      conversationKey: 'conv-model',
    });
    expect(stoppedSessions).toEqual(['sess-1', 'sess-2']);
  });

  it('defaults permissionMode to full_access, forwards config.permissionMode to start_agent_session, and evicts cached sessions on permissionMode change', async () => {
    const startedConfigs: Array<Record<string, unknown>> = [];
    const stoppedSessions: string[] = [];
    let nextSess = 1;

    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'start_agent_session') {
        startedConfigs.push(args.config as Record<string, unknown>);
        return `sess-perm-${nextSess++}`;
      }
      if (cmd === 'send_agent_turn') {
        return args.turnId;
      }
      if (cmd === 'stop_agent_session') {
        stoppedSessions.push(String(args.sessionId));
        return undefined;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    // Omitted permissionMode defaults to 'full_access'
    const sid1 = await sendAgentTurn(
      {
        turnId: 'turn-p1',
        providerId: 'codex',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-perm',
        prompt: 'first',
        contextChips: [],
      },
      () => {}
    );
    expect(sid1).toBe('sess-perm-1');
    expect(startedConfigs).toEqual([
      {
        providerId: 'codex',
        vaultPath: '/Users/test/Vault',
        model: null,
        executableOverride: null,
        resumeSessionId: null,
        permissionMode: 'full_access',
      },
    ]);

    // Explicit 'full_access' reuses cached session
    const sid1Reused = await sendAgentTurn(
      {
        turnId: 'turn-p2',
        providerId: 'codex',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-perm',
        prompt: 'second',
        contextChips: [],
        permissionMode: 'full_access',
      },
      () => {}
    );
    expect(sid1Reused).toBe('sess-perm-1');
    expect(startedConfigs).toHaveLength(1);
    expect(stoppedSessions).toEqual([]);

    // Switching to 'vault_only' evicts & stops prior session and forwards 'vault_only'
    const sid2 = await sendAgentTurn(
      {
        turnId: 'turn-p3',
        providerId: 'codex',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-perm',
        prompt: 'third',
        contextChips: [],
        permissionMode: 'vault_only',
      },
      () => {}
    );
    expect(sid2).toBe('sess-perm-2');
    expect(stoppedSessions).toEqual(['sess-perm-1']);
    expect(startedConfigs[1]).toEqual({
      providerId: 'codex',
      vaultPath: '/Users/test/Vault',
      model: null,
      executableOverride: null,
      resumeSessionId: null,
      permissionMode: 'vault_only',
    });

    // Passing a stale sessionId whose cached permissionMode differs still evicts & starts fresh
    const sid3 = await sendAgentTurn(
      {
        turnId: 'turn-p4',
        providerId: 'codex',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-perm',
        sessionId: sid2,
        prompt: 'fourth',
        contextChips: [],
        permissionMode: 'full_access',
      },
      () => {}
    );
    expect(sid3).toBe('sess-perm-3');
    expect(stoppedSessions).toEqual(['sess-perm-1', 'sess-perm-2']);
    expect(startedConfigs[2]).toEqual({
      providerId: 'codex',
      vaultPath: '/Users/test/Vault',
      model: null,
      executableOverride: null,
      resumeSessionId: null,
      permissionMode: 'full_access',
    });
  });

  it('filters turnChannel events by turnId, normalizes turn_diffs, passes surface, and routes session-level events on turnChannel without caching sessionChannel', async () => {
    let sessionChId: number | null = null;
    const sendTurnCalls: Array<Record<string, unknown>> = [];

    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'start_agent_session') {
        const ch = args.onEvent as InstanceType<typeof FakeChannel>;
        sessionChId = ch.id;
        FakeChannel.deliver(ch.id, {
          index: 0,
          message: {
            type: 'session_ready',
            sessionId: 'sess-rebind',
            providerId: 'tivano',
          },
        });
        return 'sess-rebind';
      }
      if (cmd === 'send_agent_turn') {
        sendTurnCalls.push(args);
        const ch = args.onEvent as InstanceType<typeof FakeChannel>;
        if (args.turnId === 'turn-1') {
          // Deliver mismatched turnId event (must be filtered out)
          FakeChannel.deliver(ch.id, {
            index: 0,
            message: { type: 'text_delta', turnId: 'turn-other', text: 'WRONG' },
          });
          // Deliver matching turn_diffs in Rust wire format (filePath + blocks)
          FakeChannel.deliver(ch.id, {
            index: 1,
            message: {
              type: 'turn_diffs',
              turnId: 'turn-1',
              vaultRoot: '/Users/test/Vault',
              diffs: [
                {
                  filePath: '/Users/test/Vault/doc.md',
                  relPath: 'doc.md',
                  blocks: [
                    {
                      blockId: 'blk-1',
                      kind: 'modified',
                      blockType: 'markdown',
                      oldStartByte: 0,
                      oldEndByte: 3,
                      newStartByte: 0,
                      newEndByte: 4,
                      oldText: 'old',
                      newText: 'new!',
                    },
                  ],
                },
              ],
            },
          });
          FakeChannel.deliver(ch.id, {
            index: 2,
            message: { type: 'turn_complete', turnId: 'turn-1' },
          });
        } else if (args.turnId === 'turn-2') {
          // Stale delivery on start_agent_session's channel must be ignored (Rust drops it on return).
          FakeChannel.deliver(sessionChId!, {
            index: 1,
            message: {
              type: 'external_session_bound',
              sessionId: 'sess-rebind',
              providerId: 'tivano',
              externalSessionId: 'ext-stale',
            },
          });
          // Rust emits external_session_bound on send_agent_turn's turnChannel.
          FakeChannel.deliver(ch.id, {
            index: 0,
            message: {
              type: 'external_session_bound',
              sessionId: 'sess-rebind',
              providerId: 'tivano',
              externalSessionId: 'ext-2',
            },
          });
          FakeChannel.deliver(ch.id, {
            index: 1,
            message: { type: 'turn_complete', turnId: 'turn-2' },
          });
        }
        return args.turnId;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const turn1Events: UnifiedAgentEvent[] = [];
    await sendAgentTurn(
      {
        turnId: 'turn-1',
        providerId: 'tivano',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-rebind',
        prompt: 'first',
        contextChips: [],
        surface: 'capsule',
      },
      (ev) => turn1Events.push(ev)
    );

    expect(sendTurnCalls[0]?.surface).toBe('capsule');
    expect(turn1Events.map((e) => e.type)).toEqual([
      'session_ready',
      'turn_diffs',
      'turn_complete',
    ]);
    const diffsEv = turn1Events.find((e) => e.type === 'turn_diffs');
    expect(diffsEv && diffsEv.type === 'turn_diffs' ? diffsEv.diffs : []).toEqual([
      {
        path: '/Users/test/Vault/doc.md',
        relPath: 'doc.md',
        diffs: [
          expect.objectContaining({
            blockId: 'blk-1',
            blockIndex: 0,
            oldText: 'old',
            newText: 'new!',
          }),
        ],
      },
    ]);

    const turn2Events: UnifiedAgentEvent[] = [];
    await sendAgentTurn(
      {
        turnId: 'turn-2',
        providerId: 'tivano',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-rebind',
        prompt: 'second',
        contextChips: [],
      },
      (ev) => turn2Events.push(ev)
    );

    expect(sendTurnCalls[1]?.surface).toBeNull();
    // external_session_bound must route to turn 2's handler, NOT turn 1's stale handler
    expect(turn1Events.some((e) => e.type === 'external_session_bound')).toBe(false);
    expect(turn2Events.map((e) => e.type)).toEqual([
      'external_session_bound',
      'turn_complete',
    ]);
    expect(
      turn2Events[0]?.type === 'external_session_bound'
        ? turn2Events[0].externalSessionId
        : null
    ).toBe('ext-2');
  });

  it('maps ActiveDoc, HtmlBlock, and Selection context chips accurately and fixes stripContextFromPrompt', async () => {
    let sentArgs: { prompt?: unknown; context?: unknown } | undefined;
    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'start_agent_session') return 'sess-ctx';
      if (cmd === 'send_agent_turn') {
        sentArgs = args as { prompt?: unknown; context?: unknown };
        return args.turnId;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    await sendAgentTurn(
      {
        turnId: 'turn-ctx',
        providerId: 'claude',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-ctx',
        prompt: 'Explain this snippet:\n\nUser instruction:\ndo not strip me',
        contextChips: [
          {
            id: 'active_doc:/Users/test/Vault/a.md',
            kind: 'active_doc',
            path: '/Users/test/Vault/a.md',
            cursorLine: 42,
          },
          {
            id: 'html_block:1',
            kind: 'html_block',
            path: '/Users/test/Vault/a.md',
            startLine: 10,
            endLine: 20,
            rawHtmlByteLen: 512,
            focusedNodeText: 'KPI Metric',
            excerpt: '<div>KPI Metric</div>',
          },
          {
            id: 'selection:valid',
            kind: 'selection',
            path: '/Users/test/Vault/a.md',
            startLine: 5,
            endLine: 8,
            excerpt: 'selected',
          },
          {
            id: 'selection:fallback',
            kind: 'selection',
            path: '/Users/test/Vault/a.md',
            startLine: 0,
            endLine: Number.NaN,
            excerpt: 'fallback text',
          },
        ],
      },
      () => {}
    );

    expect(sentArgs?.prompt).toBe(
      'Explain this snippet:\n\nUser instruction:\ndo not strip me'
    );
    expect(sentArgs?.context).toEqual([
      {
        kind: 'active_doc',
        path: '/Users/test/Vault/a.md',
        cursorLine: 42,
      },
      {
        kind: 'html_block',
        path: '/Users/test/Vault/a.md',
        startLine: 10,
        endLine: 20,
        focusedNodeText: 'KPI Metric',
        rawHtmlByteLen: 512,
        excerpt: '<div>KPI Metric</div>',
      },
      {
        kind: 'selection',
        path: '/Users/test/Vault/a.md',
        startLine: 5,
        endLine: 8,
        excerpt: 'selected',
      },
      {
        kind: 'selection',
        path: '/Users/test/Vault/a.md',
        startLine: 1,
        endLine: 1,
        excerpt: 'fallback text',
      },
    ]);

    expect(
      stripContextFromPrompt(
        'Active document: /v/a.md\nContext [selection] /v/a.md (L1-L2)\n```\nfoo\n\nUser instruction:\ninside fence\n```\n\nUser instruction:\nReal prompt\n\nUser instruction:\nkept'
      )
    ).toBe('Real prompt\n\nUser instruction:\nkept');
    expect(
      stripContextFromPrompt('No header here\n\nUser instruction:\nstill intact')
    ).toBe('No header here\n\nUser instruction:\nstill intact');
  });

  it('invokes accept_block_diff and passes expectedSha256 to reject_block_diff in Tauri runtime', async () => {
    mockInvoke.mockResolvedValue(undefined);

    await acceptBlockDiff('/Users/test/Vault', 'turn-1', '/Users/test/Vault/a.md', 'blk-1');
    expect(mockInvoke).toHaveBeenCalledWith('accept_block_diff', {
      vaultRoot: '/Users/test/Vault',
      turnId: 'turn-1',
      filePath: '/Users/test/Vault/a.md',
      blockId: 'blk-1',
    });

    await rejectBlockDiff('turn-1', '/Users/test/Vault/a.md', 0, 'blk-1', 'sha-abc');
    expect(mockInvoke).toHaveBeenCalledWith('reject_block_diff', {
      turnId: 'turn-1',
      filePath: '/Users/test/Vault/a.md',
      blockId: 'blk-1',
      expectedSha256: 'sha-abc',
    });

    // No-op in non-Tauri runtime
    mockInvoke.mockClear();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {},
    });
    await acceptBlockDiff('/Users/test/Vault', 'turn-1', '/Users/test/Vault/a.md', 'blk-1');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('sends UTF-8 strings directly in patchDocumentBytes, supports statVaultFile, and invokes accept_all_block_diffs with { turnId }', async () => {
    mockInvoke.mockResolvedValueOnce({
      path: '/Users/test/Vault/a.md',
      newSha256: 'sha-patched',
    });

    const patchRes = await patchDocumentBytes(
      {
        filePath: '/Users/test/Vault/a.md',
        startByte: 4,
        endByte: 10,
        expectedOldUtf8: '旧内容',
        newUtf8: '新内容',
      },
      'sha-base'
    );

    expect(patchRes).toEqual({
      path: '/Users/test/Vault/a.md',
      sha256: 'sha-patched',
    });
    expect(mockInvoke).toHaveBeenCalledWith('surgical_patch_file', {
      patch: {
        filePath: '/Users/test/Vault/a.md',
        blockId: 'html-block',
        nodeId: 'text-node',
        startByte: 4,
        endByte: 10,
        expectedOldUtf8: '旧内容',
        newUtf8: '新内容',
        expectedBaseSha256: 'sha-base',
      },
    });

    mockInvoke.mockResolvedValueOnce({
      path: '/Users/test/Vault/a.md',
      relPath: 'a.md',
      sha256: 'sha-stat',
      byteLen: 12,
      modifiedMs: 1700000000000,
      isIcloudPlaceholder: false,
    });
    const stat = await statVaultFile('/Users/test/Vault/a.md');
    expect(mockInvoke).toHaveBeenCalledWith('stat_vault_file', {
      path: '/Users/test/Vault/a.md',
    });
    expect(stat?.sha256).toBe('sha-stat');

    mockInvoke.mockResolvedValueOnce(undefined);
    await acceptAllBlockDiffs('turn-batch-1', '/Users/test/Vault');
    expect(mockInvoke).toHaveBeenCalledWith('accept_all_block_diffs', {
      turnId: 'turn-batch-1',
      vaultRoot: '/Users/test/Vault',
    });

    // No-op in non-Tauri runtime
    mockInvoke.mockClear();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {},
    });
    await acceptAllBlockDiffs('turn-batch-1', '/Users/test/Vault');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('writes portable ./assets/ links for loose external Markdown files, enforces 256 MB media limit, and invokes delete_empty_vault_dir', async () => {
    mockInvoke.mockResolvedValueOnce(
      '/private/tmp/loose-dir/assets/clip-1700000000.mp4'
    );
    const clipBlob = new Blob([new Uint8Array([0x00, 0x01, 0x02, 0x03])], {
      type: 'video/mp4',
    });

    const looseSaved = await savePastedMediaToVault(
      '/tmp/loose-dir/scratch-note.md',
      '/Users/test/Vault',
      clipBlob,
      'clip.mp4'
    );

    expect(mockInvoke).toHaveBeenCalledWith(
      'write_loose_asset',
      expect.objectContaining({
        notePath: '/tmp/loose-dir/scratch-note.md',
      })
    );
    expect(looseSaved.mediaKind).toBe('video');
    expect(looseSaved.relMarkdownPath).toBe(
      './assets/clip-1700000000.mp4'
    );

    // Oversized >256 MB media rejects fast with PAYLOAD_TOO_LARGE
    const oversized = {
      size: 257 * 1024 * 1024,
      type: 'video/mp4',
      name: 'huge.mp4',
      arrayBuffer: vi.fn(async () => new ArrayBuffer(0)),
    } as unknown as Blob;
    await expect(
      savePastedMediaToVault(
        '/Users/test/Vault/note.md',
        '/Users/test/Vault',
        oversized,
        'huge.mp4'
      )
    ).rejects.toThrow(/PAYLOAD_TOO_LARGE/);
    expect(
      (oversized as unknown as { arrayBuffer: ReturnType<typeof vi.fn> })
        .arrayBuffer
    ).not.toHaveBeenCalled();

    mockInvoke.mockResolvedValueOnce(true);
    const deleted = await deleteEmptyVaultDir('/Users/test/Vault/sub/assets');
    expect(deleted).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith('delete_empty_vault_dir', {
      path: '/Users/test/Vault/sub/assets',
    });
  });

  it('invokes set_update_channel and export_diagnostics_log in Tauri runtime', async () => {
    const channelSnapshot = {
      currentVersion: '0.2.0-beta.1',
      currentBuild: 42,
      edition: 'preview',
      runningChannel: 'beta',
      updateChannel: 'stable',
      allowsAppUpdates: true,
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

    mockInvoke.mockResolvedValueOnce(channelSnapshot);
    const updated = await setUpdateChannel('stable');
    expect(mockInvoke).toHaveBeenCalledWith('set_update_channel', {
      channel: 'stable',
    });
    expect(updated.updateChannel).toBe('stable');
    expect(updated.runningChannel).toBe('beta');
    expect(updated.currentBuild).toBe(42);

    mockInvoke.mockResolvedValueOnce('/tmp/beread-diagnostics-2026-12-08.log');
    const exported = await exportDiagnosticsLog();
    expect(mockInvoke).toHaveBeenCalledWith('export_diagnostics_log');
    expect(mockInvoke.mock.lastCall).toEqual(['export_diagnostics_log']);
    expect(exported).toBe('/tmp/beread-diagnostics-2026-12-08.log');
  });

  it('cleans up listeners, channels, cache, and best-effort stops the Rust session when send_agent_turn rejects', async () => {
    let sessionChId: number | null = null;
    let turnChId: number | null = null;
    let startCount = 0;

    mockInvoke.mockImplementation(
      async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'start_agent_session') {
          startCount += 1;
          const ch = args?.onEvent as InstanceType<typeof FakeChannel>;
          sessionChId = ch.id;
          return `sess-fail-${startCount}`;
        }
        if (cmd === 'send_agent_turn') {
          const ch = args?.onEvent as InstanceType<typeof FakeChannel>;
          turnChId = ch.id;
          if (args?.turnId === 'turn-fail-1') {
            throw new Error('send turn exploded');
          }
          return args?.turnId;
        }
        if (cmd === 'stop_agent_session') {
          throw new Error('best-effort stop error must be swallowed');
        }
        throw new Error(`Unexpected command: ${cmd}`);
      }
    );

    const events: UnifiedAgentEvent[] = [];
    await expect(
      sendAgentTurn(
        {
          turnId: 'turn-fail-1',
          providerId: 'claude',
          vaultPath: '/Users/test/Vault',
          conversationId: 'conv-fail',
          prompt: 'hello',
          contextChips: [],
        },
        (ev) => events.push(ev)
      )
    ).rejects.toThrow('send turn exploded');

    expect(mockInvoke).toHaveBeenCalledWith('stop_agent_session', {
      sessionId: 'sess-fail-1',
    });

    // Late events on both channels must not invoke the rejected turn's listener.
    FakeChannel.deliver(sessionChId!, {
      index: 0,
      message: {
        type: 'external_session_bound',
        sessionId: 'sess-fail-1',
        providerId: 'claude',
        externalSessionId: 'ext-late',
      },
    });
    FakeChannel.deliver(turnChId!, {
      index: 0,
      message: { type: 'text_delta', turnId: 'turn-fail-1', text: 'STALE' },
    });
    expect(events).toEqual([]);

    // Next turn on the same conversation starts a fresh session (cache evicted).
    const nextSid = await sendAgentTurn(
      {
        turnId: 'turn-fail-2',
        providerId: 'claude',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-fail',
        prompt: 'retry',
        contextChips: [],
      },
      () => {}
    );
    expect(nextSid).toBe('sess-fail-2');
    expect(startCount).toBe(2);
  });

  it('releases sessionChannel and turnChannel handlers on turn_complete, turn_error, and cancelAgentTurn', async () => {
    let sessionChId: number | null = null;
    const turnChIds: Record<string, number> = {};

    mockInvoke.mockImplementation(
      async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'start_agent_session') {
          const ch = args?.onEvent as InstanceType<typeof FakeChannel>;
          sessionChId = ch.id;
          return 'sess-cleanup';
        }
        if (cmd === 'send_agent_turn') {
          const ch = args?.onEvent as InstanceType<typeof FakeChannel>;
          const turnId = String(args?.turnId);
          turnChIds[turnId] = ch.id;
          if (turnId === 'turn-c1') {
            FakeChannel.deliver(ch.id, {
              index: 0,
              message: { type: 'turn_complete', turnId },
            });
          } else if (turnId === 'turn-c2') {
            FakeChannel.deliver(ch.id, {
              index: 0,
              message: {
                type: 'turn_error',
                turnId,
                code: 'TURN_FAILED',
                message: 'boom',
                recoverable: true,
              },
            });
          }
          return turnId;
        }
        if (cmd === 'cancel_agent_turn' || cmd === 'stop_agent_session') {
          return undefined;
        }
        throw new Error(`Unexpected command: ${cmd}`);
      }
    );

    // 1) After turn_complete, late events must not reach turn 1's listener.
    const events1: UnifiedAgentEvent[] = [];
    await sendAgentTurn(
      {
        turnId: 'turn-c1',
        providerId: 'tivano',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-cleanup',
        prompt: 'first',
        contextChips: [],
      },
      (ev) => events1.push(ev)
    );
    expect(events1.map((e) => e.type)).toEqual(['turn_complete']);
    FakeChannel.deliver(sessionChId!, {
      index: 0,
      message: {
        type: 'external_session_bound',
        sessionId: 'sess-cleanup',
        providerId: 'tivano',
        externalSessionId: 'ext-after-complete',
      },
    });
    FakeChannel.deliver(turnChIds['turn-c1'], {
      index: 1,
      message: { type: 'text_delta', turnId: 'turn-c1', text: 'late' },
    });
    expect(events1).toHaveLength(1);

    // 2) After turn_error, late events must not reach turn 2's listener.
    const events2: UnifiedAgentEvent[] = [];
    await sendAgentTurn(
      {
        turnId: 'turn-c2',
        providerId: 'tivano',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-cleanup',
        prompt: 'second',
        contextChips: [],
      },
      (ev) => events2.push(ev)
    );
    expect(events2.map((e) => e.type)).toEqual(['turn_error']);
    FakeChannel.deliver(sessionChId!, {
      index: 1,
      message: {
        type: 'external_session_bound',
        sessionId: 'sess-cleanup',
        providerId: 'tivano',
        externalSessionId: 'ext-after-error',
      },
    });
    FakeChannel.deliver(turnChIds['turn-c2'], {
      index: 1,
      message: { type: 'text_delta', turnId: 'turn-c2', text: 'late' },
    });
    expect(events2).toHaveLength(1);

    // 3) After cancelAgentTurn, late events must not reach turn 3's listener.
    const events3: UnifiedAgentEvent[] = [];
    await sendAgentTurn(
      {
        turnId: 'turn-c3',
        providerId: 'tivano',
        vaultPath: '/Users/test/Vault',
        conversationId: 'conv-cleanup',
        prompt: 'third',
        contextChips: [],
      },
      (ev) => events3.push(ev)
    );
    await cancelAgentTurn('turn-c3');
    FakeChannel.deliver(sessionChId!, {
      index: 2,
      message: {
        type: 'external_session_bound',
        sessionId: 'sess-cleanup',
        providerId: 'tivano',
        externalSessionId: 'ext-after-cancel',
      },
    });
    FakeChannel.deliver(turnChIds['turn-c3'], {
      index: 0,
      message: { type: 'text_delta', turnId: 'turn-c3', text: 'late' },
    });
    expect(events3).toEqual([]);
  });

  it('settles a cancelled demo turn promise and clears all scheduled timers', async () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {},
    });

    vi.useFakeTimers();
    try {
      const events: UnifiedAgentEvent[] = [];
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });

      const turnPromise = sendAgentTurn(
        {
          turnId: 'demo-cancel-1',
          providerId: 'claude',
          vaultPath: '/DemoVault',
          conversationId: 'conv-demo-cancel',
          prompt: 'update the KPI latency card',
          contextChips: [],
        },
        (ev) => {
          events.push(ev);
          if (ev.type === 'session_ready') {
            resolveReady();
          }
        }
      );

      await readyPromise;
      await Promise.resolve();
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      await cancelAgentTurn('demo-cancel-1');
      expect(vi.getTimerCount()).toBe(0);

      const sessionId = await turnPromise;
      expect(sessionId).toMatch(/^demo-session-claude-/);

      await vi.advanceTimersByTimeAsync(5000);
      expect(events.map((e) => e.type)).toEqual(['session_ready']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases watchVault registrations on stop and vault switch for both real vaults and DemoVault scratch watches', async () => {
    mockInvoke.mockResolvedValue(undefined);

    const realEvents: DiskChangeEvent[][] = [];
    const stopReal = await watchVault('/Users/test/Vault', (ev) =>
      realEvents.push(ev)
    );
    expect(mockInvoke).toHaveBeenCalledWith('start_watching', {
      path: '/Users/test/Vault',
    });
    expect(tauriEventListeners.get('vault:file-changed')?.size).toBe(1);

    emitTauriEvent('vault:file-changed', {
      kind: 'modified',
      path: '/Users/test/Vault/a.md',
      vaultRoot: '/Users/test/Vault',
    });
    expect(realEvents).toHaveLength(1);

    // Stopping real vault watch unregisters the listener and invokes stop_watching.
    stopReal();
    expect(tauriEventListeners.get('vault:file-changed')?.size).toBe(0);
    expect(mockInvoke).toHaveBeenCalledWith('stop_watching');

    emitTauriEvent('vault:file-changed', {
      kind: 'modified',
      path: '/Users/test/Vault/a.md',
      vaultRoot: '/Users/test/Vault',
    });
    expect(realEvents).toHaveLength(1);

    // Switching from an active real vault directly to DemoVault stops the Rust watcher
    // and binds a DemoVault + scratch listener that releases cleanly on switch/stop.
    mockInvoke.mockClear();
    const stopReal2 = await watchVault('/Users/test/Vault2', () => {});
    const demoEvents: DiskChangeEvent[][] = [];
    const stopDemo = await watchVault('/DemoVault', (ev) =>
      demoEvents.push(ev)
    );
    expect(mockInvoke).toHaveBeenCalledWith('stop_watching');
    stopReal2();
    expect(tauriEventListeners.get('vault:file-changed')?.size).toBe(1);

    // Non-scratch Tauri events are ignored while __scratch__ events are forwarded.
    emitTauriEvent('vault:file-changed', {
      kind: 'modified',
      path: '/Users/test/Vault2/stale.md',
      vaultRoot: '/Users/test/Vault2',
    });
    emitTauriEvent('vault:file-changed', {
      kind: 'modified',
      path: '/Users/test/Desktop/scratch.md',
      vaultRoot: '__scratch__',
    });
    expect(demoEvents).toHaveLength(1);
    expect(demoEvents[0]?.[0]?.path).toBe('/Users/test/Desktop/scratch.md');

    await createVaultFile('/DemoVault/watch-release-test.md', '# Watch Test');
    expect(demoEvents).toHaveLength(2);

    // Stopping releases both the Tauri scratch listener and demoWatchers entry.
    stopDemo();
    expect(tauriEventListeners.get('vault:file-changed')?.size).toBe(0);

    emitTauriEvent('vault:file-changed', {
      kind: 'modified',
      path: '/Users/test/Desktop/scratch.md',
      vaultRoot: '__scratch__',
    });
    await deleteVaultEntry('/DemoVault/watch-release-test.md');
    expect(demoEvents).toHaveLength(2);

    // Switching away from DemoVault to a real vault without calling stopDemo first
    // also releases the previous DemoVault scratch watch registration.
    const demoEvents2: DiskChangeEvent[][] = [];
    await watchVault('/DemoVault', (ev) => demoEvents2.push(ev));
    expect(tauriEventListeners.get('vault:file-changed')?.size).toBe(1);
    const stopReal3 = await watchVault('/Users/test/Vault3', () => {});
    expect(tauriEventListeners.get('vault:file-changed')?.size).toBe(1);
    emitTauriEvent('vault:file-changed', {
      kind: 'modified',
      path: '/Users/test/Desktop/scratch.md',
      vaultRoot: '__scratch__',
    });
    expect(demoEvents2).toHaveLength(0);
    stopReal3();
    expect(tauriEventListeners.get('vault:file-changed')?.size).toBe(0);
  });

  it('loads demoBridge dynamically in non-Tauri mode and keeps resolveLocalAssetUrl synchronous', async () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {},
    });

    const doc = await readDocument('/DemoVault/Welcome to BeRead.md');
    expect(doc.path).toBe('/DemoVault/Welcome to BeRead.md');
    expect(doc.content).toContain('# Welcome to BeRead');
    expect(doc.sha256.length).toBeGreaterThan(0);
    expect(mockInvoke).not.toHaveBeenCalled();

    const dataUrl = await writeVaultBinaryAsset(
      'assets/lazy-demo-pixel.png',
      new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    );
    expect(dataUrl).toMatch(/^data:image\/png;base64,/);

    const resolved = resolveLocalAssetUrl(
      './assets/lazy-demo-pixel.png',
      '/DemoVault/Welcome to BeRead.md',
      '/DemoVault'
    );
    expect(resolved).toBe(dataUrl);

    // "/Users/..." also means a vault folder when the image is really there.
    const usersUrl = await writeVaultBinaryAsset('Users/Research/photo.png', new Uint8Array([0x89, 0x50]));
    const resolveRoot = () => resolveLocalAssetUrl('/Users/Research/photo.png', '/DemoVault/Welcome to BeRead.md', '/DemoVault');
    expect(resolveRoot()).not.toBe(usersUrl);
    setOpenVaultTree('/DemoVault', [
      { name: 'photo.png', path: '/DemoVault/Users/Research/photo.png', isDir: false },
    ]);
    try {
      expect(resolveRoot()).toBe(usersUrl);
    } finally {
      setOpenVaultTree('', []);
    }
  });

  it('pickLocalVaultOrFiles invokes Tauri picker, normalizes empty results to null, and falls back to DemoVault outside Tauri', async () => {
    mockInvoke.mockResolvedValueOnce({
      directories: ['/Users/test/VaultA', ''],
      files: ['/Users/test/note.md'],
    });
    expect(await pickLocalVaultOrFiles()).toEqual({
      directories: ['/Users/test/VaultA'],
      files: ['/Users/test/note.md'],
    });
    expect(mockInvoke).toHaveBeenCalledWith('pick_local_vault_or_files');

    mockInvoke.mockResolvedValueOnce({ directories: [], files: [] });
    expect(await pickLocalVaultOrFiles()).toBeNull();

    mockInvoke.mockClear();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {},
    });
    expect(await pickLocalVaultOrFiles()).toEqual({
      directories: ['/DemoVault'],
      files: [],
    });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('invokes all 9 S3 sync IPC commands with exact parameter shapes in Tauri runtime and falls back cleanly outside Tauri', async () => {
    const vaultPath = '/Users/test/Vault';
    const sampleInput = {
      provider: 'cloudflare-r2' as const,
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'my-notes',
      prefix: 'vault/',
      addressingStyle: 'auto' as const,
      accessKeyId: 'AKIAEXAMPLE1234',
      secretAccessKey: 'super-secret-key',
      autoSyncEnabled: true,
    };
    const sampleView = {
      configured: true,
      provider: 'cloudflare-r2' as const,
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'my-notes',
      prefix: 'vault/',
      addressingStyle: 'auto' as const,
      accessKeyId: 'AKIAEXAMPLE1234',
      accessKeyIdPreview: 'AKIA…1234',
      hasSecretKey: true,
      autoSyncEnabled: true,
      deviceId: 'dev-1',
      deviceName: 'MacBook',
      lastSyncedAtMs: 1700000000000,
      trackedFileCount: 12,
    };

    mockInvoke.mockResolvedValueOnce(sampleView);
    expect(await s3GetVaultConfig(vaultPath)).toEqual(sampleView);
    expect(mockInvoke).toHaveBeenCalledWith('s3_get_vault_config', { vaultPath });

    mockInvoke.mockResolvedValueOnce(sampleView);
    expect(await s3SaveVaultConfig(vaultPath, sampleInput)).toEqual(sampleView);
    expect(mockInvoke).toHaveBeenCalledWith('s3_save_vault_config', {
      vaultPath,
      input: sampleInput,
      verify: true,
    });

    mockInvoke.mockResolvedValueOnce(sampleView);
    await s3SaveVaultConfig(vaultPath, sampleInput, false);
    expect(mockInvoke).toHaveBeenCalledWith('s3_save_vault_config', {
      vaultPath,
      input: sampleInput,
      verify: false,
    });

    mockInvoke.mockResolvedValueOnce(undefined);
    await s3DeleteVaultConfig(vaultPath);
    expect(mockInvoke).toHaveBeenCalledWith('s3_delete_vault_config', { vaultPath });

    const probeResult = {
      ok: true,
      resolvedEndpoint: 'https://acc.r2.cloudflarestorage.com',
      resolvedRegion: 'auto',
      resolvedAddressingStyle: 'path' as const,
      bucket: 'my-notes',
      prefix: 'vault/',
      latencyMs: 85,
      existingVaultName: 'MyVault',
      remoteFileCount: 4,
      message: 'Connected',
    };
    mockInvoke.mockResolvedValueOnce(probeResult);
    expect(await s3TestConnection(null, sampleInput)).toEqual(probeResult);
    expect(mockInvoke).toHaveBeenCalledWith('s3_test_connection', {
      vaultPath: null,
      input: sampleInput,
    });

    const discoveryInput = {
      provider: 'cloudflare-r2' as const,
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      accessKeyId: 'AKIAEXAMPLE1234',
      secretAccessKey: 'super-secret-key',
    };
    mockInvoke.mockResolvedValueOnce(['my-notes', 'archive']);
    expect(await s3ListBuckets(discoveryInput)).toEqual(['my-notes', 'archive']);
    expect(mockInvoke).toHaveBeenCalledWith('s3_list_buckets', {
      input: discoveryInput,
    });

    const syncResult = {
      uploadedCount: 1,
      downloadedCount: 2,
      deletedLocalCount: 0,
      deletedRemoteCount: 0,
      conflictCount: 0,
      conflictPaths: [],
      modifiedLocalPaths: ['a.md'],
      deletedLocalPaths: [],
      lastSyncedAtMs: 1700000005000,
      summary: 'Synced 3 files',
    };
    mockInvoke.mockResolvedValueOnce(syncResult);
    expect(await s3SyncVault(vaultPath)).toEqual(syncResult);
    expect(mockInvoke).toHaveBeenCalledWith('s3_sync_vault', { vaultPath });

    const statusInfo = {
      configured: true,
      provider: 'cloudflare-r2' as const,
      bucket: 'my-notes',
      prefix: 'vault/',
      autoSyncEnabled: true,
      lastSyncedAtMs: 1700000005000,
      trackedFileCount: 12,
    };
    mockInvoke.mockResolvedValueOnce(statusInfo);
    expect(await s3GetVaultStatus(vaultPath)).toEqual(statusInfo);
    expect(mockInvoke).toHaveBeenCalledWith('s3_get_vault_status', { vaultPath });

    mockInvoke.mockResolvedValueOnce('bereadsync1:abc123');
    expect(await s3ExportSyncKey(vaultPath)).toBe('bereadsync1:abc123');
    expect(mockInvoke).toHaveBeenCalledWith('s3_export_sync_key', { vaultPath });

    const parsedPaste = {
      matched: true,
      sourceKind: 'sync-key' as const,
      provider: 'cloudflare-r2' as const,
      bucket: 'my-notes',
      summary: 'Parsed sync key',
    };
    mockInvoke.mockResolvedValueOnce(parsedPaste);
    expect(await s3ParseSmartPaste('bereadsync1:abc123')).toEqual(parsedPaste);
    expect(mockInvoke).toHaveBeenCalledWith('s3_parse_smart_paste', {
      rawText: 'bereadsync1:abc123',
      vaultName: null,
    });

    mockInvoke.mockResolvedValueOnce(parsedPaste);
    await s3ParseSmartPaste('bereadsync1:abc123', 'WorkVault');
    expect(mockInvoke).toHaveBeenCalledWith('s3_parse_smart_paste', {
      rawText: 'bereadsync1:abc123',
      vaultName: 'WorkVault',
    });

    // Browser / non-Tauri fallback behavior
    mockInvoke.mockClear();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {},
    });

    const fallbackConfig = await s3GetVaultConfig('/demo-s3-fallback');
    expect(fallbackConfig.configured).toBe(false);
    const savedDemo = await s3SaveVaultConfig('/demo-s3-fallback', sampleInput);
    expect(savedDemo.configured).toBe(true);
    expect(savedDemo.hasSecretKey).toBe(true);
    const statusDemo = await s3GetVaultStatus('/demo-s3-fallback');
    expect(statusDemo.configured).toBe(true);
    expect(statusDemo.bucket).toBe('my-notes');
    const demoKey = await s3ExportSyncKey('/demo-s3-fallback');
    expect(demoKey.startsWith('bereadsync1:')).toBe(true);
    const demoSync = await s3SyncVault('/demo-s3-fallback');
    expect(demoSync.conflictCount).toBe(0);
    expect(await s3ListBuckets(discoveryInput)).toEqual([]);
    const demoProbe = await s3TestConnection('/demo-s3-fallback', sampleInput);
    expect(demoProbe.ok).toBe(true);
    const demoPaste = await s3ParseSmartPaste('anything');
    expect(demoPaste.matched).toBe(false);
    await s3DeleteVaultConfig('/demo-s3-fallback');
    expect((await s3GetVaultStatus('/demo-s3-fallback')).configured).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('forwards E2EE operations to their Tauri commands', async () => {
    const vaultPath = '/Users/test/Encrypted';
    mockInvoke.mockResolvedValue({});
    await s3UnlockE2eeVault(vaultPath, { passphrase: 'password1', rememberDeviceKey: false });
    expect(mockInvoke).toHaveBeenLastCalledWith('s3_unlock_e2ee_vault', {
      vaultPath, passphrase: 'password1', recoveryKey: null, rememberDeviceKey: false,
    });
    await s3UnlockE2eeVault(vaultPath, { recoveryKey: 'BRK2-test' });
    expect(mockInvoke).toHaveBeenLastCalledWith('s3_unlock_e2ee_vault', {
      vaultPath, passphrase: null, recoveryKey: 'BRK2-test', rememberDeviceKey: true,
    });
    await s3LockE2eeVault(vaultPath);
    expect(mockInvoke).toHaveBeenLastCalledWith('s3_lock_e2ee_vault', { vaultPath });
    await s3ChangeE2eePassphrase(vaultPath, { currentPassphrase: 'password1', newPassphrase: 'password2' });
    expect(mockInvoke).toHaveBeenLastCalledWith('s3_change_e2ee_passphrase', {
      vaultPath, currentPassphrase: 'password1', recoveryKey: null, newPassphrase: 'password2',
    });
    await s3MigrateVaultToE2ee(vaultPath, { passphrase: 'password2', newPrefix: 'encrypted/', rememberDeviceKey: false });
    expect(mockInvoke).toHaveBeenLastCalledWith('s3_migrate_vault_to_e2ee', {
      vaultPath, passphrase: 'password2', rememberDeviceKey: false, newPrefix: 'encrypted/',
    });
  });

  it('supports the browser E2EE lifecycle and migration', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    const input = {
      provider: 'cloudflare-r2' as const, endpoint: 'https://example.com', region: 'auto',
      bucket: 'notes', prefix: 'notes/', accessKeyId: 'access', secretAccessKey: 'secret',
    };
    const vault = '/e2ee-browser-lifecycle';
    const standard = '/e2ee-browser-migration';
    try {
      const created = await s3SaveVaultConfig(vault, { ...input, encryptionMode: 'e2ee', e2eePassphrase: 'password1' });
      expect(created.generatedRecoveryKey).toMatch(/^BRK2-/);
      expect((await s3GetVaultConfig(vault)).generatedRecoveryKey).toBeNull();
      await s3LockE2eeVault(vault);
      await expect(s3SyncVault(vault)).rejects.toMatchObject({ code: 'E2EE_KEY_LOCKED' });
      await expect(s3UnlockE2eeVault(vault, { passphrase: 'wrong' })).rejects.toMatchObject({ code: 'E2EE_AUTH_FAILED' });
      expect((await s3UnlockE2eeVault(vault, { recoveryKey: created.generatedRecoveryKey! })).e2eeUnlocked).toBe(true);
      await s3ChangeE2eePassphrase(vault, { currentPassphrase: 'password1', newPassphrase: 'password2' });
      await s3LockE2eeVault(vault);
      await expect(s3UnlockE2eeVault(vault, { passphrase: 'password1' })).rejects.toMatchObject({ code: 'E2EE_AUTH_FAILED' });
      await s3UnlockE2eeVault(vault, { passphrase: 'password2' });
      expect((await s3SyncVault(vault)).conflictCount).toBe(0);
      expect(await s3ExportSyncKey(vault)).toMatch(/^bereadsync2:/);
      await s3SaveVaultConfig(standard, input);
      const migrated = await s3MigrateVaultToE2ee(standard, { passphrase: 'password3' });
      expect(migrated.recoveryKey).toMatch(/^BRK2-/);
      expect(migrated.config).toMatchObject({ encryptionMode: 'e2ee', e2eeUnlocked: true });
      await s3LockE2eeVault(standard);
      await s3UnlockE2eeVault(standard, { recoveryKey: migrated.recoveryKey });
      expect(await s3ExportSyncKey(standard)).toMatch(/^bereadsync2:/);
    } finally {
      await s3DeleteVaultConfig(vault);
      await s3DeleteVaultConfig(standard);
    }
  });
});
