import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedAgentEvent } from '../types';

const { mockInvoke, FakeChannel } = vi.hoisted(() => {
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

  return {
    mockInvoke: vi.fn(),
    FakeChannel: HoistedFakeChannel,
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  Channel: FakeChannel,
  convertFileSrc: (path: string) => path,
  invoke: mockInvoke,
}));

import {
  acceptAllBlockDiffs,
  acceptBlockDiff,
  cancelAgentTurn,
  deleteEmptyVaultDir,
  exportDiagnosticsLog,
  invalidateCachedAgentSessions,
  patchDocumentBytes,
  rejectBlockDiff,
  savePastedMediaToVault,
  sendAgentTurn,
  setUpdateChannel,
  statVaultFile,
  stripContextFromPrompt,
} from './bridge';

describe('sendAgentTurn Tauri Channel lifecycle', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    FakeChannel.reset();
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

  it('filters turnChannel events by turnId, normalizes turn_diffs, passes surface, and rebinds sessionChannel.onmessage across turns', async () => {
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
          // Emit external_session_bound on the original sessionChannel during turn 2
          FakeChannel.deliver(sessionChId!, {
            index: 1,
            message: {
              type: 'external_session_bound',
              sessionId: 'sess-rebind',
              providerId: 'tivano',
              externalSessionId: 'ext-2',
            },
          });
          FakeChannel.deliver(ch.id, {
            index: 0,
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
    expect(mockInvoke).toHaveBeenCalledWith('export_diagnostics_log', {
      destPath: null,
    });
    expect(exported).toBe('/tmp/beread-diagnostics-2026-12-08.log');

    mockInvoke.mockResolvedValueOnce('/tmp/custom.log');
    const customExported = await exportDiagnosticsLog('/tmp/custom.log');
    expect(mockInvoke).toHaveBeenCalledWith('export_diagnostics_log', {
      destPath: '/tmp/custom.log',
    });
    expect(customExported).toBe('/tmp/custom.log');
  });
});
