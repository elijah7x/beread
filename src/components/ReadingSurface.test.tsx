import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReadingSurface,
  isPointOverSelectableTextGlyph,
} from './ReadingSurface';
import { useAgentStore, type AgentMessage } from '../stores/agentStore';
import {
  consumeModeSwitchViewportAnchor,
  peekModeSwitchViewportAnchor,
  registerActiveViewportSampler,
  useVaultStore,
} from '../stores/vaultStore';
import { resolveBlockByteRange } from '../editor/blockMap';
import * as bridge from '../services/bridge';
import * as smartTableLayout from '../utils/smartTableLayout';
import type { FileBlockDiffs, TreeNode } from '../types';

vi.mock('../services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/bridge')>();
  return {
    ...actual,
    readDocument: vi.fn(actual.readDocument),
  };
});

vi.mock('../utils/smartTableLayout', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/smartTableLayout')>();
  return {
    ...actual,
    attachSmartTableFrame: vi.fn(
      (
        frameEl: HTMLElement,
        options?: smartTableLayout.AttachSmartTableFrameOptions
      ) => {
        const realDispose = actual.attachSmartTableFrame(frameEl, options);
        return vi.fn(() => {
          realDispose();
        });
      }
    ),
  };
});

const INITIAL_AGENT_STATE = useAgentStore.getState();
const INITIAL_VAULT_STATE = useVaultStore.getState();

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
});

function setupReadingStores(options?: {
  content?: string;
  activePath?: string;
  tree?: TreeNode[];
  capsuleOpen?: boolean;
  capsuleActiveTurnId?: string | null;
  assistantOpen?: boolean;
  isStreaming?: boolean;
  activeTurnId?: string | null;
  messages?: AgentMessage[];
  turnDiffsByTurnId?: Record<string, FileBlockDiffs[]>;
  lastError?: { message: string; recoverable: boolean; retryPrompt?: string } | null;
}) {
  const activePath = options?.activePath ?? '/DemoVault/note.md';
  const content = options?.content ?? 'First paragraph\n\nSecond paragraph\n';

  useVaultStore.setState({
    vaultPath: '/DemoVault',
    vaultName: 'DemoVault',
    ...(options?.tree ? { tree: options.tree } : {}),
    activePath,
    content,
    savedContent: content,
    lastDiskContent: content,
    sha256: 'sha-test',
    isDirty: false,
    colorMode: 'light',
    inPageFind: { open: false, showReplace: false, seedQuery: '', openSeq: 0 },
    pendingScrollTarget: null,
    statusMessage: null,
    statusMessageSeq: 0,
  });

  const acceptBlock = vi.fn();
  const rejectBlock = vi.fn().mockResolvedValue(undefined);
  const setCapsuleOpen = vi.fn((open: boolean) => {
    useAgentStore.setState((s) => ({
      capsuleOpen: open,
      ...(open ? { assistantOpen: false } : {}),
      capsuleActiveTurnId: open ? s.capsuleActiveTurnId : null,
    }));
  });
  const openAssistant = vi.fn(() => {
    useAgentStore.setState({ assistantOpen: true, capsuleOpen: false });
  });

  useAgentStore.setState({
    assistantOpen: options?.assistantOpen ?? false,
    capsuleOpen: options?.capsuleOpen ?? false,
    capsuleActiveTurnId: options?.capsuleActiveTurnId ?? null,
    setCapsuleOpen,
    openAssistant,
    acceptBlock,
    rejectBlock,
    isStreaming: options?.isStreaming ?? false,
    activeTurnId: options?.activeTurnId ?? null,
    messages: options?.messages ?? [],
    turnDiffsByTurnId: options?.turnDiffsByTurnId ?? {},
    lastError: options?.lastError ?? null,
    providers: [{ id: 'claude', label: 'Claude Code', available: true }],
    activeProvider: 'claude',
    modelByProvider: { claude: null },
  });

  return { acceptBlock, rejectBlock, setCapsuleOpen, openAssistant };
}

describe('ReadingSurface SpotlightCapsule & inline diff review', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    useAgentStore.setState(INITIAL_AGENT_STATE, true);
    useVaultStore.setState(INITIAL_VAULT_STATE, true);
  });

  it('shows thinking preview only while streaming and NEVER displays raw thinking as completed reply', () => {
    setupReadingStores({
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-think',
      isStreaming: true,
      activeTurnId: 'turn-think',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          turnId: 'turn-think',
          surface: 'capsule',
          displayContent: '',
          thinking: 'Internal chain of thought secret',
          turnStatus: 'streaming',
        },
      ],
    });

    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    const preview = container.querySelector('.beread-s1-capsule-stream-preview');
    expect(preview).not.toBeNull();
    expect(preview!.classList.contains('is-thinking')).toBe(true);
    expect(preview!.textContent).toContain('正在思考…');
    expect(screen.getByText('生成中…')).toBeTruthy();

    // Turn finishes empty while thinking text still exists on the message
    act(() => {
      useAgentStore.setState({
        isStreaming: false,
        activeTurnId: null,
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            turnId: 'turn-think',
            surface: 'capsule',
            displayContent: '',
            thinking: 'Internal chain of thought secret',
            turnStatus: 'empty',
          },
        ],
      });
    });

    expect(preview!.classList.contains('is-thinking')).toBe(false);
    expect(preview!.textContent).not.toContain('Internal chain of thought secret');
    expect(preview!.textContent).toBe('本轮未产生回复或文档修改');
    expect(screen.getByText('未产生变更')).toBeTruthy();
  });

  it('renders honest error, cancelled, diff-only, and Q&A statuses in SpotlightCapsule', () => {
    setupReadingStores({
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-1',
      isStreaming: false,
      messages: [
        {
          id: 'm-err',
          role: 'assistant',
          turnId: 'turn-1',
          surface: 'capsule',
          displayContent: '',
          turnStatus: 'complete',
          toolCalls: [
            {
              callId: 'tc1',
              toolName: 'edit_file',
              inputPreview: 'note.md',
              done: true,
              ok: false,
              summary: 'ACP permission denied',
            },
          ],
        },
      ],
    });

    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    const preview = container.querySelector('.beread-s1-capsule-stream-preview')!;
    expect(preview.classList.contains('is-error')).toBe(true);
    expect(preview.textContent).toContain('执行未完成：ACP permission denied');
    expect(screen.getByText('本轮未能完成')).toBeTruthy();

    // Cancelled turn
    act(() => {
      useAgentStore.setState({
        messages: [
          {
            id: 'm-cancel',
            role: 'assistant',
            turnId: 'turn-1',
            surface: 'capsule',
            displayContent: '',
            turnStatus: 'cancelled',
          },
        ],
      });
    });
    expect(preview.textContent).toBe('已停止本轮生成');
    expect(screen.getByText('已停止')).toBeTruthy();

    // Completed with diffs and empty displayContent
    act(() => {
      useAgentStore.setState({
        messages: [
          {
            id: 'm-diff',
            role: 'assistant',
            turnId: 'turn-1',
            surface: 'capsule',
            displayContent: '',
            turnStatus: 'complete',
          },
        ],
        turnDiffsByTurnId: {
          'turn-1': [
            {
              path: '/DemoVault/note.md',
              relPath: 'note.md',
              diffs: [
                {
                  blockId: 'b1',
                  blockIndex: 0,
                  kind: 'modified',
                  blockType: 'markdown',
                  oldStartByte: 0,
                  oldEndByte: 5,
                  newStartByte: 0,
                  newEndByte: 5,
                  oldText: 'Old 1',
                  newText: 'First',
                },
                {
                  blockId: 'b2',
                  blockIndex: 1,
                  kind: 'modified',
                  blockType: 'markdown',
                  oldStartByte: 10,
                  oldEndByte: 15,
                  newStartByte: 10,
                  newEndByte: 15,
                  oldText: 'Old 2',
                  newText: 'Second',
                },
              ],
            },
          ],
        },
      });
    });
    expect(preview.textContent).toBe('已修改 2 处内容，可在正文中审阅或撤回');
    expect(screen.getByText('已完成修订')).toBeTruthy();

    // Pure Q&A reply with 0 diffs
    act(() => {
      useAgentStore.setState({
        turnDiffsByTurnId: {},
        messages: [
          {
            id: 'm-qa',
            role: 'assistant',
            turnId: 'turn-1',
            surface: 'capsule',
            displayContent: '这是一段纯问答回复。',
            turnStatus: 'complete',
          },
        ],
      });
    });
    expect(preview.textContent).toBe('这是一段纯问答回复。');
    expect(screen.getByText('本轮回复已完成')).toBeTruthy();
  });

  it('enforces mutual exclusion on 在完整面板查看 and respects Escape defaultPrevented', () => {
    const { openAssistant, setCapsuleOpen } = setupReadingStores({
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-me',
      isStreaming: false,
      messages: [
        {
          id: 'm-me',
          role: 'assistant',
          turnId: 'turn-me',
          surface: 'capsule',
          displayContent: '完成回答',
          turnStatus: 'complete',
        },
      ],
    });

    render(<ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />);

    // Default-prevented Escape must NOT close the capsule
    const preventedEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      cancelable: true,
    });
    preventedEsc.preventDefault();
    act(() => {
      window.dispatchEvent(preventedEsc);
    });
    expect(setCapsuleOpen).not.toHaveBeenCalledWith(false);
    expect(useAgentStore.getState().capsuleOpen).toBe(true);

    // Clicking 在完整面板查看 opens assistant and closes capsule via mutual exclusion
    fireEvent.click(screen.getByRole('button', { name: '在完整面板查看' }));
    expect(openAssistant).toHaveBeenCalledTimes(1);
    expect(useAgentStore.getState().assistantOpen).toBe(true);
    expect(useAgentStore.getState().capsuleOpen).toBe(false);
  });

  it('renders inline diff gutter with 接受, 对比, 撤回 even when diff ends with trailing newline', () => {
    const content = 'First paragraph\n\nSecond paragraph\n';
    const encoder = new TextEncoder();
    const firstBytes = encoder.encode('First paragraph\n\n');
    const secondBytes = encoder.encode('Second paragraph\n');
    const { acceptBlock } = setupReadingStores({
      content,
      turnDiffsByTurnId: {
        'turn-nl': [
          {
            path: '/DemoVault/note.md',
            relPath: 'note.md',
            diffs: [
              {
                blockId: 'blk-nl',
                blockIndex: 0,
                kind: 'modified',
                blockType: 'markdown',
                oldStartByte: firstBytes.byteLength,
                oldEndByte: firstBytes.byteLength + 3,
                newStartByte: firstBytes.byteLength,
                newEndByte: firstBytes.byteLength + secondBytes.byteLength,
                oldText: 'Old',
                newText: 'Second paragraph\n',
              },
            ],
          },
        ],
      },
    });

    render(<ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />);

    const acceptBtn = screen.getByRole('button', { name: '接受' });
    expect(acceptBtn).toBeTruthy();
    expect(screen.getByRole('button', { name: '对比' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '撤回' })).toBeTruthy();

    fireEvent.click(acceptBtn);
    expect(acceptBlock).toHaveBeenCalledWith('turn-nl', '/DemoVault/note.md', 0);
  });

  it('attaches full rawHtmlByteLen and generous HTML excerpt when asking AI on an HTML block', async () => {
    const body = 'A'.repeat(600);
    const htmlBlock = `<div class="card"><p>${body}</p></div>`;
    setupReadingStores({
      content: `# Title\n\n${htmlBlock}\n`,
    });
    const onOpenAiSidebar = vi.fn();

    render(<ReadingSurface surfaceMode="read" onOpenAiSidebar={onOpenAiSidebar} />);

    const askBtn = await screen.findByRole('button', { name: '问 AI' });
    fireEvent.pointerDown(askBtn);
    fireEvent.click(askBtn);

    const chips = useAgentStore.getState().contextChips;
    const htmlChip = chips.find((c) => c.kind === 'html_block');
    expect(htmlChip).toBeDefined();
    expect(htmlChip!.excerpt).toBe(htmlBlock);
    expect(htmlChip!.rawHtmlByteLen).toBe(new TextEncoder().encode(htmlBlock).byteLength);
    expect(onOpenAiSidebar).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate invalid [label]: lines and preserves first-definition-wins precedence across slices', async () => {
    // Build enough heading-separated paragraphs to force multiple prose slices (> PROSE_BLOCKS_PER_CHUNK).
    const fillerBlocks = Array.from(
      { length: 30 },
      (_, idx) => `## Section ${idx + 1}\n\nParagraph content ${idx + 1} with [ref][dup].`
    ).join('\n\n');

    const content = [
      '# Ref Defs Test',
      '',
      '[orphan]:',
      '',
      '[dup]: https://first.example "First Title"',
      '',
      fillerBlocks,
      '',
      '## Later Slice',
      '',
      '[dup]: https://second.example "Second Title"',
      '',
      'Link in later slice: [check link][dup] and [another][dup].',
    ].join('\n');

    setupReadingStores({ content });
    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    // Wait for progressive batches to mount the later slice.
    expect(await screen.findByText('check link')).toBeTruthy();

    // Invalid `[orphan]:` without destination must render only once as literal text, never duplicated onto other slices.
    const orphanOccurrences = (container.textContent ?? '').match(/\[orphan\]:/g) ?? [];
    expect(orphanOccurrences).toHaveLength(1);

    // Every `[dup]` link across all slices (including the later slice with a duplicate definition)
    // must resolve to the document's FIRST definition (`https://first.example`).
    const dupLinks = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('a')
    ).filter((a) => a.textContent === 'check link' || a.textContent === 'another');
    expect(dupLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of dupLinks) {
      expect(link.getAttribute('href')).toBe('https://first.example');
      expect(link.getAttribute('title')).toBe('First Title');
    }
  });

  it('deduplicates heading IDs across prose slices and silently hides frontmatter in Read Mode while keeping exact block byte offsets', async () => {
    const filler = Array.from(
      { length: 30 },
      (_, idx) => `Paragraph block ${idx + 1} filler content.`
    ).join('\n\n');
    const content = [
      '---',
      'title: Slug Test',
      '---',
      '',
      '## 总结',
      '',
      filler,
      '',
      '## 总结',
      '',
      'Tail marker text',
    ].join('\n');

    setupReadingStores({ content });
    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    expect(await screen.findByText('Tail marker text')).toBeTruthy();

    const headings = Array.from(container.querySelectorAll('h2'));
    expect(headings.map((h) => h.id)).toEqual(['总结', '总结-1']);

    // Frontmatter is silently hidden in Read Mode
    expect(container.querySelector('.beread-frontmatter-bar')).toBeNull();
    expect(container.querySelector('.beread-frontmatter-chevron')).toBeNull();

    // Body blocks retain exact 1-based segment line & UTF-8 byte offsets after frontmatter
    const firstHeading = headings[0];
    const proseEl = firstHeading.closest<HTMLElement>('.beread-prose');
    expect(proseEl).not.toBeNull();
    const segStartLine = Number(proseEl!.dataset.segStartLine);
    const bkStart = Number(firstHeading.dataset.bkStart);
    const bkEnd = Number(firstHeading.dataset.bkEnd);
    const byteRange = resolveBlockByteRange(content, segStartLine, bkStart, bkEnd);
    expect(byteRange).not.toBeNull();
    expect(byteRange!.rawText).toBe('## 总结');
    expect(byteRange!.startLine).toBe(5);
  });

  it('opens cross-file .md/.mdx#heading links via openFileAtTarget with headingSlug', () => {
    const openFileAtTarget = vi.fn().mockResolvedValue(undefined);
    setupReadingStores({
      content: 'See [Other](./other.md#API%20Guide) and [MDX](./doc.mdx#Overview)',
    });
    useVaultStore.setState({ openFileAtTarget });

    render(<ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />);

    fireEvent.click(screen.getByText('Other'));
    expect(openFileAtTarget).toHaveBeenCalledWith('/DemoVault/other.md', {
      headingSlug: 'api-guide',
    });

    fireEvent.click(screen.getByText('MDX'));
    expect(openFileAtTarget).toHaveBeenCalledWith('/DemoVault/doc.mdx', {
      headingSlug: 'overview',
    });
  });

  it('Find & Replace matches across inline elements, skips frontmatter/link URLs, and advances past foo -> foobar replacements', () => {
    const updateContentFromEditor = vi.fn((next: string) => {
      useVaultStore.setState({ content: next });
    });
    const saveDocumentSurgical = vi.fn().mockResolvedValue(undefined);
    const content = [
      '---',
      'title: foo',
      '---',
      '',
      'Check [docs](https://example.com/foo) and hello **world** then foo and foo.',
    ].join('\n');

    setupReadingStores({ content });
    useVaultStore.setState({
      inPageFind: { open: true, showReplace: true, seedQuery: '', openSeq: 1 },
      updateContentFromEditor,
      saveDocumentSurgical,
    });

    // Read mode is strictly read-only: replace controls stay disabled/hidden.
    const { unmount: unmountRead } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );
    expect(screen.queryByLabelText('替换为')).toBeNull();
    expect(
      (screen.getByTitle('切换到编辑模式以替换') as HTMLButtonElement).disabled
    ).toBe(true);
    unmountRead();

    const { container } = render(
      <ReadingSurface surfaceMode="edit" onOpenAiSidebar={vi.fn()} />
    );

    const findInput = screen.getByLabelText('查找文本') as HTMLInputElement;
    expect(findInput).not.toBeNull();

    // 1. Cross-inline-element match: `hello **world**` matches `hello world`
    fireEvent.change(findInput, { target: { value: 'hello world' } });
    expect(container.querySelector('.beread-find-badge')?.textContent).toBe('1 / 1');

    // 2. Searching `foo` skips frontmatter (`title: foo`) and link destination (`https://example.com/foo`)
    fireEvent.change(findInput, { target: { value: 'foo' } });
    expect(container.querySelector('.beread-find-badge')?.textContent).toBe('1 / 2');

    const replaceInput = screen.getByLabelText('替换为') as HTMLInputElement;
    expect(replaceInput).not.toBeNull();
    fireEvent.change(replaceInput, { target: { value: 'foobar' } });

    const replaceBtn = screen.getByRole('button', { name: '替换' });

    // First replace: turns first prose `foo` into `foobar` and advances active index to second `foo`
    fireEvent.click(replaceBtn);
    expect(useVaultStore.getState().content).toBe(
      [
        '---',
        'title: foo',
        '---',
        '',
        'Check [docs](https://example.com/foo) and hello **world** then foobar and foo.',
      ].join('\n')
    );
    expect(container.querySelector('.beread-find-badge')?.textContent).toBe('2 / 2');

    // Second replace: replaces the SECOND `foo` (no `foobar` -> `foobarbar` infinite loop!)
    fireEvent.click(replaceBtn);
    expect(useVaultStore.getState().content).toBe(
      [
        '---',
        'title: foo',
        '---',
        '',
        'Check [docs](https://example.com/foo) and hello **world** then foobar and foobar.',
      ].join('\n')
    );
  });

  it('marks rendered Mermaid blocks stale or pending when documentElement data-color-mode flips', async () => {
    document.documentElement.setAttribute('data-color-mode', 'light');
    setupReadingStores({
      content: '```mermaid\ngraph TD\nA-->B\n```\n',
    });

    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    const mermaidEl = container.querySelector('.beread-mermaid-block') as HTMLElement;
    expect(mermaidEl).not.toBeNull();
    mermaidEl.classList.remove('beread-mermaid-pending');
    mermaidEl.classList.add('beread-mermaid-rendered');
    mermaidEl.setAttribute('data-mermaid-theme', 'light');

    await act(async () => {
      document.documentElement.setAttribute('data-color-mode', 'dark');
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        mermaidEl.classList.contains('beread-mermaid-pending') ||
          mermaidEl.getAttribute('data-mermaid-stale') === 'true'
      ).toBe(true);
    });

    document.documentElement.removeAttribute('data-color-mode');
  });

  it('hydrates Read Mode Markdown tables inside .beread-table-frame via attachSmartTableFrame and disposes cleanly on re-render, document switch, and unmount', () => {
    document.documentElement.dataset.pageWidth = 'standard';
    const content = [
      '| 阶段 | 核心目标与交付内容 | 关键风险与阻塞项 |',
      '| :--- | :---: | ---: |',
      '| 硬件与 PRD 收口 | 完成机身结构冻结、传感器选型与核心交互 PRD 评审，输出可打样 BOM 清单。 | 供应链交期波动可能导致 EVT 样品延期 1-2 周，需要提前锁定备选方案。 |',
      '| 软件联调 | 打通端侧状态机、语音唤醒链路与桌面端实时同步协议，覆盖核心异常恢复路径。 | 音频前端降噪模型在低功耗档位下识别率仍需实测验证。 |',
      '',
      '| 配置项 | 默认值 |',
      '| --- | --- |',
      '| 字号 | 16px |',
      '| 主题 | Auto |',
      '',
      '| 模块 | 负责人与团队 | 当前进展说明 | 关键依赖项 | 目标里程碑 | 性能预算指标 | 上线验收状态 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| 音频引擎 | 端侧语音与信号处理小组 | 完成降噪管线移植与低功耗回声消除验证 | 依赖固件 DSP 驱动版本升级到 2.4 | 2026-12-20 前冻结主干分支 | 端到端唤醒延迟控制在 180ms 以内 | 等待真机连续 72 小时稳定性复测 |',
    ].join('\n');

    setupReadingStores({ content });
    useVaultStore.setState({ pageWidth: 'standard' });

    const attachMock = vi.mocked(smartTableLayout.attachSmartTableFrame);
    attachMock.mockClear();

    const { container, unmount } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    const assertSmartTables = () => {
      const frames = Array.from(
        container.querySelectorAll<HTMLElement>('.beread-table-frame')
      );
      expect(frames).toHaveLength(3);

      const currentWraps = Array.from(
        container.querySelectorAll<HTMLElement>('.beread-table-wrap')
      );
      expect(currentWraps).toHaveLength(3);
      for (const wrap of currentWraps) {
        expect(wrap.className).toBe('beread-table-wrap');
        expect(wrap.hasAttribute('data-bk-start')).toBe(true);
        expect(wrap.hasAttribute('data-bk-end')).toBe(true);
        expect(wrap.hasAttribute('data-table-mode')).toBe(false);
        expect(wrap.hasAttribute('data-table-cols')).toBe(false);
        expect(wrap.style.getPropertyValue('--beread-table-breakout-w')).toBe('');
        expect(wrap.getAttribute('style')).toBeNull();

        const table = wrap.querySelector<HTMLTableElement>(':scope > table');
        expect(table).not.toBeNull();
        expect(table!.dataset.smartCols).toBe('true');
        expect(
          table!.querySelector('colgroup[data-smart-colgroup="true"]')
        ).not.toBeNull();

        const chunkEl = wrap.closest<HTMLElement>('.beread-prose-chunk');
        expect(chunkEl).not.toBeNull();
        expect(chunkEl!.classList.contains('has-breakout-table')).toBe(false);
      }
      return currentWraps;
    };

    const wraps = assertSmartTables();
    expect(attachMock).toHaveBeenCalledTimes(3);
    const initialDisposers = attachMock.mock.results.map(
      (r) => r.value as ReturnType<typeof vi.fn>
    );
    expect(initialDisposers).toHaveLength(3);
    for (const dispose of initialDisposers) {
      expect(dispose).not.toHaveBeenCalled();
    }

    // Alignment classes remain intact on the first table
    const firstTableHeaders = Array.from(
      wraps[0].querySelectorAll('thead th')
    );
    expect(firstTableHeaders[0]?.classList.contains('beread-align-left')).toBe(true);
    expect(firstTableHeaders[1]?.classList.contains('beread-align-center')).toBe(true);
    expect(firstTableHeaders[2]?.classList.contains('beread-align-right')).toBe(true);

    // Updating chunk content disposes previous table frames and attaches fresh ones
    act(() => {
      useVaultStore.setState({
        content: '| Key | Value |\n| --- | --- |\n| Updated | 1 |\n',
      });
    });
    for (const dispose of initialDisposers) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
    expect(attachMock).toHaveBeenCalledTimes(4);
    const secondDisposer = attachMock.mock.results[3]
      ?.value as ReturnType<typeof vi.fn>;
    expect(secondDisposer).not.toHaveBeenCalled();

    // Switching active document disposes active smart table frames cleanly
    act(() => {
      useVaultStore.setState({
        activePath: '/DemoVault/other-table.md',
        content: '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n',
      });
    });
    expect(secondDisposer).toHaveBeenCalledTimes(1);
    expect(attachMock).toHaveBeenCalledTimes(5);
    const thirdDisposer = attachMock.mock.results[4]
      ?.value as ReturnType<typeof vi.fn>;
    expect(thirdDisposer).not.toHaveBeenCalled();

    // Unmounting invokes all remaining disposers
    unmount();
    expect(thirdDisposer).toHaveBeenCalledTimes(1);

    delete document.documentElement.dataset.pageWidth;
  });

  it('starts AI marquee box-selection from inner 64px column padding, inter-block gaps, and empty line tails while preserving native text selection on glyph ink', () => {
    const content = [
      '# Short Heading',
      '',
      'First paragraph text here.',
      '',
      'Second paragraph text here.',
      '',
      'See [External](https://example.com) link.',
    ].join('\n');

    setupReadingStores({ content });

    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    const scrollEl = container.querySelector<HTMLElement>('.beread-reading-scroll')!;
    const articleEl = container.querySelector<HTMLElement>('.beread-reading-column')!;
    const chunkEl = container.querySelector<HTMLElement>('.beread-prose-chunk')!;
    const marqueeEl = container.querySelector<HTMLElement>('.beread-lasso-marquee')!;
    const h1El = container.querySelector<HTMLElement>('h1')!;
    const paragraphs = Array.from(container.querySelectorAll<HTMLElement>('.beread-prose > p'));
    const p1El = paragraphs[0]!;
    const p2El = paragraphs[1]!;
    const linkEl = container.querySelector<HTMLAnchorElement>('a')!;

    const makeRect = (left: number, top: number, right: number, bottom: number): DOMRect =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    articleEl.style.paddingLeft = '64px';
    articleEl.style.paddingRight = '64px';
    vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue(
      makeRect(0, 0, 1020, 800)
    );
    vi.spyOn(articleEl, 'getBoundingClientRect').mockReturnValue(
      makeRect(100, 0, 920, 800)
    );
    vi.spyOn(chunkEl, 'getBoundingClientRect').mockReturnValue(
      makeRect(164, 32, 856, 260)
    );
    vi.spyOn(h1El, 'getBoundingClientRect').mockReturnValue(
      makeRect(164, 32, 856, 72)
    );
    vi.spyOn(p1El, 'getBoundingClientRect').mockReturnValue(
      makeRect(164, 96, 856, 124)
    );
    vi.spyOn(p2El, 'getBoundingClientRect').mockReturnValue(
      makeRect(164, 148, 856, 176)
    );

    const h1TextNode = h1El.firstChild as Text;
    const p1TextNode = p1El.firstChild as Text;
    expect(h1TextNode.nodeType).toBe(Node.TEXT_NODE);
    expect(p1TextNode.nodeType).toBe(Node.TEXT_NODE);

    const docWithCaret = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const origCaretRangeFromPoint = docWithCaret.caretRangeFromPoint;
    docWithCaret.caretRangeFromPoint = (x: number, y: number) => {
      const range = document.createRange();
      if (y < 84) {
        const offset = x < 164 ? 0 : x <= 300 ? 5 : h1TextNode.data.length;
        range.setStart(h1TextNode, offset);
        range.setEnd(h1TextNode, offset);
        return range;
      }
      const offset = x < 164 ? 0 : x <= 360 ? 5 : p1TextNode.data.length;
      range.setStart(p1TextNode, offset);
      range.setEnd(p1TextNode, offset);
      return range;
    };

    const origGetClientRects = (
      Range.prototype as { getClientRects?: () => DOMRectList }
    ).getClientRects;
    Range.prototype.getClientRects = function (this: Range) {
      if (this.startContainer === h1TextNode) {
        const idx = this.startOffset;
        const charRect =
          idx === 0
            ? makeRect(164, 38, 174, 66)
            : idx >= h1TextNode.data.length - 1
              ? makeRect(290, 38, 300, 66)
              : makeRect(210, 38, 222, 66);
        return [charRect] as unknown as DOMRectList;
      }
      if (this.startContainer === p1TextNode) {
        const idx = this.startOffset;
        const charRect =
          idx === 0
            ? makeRect(164, 98, 174, 122)
            : idx >= p1TextNode.data.length - 1
              ? makeRect(350, 98, 360, 122)
              : makeRect(200, 98, 210, 122);
        return [charRect] as unknown as DOMRectList;
      }
      return [] as unknown as DOMRectList;
    };

    const pendingRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        pendingRafs.set(id, cb);
        return id;
      });
    const cancelRafSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((id: number) => {
        pendingRafs.delete(id);
      });
    const flushRaf = () => {
      const callbacks = Array.from(pendingRafs.values());
      pendingRafs.clear();
      act(() => {
        for (const cb of callbacks) {
          cb(0);
        }
      });
    };

    const dispatchPointer = (
      target: EventTarget,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      clientX: number,
      clientY: number
    ) => {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX,
        clientY,
      });
      act(() => {
        target.dispatchEvent(ev);
      });
      return ev;
    };

    try {
      // 1. Cursor sync matches glyph hit-tester 1:1
      dispatchPointer(h1El, 'pointermove', 215, 50);
      expect(articleEl.style.cursor).toBe('text');

      dispatchPointer(h1El, 'pointermove', 520, 50);
      expect(articleEl.style.cursor).toBe('default');

      dispatchPointer(chunkEl, 'pointermove', 215, 84);
      expect(articleEl.style.cursor).toBe('default');

      dispatchPointer(articleEl, 'pointermove', 120, 50);
      expect(articleEl.style.cursor).toBe('default');

      // Links and interactive controls are excluded from glyph hit-testing
      expect(isPointOverSelectableTextGlyph(215, 50, linkEl)).toBe(false);

      // 2. Dragging from inner 64px column padding (x=120 inside colRect [100..920]) starts AI marquee
      const padDown = dispatchPointer(articleEl, 'pointerdown', 120, 40);
      expect(padDown.defaultPrevented).toBe(true);
      dispatchPointer(window, 'pointermove', 130, 165);
      flushRaf();
      expect(scrollEl.classList.contains('is-lasso-dragging')).toBe(true);
      expect(marqueeEl.style.display).toBe('block');
      dispatchPointer(window, 'pointerup', 130, 165);
      expect(useAgentStore.getState().capsuleOpen).toBe(true);

      // 3. Dragging from inter-block vertical gap starts AI marquee
      const gapDown = dispatchPointer(chunkEl, 'pointerdown', 220, 84);
      expect(gapDown.defaultPrevented).toBe(true);
      dispatchPointer(window, 'pointermove', 280, 160);
      flushRaf();
      expect(scrollEl.classList.contains('is-lasso-dragging')).toBe(true);
      dispatchPointer(window, 'pointerup', 280, 160);
      expect(useAgentStore.getState().capsuleOpen).toBe(true);

      // 4. Dragging from empty right-hand line tail on <h1> starts AI marquee
      const tailDown = dispatchPointer(h1El, 'pointerdown', 520, 50);
      expect(tailDown.defaultPrevented).toBe(true);
      dispatchPointer(window, 'pointermove', 240, 115);
      flushRaf();
      expect(scrollEl.classList.contains('is-lasso-dragging')).toBe(true);
      dispatchPointer(window, 'pointerup', 240, 115);
      expect(useAgentStore.getState().capsuleOpen).toBe(true);

      // Reset capsule state before verifying glyph-ink drag does not hijack native selection
      act(() => {
        useAgentStore.setState({ capsuleOpen: false });
      });

      // 5. Dragging directly on glyph ink does NOT hijack native text selection
      const glyphDown = dispatchPointer(h1El, 'pointerdown', 215, 50);
      expect(glyphDown.defaultPrevented).toBe(false);
      dispatchPointer(window, 'pointermove', 260, 50);
      flushRaf();
      expect(scrollEl.classList.contains('is-lasso-dragging')).toBe(false);
      expect(marqueeEl.style.display).toBe('none');
      dispatchPointer(window, 'pointerup', 260, 50);
      expect(useAgentStore.getState().capsuleOpen).toBe(false);
    } finally {
      if (origCaretRangeFromPoint === undefined) {
        delete (docWithCaret as { caretRangeFromPoint?: unknown }).caretRangeFromPoint;
      } else {
        docWithCaret.caretRangeFromPoint = origCaretRangeFromPoint;
      }
      if (origGetClientRects === undefined) {
        delete (Range.prototype as { getClientRects?: () => DOMRectList })
          .getClientRects;
      } else {
        Range.prototype.getClientRects = origGetClientRects;
      }
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('marks unresolved [[wikilinks]] with .is-unresolved and hydrates .beread-embed-card body, heading slice, missing state, and open button', async () => {
    const tree: TreeNode[] = [
      {
        name: 'note.md',
        path: '/DemoVault/note.md',
        isDir: false,
        isMarkdown: true,
      },
      {
        name: 'Existing.md',
        path: '/DemoVault/Existing.md',
        isDir: false,
        isMarkdown: true,
      },
      {
        name: 'guides',
        path: '/DemoVault/guides',
        isDir: true,
        children: [
          {
            name: 'Spec.markdown',
            path: '/DemoVault/guides/Spec.markdown',
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    const readDocMock = vi.mocked(bridge.readDocument);
    readDocMock.mockImplementation(async (path: string) => {
      if (path === '/DemoVault/Existing.md') {
        return {
          path,
          content: [
            '---',
            'title: Existing Secret Frontmatter',
            '---',
            '',
            'Intro paragraph from Existing.',
            '',
            'Nested embed: ![[guides/Spec]] and broken [[Ghost Link]].',
          ].join('\n'),
          sha256: 'sha-existing',
        };
      }
      if (path === '/DemoVault/guides/Spec.markdown') {
        return {
          path,
          content: [
            '# Spec',
            '',
            '## Overview',
            '',
            'Overview body content.',
            '',
            '## Goals',
            '',
            'Target goals section content.',
            '',
            '## Non-Goals',
            '',
            'Should not appear in Goals slice.',
          ].join('\n'),
          sha256: 'sha-spec',
        };
      }
      throw new Error(`Not found: ${path}`);
    });

    const content = [
      'See [[Existing]], [[guides/Spec]], [[#Local Heading]], and [[Missing Note]].',
      '',
      '![[Existing]]',
      '',
      '![[guides/Spec#Goals]]',
      '',
      '![[Missing Embed]]',
      '',
      '## Local Heading',
    ].join('\n');

    const openFileAtTarget = vi.fn().mockResolvedValue(undefined);
    setupReadingStores({ content, tree });
    useVaultStore.setState({ openFileAtTarget });

    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    // 1. Wikilink resolution classes
    const existingLink = container.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target="Existing"]'
    );
    const relPathLink = container.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target="guides/Spec"]'
    );
    const sameNoteHeadingLink = container.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-heading="Local Heading"]'
    );
    const missingLink = container.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target="Missing Note"]'
    );

    expect(existingLink).not.toBeNull();
    expect(existingLink!.classList.contains('is-unresolved')).toBe(false);
    expect(relPathLink).not.toBeNull();
    expect(relPathLink!.classList.contains('is-unresolved')).toBe(false);
    expect(sameNoteHeadingLink).not.toBeNull();
    expect(sameNoteHeadingLink!.classList.contains('is-unresolved')).toBe(false);
    expect(missingLink).not.toBeNull();
    expect(missingLink!.classList.contains('is-unresolved')).toBe(true);

    // 2. Existing note embed hydrates body, strips frontmatter, and flattens nested embeds (single-level protection)
    const existingCard = container.querySelector<HTMLElement>(
      '.beread-embed-card[data-embed-target="Existing"]'
    )!;
    expect(existingCard).not.toBeNull();
    await waitFor(() => {
      const body = existingCard.querySelector('.beread-embed-body');
      expect(body?.textContent).toContain('Intro paragraph from Existing.');
    });
    const existingBody = existingCard.querySelector('.beread-embed-body')!;
    expect(existingBody.textContent).not.toContain('Existing Secret Frontmatter');
    expect(existingBody.querySelector('.beread-embed-card')).toBeNull();
    const nestedCompactLink = existingBody.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target="guides/Spec"]'
    );
    expect(nestedCompactLink).not.toBeNull();
    expect(nestedCompactLink!.classList.contains('is-unresolved')).toBe(false);
    const nestedBrokenLink = existingBody.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target="Ghost Link"]'
    );
    expect(nestedBrokenLink).not.toBeNull();
    expect(nestedBrokenLink!.classList.contains('is-unresolved')).toBe(true);

    // 3. Heading-targeted embed slices only the matching section
    const specCard = container.querySelector<HTMLElement>(
      '.beread-embed-card[data-embed-target="guides/Spec"][data-embed-heading="Goals"]'
    )!;
    expect(specCard).not.toBeNull();
    await waitFor(() => {
      const body = specCard.querySelector('.beread-embed-body');
      expect(body?.textContent).toContain('Target goals section content.');
    });
    const specBody = specCard.querySelector('.beread-embed-body')!;
    expect(specBody.textContent).not.toContain('Overview body content.');
    expect(specBody.textContent).not.toContain('Should not appear in Goals slice.');

    // 4. Missing embed renders serene .beread-embed-missing state without throwing
    const missingCard = container.querySelector<HTMLElement>(
      '.beread-embed-card[data-embed-target="Missing Embed"]'
    )!;
    expect(missingCard).not.toBeNull();
    expect(missingCard.classList.contains('is-missing')).toBe(true);
    const missingBodyNotice = missingCard.querySelector(
      '.beread-embed-body .beread-embed-missing'
    );
    expect(missingBodyNotice).not.toBeNull();
    expect(missingBodyNotice!.textContent).toContain('Missing Embed');

    // 5. Clicking .beread-embed-open-btn navigates via the existing wikilink flow
    const specOpenBtn = specCard.querySelector<HTMLButtonElement>(
      '.beread-embed-open-btn'
    )!;
    expect(specOpenBtn).not.toBeNull();
    fireEvent.click(specOpenBtn);
    expect(openFileAtTarget).toHaveBeenCalledWith(
      '/DemoVault/guides/Spec.markdown',
      { headingSlug: 'goals' }
    );
  });

  it('shows truncation expand toggle on long embeds, refreshes on external file changes, and resolves relative assets/links against embedded note directory', async () => {
    const tree: TreeNode[] = [
      { name: 'root.md', path: '/DemoVault/root.md', isDir: false, children: [] },
      {
        name: 'sub',
        path: '/DemoVault/sub',
        isDir: true,
        children: [
          {
            name: 'Embedded.md',
            path: '/DemoVault/sub/Embedded.md',
            isDir: false,
            children: [],
          },
          {
            name: 'Sibling.md',
            path: '/DemoVault/sub/Sibling.md',
            isDir: false,
            children: [],
          },
          {
            name: 'chart.png',
            path: '/DemoVault/sub/chart.png',
            isDir: false,
            children: [],
          },
        ],
      },
    ];

    let embeddedDiskContent = [
      '![[./chart.png]]',
      '',
      'Link to [[./Sibling]] and missing [[./Nope]].',
      '',
      ...Array.from({ length: 12 }, (_, idx) => `Block paragraph ${idx + 1}.`),
    ].join('\n\n');

    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => ({
      path,
      content:
        path === '/DemoVault/sub/Embedded.md' ? embeddedDiskContent : '',
      sha256: 'sha-embed',
    }));

    setupReadingStores({ content: '![[sub/Embedded]]', tree });
    const selectFileSpy = vi.fn().mockResolvedValue(undefined);
    useVaultStore.setState({
      vaultPath: '/DemoVault',
      activePath: '/DemoVault/root.md',
      selectFile: selectFileSpy,
    });

    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    const card = container.querySelector<HTMLElement>(
      '.beread-embed-card[data-embed-target="sub/Embedded"]'
    )!;
    await waitFor(() => {
      expect(card.querySelector('.beread-embed-body')?.textContent).toContain(
        'Block paragraph 1.'
      );
    });

    // Finding 1: explicit truncation notice + expand button instead of silent omission
    expect(card.getAttribute('data-embed-truncated')).toBe('true');
    expect(card.querySelector('.beread-embed-body')?.textContent).not.toContain(
      'Block paragraph 12.'
    );
    const expandBtn = card.querySelector<HTMLButtonElement>(
      '.beread-embed-expand-btn'
    )!;
    expect(expandBtn).not.toBeNull();
    fireEvent.click(expandBtn);
    expect(card.getAttribute('data-embed-truncated')).toBe('false');
    expect(card.querySelector('.beread-embed-body')?.textContent).toContain(
      'Block paragraph 12.'
    );

    // Finding 5: relative image and relative wikilinks inside embed resolve against /DemoVault/sub/Embedded.md
    const imgEl = card.querySelector<HTMLImageElement>('.beread-embed-body img')!;
    expect(imgEl).not.toBeNull();
    expect(imgEl.getAttribute('src')).toContain('/DemoVault/sub/chart.png');

    const siblingLink = card.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target="./Sibling"]'
    )!;
    expect(siblingLink.classList.contains('is-unresolved')).toBe(false);
    const nopeLink = card.querySelector<HTMLAnchorElement>(
      'a.beread-wikilink[data-wikilink-target="./Nope"]'
    )!;
    expect(nopeLink.classList.contains('is-unresolved')).toBe(true);

    fireEvent.click(siblingLink);
    expect(selectFileSpy).toHaveBeenCalledWith(
      '/DemoVault/sub/Sibling.md',
      expect.anything()
    );

    // Finding 2: external modification invalidates embed cache and refreshes mounted card
    embeddedDiskContent = 'Externally updated embed body.';
    await act(async () => {
      await useVaultStore.getState().handleExternalFileChange([
        {
          kind: 'modified',
          path: '/DemoVault/sub/Embedded.md',
          vaultRoot: '/DemoVault',
        },
      ]);
    });
    await waitFor(() => {
      expect(card.querySelector('.beread-embed-body')?.textContent).toContain(
        'Externally updated embed body.'
      );
    });
  });

  it('mounts only .beread-spotlight-base when spotlight is static and mounts orbit rects only while streaming', () => {
    setupReadingStores({
      content: 'First paragraph\n\nSecond paragraph\n',
      isStreaming: false,
      activeTurnId: null,
      capsuleActiveTurnId: null,
    });

    const pendingRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        pendingRafs.set(id, cb);
        return id;
      });
    const cancelRafSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((id: number) => {
        pendingRafs.delete(id);
      });
    const flushRaf = () => {
      const callbacks = Array.from(pendingRafs.values());
      pendingRafs.clear();
      act(() => {
        for (const cb of callbacks) {
          cb(0);
        }
      });
    };

    const makeRect = (
      left: number,
      top: number,
      right: number,
      bottom: number
    ): DOMRect =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    try {
      const { container } = render(
        <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
      );

      const articleEl = container.querySelector<HTMLElement>(
        '.beread-reading-column'
      )!;
      const p1El = container.querySelector<HTMLElement>('.beread-prose > p')!;
      vi.spyOn(articleEl, 'getBoundingClientRect').mockReturnValue(
        makeRect(100, 0, 920, 800)
      );
      vi.spyOn(p1El, 'getBoundingClientRect').mockReturnValue(
        makeRect(164, 40, 856, 72)
      );

      fireEvent.mouseMove(p1El, { clientX: 200, clientY: 56 });
      flushRaf();

      const marginDotBtn = container.querySelector<HTMLButtonElement>(
        '.beread-s1-margin-dot'
      )!;
      expect(marginDotBtn).not.toBeNull();
      fireEvent.click(marginDotBtn);

      const frame = container.querySelector<HTMLElement>(
        '.beread-spotlight-frame'
      )!;
      expect(frame).not.toBeNull();
      expect(frame.classList.contains('is-thinking')).toBe(false);
      expect(frame.querySelectorAll('.beread-spotlight-base')).toHaveLength(1);
      expect(
        frame.querySelectorAll(
          '.beread-spotlight-orbit, .beread-spotlight-orbit-counter'
        )
      ).toHaveLength(0);

      // Streaming capsule turn mounts the 6 animated orbit rects
      act(() => {
        useAgentStore.setState({
          isStreaming: true,
          activeTurnId: 'turn-spot',
          capsuleActiveTurnId: 'turn-spot',
        });
      });

      expect(frame.classList.contains('is-thinking')).toBe(true);
      expect(frame.querySelectorAll('.beread-spotlight-base')).toHaveLength(1);
      expect(
        frame.querySelectorAll(
          '.beread-spotlight-orbit, .beread-spotlight-orbit-counter'
        )
      ).toHaveLength(6);

      // Returning to static unmounts the orbit rects again
      act(() => {
        useAgentStore.setState({
          isStreaming: false,
          activeTurnId: null,
        });
      });

      expect(frame.classList.contains('is-thinking')).toBe(false);
      expect(frame.querySelectorAll('.beread-spotlight-base')).toHaveLength(1);
      expect(
        frame.querySelectorAll(
          '.beread-spotlight-orbit, .beread-spotlight-orbit-counter'
        )
      ).toHaveLength(0);
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('displays only the model name in SpotlightCapsule badge without the Tivano prefix', () => {
    setupReadingStores({
      capsuleOpen: true,
      capsuleActiveTurnId: 'turn-badge',
      isStreaming: false,
      messages: [
        {
          id: 'm-badge',
          role: 'assistant',
          turnId: 'turn-badge',
          surface: 'capsule',
          displayContent: '完成回答',
          turnStatus: 'complete',
        },
      ],
    });

    useAgentStore.setState({
      providers: [
        {
          id: 'tivano',
          label: 'Tivano',
          available: true,
          models: [
            {
              id: 'claude-sonnet-4-6',
              label: 'Claude Sonnet 4.6',
              isDefault: true,
            },
          ],
        },
      ],
      activeProvider: 'tivano',
      modelByProvider: { tivano: 'claude-sonnet-4-6' },
    });

    const { container } = render(
      <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
    );

    const badge = container.querySelector('.beread-s1-capsule-agent-badge');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('Claude Sonnet 4.6');
    expect(badge!.textContent).not.toContain('Tivano · ');
  });

  it('does not close an active streaming sidebar when clicking text-selection pill actions', () => {
    const { setCapsuleOpen } = setupReadingStores({
      content: 'First paragraph text here.\n\nSecond paragraph.\n',
      assistantOpen: true,
      capsuleOpen: false,
      isStreaming: true,
      activeTurnId: 'turn-sidebar-stream',
    });
    const sendPrompt = vi.fn().mockResolvedValue(null);
    useAgentStore.setState({ sendPrompt });

    const pendingRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        pendingRafs.set(id, cb);
        return id;
      });
    const cancelRafSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((id: number) => {
        pendingRafs.delete(id);
      });
    const flushRaf = () => {
      const callbacks = Array.from(pendingRafs.values());
      pendingRafs.clear();
      act(() => {
        for (const cb of callbacks) {
          cb(0);
        }
      });
    };

    const makeRect = (
      left: number,
      top: number,
      right: number,
      bottom: number
    ): DOMRect =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    const getSelectionSpy = vi.spyOn(window, 'getSelection');

    try {
      const { container } = render(
        <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
      );

      const articleEl = container.querySelector<HTMLElement>(
        '.beread-reading-column'
      )!;
      const p1El = container.querySelector<HTMLElement>('.beread-prose > p')!;
      const textNode = p1El.firstChild as Text;
      expect(textNode.nodeType).toBe(Node.TEXT_NODE);

      vi.spyOn(articleEl, 'getBoundingClientRect').mockReturnValue(
        makeRect(100, 0, 920, 800)
      );

      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 15);
      range.getBoundingClientRect = () => makeRect(164, 96, 320, 120);

      getSelectionSpy.mockReturnValue({
        toString: () => 'First paragraph',
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: textNode,
        focusNode: textNode,
        getRangeAt: () => range,
      } as unknown as Selection);

      fireEvent.mouseUp(p1El);
      flushRaf();

      const rewriteBtn = screen.getByRole('button', { name: '改写' });
      const explainBtn = screen.getByRole('button', { name: '解释' });
      const askBtn = screen.getByRole('button', { name: '问 AI' });

      fireEvent.click(rewriteBtn);
      expect(setCapsuleOpen).not.toHaveBeenCalled();
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(useAgentStore.getState().assistantOpen).toBe(true);
      expect(useAgentStore.getState().capsuleOpen).toBe(false);
      expect(
        screen.getByText('AI 正在回复中，请稍候或先停止当前任务')
      ).toBeTruthy();

      fireEvent.click(explainBtn);
      expect(setCapsuleOpen).not.toHaveBeenCalled();
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(useAgentStore.getState().assistantOpen).toBe(true);
      expect(useAgentStore.getState().capsuleOpen).toBe(false);

      fireEvent.click(askBtn);
      expect(setCapsuleOpen).not.toHaveBeenCalled();
      expect(useAgentStore.getState().assistantOpen).toBe(true);
      expect(useAgentStore.getState().capsuleOpen).toBe(false);
    } finally {
      getSelectionSpy.mockRestore();
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('restores ReadingSurface to the anchored block scroll offset on mode switch while starting a new file without an anchor at 0', () => {
    const fileA = '/DemoVault/mode-switch-anchor-a.md';
    const fileB = '/DemoVault/mode-switch-anchor-b.md';
    const contentA = [
      '# Top Heading',
      '',
      'Paragraph one text.',
      '',
      'Paragraph two text.',
      '',
      'Paragraph three text.',
    ].join('\n');
    const contentB = '# Fresh Document\n\nOpening paragraph.\n';

    const makeRect = (
      left: number,
      top: number,
      right: number,
      bottom: number
    ): DOMRect =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    setupReadingStores({ activePath: fileA, content: contentA });
    useVaultStore.setState({ viewMode: 'edit' });

    const unregisterSampler = registerActiveViewportSampler(() => ({
      path: fileA,
      line: 5,
      intraBlockRatio: 0.5,
      atTop: false,
    }));

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('beread-reading-scroll')) {
          return makeRect(0, 40, 1000, 840);
        }
        if (this.tagName === 'P' && this.getAttribute('data-bk-start') === '4') {
          return makeRect(100, 460, 800, 540);
        }
        return makeRect(0, 0, 0, 0);
      });

    try {
      useVaultStore.getState().setViewMode('read');
      unregisterSampler();
      expect(peekModeSwitchViewportAnchor(fileA)).toEqual({
        path: fileA,
        line: 5,
        intraBlockRatio: 0.5,
        atTop: false,
      });

      const { container } = render(
        <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
      );

      const scrollEl = container.querySelector<HTMLElement>(
        '.beread-reading-scroll'
      )!;
      expect(scrollEl).not.toBeNull();
      expect(scrollEl.scrollTop).toBe(460);
      expect(peekModeSwitchViewportAnchor(fileA)).toBeNull();

      act(() => {
        useVaultStore.setState({
          activePath: fileB,
          content: contentB,
          savedContent: contentB,
          lastDiskContent: contentB,
        });
      });

      expect(scrollEl.scrollTop).toBe(0);
    } finally {
      rectSpy.mockRestore();
      unregisterSampler();
      consumeModeSwitchViewportAnchor(fileA);
      consumeModeSwitchViewportAnchor(fileB);
    }
  });

  it('maps multi-line blocks to internal source lines and samples the scrolled split-mode reading pane over an unscrolled source pane', () => {
    const fileSplit = '/DemoVault/split-multiline.md';
    const listLines = Array.from({ length: 10 }, (_, idx) => `- Item ${idx + 1}`);
    const content = ['# Intro', '', ...listLines].join('\n');

    const makeRect = (
      left: number,
      top: number,
      right: number,
      bottom: number
    ): DOMRect =>
      ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    setupReadingStores({ activePath: fileSplit, content });
    useVaultStore.setState({ viewMode: 'split' });

    const unregisterSource = registerActiveViewportSampler(
      () => ({
        path: fileSplit,
        line: 1,
        intraBlockRatio: 0,
        atTop: true,
      }),
      'source'
    );

    let listTop = -100;
    let listBottom = 300;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('beread-reading-scroll')) {
          return makeRect(0, 0, 1000, 800);
        }
        if (this.tagName === 'UL') {
          return makeRect(80, listTop, 760, listBottom);
        }
        return makeRect(0, 0, 0, 0);
      });

    try {
      const { container, unmount } = render(
        <ReadingSurface
          surfaceMode="read"
          previewDebounceMs={200}
          onOpenAiSidebar={vi.fn()}
        />
      );
      const splitScrollEl = container.querySelector<HTMLElement>(
        '.beread-reading-scroll'
      )!;
      splitScrollEl.style.paddingTop = '60px';
      // Simulate user scrolling the split reading pane halfway into the 10-line list
      // (`startLine = 3..12`, `viewportTop = 60`, `rect = [-140..260]` -> `blockRatio = 200/400 = 0.5` -> `line = 8`).
      listTop = -140;
      listBottom = 260;
      splitScrollEl.scrollTop = 200;
      fireEvent.scroll(splitScrollEl);

      act(() => {
        useVaultStore.getState().setViewMode('read');
      });
      unregisterSource();
      unmount();

      const sampled = peekModeSwitchViewportAnchor(fileSplit);
      expect(sampled).toEqual({
        path: fileSplit,
        line: 8,
        intraBlockRatio: 0,
        atTop: false,
      });

      // Now mount primary ReadingSurface and verify line 8 inside `3..12` restores 50% into the 400px list!
      listTop = 160;
      listBottom = 560;
      const primary = render(
        <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
      );
      const primaryScrollEl = primary.container.querySelector<HTMLElement>(
        '.beread-reading-scroll'
      )!;
      // rect.top (160) - scrollRect.top (0) + scrollTop (0) - topInset (0 in jsdom default) + (5/10)*400 = 360
      expect(primaryScrollEl.scrollTop).toBe(360);
    } finally {
      rectSpy.mockRestore();
      unregisterSource();
      consumeModeSwitchViewportAnchor(fileSplit);
    }
  });

  it('opens external https://, mailto:, file://, and cross-vault ../ .md links cleanly on click in Read Mode', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const selectFileMock = vi.fn().mockResolvedValue(undefined);
    const revealInFinderMock = vi.fn().mockResolvedValue(undefined);

    try {
      setupReadingStores({
        activePath: '/Users/reader/VaultA/docs/guide.md',
        content: [
          'Read [Docs](https://example.com/docs) or [Mail](mailto:hi@example.com).',
          '',
          'Open [FileNote](file:///Users/reader/OtherVault/note.md), [Archive](file:///Users/reader/Downloads/pack.zip), and [CrossVault](../../OtherVault/sibling.md).',
        ].join('\n'),
      });
      useVaultStore.setState({
        vaultPath: '/Users/reader/VaultA',
        selectFile: selectFileMock as unknown as ReturnType<
          typeof useVaultStore.getState
        >['selectFile'],
        revealInFinder: revealInFinderMock as unknown as ReturnType<
          typeof useVaultStore.getState
        >['revealInFinder'],
      });

      const { container } = render(
        <ReadingSurface surfaceMode="read" onOpenAiSidebar={vi.fn()} />
      );

      // 1. External https:// link calls window.open with preventDefault
      const extLink = container.querySelector<HTMLAnchorElement>(
        '.beread-prose a[href="https://example.com/docs"]'
      );
      expect(extLink).not.toBeNull();
      const extClick = fireEvent.click(extLink!);
      expect(extClick).toBe(false);
      expect(openSpy).toHaveBeenCalledWith(
        'https://example.com/docs',
        '_blank',
        'noopener,noreferrer'
      );

      // 2. mailto: link calls window.open
      const mailLink = container.querySelector<HTMLAnchorElement>(
        '.beread-prose a[href="mailto:hi@example.com"]'
      );
      expect(mailLink).not.toBeNull();
      fireEvent.click(mailLink!);
      expect(openSpy).toHaveBeenCalledWith(
        'mailto:hi@example.com',
        '_blank',
        'noopener,noreferrer'
      );

      // 3. file:// .md link opens via selectFile with decoded POSIX path
      const fileMdLink = container.querySelector<HTMLAnchorElement>(
        '.beread-prose a[href="file:///Users/reader/OtherVault/note.md"]'
      );
      expect(fileMdLink).not.toBeNull();
      fireEvent.click(fileMdLink!);
      expect(selectFileMock).toHaveBeenCalledWith('/Users/reader/OtherVault/note.md');

      // 4. Non-markdown file:// link reveals safely in Finder
      const fileZipLink = container.querySelector<HTMLAnchorElement>(
        '.beread-prose a[href="file:///Users/reader/Downloads/pack.zip"]'
      );
      expect(fileZipLink).not.toBeNull();
      fireEvent.click(fileZipLink!);
      expect(revealInFinderMock).toHaveBeenCalledWith(
        '/Users/reader/Downloads/pack.zip'
      );

      // 5. Cross-vault relative ../../OtherVault/sibling.md resolves naturally past vault root
      selectFileMock.mockClear();
      const crossVaultLink = container.querySelector<HTMLAnchorElement>(
        '.beread-prose a[data-beread-md-link="../../OtherVault/sibling.md"]'
      );
      expect(crossVaultLink).not.toBeNull();
      fireEvent.click(crossVaultLink!);
      expect(selectFileMock).toHaveBeenCalledWith(
        '/Users/reader/OtherVault/sibling.md'
      );
    } finally {
      openSpy.mockRestore();
    }
  });
});
