import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { renderMarkdownProseSpy, preloadHighlightLanguagesSpy } = vi.hoisted(() => {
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
    window?: Window & { localStorage?: typeof memoryStorage; PointerEvent?: typeof MouseEvent };
    localStorage?: typeof memoryStorage;
  };
  if (typeof g.window !== 'undefined') {
    if (typeof g.window.localStorage?.getItem !== 'function') {
      Object.defineProperty(g.window, 'localStorage', {
        value: memoryStorage,
        configurable: true,
        writable: true,
      });
    }
    if (typeof g.window.PointerEvent === 'undefined' && typeof MouseEvent !== 'undefined') {
      g.window.PointerEvent = MouseEvent;
    }
  }
  return {
    renderMarkdownProseSpy: vi.fn(),
    preloadHighlightLanguagesSpy: vi.fn(),
  };
});

vi.mock('../editor/markdownRenderer', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../editor/markdownRenderer')
  >();
  renderMarkdownProseSpy.mockImplementation(actual.renderMarkdownProse);
  return {
    ...actual,
    renderMarkdownProse: renderMarkdownProseSpy,
  };
});

vi.mock('../editor/hljs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor/hljs')>();
  preloadHighlightLanguagesSpy.mockImplementation(
    actual.preloadHighlightLanguages
  );
  return {
    ...actual,
    preloadHighlightLanguages: preloadHighlightLanguagesSpy,
  };
});

import { AiAssistant } from './AiAssistant';
import { AiAssistantPanel, splitStreamingMarkdownBlocks } from './AiAssistantPanel';
import { ContextMenu } from './ContextMenu';
import { OutlineToc } from './OutlineToc';
import { VaultSwitcherPopover } from './VaultSwitcherPopover';
import {
  clearAiTypingActivity,
  notifyAiTypingActivity,
} from '../utils/aiTypingActivity';
import {
  AGENT_PREFS_STORAGE_KEY,
  ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
  useAgentStore,
  type AgentMessage,
  type AssistantLayoutMode,
} from '../stores/agentStore';
import { useVaultStore } from '../stores/vaultStore';
import type { FileBlockDiffs, TreeNode } from '../types';

const INITIAL_AGENT_STATE = useAgentStore.getState();
const INITIAL_VAULT_STATE = useVaultStore.getState();

beforeAll(() => {
  if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
});

function setupBaseStores(options?: {
  assistantOpen?: boolean;
  defaultAssistantLayout?: AssistantLayoutMode;
  assistantLayout?: AssistantLayoutMode;
  assistantSidebarWidth?: number;
  isStreaming?: boolean;
  activeTurnId?: string | null;
  messages?: AgentMessage[];
  turnDiffsByTurnId?: Record<string, FileBlockDiffs[]>;
  lastError?: { message: string; recoverable: boolean; retryPrompt?: string } | null;
  activePath?: string | null;
  vaultPath?: string;
  tree?: TreeNode[];
}) {
  const vaultPath = options?.vaultPath ?? '/Users/me/Vault';
  const activePath =
    options && 'activePath' in options
      ? options.activePath ?? null
      : `${vaultPath}/doc.md`;

  useVaultStore.setState({
    vaultPath,
    vaultName: 'Vault',
    activePath,
    tree: options?.tree ?? [],
    shortcutOverrides: {},
  });

  useAgentStore.setState({
    assistantOpen: options?.assistantOpen ?? true,
    defaultAssistantLayout: options?.defaultAssistantLayout ?? 'floating',
    assistantLayout: options?.assistantLayout ?? 'floating',
    assistantSidebarWidth:
      options?.assistantSidebarWidth ?? ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
    capsuleOpen: false,
    capsuleActiveTurnId: null,
    isStreaming: options?.isStreaming ?? false,
    activeTurnId: options?.activeTurnId ?? null,
    messages: options?.messages ?? [],
    turnDiffsByTurnId: options?.turnDiffsByTurnId ?? {},
    pendingPermissions: [],
    lastError: options?.lastError ?? null,
    providers: [
      {
        id: 'claude',
        label: 'Claude Code (CLI)',
        available: true,
      },
      {
        id: 'tivano',
        label: 'Tivano',
        available: true,
      },
    ],
    activeProvider: 'claude',
    modelByProvider: { claude: null },
    contextChips: activePath
      ? [{ id: `active_doc:${activePath}`, kind: 'active_doc', path: activePath }]
      : [],
  });
}

function mockAnimationFrames() {
  const rafCallbacks = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const rafSpy = vi
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation((cb: FrameRequestCallback) => {
      const id = nextId++;
      rafCallbacks.set(id, cb);
      return id;
    });
  const cancelRafSpy = vi
    .spyOn(window, 'cancelAnimationFrame')
    .mockImplementation((id: number) => {
      rafCallbacks.delete(id);
    });
  const flushRaf = (time = 16) => {
    const pending = Array.from(rafCallbacks.values());
    rafCallbacks.clear();
    act(() => {
      for (const cb of pending) cb(time);
    });
  };
  const restore = () => {
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
  };
  return { rafCallbacks, rafSpy, cancelRafSpy, flushRaf, restore };
}

describe('AiAssistant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage?.removeItem?.(AGENT_PREFS_STORAGE_KEY);
  });

  afterEach(() => {
    cleanup();
    document.body.classList.remove('is-resizing-ai');
    window.localStorage?.removeItem?.(AGENT_PREFS_STORAGE_KEY);
    useAgentStore.setState(INITIAL_AGENT_STATE, true);
    useVaultStore.setState(INITIAL_VAULT_STATE, true);
  });

  it('folds tool calls by default and renders humanized rows + failure summary when expanded', async () => {
    setupBaseStores({
      messages: [
        {
          id: 'ai-1',
          role: 'assistant',
          turnId: 'turn-1',
          displayContent: '',
          turnStatus: 'error',
          toolCalls: [
            {
              callId: 'c1',
              toolName: 'read_file',
              inputPreview: '{"path":"/Users/me/Vault/doc.md"}',
              done: true,
              ok: true,
              summary: 'Read 120 bytes',
            },
            {
              callId: 'c2',
              toolName: 'write_file',
              inputPreview: '{"path":"/Users/me/Vault/doc.md"}',
              done: true,
              ok: false,
              summary: 'Permission denied by user policy',
            },
          ],
        },
      ],
    });

    const { container } = render(<AiAssistant />);
    const toggleBtn = await screen.findByRole(
      'button',
      { name: /已执行 2 步工具（1 项失败）/ },
      { timeout: 4000 }
    );
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Permission denied by user policy')).toBeNull();

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Permission denied by user policy')).toBeTruthy();
    expect(screen.queryByText('Read 120 bytes')).toBeNull();
    expect(container.querySelectorAll('.beread-tool-step-summary')).toHaveLength(1);
    expect(container.textContent).toContain('读取');
    expect(container.textContent).toContain('写入');
    expect(container.textContent).not.toContain('{"path"');
  });

  it('renders honest status notes for cancelled, empty, and error turns without displayContent', async () => {
    setupBaseStores({
      messages: [
        {
          id: 'ai-cancelled',
          role: 'assistant',
          turnId: 't-cancel',
          displayContent: '',
          turnStatus: 'cancelled',
        },
        {
          id: 'ai-empty',
          role: 'assistant',
          turnId: 't-empty',
          displayContent: '',
          turnStatus: 'empty',
        },
        {
          id: 'ai-error',
          role: 'assistant',
          turnId: 't-err',
          displayContent: '',
          turnStatus: 'error',
        },
      ],
      lastError: null,
    });

    render(<AiAssistant />);
    expect(await screen.findByText('已停止生成')).toBeTruthy();
    expect(screen.getByText('本轮未产生回复或文档修改')).toBeTruthy();
    expect(screen.getByText('本轮执行失败')).toBeTruthy();
  });

  it('only renders retry button on error banner when retryPrompt is present', async () => {
    setupBaseStores({
      lastError: {
        message: 'Provider disconnected',
        recoverable: true,
      },
    });

    const { rerender } = render(<AiAssistant />);
    expect(await screen.findByText('Provider disconnected')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();

    act(() => {
      useAgentStore.setState({
        lastError: {
          message: 'Provider disconnected',
          recoverable: true,
          retryPrompt: 'Please retry this',
        },
      });
    });
    rerender(<AiAssistant />);
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('uses unified 接受 and 撤回 labels for inline diff cards and disables model switcher while streaming', async () => {
    setupBaseStores({
      isStreaming: false,
      messages: [
        {
          id: 'ai-diff',
          role: 'assistant',
          turnId: 'turn-diff',
          displayContent: '已修订段落。',
          turnStatus: 'complete',
        },
      ],
      turnDiffsByTurnId: {
        'turn-diff': [
          {
            path: '/Users/me/Vault/doc.md',
            relPath: 'doc.md',
            diffs: [
              {
                blockId: 'blk-1',
                blockIndex: 0,
                kind: 'modified',
                blockType: 'markdown',
                oldStartByte: 0,
                oldEndByte: 5,
                newStartByte: 0,
                newEndByte: 7,
                oldText: 'Hello',
                newText: 'Updated',
              },
            ],
          },
        ],
      },
    });

    const { container } = render(<AiAssistant />);
    expect(await screen.findByRole('button', { name: '接受' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '撤回' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '拒绝' })).toBeNull();

    const modelBtn = container.querySelector<HTMLButtonElement>('.beread-model-capsule');
    expect(modelBtn).not.toBeNull();
    expect(modelBtn!.disabled).toBe(false);

    act(() => {
      useAgentStore.setState({ isStreaming: true, activeTurnId: 'turn-live' });
    });
    expect(modelBtn!.disabled).toBe(true);
  });

  it('matches vault-relative paths for @ mentions including .mdx/.markdown and preserves surrounding text', async () => {
    setupBaseStores({
      vaultPath: '/Users/me/Vault',
      tree: [
        {
          name: 'notes',
          path: '/Users/me/Vault/notes',
          isDir: true,
          children: [
            {
              name: 'guide.mdx',
              path: '/Users/me/Vault/notes/guide.mdx',
              isDir: false,
            },
            {
              name: 'spec.markdown',
              path: '/Users/me/Vault/notes/spec.markdown',
              isDir: false,
            },
          ],
        },
      ],
    });

    render(<AiAssistant />);
    const textarea = (await screen.findByPlaceholderText(
      /让 AI 修改或解释/
    )) as HTMLTextAreaElement;

    // Vault root prefix "/Users/me/Vault" should not match "@me" and shows empty state
    fireEvent.change(textarea, {
      target: { value: 'Check @me please', selectionStart: 9 },
    });
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.getByText('无匹配文件')).toBeTruthy();

    // Typing @guide in the middle of text should show vault-relative path
    fireEvent.change(textarea, {
      target: { value: 'Compare @guide with summary', selectionStart: 14 },
    });
    const option = screen.getByRole('option', { name: '@notes/guide.mdx' });
    expect(option).toBeTruthy();

    fireEvent.click(option);
    expect(textarea.value).toBe('Compare with summary');
    expect(
      useAgentStore
        .getState()
        .contextChips.some(
          (c) => c.kind === 'file' && c.path === '/Users/me/Vault/notes/guide.mdx'
        )
    ).toBe(true);
  });

  it('clears active_doc context chip when activeFilePath becomes null', async () => {
    setupBaseStores({ activePath: '/Users/me/Vault/doc.md' });
    render(<AiAssistant />);
    await screen.findByLabelText('AI 助手面板');

    expect(
      useAgentStore.getState().contextChips.some((c) => c.kind === 'active_doc')
    ).toBe(true);

    act(() => {
      useVaultStore.setState({ activePath: null });
    });

    expect(
      useAgentStore.getState().contextChips.some((c) => c.kind === 'active_doc')
    ).toBe(false);
  });

  it.each([
    { turnStatus: 'complete', expectedVisible: true },
    { turnStatus: 'error', expectedVisible: false },
    { turnStatus: 'cancelled', expectedVisible: false },
  ] as const)(
    'handles background orb completion toast for $turnStatus turns',
    ({ turnStatus, expectedVisible }) => {
      setupBaseStores({
        assistantOpen: false,
        isStreaming: true,
        activeTurnId: 'turn-status',
        messages: [
          {
            id: 'ai-status',
            role: 'assistant',
            turnId: 'turn-status',
            displayContent: '回复',
            turnStatus: 'streaming',
          },
        ],
      });

      const { container } = render(<AiAssistant />);

      act(() => {
        useAgentStore.setState({
          isStreaming: false,
          activeTurnId: null,
          messages: [
            {
              id: 'ai-status',
              role: 'assistant',
              turnId: 'turn-status',
              displayContent: '回复',
              turnStatus,
            },
          ],
        });
      });

      const toastEl = container.querySelector('.beread-orb-toast');
      expect(toastEl).not.toBeNull();
      expect(toastEl!.classList.contains('is-visible')).toBe(expectedVisible);
      if (turnStatus === 'complete') {
        expect(screen.getByText('已完成')).toBeTruthy();
      }
    }
  );

  it('suppresses background orb completion toast when finished turn belongs to surface capsule', () => {
    setupBaseStores({
      assistantOpen: false,
      isStreaming: true,
      activeTurnId: 'turn-capsule',
      messages: [
        {
          id: 'ai-cap',
          role: 'assistant',
          turnId: 'turn-capsule',
          surface: 'capsule',
          displayContent: '胶囊回复',
          turnStatus: 'streaming',
        },
      ],
    });

    const { container } = render(<AiAssistant />);

    act(() => {
      useAgentStore.setState({
        isStreaming: false,
        activeTurnId: null,
        messages: [
          {
            id: 'ai-cap',
            role: 'assistant',
            turnId: 'turn-capsule',
            surface: 'capsule',
            displayContent: '胶囊回复',
            turnStatus: 'complete',
          },
        ],
      });
    });

    const toastEl = container.querySelector('.beread-orb-toast');
    expect(toastEl).not.toBeNull();
    expect(toastEl!.classList.contains('is-visible')).toBe(false);
  });

  it('incrementally renders streaming Markdown blocks and keeps fenced code blocks spanning chunks intact', async () => {
    const chunk1 = 'Intro paragraph.\n\n```ts\nconst a = 1;\n\n';
    const chunk2 = `${chunk1}const b = 2;\n`;
    const chunk3 = `${chunk2}\`\`\`\n\nClosing note`;
    const chunk4 = `${chunk3} updated.`;

    setupBaseStores({
      assistantOpen: true,
      isStreaming: true,
      activeTurnId: 'turn-inc',
      messages: [
        {
          id: 'ai-inc',
          role: 'assistant',
          turnId: 'turn-inc',
          displayContent: chunk1,
          turnStatus: 'streaming',
        },
      ],
    });

    const { container } = render(<AiAssistant />);
    const getBody = () => container.querySelector('.beread-assistant-body');
    await waitFor(() => {
      expect(getBody()?.textContent).toContain('Intro paragraph.');
    });
    expect(getBody()?.querySelectorAll('pre code')).toHaveLength(1);
    expect(getBody()?.querySelector('pre code')?.textContent).toContain('const a = 1;');
    const committedIntroEl = getBody()?.querySelector<HTMLElement>(
      '.beread-assistant-stream-block'
    );
    expect(committedIntroEl).not.toBeNull();

    // Chunk 2 extends the open fenced code block (after an internal blank line):
    // committed intro paragraph must NOT be re-rendered or replaced in the DOM.
    renderMarkdownProseSpy.mockClear();
    act(() => {
      useAgentStore.setState({
        messages: [
          {
            id: 'ai-inc',
            role: 'assistant',
            turnId: 'turn-inc',
            displayContent: chunk2,
            turnStatus: 'streaming',
          },
        ],
      });
    });

    const chunk2Inputs = renderMarkdownProseSpy.mock.calls.map((c) => c[0]);
    expect(chunk2Inputs.some((s) => String(s).includes('Intro paragraph.'))).toBe(false);
    expect(chunk2Inputs).toEqual(['```ts\nconst a = 1;\n\nconst b = 2;\n']);
    expect(getBody()?.querySelector('.beread-assistant-stream-block')).toBe(
      committedIntroEl
    );
    expect(getBody()?.querySelectorAll('pre code')).toHaveLength(1);
    expect(getBody()?.querySelector('pre code')?.textContent).toContain('const a = 1;');
    expect(getBody()?.querySelector('pre code')?.textContent).toContain('const b = 2;');

    // Chunk 3 closes the fence and starts a trailing paragraph:
    // intro paragraph still cached and untouched; code block commits and trailing paragraph renders.
    renderMarkdownProseSpy.mockClear();
    act(() => {
      useAgentStore.setState({
        messages: [
          {
            id: 'ai-inc',
            role: 'assistant',
            turnId: 'turn-inc',
            displayContent: chunk3,
            turnStatus: 'streaming',
          },
        ],
      });
    });

    const chunk3Inputs = renderMarkdownProseSpy.mock.calls.map((c) => c[0]);
    expect(chunk3Inputs.some((s) => String(s).includes('Intro paragraph.'))).toBe(false);
    expect(chunk3Inputs).toEqual([
      '```ts\nconst a = 1;\n\nconst b = 2;\n```',
      'Closing note',
    ]);
    const chunk3Blocks = getBody()?.querySelectorAll('.beread-assistant-stream-block');
    expect(chunk3Blocks?.[0]).toBe(committedIntroEl);
    const committedCodeEl = chunk3Blocks?.[1] ?? null;
    expect(committedCodeEl).not.toBeNull();
    expect(getBody()?.textContent).toContain('Closing note');

    // Chunk 4 only updates trailing paragraph: neither intro nor committed code block re-renders or replaces its DOM node.
    renderMarkdownProseSpy.mockClear();
    act(() => {
      useAgentStore.setState({
        messages: [
          {
            id: 'ai-inc',
            role: 'assistant',
            turnId: 'turn-inc',
            displayContent: chunk4,
            turnStatus: 'streaming',
          },
        ],
      });
    });

    expect(renderMarkdownProseSpy.mock.calls).toEqual([
      [
        'Closing note updated.',
        expect.objectContaining({
          deferCodeHighlight: true,
          enableAiFileLinks: true,
          isNoteResolved: expect.any(Function),
        }),
      ],
    ]);
    const chunk4Blocks = getBody()?.querySelectorAll('.beread-assistant-stream-block');
    expect(chunk4Blocks?.[0]).toBe(committedIntroEl);
    expect(chunk4Blocks?.[1]).toBe(committedCodeEl);

    // Finalizing stream awaits highlight preload then performs a single full render pass without deferCodeHighlight.
    renderMarkdownProseSpy.mockClear();
    await act(async () => {
      useAgentStore.setState({
        isStreaming: false,
        activeTurnId: null,
        messages: [
          {
            id: 'ai-inc',
            role: 'assistant',
            turnId: 'turn-inc',
            displayContent: chunk4,
            turnStatus: 'complete',
          },
        ],
      });
    });

    await waitFor(() => {
      expect(renderMarkdownProseSpy.mock.calls).toEqual([
        [
          chunk4,
          expect.objectContaining({
            enableAiFileLinks: true,
            isNoteResolved: expect.any(Function),
          }),
        ],
      ]);
    });
    expect(getBody()?.querySelector('.beread-assistant-stream-block')).toBeNull();
    expect(getBody()?.textContent).toContain('Intro paragraph.');
    expect(getBody()?.querySelectorAll('pre code')).toHaveLength(1);
    expect(getBody()?.textContent).toContain('Closing note updated.');
  });

  it('defers mounting AiAssistantPanel until assistantOpen becomes true and keeps it mounted after closing', async () => {
    setupBaseStores({ assistantOpen: false });
    const { container } = render(<AiAssistant />);

    expect(container.querySelector('.beread-orb-btn')).not.toBeNull();
    expect(container.querySelector('.beread-assistant-panel')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '问 AI (⌘J)' }));

    const panel = await screen.findByLabelText('AI 助手面板');
    expect(panel.classList.contains('is-open')).toBe(true);
    expect(panel.getAttribute('aria-hidden')).toBe('false');

    act(() => {
      useAgentStore.getState().closeAssistant();
    });

    expect(container.querySelector('.beread-assistant-panel')).not.toBeNull();
    expect(panel.classList.contains('is-open')).toBe(false);
    expect(panel.getAttribute('aria-hidden')).toBe('true');
  });

  it('updates orb aria-label and kbd badge dynamically from toggleAiAssistant shortcutOverrides', () => {
    setupBaseStores({ assistantOpen: false });
    const { container } = render(<AiAssistant />);

    expect(screen.getByRole('button', { name: '问 AI (⌘J)' })).toBeTruthy();
    expect(container.querySelector('.beread-orb-tooltip kbd')?.textContent).toBe('⌘J');

    act(() => {
      useVaultStore.setState({
        shortcutOverrides: { toggleAiAssistant: 'Mod+Shift+KeyK' },
      });
    });
    expect(screen.getByRole('button', { name: '问 AI (⌘⇧K)' })).toBeTruthy();
    expect(container.querySelector('.beread-orb-tooltip kbd')?.textContent).toBe('⌘⇧K');

    act(() => {
      useVaultStore.setState({
        shortcutOverrides: { toggleAiAssistant: null },
      });
    });
    expect(screen.getByRole('button', { name: '问 AI' })).toBeTruthy();
    expect(container.querySelector('.beread-orb-tooltip kbd')).toBeNull();
  });

  it('renders 完全访问 permission capsule by default, opens 访问权限 menu on click, and switches to 仅当前库', async () => {
    setupBaseStores();
    render(<AiAssistant />);

    const permissionBtn = await screen.findByRole('button', {
      name: '选择访问权限',
    });
    expect(permissionBtn.textContent).toContain('完全访问');
    expect(permissionBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu', { name: '选择访问权限' })).toBeNull();

    fireEvent.click(permissionBtn);

    const menu = screen.getByRole('menu', { name: '选择访问权限' });
    expect(permissionBtn.getAttribute('aria-expanded')).toBe('true');
    expect(menu.textContent).toContain('访问权限');

    const fullAccessOption = screen.getByRole('menuitemradio', {
      name: /完全访问/,
    });
    const vaultOnlyOption = screen.getByRole('menuitemradio', {
      name: /仅当前库/,
    });
    expect(fullAccessOption.getAttribute('aria-checked')).toBe('true');
    expect(vaultOnlyOption.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(vaultOnlyOption);

    expect(useAgentStore.getState().permissionMode).toBe('vault_only');
    expect(screen.queryByRole('menu', { name: '选择访问权限' })).toBeNull();
    expect(permissionBtn.getAttribute('aria-expanded')).toBe('false');
    expect(permissionBtn.textContent).toContain('仅当前库');
  });

  it('closes the permission menu on Escape without closing the assistant panel', async () => {
    setupBaseStores();
    render(<AiAssistant />);

    const permissionBtn = await screen.findByRole('button', {
      name: '选择访问权限',
    });
    fireEvent.click(permissionBtn);
    expect(screen.getByRole('menu', { name: '选择访问权限' })).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.queryByRole('menu', { name: '选择访问权限' })).toBeNull();
    expect(permissionBtn.getAttribute('aria-expanded')).toBe('false');
    expect(useAgentStore.getState().assistantOpen).toBe(true);
  });

  it('disables 完全访问 and shows 仅当前库 when older Tivano lacks full-access capabilities', async () => {
    setupBaseStores();
    useAgentStore.setState({
      activeProvider: 'tivano',
      permissionMode: 'full_access',
      providers: [
        {
          id: 'tivano',
          label: 'Tivano',
          available: true,
          capabilities: {
            supportsResume: true,
            supportsModelSwitch: true,
            supportsFullAccess: false,
            supportsSystemPrompt: false,
          },
        },
      ],
    });
    render(<AiAssistant />);

    const permissionBtn = await screen.findByRole('button', {
      name: '选择访问权限',
    });
    expect(permissionBtn.textContent).toContain('仅当前库');

    fireEvent.click(permissionBtn);

    const fullAccessOption = screen.getByRole('menuitemradio', {
      name: /完全访问/,
    }) as HTMLButtonElement;
    expect(fullAccessOption.disabled).toBe(true);
    expect(fullAccessOption.textContent).toContain('需更新 Tivano');
  });

  it('shows live running summary and settled humanized summary for folded tool calls', async () => {
    setupBaseStores({
      isStreaming: true,
      activeTurnId: 'turn-tools',
      messages: [
        {
          id: 'ai-tools',
          role: 'assistant',
          turnId: 'turn-tools',
          displayContent: '',
          turnStatus: 'streaming',
          toolCalls: [
            {
              callId: 't1',
              toolName: 'read',
              inputPreview: '{"path":"/Users/me/Vault/1. Now/Guide.md"}',
              done: true,
              ok: true,
            },
            {
              callId: 't2',
              toolName: 'command',
              inputPreview: '{"command":"rg -n overview /Users/me/Vault/docs"}',
              done: false,
              ok: true,
            },
          ],
        },
      ],
    });

    const { container } = render(<AiAssistant />);
    const liveToggle = await screen.findByRole('button', { name: /正在执行/ });
    expect(liveToggle.textContent).toContain('2 步');
    expect(liveToggle.querySelector('.beread-step-spinner')).not.toBeNull();

    // Settle both tools -> concise humanized summary while remaining collapsed
    act(() => {
      useAgentStore.setState({
        isStreaming: false,
        activeTurnId: null,
        messages: [
          {
            id: 'ai-tools',
            role: 'assistant',
            turnId: 'turn-tools',
            displayContent: 'Done',
            turnStatus: 'complete',
            toolCalls: [
              {
                callId: 't1',
                toolName: 'read',
                inputPreview: '{"path":"/Users/me/Vault/1. Now/Guide.md"}',
                done: true,
                ok: true,
              },
              {
                callId: 't2',
                toolName: 'command',
                inputPreview: '{"command":"ls -la /Users/demo/project"}',
                done: true,
                ok: true,
              },
            ],
          },
        ],
      });
    });

    const settledToggle = screen.getByRole('button', {
      name: /读取 1 个文件 · 执行 1 条命令/,
    });
    expect(settledToggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.beread-tool-steps')).toBeNull();

    fireEvent.click(settledToggle);
    const stepsEl = container.querySelector('.beread-tool-steps')!;
    expect(stepsEl).not.toBeNull();
    expect(stepsEl.textContent).toContain('读取');
    expect(stepsEl.textContent).toContain('1. Now/Guide.md');
    expect(stepsEl.textContent).toContain('命令');
    expect(stepsEl.textContent).toContain('ls -la ~/project');
  });

  it('opens vault file:// chips, supports middle/cmd click for newTab, and reveals external file:// links in Finder', async () => {
    const openFileAtTarget = vi.fn().mockResolvedValue(undefined);
    const revealInFinder = vi.fn().mockResolvedValue(undefined);
    const notifyStatus = vi.fn();

    setupBaseStores({
      vaultPath: '/Users/me/Vault',
      tree: [
        {
          name: '1. Now',
          path: '/Users/me/Vault/1. Now',
          isDir: true,
          children: [
            {
              name: 'Guide.md',
              path: '/Users/me/Vault/1. Now/Guide.md',
              isDir: false,
              isMarkdown: true,
            },
          ],
        },
      ],
      messages: [
        {
          id: 'ai-links',
          role: 'assistant',
          turnId: 'turn-links',
          displayContent:
            'See [Guide.md](file:///Users/me/Vault/1.%20Now/Guide.md#L6-L9), [RootNote](/1.%20Now/Guide.md#L4), [Literal](file:///Users/me/Vault/1.%20Now/report%2520v1.md#L2), [RelLiteral](/1.%20Now/report%2520v1.md), [[Guide#Overview]], and [External.md](file:///Users/me/Outside/External.md).',
          turnStatus: 'complete',
        },
      ],
    });
    useVaultStore.setState({ openFileAtTarget, revealInFinder, notifyStatus });

    const { container } = render(<AiAssistant />);
    await screen.findByText('Guide.md');

    const chips = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('a.beread-ai-file-chip')
    );
    expect(chips).toHaveLength(5);

    // Left-click vault-contained chip opens at line 6
    fireEvent.click(chips[0]);
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/Users/me/Vault/1. Now/Guide.md',
      { line: 6, newTab: false }
    );

    // Cmd+click opens in new tab
    openFileAtTarget.mockClear();
    fireEvent.click(chips[0], { metaKey: true });
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/Users/me/Vault/1. Now/Guide.md',
      { line: 6, newTab: true }
    );

    // Middle-click (auxclick button 1) opens in new tab
    openFileAtTarget.mockClear();
    fireEvent(
      chips[0],
      new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
    );
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/Users/me/Vault/1. Now/Guide.md',
      { line: 6, newTab: true }
    );

    // Vault-root Markdown link `/1.%20Now/Guide.md#L4` resolves inside vault instead of revealInFinder
    openFileAtTarget.mockClear();
    revealInFinder.mockClear();
    fireEvent.click(chips[1]);
    expect(revealInFinder).not.toHaveBeenCalled();
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/Users/me/Vault/1. Now/Guide.md',
      { line: 4, newTab: false }
    );

    // Literal `%20` filename encoded as `%2520` is decoded exactly once (both file:// and md-link)
    openFileAtTarget.mockClear();
    fireEvent.click(chips[2]);
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/Users/me/Vault/1. Now/report%20v1.md',
      { line: 2, newTab: false }
    );
    openFileAtTarget.mockClear();
    fireEvent.click(chips[3]);
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/Users/me/Vault/1. Now/report%20v1.md',
      { newTab: false }
    );

    // Wikilink opens with headingSlug
    openFileAtTarget.mockClear();
    const wikilink = container.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target]'
    )!;
    fireEvent.click(wikilink);
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/Users/me/Vault/1. Now/Guide.md',
      { headingSlug: 'overview', newTab: false }
    );

    // Outside-vault file:// chip reveals in Finder + shows status notice
    openFileAtTarget.mockClear();
    fireEvent.click(chips[4]);
    expect(openFileAtTarget).not.toHaveBeenCalled();
    expect(revealInFinder).toHaveBeenCalledWith('/Users/me/Outside/External.md');
    expect(notifyStatus).toHaveBeenCalledWith(
      expect.stringContaining('External.md')
    );
  });

  it('displays only the model name on the composer model pill, omits provider switcher from model menu, and shows settings guidance in tooltip', async () => {
    setupBaseStores();
    useAgentStore.setState({
      activeProvider: 'tivano',
      modelByProvider: { tivano: 'demo/gemini-4-hydrogen' },
      providers: [
        {
          id: 'claude',
          label: 'Claude Code (CLI)',
          available: true,
        },
        {
          id: 'tivano',
          label: 'Tivano',
          available: true,
          models: [
            { id: 'demo/sonnet', label: 'Sonnet', isDefault: true },
            {
              id: 'demo/gemini-4-hydrogen',
              label: 'Gemini 4 Hydrogen',
              isDefault: false,
            },
          ],
        },
      ],
    });

    const { container } = render(<AiAssistant />);
    const modelBtn = (await screen.findByRole('button', {
      name: 'Tivano · Gemini 4 Hydrogen',
    })) as HTMLButtonElement;
    expect(modelBtn.textContent?.trim()).toBe('Gemini 4 Hydrogen');
    expect(modelBtn.getAttribute('title')).toBe(
      'Tivano · Gemini 4 Hydrogen（在设置 → AI 助手中切换助手）'
    );

    fireEvent.click(modelBtn);
    const menu = screen.getByRole('menu', { name: '选择模型' });
    expect(screen.queryByRole('menu', { name: '选择助手与模型' })).toBeNull();
    expect(menu.querySelector('.beread-menu-section-title')).toBeNull();
    expect(menu.querySelector('.beread-menu-divider')).toBeNull();
    expect(menu.textContent).not.toContain('助手');
    expect(menu.textContent).not.toContain('Claude Code (CLI)');
    expect(menu.textContent).toContain('默认');
    expect(menu.textContent).toContain('Sonnet');
    expect(menu.textContent).toContain('Gemini 4 Hydrogen');
    expect(container.querySelector('.beread-model-capsule-label')?.textContent).toBe(
      'Gemini 4 Hydrogen'
    );

    act(() => {
      useAgentStore.setState({ isStreaming: true, activeTurnId: 'turn-stream-title' });
    });
    expect(modelBtn.getAttribute('title')).toBe('等待当前回复完成后切换模型');
  });

  it('renders 8-provider unavailable setup hints, invokes onOpenAiSettings on click, and locks builtin permission capsule to 仅当前库', () => {
    const onOpenAiSettings = vi.fn();
    setupBaseStores({ assistantOpen: true });

    const cases = [
      {
        id: 'builtin' as const,
        label: 'BeRead 内置助手',
        expectedText:
          '尚未配置内置助手模型服务（支持 OpenRouter 一键登录、本地 Ollama 或 API Key）。',
        expectedBtnLabel: '前往配置',
        expectProviderLabel: false,
      },
      {
        id: 'claude' as const,
        label: 'Claude Code (CLI)',
        expectedText: 'claude',
        expectedBtnLabel: '前往设置',
        expectProviderLabel: true,
      },
      {
        id: 'codex' as const,
        label: 'Codex (CLI)',
        expectedText: 'codex',
        expectedBtnLabel: '前往设置',
        expectProviderLabel: true,
      },
      {
        id: 'agy' as const,
        label: 'Agy (CLI)',
        expectedText: 'agy',
        expectedBtnLabel: '前往设置',
        expectProviderLabel: true,
      },
      {
        id: 'pi' as const,
        label: 'pi (CLI)',
        expectedText: 'pi',
        expectedBtnLabel: '前往设置',
        expectProviderLabel: true,
      },
      {
        id: 'dsh' as const,
        label: 'DSH (CLI)',
        expectedText: 'dsh',
        expectedBtnLabel: '前往设置',
        expectProviderLabel: true,
      },
      {
        id: 'tivano' as const,
        label: 'Tivano',
        expectedText: '需要安装并更新 Tivano',
        expectedBtnLabel: '前往设置',
        expectProviderLabel: true,
      },
      {
        id: 'custom_acp' as const,
        label: '自定义 ACP 助手',
        expectedText: '尚未配置自定义 ACP 助手的启动命令。',
        expectedBtnLabel: '前往配置',
        expectProviderLabel: false,
      },
    ];

    for (const item of cases) {
      cleanup();
      onOpenAiSettings.mockClear();
      useAgentStore.setState({
        activeProvider: item.id,
        providers: [{ id: item.id, label: item.label, available: false }],
      });

      const { container } = render(
        <AiAssistantPanel assistantOpen onOpenAiSettings={onOpenAiSettings} />
      );
      const hint = container.querySelector('.beread-ai-setup-hint');
      expect(hint).not.toBeNull();
      if (item.expectProviderLabel) {
        expect(hint!.textContent).toContain(item.label);
      }
      expect(hint!.textContent).toContain(item.expectedText);

      const settingsLink = container.querySelector<HTMLButtonElement>(
        '.beread-ai-setup-link'
      );
      expect(settingsLink).not.toBeNull();
      expect(settingsLink!.textContent).toBe(item.expectedBtnLabel);
      fireEvent.click(settingsLink!);
      expect(onOpenAiSettings).toHaveBeenCalledTimes(1);
    }

    // Builtin locks permission capsule to 仅当前库 and disables 完全访问
    cleanup();
    useAgentStore.setState({
      activeProvider: 'builtin',
      permissionMode: 'full_access',
      providers: [
        {
          id: 'builtin',
          label: 'BeRead 内置助手',
          available: true,
          capabilities: { supportsFullAccess: false },
        },
      ],
    });
    render(<AiAssistantPanel assistantOpen />);
    const permissionBtn = screen.getByRole('button', { name: '选择访问权限' });
    expect(permissionBtn.textContent).toContain('仅当前库');
    fireEvent.click(permissionBtn);
    const fullAccessOption = screen.getByRole('menuitemradio', {
      name: /完全访问/,
    }) as HTMLButtonElement;
    expect(fullAccessOption.disabled).toBe(true);
    expect(fullAccessOption.textContent).toContain('内置助手仅限当前库');

    // Without onOpenAiSettings callback, the inline button is omitted
    cleanup();
    useAgentStore.setState({
      activeProvider: 'dsh',
      providers: [{ id: 'dsh', label: 'DSH (CLI)', available: false }],
    });
    const { container } = render(<AiAssistantPanel assistantOpen />);
    expect(container.querySelector('.beread-ai-setup-hint')).not.toBeNull();
    expect(container.querySelector('.beread-ai-setup-link')).toBeNull();
  });

  it('supports spaces inside @ mention queries, provider-aware permission badges, matchesFilePath history filter, and avoids false toast after conversation switch', async () => {
    setupBaseStores({
      vaultPath: '/Users/me/Vault',
      activePath: '/Users/me/Vault/1. Now/Doc.md',
      tree: [
        {
          name: '1. Now',
          path: '/Users/me/Vault/1. Now',
          isDir: true,
          children: [
            {
              name: 'Doc.md',
              path: '/Users/me/Vault/1. Now/Doc.md',
              isDir: false,
              isMarkdown: true,
            },
          ],
        },
      ],
    });
    useAgentStore.setState({
      activeProvider: 'claude',
      providers: [
        {
          id: 'claude',
          label: 'Claude Code (CLI)',
          available: true,
          capabilities: { supportsFullAccess: false },
        },
      ],
      conversations: [
        {
          id: 'conv-rel',
          title: 'Relative doc chat',
          createdAt: 1,
          updatedAt: 2,
          providerId: 'claude',
          model: null,
          externalSessionIds: {},
          associatedDocs: ['1. Now/Doc.md'],
          messages: [{ id: 'u1', role: 'user', displayContent: 'Hello' }],
        },
      ],
    });

    const { container: panelContainer } = render(<AiAssistant />);
    const textarea = (await screen.findByPlaceholderText(
      /让 AI 修改或解释/
    )) as HTMLTextAreaElement;

    // Spaces inside @ mention query match "1. Now/Doc.md"
    fireEvent.change(textarea, {
      target: { value: 'Check @1. Now/Doc', selectionStart: 17 },
    });
    expect(
      screen.getByRole('option', { name: '@1. Now/Doc.md' })
    ).toBeTruthy();

    // Non-Tivano provider lacking full access shows provider-aware badge
    fireEvent.click(screen.getByRole('button', { name: '选择访问权限' }));
    const fullAccessOption = screen.getByRole('menuitemradio', {
      name: /完全访问/,
    });
    expect(fullAccessOption.textContent).toContain('Claude Code (CLI) 暂不支持');
    expect(fullAccessOption.textContent).not.toContain('Tivano');

    // History "当前文档" filter matches vault-relative associatedDocs via matchesFilePath
    const historyTrigger = panelContainer.querySelector<HTMLButtonElement>(
      '.beread-history-trigger'
    )!;
    fireEvent.click(historyTrigger);
    fireEvent.click(screen.getByRole('tab', { name: '当前文档' }));
    expect(screen.getByText('Relative doc chat')).toBeTruthy();

    // Switching conversation while collapsed does not trigger a false toast from an unrelated completed turn
    cleanup();
    setupBaseStores({
      assistantOpen: false,
      isStreaming: true,
      activeTurnId: 'turn-in-conv-a',
      messages: [
        {
          id: 'a-live',
          role: 'assistant',
          turnId: 'turn-in-conv-a',
          displayContent: 'Streaming...',
          turnStatus: 'streaming',
        },
      ],
    });
    const { container } = render(<AiAssistant />);
    act(() => {
      useAgentStore.setState({
        isStreaming: false,
        activeTurnId: null,
        activeConversationId: 'conv-b',
        messages: [
          {
            id: 'b-old',
            role: 'assistant',
            turnId: 'turn-old-in-conv-b',
            displayContent: 'Old reply',
            turnStatus: 'complete',
          },
        ],
      });
    });
    const toastEl = container.querySelector('.beread-orb-toast');
    expect(toastEl?.classList.contains('is-visible')).toBe(false);
  });

  it('renders the AI-1 brand-blue duotone icon in the orb FAB, header trigger, and empty state badge', async () => {
    setupBaseStores({
      assistantOpen: true,
      isStreaming: false,
      messages: [],
    });

    const { container } = render(<AiAssistant />);
    await screen.findByLabelText('AI 助手面板');

    const assertAi1Icon = (svg: SVGSVGElement | null, expectedSize: string) => {
      expect(svg).not.toBeNull();
      expect(svg!.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(svg!.getAttribute('width')).toBe(expectedSize);
      expect(svg!.getAttribute('height')).toBe(expectedSize);
      expect(svg!.getAttribute('data-icon')).toBe('ai-1');
      // Must never carry monochrome chrome classes that override duotone brand-blue fills
      expect(svg!.querySelector('.beread-ic-tone, .beread-ic-hier')).toBeNull();
      // Brand-blue astral spark + satellite spark dot
      const accentFillCount = svg!.querySelectorAll(
        '[fill="var(--beread-ai-icon-accent, var(--beread-accent-primary))"]'
      ).length;
      expect(accentFillCount).toBe(3);
      const accentStroke = svg!.querySelector(
        'path[stroke="var(--beread-ai-icon-accent, var(--beread-accent-primary))"]'
      );
      expect(accentStroke).not.toBeNull();
      const satelliteDot = svg!.querySelector('circle[cx="19.8"][cy="12.2"]');
      expect(satelliteDot).not.toBeNull();
    };

    const orbIcon = container.querySelector<SVGSVGElement>(
      '.beread-orb-btn svg.beread-orb-icon'
    );
    assertAi1Icon(orbIcon, '20');

    const headerIcon = container.querySelector<SVGSVGElement>(
      '.beread-history-trigger svg.beread-history-trigger-icon'
    );
    assertAi1Icon(headerIcon, '16');

    const emptyBadge = container.querySelector<HTMLElement>(
      '.beread-assistant-empty .beread-assistant-empty-badge'
    );
    expect(emptyBadge).not.toBeNull();
    const emptyIcon = emptyBadge!.querySelector<SVGSVGElement>('svg');
    assertAi1Icon(emptyIcon, '32');

    // Badge renders above the empty-state heading
    const emptyTitle = container.querySelector('.beread-assistant-empty-title');
    expect(emptyTitle).not.toBeNull();
    expect(emptyBadge!.compareDocumentPosition(emptyTitle!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );

    // Streaming dot coexists alongside the AI-1 icon inside the header trigger
    act(() => {
      useAgentStore.setState({ isStreaming: true, activeTurnId: 'turn-stream' });
    });
    expect(
      container.querySelector('.beread-history-trigger svg.beread-history-trigger-icon')
    ).not.toBeNull();
    expect(
      container.querySelector('.beread-history-trigger .beread-header-stream-dot')
    ).not.toBeNull();
  });

  it('toggles between floating panel and docked right sidebar in-session without changing defaultAssistantLayout, preserves draft, and reopens into session sidebar from orb', async () => {
    setupBaseStores({
      assistantOpen: true,
      defaultAssistantLayout: 'floating',
      assistantLayout: 'floating',
      assistantSidebarWidth: 404,
    });

    const { container } = render(<AiAssistant />);
    const dockBtn = await screen.findByRole('button', {
      name: '固定到右侧边栏',
    });
    expect(dockBtn.classList.contains('beread-assistant-layout-btn')).toBe(true);
    expect(dockBtn.getAttribute('title')).toBe('固定到右侧边栏');
    expect(screen.queryByRole('button', { name: '收起' })).toBeNull();

    const textarea = (await screen.findByPlaceholderText(
      /让 AI 修改或解释/
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '保留这段草稿' } });

    fireEvent.click(dockBtn);

    const dockAside = await screen.findByLabelText('AI 助手侧边栏');
    expect(dockAside.tagName).toBe('ASIDE');
    expect(dockAside.classList.contains('beread-assistant-dock')).toBe(true);
    expect(dockAside.style.width).toBe('404px');
    expect(container.querySelector('.beread-assistant-panel.is-docked')).not.toBeNull();
    expect(useAgentStore.getState().assistantLayout).toBe('sidebar');
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY)).toBeNull();

    const dockedTextarea = (await screen.findByPlaceholderText(
      /让 AI 修改或解释/
    )) as HTMLTextAreaElement;
    expect(dockedTextarea.value).toBe('保留这段草稿');

    const floatBtn = screen.getByRole('button', { name: '切换为悬浮窗' });
    expect(floatBtn.getAttribute('title')).toBe('切换为悬浮窗');
    expect(screen.queryByRole('button', { name: '收起' })).toBeNull();

    // Closing while in sidebar mode (via Cmd+J / toggleAssistant) reveals bottom-right orb FAB,
    // persists defaultAssistantLayout (still 'floating') and assistantOpen, and clicking orb reopens into session sidebar
    act(() => {
      useAgentStore.getState().toggleAssistant();
    });
    expect(useAgentStore.getState().assistantOpen).toBe(false);
    expect(useAgentStore.getState().assistantLayout).toBe('sidebar');
    expect(container.querySelector('.beread-assistant-dock')).toBeNull();
    expect(container.querySelector('.beread-assistant-root .beread-orb-btn')).not.toBeNull();
    const persistedAfterClose = JSON.parse(
      window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}'
    );
    expect(persistedAfterClose).toMatchObject({
      defaultAssistantLayout: 'floating',
      assistantOpen: false,
      assistantSidebarWidth: 404,
    });
    expect(persistedAfterClose.assistantLayout).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: '问 AI (⌘J)' }));
    expect(await screen.findByLabelText('AI 助手侧边栏')).toBeTruthy();

    // Switching back to floating preserves open state and clicking outside closes floating panel
    fireEvent.click(screen.getByRole('button', { name: '切换为悬浮窗' }));
    expect(useAgentStore.getState().assistantLayout).toBe('floating');
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('floating');
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(container.querySelector('.beread-assistant-dock')).toBeNull();
    expect(await screen.findByRole('button', { name: '固定到右侧边栏' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '收起' })).toBeNull();

    // Changing defaultAssistantLayout via settings updates live layout immediately and persists defaultAssistantLayout
    act(() => {
      useAgentStore.getState().setDefaultAssistantLayout('sidebar');
    });
    expect(await screen.findByLabelText('AI 助手侧边栏')).toBeTruthy();
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
        .defaultAssistantLayout
    ).toBe('sidebar');

    fireEvent.click(screen.getByRole('button', { name: '切换为悬浮窗' }));
    expect(useAgentStore.getState().assistantLayout).toBe('floating');
    expect(useAgentStore.getState().defaultAssistantLayout).toBe('sidebar');

    fireEvent.pointerDown(document.body);
    expect(useAgentStore.getState().assistantOpen).toBe(false);
  });

  it('intercepts external https:// and mailto: link clicks inside assistant messages', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      setupBaseStores({
        assistantOpen: true,
        messages: [
          {
            id: 'msg-ext-links',
            role: 'assistant',
            displayContent:
              'Visit [Docs](https://example.com/docs) or email [Support](mailto:help@example.com).',
          },
        ],
      });

      const { container } = render(<AiAssistant />);
      const extLink = await waitFor(() => {
        const el = container.querySelector<HTMLAnchorElement>(
          '.beread-assistant-messages a[href="https://example.com/docs"]'
        );
        expect(el).not.toBeNull();
        return el!;
      });
      fireEvent.click(extLink);
      expect(openSpy).toHaveBeenCalledWith(
        'https://example.com/docs',
        '_blank',
        'noopener,noreferrer'
      );

      const mailtoLink = container.querySelector<HTMLAnchorElement>(
        '.beread-assistant-messages a[href="mailto:help@example.com"]'
      )!;
      fireEvent.click(mailtoLink);
      expect(openSpy).toHaveBeenCalledWith(
        'mailto:help@example.com',
        '_blank',
        'noopener,noreferrer'
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('supports pointer-drag resizing (320..560) with body.is-resizing-ai guard and double-click reset to 388 on docked sidebar', async () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      value: 1400,
      configurable: true,
      writable: true,
    });

    try {
      setupBaseStores({
        assistantOpen: true,
        assistantLayout: 'sidebar',
        assistantSidebarWidth: 388,
      });

      render(<AiAssistant />);
      const dockAside = await screen.findByLabelText('AI 助手侧边栏');
      const resizer = screen.getByRole('separator', {
        name: '调整 AI 侧边栏宽度',
      });

      const raf = mockAnimationFrames();
      try {
        fireEvent.pointerDown(resizer, { button: 0, clientX: 1012 });
        expect(document.body.classList.contains('is-resizing-ai')).toBe(true);

        fireEvent.pointerMove(window, { clientX: 900 });
        raf.flushRaf();
        expect(dockAside.style.width).toBe('500px');

        // Clamps above max (560)
        fireEvent.pointerMove(window, { clientX: 700 });
        raf.flushRaf();
        expect(dockAside.style.width).toBe('560px');

        // Clamps below min (320)
        fireEvent.pointerMove(window, { clientX: 1200 });
        raf.flushRaf();
        expect(dockAside.style.width).toBe('320px');

        fireEvent.pointerMove(window, { clientX: 940 });
        fireEvent.pointerUp(window);

        expect(document.body.classList.contains('is-resizing-ai')).toBe(false);
        expect(useAgentStore.getState().assistantSidebarWidth).toBe(460);
        expect(
          JSON.parse(window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY) || '{}')
            .assistantSidebarWidth
        ).toBe(460);

        fireEvent.doubleClick(resizer);
        expect(useAgentStore.getState().assistantSidebarWidth).toBe(388);
        expect(dockAside.style.width).toBe('388px');
      } finally {
        raf.restore();
      }
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        value: originalInnerWidth,
        configurable: true,
        writable: true,
      });
    }
  });

  it('never collapses docked sidebar on outside clicks or bare Escape, while still closing internal popovers on Escape and capture outside click', async () => {
    setupBaseStores({
      assistantOpen: true,
      assistantLayout: 'sidebar',
    });

    const outsideBlocker = document.createElement('div');
    outsideBlocker.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.appendChild(outsideBlocker);

    try {
      render(<AiAssistant />);
      await screen.findByLabelText('AI 助手侧边栏');

      // Outside click must NOT collapse docked sidebar
      fireEvent.pointerDown(outsideBlocker);
      expect(useAgentStore.getState().assistantOpen).toBe(true);

      // Bare Escape must NOT collapse docked sidebar
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useAgentStore.getState().assistantOpen).toBe(true);

      // Open model menu -> Escape closes only the menu, keeps docked sidebar open
      const modelBtn = screen.getByRole('button', { name: 'Claude Code (CLI) · 默认' });
      fireEvent.click(modelBtn);
      expect(screen.getByRole('menu', { name: '选择模型' })).toBeTruthy();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('menu', { name: '选择模型' })).toBeNull();
      expect(useAgentStore.getState().assistantOpen).toBe(true);

      // Open model menu -> capture-phase outside pointerdown on stopPropagation target closes menu, keeps docked sidebar open
      fireEvent.click(modelBtn);
      expect(screen.getByRole('menu', { name: '选择模型' })).toBeTruthy();
      fireEvent.pointerDown(outsideBlocker);
      expect(screen.queryByRole('menu', { name: '选择模型' })).toBeNull();
      expect(useAgentStore.getState().assistantOpen).toBe(true);

      // Opening permission menu closes open mention popover and history popover
      const textarea = screen.getByPlaceholderText(
        /让 AI 修改或解释/
      ) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: '@', selectionStart: 1 } });
      expect(screen.getByRole('listbox', { name: '提及文件' })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: '选择访问权限' }));
      expect(screen.queryByRole('listbox', { name: '提及文件' })).toBeNull();
      expect(screen.getByRole('menu', { name: '选择访问权限' })).toBeTruthy();

      // Window blur closes open permission menu
      fireEvent(window, new Event('blur'));
      expect(screen.queryByRole('menu', { name: '选择访问权限' })).toBeNull();
    } finally {
      outsideBlocker.remove();
    }
  });

  it('auto-collapses floating panel on capture outside click when idle, but guards streaming and dismisses internal popovers first', async () => {
    setupBaseStores({
      assistantOpen: true,
      assistantLayout: 'floating',
      isStreaming: true,
    });

    const outsideTarget = document.createElement('div');
    outsideTarget.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.appendChild(outsideTarget);

    try {
      render(<AiAssistant />);
      await screen.findByLabelText('AI 助手面板');

      // While streaming: outside click must NOT collapse floating panel
      fireEvent.pointerDown(outsideTarget);
      expect(useAgentStore.getState().assistantOpen).toBe(true);

      // Stop streaming -> open history popover -> first outside click dismisses popover, keeps panel open
      act(() => {
        useAgentStore.setState({ isStreaming: false });
      });
      const historyBtn = document.querySelector<HTMLButtonElement>(
        '.beread-history-trigger'
      )!;
      fireEvent.click(historyBtn);
      expect(screen.getByRole('dialog', { name: '历史对话' })).toBeTruthy();

      fireEvent.pointerDown(outsideTarget);
      expect(screen.queryByRole('dialog', { name: '历史对话' })).toBeNull();
      expect(useAgentStore.getState().assistantOpen).toBe(true);

      // Next outside click (with no popover & not streaming) collapses floating panel
      fireEvent.pointerDown(outsideTarget);
      expect(useAgentStore.getState().assistantOpen).toBe(false);
    } finally {
      outsideTarget.remove();
    }
  });

  it('keeps multi-line $$ math blocks intact across blank lines during streaming splits', () => {
    const openMath = 'Before.\n\n$$\na = 1\n\nb = 2\n';
    expect(splitStreamingMarkdownBlocks(openMath)).toEqual({
      committedBlocks: ['Before.'],
      committedEndOffset: 9,
      trailing: '$$\na = 1\n\nb = 2\n',
    });

    const closedMath = `${openMath}$$\n\nAfter.`;
    expect(splitStreamingMarkdownBlocks(closedMath)).toEqual({
      committedBlocks: ['Before.', '$$\na = 1\n\nb = 2\n$$'],
      committedEndOffset: 29,
      trailing: 'After.',
    });

    const singleLineMath = 'Before.\n\n$$ E = mc^2 $$\n\nAfter.';
    expect(splitStreamingMarkdownBlocks(singleLineMath)).toEqual({
      committedBlocks: ['Before.', '$$ E = mc^2 $$'],
      committedEndOffset: 25,
      trailing: 'After.',
    });
  });

  it('does not re-render finished assistant messages when vaultTree identity changes without note-key changes, and re-renders when notes change', async () => {
    const initialTree: TreeNode[] = [
      {
        name: 'Guide.md',
        path: '/Users/me/Vault/Guide.md',
        isDir: false,
        isMarkdown: true,
        modifiedMs: 1000,
      },
    ];

    setupBaseStores({
      assistantOpen: true,
      vaultPath: '/Users/me/Vault',
      tree: initialTree,
      messages: [
        {
          id: 'ai-wiki',
          role: 'assistant',
          turnId: 'turn-wiki',
          displayContent: 'Check [[Guide]] and [[LaterNote]].',
          turnStatus: 'complete',
        },
      ],
    });

    const { container } = render(<AiAssistant />);
    await waitFor(() => {
      expect(
        container.querySelector('.beread-assistant-body a.beread-wikilink')
      ).not.toBeNull();
    });

    const getUnresolvedTargets = () =>
      Array.from(
        container.querySelectorAll<HTMLAnchorElement>(
          '.beread-assistant-body a.beread-wikilink.is-unresolved'
        )
      ).map((a) => a.getAttribute('data-wikilink-target'));

    expect(getUnresolvedTargets()).toEqual(['LaterNote']);
    renderMarkdownProseSpy.mockClear();

    // New tree reference with identical note paths (only modifiedMs changed): must NOT re-render finished messages
    act(() => {
      useVaultStore.setState({
        tree: [
          {
            name: 'Guide.md',
            path: '/Users/me/Vault/Guide.md',
            isDir: false,
            isMarkdown: true,
            modifiedMs: 2000,
          },
        ],
      });
    });
    expect(renderMarkdownProseSpy).not.toHaveBeenCalled();
    expect(getUnresolvedTargets()).toEqual(['LaterNote']);

    // Adding LaterNote.md changes the note-key signature and re-renders finished messages
    act(() => {
      useVaultStore.setState({
        tree: [
          {
            name: 'Guide.md',
            path: '/Users/me/Vault/Guide.md',
            isDir: false,
            isMarkdown: true,
            modifiedMs: 2000,
          },
          {
            name: 'LaterNote.md',
            path: '/Users/me/Vault/LaterNote.md',
            isDir: false,
            isMarkdown: true,
            modifiedMs: 2001,
          },
        ],
      });
    });
    expect(renderMarkdownProseSpy).toHaveBeenCalledTimes(1);
    expect(getUnresolvedTargets()).toEqual([]);
  });

  it('keeps the panel and message DOM mounted with inert while closed and never remounts on floating/sidebar layout switch', async () => {
    setupBaseStores({
      assistantOpen: true,
      assistantLayout: 'floating',
      messages: [
        {
          id: 'ai-persist',
          role: 'assistant',
          turnId: 'turn-persist',
          displayContent: 'Persistent message body.',
          turnStatus: 'complete',
        },
      ],
    });

    const { container } = render(<AiAssistant />);
    const panel = await screen.findByLabelText('AI 助手面板');
    const textarea = (await screen.findByPlaceholderText(
      /让 AI 修改或解释/
    )) as HTMLTextAreaElement;
    const msgBody = container.querySelector('.beread-assistant-body');
    expect(msgBody).not.toBeNull();
    expect(panel.hasAttribute('inert')).toBe(false);

    // Switch floating -> sidebar: exact same panel, textarea, and message body DOM nodes (no remount)
    fireEvent.click(screen.getByRole('button', { name: '固定到右侧边栏' }));
    expect(container.querySelector('.beread-assistant-panel')).toBe(panel);
    expect(container.querySelector('.beread-composer-textarea')).toBe(textarea);
    expect(container.querySelector('.beread-assistant-body')).toBe(msgBody);
    expect(panel.classList.contains('is-docked')).toBe(true);
    expect(panel.classList.contains('is-open')).toBe(true);

    // Close while in sidebar mode: panel & message list stay mounted, marked inert + aria-hidden
    renderMarkdownProseSpy.mockClear();
    act(() => {
      useAgentStore.getState().closeAssistant();
    });
    expect(container.querySelector('.beread-assistant-panel')).toBe(panel);
    expect(container.querySelector('.beread-assistant-body')).toBe(msgBody);
    expect(panel.classList.contains('is-open')).toBe(false);
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    expect(panel.hasAttribute('inert')).toBe(true);

    // Reopen instantly without remounting or re-parsing Markdown
    act(() => {
      useAgentStore.getState().openAssistant();
    });
    expect(container.querySelector('.beread-assistant-panel')).toBe(panel);
    expect(container.querySelector('.beread-assistant-body')).toBe(msgBody);
    expect(panel.classList.contains('is-open')).toBe(true);
    expect(panel.getAttribute('aria-hidden')).toBe('false');
    expect(panel.hasAttribute('inert')).toBe(false);
    expect(renderMarkdownProseSpy).not.toHaveBeenCalled();
  });

  it('batches composer textarea auto-sizing into one rAF measurement with zero synchronous scrollHeight reads per keystroke', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    const cancelRafSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation(() => {});

    try {
      setupBaseStores({ assistantOpen: true });
      render(<AiAssistant />);

      const textarea = (await screen.findByPlaceholderText(
        /让 AI 修改或解释/
      )) as HTMLTextAreaElement;

      const scrollHeightSpy = vi.fn(() => 92);
      Object.defineProperty(textarea, 'scrollHeight', {
        configurable: true,
        get: scrollHeightSpy,
      });

      rafCallbacks.length = 0;
      scrollHeightSpy.mockClear();

      fireEvent.change(textarea, { target: { value: 'Line 1' } });
      fireEvent.change(textarea, { target: { value: 'Line 1\nLine 2' } });
      fireEvent.change(textarea, { target: { value: 'Line 1\nLine 2\nLine 3' } });

      expect(scrollHeightSpy).not.toHaveBeenCalled();

      const pending = rafCallbacks.splice(0, rafCallbacks.length);
      expect(pending.length).toBe(1);
      act(() => {
        for (const cb of pending) cb(16);
      });

      expect(scrollHeightSpy).toHaveBeenCalledTimes(1);
      expect(textarea.style.height).toBe('92px');

      // Clearing draft resets inline height without reading scrollHeight
      scrollHeightSpy.mockClear();
      fireEvent.change(textarea, { target: { value: '' } });
      expect(scrollHeightSpy).not.toHaveBeenCalled();
      expect(textarea.style.height).toBe('');
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('avoids repeated DOM queries and layout reads during an active aiTypingActivity burst', () => {
    vi.useFakeTimers();
    const layer = document.createElement('div');
    layer.className = 'beread-assistant-layer';
    document.body.appendChild(layer);
    const querySpy = vi.spyOn(document, 'querySelectorAll');

    try {
      clearAiTypingActivity();
      querySpy.mockClear();

      notifyAiTypingActivity(500);
      expect(layer.dataset.aiTyping).toBe('true');
      expect(querySpy).toHaveBeenCalledTimes(1);

      notifyAiTypingActivity(500);
      notifyAiTypingActivity(500);
      notifyAiTypingActivity(500);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(layer.dataset.aiTyping).toBe('true');

      vi.advanceTimersByTime(500);
      expect(layer.dataset.aiTyping).toBeUndefined();
    } finally {
      clearAiTypingActivity();
      querySpy.mockRestore();
      layer.remove();
      vi.useRealTimers();
    }
  });

  it('awaits preloadHighlightLanguages before rendering a finished assistant message so lazily loaded languages highlight', async () => {
    const prevImpl = preloadHighlightLanguagesSpy.getMockImplementation();
    let resolvePreload: (() => void) | null = null;
    let preloadFinished = false;
    const lazyCodeMarkdown = '```python\ndef greet(name):\n    return f"hi {name}"\n```';

    preloadHighlightLanguagesSpy.mockImplementation(async (md: string) => {
      if (prevImpl) {
        await prevImpl(md);
      }
      await new Promise<void>((resolve) => {
        resolvePreload = () => {
          preloadFinished = true;
          resolve();
        };
      });
    });

    try {
      setupBaseStores({
        assistantOpen: true,
        isStreaming: false,
        messages: [
          {
            id: 'ai-py',
            role: 'assistant',
            turnId: 'turn-py',
            displayContent: lazyCodeMarkdown,
            turnStatus: 'complete',
          },
        ],
      });

      const { container } = render(<AiAssistant />);
      await waitFor(() => {
        expect(preloadHighlightLanguagesSpy).toHaveBeenCalledWith(lazyCodeMarkdown);
        expect(resolvePreload).not.toBeNull();
      });
      expect(preloadFinished).toBe(false);
      expect(renderMarkdownProseSpy).not.toHaveBeenCalled();

      await act(async () => {
        resolvePreload?.();
      });

      await waitFor(() => {
        expect(renderMarkdownProseSpy).toHaveBeenCalledTimes(1);
      });
      const codeEl = container.querySelector(
        '.beread-assistant-body pre code.language-python'
      );
      expect(codeEl).not.toBeNull();
      expect(codeEl!.querySelector('.hljs-keyword')).not.toBeNull();
    } finally {
      if (prevImpl) {
        preloadHighlightLanguagesSpy.mockImplementation(prevImpl);
      }
    }
  });

  it('writes docked sidebar width once per frame across multiple pointer moves and stores undrawn width on release', async () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      value: 1400,
      configurable: true,
      writable: true,
    });

    try {
      setupBaseStores({
        assistantOpen: true,
        assistantLayout: 'sidebar',
        assistantSidebarWidth: 388,
      });

      render(<AiAssistant />);
      const dockAside = await screen.findByLabelText('AI 助手侧边栏');
      const resizer = screen.getByRole('separator', {
        name: '调整 AI 侧边栏宽度',
      });

      const raf = mockAnimationFrames();
      const widthSetSpy = vi.spyOn(dockAside.style, 'width', 'set');
      try {
        fireEvent.pointerDown(resizer, { button: 0, clientX: 1012 });

        fireEvent.pointerMove(window, { clientX: 1000 });
        fireEvent.pointerMove(window, { clientX: 950 });
        fireEvent.pointerMove(window, { clientX: 900 });
        expect(raf.rafSpy).toHaveBeenCalledTimes(1);
        expect(widthSetSpy).not.toHaveBeenCalled();

        raf.flushRaf();
        expect(widthSetSpy).toHaveBeenCalledTimes(1);
        expect(widthSetSpy).toHaveBeenCalledWith('500px');
        expect(dockAside.style.width).toBe('500px');

        fireEvent.pointerMove(window, { clientX: 960 });
        fireEvent.pointerMove(window, { clientX: 940 });
        expect(raf.rafCallbacks.size).toBe(1);
        const pendingRafId = Array.from(raf.rafCallbacks.keys())[0];

        fireEvent.pointerUp(window);
        expect(raf.cancelRafSpy).toHaveBeenCalledWith(pendingRafId);
        expect(raf.rafCallbacks.size).toBe(0);
        expect(useAgentStore.getState().assistantSidebarWidth).toBe(460);
        expect(dockAside.style.width).toBe('460px');
      } finally {
        widthSetSpy.mockRestore();
        raf.restore();
      }
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        value: originalInnerWidth,
        configurable: true,
        writable: true,
      });
    }
  });

  it('focuses the composer textarea one animation frame after opening the panel', async () => {
    setupBaseStores({ assistantOpen: true });
    render(<AiAssistant />);

    const textarea = (await screen.findByPlaceholderText(
      /让 AI 修改或解释/
    )) as HTMLTextAreaElement;

    act(() => {
      useAgentStore.getState().closeAssistant();
    });
    expect(document.activeElement).not.toBe(textarea);

    const raf = mockAnimationFrames();
    const focusSpy = vi.spyOn(textarea, 'focus');
    try {
      act(() => {
        useAgentStore.getState().openAssistant();
      });
      expect(document.activeElement).not.toBe(textarea);

      raf.flushRaf();
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
      expect(document.activeElement).toBe(textarea);
    } finally {
      focusSpy.mockRestore();
      raf.restore();
    }
  });

  it('stops auto-scrolling during streaming after a 10px upward scroll and resumes when scrolled back to the bottom', async () => {
    const raf = mockAnimationFrames();
    try {
      setupBaseStores({
        assistantOpen: true,
        isStreaming: true,
        activeTurnId: 'turn-stream-scroll',
        messages: [
          {
            id: 'ai-stream-scroll',
            role: 'assistant',
            turnId: 'turn-stream-scroll',
            displayContent: 'Chunk 1',
            turnStatus: 'streaming',
          },
        ],
      });

      const { container } = render(<AiAssistant />);
      const messagesEl = await waitFor(() => {
        const el = container.querySelector<HTMLDivElement>(
          '.beread-assistant-messages'
        );
        expect(el).not.toBeNull();
        return el!;
      });

      let scrollHeight = 1000;
      const clientHeight = 400;
      let scrollTop = 600;
      Object.defineProperty(messagesEl, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(messagesEl, 'clientHeight', {
        configurable: true,
        get: () => clientHeight,
      });
      Object.defineProperty(messagesEl, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          const max = Math.max(0, scrollHeight - clientHeight);
          scrollTop = Math.max(0, Math.min(max, value));
        },
      });

      raf.flushRaf();
      expect(messagesEl.scrollTop).toBe(600);

      scrollHeight = 1100;
      act(() => {
        useAgentStore.setState({
          messages: [
            {
              id: 'ai-stream-scroll',
              role: 'assistant',
              turnId: 'turn-stream-scroll',
              displayContent: 'Chunk 1\n\nChunk 2',
              turnStatus: 'streaming',
            },
          ],
        });
      });
      raf.flushRaf();
      expect(messagesEl.scrollTop).toBe(700);

      // A 10px upward scroll stays inside NEAR_BOTTOM_THRESHOLD_PX but must turn following off
      messagesEl.scrollTop = 690;
      fireEvent.scroll(messagesEl);

      scrollHeight = 1300;
      act(() => {
        useAgentStore.setState({
          messages: [
            {
              id: 'ai-stream-scroll',
              role: 'assistant',
              turnId: 'turn-stream-scroll',
              displayContent: 'Chunk 1\n\nChunk 2\n\nChunk 3',
              turnStatus: 'streaming',
            },
          ],
        });
      });
      raf.flushRaf();
      expect(messagesEl.scrollTop).toBe(690);

      // Scrolling back to the bottom turns following on again
      messagesEl.scrollTop = 900;
      fireEvent.scroll(messagesEl);

      scrollHeight = 1500;
      act(() => {
        useAgentStore.setState({
          messages: [
            {
              id: 'ai-stream-scroll',
              role: 'assistant',
              turnId: 'turn-stream-scroll',
              displayContent: 'Chunk 1\n\nChunk 2\n\nChunk 3\n\nChunk 4',
              turnStatus: 'streaming',
            },
          ],
        });
      });
      raf.flushRaf();
      expect(messagesEl.scrollTop).toBe(1100);
    } finally {
      raf.restore();
    }
  });
});

describe('OutlineToc, ContextMenu & VaultSwitcherPopover capture outside-click & docked scope', () => {
  afterEach(() => {
    cleanup();
    useAgentStore.setState(INITIAL_AGENT_STATE, true);
    useVaultStore.setState(INITIAL_VAULT_STATE, true);
  });

  it('hides OutlineToc rail when assistant is open in floating mode, keeps it visible in docked sidebar mode or when closed, and fixes sticky hover after clicking a heading', () => {
    vi.useFakeTimers();
    try {
      const onSelectHeading = vi.fn();
      const markdown = '# Heading One\n\nBody\n\n## Heading Two\n\nMore';

      // Floating assistant open -> OutlineToc rail is hidden
      useAgentStore.setState({ assistantOpen: true, assistantLayout: 'floating' });
      const { container, rerender } = render(
        <OutlineToc content={markdown} onSelectHeading={onSelectHeading} />
      );
      expect(container.querySelector('.beread-outline-rail')).toBeNull();

      // Assistant closed in floating layout -> OutlineToc rail reappears
      act(() => {
        useAgentStore.setState({ assistantOpen: false, assistantLayout: 'floating' });
      });
      rerender(<OutlineToc content={markdown} onSelectHeading={onSelectHeading} />);
      expect(
        container.querySelector('.beread-outline-ticks')?.getAttribute('aria-hidden')
      ).toBe('false');

      // Docked sidebar mode also keeps OutlineToc visible and accessible
      act(() => {
        useAgentStore.setState({ assistantOpen: true, assistantLayout: 'sidebar' });
      });
      rerender(<OutlineToc content={markdown} onSelectHeading={onSelectHeading} />);
      expect(
        container.querySelector('.beread-outline-ticks')?.getAttribute('aria-hidden')
      ).toBe('false');

      // Hover opens popover -> click heading blurs button -> mouseLeave closes popover instead of sticking
      const rail = container.querySelector('.beread-outline-rail')!;
      fireEvent.mouseEnter(rail);
      expect(screen.getByRole('region', { name: '目录列表' })).toBeTruthy();

      const itemBtn = screen.getByRole('listitem', { name: 'Heading Two' });
      itemBtn.focus();
      fireEvent.click(itemBtn, { detail: 1 });
      expect(onSelectHeading).toHaveBeenCalledTimes(1);
      expect(document.activeElement).not.toBe(itemBtn);

      fireEvent.mouseLeave(rail);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.queryByRole('region', { name: '目录列表' })).toBeNull();

      // Capture-phase outside pointerdown immediately closes unpinned popover
      fireEvent.mouseEnter(rail);
      expect(screen.getByRole('region', { name: '目录列表' })).toBeTruthy();
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole('region', { name: '目录列表' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('dismisses ContextMenu on capture-phase outside pointerdown, contextmenu, and blur while ignoring trigger button', () => {
    const onClose = vi.fn();
    const triggerRef = React.createRef<HTMLButtonElement>();
    const blocker = document.createElement('div');
    blocker.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.appendChild(blocker);

    try {
      render(
        <div>
          <button ref={triggerRef} type="button" aria-expanded="true">
            More
          </button>
          <ContextMenu
            x={20}
            y={20}
            triggerRef={triggerRef}
            onClose={onClose}
            items={[{ id: 'a', label: 'Action', onSelect: vi.fn() }]}
          />
        </div>
      );

      // Clicking triggerRef skips onClose on pointerdown so button click can toggle cleanly
      fireEvent.pointerDown(triggerRef.current!);
      expect(onClose).not.toHaveBeenCalled();

      // Capture-phase outside pointerdown closes even when target stops bubble propagation
      fireEvent.pointerDown(blocker);
      expect(onClose).toHaveBeenCalledTimes(1);

      // Capture-phase outside contextmenu and window blur also close
      fireEvent.contextMenu(blocker);
      expect(onClose).toHaveBeenCalledTimes(2);
      fireEvent(window, new Event('blur'));
      expect(onClose).toHaveBeenCalledTimes(3);
    } finally {
      blocker.remove();
    }
  });

  it('dismisses VaultSwitcherPopover on capture-phase outside pointerdown and window blur while ignoring triggerRef', () => {
    const triggerRef = React.createRef<HTMLButtonElement>();
    const setVaultSwitcherOpen = vi.fn();
    const refreshVaultSummaries = vi.fn().mockResolvedValue(undefined);
    useVaultStore.setState({
      vaultPath: '/Users/me/Vault',
      vaultName: 'Vault',
      isVaultSwitcherOpen: true,
      setVaultSwitcherOpen,
      refreshVaultSummaries,
    });

    const blocker = document.createElement('div');
    blocker.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.appendChild(blocker);

    try {
      render(
        <div>
          <button ref={triggerRef} type="button">
            Switch Vault
          </button>
          <VaultSwitcherPopover anchor="sidebar" triggerRef={triggerRef} />
        </div>
      );

      fireEvent.pointerDown(triggerRef.current!);
      expect(setVaultSwitcherOpen).not.toHaveBeenCalled();

      fireEvent.pointerDown(blocker);
      expect(setVaultSwitcherOpen).toHaveBeenCalledWith(false);

      setVaultSwitcherOpen.mockClear();
      fireEvent(window, new Event('blur'));
      expect(setVaultSwitcherOpen).toHaveBeenCalledWith(false);
    } finally {
      blocker.remove();
    }
  });
});
