import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  ReadingSurface,
  isPointOverSelectableTextGlyph,
} from './ReadingSurface';
import { ScrollAnchor } from './readingAnchor';
import { useAgentStore, type AgentMessage } from '../stores/agentStore';
import {
  consumeModeSwitchViewportAnchor,
  peekModeSwitchViewportAnchor,
  registerActiveViewportSampler,
  useVaultStore,
} from '../stores/vaultStore';
import { resolveBlockByteRange } from '../editor/blockMap';
import {
  clearNoteEmbedContentCache,
  getCachedNoteEmbedContent,
  setCachedNoteEmbedContent,
} from '../editor/navigationAndAssets';
import * as richMedia from '../editor/richMedia';
import { renderKatexToHtml } from '../editor/richMedia';
import * as bridge from '../services/bridge';
import * as smartTableLayout from '../utils/smartTableLayout';
import type { FileBlockDiffs, TreeNode } from '../types';

vi.mock('../editor/richMedia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor/richMedia')>();
  return {
    ...actual,
    hydrateRichMediaElement: vi.fn(actual.hydrateRichMediaElement),
    hydrateRichMediaInContainer: vi.fn(actual.hydrateRichMediaInContainer),
  };
});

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
  // jsdom has no layout, so every other rect is empty too.
  Range.prototype.getBoundingClientRect ??= () =>
    document.createElement('div').getBoundingClientRect();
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
    clearNoteEmbedContentCache();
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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

    render(<ReadingSurface onOpenAiSidebar={vi.fn()} />);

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

  it('renders clean prose without inline diff gutter or 接受/撤回 buttons even when turnDiffsByTurnId has diffs for the open file', () => {
    const content = 'First paragraph\n\nSecond paragraph\n';
    const encoder = new TextEncoder();
    const firstBytes = encoder.encode('First paragraph\n\n');
    const secondBytes = encoder.encode('Second paragraph\n');
    setupReadingStores({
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

    const { container } = render(<ReadingSurface onOpenAiSidebar={vi.fn()} />);

    expect(screen.getByText('First paragraph')).toBeTruthy();
    expect(screen.getByText('Second paragraph')).toBeTruthy();
    expect(container.querySelector('.beread-ai-mod-gutter')).toBeNull();
    expect(container.querySelector('.beread-ai-mod-block')).toBeNull();
    expect(screen.queryByRole('button', { name: '接受' })).toBeNull();
    expect(screen.queryByRole('button', { name: '对比' })).toBeNull();
    expect(screen.queryByRole('button', { name: '撤回' })).toBeNull();
  });

  it('attaches full rawHtmlByteLen and generous HTML excerpt when asking AI on an HTML block', async () => {
    const body = 'A'.repeat(600);
    const htmlBlock = `<div class="card"><p>${body}</p></div>`;
    setupReadingStores({
      content: `# Title\n\n${htmlBlock}\n`,
    });
    const onOpenAiSidebar = vi.fn();

    render(<ReadingSurface onOpenAiSidebar={onOpenAiSidebar} />);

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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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

    render(<ReadingSurface onOpenAiSidebar={vi.fn()} />);

    fireEvent.click(screen.getByText('Other'));
    expect(openFileAtTarget).toHaveBeenCalledWith('/DemoVault/other.md', {
      headingSlug: 'api-guide',
    });

    fireEvent.click(screen.getByText('MDX'));
    expect(openFileAtTarget).toHaveBeenCalledWith('/DemoVault/doc.mdx', {
      headingSlug: 'overview',
    });
  });

  it('In-page Find matches across inline elements, skips frontmatter/link URLs, and keeps replace disabled in ReadingSurface', () => {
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
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    // Reading surface is strictly read-only: replace controls stay disabled/hidden.
    expect(screen.queryByLabelText('替换为')).toBeNull();
    expect(
      (screen.getByTitle('切换到编辑模式以替换') as HTMLButtonElement).disabled
    ).toBe(true);

    const findInput = screen.getByLabelText('查找文本') as HTMLInputElement;
    expect(findInput).not.toBeNull();

    // 1. Cross-inline-element match: `hello **world**` matches `hello world`
    fireEvent.change(findInput, { target: { value: 'hello world' } });
    expect(container.querySelector('.beread-find-badge')?.textContent).toBe('1 / 1');

    // 2. Searching `foo` skips frontmatter (`title: foo`) and link destination (`https://example.com/foo`)
    fireEvent.change(findInput, { target: { value: 'foo' } });
    expect(container.querySelector('.beread-find-badge')?.textContent).toBe('1 / 2');
  });

  it('marks rendered Mermaid blocks stale or pending when documentElement data-color-mode flips', async () => {
    document.documentElement.setAttribute('data-color-mode', 'light');
    setupReadingStores({
      content: '```mermaid\ngraph TD\nA-->B\n```\n',
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
          mermaidEl.getAttribute('data-mermaid-stale') === 'true' ||
          mermaidEl.getAttribute('data-mermaid-theme') === 'dark'
      ).toBe(true);
    });

    document.documentElement.removeAttribute('data-color-mode');
  });

  it('hydrates Read Mode Markdown tables inside .beread-table-frame via attachSmartTableFrame and disposes cleanly on re-render, document switch, and unmount', () => {
    // jsdom has no layout: give table containers a width so smart layout runs.
    const tableWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return /beread-(?:lp-)?table-(?:wrap|scroll|frame)/.test(this.className) ? 720 : 0;
      });
    onTestFinished(() => tableWidthSpy.mockRestore());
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
      // 1. Cursor sync matches glyph hit-tester 1:1 (rAF-coalesced)
      dispatchPointer(h1El, 'pointermove', 215, 50);
      flushRaf();
      expect(articleEl.style.cursor).toBe('text');

      dispatchPointer(h1El, 'pointermove', 520, 50);
      flushRaf();
      expect(articleEl.style.cursor).toBe('default');

      dispatchPointer(chunkEl, 'pointermove', 215, 84);
      flushRaf();
      expect(articleEl.style.cursor).toBe('default');

      dispatchPointer(articleEl, 'pointermove', 120, 50);
      flushRaf();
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
        <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
        <ReadingSurface onOpenAiSidebar={vi.fn()} />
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

  it('renders 4 prose quick actions in SpotlightCapsule for a Markdown paragraph and sends structured instructions', () => {
    setupReadingStores({
      content: 'First paragraph text here.\n\nSecond paragraph.\n',
      capsuleOpen: false,
      isStreaming: false,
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

    try {
      const { container } = render(
        <ReadingSurface onOpenAiSidebar={vi.fn()} />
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

      const chipsWrap = container.querySelector<HTMLElement>(
        '.beread-s1-capsule-chips'
      );
      expect(chipsWrap?.getAttribute('data-target-kind')).toBe('prose');

      const chips = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.beread-s1-capsule-chip')
      );
      expect(chips.map((el) => el.textContent)).toEqual([
        '精简润色',
        '提炼要点',
        '转视觉卡',
        '核查一致性',
      ]);

      // WebKit reports the Enter / Escape that operates an IME candidate as keyCode 229, isComposing false.
      const capsuleInput = container.querySelector<HTMLInputElement>('.beread-s1-capsule-input')!;
      fireEvent.change(capsuleInput, { target: { value: '帮我gai' } });
      fireEvent.keyDown(capsuleInput, { key: 'Enter', keyCode: 229 });
      fireEvent.keyDown(capsuleInput, { key: 'Escape', keyCode: 229 });
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(container.querySelector('.beread-s1-capsule-input')).toBe(capsuleInput);

      fireEvent.click(chips[0]);
      expect(sendPrompt).toHaveBeenCalledTimes(1);
      const [polishPrompt, polishOptions] = sendPrompt.mock.calls[0];
      expect(polishPrompt).not.toBe('精简润色');
      expect(polishPrompt).toContain('就地');
      expect(polishPrompt).toContain('Markdown');
      expect(polishOptions).toEqual(
        expect.objectContaining({
          surface: 'capsule',
          overrideChips: [
            expect.objectContaining({
              kind: 'selection',
              path: '/DemoVault/note.md',
              excerpt: expect.stringContaining('First paragraph text here.'),
            }),
          ],
        })
      );

      sendPrompt.mockClear();
      fireEvent.click(chips[3]);
      expect(sendPrompt).toHaveBeenCalledTimes(1);
      expect(sendPrompt.mock.calls[0][0]).toContain('不要直接改写文档文件');
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('renders 4 HTML-block quick actions in SpotlightCapsule for an embedded HTML block and sends Shadow DOM instructions', async () => {
    const htmlBlock = '<div class="card"><p>Revenue grew 24% YoY</p></div>';
    setupReadingStores({
      content: `# Report\n\nIntro paragraph.\n\n${htmlBlock}\n`,
      capsuleOpen: false,
      isStreaming: false,
    });
    const sendPrompt = vi.fn().mockResolvedValue(null);
    useAgentStore.setState({ sendPrompt });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    await waitFor(() => {
      expect(
        container.querySelector(
          '.beread-html-block[data-start-line][data-end-line]'
        )
      ).not.toBeNull();
    });
    const htmlBlockEl = container.querySelector<HTMLElement>(
      '.beread-html-block[data-start-line][data-end-line]'
    )!;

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
      const articleEl = container.querySelector<HTMLElement>(
        '.beread-reading-column'
      )!;
      vi.spyOn(articleEl, 'getBoundingClientRect').mockReturnValue(
        makeRect(100, 0, 920, 800)
      );
      vi.spyOn(htmlBlockEl, 'getBoundingClientRect').mockReturnValue(
        makeRect(164, 140, 856, 220)
      );

      fireEvent.mouseMove(htmlBlockEl, { clientX: 220, clientY: 160 });
      flushRaf();

      const marginDotBtn = container.querySelector<HTMLButtonElement>(
        '.beread-s1-margin-dot'
      )!;
      expect(marginDotBtn).not.toBeNull();
      fireEvent.click(marginDotBtn);

      const chipsWrap = container.querySelector<HTMLElement>(
        '.beread-s1-capsule-chips'
      );
      expect(chipsWrap?.getAttribute('data-target-kind')).toBe('html_block');

      const chips = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.beread-s1-capsule-chip')
      );
      expect(chips.map((el) => el.textContent)).toEqual([
        '精简文案',
        '优化层级',
        '改对比卡',
        '转纯文本',
      ]);

      fireEvent.click(chips[1]);
      expect(sendPrompt).toHaveBeenCalledTimes(1);
      const [hierarchyPrompt, hierarchyOptions] = sendPrompt.mock.calls[0];
      expect(hierarchyPrompt).not.toBe('优化层级');
      expect(hierarchyPrompt).toContain('<style>');
      expect(hierarchyPrompt).toContain('var(--beread-*)');
      expect(hierarchyPrompt).toContain('<script>');
      expect(hierarchyOptions).toEqual(
        expect.objectContaining({
          surface: 'capsule',
          overrideChips: [
            expect.objectContaining({
              kind: 'html_block',
              path: '/DemoVault/note.md',
              excerpt: htmlBlock,
            }),
          ],
        })
      );

      sendPrompt.mockClear();
      fireEvent.click(chips[3]);
      expect(sendPrompt).toHaveBeenCalledTimes(1);
      expect(sendPrompt.mock.calls[0][0]).toContain('Markdown');
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('triggers a visual-card AI request with selection context when clicking 转视觉卡 in the floating text-selection pill', () => {
    setupReadingStores({
      content: 'Key metrics: Q1 +18%, Q2 +24%.\n\nFollow-up paragraph.\n',
      capsuleOpen: false,
      isStreaming: false,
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
        <ReadingSurface onOpenAiSidebar={vi.fn()} />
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

      const selectedText = 'Key metrics: Q1 +18%, Q2 +24%.';
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, selectedText.length);
      range.getBoundingClientRect = () => makeRect(164, 96, 420, 120);

      getSelectionSpy.mockReturnValue({
        toString: () => selectedText,
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: textNode,
        focusNode: textNode,
        getRangeAt: () => range,
      } as unknown as Selection);

      fireEvent.mouseUp(p1El);
      flushRaf();

      const pillEl = container.querySelector<HTMLElement>(
        '.beread-text-sel-pill'
      );
      expect(pillEl).not.toBeNull();

      const pillButtons = Array.from(
        pillEl!.querySelectorAll<HTMLButtonElement>('.beread-text-sel-btn')
      );
      expect(pillButtons.map((el) => el.textContent?.trim())).toEqual([
        '问 AI',
        '改写',
        '解释',
        '转视觉卡',
      ]);

      fireEvent.click(pillButtons[3]);

      expect(sendPrompt).toHaveBeenCalledTimes(1);
      const [promptText, options] = sendPrompt.mock.calls[0];
      expect(promptText).toContain('HTML 视觉卡片');
      expect(promptText).toContain('<style>');
      expect(promptText).toContain('var(--beread-*)');
      expect(options).toEqual(
        expect.objectContaining({
          surface: 'capsule',
          overrideChips: [
            expect.objectContaining({
              kind: 'selection',
              path: '/DemoVault/note.md',
              startLine: 1,
              endLine: 1,
              excerpt: selectedText,
            }),
          ],
        })
      );
      expect(container.querySelector('.beread-text-sel-pill')).toBeNull();
      expect(useAgentStore.getState().capsuleOpen).toBe(true);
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
          const { scrollTop } = this.closest('.beread-reading-scroll')!;
          return makeRect(100, 460 - scrollTop, 800, 540 - scrollTop);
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
        <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
          const { scrollTop } = this.closest('.beread-reading-scroll')!;
          return makeRect(80, listTop - scrollTop, 760, listBottom - scrollTop);
        }
        return makeRect(0, 0, 0, 0);
      });

    try {
      const { container, unmount } = render(
        <ReadingSurface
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
      listTop = 60;
      listBottom = 460;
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
        <ReadingSurface onOpenAiSidebar={vi.fn()} />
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
        <ReadingSurface onOpenAiSidebar={vi.fn()} />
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

  it('renders footnotes across slices on first render (cold cache-miss path) without losing definitions', () => {
    const filler = Array.from(
      { length: 30 },
      (_, idx) => `## Filler ${idx + 1}\n\nParagraph ${idx + 1} body text.`
    ).join('\n\n');
    const content = [
      'First render footnote check[^cold-fn-1].',
      '',
      filler,
      '',
      '[^cold-fn-1]: Footnote body rendered immediately on cache miss.',
    ].join('\n');

    setupReadingStores({
      activePath: '/DemoVault/footnote-first-render.md',
      content,
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const refLink = container.querySelector('.beread-footnote-ref a');
    expect(refLink).not.toBeNull();
    const footnotesSection = container.querySelector('.beread-footnotes');
    expect(footnotesSection).not.toBeNull();
    expect(footnotesSection!.textContent).toContain(
      'Footnote body rendered immediately on cache miss.'
    );
  });

  it('links each citation of a repeated footnote back from the list at the end, across chunks and edits', () => {
    const doc = (intro: string) =>
      [
        intro,
        '',
        'First citation[^shared] here.',
        '',
        '<div class="card"><p>Divider card</p></div>',
        '',
        'Second citation[^shared] after the card.',
        '',
        '[^shared]: Shared footnote body.',
      ].join('\n');
    const path = '/DemoVault/repeated-footnote.md';
    setupReadingStores({ activePath: path, content: doc('Intro') });
    const { container } = render(<ReadingSurface onOpenAiSidebar={vi.fn()} />);

    const expectLinks = (ids: string[]) => {
      const refs = Array.from(container.querySelectorAll<HTMLElement>('.beread-footnote-ref a'));
      expect(refs.map((a) => a.id)).toEqual(ids);
      for (const id of ids) {
        expect(container.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
      }
      const backrefs = Array.from(container.querySelectorAll('.beread-footnotes .beread-footnote-backref'));
      expect(backrefs.map((a) => a.getAttribute('href'))).toEqual(ids.map((id) => `#${id}`));
    };
    expectLinks(['fnref-shared', 'fnref-shared-2']);

    // Adding an earlier citation renumbers the unchanged chunks after it.
    act(() => {
      useVaultStore.setState({ content: doc('Intro with an earlier citation[^shared].') });
    });
    expectLinks(['fnref-shared', 'fnref-shared-2', 'fnref-shared-3']);
  });

  it('resolves link references and footnotes defined in another segment across an embedded HTML block', () => {
    const content = [
      'See [Cross Segment Ref][shared-ref] and note[^cross-seg-fn].',
      '',
      '<div class="card"><p>Embedded HTML divider</p></div>',
      '',
      '[shared-ref]: https://example.com/cross-segment',
      '',
      '[^cross-seg-fn]: Footnote defined after HTML block.',
    ].join('\n');

    setupReadingStores({
      activePath: '/DemoVault/cross-segment-defs.md',
      content,
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const resolvedLink = container.querySelector<HTMLAnchorElement>(
      '.beread-prose a[href="https://example.com/cross-segment"]'
    );
    expect(resolvedLink).not.toBeNull();
    expect(resolvedLink!.textContent).toBe('Cross Segment Ref');

    const footnotesSection = container.querySelector('.beread-footnotes');
    expect(footnotesSection).not.toBeNull();
    expect(footnotesSection!.textContent).toContain(
      'Footnote defined after HTML block.'
    );
  });

  it('preserves nested list and callout fold state across chunk hash changes and distinguishes duplicate headings', () => {
    const makeDoc = (tailParagraph: string) =>
      [
        '## Repeated Section',
        '',
        '- Parent bullet',
        '  - Child bullet A',
        '',
        '> [!tip]+ Foldable Tip',
        '> Tip body one',
        '',
        '## Repeated Section',
        '',
        '- Parent bullet',
        '  - Child bullet B',
        '',
        '> [!tip]+ Foldable Tip',
        '> Tip body two',
        '',
        tailParagraph,
      ].join('\n');

    setupReadingStores({
      activePath: '/DemoVault/fold-stability.md',
      content: makeDoc('Original tail text in same chunk.'),
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const foldableLis = Array.from(
      container.querySelectorAll<HTMLElement>('li.beread-li-foldable')
    );
    expect(foldableLis).toHaveLength(2);
    const secondLi = foldableLis[1]!;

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
    vi.spyOn(foldableLis[0]!, 'getBoundingClientRect').mockReturnValue(
      makeRect(100, 100, 500, 140)
    );
    vi.spyOn(secondLi, 'getBoundingClientRect').mockReturnValue(
      makeRect(100, 300, 500, 340)
    );

    fireEvent.pointerDown(secondLi, { button: 0, clientX: 70, clientY: 310 });
    fireEvent.click(secondLi, { button: 0, clientX: 70, clientY: 310 });
    expect(secondLi.getAttribute('data-folded')).toBe('true');
    expect(foldableLis[0]!.getAttribute('data-folded')).toBeNull();

    const callouts = Array.from(
      container.querySelectorAll<HTMLElement>(
        '.beread-callout[data-callout-foldable="true"]'
      )
    );
    expect(callouts).toHaveLength(2);
    const secondCalloutTitle = callouts[1]!.querySelector<HTMLElement>(
      '.beread-callout-title'
    )!;
    fireEvent.click(secondCalloutTitle);
    expect(callouts[1]!.getAttribute('data-callout-collapsed')).toBe('true');
    expect(callouts[0]!.getAttribute('data-callout-collapsed')).toBe('false');

    act(() => {
      useVaultStore.setState({
        content: makeDoc('Updated tail text that changes chunk content hash.'),
      });
    });

    const nextLis = Array.from(
      container.querySelectorAll<HTMLElement>('li.beread-li-foldable')
    );
    expect(nextLis).toHaveLength(2);
    expect(nextLis[0]!.getAttribute('data-folded')).toBeNull();
    expect(nextLis[1]!.getAttribute('data-folded')).toBe('true');

    const nextCallouts = Array.from(
      container.querySelectorAll<HTMLElement>(
        '.beread-callout[data-callout-foldable="true"]'
      )
    );
    expect(nextCallouts).toHaveLength(2);
    expect(nextCallouts[0]!.getAttribute('data-callout-collapsed')).toBe('false');
    expect(nextCallouts[1]!.getAttribute('data-callout-collapsed')).toBe('true');
  });

  it('keys note embed caches by per-file fileRevisionByPath so unrelated saves do not re-read mounted embeds', async () => {
    const tree: TreeNode[] = [
      { name: 'host.md', path: '/DemoVault/host.md', isDir: false, children: [] },
      { name: 'EmbedA.md', path: '/DemoVault/EmbedA.md', isDir: false, children: [] },
      { name: 'OtherB.md', path: '/DemoVault/OtherB.md', isDir: false, children: [] },
    ];

    let embedAContent = 'Initial Embed A body';
    const readDocMock = vi
      .mocked(bridge.readDocument)
      .mockImplementation(async (path: string) => ({
        path,
        content: path === '/DemoVault/EmbedA.md' ? embedAContent : '',
        sha256: 'sha-embed-a',
      }));
    readDocMock.mockClear();

    setupReadingStores({
      activePath: '/DemoVault/host.md',
      content: '![[EmbedA]]',
      tree,
    });
    useVaultStore.setState({
      fileRevisionByPath: {},
    } as Record<string, unknown>);

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const card = container.querySelector<HTMLElement>('.beread-embed-card')!;
    await waitFor(() => {
      expect(card.querySelector('.beread-embed-body')?.textContent).toContain(
        'Initial Embed A body'
      );
    });
    expect(readDocMock).toHaveBeenCalledTimes(1);

    // Updating an unrelated note's revision must NOT re-read or re-render EmbedA
    act(() => {
      useVaultStore.setState({
        fileRevisionByPath: { '/DemoVault/OtherB.md': 1 },
      } as Record<string, unknown>);
    });
    await Promise.resolve();
    expect(readDocMock).toHaveBeenCalledTimes(1);

    // Updating EmbedA's revision DOES re-read and refresh EmbedA
    embedAContent = 'Updated Embed A body';
    act(() => {
      useVaultStore.setState({
        fileRevisionByPath: {
          '/DemoVault/OtherB.md': 1,
          '/DemoVault/EmbedA.md': 1,
        },
      } as Record<string, unknown>);
    });
    await waitFor(() => {
      expect(card.querySelector('.beread-embed-body')?.textContent).toContain(
        'Updated Embed A body'
      );
    });
    expect(readDocMock).toHaveBeenCalledTimes(2);
  });

  it('includes text inside open HTML block shadow roots during in-page find', async () => {
    const content = [
      'Prose needle outside shadow.',
      '',
      '<div class="card"><p>Shadow needle inside html block.</p></div>',
    ].join('\n');

    setupReadingStores({
      activePath: '/DemoVault/shadow-find.md',
      content,
    });
    useVaultStore.setState({
      inPageFind: { open: true, showReplace: false, seedQuery: '', openSeq: 1 },
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    await waitFor(() => {
      const host = container.querySelector<HTMLElement>('.beread-html-shadow-host');
      expect(host?.shadowRoot?.textContent).toContain('Shadow needle');
    });

    const findInput = screen.getByLabelText('查找文本') as HTMLInputElement;
    fireEvent.change(findInput, { target: { value: 'needle' } });

    await waitFor(() => {
      expect(container.querySelector('.beread-find-badge')?.textContent).toBe('1 / 2');
    });
  });

  it('renders exactly one section.beread-footnotes after all prose chunks, numbered 1 and 2, for a long multi-chunk note', async () => {
    const filler = Array.from(
      { length: 40 },
      (_, idx) => `## Section ${idx + 1}\n\nParagraph ${idx + 1} filler text.`
    ).join('\n\n');
    const content = [
      'Opening paragraph with first ref[^alpha] and second ref[^beta].',
      '',
      filler,
      '',
      'Final chunk tail marker.',
      '',
      '[^alpha]: First footnote definition body.',
      '',
      '[^beta]: Second footnote definition body.',
    ].join('\n');

    setupReadingStores({
      activePath: '/DemoVault/multi-chunk-footnotes.md',
      content,
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    expect(await screen.findByText('Final chunk tail marker.')).toBeTruthy();
    await waitFor(() => {
      expect(
        container
          .querySelector('.beread-reading-scroll')
          ?.getAttribute('data-render-complete')
      ).toBe('true');
    });

    const chunks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose-chunk')
    );
    expect(chunks.length).toBeGreaterThan(1);

    const footnoteSections = Array.from(
      container.querySelectorAll<HTMLElement>('section.beread-footnotes')
    );
    expect(footnoteSections).toHaveLength(1);

    const footnotesSection = footnoteSections[0]!;
    expect(footnotesSection.closest('.beread-prose')).not.toBeNull();
    const lastChunk = chunks[chunks.length - 1]!;
    expect(
      lastChunk.compareDocumentPosition(footnotesSection) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).not.toBe(0);

    const refLinks = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('.beread-footnote-ref a')
    );
    expect(refLinks.map((a) => a.textContent)).toEqual(['1', '2']);
    expect(refLinks.map((a) => a.id)).toEqual(['fnref-alpha', 'fnref-beta']);
    expect(refLinks.map((a) => a.getAttribute('href'))).toEqual([
      '#fn-alpha',
      '#fn-beta',
    ]);

    const items = Array.from(
      footnotesSection.querySelectorAll<HTMLLIElement>('ol > li')
    );
    expect(items).toHaveLength(2);
    expect(items.map((li) => li.id)).toEqual(['fn-alpha', 'fn-beta']);
    expect(items[0]!.textContent).toContain('First footnote definition body.');
    expect(items[1]!.textContent).toContain('Second footnote definition body.');
    expect(
      items.map((li) =>
        li.querySelector<HTMLAnchorElement>('.beread-footnote-backref')?.getAttribute('href')
      )
    ).toEqual(['#fnref-alpha', '#fnref-beta']);
  });
});

describe('ReadingSurface scroll anchoring, warm cache & precise jumps', () => {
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

  const buildLongNote = (
    paragraphCount = 1200,
    options?: {
      headingAt?: number;
      headingText?: string;
      tailText?: string;
    }
  ): string => {
    const blocks: string[] = [];
    for (let i = 0; i < paragraphCount; i++) {
      if (options?.headingAt === i && options.headingText) {
        blocks.push(`## ${options.headingText}`);
      }
      blocks.push(`Paragraph ${i + 1} short body text.`);
    }
    if (options?.tailText) {
      blocks.push(options.tailText);
    }
    return blocks.join('\n\n');
  };

  const stubChunkGeometry = (options?: {
    getChunkHeight?: (index: number) => number;
  }) => {
    const getHeight = options?.getChunkHeight ?? (() => 500);

    const getChunkTopDoc = (index: number): number => {
      if (!options?.getChunkHeight) {
        return index * 500;
      }
      let top = 0;
      for (let i = 0; i < index; i++) {
        top += getHeight(i);
      }
      return top;
    };

    const getChunkIndex = (chunk: HTMLElement): number => {
      const parent = chunk.parentElement;
      if (!parent) return -1;
      let idx = 0;
      for (let i = 0; i < parent.children.length; i++) {
        const sibling = parent.children[i];
        if (sibling === chunk) return idx;
        if (sibling.classList.contains('beread-prose-chunk')) {
          idx++;
        }
      }
      return -1;
    };

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('beread-reading-scroll')) {
          return makeRect(0, 0, 1000, 800);
        }
        if (this.classList.contains('beread-prose-chunk')) {
          const idx = getChunkIndex(this);
          if (idx < 0) return makeRect(0, 0, 0, 0);
          const scrollEl = this.closest<HTMLElement>('.beread-reading-scroll');
          const scrollTop = scrollEl?.scrollTop ?? 0;
          const top = getChunkTopDoc(idx) - scrollTop;
          const height = getHeight(idx);
          return makeRect(0, top, 700, top + height);
        }
        const parent = this.parentElement;
        if (
          parent &&
          parent.classList.contains('beread-prose-chunk') &&
          this.hasAttribute('data-bk-start')
        ) {
          const chunkIdx = getChunkIndex(parent);
          if (chunkIdx < 0) return makeRect(0, 0, 0, 0);
          const scrollEl = parent.closest<HTMLElement>('.beread-reading-scroll');
          const scrollTop = scrollEl?.scrollTop ?? 0;
          let childIdx = 0;
          for (let i = 0; i < parent.children.length; i++) {
            if (parent.children[i] === this) {
              childIdx = i;
              break;
            }
          }
          const top = getChunkTopDoc(chunkIdx) + childIdx * 20 - scrollTop;
          return makeRect(0, top, 700, top + 20);
        }
        return makeRect(0, 0, 0, 0);
      });

    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('beread-reading-scroll') ? 800 : 0;
      });

    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (!this.classList.contains('beread-reading-scroll')) return 0;
        const count = this.querySelectorAll('.beread-prose-chunk').length;
        return Math.max(800, getChunkTopDoc(count));
      });

    const restore = () => {
      rectSpy.mockRestore();
      clientHeightSpy.mockRestore();
      scrollHeightSpy.mockRestore();
    };
    onTestFinished(restore);
    return restore;
  };

  const captureArticleResizeObserver = () => {
    const OrigResizeObserver = globalThis.ResizeObserver;
    const active = new Map<ResizeObserver, { cb: ResizeObserverCallback; targets: Set<Element> }>();
    globalThis.ResizeObserver = class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        active.set(this, { cb, targets: new Set() });
      }
      observe(target: Element) {
        active.get(this)?.targets.add(target);
      }
      unobserve(target: Element) {
        active.get(this)?.targets.delete(target);
      }
      disconnect() {
        active.delete(this);
      }
    };
    onTestFinished(() => {
      globalThis.ResizeObserver = OrigResizeObserver;
    });
    return (articleEl: HTMLElement, width = 700, height = 20000) => {
      let triggered = 0;
      for (const [observer, entry] of active) {
        if (!entry.targets.has(articleEl)) continue;
        triggered++;
        entry.cb(
          [
            {
              target: articleEl,
              contentRect: makeRect(0, 0, width, height),
              borderBoxSize: [],
              contentBoxSize: [],
              devicePixelContentBoxSize: [],
            } as unknown as ResizeObserverEntry,
          ],
          observer
        );
      }
      expect(triggered).toBeGreaterThan(0);
    };
  };

  const primeCachedLongNote = async (
    activePath: string,
    content: string
  ): Promise<number> => {
    setupReadingStores({ activePath, content });
    const { container, unmount } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );
    await waitFor(
      () => {
        expect(
          container
            .querySelector('.beread-reading-scroll')
            ?.getAttribute('data-render-complete')
        ).toBe('true');
      },
      { timeout: 10000 }
    );
    const chunkCount = container.querySelectorAll('.beread-prose-chunk').length;
    unmount();
    return chunkCount;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    clearNoteEmbedContentCache();
    useAgentStore.setState(INITIAL_AGENT_STATE, true);
    useVaultStore.setState(INITIAL_VAULT_STATE, true);
  });

  it('mounts all cached chunks synchronously with data-render-complete and marks large docs with is-large-doc on warm reopen', async () => {
    const path = '/DemoVault/warm-cache-reopen.md';
    const content = buildLongNote(1200);
    const cachedChunkCount = await primeCachedLongNote(path, content);
    expect(cachedChunkCount).toBeGreaterThan(30);

    stubChunkGeometry();
    setupReadingStores({ activePath: path, content });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const scrollEl = container.querySelector<HTMLElement>(
      '.beread-reading-scroll'
    )!;
    const articleEl = container.querySelector<HTMLElement>(
      '.beread-reading-column'
    )!;
    const chunks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose-chunk')
    );
    expect(chunks.length).toBe(cachedChunkCount);
    expect(chunks.every((c) => c.innerHTML.length > 0)).toBe(true);
    expect(scrollEl.getAttribute('data-render-complete')).toBe('true');
    expect(articleEl.classList.contains('is-large-doc')).toBe(true);
  });

  it('finds tail text during in-page find on a warm-cached long note', async () => {
    const path = '/DemoVault/cached-long-find.md';
    const content = buildLongNote(1200, {
      tailText: 'Tail paragraph containing UNIQUE_CACHED_FIND_NEEDLE marker.',
    });
    const cachedChunkCount = await primeCachedLongNote(path, content);
    expect(cachedChunkCount).toBeGreaterThan(30);

    stubChunkGeometry();
    setupReadingStores({ activePath: path, content });
    useVaultStore.setState({
      inPageFind: { open: true, showReplace: false, seedQuery: '', openSeq: 1 },
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const chunks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose-chunk')
    );
    expect(chunks.length).toBe(cachedChunkCount);

    const findInput = screen.getByLabelText('查找文本') as HTMLInputElement;
    fireEvent.change(findInput, {
      target: { value: 'UNIQUE_CACHED_FIND_NEEDLE' },
    });

    await waitFor(
      () => {
        expect(container.querySelector('.beread-find-badge')?.textContent).toBe(
          '1 / 1'
        );
      },
      { timeout: 3000 }
    );
    expect(chunks[chunks.length - 1]!.textContent).toContain(
      'UNIQUE_CACHED_FIND_NEEDLE'
    );
  });

  it('finds and scrolls to a deep heading target on a warm-cached long note', async () => {
    const path = '/DemoVault/cached-long-heading-target.md';
    const content = buildLongNote(1200, {
      headingAt: 1100,
      headingText: 'Deep Target Heading',
    });
    const cachedChunkCount = await primeCachedLongNote(path, content);
    expect(cachedChunkCount).toBeGreaterThan(30);

    stubChunkGeometry();
    setupReadingStores({ activePath: path, content });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const scrollEl = container.querySelector<HTMLElement>(
      '.beread-reading-scroll'
    )!;

    act(() => {
      useVaultStore.getState().requestScrollTarget({
        path,
        headingSlug: 'deep-target-heading',
      });
    });

    const headingEl = container.querySelector<HTMLElement>(
      '#deep-target-heading'
    );
    expect(headingEl).not.toBeNull();

    await waitFor(
      () => {
        const rect = headingEl!.getBoundingClientRect();
        expect(scrollEl.scrollTop).toBeGreaterThan(0);
        expect(rect.top).toBeGreaterThanOrEqual(0);
        expect(rect.bottom).toBeLessThanOrEqual(800);
      },
      { timeout: 5000 }
    );
  });

  it('returns to a tab with the same block pinned at the same viewport offset', async () => {
    const pathA = '/DemoVault/tab-anchor-return-a.md';
    const pathB = '/DemoVault/tab-anchor-return-b.md';
    const contentA = buildLongNote(1200);
    const contentB = '# Tab B\n\nShort companion note.\n';

    let aboveChunkHeight = 500;
    stubChunkGeometry({
      getChunkHeight: (idx) => (idx < 20 ? aboveChunkHeight : 500),
    });

    setupReadingStores({ activePath: pathA, content: contentA });
    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const scrollEl = container.querySelector<HTMLElement>(
      '.beread-reading-scroll'
    )!;
    await waitFor(
      () => {
        expect(scrollEl.getAttribute('data-render-complete')).toBe('true');
      },
      { timeout: 10000 }
    );
    // Allow initial scroll-restore rAFs to finish so tab-switch anchor capture is enabled.
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => resolve());
      });
    });

    const chunks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose-chunk')
    );
    expect(chunks.length).toBeGreaterThan(40);

    // Position chunk 20 child 3 at -5px from the top of scrollEl (bottom = +15px > 0).
    scrollEl.scrollTop = 10065;
    fireEvent.scroll(scrollEl);

    const anchoredBlock = chunks[20]!.children[3] as HTMLElement;
    const beforeOffset =
      anchoredBlock.getBoundingClientRect().top -
      scrollEl.getBoundingClientRect().top;
    const beforeText = anchoredBlock.textContent;
    expect(beforeOffset).toBe(-5);

    act(() => {
      useVaultStore.setState({
        activePath: pathB,
        content: contentB,
        savedContent: contentB,
        lastDiskContent: contentB,
      });
    });

    // Shift heights above chunk 20 by +2000px to verify block pinning rather than raw scrollTop.
    aboveChunkHeight = 600;

    act(() => {
      useVaultStore.setState({
        activePath: pathA,
        content: contentA,
        savedContent: contentA,
        lastDiskContent: contentA,
      });
    });

    const restoredBlocks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose > [data-bk-start]')
    );
    const restoredBlock = restoredBlocks.find(
      (el) => el.textContent === beforeText
    );
    expect(restoredBlock).not.toBeUndefined();
    const afterOffset =
      restoredBlock!.getBoundingClientRect().top -
      scrollEl.getBoundingClientRect().top;
    expect(afterOffset).toBe(beforeOffset);
    expect(scrollEl.scrollTop).toBe(12065);
  });

  it('mounts all chunks in the first commit on remount after changing one paragraph', async () => {
    const path = '/DemoVault/remount-single-change.md';
    const content = buildLongNote(1200);
    const cachedChunkCount = await primeCachedLongNote(path, content);
    expect(cachedChunkCount).toBeGreaterThan(40);

    const editedContent = content.replace(
      'Paragraph 500 short body text.',
      'Paragraph 500 edited body text.'
    );
    expect(editedContent).not.toBe(content);

    stubChunkGeometry();
    setupReadingStores({ activePath: path, content: editedContent });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const mountedChunks = container.querySelectorAll('.beread-prose-chunk');
    expect(mountedChunks.length).toBe(cachedChunkCount);
  });

  it('does not jump highlightQuery to an earlier occurrence while the note is still being rendered', async () => {
    const path = '/DemoVault/highlight-query-streaming.md';
    const filler = Array.from(
      { length: 150 },
      (_, idx) => `Filler paragraph ${idx + 1} without target phrase.`
    );
    const blocks = [
      'Early occurrence of EARLY_AND_LATE_QUERY at top.',
      ...filler,
      'Target occurrence of EARLY_AND_LATE_QUERY at bottom.',
    ];
    const content = blocks.join('\n\n');
    const targetLine = content.split('\n').length;

    const pendingRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const origRaf = window.requestAnimationFrame.bind(window);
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
    onTestFinished(() => {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    });

    setupReadingStores({ activePath: path, content });
    useVaultStore.setState({
      pendingScrollTarget: {
        path,
        line: targetLine,
        highlightQuery: 'EARLY_AND_LATE_QUERY',
        seq: 1,
      },
    });

    render(<ReadingSurface onOpenAiSidebar={vi.fn()} />);

    const earlyP = screen.getByText(
      'Early occurrence of EARLY_AND_LATE_QUERY at top.'
    );
    expect(
      screen.queryByText('Target occurrence of EARLY_AND_LATE_QUERY at bottom.')
    ).toBeNull();
    expect(earlyP.classList.contains('beread-line-flash')).toBe(false);
    expect(useVaultStore.getState().pendingScrollTarget).not.toBeNull();

    // Release rAF so the remaining chunks finish streaming.
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
    const queued = Array.from(pendingRafs.values());
    pendingRafs.clear();
    act(() => {
      for (const cb of queued) {
        origRaf(cb);
      }
    });

    const targetP = await screen.findByText(
      'Target occurrence of EARLY_AND_LATE_QUERY at bottom.',
      {},
      { timeout: 5000 }
    );
    await waitFor(
      () => {
        expect(useVaultStore.getState().pendingScrollTarget).toBeNull();
      },
      { timeout: 5000 }
    );

    expect(targetP.classList.contains('beread-line-flash')).toBe(true);
    expect(earlyP.classList.contains('beread-line-flash')).toBe(false);
  });

  it('adds follows-paragraph to a chunk starting with a list after a paragraph, and omits it after an embedded HTML block', () => {
    // 25 identical 'a' paragraphs reach PROSE_BLOCKS_PER_CHUNK without triggering an early content cut.
    const content = [
      ...Array.from({ length: 25 }, () => 'a'),
      '- List item after paragraph',
      'Paragraph right before html block.',
      '<div class="card"><p>Embedded HTML divider</p></div>',
      '- List item after html block',
    ].join('\n\n');

    setupReadingStores({
      activePath: '/DemoVault/follows-paragraph-list.md',
      content,
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const chunks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose-chunk')
    );
    const listAfterParagraphChunk = chunks.find(
      (chunk) =>
        chunk.firstElementChild?.tagName === 'UL' &&
        chunk.textContent?.includes('List item after paragraph')
    );
    const listAfterHtmlChunk = chunks.find(
      (chunk) =>
        chunk.firstElementChild?.tagName === 'UL' &&
        chunk.textContent?.includes('List item after html block')
    );

    expect(listAfterParagraphChunk).toBeDefined();
    expect(listAfterParagraphChunk!.classList.contains('follows-paragraph')).toBe(
      true
    );

    expect(listAfterHtmlChunk).toBeDefined();
    expect(listAfterHtmlChunk!.classList.contains('follows-paragraph')).toBe(
      false
    );
  });

  it('reuses shared warm note embed cache across remounts and strips ... YAML frontmatter', async () => {
    const tree: TreeNode[] = [
      { name: 'host.md', path: '/DemoVault/host-warm.md', isDir: false, children: [] },
      { name: 'WarmNote.md', path: '/DemoVault/WarmNote.md', isDir: false, children: [] },
    ];

    const readDocMock = vi.mocked(bridge.readDocument);
    readDocMock.mockClear();

    setCachedNoteEmbedContent(
      '/DemoVault/WarmNote.md',
      '---\ntitle: Warm Secret\n...\n\nWarm cached body text.',
      0
    );

    setupReadingStores({
      activePath: '/DemoVault/host-warm.md',
      content: '![[WarmNote]]',
      tree,
    });
    useVaultStore.setState({
      fileRevisionByPath: {},
    } as Record<string, unknown>);

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const card = container.querySelector<HTMLElement>('.beread-embed-card')!;
    expect(card.querySelector('.beread-embed-body')?.textContent).toContain(
      'Warm cached body text.'
    );
    expect(card.querySelector('.beread-embed-body')?.textContent).not.toContain(
      'Warm Secret'
    );
    // Warm shared cache hit must render synchronously without invoking readDocument
    expect(readDocMock).not.toHaveBeenCalled();
    expect(getCachedNoteEmbedContent('/DemoVault/WarmNote.md', 0)).toContain(
      'Warm cached body text.'
    );
  });

  it('hydrates warm cached KaTeX math synchronously on mount with zero pending flash', async () => {
    const formula = 'a^2 + b^2 = c^2';
    const warm = await renderKatexToHtml(formula, false);
    expect(warm.error).toBeUndefined();

    setupReadingStores({
      activePath: '/DemoVault/warm-math.md',
      content: `Pythagoras: $${formula}$`,
    });

    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const mathEl = container.querySelector<HTMLElement>('.beread-math-inline');
    expect(mathEl).not.toBeNull();
    expect(mathEl!.classList.contains('beread-math-pending')).toBe(false);
    expect(mathEl!.classList.contains('beread-math-rendered')).toBe(true);
    expect(mathEl!.innerHTML).toContain('katex');
  });

  it('never mutates scrollTop during handleScroll or height-only ResizeObserver events while scrolling rapidly or near/past the bottom', async () => {
    const path = '/DemoVault/scroll-no-mutate-height-resize.md';
    const content = buildLongNote(300);
    let aboveChunkHeight = 500;
    stubChunkGeometry({
      getChunkHeight: (idx) => (idx < 4 ? aboveChunkHeight : 500),
    });
    const triggerArticleResize = captureArticleResizeObserver();

    setupReadingStores({ activePath: path, content });
    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const scrollEl = container.querySelector<HTMLElement>(
      '.beread-reading-scroll'
    )!;
    const articleEl = container.querySelector<HTMLElement>(
      '.beread-reading-column'
    )!;

    await waitFor(
      () => {
        expect(scrollEl.getAttribute('data-render-complete')).toBe('true');
      },
      { timeout: 10000 }
    );

    expect(articleEl.classList.contains('is-large-doc')).toBe(false);
    // Seed initial ResizeObserver measurement at width 700.
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);

    const trackSpy = vi.spyOn(ScrollAnchor.prototype, 'track');
    onTestFinished(() => trackSpy.mockRestore());

    // Rapid downward scrolling paired with height-only ResizeObserver shifts must never
    // read layout synchronously in handleScroll or mutate scrollTop.
    scrollEl.scrollTop = 1200;
    fireEvent.scroll(scrollEl);
    aboveChunkHeight = 420;
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(1200);

    scrollEl.scrollTop = 2445;
    fireEvent.scroll(scrollEl);
    aboveChunkHeight = 350;
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(2445);
    expect(trackSpy).not.toHaveBeenCalled();

    // After the 150ms idle debounce, ScrollAnchor.track runs without mutating scrollTop.
    await waitFor(
      () => {
        expect(trackSpy).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000 }
    );
    expect(scrollEl.scrollTop).toBe(2445);

    // Subsequent stationary height-only resizes (growth or shrink at same width) do nothing.
    aboveChunkHeight = 600;
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(2445);
    aboveChunkHeight = 320;
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(2445);

    // Clamped at bottom and overscrolled past bottom must also never mutate scrollTop.
    const maxScroll = scrollEl.scrollHeight - scrollEl.clientHeight;
    scrollEl.scrollTop = maxScroll;
    fireEvent.scroll(scrollEl);
    aboveChunkHeight = 280;
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(maxScroll);

    const overscrolledTop = scrollEl.scrollHeight - scrollEl.clientHeight + 48;
    const tracksBeforeOverscroll = trackSpy.mock.calls.length;
    scrollEl.scrollTop = overscrolledTop;
    fireEvent.scroll(scrollEl);
    aboveChunkHeight = 260;
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(overscrolledTop);

    await waitFor(
      () => {
        expect(trackSpy.mock.calls.length).toBeGreaterThan(tracksBeforeOverscroll);
      },
      { timeout: 2000 }
    );
    aboveChunkHeight = 340;
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(overscrolledTop);
  });

  it('preserves anchored block offset on column width ResizeObserver via restoreOffset without double-subtracting at maxScroll', async () => {
    const path = '/DemoVault/width-resize-restore-offset.md';
    const content = buildLongNote(300);
    let aboveChunkHeight = 500;
    stubChunkGeometry({
      getChunkHeight: (idx) => (idx < 4 ? aboveChunkHeight : 500),
    });
    const triggerArticleResize = captureArticleResizeObserver();

    setupReadingStores({ activePath: path, content });
    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const scrollEl = container.querySelector<HTMLElement>(
      '.beread-reading-scroll'
    )!;
    const articleEl = container.querySelector<HTMLElement>(
      '.beread-reading-column'
    )!;

    await waitFor(
      () => {
        expect(scrollEl.getAttribute('data-render-complete')).toBe('true');
      },
      { timeout: 10000 }
    );

    const chunks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose-chunk')
    );
    expect(chunks.length).toBeGreaterThanOrEqual(10);

    // Seed initial ResizeObserver width at 700px.
    triggerArticleResize(articleEl, 700, scrollEl.scrollHeight);

    const trackSpy = vi.spyOn(ScrollAnchor.prototype, 'track');
    const restoreSpy = vi.spyOn(ScrollAnchor.prototype, 'restoreOffset');
    onTestFinished(() => {
      trackSpy.mockRestore();
      restoreSpy.mockRestore();
    });

    // Position chunk 4 child 2 at -5px from the top of scrollEl and wait for idle track.
    scrollEl.scrollTop = 2045;
    fireEvent.scroll(scrollEl);
    await waitFor(
      () => {
        expect(trackSpy).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000 }
    );

    const anchoredBlock = chunks[4]!.children[2] as HTMLElement;
    expect(
      anchoredBlock.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top
    ).toBe(-5);

    // Sub-pixel width jitter (<= 0.5px) is ignored.
    aboveChunkHeight = 520;
    triggerArticleResize(articleEl, 700.4, scrollEl.scrollHeight);
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(scrollEl.scrollTop).toBe(2045);

    // Column width change (700 -> 560) with +300px height growth above chunk 4 preserves offset via restoreOffset.
    aboveChunkHeight = 575;
    triggerArticleResize(articleEl, 560, scrollEl.scrollHeight);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(scrollEl.scrollTop).toBe(2345);
    expect(
      anchoredBlock.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top
    ).toBe(-5);

    // Width change within the 150ms idle window after scrolling must NOT yank back to the stale pre-scroll anchor.
    scrollEl.scrollTop = 3600;
    fireEvent.scroll(scrollEl);
    const restoreCallsBeforeQuickResize = restoreSpy.mock.calls.length;
    triggerArticleResize(articleEl, 640, scrollEl.scrollHeight);
    expect(restoreSpy).toHaveBeenCalledTimes(restoreCallsBeforeQuickResize);
    expect(scrollEl.scrollTop).toBe(3600);

    // Clamped at bottom: widening column shrinks scrollHeight and browser clamps scrollTop to new maxScroll;
    // restoreOffset must NOT double-subtract or pull scrollTop backward.
    const maxBefore = scrollEl.scrollHeight - scrollEl.clientHeight;
    const tracksBeforeBottom = trackSpy.mock.calls.length;
    scrollEl.scrollTop = maxBefore;
    fireEvent.scroll(scrollEl);
    await waitFor(
      () => {
        expect(trackSpy.mock.calls.length).toBeGreaterThan(tracksBeforeBottom);
      },
      { timeout: 2000 }
    );

    aboveChunkHeight = 450;
    const maxAfter = scrollEl.scrollHeight - scrollEl.clientHeight;
    expect(maxAfter).toBe(maxBefore - 500);
    scrollEl.scrollTop = maxAfter;
    triggerArticleResize(articleEl, 820, scrollEl.scrollHeight);
    expect(scrollEl.scrollTop).toBe(maxAfter);

    // Direct ScrollAnchor.restoreOffset check: no stale scrollTop subtraction and clamps cleanly to [0, maxScroll].
    aboveChunkHeight = 500;
    scrollEl.scrollTop = 2045;
    const anchor = new ScrollAnchor();
    anchor.track(scrollEl, articleEl);
    expect(anchor.block).toBe(anchoredBlock);
    expect(anchor.offset).toBe(-5);

    // Even if scrollTop moved since track(), delta uses live rect vs saved offset with no stale scrollTop subtraction.
    aboveChunkHeight = 700;
    scrollEl.scrollTop = 4800;
    expect(anchor.restoreOffset(scrollEl)).toBe(true);
    expect(scrollEl.scrollTop).toBe(2845);
    expect(
      anchoredBlock.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top
    ).toBe(-5);

    // Target exceeding maxScroll clamps cleanly to maxScroll.
    const currentMax = scrollEl.scrollHeight - scrollEl.clientHeight;
    anchor.offset = -(currentMax + 1000);
    expect(anchor.restoreOffset(scrollEl)).toBe(true);
    expect(scrollEl.scrollTop).toBe(currentMax);
  });

  it('restores anchored offset after async above-viewport Mermaid/KaTeX hydration when idle, without fighting active user scroll', async () => {
    const path = '/DemoVault/rich-media-anchor-restore.md';
    const mediaHeader = [
      '```mermaid',
      'graph TD',
      '  A[Alpha] --> B[Beta]',
      '```',
      '',
      '$$',
      '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
      '$$',
      '',
    ].join('\n');
    const content = `${mediaHeader}${buildLongNote(300)}`;

    let chunk0Height = 500;
    stubChunkGeometry({
      getChunkHeight: (idx) => (idx === 0 ? chunk0Height : 500),
    });

    const OrigIO = globalThis.IntersectionObserver;
    const ioInstances: Array<{
      cb: IntersectionObserverCallback;
      targets: Set<Element>;
    }> = [];
    globalThis.IntersectionObserver = class MockIntersectionObserver
      implements IntersectionObserver
    {
      readonly root = null;
      readonly rootMargin = '';
      readonly thresholds = [0];
      private readonly rec: {
        cb: IntersectionObserverCallback;
        targets: Set<Element>;
      };
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { cb, targets: new Set() };
        ioInstances.push(this.rec);
      }
      observe(target: Element) {
        this.rec.targets.add(target);
      }
      unobserve(target: Element) {
        this.rec.targets.delete(target);
      }
      disconnect() {
        this.rec.targets.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    };
    onTestFinished(() => {
      globalThis.IntersectionObserver = OrigIO;
    });

    const triggerIntersection = (target: Element) => {
      let fired = 0;
      for (const rec of ioInstances) {
        if (!rec.targets.has(target)) continue;
        fired++;
        rec.cb(
          [
            {
              target,
              isIntersecting: true,
              intersectionRatio: 1,
              boundingClientRect: target.getBoundingClientRect(),
              intersectionRect: target.getBoundingClientRect(),
              rootBounds: null,
              time: performance.now(),
            } as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver
        );
      }
      expect(fired).toBeGreaterThan(0);
    };

    const resolvers = new Map<HTMLElement, () => void>();
    const hydrateMock = vi.mocked(richMedia.hydrateRichMediaElement);
    const originalImpl = hydrateMock.getMockImplementation();
    hydrateMock.mockImplementation((el: HTMLElement) => {
      return new Promise<void>((resolve) => {
        resolvers.set(el, () => {
          if (el.hasAttribute('data-mermaid-src')) {
            el.classList.remove('beread-mermaid-pending');
            el.classList.add('beread-mermaid-rendered');
            el.setAttribute('data-mermaid-theme', 'light');
            chunk0Height += 240;
          } else if (el.hasAttribute('data-math-src')) {
            el.classList.remove('beread-math-pending');
            el.classList.add('beread-math-rendered');
            chunk0Height += 120;
          }
          resolve();
        });
      });
    });
    onTestFinished(() => {
      if (originalImpl) hydrateMock.mockImplementation(originalImpl);
      else hydrateMock.mockReset();
    });

    setupReadingStores({ activePath: path, content });
    const { container } = render(
      <ReadingSurface onOpenAiSidebar={vi.fn()} />
    );

    const scrollEl = container.querySelector<HTMLElement>(
      '.beread-reading-scroll'
    )!;
    await waitFor(
      () => {
        expect(scrollEl.getAttribute('data-render-complete')).toBe('true');
      },
      { timeout: 10000 }
    );

    const chunks = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-prose-chunk')
    );
    expect(chunks.length).toBeGreaterThanOrEqual(8);
    const mermaidEl = container.querySelector<HTMLElement>(
      '.beread-mermaid-block[data-mermaid-src]'
    )!;
    const mathEl = container.querySelector<HTMLElement>(
      '.beread-math-block[data-math-src]'
    )!;
    expect(mermaidEl).not.toBeNull();
    expect(mathEl).not.toBeNull();

    const trackSpy = vi.spyOn(ScrollAnchor.prototype, 'track');
    onTestFinished(() => trackSpy.mockRestore());

    // Settle scroll anchor at chunk 4 child 2 (offset -5px).
    scrollEl.scrollTop = 2045;
    fireEvent.scroll(scrollEl);
    await waitFor(
      () => {
        expect(trackSpy).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000 }
    );
    const anchoredBlock = chunks[4]!.children[2] as HTMLElement;
    expect(
      anchoredBlock.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top
    ).toBe(-5);

    // 1. Above-viewport Mermaid finishes hydrating while stationary (+240px): scrollTop compensates cleanly.
    triggerIntersection(mermaidEl);
    expect(resolvers.has(mermaidEl)).toBe(true);
    await act(async () => {
      resolvers.get(mermaidEl)!();
      await Promise.resolve();
    });
    expect(scrollEl.scrollTop).toBe(2285);
    expect(
      anchoredBlock.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top
    ).toBe(-5);

    // Programmatic scroll event emitted by that compensation must NOT arm the user-scroll block
    // and prevent a back-to-back KaTeX math block (+120px) from also restoring the anchor.
    fireEvent.scroll(scrollEl);
    triggerIntersection(mathEl);
    expect(resolvers.has(mathEl)).toBe(true);
    await act(async () => {
      resolvers.get(mathEl)!();
      await Promise.resolve();
    });
    expect(scrollEl.scrollTop).toBe(2405);
    expect(
      anchoredBlock.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top
    ).toBe(-5);

    // 2. While user is actively scrolling (wheel + scroll within idle window), async hydration must NOT yank scrollTop.
    mermaidEl.setAttribute('data-mermaid-stale', 'true');
    triggerIntersection(mermaidEl);
    fireEvent.wheel(scrollEl, { deltaY: 120 });
    scrollEl.scrollTop = 2700;
    fireEvent.scroll(scrollEl);
    await act(async () => {
      resolvers.get(mermaidEl)!();
      await Promise.resolve();
    });
    expect(scrollEl.scrollTop).toBe(2700);
  });
});
