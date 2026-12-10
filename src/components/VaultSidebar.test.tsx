import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MIN,
  useVaultStore,
  type VaultState,
} from '../stores/vaultStore';
import type { TreeNode } from '../types';
import {
  VaultSidebar,
  countDescendantFiles,
  filterVisibleSidebarTree,
  flattenVisibleTree,
  setTreeRowRenderObserverForTest,
} from './VaultSidebar';

const assetManagerLoadState = vi.hoisted(() => ({ moduleLoads: 0 }));

vi.mock('./AssetManagerModal', () => {
  assetManagerLoadState.moduleLoads += 1;
  return {
    AssetManagerModal: ({
      open,
      onClose,
    }: {
      open: boolean;
      onClose: () => void;
    }) =>
      open ? (
        <div role="dialog" aria-label="管理附件资源">
          <button
            type="button"
            aria-label="关闭附件资源管理"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      ) : null,
  };
});

const VAULT_ROOT = '/test-vault';
const FILE_README = `${VAULT_ROOT}/readme.md`;
const FOLDER_NOTES = `${VAULT_ROOT}/notes`;
const FOLDER_SUB = `${FOLDER_NOTES}/sub`;
const FOLDER_ARCHIVE = `${VAULT_ROOT}/archive`;
const FILE_GUIDE = `${FOLDER_NOTES}/guide.md`;

const TREE: TreeNode[] = [
  {
    name: 'notes',
    path: FOLDER_NOTES,
    isDir: true,
    children: [
      {
        name: 'sub',
        path: FOLDER_SUB,
        isDir: true,
        children: [],
      },
      {
        name: 'guide.md',
        path: FILE_GUIDE,
        isDir: false,
        isMarkdown: true,
      },
    ],
  },
  {
    name: 'archive',
    path: FOLDER_ARCHIVE,
    isDir: true,
    children: [],
  },
  {
    name: 'readme.md',
    path: FILE_README,
    isDir: false,
    isMarkdown: true,
  },
];

describe('VaultSidebar context menus', () => {
  const originalCopyPath = useVaultStore.getState().copyPath;
  const originalRevealInFinder = useVaultStore.getState().revealInFinder;
  const originalCreateNote = useVaultStore.getState().createNote;
  const originalCreateFolder = useVaultStore.getState().createFolder;
  const originalRenameEntry = useVaultStore.getState().renameEntry;
  const originalMoveEntry = useVaultStore.getState().moveEntry;
  const originalDuplicateEntry = useVaultStore.getState().duplicateEntry;
  const originalSetTreeSortOrder = useVaultStore.getState().setTreeSortOrder;
  const originalSelectFile = useVaultStore.getState().selectFile;
  const originalOpenFolderPicker = useVaultStore.getState().openFolderPicker;
  const originalOpenScratchFilesFromPicker = useVaultStore.getState().openScratchFilesFromPicker;
  const originalRemoveScratchFile = useVaultStore.getState().removeScratchFile;
  const originalClearScratchFiles = useVaultStore.getState().clearScratchFiles;
  const originalRefreshVaultSummaries = useVaultStore.getState().refreshVaultSummaries;
  const originalGetVaultSyncConfig = useVaultStore.getState().getVaultSyncConfig;
  const originalSyncVaultS3 = useVaultStore.getState().syncVaultS3;

  const copyPathMock = vi.fn(async (): Promise<any> => undefined);
  const revealInFinderMock = vi.fn().mockResolvedValue(undefined);
  const createNoteMock = vi.fn().mockResolvedValue(undefined);
  const createFolderMock = vi.fn().mockResolvedValue(undefined);
  const renameEntryMock = vi.fn().mockResolvedValue(undefined);
  const moveEntryMock = vi.fn(
    async (_src: string, dest: string): Promise<string | null> =>
      `${dest || VAULT_ROOT}/moved.md`
  );
  const duplicateEntryMock = vi.fn(
    async (path: string): Promise<string | null> => `${path}.copy.md`
  );
  const setTreeSortOrderMock = vi.fn();
  const selectFileMock = vi.fn().mockResolvedValue(undefined);
  const openFolderPickerMock = vi.fn().mockResolvedValue(undefined);
  const openScratchFilesFromPickerMock = vi.fn().mockResolvedValue(undefined);
  const removeScratchFileMock = vi.fn().mockResolvedValue(undefined);
  const clearScratchFilesMock = vi.fn().mockResolvedValue(undefined);
  const refreshVaultSummariesMock = vi.fn().mockResolvedValue(undefined);
  const syncVaultS3Mock = vi.fn().mockResolvedValue(null);

  beforeEach(() => {
    vi.clearAllMocks();
    try {
      localStorage.clear();
    } catch {
      // Ignore if storage is unavailable
    }
    useVaultStore.setState({
      vaultPath: VAULT_ROOT,
      vaultName: 'test-vault',
      isIcloudDrive: false,
      gitStatus: null,
      tree: TREE,
      treeSortOrder: 'name-asc',
      activePath: FILE_README,
      openTabs: [FILE_README, FILE_GUIDE],
      pinnedTabs: [],
      tabDocs: {},
      isDirty: false,
      leftSidebarOpen: true,
      sidebarWidth: 268,
      shortcutOverrides: {},
      isVaultSwitcherOpen: false,
      recentPaths: [VAULT_ROOT],
      pinnedVaults: [],
      vaultSummaries: {},
      vaultSessions: {},
      vaultSyncConfigs: {},
      s3Statuses: {},
      scratchFiles: [],
      scratchFileEntries: {},
      sidebarWorkspaceMode: 'vault',
      getVaultSyncConfig: (targetPath?: string) => {
        const key = targetPath ?? useVaultStore.getState().vaultPath;
        return useVaultStore.getState().vaultSyncConfigs?.[key] ?? { mode: 'local' };
      },
      syncVaultS3: syncVaultS3Mock,
      copyPath: copyPathMock,
      revealInFinder: revealInFinderMock,
      createNote: createNoteMock,
      createFolder: createFolderMock,
      renameEntry: renameEntryMock,
      moveEntry: moveEntryMock,
      duplicateEntry: duplicateEntryMock,
      setTreeSortOrder: setTreeSortOrderMock,
      selectFile: selectFileMock,
      openFolderPicker: openFolderPickerMock,
      openScratchFilesFromPicker: openScratchFilesFromPickerMock,
      removeScratchFile: removeScratchFileMock,
      clearScratchFiles: clearScratchFilesMock,
      refreshVaultSummaries: refreshVaultSummariesMock,
    } as Partial<VaultState>);
  });

  afterEach(() => {
    setTreeRowRenderObserverForTest(null);
    cleanup();
    try {
      localStorage.clear();
    } catch {
      // Ignore if storage is unavailable
    }
  });

  afterAll(() => {
    useVaultStore.setState({
      copyPath: originalCopyPath,
      revealInFinder: originalRevealInFinder,
      createNote: originalCreateNote,
      createFolder: originalCreateFolder,
      renameEntry: originalRenameEntry,
      moveEntry: originalMoveEntry,
      duplicateEntry: originalDuplicateEntry,
      setTreeSortOrder: originalSetTreeSortOrder,
      selectFile: originalSelectFile,
      openFolderPicker: originalOpenFolderPicker,
      openScratchFilesFromPicker: originalOpenScratchFilesFromPicker,
      removeScratchFile: originalRemoveScratchFile,
      clearScratchFiles: originalClearScratchFiles,
      refreshVaultSummaries: originalRefreshVaultSummaries,
      getVaultSyncConfig: originalGetVaultSyncConfig,
      syncVaultS3: originalSyncVaultS3,
      sidebarWorkspaceMode: 'vault',
    } as Partial<VaultState>);
  });

  it('right-clicking a document in the file tree shows copy path items and calls copyPath', () => {
    render(<VaultSidebar open />);

    const fileRow = screen.getByRole('treeitem', { name: 'readme' });
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });

    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '复制相对路径' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '复制绝对路径' })).toBeTruthy();

    fireEvent.click(within(menu).getByRole('menuitem', { name: '复制相对路径' }));
    expect(copyPathMock).toHaveBeenCalledWith(FILE_README, 'relative');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole('menuitem', { name: '复制绝对路径' }));
    expect(copyPathMock).toHaveBeenCalledWith(FILE_README, 'absolute');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('right-clicking a folder in the file tree supports both copy path actions', () => {
    render(<VaultSidebar open />);

    const folderRow = screen.getByRole('treeitem', { name: 'notes' });
    fireEvent.contextMenu(folderRow, { clientX: 80, clientY: 140 });

    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '复制相对路径' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '复制绝对路径' })).toBeTruthy();

    fireEvent.click(within(menu).getByRole('menuitem', { name: '复制相对路径' }));
    expect(copyPathMock).toHaveBeenCalledWith(FOLDER_NOTES, 'relative');

    fireEvent.contextMenu(folderRow, { clientX: 80, clientY: 140 });
    fireEvent.click(screen.getByRole('menuitem', { name: '复制绝对路径' }));
    expect(copyPathMock).toHaveBeenCalledWith(FOLDER_NOTES, 'absolute');
  });

  it('does not render an open-documents section even when multiple tabs are open', () => {
    const { container } = render(<VaultSidebar open />);

    expect(screen.queryByLabelText('已打开的文档')).toBeNull();
    expect(container.querySelector('.beread-open-set')).toBeNull();
    expect(screen.getByRole('treeitem', { name: 'readme' })).toBeTruthy();
  });

  it('omits folder glyphs and gives every vault menu action an icon', () => {
    useVaultStore.setState({
      gitStatus: { isRepo: true, branch: 'main', dirtyCount: 0, ahead: 0, behind: 0 },
    });
    render(<VaultSidebar open />);

    const folderRows = screen
      .getAllByRole('treeitem')
      .filter((row) => row.getAttribute('data-node-dir') === 'true');
    expect(folderRows.length).toBeGreaterThan(0);
    for (const row of folderRows) {
      expect(row.querySelector('.beread-tree-folder-icon')).toBeNull();
      expect(row.querySelector('.beread-tree-chevron')).toBeNull();
    }

    const expectCompleteMenuIcons = () => {
      const actions = within(screen.getByRole('menu')).getAllByRole('menuitem');
      expect(actions.length).toBeGreaterThan(0);
      for (const action of actions) {
        expect(action.querySelectorAll('.beread-popover-icon > svg')).toHaveLength(1);
      }
    };
    const closeMenu = () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    };

    fireEvent.contextMenu(screen.getByRole('tree'), { clientX: 40, clientY: 100 });
    expectCompleteMenuIcons();
    closeMenu();

    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'notes' }), {
      clientX: 80,
      clientY: 140,
    });
    expectCompleteMenuIcons();
    closeMenu();

    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'readme' }), {
      clientX: 120,
      clientY: 160,
    });
    expectCompleteMenuIcons();
    closeMenu();

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    expectCompleteMenuIcons();
  });

  it('right-clicking an undownloaded iCloud placeholder copies its logical document path', () => {
    const icloudPlaceholderPath = '/vault/notes/.cloud-doc.md.icloud';
    const logicalDocPath = '/vault/notes/cloud-doc.md';
    useVaultStore.setState({
      tree: [
        {
          name: 'cloud-doc.md',
          path: icloudPlaceholderPath,
          isDir: false,
          isMarkdown: true,
          isIcloudPlaceholder: true,
        },
      ],
    });

    render(<VaultSidebar open />);

    const cloudRow = screen.getByRole('treeitem', { name: /cloud-doc/ });
    fireEvent.contextMenu(cloudRow, { clientX: 100, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: '复制相对路径' }));
    expect(copyPathMock).toHaveBeenCalledWith(logicalDocPath, 'relative');

    fireEvent.contextMenu(cloudRow, { clientX: 100, clientY: 120 });
    fireEvent.click(screen.getByRole('menuitem', { name: '复制绝对路径' }));
    expect(copyPathMock).toHaveBeenCalledWith(logicalDocPath, 'absolute');
  });

  it('creates a note inside a folder via folder context menu and auto-expands the folder', async () => {
    render(<VaultSidebar open />);

    const folderRow = screen.getByRole('treeitem', { name: 'notes' });
    fireEvent.contextMenu(folderRow, { clientX: 80, clientY: 140 });

    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '新建笔记' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '新建子文件夹' })).toBeTruthy();

    fireEvent.click(within(menu).getByRole('menuitem', { name: '新建笔记' }));

    expect(screen.getByRole('treeitem', { name: 'guide' })).toBeTruthy();
    const input = screen.getByLabelText('新建笔记名称');
    fireEvent.change(input, { target: { value: 'daily.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(createNoteMock).toHaveBeenCalledWith('notes/daily.md');
    });
  });

  it('creates a subfolder inside a folder via folder hover action button', async () => {
    render(<VaultSidebar open />);

    fireEvent.click(screen.getByRole('button', { name: 'notes 更多操作' }));
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: '新建子文件夹',
      })
    );

    const input = screen.getByLabelText('新建文件夹名称');
    fireEvent.change(input, { target: { value: 'child-dir' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(createFolderMock).toHaveBeenCalledWith('notes/child-dir');
    });
  });

  it('sidebar header menu create action targets active file parent folder when working inside a folder', async () => {
    useVaultStore.setState({
      activePath: FILE_GUIDE,
    });

    render(<VaultSidebar open />);

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建笔记' })
    );
    const input = screen.getByLabelText('新建笔记名称');
    fireEvent.change(input, { target: { value: 'sub-note.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(createNoteMock).toHaveBeenCalledWith('notes/sub-note.md');
    });
  });

  it('moves a root file into a folder via MoveToModal', async () => {
    render(<VaultSidebar open />);

    const fileRow = screen.getByRole('treeitem', { name: 'readme' });
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });

    const menu = screen.getByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: '移动到…' }));

    const dialog = screen.getByRole('dialog', { name: '移动 readme' });
    const listbox = within(dialog).getByRole('listbox', { name: '目标文件夹列表' });

    // Already at vault root, so root option is excluded while folders are listed.
    expect(within(listbox).queryByText('/ (仓库根目录)')).toBeNull();
    expect(within(listbox).getByText('notes', { selector: '.beread-modal-item-title' })).toBeTruthy();
    expect(within(listbox).getByText('archive', { selector: '.beread-modal-item-title' })).toBeTruthy();

    const filterInput = within(dialog).getByLabelText('筛选目标文件夹');
    fireEvent.change(filterInput, { target: { value: 'arch' } });
    fireEvent.keyDown(filterInput, { key: 'Enter' });

    await waitFor(() => {
      expect(moveEntryMock).toHaveBeenCalledWith(FILE_README, FOLDER_ARCHIVE);
    });
  });

  it('moves a nested file to vault root via MoveToModal and excludes current parent', async () => {
    useVaultStore.setState({
      activePath: FILE_GUIDE,
    });

    render(<VaultSidebar open />);

    const nestedFileRow = screen.getByRole('treeitem', { name: 'guide' });
    fireEvent.contextMenu(nestedFileRow, { clientX: 100, clientY: 160 });
    fireEvent.click(screen.getByRole('menuitem', { name: '移动到…' }));

    const dialog = screen.getByRole('dialog', { name: '移动 guide' });
    const listbox = within(dialog).getByRole('listbox', { name: '目标文件夹列表' });

    expect(within(listbox).getByText('/ (仓库根目录)')).toBeTruthy();
    expect(within(listbox).queryByRole('option', { name: /^notes$/ })).toBeNull();

    fireEvent.click(within(listbox).getByRole('option', { name: '/ (仓库根目录)' }));

    await waitFor(() => {
      expect(moveEntryMock).toHaveBeenCalledWith(FILE_GUIDE, VAULT_ROOT);
    });
  });

  it('excludes self and descendants when moving a folder via MoveToModal', () => {
    render(<VaultSidebar open />);

    const folderRow = screen.getByRole('treeitem', { name: 'notes' });
    fireEvent.contextMenu(folderRow, { clientX: 80, clientY: 140 });
    fireEvent.click(screen.getByRole('menuitem', { name: '移动到…' }));

    const dialog = screen.getByRole('dialog', { name: '移动 notes' });
    const listbox = within(dialog).getByRole('listbox', { name: '目标文件夹列表' });

    expect(within(listbox).queryByText('notes')).toBeNull();
    expect(within(listbox).queryByText('sub')).toBeNull();
    expect(within(listbox).getByText('archive')).toBeTruthy();
  });

  it('keeps MoveToModal open and displays error when moveEntry fails and returns null', async () => {
    moveEntryMock.mockImplementationOnce(async () => {
      useVaultStore.getState().notifyStatus('目标文件夹中已存在同名项「readme.md」');
      return null;
    });

    render(<VaultSidebar open />);

    const fileRow = screen.getByRole('treeitem', { name: 'readme' });
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole('menuitem', { name: '移动到…' }));

    const dialog = screen.getByRole('dialog', { name: '移动 readme' });
    const listbox = within(dialog).getByRole('listbox', { name: '目标文件夹列表' });

    fireEvent.click(within(listbox).getByRole('option', { name: /archive/i }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('目标文件夹中已存在同名项「readme.md」');
    expect(screen.getByRole('dialog', { name: '移动 readme' })).toBeTruthy();

    // User can still pick another destination afterward and close on success
    fireEvent.click(within(listbox).getByRole('option', { name: /^notes$/ }));
    await waitFor(() => {
      expect(moveEntryMock).toHaveBeenLastCalledWith(FILE_README, FOLDER_NOTES);
      expect(screen.queryByRole('dialog', { name: '移动 readme' })).toBeNull();
    });
  });

  it('right-clicking a file shows 创建副本 and calls duplicateEntry with the file path', () => {
    render(<VaultSidebar open />);

    const fileRow = screen.getByRole('treeitem', { name: 'readme' });
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });

    const menu = screen.getByRole('menu');
    const duplicateItem = within(menu).getByRole('menuitem', { name: '创建副本' });
    expect(duplicateItem).toBeTruthy();

    fireEvent.click(duplicateItem);
    expect(duplicateEntryMock).toHaveBeenCalledWith(FILE_README);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('clicking 文档树操作 opens the consolidated menu and modified-desc renders newer files and folders first', () => {
    render(<VaultSidebar open />);

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));

    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '新建笔记' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '新建文件夹' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '折叠全部文件夹' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /按名称 \(A → Z\)/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /按名称 \(Z → A\)/ })).toBeTruthy();
    const modifiedOption = within(menu).getByRole('menuitem', {
      name: /按修改时间 \(最新优先\)/,
    });
    expect(modifiedOption).toBeTruthy();

    fireEvent.click(modifiedOption);
    expect(setTreeSortOrderMock).toHaveBeenCalledWith('modified-desc');

    cleanup();
    useVaultStore.setState({
      treeSortOrder: 'modified-desc',
      activePath: `${VAULT_ROOT}/alpha.md`,
      tree: [
        {
          name: 'alpha-dir',
          path: `${VAULT_ROOT}/alpha-dir`,
          isDir: true,
          modifiedMs: 1000,
          children: [],
        },
        {
          name: 'zeta-dir',
          path: `${VAULT_ROOT}/zeta-dir`,
          isDir: true,
          modifiedMs: 5000,
          children: [],
        },
        {
          name: 'alpha.md',
          path: `${VAULT_ROOT}/alpha.md`,
          isDir: false,
          isMarkdown: true,
          modifiedMs: 2000,
        },
        {
          name: 'zeta.md',
          path: `${VAULT_ROOT}/zeta.md`,
          isDir: false,
          isMarkdown: true,
          modifiedMs: 8000,
        },
      ],
    });

    render(<VaultSidebar open />);
    const renderedLabels = screen
      .getAllByRole('treeitem')
      .map((el) => el.getAttribute('aria-label'));
    expect(renderedLabels).toEqual(['zeta-dir', 'alpha-dir', 'zeta', 'alpha']);
  });

  it('clicking 折叠全部文件夹 collapses expanded directories', () => {
    render(<VaultSidebar open />);

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    const initialCollapseItem = within(screen.getByRole('menu')).getByRole(
      'menuitem',
      { name: '折叠全部文件夹' }
    ) as HTMLButtonElement;
    expect(initialCollapseItem.disabled).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });

    const notesRow = screen.getByRole('treeitem', { name: 'notes' });
    fireEvent.click(notesRow);
    expect(notesRow.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('treeitem', { name: 'guide' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    const enabledCollapseItem = within(screen.getByRole('menu')).getByRole(
      'menuitem',
      { name: '折叠全部文件夹' }
    ) as HTMLButtonElement;
    expect(enabledCollapseItem.disabled).toBe(false);

    fireEvent.click(enabledCollapseItem);
    expect(notesRow.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('treeitem', { name: 'guide' })).toBeNull();
  });

  it('virtualizes large file trees (> 150 visible items) while rendering small trees directly', () => {
    const { container: smallContainer } = render(<VaultSidebar open />);
    expect(smallContainer.querySelector('.beread-tree-virtual-spacer')).toBeNull();
    cleanup();

    const largeTree: TreeNode[] = Array.from({ length: 220 }, (_, i) => ({
      name: `note-${String(i).padStart(3, '0')}.md`,
      path: `${VAULT_ROOT}/note-${String(i).padStart(3, '0')}.md`,
      isDir: false,
      isMarkdown: true,
    }));
    useVaultStore.setState({
      tree: largeTree,
      activePath: largeTree[0].path,
      openTabs: [largeTree[0].path],
    });

    const { container: largeContainer } = render(<VaultSidebar open />);
    const renderedRows = screen.getAllByRole('treeitem');
    expect(renderedRows.length).toBeLessThan(largeTree.length);
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(largeContainer.querySelector('.beread-tree-virtual-spacer')).toBeTruthy();
  });

  it('guards inline create and inline rename Enter/Escape during CJK IME composition', async () => {
    render(<VaultSidebar open />);

    // Inline create IME guard
    fireEvent.contextMenu(screen.getByRole('tree'), { clientX: 40, clientY: 100 });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建笔记' }));

    const createInput = screen.getByLabelText('新建笔记名称');
    fireEvent.change(createInput, { target: { value: '中文笔记.md' } });
    fireEvent.keyDown(createInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(createNoteMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('新建笔记名称')).toBeTruthy();

    fireEvent.keyDown(createInput, { key: 'Escape', isComposing: true, keyCode: 229 });
    expect(screen.getByLabelText('新建笔记名称')).toBeTruthy();

    fireEvent.keyDown(createInput, { key: 'Enter' });
    await waitFor(() => {
      expect(createNoteMock).toHaveBeenCalledWith('中文笔记.md');
    });

    // Inline rename IME guard
    const fileRow = screen.getByRole('treeitem', { name: 'readme' });
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '重命名' }));

    const renameInput = screen.getByLabelText('重命名 readme.md');
    fireEvent.change(renameInput, { target: { value: '中文标题.md' } });
    fireEvent.keyDown(renameInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(renameEntryMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('重命名 readme.md')).toBeTruthy();

    fireEvent.keyDown(renameInput, { key: 'Escape', isComposing: true, keyCode: 229 });
    expect(screen.getByLabelText('重命名 readme.md')).toBeTruthy();

    fireEvent.keyDown(renameInput, { key: 'Escape' });
    expect(screen.queryByLabelText('重命名 readme.md')).toBeNull();
  });

  it('scrolls a virtualized out-of-view parent folder into the viewport before focusing inline create', async () => {
    const folders: TreeNode[] = Array.from({ length: 180 }, (_, i) => {
      const folderName = `folder-${String(i).padStart(3, '0')}`;
      const folderPath = `${VAULT_ROOT}/${folderName}`;
      return {
        name: folderName,
        path: folderPath,
        isDir: true,
        children:
          i === 179
            ? [
                {
                  name: 'deep.md',
                  path: `${folderPath}/deep.md`,
                  isDir: false,
                  isMarkdown: true,
                },
              ]
            : [],
      };
    });

    const deepFilePath = `${VAULT_ROOT}/folder-179/deep.md`;
    useVaultStore.setState({
      tree: folders,
      activePath: deepFilePath,
      openTabs: [deepFilePath],
    });

    render(<VaultSidebar open />);

    const treeEl = screen.getByRole('tree');
    // At initial scrollTop 0, folder-179 is scrolled out of the virtualized slice
    expect(screen.queryByRole('treeitem', { name: 'folder-179' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建笔记' }));

    await waitFor(() => {
      expect(treeEl.scrollTop).toBeGreaterThan(0);
      expect(screen.getByRole('treeitem', { name: 'folder-179' })).toBeTruthy();
      const input = screen.getByLabelText('新建笔记名称');
      expect(input.closest('.beread-tree-create-wrap')?.classList.contains('is-nested')).toBe(
        true
      );
      expect(document.activeElement).toBe(input);
    });

    const input = screen.getByLabelText('新建笔记名称');
    fireEvent.change(input, { target: { value: 'nested-doc.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(createNoteMock).toHaveBeenCalledWith('folder-179/nested-doc.md');
    });
  });

  it('retains focus on inline rename input after a duplicate-name error so Escape still cancels', async () => {
    renameEntryMock.mockRejectedValueOnce(new Error('目标名称已存在'));

    render(<VaultSidebar open />);

    const fileRow = screen.getByRole('treeitem', { name: 'readme' });
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '重命名' }));

    const renameInput = screen.getByLabelText('重命名 readme.md') as HTMLInputElement;
    fireEvent.change(renameInput, { target: { value: 'duplicate.md' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });

    expect(await screen.findByText('目标名称已存在')).toBeTruthy();

    await waitFor(() => {
      expect(renameInput.disabled).toBe(false);
      expect(document.activeElement).toBe(renameInput);
    });

    fireEvent.keyDown(renameInput, { key: 'Escape' });
    expect(screen.queryByLabelText('重命名 readme.md')).toBeNull();
  });

  it('S1: shows recursive file count on collapsed non-empty folder, hides it on expand, and renders vertical guide lines on children', () => {
    render(<VaultSidebar open />);

    const notesRow = screen.getByRole('treeitem', { name: 'notes' });
    expect(notesRow.querySelector('.beread-tree-chevron')).toBeNull();
    expect(notesRow.getAttribute('data-empty')).toBe('false');
    expect(notesRow.classList.contains('is-empty-folder')).toBe(false);
    expect(notesRow.getAttribute('aria-expanded')).toBe('false');
    expect(notesRow.closest('.beread-tree-item-wrap')?.querySelector('.beread-tree-guides')).toBeNull();

    const countEl = notesRow.querySelector('.beread-tree-trail .beread-tree-count');
    expect(countEl?.textContent).toBe('1');

    fireEvent.click(notesRow);
    expect(notesRow.getAttribute('aria-expanded')).toBe('true');
    expect(notesRow.querySelector('.beread-tree-count')).toBeNull();

    const subRow = screen.getByRole('treeitem', { name: 'sub' });
    const guideRow = screen.getByRole('treeitem', { name: 'guide' });

    const subGuides = subRow
      .closest('.beread-tree-item-wrap')
      ?.querySelectorAll('.beread-tree-guides > .beread-tree-guide-line');
    expect(subGuides).toHaveLength(1);
    expect(subGuides?.[0].getAttribute('data-guide-start')).toBe('true');
    expect(subGuides?.[0].getAttribute('data-guide-end')).toBeNull();

    const guideGuides = guideRow
      .closest('.beread-tree-item-wrap')
      ?.querySelectorAll('.beread-tree-guides > .beread-tree-guide-line');
    expect(guideGuides).toHaveLength(1);
    expect(guideGuides?.[0].getAttribute('data-guide-start')).toBeNull();
    expect(guideGuides?.[0].getAttribute('data-guide-end')).toBe('true');
  });

  it('S1: counts descendant files recursively, omits count when a folder only contains empty subfolders, and renders guides beyond 8 levels', () => {
    const deepFolder: TreeNode = {
      name: 'projects',
      path: `${VAULT_ROOT}/projects`,
      isDir: true,
      children: [
        {
          name: 'alpha',
          path: `${VAULT_ROOT}/projects/alpha`,
          isDir: true,
          children: [
            { name: 'a.md', path: `${VAULT_ROOT}/projects/alpha/a.md`, isDir: false, isMarkdown: true },
            { name: 'b.md', path: `${VAULT_ROOT}/projects/alpha/b.md`, isDir: false, isMarkdown: true },
          ],
        },
        { name: 'index.md', path: `${VAULT_ROOT}/projects/index.md`, isDir: false, isMarkdown: true },
      ],
    };
    const emptySubfoldersOnly: TreeNode = {
      name: 'buckets',
      path: `${VAULT_ROOT}/buckets`,
      isDir: true,
      children: [
        { name: 'one', path: `${VAULT_ROOT}/buckets/one`, isDir: true, children: [] },
        { name: 'two', path: `${VAULT_ROOT}/buckets/two`, isDir: true, children: [] },
      ],
    };

    // Build a 10-level nested chain (depth 0 .. depth 9 leaf) to verify guides > 8 levels
    let tenLevelNode: TreeNode = {
      name: 'leaf-10.md',
      path: `${VAULT_ROOT}/d0/d1/d2/d3/d4/d5/d6/d7/d8/d9/leaf-10.md`,
      isDir: false,
      isMarkdown: true,
    };
    for (let d = 9; d >= 0; d--) {
      const segPath = `${VAULT_ROOT}/${Array.from({ length: d + 1 }, (_, i) => `d${i}`).join('/')}`;
      tenLevelNode = {
        name: `d${d}`,
        path: segPath,
        isDir: true,
        children: [tenLevelNode],
      };
    }

    expect(countDescendantFiles(deepFolder)).toBe(3);
    expect(countDescendantFiles(emptySubfoldersOnly)).toBe(0);

    useVaultStore.setState({
      tree: [deepFolder, emptySubfoldersOnly, tenLevelNode],
      activePath: `${VAULT_ROOT}/d0/d1/d2/d3/d4/d5/d6/d7/d8/d9/leaf-10.md`,
      openTabs: [`${VAULT_ROOT}/d0/d1/d2/d3/d4/d5/d6/d7/d8/d9/leaf-10.md`],
    });

    render(<VaultSidebar open />);

    const projectsRow = screen.getByRole('treeitem', { name: 'projects' });
    expect(projectsRow.querySelector('.beread-tree-count')?.textContent).toBe('3');

    const bucketsRow = screen.getByRole('treeitem', { name: 'buckets' });
    expect(bucketsRow.getAttribute('data-empty')).toBe('false');
    expect(bucketsRow.querySelector('.beread-tree-count')).toBeNull();

    for (let d = 0; d <= 9; d++) {
      const dirRow = screen.getByRole('treeitem', { name: `d${d}` });
      if (dirRow.getAttribute('aria-expanded') === 'false') {
        fireEvent.click(dirRow);
      }
    }
    const deepLeafRow = screen.getByRole('treeitem', { name: 'leaf-10' });
    const deepGuides = deepLeafRow
      .closest('.beread-tree-item-wrap')
      ?.querySelectorAll('.beread-tree-guides > .beread-tree-guide-line');
    expect(deepGuides).toHaveLength(10);
    expect(deepGuides?.[9].getAttribute('data-guide-start')).toBe('true');
    expect(deepGuides?.[9].getAttribute('data-guide-end')).toBe('true');
  });

  it('S1: marks empty folders without aria-expanded or count, keeps 折叠全部文件夹 disabled on click/ArrowRight, and allows creating inside via 更多操作', async () => {
    render(<VaultSidebar open />);

    const archiveRow = screen.getByRole('treeitem', { name: 'archive' });
    expect(archiveRow.getAttribute('data-empty')).toBe('true');
    expect(archiveRow.classList.contains('is-empty-folder')).toBe(true);
    expect(archiveRow.getAttribute('aria-expanded')).toBeNull();
    expect(archiveRow.querySelector('.beread-tree-count')).toBeNull();

    fireEvent.click(archiveRow);
    fireEvent.keyDown(archiveRow, { key: 'ArrowRight' });
    expect(archiveRow.getAttribute('aria-expanded')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    const collapseAllItem = within(screen.getByRole('menu')).getByRole('menuitem', {
      name: '折叠全部文件夹',
    }) as HTMLButtonElement;
    expect(collapseAllItem.disabled).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });

    // Create a note inside root empty folder `archive` via 更多操作
    fireEvent.click(screen.getByRole('button', { name: 'archive 更多操作' }));
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建笔记' })
    );

    expect(archiveRow.getAttribute('data-empty')).toBe('false');
    expect(archiveRow.classList.contains('is-empty-folder')).toBe(false);

    const archiveCreateInput = screen.getByLabelText('新建笔记名称');
    const archiveCreateGuides = archiveCreateInput
      .closest('.beread-tree-create-wrap')
      ?.querySelectorAll('.beread-tree-guides > .beread-tree-guide-line');
    expect(archiveCreateGuides).toHaveLength(1);
    expect(archiveCreateGuides?.[0].getAttribute('data-guide-start')).toBe('true');
    expect(archiveCreateGuides?.[0].getAttribute('data-guide-end')).toBe('true');

    fireEvent.change(archiveCreateInput, { target: { value: 'inbox-note.md' } });
    fireEvent.keyDown(archiveCreateInput, { key: 'Enter' });
    await waitFor(() => {
      expect(createNoteMock).toHaveBeenCalledWith('archive/inbox-note.md');
    });

    // Expand `notes` and verify nested empty folder `sub` attributes & subfolder creation via 更多操作
    fireEvent.click(screen.getByRole('treeitem', { name: 'notes' }));
    const subRow = screen.getByRole('treeitem', { name: 'sub' });
    expect(subRow.getAttribute('data-empty')).toBe('true');
    expect(subRow.classList.contains('is-empty-folder')).toBe(true);
    expect(subRow.getAttribute('aria-expanded')).toBeNull();
    expect(subRow.querySelector('.beread-tree-count')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'sub 更多操作' }));
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建子文件夹' })
    );

    const subCreateInput = screen.getByLabelText('新建文件夹名称');
    const subCreateGuides = subCreateInput
      .closest('.beread-tree-create-wrap')
      ?.querySelectorAll('.beread-tree-guides > .beread-tree-guide-line');
    expect(subCreateGuides).toHaveLength(2);
    expect(subCreateGuides?.[0].getAttribute('data-guide-start')).toBeNull();
    expect(subCreateGuides?.[0].getAttribute('data-guide-end')).toBeNull();
    expect(subCreateGuides?.[1].getAttribute('data-guide-start')).toBe('true');
    expect(subCreateGuides?.[1].getAttribute('data-guide-end')).toBe('true');

    fireEvent.change(subCreateInput, { target: { value: 'nested-sub' } });
    fireEvent.keyDown(subCreateInput, { key: 'Enter' });
    await waitFor(() => {
      expect(createFolderMock).toHaveBeenCalledWith('notes/sub/nested-sub');
    });
  });

  it('strips .md during inline rename, auto-appends .md without duplication, and cancels on empty/unchanged stem', async () => {
    render(<VaultSidebar open />);

    const fileRow = screen.getByRole('treeitem', { name: 'readme' });
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '重命名' }));

    const renameInput = screen.getByLabelText('重命名 readme.md') as HTMLInputElement;
    expect(renameInput.value).toBe('readme');

    // Unchanged stem cancels without invoking renameEntry
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    expect(renameEntryMock).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('重命名 readme.md')).toBeNull();

    // Entering stem without extension automatically re-appends .md
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '重命名' }));
    const renameInput2 = screen.getByLabelText('重命名 readme.md') as HTMLInputElement;
    fireEvent.change(renameInput2, { target: { value: '报告草稿' } });
    fireEvent.keyDown(renameInput2, { key: 'Enter' });

    await waitFor(() => {
      expect(renameEntryMock).toHaveBeenCalledWith(FILE_README, `${VAULT_ROOT}/报告草稿.md`);
    });

    // Typing .md explicitly deduplicates instead of producing foo.md.md
    renameEntryMock.mockClear();
    fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 160 });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '重命名' }));
    const renameInput3 = screen.getByLabelText('重命名 readme.md') as HTMLInputElement;
    fireEvent.change(renameInput3, { target: { value: '产品方案.MD' } });
    fireEvent.keyDown(renameInput3, { key: 'Enter' });

    await waitFor(() => {
      expect(renameEntryMock).toHaveBeenCalledWith(FILE_README, `${VAULT_ROOT}/产品方案.md`);
    });
  });

  it('hides pure-attachment assets folders in sidebar tree and MoveToModal while keeping assets folders containing Markdown notes', () => {
    const pureRootAssets: TreeNode = {
      name: 'assets',
      path: `${VAULT_ROOT}/assets`,
      isDir: true,
      children: [
        { name: 'cover.png', path: `${VAULT_ROOT}/assets/cover.png`, isDir: false, isMarkdown: false },
      ],
    };
    const pureNestedAssets: TreeNode = {
      name: 'Assets',
      path: `${FOLDER_NOTES}/Assets`,
      isDir: true,
      children: [],
    };
    const assetsWithNote: TreeNode = {
      name: 'assets',
      path: `${FOLDER_ARCHIVE}/assets`,
      isDir: true,
      children: [
        {
          name: 'design-notes.md',
          path: `${FOLDER_ARCHIVE}/assets/design-notes.md`,
          isDir: false,
          isMarkdown: true,
        },
      ],
    };

    const customTree: TreeNode[] = [
      pureRootAssets,
      {
        name: 'notes',
        path: FOLDER_NOTES,
        isDir: true,
        children: [
          pureNestedAssets,
          { name: 'guide.md', path: FILE_GUIDE, isDir: false, isMarkdown: true },
        ],
      },
      {
        name: 'archive',
        path: FOLDER_ARCHIVE,
        isDir: true,
        children: [assetsWithNote],
      },
      { name: 'readme.md', path: FILE_README, isDir: false, isMarkdown: true },
    ];

    const filtered = filterVisibleSidebarTree(customTree);
    expect(filtered.some((n) => n.path === pureRootAssets.path)).toBe(false);
    const notesNode = filtered.find((n) => n.path === FOLDER_NOTES);
    expect(notesNode?.children?.some((n) => n.path === pureNestedAssets.path)).toBe(false);
    const archiveNode = filtered.find((n) => n.path === FOLDER_ARCHIVE);
    expect(archiveNode?.children?.some((n) => n.path === assetsWithNote.path)).toBe(true);

    useVaultStore.setState({ tree: customTree });
    render(<VaultSidebar open />);

    expect(screen.queryByRole('treeitem', { name: 'assets' })).toBeNull();
    fireEvent.click(screen.getByRole('treeitem', { name: 'archive' }));
    expect(screen.getByRole('treeitem', { name: 'assets' })).toBeTruthy();

    // MoveToModal also excludes pure assets folders
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'readme' }), {
      clientX: 120,
      clientY: 160,
    });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '移动到…' }));
    const listbox = within(screen.getByRole('dialog', { name: '移动 readme' })).getByRole(
      'listbox',
      { name: '目标文件夹列表' }
    );
    const optionEntries = within(listbox)
      .getAllByRole('option')
      .map((el) => ({
        title: el.querySelector('.beread-modal-item-title')?.textContent ?? '',
        parent: el.querySelector('.beread-modal-item-path')?.textContent ?? '',
      }));
    expect(optionEntries.some((o) => o.title === 'assets' && o.parent === '')).toBe(false);
    expect(optionEntries.some((o) => o.title === 'Assets' && o.parent === 'notes')).toBe(false);
    expect(optionEntries.some((o) => o.title === 'assets' && o.parent === 'archive')).toBe(true);
  });

  it('never renders dirty blue dots and gates Git controls on per-vault git sync mode', () => {
    useVaultStore.setState({
      isDirty: true,
      isIcloudDrive: true,
      dirtyTabPaths: [FILE_README, FILE_GUIDE],
      gitStatus: { isRepo: true, branch: 'main', dirtyCount: 2, ahead: 0, behind: 0 },
      vaultSyncConfigs: { [VAULT_ROOT]: { mode: 'local' } },
    } as Partial<VaultState>);

    const { container, rerender } = render(<VaultSidebar open />);
    expect(container.querySelector('.beread-tree-dirty-dot')).toBeNull();
    expect(container.querySelector('.beread-git-dot-wrap')).toBeNull();
    expect(container.querySelector('.beread-tray-vault-title-wrap .beread-vault-icloud-badge')).toBeTruthy();

    useVaultStore.setState({
      vaultSyncConfigs: { [VAULT_ROOT]: { mode: 'git' } },
    } as Partial<VaultState>);
    rerender(<VaultSidebar open />);
    expect(container.querySelector('.beread-tray-vault-title-wrap .beread-git-dot-wrap')).toBeNull();
    expect(container.querySelector('.beread-vault-icloud-badge')).toBeNull();
    const gitBtn = container.querySelector('.beread-tray-vault-actions .beread-git-dot-wrap');
    expect(gitBtn).toBeTruthy();
    expect(gitBtn?.querySelector('.beread-sync-b-dot-layer .beread-git-dot')).toBeTruthy();
    expect(gitBtn?.querySelector('.beread-sync-b-glyph-layer svg')).toBeTruthy();
    expect(gitBtn?.querySelector('.beread-git-tooltip.beread-sync-tooltip')).toBeTruthy();
  });

  it('keeps normal vault tree free of 临时工作区 and switches to/from scratch workspace via VaultSwitcherPopover', () => {
    const scratchPath = '/Users/reader/Desktop/loose-spec.md';
    useVaultStore.setState({
      activePath: scratchPath,
      isIcloudDrive: true,
      gitStatus: { isRepo: true, branch: 'main', dirtyCount: 1, ahead: 0, behind: 0 },
      vaultSyncConfigs: { [VAULT_ROOT]: { mode: 'git' } },
      scratchFiles: [scratchPath],
      scratchFileEntries: {
        [scratchPath]: {
          path: scratchPath,
          name: 'loose-spec.md',
          parentDir: '/Users/reader/Desktop',
          sizeBytes: 512,
        },
      },
    } as Partial<VaultState>);

    const { container, rerender } = render(<VaultSidebar open />);

    // Normal vault mode renders zero 临时工作区 section inside the file tree
    expect(container.querySelector('.beread-scratch-section')).toBeNull();
    expect(screen.queryByRole('region', { name: '临时工作区' })).toBeNull();
    expect(screen.getByRole('tree')).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'readme' })).toBeTruthy();

    // Open VaultSwitcherPopover and inspect decluttered rows + single merged footer action
    const vaultTrigger = screen.getByRole('button', { name: 'test-vault' });
    fireEvent.click(vaultTrigger);

    const switcherDialog = screen.getByRole('dialog', { name: '切换仓库' });
    expect(switcherDialog.textContent).not.toContain('页签');
    expect(switcherDialog.textContent).not.toContain('篇文档');
    expect(switcherDialog.querySelector('.beread-vault-switcher-tabs')).toBeNull();
    expect(switcherDialog.querySelector('.beread-vault-switcher-scratch-badge')).toBeNull();
    expect(switcherDialog.querySelector('.beread-vault-switcher-section-header')).toBeNull();

    const scratchOption = switcherDialog.querySelector(
      '[data-workspace-mode="scratch"]'
    ) as HTMLElement;
    expect(scratchOption).toBeTruthy();
    expect(scratchOption.textContent).toContain('临时工作区');
    expect(scratchOption.textContent).toContain('独立外部 Markdown 文档');
    expect(scratchOption.textContent).not.toContain('篇文档');

    // Single merged footer button "打开目录或文档…" closes popover and invokes openFolderPicker
    const footerButtons = switcherDialog.querySelectorAll('.beread-vault-switcher-footer button');
    expect(footerButtons).toHaveLength(1);
    const openPickerBtn = within(switcherDialog).getByRole('button', {
      name: /打开目录或文档…/,
    });
    expect(
      within(switcherDialog).queryByRole('button', { name: '打开外部文档' })
    ).toBeNull();
    fireEvent.click(openPickerBtn);
    expect(openFolderPickerMock).toHaveBeenCalledTimes(1);
    expect(openScratchFilesFromPickerMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '切换仓库' })).toBeNull();

    // Reopen popover, filter by scratch filename, and select 临时工作区 to switch sidebar mode
    fireEvent.click(vaultTrigger);
    const switcherDialog2 = screen.getByRole('dialog', { name: '切换仓库' });
    const searchInput = within(switcherDialog2).getByRole('textbox', { name: '搜索仓库' });
    fireEvent.change(searchInput, { target: { value: 'loose-spec' } });
    const filteredScratchOption = switcherDialog2.querySelector(
      '[data-workspace-mode="scratch"]'
    ) as HTMLElement;
    expect(filteredScratchOption).toBeTruthy();
    fireEvent.click(filteredScratchOption);

    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('scratch');
    expect(screen.queryByRole('dialog', { name: '切换仓库' })).toBeNull();

    // Sidebar header pill now displays 临时工作区 and hides vault-only iCloud / Git badges
    const scratchHeaderBtn = container.querySelector('.beread-vault-trigger') as HTMLButtonElement;
    expect(scratchHeaderBtn.textContent).toContain('临时工作区');
    expect(scratchHeaderBtn.querySelector('.beread-vault-scratch-count')?.textContent).toBe('1');
    expect(container.querySelector('.beread-vault-icloud-badge')).toBeNull();
    expect(container.querySelector('.beread-git-dot-wrap')).toBeNull();

    // Quick "+" button and scratch header menu
    fireEvent.click(screen.getByRole('button', { name: '打开外部文档…' }));
    expect(openScratchFilesFromPickerMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '临时工作区操作' }));
    const scratchHeaderMenu = screen.getByRole('menu', { name: '临时工作区操作菜单' });
    expect(within(scratchHeaderMenu).queryByRole('menuitem', { name: '新建笔记' })).toBeNull();
    expect(within(scratchHeaderMenu).getByRole('menuitem', { name: '打开外部文档…' })).toBeTruthy();
    fireEvent.click(within(scratchHeaderMenu).getByRole('menuitem', { name: '清空临时工作区' }));
    expect(clearScratchFilesMock).toHaveBeenCalledTimes(1);

    // Scratch workspace body lists external documents with selection & context menu
    const scratchRegion = screen.getByRole('region', { name: '临时工作区' });
    const scratchRow = within(scratchRegion).getByRole('listitem');
    expect(scratchRow.classList.contains('is-selected')).toBe(true);
    expect(scratchRow.textContent).toContain('loose-spec');
    expect(scratchRow.textContent).toContain('~/Desktop');

    fireEvent.click(scratchRow);
    expect(selectFileMock).toHaveBeenCalledWith(scratchPath);

    fireEvent.contextMenu(scratchRow, { clientX: 80, clientY: 220 });
    const menu = screen.getByRole('menu', { name: '临时工作区文件菜单' });
    expect(within(menu).getByRole('menuitem', { name: '在标签页中打开' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '在访达中显示' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '复制绝对路径' })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('menuitem', { name: '从临时工作区移除' }));
    expect(removeScratchFileMock).toHaveBeenCalledWith(scratchPath);

    // Opening VaultSwitcherPopover from 临时工作区 and clicking the active Vault switches back to 'vault' mode
    fireEvent.click(scratchHeaderBtn);
    const switcherDialog3 = screen.getByRole('dialog', { name: '切换仓库' });
    expect(
      switcherDialog3.querySelector('[data-workspace-mode="scratch"]')?.textContent
    ).toContain('当前视图');
    const vaultOption = within(switcherDialog3).getByRole('option', { name: /test-vault/ });
    fireEvent.click(vaultOption);

    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');
    expect(screen.getByRole('tree')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '临时工作区' })).toBeNull();

    // Empty state in scratch mode
    useVaultStore.setState({
      sidebarWorkspaceMode: 'scratch',
      scratchFiles: [],
      scratchFileEntries: {},
    } as Partial<VaultState>);
    rerender(<VaultSidebar open />);
    expect(screen.getByText('暂无外部 Markdown 文档')).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('region', { name: '临时工作区' })).getByRole('button', {
        name: '打开外部文档…',
      })
    );
    expect(openScratchFilesFromPickerMock).toHaveBeenCalledTimes(2);
  });

  it('toggles row context menu closed when clicking the same row more button twice and exposes 打开外部文档… / 管理附件资源… in header menu', () => {
    render(<VaultSidebar open />);

    const notesMoreBtn = screen.getByRole('button', { name: 'notes 更多操作' });
    fireEvent.click(notesMoreBtn);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(notesMoreBtn);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    const headerMenu = screen.getByRole('menu', { name: '文档树操作菜单' });
    expect(within(headerMenu).getByRole('menuitem', { name: '打开外部文档…' })).toBeTruthy();
    expect(within(headerMenu).getByRole('menuitem', { name: '管理附件资源…' })).toBeTruthy();
  });

  it('renders right-aligned Scheme B S3 sync micro-dot morph button, header menu action, states, and VaultSwitcherPopover S3 badge when syncMode is s3', async () => {
    const secondVault = '/s3-other-vault';
    useVaultStore.setState({
      isIcloudDrive: true,
      recentPaths: [VAULT_ROOT, secondVault],
      vaultSyncConfigs: {
        [VAULT_ROOT]: { mode: 's3' },
        [secondVault]: { mode: 's3' },
      },
      s3Statuses: {
        [VAULT_ROOT]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'notes-bucket',
          prefix: 'beread/test-vault/',
          autoSyncEnabled: true,
          phase: 'synced',
          lastSyncedAtMs: Date.now() - 2 * 60_000,
          trackedFileCount: 14,
          lastSummary: '已同步',
          lastError: null,
        },
      },
    } as Partial<VaultState>);

    const { container, rerender } = render(<VaultSidebar open />);

    // Rendered inside right action cluster (.beread-tray-vault-actions), never in title-wrap; iCloud badge suppressed
    expect(container.querySelector('.beread-tray-vault-title-wrap .beread-s3-sync-btn')).toBeNull();
    expect(container.querySelector('.beread-vault-icloud-badge')).toBeNull();

    const s3Btn = container.querySelector(
      '.beread-tray-vault-actions .beread-s3-sync-btn'
    ) as HTMLButtonElement;
    expect(s3Btn).toBeTruthy();
    expect(s3Btn.getAttribute('aria-label')).toContain('S3 对象存储');
    expect(s3Btn.getAttribute('aria-label')).toContain('点击立即同步');
    expect(s3Btn.getAttribute('title')).toBeNull();
    expect(s3Btn.querySelector('.beread-sync-b-dot-layer .beread-s3-status-dot.is-ok')).toBeTruthy();
    expect(s3Btn.querySelector('.beread-sync-b-glyph-layer svg')).toBeTruthy();
    expect(s3Btn.querySelectorAll('svg')).toHaveLength(1);
    expect(s3Btn.querySelector('.beread-git-tooltip.beread-sync-tooltip')?.textContent).toContain(
      'S3 对象存储'
    );

    // Clicking S3 sync button triggers syncVaultS3()
    fireEvent.click(s3Btn);
    await waitFor(() => {
      expect(syncVaultS3Mock).toHaveBeenCalledTimes(1);
    });

    // Header '···' menu includes 立即同步 S3 with an icon and triggers syncVaultS3()
    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    const headerMenu = screen.getByRole('menu', { name: '文档树操作菜单' });
    const s3MenuItem = within(headerMenu).getByRole('menuitem', { name: '立即同步 S3' });
    expect(s3MenuItem.querySelectorAll('.beread-popover-icon > svg')).toHaveLength(1);
    fireEvent.click(s3MenuItem);
    await waitFor(() => {
      expect(syncVaultS3Mock).toHaveBeenCalledTimes(2);
    });

    // VaultSwitcherPopover displays .is-s3 badge on S3-configured vaults
    fireEvent.click(screen.getByRole('button', { name: 'test-vault' }));
    const switcher = screen.getByRole('dialog', { name: '切换仓库' });
    const s3Pills = switcher.querySelectorAll('.beread-vault-switcher-pill.is-s3');
    expect(s3Pills.length).toBeGreaterThanOrEqual(2);
    expect(s3Pills[0].textContent).toBe('S3');
    expect(s3Pills[0].querySelector('svg')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });

    // Error state tints the button & status dot with .is-error and surfaces error in tooltip
    useVaultStore.setState({
      s3Statuses: {
        [VAULT_ROOT]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'notes-bucket',
          prefix: 'beread/test-vault/',
          autoSyncEnabled: true,
          phase: 'error',
          lastSyncedAtMs: null,
          trackedFileCount: 14,
          lastSummary: null,
          lastError: 'AccessDenied',
        },
      },
    } as Partial<VaultState>);
    rerender(<VaultSidebar open />);
    const errorBtn = container.querySelector(
      '.beread-tray-vault-actions .beread-s3-sync-btn'
    ) as HTMLButtonElement;
    expect(errorBtn.classList.contains('is-error')).toBe(true);
    expect(errorBtn.querySelector('.beread-s3-status-dot.is-error')).toBeTruthy();
    expect(errorBtn.getAttribute('aria-label')).toContain('AccessDenied');

    // Syncing state sets .is-syncing on button & dot and disables duplicate clicks
    useVaultStore.setState({
      s3Statuses: {
        [VAULT_ROOT]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'notes-bucket',
          prefix: 'beread/test-vault/',
          autoSyncEnabled: true,
          phase: 'syncing',
          lastSyncedAtMs: null,
          trackedFileCount: 14,
          lastSummary: null,
          lastError: null,
        },
      },
    } as Partial<VaultState>);
    rerender(<VaultSidebar open />);
    const syncingBtn = container.querySelector(
      '.beread-tray-vault-actions .beread-s3-sync-btn'
    ) as HTMLButtonElement;
    expect(syncingBtn.classList.contains('is-syncing')).toBe(true);
    expect(syncingBtn.querySelector('.beread-s3-status-dot.is-syncing')).toBeTruthy();
    expect(syncingBtn.disabled).toBe(true);

    // Unconfigured state renders neutral micro-dot without .is-ok / .is-error / .is-syncing
    useVaultStore.setState({
      s3Statuses: {
        [VAULT_ROOT]: {
          configured: false,
          provider: 'cloudflare-r2',
          bucket: '',
          prefix: '',
          autoSyncEnabled: false,
          phase: 'idle',
          lastSyncedAtMs: null,
          trackedFileCount: 0,
          lastSummary: null,
          lastError: null,
        },
      },
    } as Partial<VaultState>);
    rerender(<VaultSidebar open />);
    const unconfiguredDot = container.querySelector(
      '.beread-tray-vault-actions .beread-s3-sync-btn .beread-s3-status-dot'
    ) as HTMLElement;
    expect(unconfiguredDot).toBeTruthy();
    expect(unconfiguredDot.classList.contains('is-ok')).toBe(false);
    expect(unconfiguredDot.classList.contains('is-error')).toBe(false);
    expect(unconfiguredDot.classList.contains('is-syncing')).toBe(false);

    // Locked-E2EE state marks button & dot as warning/locked (never .is-ok) and surfaces unlock hint
    useVaultStore.setState({
      s3Statuses: {
        [VAULT_ROOT]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'notes-bucket',
          prefix: 'beread/test-vault/',
          autoSyncEnabled: true,
          encryptionMode: 'e2ee',
          e2eeUnlocked: false,
          phase: 'idle',
          lastSyncedAtMs: null,
          trackedFileCount: 14,
          lastSummary: null,
          lastError: null,
        },
      },
    } as Partial<VaultState>);
    rerender(<VaultSidebar open />);
    const lockedBtn = container.querySelector(
      '.beread-tray-vault-actions .beread-s3-sync-btn'
    ) as HTMLButtonElement;
    expect(lockedBtn.classList.contains('is-locked')).toBe(true);
    expect(lockedBtn.classList.contains('is-error')).toBe(true);
    expect(lockedBtn.querySelector('.beread-s3-status-dot.is-ok')).toBeNull();
    expect(lockedBtn.getAttribute('aria-label')).toContain('待解锁');
  });

  it('renders LockClosedIcon for locked S3 E2EE vaults and routes button and menu clicks to onOpenVaultSettings without syncing', () => {
    const onOpenVaultSettings = vi.fn();
    useVaultStore.setState({
      vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
      s3Statuses: {
        [VAULT_ROOT]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'notes-bucket',
          prefix: 'beread/test-vault-e2ee/',
          autoSyncEnabled: true,
          encryptionMode: 'e2ee',
          e2eeUnlocked: false,
          phase: 'idle',
          lastSyncedAtMs: null,
          trackedFileCount: 14,
          lastSummary: null,
          lastError: null,
          migrationFollowedNotice: true,
        },
      },
    } as Partial<VaultState>);

    const { container } = render(
      <VaultSidebar open onOpenVaultSettings={onOpenVaultSettings} />
    );

    const lockedBtn = container.querySelector(
      '.beread-tray-vault-actions .beread-s3-sync-btn'
    ) as HTMLButtonElement;
    expect(lockedBtn).toBeTruthy();
    expect(lockedBtn.disabled).toBe(false);
    expect(lockedBtn.getAttribute('aria-label')).toBe(
      '端到端加密待解锁 · 点击输入密码继续同步'
    );
    expect(lockedBtn.querySelector('.beread-sync-tooltip')?.textContent).toBe(
      '端到端加密待解锁 · 点击输入密码继续同步'
    );
    expect(
      lockedBtn.querySelector('.beread-sync-b-glyph-layer svg[data-icon="lock-closed"]')
    ).toBeTruthy();

    // Clicking the sidebar lock button opens Vault settings directly instead of invoking syncVaultS3
    fireEvent.click(lockedBtn);
    expect(onOpenVaultSettings).toHaveBeenCalledTimes(1);
    expect(syncVaultS3Mock).not.toHaveBeenCalled();

    // Header '···' menu sync action also routes directly to Vault settings when locked
    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    const headerMenu = screen.getByRole('menu', { name: '文档树操作菜单' });
    const unlockMenuItem = within(headerMenu).getByRole('menuitem', {
      name: '解锁 S3 端到端加密…',
    });
    expect(
      unlockMenuItem.querySelector('.beread-popover-icon > svg[data-icon="lock-closed"]')
    ).toBeTruthy();
    fireEvent.click(unlockMenuItem);
    expect(onOpenVaultSettings).toHaveBeenCalledTimes(2);
    expect(syncVaultS3Mock).not.toHaveBeenCalled();
  });

  it('caches descendant file counts per tree identity across expand/collapse without re-walking subtrees', () => {
    let deepChildrenReads = 0;
    const deepChildren: TreeNode[] = [
      {
        name: 'leaf.md',
        path: `${FOLDER_SUB}/deep/leaf.md`,
        isDir: false,
        isMarkdown: true,
      },
    ];
    const deepDir: TreeNode = {
      name: 'deep',
      path: `${FOLDER_SUB}/deep`,
      isDir: true,
    };
    Object.defineProperty(deepDir, 'children', {
      enumerable: true,
      get() {
        deepChildrenReads += 1;
        return deepChildren;
      },
    });
    const treeNodes: TreeNode[] = [
      {
        name: 'notes',
        path: FOLDER_NOTES,
        isDir: true,
        children: [
          {
            name: 'sub',
            path: FOLDER_SUB,
            isDir: true,
            children: [deepDir],
          },
          {
            name: 'guide.md',
            path: FILE_GUIDE,
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    const collapsed = flattenVisibleTree(treeNodes, {});
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].collapsedCount).toBe(2);
    const readsAfterInitial = deepChildrenReads;
    expect(readsAfterInitial).toBeGreaterThan(0);

    // Expanding/collapsing on the same tree identity reuses cached counts without re-walking deepDir
    const expandedNotes = flattenVisibleTree(treeNodes, { [FOLDER_NOTES]: true });
    expect(expandedNotes).toHaveLength(3);
    expect(expandedNotes[0].collapsedCount).toBe(2);
    expect(expandedNotes[1].collapsedCount).toBe(1);
    expect(deepChildrenReads).toBe(readsAfterInitial);

    const collapsedAgain = flattenVisibleTree(treeNodes, {});
    expect(collapsedAgain[0].collapsedCount).toBe(2);
    expect(deepChildrenReads).toBe(readsAfterInitial);

    // A new tree array identity gets a fresh count cache
    const refreshedTree = [...treeNodes];
    const refreshed = flattenVisibleTree(refreshedTree, {});
    expect(refreshed[0].collapsedCount).toBe(2);
    expect(deepChildrenReads).toBeGreaterThan(readsAfterInitial);
  });

  it('re-renders only affected TreeRow items when expanding/collapsing folders or saving a file', () => {
    const renderedPaths: string[] = [];
    setTreeRowRenderObserverForTest((path) => {
      renderedPaths.push(path);
    });

    render(<VaultSidebar open />);
    expect(renderedPaths).toEqual([FOLDER_ARCHIVE, FOLDER_NOTES, FILE_README]);

    // 1) Expanding `notes` re-renders `notes` and mounts its children, leaving unaffected rows untouched
    renderedPaths.length = 0;
    fireEvent.click(screen.getByRole('treeitem', { name: 'notes' }));
    expect(renderedPaths).toEqual([FOLDER_NOTES, FOLDER_SUB, FILE_GUIDE]);
    expect(renderedPaths).not.toContain(FOLDER_ARCHIVE);
    expect(renderedPaths).not.toContain(FILE_README);

    // 2) Collapsing `notes` re-renders only `notes`
    renderedPaths.length = 0;
    fireEvent.click(screen.getByRole('treeitem', { name: 'notes' }));
    expect(renderedPaths).toEqual([FOLDER_NOTES]);

    // 3) Saving a file that updates gitStatus re-renders zero TreeRow items
    renderedPaths.length = 0;
    act(() => {
      useVaultStore.setState({
        gitStatus: { isRepo: true, branch: 'main', dirtyCount: 1, ahead: 0, behind: 0 },
      });
    });
    expect(renderedPaths).toEqual([]);

    // 4) Saving a file that refreshes the tree with new TreeNode objects and updated modifiedMs re-renders zero rows
    renderedPaths.length = 0;
    act(() => {
      useVaultStore.setState({
        tree: [
          {
            name: 'notes',
            path: FOLDER_NOTES,
            isDir: true,
            children: [
              { name: 'sub', path: FOLDER_SUB, isDir: true, children: [] },
              { name: 'guide.md', path: FILE_GUIDE, isDir: false, isMarkdown: true },
            ],
          },
          {
            name: 'archive',
            path: FOLDER_ARCHIVE,
            isDir: true,
            children: [],
          },
          {
            name: 'readme.md',
            path: FILE_README,
            isDir: false,
            isMarkdown: true,
            modifiedMs: Date.now(),
          },
        ],
      });
    });
    expect(renderedPaths).toEqual([]);

    // 5) Adding a file inside collapsed `notes` re-renders only `notes` (count 1 -> 2)
    renderedPaths.length = 0;
    act(() => {
      useVaultStore.setState({
        tree: [
          {
            name: 'notes',
            path: FOLDER_NOTES,
            isDir: true,
            children: [
              { name: 'sub', path: FOLDER_SUB, isDir: true, children: [] },
              { name: 'guide.md', path: FILE_GUIDE, isDir: false, isMarkdown: true },
              {
                name: 'extra.md',
                path: `${FOLDER_NOTES}/extra.md`,
                isDir: false,
                isMarkdown: true,
              },
            ],
          },
          {
            name: 'archive',
            path: FOLDER_ARCHIVE,
            isDir: true,
            children: [],
          },
          {
            name: 'readme.md',
            path: FILE_README,
            isDir: false,
            isMarkdown: true,
          },
        ],
      });
    });
    expect(renderedPaths).toEqual([FOLDER_NOTES]);
    expect(
      screen.getByRole('treeitem', { name: 'notes' }).querySelector('.beread-tree-count')
        ?.textContent
    ).toBe('2');
  });

  it('loads AssetManagerModal only when opened', async () => {
    render(<VaultSidebar open />);

    expect(assetManagerLoadState.moduleLoads).toBe(0);
    expect(screen.queryByRole('dialog', { name: '管理附件资源' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文档树操作菜单' })).getByRole('menuitem', {
        name: '管理附件资源…',
      })
    );

    const dialog = await screen.findByRole('dialog', { name: '管理附件资源' });
    expect(dialog).toBeTruthy();
    expect(assetManagerLoadState.moduleLoads).toBe(1);

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭附件资源管理' }));
    expect(screen.queryByRole('dialog', { name: '管理附件资源' })).toBeNull();
  });

  const ensurePointerEvent = () => {
    const g = globalThis as unknown as {
      window?: Window & { PointerEvent?: typeof MouseEvent };
    };
    if (
      typeof g.window !== 'undefined' &&
      typeof g.window.PointerEvent === 'undefined' &&
      typeof MouseEvent !== 'undefined'
    ) {
      g.window.PointerEvent = MouseEvent;
    }
  };

  const stubPointerCapture = (el: HTMLElement) => {
    const captured = new Set<number>();
    el.setPointerCapture = vi.fn((id: number) => {
      captured.add(id);
    });
    el.hasPointerCapture = vi.fn((id: number) => captured.has(id));
    el.releasePointerCapture = vi.fn((id: number) => {
      captured.delete(id);
    });
  };

  const createRafController = () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      callbacks.delete(id);
    });
    return {
      flush: () => {
        const pending = Array.from(callbacks.values());
        callbacks.clear();
        for (const cb of pending) {
          cb(0);
        }
      },
      restore: () => {
        rafSpy.mockRestore();
        cancelRafSpy.mockRestore();
      },
    };
  };

  it('dragging the resizer updates --sidebar-w on the slot and never on document.documentElement', () => {
    ensurePointerEvent();
    document.documentElement.style.removeProperty('--sidebar-w');
    const { container } = render(<VaultSidebar open />);
    const slot = container.querySelector('.beread-sidebar-slot') as HTMLElement;
    const resizer = container.querySelector('.beread-sidebar-resizer') as HTMLElement;
    stubPointerCapture(resizer);

    expect(slot.style.getPropertyValue('--sidebar-w')).toBe(`${SIDEBAR_WIDTH_DEFAULT}px`);
    expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('');

    const raf = createRafController();
    try {
      fireEvent.pointerDown(resizer, { pointerId: 1, clientX: 268 });
      fireEvent.pointerMove(resizer, { pointerId: 1, clientX: 340 });
      act(() => {
        raf.flush();
      });

      expect(slot.style.getPropertyValue('--sidebar-w')).toBe('340px');
      expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('');

      fireEvent.pointerUp(resizer, { pointerId: 1, clientX: 340 });
      expect(useVaultStore.getState().sidebarWidth).toBe(340);
      expect(slot.style.getPropertyValue('--sidebar-w')).toBe('340px');
      expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('');
    } finally {
      raf.restore();
    }
  });

  it('dragging away and back to the start width leaves the start width on the slot', () => {
    ensurePointerEvent();
    document.documentElement.style.removeProperty('--sidebar-w');
    const { container } = render(<VaultSidebar open />);
    const slot = container.querySelector('.beread-sidebar-slot') as HTMLElement;
    const resizer = container.querySelector('.beread-sidebar-resizer') as HTMLElement;
    stubPointerCapture(resizer);

    const raf = createRafController();
    try {
      fireEvent.pointerDown(resizer, { pointerId: 1, clientX: 268 });
      fireEvent.pointerMove(resizer, { pointerId: 1, clientX: 340 });
      act(() => {
        raf.flush();
      });
      expect(slot.style.getPropertyValue('--sidebar-w')).toBe('340px');

      fireEvent.pointerMove(resizer, { pointerId: 1, clientX: 268 });
      fireEvent.pointerUp(resizer, { pointerId: 1, clientX: 268 });

      expect(useVaultStore.getState().sidebarWidth).toBe(268);
      expect(slot.style.getPropertyValue('--sidebar-w')).toBe('268px');
      expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('');
    } finally {
      raf.restore();
    }
  });

  it('double-clicking the resizer resets --sidebar-w on the slot to the default width', () => {
    document.documentElement.style.removeProperty('--sidebar-w');
    useVaultStore.setState({ sidebarWidth: 340 });
    const { container } = render(<VaultSidebar open />);
    const slot = container.querySelector('.beread-sidebar-slot') as HTMLElement;
    const resizer = container.querySelector('.beread-sidebar-resizer') as HTMLElement;

    expect(slot.style.getPropertyValue('--sidebar-w')).toBe('340px');

    fireEvent.doubleClick(resizer);

    expect(useVaultStore.getState().sidebarWidth).toBe(SIDEBAR_WIDTH_DEFAULT);
    expect(slot.style.getPropertyValue('--sidebar-w')).toBe(`${SIDEBAR_WIDTH_DEFAULT}px`);
    expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('');
  });

  it('dragging below the collapse threshold closes the sidebar and leaves the old width on the slot', () => {
    ensurePointerEvent();
    document.documentElement.style.removeProperty('--sidebar-w');
    useVaultStore.setState({ sidebarWidth: 320, leftSidebarOpen: true });
    const { container } = render(<VaultSidebar open />);
    const slot = container.querySelector('.beread-sidebar-slot') as HTMLElement;
    const resizer = container.querySelector('.beread-sidebar-resizer') as HTMLElement;
    stubPointerCapture(resizer);

    const raf = createRafController();
    try {
      fireEvent.pointerDown(resizer, { pointerId: 1, clientX: 320 });
      fireEvent.pointerMove(resizer, { pointerId: 1, clientX: 80 });
      act(() => {
        raf.flush();
      });

      expect(slot.style.getPropertyValue('--sidebar-w')).toBe(`${SIDEBAR_WIDTH_MIN}px`);
      expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('');

      fireEvent.pointerUp(resizer, { pointerId: 1, clientX: 80 });

      expect(useVaultStore.getState().leftSidebarOpen).toBe(false);
      expect(useVaultStore.getState().sidebarWidth).toBe(320);
      expect(slot.style.getPropertyValue('--sidebar-w')).toBe('320px');
      expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('');
    } finally {
      raf.restore();
    }
  });

  it('suppresses sticky hover class on scroll, pointerleave, and window blur until next pointermove, and keeps header create anchored to activePath parent after toggling other folders', async () => {
    ensurePointerEvent();
    useVaultStore.setState({
      vaultPath: VAULT_ROOT,
      vaultName: 'Vault',
      activePath: `${VAULT_ROOT}/1. Now/note-a.md`,
      tree: [
        {
          name: '1. Now',
          path: `${VAULT_ROOT}/1. Now`,
          isDir: true,
          children: [
            { name: 'note-a.md', path: `${VAULT_ROOT}/1. Now/note-a.md`, isDir: false, isMarkdown: true },
          ],
        },
        {
          name: '2. Context',
          path: `${VAULT_ROOT}/2. Context`,
          isDir: true,
          children: [
            { name: 'ctx.md', path: `${VAULT_ROOT}/2. Context/ctx.md`, isDir: false, isMarkdown: true },
          ],
        },
      ],
    });

    const { container } = render(<VaultSidebar open />);
    const tree = container.querySelector('.beread-file-tree') as HTMLElement;
    const otherFolderRow = container.querySelector(`[data-node-path="${VAULT_ROOT}/2. Context"]`) as HTMLElement;
    expect(tree).toBeTruthy();
    expect(otherFolderRow).toBeTruthy();

    // Scroll suppresses hover until pointer moves inside tree
    fireEvent.scroll(tree);
    expect(tree.classList.contains('is-hover-suppressed')).toBe(true);
    fireEvent.pointerMove(tree);
    expect(tree.classList.contains('is-hover-suppressed')).toBe(false);

    // Window blur and pointerleave also suppress hover until next pointermove
    fireEvent(window, new Event('blur'));
    expect(tree.classList.contains('is-hover-suppressed')).toBe(true);
    fireEvent.pointerMove(tree);
    expect(tree.classList.contains('is-hover-suppressed')).toBe(false);

    fireEvent.pointerLeave(tree);
    expect(tree.classList.contains('is-hover-suppressed')).toBe(true);
    fireEvent.pointerMove(tree);
    expect(tree.classList.contains('is-hover-suppressed')).toBe(false);

    // Toggling `2. Context` does not apply a persistent folder selection or hijack header 新建笔记 away from `1. Now`
    fireEvent.click(otherFolderRow);
    expect(otherFolderRow.classList.contains('is-folder-selected')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '文档树操作' }));
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建笔记' }));
    const input = screen.getByLabelText('新建笔记名称');
    fireEvent.change(input, { target: { value: 'stay-in-now.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(createNoteMock).toHaveBeenCalledWith('1. Now/stay-in-now.md');
    });
  });
});
