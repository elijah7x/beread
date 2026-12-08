import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVaultStore, type VaultState } from '../stores/vaultStore';
import type { TreeNode } from '../types';
import { VaultSidebar, countDescendantFiles, filterVisibleSidebarTree } from './VaultSidebar';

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
  const originalOpenScratchFilesFromPicker = useVaultStore.getState().openScratchFilesFromPicker;
  const originalRemoveScratchFile = useVaultStore.getState().removeScratchFile;
  const originalClearScratchFiles = useVaultStore.getState().clearScratchFiles;
  const originalRefreshVaultSummaries = useVaultStore.getState().refreshVaultSummaries;
  const originalGetVaultSyncConfig = useVaultStore.getState().getVaultSyncConfig;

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
  const openScratchFilesFromPickerMock = vi.fn().mockResolvedValue(undefined);
  const removeScratchFileMock = vi.fn().mockResolvedValue(undefined);
  const clearScratchFilesMock = vi.fn().mockResolvedValue(undefined);
  const refreshVaultSummariesMock = vi.fn().mockResolvedValue(undefined);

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
      sidebarWidth: 268,
      isVaultSwitcherOpen: false,
      recentPaths: [VAULT_ROOT],
      pinnedVaults: [],
      vaultSummaries: {},
      vaultSessions: {},
      vaultSyncConfigs: {},
      scratchFiles: [],
      scratchFileEntries: {},
      sidebarWorkspaceMode: 'vault',
      getVaultSyncConfig: (targetPath?: string) => {
        const key = targetPath ?? useVaultStore.getState().vaultPath;
        return useVaultStore.getState().vaultSyncConfigs?.[key] ?? { mode: 'local' };
      },
      copyPath: copyPathMock,
      revealInFinder: revealInFinderMock,
      createNote: createNoteMock,
      createFolder: createFolderMock,
      renameEntry: renameEntryMock,
      moveEntry: moveEntryMock,
      duplicateEntry: duplicateEntryMock,
      setTreeSortOrder: setTreeSortOrderMock,
      selectFile: selectFileMock,
      openScratchFilesFromPicker: openScratchFilesFromPickerMock,
      removeScratchFile: removeScratchFileMock,
      clearScratchFiles: clearScratchFilesMock,
      refreshVaultSummaries: refreshVaultSummariesMock,
    } as Partial<VaultState>);
  });

  afterEach(() => {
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
      openScratchFilesFromPicker: originalOpenScratchFilesFromPicker,
      removeScratchFile: originalRemoveScratchFile,
      clearScratchFiles: originalClearScratchFiles,
      refreshVaultSummaries: originalRefreshVaultSummaries,
      getVaultSyncConfig: originalGetVaultSyncConfig,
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
      dirtyTabPaths: [FILE_README, FILE_GUIDE],
      gitStatus: { isRepo: true, branch: 'main', dirtyCount: 2, ahead: 0, behind: 0 },
      vaultSyncConfigs: { [VAULT_ROOT]: { mode: 'local' } },
    } as Partial<VaultState>);

    const { container, rerender } = render(<VaultSidebar open />);
    expect(container.querySelector('.beread-tree-dirty-dot')).toBeNull();
    expect(container.querySelector('.beread-git-dot-wrap')).toBeNull();

    useVaultStore.setState({
      vaultSyncConfigs: { [VAULT_ROOT]: { mode: 'git' } },
    } as Partial<VaultState>);
    rerender(<VaultSidebar open />);
    expect(container.querySelector('.beread-git-dot-wrap')).toBeTruthy();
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

    // Open VaultSwitcherPopover and inspect 临时工作区 entry + secondary + 外部文档… footer action
    const vaultTrigger = screen.getByRole('button', { name: 'test-vault' });
    fireEvent.click(vaultTrigger);

    const switcherDialog = screen.getByRole('dialog', { name: '切换仓库' });
    const scratchOption = switcherDialog.querySelector(
      '[data-workspace-mode="scratch"]'
    ) as HTMLElement;
    expect(scratchOption).toBeTruthy();
    expect(scratchOption.textContent).toContain('临时工作区');
    expect(scratchOption.textContent).toContain('1 篇文档');

    // Footer secondary action "+ 外部文档…" closes popover and opens external file picker
    const openExternalBtn = within(switcherDialog).getByRole('button', {
      name: '打开外部文档',
    });
    fireEvent.click(openExternalBtn);
    expect(openScratchFilesFromPickerMock).toHaveBeenCalledTimes(1);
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
    expect(openScratchFilesFromPickerMock).toHaveBeenCalledTimes(2);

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
    expect(openScratchFilesFromPickerMock).toHaveBeenCalledTimes(3);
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
});
