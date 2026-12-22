import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVaultStore } from '../stores/vaultStore';
import type { SearchMatch, TreeNode } from '../types';
import {
  createTopKCollector,
  DEFAULT_MAX_VISIBLE_ITEMS,
  fuzzyScore,
  renderHighlightedMatch,
} from './commandModalShared';
import { MoveToModal } from './MoveToModal';
import {
  createQuickSearchCache,
  getNormalizedVaultIndex,
  queryQuickSearchIndex,
  QuickSwitcherModal,
} from './QuickSwitcherModal';
import { SearchModal } from './SearchModal';

const { readDocumentMock, searchVaultMock } = vi.hoisted(() => ({
  readDocumentMock: vi.fn(),
  searchVaultMock: vi.fn(),
}));

vi.mock('../services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/bridge')>();
  return {
    ...actual,
    readDocument: readDocumentMock,
    searchVault: searchVaultMock,
  };
});

const VAULT_ROOT = '/test-vault';

function makeFileNode(relPath: string): TreeNode {
  const parts = relPath.split('/');
  const name = parts[parts.length - 1];
  return {
    name,
    path: `${VAULT_ROOT}/${relPath}`,
    isDir: false,
    isMarkdown: true,
  };
}

function makeLargeTree(count: number): TreeNode[] {
  const notesChildren: TreeNode[] = [];
  for (let i = 0; i < count; i++) {
    const padded = String(i).padStart(3, '0');
    notesChildren.push(makeFileNode(`notes/note-${padded}.md`));
  }
  return [
    {
      name: 'notes',
      path: `${VAULT_ROOT}/notes`,
      isDir: true,
      children: notesChildren,
    },
    {
      name: 'projects',
      path: `${VAULT_ROOT}/projects`,
      isDir: true,
      children: [
        makeFileNode('projects/alpha-plan.md'),
        makeFileNode('projects/alpha-beta.md'),
      ],
    },
    {
      name: 'archive',
      path: `${VAULT_ROOT}/archive`,
      isDir: true,
      children: [],
    },
    makeFileNode('alpha.md'),
  ];
}

describe('CommandModals (QuickSwitcherModal, MoveToModal, SearchModal)', () => {
  const originalSelectFile = useVaultStore.getState().selectFile;
  const originalOpenFileAtTarget = useVaultStore.getState().openFileAtTarget;
  const originalMoveEntry = useVaultStore.getState().moveEntry;

  const selectFileMock = vi.fn().mockResolvedValue(undefined);
  const openFileAtTargetMock = vi.fn().mockResolvedValue(undefined);
  const moveEntryMock = vi.fn<
    (sourcePath: string, destDirPath: string) => Promise<string | null>
  >();

  beforeEach(() => {
    vi.clearAllMocks();
    readDocumentMock.mockResolvedValue({
      path: '',
      content: '',
      sha256: 'hash',
      hasBom: false,
      lineEnding: 'lf',
    });
    searchVaultMock.mockResolvedValue([]);
    moveEntryMock.mockResolvedValue(`${VAULT_ROOT}/archive/alpha.md`);

    useVaultStore.setState({
      vaultPath: VAULT_ROOT,
      tree: makeLargeTree(5),
      activePath: `${VAULT_ROOT}/alpha.md`,
      content: '# Alpha',
      tabDocs: {},
      scratchFiles: [],
      scratchFileEntries: {},
      statusMessage: null,
      statusMessageSeq: 0,
      selectFile: selectFileMock,
      openFileAtTarget: openFileAtTargetMock,
      moveEntry: moveEntryMock,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  afterAll(() => {
    useVaultStore.setState({
      selectFile: originalSelectFile,
      openFileAtTarget: originalOpenFileAtTarget,
      moveEntry: originalMoveEntry,
    });
  });

  describe('idle when closed', () => {
    it('does not subscribe to vault store, hydrate metadata, or handle Escape when QuickSwitcherModal is closed', () => {
      const onRender = vi.fn();
      const onClose = vi.fn();

      render(
        <Profiler id="quick-switcher-closed" onRender={onRender}>
          <QuickSwitcherModal open={false} onClose={onClose} />
        </Profiler>
      );

      expect(screen.queryByRole('dialog')).toBeNull();
      expect(onRender).toHaveBeenCalledTimes(1);

      act(() => {
        useVaultStore.setState({
          content: '# Updated while closed',
          activePath: `${VAULT_ROOT}/projects/alpha-plan.md`,
          tree: makeLargeTree(10),
        });
      });

      expect(onRender).toHaveBeenCalledTimes(1);
      expect(readDocumentMock).not.toHaveBeenCalled();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    });

    it('stays unsubscribed when MoveToModal and SearchModal are closed', () => {
      const moveRender = vi.fn();
      const searchRender = vi.fn();
      const onClose = vi.fn();
      const sourceNode = makeFileNode('alpha.md');

      render(
        <>
          <Profiler id="move-closed" onRender={moveRender}>
            <MoveToModal open={false} sourceNode={sourceNode} onClose={onClose} />
          </Profiler>
          <Profiler id="search-closed" onRender={searchRender}>
            <SearchModal open={false} onClose={onClose} />
          </Profiler>
        </>
      );

      expect(moveRender).toHaveBeenCalledTimes(1);
      expect(searchRender).toHaveBeenCalledTimes(1);

      act(() => {
        useVaultStore.setState({
          vaultPath: '/another-vault',
          tree: makeLargeTree(3),
        });
      });

      expect(moveRender).toHaveBeenCalledTimes(1);
      expect(searchRender).toHaveBeenCalledTimes(1);
    });
  });

  describe('QuickSwitcherModal search index, incremental filtering, and partial top-N ranking', () => {
    it('builds the normalized search index once per tree reference and rebuilds when tree changes', () => {
      const treeA = makeLargeTree(12);
      const index1 = getNormalizedVaultIndex(treeA, VAULT_ROOT);
      const index2 = getNormalizedVaultIndex(treeA, VAULT_ROOT);
      expect(index2).toBe(index1);

      const treeB = makeLargeTree(14);
      const index3 = getNormalizedVaultIndex(treeB, VAULT_ROOT);
      expect(index3).not.toBe(index1);
      expect(index3.length).toBe(index1.length + 2);
    });

    it('filters incrementally as query grows, reuses cache on backspace, and matches full-sort ranking for top N', () => {
      const tree = makeLargeTree(240);
      const index = getNormalizedVaultIndex(tree, VAULT_ROOT);
      const cache = createQuickSearchCache();

      const res1 = queryQuickSearchIndex(cache, index, 0, 'n', DEFAULT_MAX_VISIBLE_ITEMS, () => undefined);
      expect(res1.scannedCount).toBe(index.length);
      expect(res1.visibleItems).toHaveLength(DEFAULT_MAX_VISIBLE_ITEMS);
      expect(res1.totalMatches).toBeGreaterThan(DEFAULT_MAX_VISIBLE_ITEMS);

      const res2 = queryQuickSearchIndex(cache, index, 0, 'no', DEFAULT_MAX_VISIBLE_ITEMS, () => undefined);
      expect(res2.scannedCount).toBe(241);
      expect(res2.scannedCount).toBeLessThan(res1.scannedCount);

      const res3 = queryQuickSearchIndex(cache, index, 0, 'note-0', DEFAULT_MAX_VISIBLE_ITEMS, () => undefined);
      expect(res3.scannedCount).toBe(240);
      expect(res3.scannedCount).toBeLessThan(res2.scannedCount);
      expect(res3.totalMatches).toBe(132);

      const res4 = queryQuickSearchIndex(cache, index, 0, 'note-04', DEFAULT_MAX_VISIBLE_ITEMS, () => undefined);
      expect(res4.scannedCount).toBe(132);
      expect(res4.scannedCount).toBeLessThan(res3.scannedCount);
      expect(res4.totalMatches).toBe(21);

      const res5 = queryQuickSearchIndex(cache, index, 0, 'note-042', DEFAULT_MAX_VISIBLE_ITEMS, () => undefined);
      expect(res5.scannedCount).toBe(21);
      expect(res5.totalMatches).toBe(1);
      expect(res5.visibleItems[0].item.path).toBe(`${VAULT_ROOT}/notes/note-042.md`);

      // Backspacing to an existing prefix frame hits the prefix cache with zero rescanning
      const resBack = queryQuickSearchIndex(cache, index, 0, 'note-0', DEFAULT_MAX_VISIBLE_ITEMS, () => undefined);
      expect(resBack.scannedCount).toBe(0);
      expect(resBack.visibleItems).toBe(res3.visibleItems);

      // Verify top-N ranking is identical to full sort with the original scoring formula
      const query = 'al';
      const freshCache = createQuickSearchCache();
      const partialResult = queryQuickSearchIndex(freshCache, index, 0, query, 2, () => undefined);

      const fullSorted = index
        .map((item) => {
          const nameScore = fuzzyScore(query, item.nameLower);
          const pathScore = fuzzyScore(query, item.relPathLower);
          const best = Math.max(nameScore >= 0 ? nameScore + 300 : -1, pathScore);
          return { item, score: best };
        })
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return a.item.relPath.localeCompare(b.item.relPath);
        })
        .slice(0, 2)
        .map((entry) => entry.item.path);

      expect(partialResult.visibleItems.map((e) => e.item.path)).toEqual(fullSorted);
    });

    it('renders QuickSwitcherModal with keyboard navigation, Cmd+Enter new tab, and full total count in footer', () => {
      const onClose = vi.fn();
      useVaultStore.setState({
        tree: makeLargeTree(130),
        activePath: `${VAULT_ROOT}/alpha.md`,
        content: '---\naliases:\n  - LaunchPlan\n---\n# Alpha',
      });

      render(<QuickSwitcherModal open onClose={onClose} />);

      const dialog = screen.getByRole('dialog', { name: '快速打开文档' });
      const listbox = within(dialog).getByRole('listbox', { name: '匹配的文档' });
      const options = within(listbox).getAllByRole('option');
      expect(options).toHaveLength(DEFAULT_MAX_VISIBLE_ITEMS);
      expect(within(dialog).getByText('133 篇文档')).toBeTruthy();

      const input = within(dialog).getByLabelText('搜索文档名称、别名或路径');
      fireEvent.change(input, { target: { value: 'launchplan' } });
      expect(within(listbox).getByText('别名 · LaunchPlan')).toBeTruthy();

      fireEvent.change(input, { target: { value: 'alpha' } });

      const filteredOptions = within(listbox).getAllByRole('option');
      expect(filteredOptions).toHaveLength(3);
      expect(filteredOptions[0].classList.contains('is-selected')).toBe(true);
      expect(filteredOptions[0].classList.contains('is-current')).toBe(true);

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(within(listbox).getAllByRole('option')[1].classList.contains('is-selected')).toBe(true);

      fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
      expect(selectFileMock).toHaveBeenCalledWith(
        `${VAULT_ROOT}/projects/alpha-beta.md`,
        { newTab: true }
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('MoveToModal submitting guard', () => {
    it('blocks Escape and outside clicks while a move is submitting, then re-enables closing after failure', async () => {
      const pendingMove: { resolve?: (val: string | null) => void } = {};
      moveEntryMock.mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            pendingMove.resolve = resolve;
          })
      );

      const onClose = vi.fn();
      const sourceNode = makeFileNode('alpha.md');

      render(<MoveToModal open sourceNode={sourceNode} onClose={onClose} />);

      const dialog = screen.getByRole('dialog', { name: '移动 alpha' });
      const panel = dialog.querySelector('.beread-move-modal') as HTMLElement;
      const input = within(dialog).getByLabelText('筛选目标文件夹') as HTMLInputElement;
      const archiveOption = within(dialog).getByRole('option', { name: /archive/i });

      // Start submitting
      fireEvent.click(archiveOption);
      expect(moveEntryMock).toHaveBeenCalledWith(
        `${VAULT_ROOT}/alpha.md`,
        `${VAULT_ROOT}/archive`
      );
      expect(input.disabled).toBe(true);

      // Escape via window capture, input, and panel must NOT close while submitting
      fireEvent.keyDown(window, { key: 'Escape' });
      fireEvent.keyDown(input, { key: 'Escape' });
      fireEvent.keyDown(panel, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();

      // Outside click (backdrop mousedown) must NOT close while submitting
      fireEvent.mouseDown(dialog);
      expect(onClose).not.toHaveBeenCalled();

      // Fail the move -> error appears and closing is re-enabled
      await act(async () => {
        useVaultStore.getState().notifyStatus('目标文件夹中已存在同名项');
        pendingMove.resolve?.(null);
        await Promise.resolve();
      });

      expect(within(dialog).getByRole('alert').textContent).toContain('目标文件夹中已存在同名项');
      expect(input.disabled).toBe(false);

      // Now Escape closes the modal
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('SearchModal and commandModalShared helpers', () => {
    it('highlights case-insensitive matches with .beread-modal-search-mark', () => {
      const { container } = render(
        <div>{renderHighlightedMatch('Hello BeRead World', 'beread')}</div>
      );
      const mark = container.querySelector('mark.beread-modal-search-mark');
      expect(mark?.textContent).toBe('BeRead');
      expect(container.textContent).toBe('Hello BeRead World');
    });

    it('selects exact top-K items in sorted order with createTopKCollector', () => {
      const items = [
        { id: 'c', score: 20 },
        { id: 'a', score: 50 },
        { id: 'e', score: 10 },
        { id: 'b', score: 50 },
        { id: 'd', score: 35 },
      ];
      const collector = createTopKCollector<(typeof items)[number]>(3, (x, y) => {
        if (y.score !== x.score) return y.score - x.score;
        return x.id.localeCompare(y.id);
      });
      for (const item of items) {
        collector.push(item);
      }
      expect(collector.toSortedArray().map((x) => x.id)).toEqual(['a', 'b', 'd']);
    });

    it('debounces full-text search, highlights snippets, and opens target line on Enter', async () => {
      vi.useFakeTimers();
      const matches: SearchMatch[] = [
        {
          path: `${VAULT_ROOT}/notes/note-001.md`,
          relPath: 'notes/note-001.md',
          fileName: 'note-001.md',
          line: 12,
          snippet: 'This mentions BeRead architecture.',
        },
        {
          path: `${VAULT_ROOT}/alpha.md`,
          relPath: 'alpha.md',
          fileName: 'alpha.md',
          line: 4,
          snippet: 'Another BeRead note.',
        },
      ];
      searchVaultMock.mockResolvedValueOnce(matches);

      const onClose = vi.fn();
      render(<SearchModal open onClose={onClose} />);

      const dialog = screen.getByRole('dialog', { name: '全库搜索' });
      const input = within(dialog).getByLabelText('搜索仓库全文');

      fireEvent.change(input, { target: { value: 'beread' } });
      expect(searchVaultMock).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });

      expect(searchVaultMock).toHaveBeenCalledWith('beread');
      const listbox = within(dialog).getByRole('listbox', { name: '搜索结果' });
      const options = within(listbox).getAllByRole('option');
      expect(options).toHaveLength(2);
      expect(options[0].querySelector('mark.beread-modal-search-mark')?.textContent).toBe('BeRead');

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(openFileAtTargetMock).toHaveBeenCalledWith(`${VAULT_ROOT}/alpha.md`, {
        line: 4,
        highlightQuery: 'beread',
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
