import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DiskChangeEvent,
  TreeNode,
  UndoTransaction,
  VaultSummary,
} from '../types';

vi.mock('../services/bridge', () => ({
  openVault: vi.fn(),
  inspectVaults: vi.fn(),
  listVaultTree: vi.fn(),
  watchVault: vi.fn(),
  readDocument: vi.fn(),
  statVaultFile: vi.fn(),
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
  isTauriRuntime: vi.fn(),
  registerExternalFiles: vi.fn(),
  unregisterExternalFile: vi.fn(),
  watchExternalFiles: vi.fn(),
  takePendingOpenedFiles: vi.fn(),
  writeLooseAsset: vi.fn(),
  listVaultAssets: vi.fn(),
  deleteEmptyVaultDir: vi.fn(),
}));

vi.mock('../utils/clipboard', () => ({
  copyTextToClipboard: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
}));

import { open as openDialog } from '@tauri-apps/plugin-dialog';

import * as bridge from '../services/bridge';
import { copyTextToClipboard } from '../utils/clipboard';
import {
  clampPanelOpacity,
  clearLocalTreeMutationsForTest,
  flushPrefsForTest,
  getTabEditorViewState,
  MAX_LOADED_CLEAN_BACKGROUND_TABS,
  MAX_UNDO_STACK_SIZE,
  normalizeTabOrder,
  PANEL_OPACITY_DEFAULT,
  PANEL_OPACITY_MAX,
  PANEL_OPACITY_MIN,
  registerBeforeEntryRenameHook,
  registerBeforeVaultLeaveGuard,
  registerBeforeVaultSwitchHook,
  registerEntryPathChangedHook,
  setTabEditorViewState,
  syncDirtyTabMeta,
  useVaultStore,
} from './vaultStore';
import { useAgentStore } from './agentStore';

const VAULT_ROOT = '/test-vault';
const FILE_A = `${VAULT_ROOT}/a.md`;
const FILE_B = `${VAULT_ROOT}/b.md`;
const FILE_C = `${VAULT_ROOT}/c.md`;
const FOLDER_NOTES = `${VAULT_ROOT}/notes`;
const FILE_NESTED = `${FOLDER_NOTES}/nested.md`;

interface MockDiskFile {
  content: string;
  sha256: string;
}

let diskFiles: Map<string, MockDiskFile>;
let mockTree: TreeNode[];
let shaCounter = 0;

function nextSha(tag = 'sha'): string {
  shaCounter += 1;
  return `${tag}-${shaCounter}`;
}

function makeDefaultTree(): TreeNode[] {
  return [
    { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
    { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
    { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
    {
      name: 'notes',
      path: FOLDER_NOTES,
      isDir: true,
      children: [
        {
          name: 'nested.md',
          path: FILE_NESTED,
          isDir: false,
          isMarkdown: true,
        },
      ],
    },
  ];
}

function resetStore(): void {
  clearLocalTreeMutationsForTest();
  useVaultStore.setState({
    vaultPath: VAULT_ROOT,
    vaultName: 'test-vault',
    isIcloudDrive: false,
    gitStatus: null,
    recentPaths: [VAULT_ROOT],
    pinnedVaults: [],
    vaultSessions: {},
    vaultSummaries: {},
    vaultSyncConfigs: {},
    fileViewModes: {},
    scratchFiles: [],
    scratchFileEntries: {},
    sidebarWorkspaceMode: 'vault',
    isVaultSwitcherOpen: false,
    isSwitchingVault: false,
    tree: mockTree,
    openTabs: [],
    pinnedTabs: [],
    tabDocs: {},
    dirtyTabPaths: [],
    hasAnyDirtyTab: false,
    activePath: null,
    content: '',
    savedContent: '',
    lastDiskContent: '',
    sha256: '',
    isDirty: false,
    externalConflict: null,
    undoStack: [],
    redoStack: [],
    pageWidth: 'standard',
    viewMode: 'read',
    leftSidebarOpen: true,
    treeSortOrder: 'name-asc',
    navHistory: [],
    navIndex: -1,
    focusMode: false,
    preFocusLeftSidebarOpen: null,
    pendingScrollTarget: null,
    inPageFind: {
      open: false,
      showReplace: false,
      seedQuery: '',
      openSeq: 0,
    },
    statusMessage: null,
    statusMessageSeq: 0,
  });
}

function ensureLocalStorage(): Storage {
  const existing = (globalThis as { localStorage?: Partial<Storage> }).localStorage;
  if (
    existing &&
    typeof existing.getItem === 'function' &&
    typeof existing.setItem === 'function' &&
    typeof existing.removeItem === 'function' &&
    typeof existing.clear === 'function'
  ) {
    return existing as Storage;
  }
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
  Object.defineProperty(window, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

describe('vaultStore multi-tab state', () => {
  beforeEach(() => {
    ensureLocalStorage();
    flushPrefsForTest();
    ensureLocalStorage().clear();
    vi.clearAllMocks();
    shaCounter = 0;

    diskFiles = new Map<string, MockDiskFile>([
      [FILE_A, { content: '# A\nHello A', sha256: nextSha('a') }],
      [FILE_B, { content: '# B\nHello B', sha256: nextSha('b') }],
      [FILE_C, { content: '# C\nHello C', sha256: nextSha('c') }],
      [FILE_NESTED, { content: '# Nested\nBody', sha256: nextSha('nested') }],
    ]);
    mockTree = makeDefaultTree();

    vi.mocked(bridge.openVault).mockImplementation(async (path: string) => ({
      rootPath: path,
      name: path.split('/').pop() || 'vault',
      isIcloudDrive: false,
    }));
    vi.mocked(bridge.inspectVaults).mockImplementation(async (paths: string[]) =>
      paths.map((p): VaultSummary => ({
        path: p,
        rootPath: p,
        name: p.split('/').filter(Boolean).pop() || p,
        exists: true,
        isIcloudDrive: p.includes('com~apple~CloudDocs'),
        gitStatus: null,
      }))
    );
    vi.mocked(bridge.listVaultTree).mockImplementation(async () => mockTree);
    vi.mocked(bridge.watchVault).mockResolvedValue(() => {});
    vi.mocked(bridge.gitStatus).mockResolvedValue({
      isRepo: false,
      branch: '',
      dirtyCount: 0,
      ahead: 0,
      behind: 0,
    });
    vi.mocked(bridge.gitSync).mockResolvedValue({
      committed: false,
      pulled: false,
      pushed: false,
      summary: 'ok',
    });
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => {
      const entry = diskFiles.get(path);
      if (!entry) {
        throw new Error(`Not found: ${path}`);
      }
      return { path, content: entry.content, sha256: entry.sha256 };
    });
    vi.mocked(bridge.writeDocumentAtomic).mockImplementation(
      async (path: string, content: string) => {
        const sha256 = nextSha('written');
        diskFiles.set(path, { content, sha256 });
        return { path, sha256 };
      }
    );
    vi.mocked(bridge.patchDocumentBytes).mockImplementation(async (patch) => {
      const sha256 = nextSha('patched');
      const existing = diskFiles.get(patch.filePath)?.content ?? '';
      diskFiles.set(patch.filePath, {
        content: existing.replace(patch.expectedOldUtf8, patch.newUtf8),
        sha256,
      });
      return { path: patch.filePath, sha256 };
    });
    vi.mocked(bridge.renameVaultEntry).mockImplementation(
      async (_fromPath: string, toPath: string) => toPath
    );
    vi.mocked(bridge.deleteVaultEntry).mockResolvedValue(undefined);
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(false);
    vi.mocked(bridge.registerExternalFiles).mockImplementation(
      async (paths: string[]) =>
        paths
          .filter((p) => /\.(md|markdown|mdx)$/i.test(p))
          .map((p) => {
            const idx = p.lastIndexOf('/');
            return {
              path: p,
              name: idx >= 0 ? p.slice(idx + 1) : p,
              parentDir: idx > 0 ? p.slice(0, idx) : '/',
              sizeBytes: (diskFiles.get(p)?.content ?? '').length,
              modifiedMs: 1000,
            };
          })
    );
    vi.mocked(bridge.unregisterExternalFile).mockResolvedValue(undefined);
    vi.mocked(bridge.watchExternalFiles).mockResolvedValue(undefined);
    vi.mocked(bridge.takePendingOpenedFiles).mockResolvedValue([]);
    vi.mocked(bridge.writeLooseAsset).mockResolvedValue('/loose-assets/file.png');
    vi.mocked(bridge.listVaultAssets).mockResolvedValue([]);

    resetStore();
  });

  it('normalizeTabOrder groups pinned tabs first, preserves relative order, and deduplicates', () => {
    expect(
      normalizeTabOrder([FILE_A, FILE_B, FILE_C, FILE_B], [FILE_C, FILE_A])
    ).toEqual([FILE_A, FILE_C, FILE_B]);
    expect(normalizeTabOrder([FILE_A, '', FILE_B], ['missing.md'])).toEqual([
      FILE_A,
      FILE_B,
    ]);
  });

  it('opens multiple tabs and keeps top-level state synchronized with tabDocs[activePath]', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([FILE_A, FILE_B, FILE_C]);
    expect(state.activePath).toBe(FILE_C);
    expect(state.content).toBe('# C\nHello C');
    expect(state.tabDocs[FILE_A]?.loaded).toBe(true);
    expect(state.tabDocs[FILE_B]?.loaded).toBe(true);
    expect(state.tabDocs[FILE_C]?.loaded).toBe(true);
    expect(state.tabDocs[FILE_C]?.content).toBe(state.content);
    expect(state.tabDocs[FILE_C]?.sha256).toBe(state.sha256);
    expect(bridge.readDocument).toHaveBeenCalledTimes(3);
  });

  it('instantly switches between loaded tabs without auto-saving, preserving dirty content and undoStack', async () => {
    await useVaultStore.getState().selectFile(FILE_A);

    const txA: UndoTransaction = {
      id: 'tx-a-1',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# A',
      newUtf8: '# A edited',
      beforeContent: '# A\nHello A',
      afterContent: '# A edited\nHello A',
      timestamp: 1000,
      label: 'Edit A',
    };
    useVaultStore.setState({ undoStack: [txA] });
    useVaultStore.getState().updateContentFromEditor('# A\nUnsaved draft in A');

    expect(useVaultStore.getState().isDirty).toBe(true);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.isDirty).toBe(true);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.content).toBe(
      '# A\nUnsaved draft in A'
    );

    // Open B (must snapshot A without calling writeDocumentAtomic)
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().isDirty).toBe(false);
    expect(useVaultStore.getState().undoStack).toEqual([]);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.content).toBe(
      '# A\nUnsaved draft in A'
    );
    expect(useVaultStore.getState().tabDocs[FILE_A]?.undoStack).toEqual([txA]);

    // Edit B locally as well
    useVaultStore.getState().updateContentFromEditor('# B\nUnsaved draft in B');

    vi.mocked(bridge.readDocument).mockClear();

    // Instant switch back to A: zero disk reads, zero auto-saves
    await useVaultStore.getState().selectFile(FILE_A);
    expect(bridge.readDocument).not.toHaveBeenCalled();
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();

    const stateA = useVaultStore.getState();
    expect(stateA.activePath).toBe(FILE_A);
    expect(stateA.content).toBe('# A\nUnsaved draft in A');
    expect(stateA.isDirty).toBe(true);
    expect(stateA.undoStack).toEqual([txA]);
    expect(stateA.tabDocs[FILE_B]?.content).toBe('# B\nUnsaved draft in B');
    expect(stateA.tabDocs[FILE_B]?.isDirty).toBe(true);
  });

  it('selectFile(activePath) preserves dirty content, undoStack, and redoStack without reloading from disk', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    const txA: UndoTransaction = {
      id: 'tx-active-reclick',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# A',
      newUtf8: '# A local',
      beforeContent: '# A\nHello A',
      afterContent: '# A local\nHello A',
      timestamp: 1000,
      label: 'Edit A',
    };
    const redoTxA: UndoTransaction = {
      ...txA,
      id: 'tx-active-redo',
      label: 'Redo A',
    };
    useVaultStore.getState().updateContentFromEditor('# A\nLocal change');
    useVaultStore.setState({
      undoStack: [txA],
      redoStack: [redoTxA],
      statusMessage: 'Previous notice',
    });
    expect(useVaultStore.getState().isDirty).toBe(true);

    diskFiles.set(FILE_A, {
      content: '# A\nDifferent on disk',
      sha256: nextSha('reverted'),
    });
    vi.mocked(bridge.readDocument).mockClear();

    await useVaultStore.getState().selectFile(FILE_A);

    expect(bridge.readDocument).not.toHaveBeenCalled();
    const state = useVaultStore.getState();
    expect(state.content).toBe('# A\nLocal change');
    expect(state.isDirty).toBe(true);
    expect(state.undoStack).toEqual([txA]);
    expect(state.redoStack).toEqual([redoTxA]);
    expect(state.statusMessage).toBeNull();
    expect(state.tabDocs[FILE_A]?.content).toBe('# A\nLocal change');
    expect(state.tabDocs[FILE_A]?.isDirty).toBe(true);
  });

  it('selectFile reads from disk when activePath is null even if tabDocs already has loaded: true (openProbe contract)', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.setState({ activePath: null, content: '' });
    vi.mocked(bridge.readDocument).mockClear();

    await useVaultStore.getState().selectFile(FILE_A);
    expect(bridge.readDocument).toHaveBeenCalledTimes(1);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().content).toBe('# A\nHello A');
  });

  it('togglePinTab moves pinned tabs to front in relative order and unpins cleanly', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    useVaultStore.getState().togglePinTab(FILE_C);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_C]);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_C, FILE_A, FILE_B]);

    useVaultStore.getState().togglePinTab(FILE_B);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_C, FILE_B]);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_C, FILE_B, FILE_A]);

    // Unpin C
    useVaultStore.getState().togglePinTab(FILE_C);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B]);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_B, FILE_C, FILE_A]);

    // No-op on unopened tab
    useVaultStore.getState().togglePinTab(FILE_NESTED);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B]);
  });

  it('closeTab auto-saves dirty tabs, aborts on save error, selects adjacent neighbor, and clears when last closes', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    // Make A dirty in background, switch to B and make B dirty
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nDirty A');
    await useVaultStore.getState().selectFile(FILE_B);
    useVaultStore.getState().updateContentFromEditor('# B\nDirty B');

    // Simulate save failure on B -> abort closing
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('disk full')
    );
    await useVaultStore.getState().closeTab(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B, FILE_C]);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().statusMessage).toContain('disk full');

    // Now allow save to succeed -> B auto-saves and closes; neighbor C (same index 1) activates
    await useVaultStore.getState().closeTab(FILE_B);
    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      FILE_B,
      '# B\nDirty B',
      expect.any(String)
    );
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_C]);
    expect(useVaultStore.getState().activePath).toBe(FILE_C);

    // Close active last tab C -> previous neighbor A activates with its dirty buffer intact
    vi.mocked(bridge.readDocument).mockClear();
    await useVaultStore.getState().closeTab(FILE_C);
    expect(bridge.readDocument).not.toHaveBeenCalled();
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A]);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().content).toBe('# A\nDirty A');
    expect(useVaultStore.getState().isDirty).toBe(true);

    // Close final tab A -> auto-saves dirty A and clears activePath to null
    await useVaultStore.getState().closeTab(FILE_A);
    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      FILE_A,
      '# A\nDirty A',
      expect.any(String)
    );
    expect(useVaultStore.getState().openTabs).toEqual([]);
    expect(useVaultStore.getState().activePath).toBeNull();
    expect(useVaultStore.getState().content).toBe('');
    expect(useVaultStore.getState().isDirty).toBe(false);
  });

  it('closeUnpinnedTabs preserves pinned tabs, auto-saves dirty unpinned tabs, and activates last remaining pinned tab', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    useVaultStore.getState().togglePinTab(FILE_A);
    // Active is C (unpinned); make C dirty
    useVaultStore.getState().updateContentFromEditor('# C\nDirty C');

    await useVaultStore.getState().closeUnpinnedTabs();

    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      FILE_C,
      '# C\nDirty C',
      expect.any(String)
    );
    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([FILE_A]);
    expect(state.pinnedTabs).toEqual([FILE_A]);
    expect(state.activePath).toBe(FILE_A);
    expect(state.tabDocs[FILE_B]).toBeUndefined();
    expect(state.tabDocs[FILE_C]).toBeUndefined();
  });

  it('closeOtherTabs keeps keepPath and pinned tabs, activating keepPath when active was closed', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    useVaultStore.getState().togglePinTab(FILE_A);
    // Active is C; close others keeping B
    await useVaultStore.getState().closeOtherTabs(FILE_B);

    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([FILE_A, FILE_B]);
    expect(state.pinnedTabs).toEqual([FILE_A]);
    expect(state.activePath).toBe(FILE_B);
  });

  it('activateTabByIndex and cycleTab navigate openTabs with wrapping and Cmd+9 last-tab behavior', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    await useVaultStore.getState().cycleTab(1);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);

    await useVaultStore.getState().cycleTab(-1);
    expect(useVaultStore.getState().activePath).toBe(FILE_C);

    await useVaultStore.getState().activateTabByIndex(1);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);

    // >9 tabs: index 8 activates the last tab
    const extraPaths: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const p = `${VAULT_ROOT}/extra-${i}.md`;
      extraPaths.push(p);
      diskFiles.set(p, { content: `# Extra ${i}`, sha256: nextSha(`e${i}`) });
      await useVaultStore.getState().selectFile(p, { newTab: true });
    }
    expect(useVaultStore.getState().openTabs.length).toBe(11);
    await useVaultStore.getState().activateTabByIndex(0);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    await useVaultStore.getState().activateTabByIndex(8);
    expect(useVaultStore.getState().activePath).toBe(
      extraPaths[extraPaths.length - 1]
    );
  });

  it('renameEntry remaps background tabs, pinnedTabs, tabDocs, and undoStack filePaths (including folder rename)', async () => {
    await useVaultStore.getState().selectFile(FILE_NESTED);
    const txNested: UndoTransaction = {
      id: 'tx-nested',
      filePath: FILE_NESTED,
      startByte: 0,
      oldUtf8: '# Nested',
      newUtf8: '# Nested v2',
      beforeContent: '# Nested\nBody',
      afterContent: '# Nested v2\nBody',
      timestamp: 2000,
      label: 'Edit nested',
    };
    useVaultStore.setState({ undoStack: [txNested] });
    useVaultStore.getState().togglePinTab(FILE_NESTED);

    // Switch to A so nested is in background
    await useVaultStore.getState().selectFile(FILE_A);

    const renamedFolder = `${VAULT_ROOT}/archive`;
    const renamedNested = `${renamedFolder}/nested.md`;
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      {
        name: 'archive',
        path: renamedFolder,
        isDir: true,
        children: [
          {
            name: 'nested.md',
            path: renamedNested,
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    await useVaultStore.getState().renameEntry(FOLDER_NOTES, renamedFolder);

    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([renamedNested, FILE_A]);
    expect(state.pinnedTabs).toEqual([renamedNested]);
    expect(state.tabDocs[FILE_NESTED]).toBeUndefined();
    expect(state.tabDocs[renamedNested]?.path).toBe(renamedNested);
    expect(state.tabDocs[renamedNested]?.undoStack[0]?.filePath).toBe(
      renamedNested
    );
  });

  it('deleteEntry prunes background and active tabs, switching to nearest remaining tab or first markdown file', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_NESTED, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_B);

    // Delete background folder -> prunes FILE_NESTED without disturbing active FILE_B
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
    ];
    await useVaultStore.getState().deleteEntry(FOLDER_NOTES);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B]);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().tabDocs[FILE_NESTED]).toBeUndefined();

    // Delete active FILE_B -> switches to nearest remaining tab FILE_A
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
    ];
    await useVaultStore.getState().deleteEntry(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A]);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);

    // Delete last remaining open tab FILE_A -> falls back to findFirstMarkdownFile (FILE_C)
    mockTree = [{ name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true }];
    await useVaultStore.getState().deleteEntry(FILE_A);
    expect(useVaultStore.getState().activePath).toBe(FILE_C);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_C]);
  });

  it('handleExternalFileChange marks clean background tab stale, sets externalConflict on dirty background tab, and prunes deleted clean background tab', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    // Make B dirty
    useVaultStore.getState().updateContentFromEditor('# B\nLocal unsaved B');
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });
    // Active is C; background tabs are A (clean) and B (dirty)

    // Modify A and B on disk
    diskFiles.set(FILE_A, {
      content: '# A\nUpdated externally',
      sha256: nextSha('a-ext'),
    });
    diskFiles.set(FILE_B, {
      content: '# B\nConflicting disk B',
      sha256: nextSha('b-ext'),
    });

    const events: DiskChangeEvent[] = [
      { kind: 'modified', path: FILE_A },
      { kind: 'modified', path: FILE_B },
    ];
    await useVaultStore.getState().handleExternalFileChange(events);

    const state = useVaultStore.getState();
    // Clean background tab A marked unloaded for lazy reload
    expect(state.tabDocs[FILE_A]?.loaded).toBe(false);
    // Dirty background tab B receives externalConflict immediately
    expect(state.tabDocs[FILE_B]?.externalConflict).toEqual({
      diskContent: '# B\nConflicting disk B',
    });
    expect(state.tabDocs[FILE_B]?.lastDiskContent).toBe(
      '# B\nConflicting disk B'
    );

    // Switching to B surfaces the conflict banner immediately without overwriting local draft
    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().content).toBe('# B\nLocal unsaved B');
    expect(useVaultStore.getState().externalConflict).toEqual({
      diskContent: '# B\nConflicting disk B',
    });

    // Switching to stale clean tab A reloads fresh content from disk
    await useVaultStore.getState().selectFile(FILE_A);
    expect(useVaultStore.getState().content).toBe('# A\nUpdated externally');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.loaded).toBe(true);

    // Deleting clean background tab C removes it from openTabs and tabDocs
    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'deleted', path: FILE_C }]);
    expect(useVaultStore.getState().openTabs).not.toContain(FILE_C);
    expect(useVaultStore.getState().tabDocs[FILE_C]).toBeUndefined();
  });

  it('handleExternalFileChange skips listVaultTree for pure modified events on paths already in tree', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    vi.mocked(bridge.listVaultTree).mockClear();

    diskFiles.set(FILE_A, {
      content: '# A\nModified on disk',
      sha256: nextSha('a-mod'),
    });

    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'modified', path: FILE_A }]);

    expect(bridge.listVaultTree).not.toHaveBeenCalled();
    expect(useVaultStore.getState().content).toBe('# A\nModified on disk');
  });

  it('handleExternalFileChange calls listVaultTree for created events', async () => {
    const newFile = `${VAULT_ROOT}/created.md`;
    const updatedTree: TreeNode[] = [
      ...mockTree,
      { name: 'created.md', path: newFile, isDir: false, isMarkdown: true },
    ];
    mockTree = updatedTree;
    vi.mocked(bridge.listVaultTree).mockClear();

    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'created', path: newFile }]);

    expect(bridge.listVaultTree).toHaveBeenCalledTimes(1);
    expect(bridge.listVaultTree).toHaveBeenCalledWith(VAULT_ROOT);
    expect(useVaultStore.getState().tree).toEqual(updatedTree);
  });

  it('handleExternalFileChange coalesces concurrent tree refreshes into at most one follow-up refresh', async () => {
    const file1 = `${VAULT_ROOT}/new-1.md`;
    const file2 = `${VAULT_ROOT}/new-2.md`;
    const file3 = `${VAULT_ROOT}/new-3.md`;
    const resolvers: Array<(tree: TreeNode[]) => void> = [];
    vi.mocked(bridge.listVaultTree).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    vi.mocked(bridge.listVaultTree).mockClear();

    const p1 = useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'created', path: file1 }]);
    const p2 = useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'created', path: file2 }]);
    const p3 = useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'created', path: file3 }]);

    expect(bridge.listVaultTree).toHaveBeenCalledTimes(1);
    expect(resolvers).toHaveLength(1);

    resolvers[0]([
      ...mockTree,
      { name: 'new-1.md', path: file1, isDir: false, isMarkdown: true },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(bridge.listVaultTree).toHaveBeenCalledTimes(2);
    expect(resolvers).toHaveLength(2);

    const finalTree: TreeNode[] = [
      ...mockTree,
      { name: 'new-1.md', path: file1, isDir: false, isMarkdown: true },
      { name: 'new-2.md', path: file2, isDir: false, isMarkdown: true },
      { name: 'new-3.md', path: file3, isDir: false, isMarkdown: true },
    ];
    resolvers[1](finalTree);
    await Promise.all([p1, p2, p3]);

    expect(bridge.listVaultTree).toHaveBeenCalledTimes(2);
    expect(useVaultStore.getState().tree).toEqual(finalTree);
  });

  it('debounces savePrefs writes and flushes latest state via timer or flushPrefsForTest', () => {
    useVaultStore.setState({
      sidebarWidth: 268,
      colorMode: 'light',
    });
    vi.useFakeTimers();
    try {
      useVaultStore.getState().setSidebarWidth(240);
      useVaultStore.getState().setSidebarWidth(280);

      expect(window.localStorage.getItem('beread.prefs.v1')).toBeNull();

      vi.advanceTimersByTime(150);

      const persisted = JSON.parse(
        window.localStorage.getItem('beread.prefs.v1') ?? '{}'
      ) as { sidebarWidth?: number };
      expect(persisted.sidebarWidth).toBe(280);

      useVaultStore.getState().setColorMode('dark');
      const beforeFlush = JSON.parse(
        window.localStorage.getItem('beread.prefs.v1') ?? '{}'
      ) as { colorMode?: string };
      expect(beforeFlush.colorMode).not.toBe('dark');

      flushPrefsForTest();
      const afterFlush = JSON.parse(
        window.localStorage.getItem('beread.prefs.v1') ?? '{}'
      ) as { colorMode?: string };
      expect(afterFlush.colorMode).toBe('dark');
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports 0-100% panelOpacity range, persists 0 cleanly, and ignores legacy themePreset on load', async () => {
    expect(PANEL_OPACITY_MIN).toBe(0);
    expect(PANEL_OPACITY_MAX).toBe(1);
    expect(clampPanelOpacity(0)).toBe(0);
    expect(clampPanelOpacity(1)).toBe(1);
    expect(clampPanelOpacity(-0.25)).toBe(0);
    expect(clampPanelOpacity(1.5)).toBe(1);
    expect(clampPanelOpacity(Number.NaN)).toBe(PANEL_OPACITY_DEFAULT);

    useVaultStore.setState({ panelOpacity: PANEL_OPACITY_DEFAULT });
    useVaultStore.getState().setPanelOpacity(0);
    expect(useVaultStore.getState().panelOpacity).toBe(0);

    flushPrefsForTest();
    const persistedZero = JSON.parse(
      window.localStorage.getItem('beread.prefs.v1') ?? '{}'
    ) as { panelOpacity?: number };
    expect(persistedZero.panelOpacity).toBe(0);

    useVaultStore.setState({
      colorMode: 'light',
      panelOpacity: PANEL_OPACITY_DEFAULT,
    });
    window.localStorage.setItem(
      'beread.prefs.v1',
      JSON.stringify({
        vaultPath: VAULT_ROOT,
        themePreset: 'notion',
        colorMode: 'dark',
        panelOpacity: 0,
      })
    );

    await useVaultStore.getState().initVault();

    const loaded = useVaultStore.getState();
    expect(loaded.colorMode).toBe('dark');
    expect(loaded.panelOpacity).toBe(0);
    expect('themePreset' in loaded).toBe(false);

    flushPrefsForTest();
    const afterLoad = JSON.parse(
      window.localStorage.getItem('beread.prefs.v1') ?? '{}'
    ) as Record<string, unknown>;
    expect(afterLoad.themePreset).toBeUndefined();
    expect(afterLoad.panelOpacity).toBe(0);
  });

  it('syncGit marks clean background tabs unloaded while preserving dirty background tabs', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().updateContentFromEditor('# B\nDirty B');
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    await useVaultStore.getState().syncGit();

    const state = useVaultStore.getState();
    expect(state.tabDocs[FILE_A]?.loaded).toBe(false);
    expect(state.tabDocs[FILE_B]?.loaded).toBe(true);
    expect(state.tabDocs[FILE_B]?.isDirty).toBe(true);
    expect(state.tabDocs[FILE_C]?.loaded).toBe(true);
  });

  it('initVault restores valid openTabs/pinnedTabs lazily for same vault and resets when switching vaults', async () => {
    const stalePath = `${VAULT_ROOT}/deleted.md`;
    window.localStorage.setItem(
      'beread.prefs.v1',
      JSON.stringify({
        vaultPath: VAULT_ROOT,
        activePath: FILE_B,
        openTabs: [FILE_A, stalePath, FILE_B, FILE_A],
        pinnedTabs: [FILE_A, stalePath],
      })
    );

    await useVaultStore.getState().initVault(VAULT_ROOT);

    const restored = useVaultStore.getState();
    expect(restored.openTabs).toEqual([FILE_A, FILE_B]);
    expect(restored.pinnedTabs).toEqual([FILE_A]);
    expect(restored.activePath).toBe(FILE_B);
    expect(restored.tabDocs[FILE_B]?.loaded).toBe(true);
    expect(restored.tabDocs[FILE_A]?.loaded).toBe(false);

    // Switching to another vault resets openTabs/pinnedTabs/tabDocs
    const otherVault = '/other-vault';
    const otherFile = `${otherVault}/readme.md`;
    diskFiles.set(otherFile, {
      content: '# Other',
      sha256: nextSha('other'),
    });
    mockTree = [
      { name: 'readme.md', path: otherFile, isDir: false, isMarkdown: true },
    ];

    await useVaultStore.getState().initVault(otherVault);

    const switched = useVaultStore.getState();
    expect(switched.vaultPath).toBe(otherVault);
    expect(switched.openTabs).toEqual([otherFile]);
    expect(switched.pinnedTabs).toEqual([]);
    expect(Object.keys(switched.tabDocs)).toEqual([otherFile]);
    expect(switched.activePath).toBe(otherFile);
  });

  it('closeTab flushes edits made while close-triggered save is in flight', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nFirst draft');

    let firstWrite = true;
    vi.mocked(bridge.writeDocumentAtomic).mockImplementation(
      async (path: string, content: string) => {
        if (firstWrite) {
          firstWrite = false;
          // Simulate user typing newer text while first close save is in flight
          useVaultStore.getState().updateContentFromEditor('# A\nNewer draft');
        }
        const sha256 = nextSha('w');
        diskFiles.set(path, { content, sha256 });
        return { path, sha256 };
      }
    );

    await useVaultStore.getState().closeTab(FILE_A);

    expect(diskFiles.get(FILE_A)?.content).toBe('# A\nNewer draft');
    expect(useVaultStore.getState().openTabs).toEqual([]);
  });

  it('undo/redo applies completion to originating tab if user switched tabs mid-write', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_A);

    const tx: UndoTransaction = {
      id: 'tx-race',
      label: 'Edit A',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# A\nHello A',
      newUtf8: '# A\nEdited A',
      beforeContent: '# A\nHello A',
      afterContent: '# A\nEdited A',
      timestamp: Date.now(),
    };
    useVaultStore.setState((s) => ({
      content: '# A\nEdited A',
      savedContent: '# A\nEdited A',
      undoStack: [tx],
      tabDocs: {
        ...s.tabDocs,
        [FILE_A]: {
          ...s.tabDocs[FILE_A],
          content: '# A\nEdited A',
          savedContent: '# A\nEdited A',
          undoStack: [tx],
        },
      },
    }));

    vi.mocked(bridge.writeDocumentAtomic).mockImplementationOnce(
      async (path: string, content: string) => {
        // User switches to tab B while undo write for A is in flight
        await useVaultStore.getState().selectFile(FILE_B);
        const sha256 = nextSha('undo');
        diskFiles.set(path, { content, sha256 });
        return { path, sha256 };
      }
    );

    await useVaultStore.getState().undo();

    const state = useVaultStore.getState();
    expect(state.activePath).toBe(FILE_B);
    expect(state.content).toBe('# B\nHello B');
    expect(state.tabDocs[FILE_A]?.content).toBe('# A\nHello A');
    expect(state.tabDocs[FILE_A]?.redoStack).toHaveLength(1);
  });

  it('initVault saves dirty background tabs before switching vaults and aborts on save error', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nUnsaved BG');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });

    const otherVault = '/other-vault-2';
    const otherFile = `${otherVault}/readme.md`;
    diskFiles.set(otherFile, { content: '# Other 2', sha256: nextSha('o2') });

    // Failure aborts vault switch and preserves tabs
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(new Error('disk full'));
    await useVaultStore.getState().initVault(otherVault);
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.content).toBe('# A\nUnsaved BG');

    // Succeeding flush writes dirty background tab before switching
    mockTree = [{ name: 'readme.md', path: otherFile, isDir: false, isMarkdown: true }];
    await useVaultStore.getState().initVault(otherVault);
    expect(diskFiles.get(FILE_A)?.content).toBe('# A\nUnsaved BG');
    expect(useVaultStore.getState().vaultPath).toBe(otherVault);
  });

  it('closeUnpinnedTabs activates surviving failed tab when no pinned tabs exist', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nDirty A');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });

    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(new Error('permission denied'));

    await useVaultStore.getState().closeUnpinnedTabs();

    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([FILE_A]);
    expect(state.activePath).toBe(FILE_A);
    expect(state.content).toBe('# A\nDirty A');
    expect(state.isDirty).toBe(true);
  });

  it('caps undoStack and redoStack at MAX_UNDO_STACK_SIZE (100) by dropping oldest entries', async () => {
    diskFiles.set(FILE_A, { content: 'v000\nbody', sha256: nextSha('u0') });
    await useVaultStore.getState().selectFile(FILE_A);

    for (let i = 1; i <= MAX_UNDO_STACK_SIZE + 5; i += 1) {
      const oldText = `v${String(i - 1).padStart(3, '0')}`;
      const newText = `v${String(i).padStart(3, '0')}`;
      await useVaultStore.getState().applyBlockPatch({
        startByte: 0,
        endByte: 4,
        oldText,
        newText,
        label: `step-${i}`,
      });
    }

    const afterEdits = useVaultStore.getState();
    expect(afterEdits.undoStack).toHaveLength(MAX_UNDO_STACK_SIZE);
    expect(afterEdits.undoStack[0]?.label).toBe('step-6');
    expect(afterEdits.undoStack[MAX_UNDO_STACK_SIZE - 1]?.label).toBe(
      `step-${MAX_UNDO_STACK_SIZE + 5}`
    );
    expect(afterEdits.tabDocs[FILE_A]?.undoStack).toHaveLength(
      MAX_UNDO_STACK_SIZE
    );
    expect(afterEdits.tabDocs[FILE_A]?.undoStack[0]?.label).toBe('step-6');

    // Seed redoStack at cap and undo once -> oldest redo entry dropped, stays at 100
    const seededRedo: UndoTransaction[] = Array.from(
      { length: MAX_UNDO_STACK_SIZE },
      (_, idx) => ({
        id: `redo-seed-${idx + 1}`,
        label: `redo-${idx + 1}`,
        filePath: FILE_A,
        startByte: 0,
        oldUtf8: 'v000',
        newUtf8: 'v001',
        beforeContent: 'v000\nbody',
        afterContent: 'v001\nbody',
        timestamp: idx + 1,
      })
    );
    useVaultStore.setState((s) => ({
      redoStack: seededRedo,
      tabDocs: {
        ...s.tabDocs,
        [FILE_A]: {
          ...s.tabDocs[FILE_A],
          redoStack: seededRedo,
        },
      },
    }));

    await useVaultStore.getState().undo();
    const afterUndo = useVaultStore.getState();
    expect(afterUndo.redoStack).toHaveLength(MAX_UNDO_STACK_SIZE);
    expect(afterUndo.redoStack[0]?.label).toBe('redo-2');
    expect(afterUndo.redoStack[MAX_UNDO_STACK_SIZE - 1]?.label).toBe(
      `step-${MAX_UNDO_STACK_SIZE + 5}`
    );
    expect(afterUndo.tabDocs[FILE_A]?.redoStack).toHaveLength(
      MAX_UNDO_STACK_SIZE
    );
  });

  it('cold selectFile merges previous tab snapshot into a single notification and preserves snapshot on read failure', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    const txA: UndoTransaction = {
      id: 'tx-cold-a',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# A',
      newUtf8: '# A edited',
      beforeContent: '# A\nHello A',
      afterContent: '# A edited\nHello A',
      timestamp: 1000,
      label: 'Edit A',
    };
    useVaultStore.setState({ undoStack: [txA] });

    let notifications = 0;
    const unsubscribe = useVaultStore.subscribe(() => {
      notifications += 1;
    });

    try {
      await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
      expect(notifications).toBe(1);
      expect(useVaultStore.getState().activePath).toBe(FILE_B);
      expect(useVaultStore.getState().tabDocs[FILE_A]?.undoStack).toEqual([txA]);

      const txB: UndoTransaction = {
        ...txA,
        id: 'tx-cold-b',
        filePath: FILE_B,
        label: 'Edit B',
      };
      useVaultStore.setState({ undoStack: [txB] });
      notifications = 0;

      await useVaultStore.getState().selectFile(`${VAULT_ROOT}/missing.md`);
      expect(notifications).toBe(1);
      expect(useVaultStore.getState().activePath).toBe(FILE_B);
      expect(useVaultStore.getState().statusMessage).toContain('Cannot open file');
      expect(useVaultStore.getState().tabDocs[FILE_B]?.undoStack).toEqual([txB]);
    } finally {
      unsubscribe();
    }
  });

  it('handleExternalFileChange reads multiple dirty background tabs in parallel and preserves conflict updates', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nLocal dirty A');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().updateContentFromEditor('# B\nLocal dirty B');
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    const readOrder: string[] = [];
    let resolveA!: (doc: { path: string; content: string; sha256: string }) => void;
    let resolveB!: (doc: { path: string; content: string; sha256: string }) => void;
    vi.mocked(bridge.readDocument).mockImplementation((p: string) => {
      readOrder.push(p);
      if (p === FILE_A) {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      if (p === FILE_B) {
        return new Promise((resolve) => {
          resolveB = resolve;
        });
      }
      throw new Error(`Unexpected read: ${p}`);
    });

    const pending = useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_A },
      { kind: 'modified', path: FILE_B },
    ]);
    await Promise.resolve();

    expect(readOrder).toEqual([FILE_A, FILE_B]);

    resolveB({ path: FILE_B, content: '# B\nDisk B', sha256: nextSha('b-par') });
    resolveA({ path: FILE_A, content: '# A\nDisk A', sha256: nextSha('a-par') });
    await pending;

    const state = useVaultStore.getState();
    expect(state.tabDocs[FILE_A]?.externalConflict).toEqual({
      diskContent: '# A\nDisk A',
    });
    expect(state.tabDocs[FILE_B]?.externalConflict).toEqual({
      diskContent: '# B\nDisk B',
    });
  });

  it('replaces the active unpinned tab in-place on plain selectFile and removes replaced clean tabs from tabDocs', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    setTabEditorViewState(FILE_A, {
      scrollTop: 120,
      selectionAnchor: 4,
      selectionHead: 4,
    });
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A]);

    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_B]);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().tabDocs[FILE_A]).toBeUndefined();
    expect(getTabEditorViewState(FILE_A)).toBeUndefined();

    await useVaultStore.getState().selectFile(FILE_C);
    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([FILE_C]);
    expect(state.activePath).toBe(FILE_C);
    expect(state.content).toBe('# C\nHello C');
    expect(state.tabDocs[FILE_A]).toBeUndefined();
    expect(state.tabDocs[FILE_B]).toBeUndefined();
    expect(state.tabDocs[FILE_C]?.loaded).toBe(true);
  });

  it('opens a new unpinned tab when active tab is pinned, and replaces subsequent unpinned active tabs in-place', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().togglePinTab(FILE_A);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_A]);

    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B]);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.loaded).toBe(true);

    await useVaultStore.getState().selectFile(FILE_C);
    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([FILE_A, FILE_C]);
    expect(state.pinnedTabs).toEqual([FILE_A]);
    expect(state.activePath).toBe(FILE_C);
    expect(state.tabDocs[FILE_A]?.loaded).toBe(true);
    expect(state.tabDocs[FILE_B]).toBeUndefined();
    expect(state.tabDocs[FILE_C]?.loaded).toBe(true);
  });

  it('auto-saves dirty unpinned active tab before replacing, aborts on save error, and keeps conflicted tab in a new tab', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nUnsaved draft A');

    // Save failure aborts replacement and preserves dirty FILE_A
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('disk full')
    );
    vi.mocked(bridge.readDocument).mockClear();

    await useVaultStore.getState().selectFile(FILE_B);
    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      FILE_A,
      '# A\nUnsaved draft A',
      expect.any(String)
    );
    expect(bridge.readDocument).not.toHaveBeenCalled();
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A]);
    expect(useVaultStore.getState().isDirty).toBe(true);
    expect(useVaultStore.getState().content).toBe('# A\nUnsaved draft A');
    expect(useVaultStore.getState().statusMessage).toBe(
      '无法自动保存当前文档: disk full'
    );

    // Succeeding auto-save writes FILE_A and replaces it with FILE_B
    vi.mocked(bridge.writeDocumentAtomic).mockClear();
    await useVaultStore.getState().selectFile(FILE_B);
    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      FILE_A,
      '# A\nUnsaved draft A',
      expect.any(String)
    );
    expect(diskFiles.get(FILE_A)?.content).toBe('# A\nUnsaved draft A');
    expect(useVaultStore.getState().openTabs).toEqual([FILE_B]);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().tabDocs[FILE_A]).toBeUndefined();

    // Unpinned tab with externalConflict must not be discarded; falls back to opening in a new tab
    useVaultStore.getState().updateContentFromEditor('# B\nLocal conflicting draft');
    useVaultStore.setState((s) => ({
      externalConflict: { diskContent: '# B\nExternal disk B' },
      tabDocs: {
        ...s.tabDocs,
        [FILE_B]: {
          ...s.tabDocs[FILE_B],
          externalConflict: { diskContent: '# B\nExternal disk B' },
        },
      },
    }));
    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    await useVaultStore.getState().selectFile(FILE_C);
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();
    expect(useVaultStore.getState().openTabs).toEqual([FILE_B, FILE_C]);
    expect(useVaultStore.getState().activePath).toBe(FILE_C);
    expect(useVaultStore.getState().tabDocs[FILE_B]?.externalConflict).toEqual({
      diskContent: '# B\nExternal disk B',
    });
  });

  it('selectFile and openFileAtTarget with newTab: true append a new tab without replacing unpinned active tab', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });

    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B]);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.loaded).toBe(true);

    // Reset to single unpinned FILE_A and test openFileAtTarget with newTab: true
    await useVaultStore.getState().closeTab(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A]);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);

    await useVaultStore.getState().openFileAtTarget(FILE_B, {
      line: 2,
      newTab: true,
    });

    const state = useVaultStore.getState();
    expect(state.openTabs).toEqual([FILE_A, FILE_B]);
    expect(state.activePath).toBe(FILE_B);
    expect(state.pendingScrollTarget).toMatchObject({
      path: FILE_B,
      line: 2,
    });
  });

  it('goBack and goForward step across replaced unpinned files cleanly and roll back navIndex if switching aborts', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B);
    await useVaultStore.getState().selectFile(FILE_C);

    expect(useVaultStore.getState().openTabs).toEqual([FILE_C]);
    expect(useVaultStore.getState().navHistory).toEqual([FILE_A, FILE_B, FILE_C]);
    expect(useVaultStore.getState().navIndex).toBe(2);

    expect(await useVaultStore.getState().goBack()).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_B]);
    expect(useVaultStore.getState().navIndex).toBe(1);

    expect(await useVaultStore.getState().goBack()).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A]);
    expect(useVaultStore.getState().navIndex).toBe(0);

    expect(await useVaultStore.getState().goForward()).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_B]);
    expect(useVaultStore.getState().navIndex).toBe(1);

    // Dirty save failure during goBack rolls back navIndex and returns false
    useVaultStore.getState().updateContentFromEditor('# B\nDirty unsaved B');
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('disk full')
    );

    expect(await useVaultStore.getState().goBack()).toBe(false);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().navIndex).toBe(1);
    expect(useVaultStore.getState().isDirty).toBe(true);

    // Dirty save failure during goForward also rolls back navIndex and returns false
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('disk full')
    );

    expect(await useVaultStore.getState().goForward()).toBe(false);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().navIndex).toBe(1);
    expect(useVaultStore.getState().isDirty).toBe(true);
  });
});

describe('vaultStore multi-vault switching & persistence', () => {
  const VAULT_B = '/vault-b';
  const B_FILE_1 = `${VAULT_B}/one.md`;
  const B_FILE_2 = `${VAULT_B}/two.md`;

  beforeEach(() => {
    ensureLocalStorage();
    flushPrefsForTest();
    ensureLocalStorage().clear();
    vi.clearAllMocks();
    shaCounter = 0;

    diskFiles = new Map<string, MockDiskFile>([
      [FILE_A, { content: '# A\nHello A', sha256: nextSha('a') }],
      [FILE_B, { content: '# B\nHello B', sha256: nextSha('b') }],
      [FILE_C, { content: '# C\nHello C', sha256: nextSha('c') }],
      [FILE_NESTED, { content: '# Nested\nBody', sha256: nextSha('nested') }],
      [B_FILE_1, { content: '# B1\nBody 1', sha256: nextSha('b1') }],
      [B_FILE_2, { content: '# B2\nBody 2', sha256: nextSha('b2') }],
    ]);
    mockTree = makeDefaultTree();

    vi.mocked(bridge.openVault).mockImplementation(async (path: string) => ({
      rootPath: path,
      name: path.split('/').filter(Boolean).pop() || 'vault',
      isIcloudDrive: path.includes('com~apple~CloudDocs'),
    }));
    vi.mocked(bridge.inspectVaults).mockImplementation(async (paths: string[]) =>
      paths.map((p): VaultSummary => ({
        path: p,
        rootPath: p,
        name: p.split('/').filter(Boolean).pop() || p,
        exists: true,
        isIcloudDrive: p.includes('com~apple~CloudDocs'),
        gitStatus: null,
      }))
    );
    vi.mocked(bridge.listVaultTree).mockImplementation(async (rootPath: string) => {
      if (rootPath === VAULT_B) {
        return [
          { name: 'one.md', path: B_FILE_1, isDir: false, isMarkdown: true },
          { name: 'two.md', path: B_FILE_2, isDir: false, isMarkdown: true },
        ];
      }
      return mockTree;
    });
    vi.mocked(bridge.watchVault).mockResolvedValue(() => {});
    vi.mocked(bridge.gitStatus).mockResolvedValue({
      isRepo: false,
      branch: '',
      dirtyCount: 0,
      ahead: 0,
      behind: 0,
    });
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => {
      const entry = diskFiles.get(path);
      if (!entry) throw new Error(`Not found: ${path}`);
      return { path, content: entry.content, sha256: entry.sha256 };
    });
    vi.mocked(bridge.writeDocumentAtomic).mockImplementation(
      async (path: string, content: string) => {
        const sha256 = nextSha('written');
        diskFiles.set(path, { content, sha256 });
        return { path, sha256 };
      }
    );

    resetStore();
  });

  it('saves and restores per-vault session snapshots across A -> B -> A switches and filters deleted tabs', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });
    useVaultStore.getState().togglePinTab(FILE_C);
    // Active is FILE_C (pinned, first), openTabs = [FILE_C, FILE_A, FILE_B]; switch active to FILE_B
    await useVaultStore.getState().selectFile(FILE_B);

    useVaultStore.getState().setVaultSwitcherOpen(true);
    const switchedToB = await useVaultStore.getState().switchVault(VAULT_B);
    expect(switchedToB).toBe(true);

    const stateB = useVaultStore.getState();
    expect(stateB.vaultPath).toBe(VAULT_B);
    expect(stateB.isVaultSwitcherOpen).toBe(false);
    expect(stateB.openTabs).toEqual([B_FILE_1]);
    expect(stateB.activePath).toBe(B_FILE_1);
    expect(stateB.vaultSessions[VAULT_ROOT]).toEqual(
      expect.objectContaining({
        activePath: FILE_B,
        openTabs: [FILE_C, FILE_A, FILE_B],
        pinnedTabs: [FILE_C],
      })
    );

    // Open a second tab in B and switch back to A (with FILE_A deleted externally while away)
    await useVaultStore.getState().selectFile(B_FILE_2, { newTab: true });
    mockTree = [
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
    ];

    const switchedBackToA = await useVaultStore.getState().switchVault(VAULT_ROOT);
    expect(switchedBackToA).toBe(true);

    const stateA = useVaultStore.getState();
    expect(stateA.vaultPath).toBe(VAULT_ROOT);
    expect(stateA.openTabs).toEqual([FILE_C, FILE_B]);
    expect(stateA.pinnedTabs).toEqual([FILE_C]);
    expect(stateA.activePath).toBe(FILE_B);
    expect(stateA.tabDocs[FILE_B]?.loaded).toBe(true);
    expect(stateA.tabDocs[FILE_C]?.loaded).toBe(false);
    expect(stateA.vaultSessions[VAULT_B]).toEqual(
      expect.objectContaining({
        activePath: B_FILE_2,
        openTabs: [B_FILE_1, B_FILE_2],
        pinnedTabs: [],
      })
    );

    flushPrefsForTest();
    const persisted = JSON.parse(
      window.localStorage.getItem('beread.prefs.v1') ?? '{}'
    ) as { vaultSessions?: Record<string, unknown> };
    expect(persisted.vaultSessions?.[VAULT_ROOT]).toBeDefined();
    expect(persisted.vaultSessions?.[VAULT_B]).toBeDefined();
  });

  it('auto-saves dirty tabs on switch and reports saved count in statusMessage', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nDirty draft A');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().updateContentFromEditor('# B\nDirty draft B');

    const ok = await useVaultStore.getState().switchVault(VAULT_B);
    expect(ok).toBe(true);
    expect(diskFiles.get(FILE_A)?.content).toBe('# A\nDirty draft A');
    expect(diskFiles.get(FILE_B)?.content).toBe('# B\nDirty draft B');
    expect(useVaultStore.getState().statusMessage).toBe(
      '已自动保存 2 篇更改并切换至 vault-b'
    );
  });

  it('togglePinVault pins up to 9 vaults, keeps in recentPaths, and removeRecentVault guards active vault', () => {
    const store = useVaultStore.getState();
    store.togglePinVault(VAULT_B);
    expect(useVaultStore.getState().pinnedVaults).toEqual([VAULT_B]);
    expect(useVaultStore.getState().recentPaths).toContain(VAULT_B);

    // Unpin toggles off
    useVaultStore.getState().togglePinVault(VAULT_B);
    expect(useVaultStore.getState().pinnedVaults).toEqual([]);
    expect(useVaultStore.getState().recentPaths).toContain(VAULT_B);

    // Cap at 9 pinned vaults
    for (let i = 1; i <= 10; i++) {
      useVaultStore.getState().togglePinVault(`/vault-pin-${i}`);
    }
    expect(useVaultStore.getState().pinnedVaults).toHaveLength(9);
    expect(useVaultStore.getState().pinnedVaults).not.toContain('/vault-pin-10');

    // Seed session & summary for VAULT_B, then removeRecentVault
    useVaultStore.setState((s) => ({
      vaultSessions: {
        ...s.vaultSessions,
        [VAULT_B]: {
          activePath: B_FILE_1,
          openTabs: [B_FILE_1],
          pinnedTabs: [],
          lastOpenedAt: 123,
        },
      },
      vaultSummaries: {
        ...s.vaultSummaries,
        [VAULT_B]: {
          path: VAULT_B,
          rootPath: VAULT_B,
          name: 'vault-b',
          exists: true,
          isIcloudDrive: false,
          gitStatus: null,
        },
      },
    }));
    useVaultStore.getState().togglePinVault('/vault-pin-1');
    useVaultStore.getState().togglePinVault(VAULT_B);
    expect(useVaultStore.getState().pinnedVaults).toContain(VAULT_B);

    // Guard: active vault cannot be removed
    useVaultStore.getState().removeRecentVault(VAULT_ROOT);
    expect(useVaultStore.getState().recentPaths).toContain(VAULT_ROOT);

    // Non-active vault removed from recentPaths, pinnedVaults, vaultSessions, vaultSummaries
    useVaultStore.getState().removeRecentVault(VAULT_B);
    const afterRemove = useVaultStore.getState();
    expect(afterRemove.recentPaths).not.toContain(VAULT_B);
    expect(afterRemove.pinnedVaults).not.toContain(VAULT_B);
    expect(afterRemove.vaultSessions[VAULT_B]).toBeUndefined();
    expect(afterRemove.vaultSummaries[VAULT_B]).toBeUndefined();
  });

  it('preserves current vault without DemoVault fallback when switching to a missing/failing vault', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    const missingPath = '/missing-vault';

    vi.mocked(bridge.openVault).mockRejectedValueOnce(
      new Error('Directory does not exist')
    );

    const switched = await useVaultStore.getState().switchVault(missingPath);
    expect(switched).toBe(false);

    const state = useVaultStore.getState();
    expect(state.vaultPath).toBe(VAULT_ROOT);
    expect(state.activePath).toBe(FILE_A);
    expect(state.openTabs).toEqual([FILE_A]);
    expect(state.vaultSummaries[missingPath]?.exists).toBe(false);
    expect(state.statusMessage).toContain('无法打开仓库');
    expect(state.isSwitchingVault).toBe(false);
    expect(bridge.openVault).toHaveBeenCalledTimes(1);
    expect(bridge.openVault).toHaveBeenCalledWith(missingPath);
  });

  it('still falls back to DemoVault on cold launch when prevVaultPath is empty', async () => {
    useVaultStore.setState({
      vaultPath: '',
      vaultName: '',
      recentPaths: [],
      openTabs: [],
      pinnedTabs: [],
      activePath: null,
    });
    vi.mocked(bridge.openVault)
      .mockRejectedValueOnce(new Error('Saved vault gone'))
      .mockResolvedValueOnce({
        rootPath: '/DemoVault',
        name: 'DemoVault',
        isIcloudDrive: false,
      });

    const ok = await useVaultStore.getState().initVault('/gone-vault');
    expect(ok).toBe(true);
    expect(useVaultStore.getState().vaultPath).toBe('/DemoVault');
    expect(bridge.openVault).toHaveBeenNthCalledWith(1, '/gone-vault');
    expect(bridge.openVault).toHaveBeenNthCalledWith(2, '/DemoVault');
  });

  it('invokes beforeVaultSwitch hooks only after bridge.openVault succeeds and skips them on failure', async () => {
    const events: string[] = [];
    const unsubscribe = registerBeforeVaultSwitchHook(async (fromPath, toPath) => {
      await Promise.resolve();
      events.push(`hook:${fromPath}->${toPath}:active=${useVaultStore.getState().vaultPath}`);
    });

    try {
      // Failed openVault must NOT trigger reset hook
      vi.mocked(bridge.openVault).mockRejectedValueOnce(new Error('ENOENT'));
      const failed = await useVaultStore.getState().switchVault('/missing-vault');
      expect(failed).toBe(false);
      expect(events).toEqual([]);
      expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);

      // Successful openVault triggers hook after openVault and before new vaultPath commits
      vi.mocked(bridge.openVault).mockImplementationOnce(async (path: string) => {
        events.push(`openVault:${path}`);
        return {
          rootPath: path,
          name: 'vault-b',
          isIcloudDrive: false,
        };
      });
      await useVaultStore.getState().switchVault(VAULT_B);
      expect(events).toEqual([
        `openVault:${VAULT_B}`,
        `hook:${VAULT_ROOT}->${VAULT_B}:active=${VAULT_ROOT}`,
      ]);
      expect(useVaultStore.getState().vaultPath).toBe(VAULT_B);
    } finally {
      unsubscribe();
    }

    // After unsubscribe, hook is no longer called
    events.length = 0;
    await useVaultStore.getState().switchVault(VAULT_ROOT);
    expect(events).toEqual([]);
  });

  it('aborts vault switch when a beforeVaultLeaveGuard returns false (e.g. failed block edit commit)', async () => {
    const unregister = registerBeforeVaultLeaveGuard(async () => false);
    try {
      const ok = await useVaultStore.getState().switchVault(VAULT_B);
      expect(ok).toBe(false);
      expect(bridge.openVault).not.toHaveBeenCalled();
      expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);
    } finally {
      unregister();
    }
  });

  it('locks editor mutations during vault switch so edits cannot be silently dropped', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    const originalContent = useVaultStore.getState().content;

    let resolveOpen!: (v: { rootPath: string; name: string; isIcloudDrive: boolean }) => void;
    vi.mocked(bridge.openVault).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        })
    );

    const pendingSwitch = useVaultStore.getState().switchVault(VAULT_B);
    await Promise.resolve();
    await Promise.resolve();

    // Attempt to mutate editor content while switch is committing
    useVaultStore.getState().updateContentFromEditor('# late edit during switch\n');
    expect(useVaultStore.getState().content).toBe(originalContent);
    expect(useVaultStore.getState().isDirty).toBe(false);

    resolveOpen({ rootPath: VAULT_B, name: 'vault-b', isIcloudDrive: false });
    expect(await pendingSwitch).toBe(true);
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_B);

    // Mutations work normally again after switch completes
    useVaultStore.getState().updateContentFromEditor('# new edit in vault B\n');
    expect(useVaultStore.getState().isDirty).toBe(true);
  });

  it('switchVault short-circuits on active vault and blocks overlapping switches via isSwitchingVault', async () => {
    useVaultStore.setState({ isVaultSwitcherOpen: true });
    const sameResult = await useVaultStore.getState().switchVault(VAULT_ROOT);
    expect(sameResult).toBe(true);
    expect(useVaultStore.getState().isVaultSwitcherOpen).toBe(false);
    expect(bridge.openVault).not.toHaveBeenCalled();

    let resolveOpen!: (v: { rootPath: string; name: string; isIcloudDrive: boolean }) => void;
    vi.mocked(bridge.openVault).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        })
    );

    const firstSwitch = useVaultStore.getState().switchVault(VAULT_B);
    // Allow microtask to advance past hooks into openVault
    await Promise.resolve();
    expect(useVaultStore.getState().isSwitchingVault).toBe(true);

    const overlappingSwitch = await useVaultStore.getState().switchVault('/vault-c');
    expect(overlappingSwitch).toBe(false);

    resolveOpen({ rootPath: VAULT_B, name: 'vault-b', isIcloudDrive: false });
    expect(await firstSwitch).toBe(true);
    expect(useVaultStore.getState().isSwitchingVault).toBe(false);
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_B);
  });

  it('ignores watchVault events from another vaultRoot or outside active vaultPath', async () => {
    let watcherCb: ((events: DiskChangeEvent[]) => void) | null = null;
    vi.mocked(bridge.watchVault).mockImplementationOnce(async (_root, cb) => {
      watcherCb = cb;
      return () => {};
    });

    await useVaultStore.getState().initVault(VAULT_ROOT);
    await useVaultStore.getState().selectFile(FILE_A);
    vi.mocked(bridge.listVaultTree).mockClear();
    vi.mocked(bridge.readDocument).mockClear();

    // Wrong vaultRoot -> ignored
    watcherCb!([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_B },
    ]);
    // Path outside active vault (including prefix sibling) -> ignored
    watcherCb!([
      { kind: 'modified', path: `${VAULT_ROOT}-other/a.md` },
    ]);
    await Promise.resolve();
    expect(bridge.listVaultTree).not.toHaveBeenCalled();
    expect(bridge.readDocument).not.toHaveBeenCalled();

    // Matching vaultRoot and path -> processed without unnecessary tree refresh
    watcherCb!([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT },
    ]);
    await Promise.resolve();
    expect(bridge.readDocument).toHaveBeenCalledWith(FILE_A);
    expect(bridge.listVaultTree).not.toHaveBeenCalled();
  });

  it('refreshVaultSummaries keys results by path and rootPath, updates gitStatus, and switch uses cached gitStatus immediately', async () => {
    const cachedGit = {
      isRepo: true,
      branch: 'main',
      dirtyCount: 3,
      ahead: 1,
      behind: 0,
    };
    useVaultStore.setState({
      pinnedVaults: ['/link-b'],
      recentPaths: [VAULT_ROOT, '/link-b'],
    });
    vi.mocked(bridge.inspectVaults).mockResolvedValueOnce([
      {
        path: VAULT_ROOT,
        rootPath: VAULT_ROOT,
        name: 'test-vault',
        exists: true,
        isIcloudDrive: false,
        gitStatus: { isRepo: true, branch: 'dev', dirtyCount: 0, ahead: 0, behind: 0 },
      },
      {
        path: '/link-b',
        rootPath: VAULT_B,
        name: 'vault-b',
        exists: true,
        isIcloudDrive: false,
        gitStatus: cachedGit,
      },
    ]);

    await useVaultStore.getState().refreshVaultSummaries();

    const afterRefresh = useVaultStore.getState();
    expect(afterRefresh.gitStatus?.branch).toBe('dev');
    expect(afterRefresh.vaultSummaries['/link-b']?.rootPath).toBe(VAULT_B);
    expect(afterRefresh.vaultSummaries[VAULT_B]?.gitStatus).toEqual(cachedGit);

    // Hold refreshGitStatus pending to verify cached gitStatus is applied immediately on switch
    let resolveGit!: (status: typeof cachedGit) => void;
    vi.mocked(bridge.gitStatus).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGit = resolve;
        })
    );

    await useVaultStore.getState().switchVault(VAULT_B);
    expect(useVaultStore.getState().gitStatus).toEqual(cachedGit);

    resolveGit({ ...cachedGit, dirtyCount: 0 });
    await Promise.resolve();
    await Promise.resolve();
    expect(useVaultStore.getState().gitStatus?.dirtyCount).toBe(0);
  });

  it('initVault starts listVaultTree and initial readDocument in parallel without blocking on watchVault and disposes stale watcher', async () => {
    window.localStorage.setItem(
      'beread.prefs.v1',
      JSON.stringify({
        vaultPath: VAULT_ROOT,
        activePath: FILE_B,
        openTabs: [FILE_A, FILE_B],
        pinnedTabs: [],
      })
    );

    const started: string[] = [];
    let resolveTree!: (tree: TreeNode[]) => void;
    let resolveDoc!: (doc: { path: string; content: string; sha256: string }) => void;
    let resolveWatchA!: (unlisten: () => void) => void;
    const unlistenA = vi.fn();
    const unlistenB = vi.fn();

    vi.mocked(bridge.listVaultTree).mockImplementationOnce(() => {
      started.push('listVaultTree');
      return new Promise((resolve) => {
        resolveTree = resolve;
      });
    });
    vi.mocked(bridge.readDocument).mockImplementationOnce((p: string) => {
      started.push(`readDocument:${p}`);
      return new Promise((resolve) => {
        resolveDoc = resolve;
      });
    });
    vi.mocked(bridge.watchVault)
      .mockImplementationOnce(() => {
        started.push('watchVault:A');
        return new Promise((resolve) => {
          resolveWatchA = resolve;
        });
      })
      .mockResolvedValueOnce(unlistenB);

    const initPromise = useVaultStore.getState().initVault(VAULT_ROOT);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual(['listVaultTree', `readDocument:${FILE_B}`]);

    resolveDoc({
      path: FILE_B,
      content: '# B\nHello B',
      sha256: nextSha('b-fast'),
    });
    resolveTree(mockTree);

    expect(await initPromise).toBe(true);
    expect(started).toEqual([
      'listVaultTree',
      `readDocument:${FILE_B}`,
      'watchVault:A',
    ]);
    const stateA = useVaultStore.getState();
    expect(stateA.activePath).toBe(FILE_B);
    expect(stateA.content).toBe('# B\nHello B');
    expect(stateA.tabDocs[FILE_B]?.loaded).toBe(true);
    expect(stateA.tabDocs[FILE_A]?.loaded).toBe(false);

    expect(await useVaultStore.getState().switchVault(VAULT_B)).toBe(true);

    resolveWatchA(unlistenA);
    await Promise.resolve();
    await Promise.resolve();
    expect(unlistenA).toHaveBeenCalledTimes(1);
    expect(unlistenB).not.toHaveBeenCalled();
  });
});

describe('vaultStore copyPath and statusMessageSeq', () => {
  beforeEach(() => {
    ensureLocalStorage();
    flushPrefsForTest();
    ensureLocalStorage().clear();
    vi.clearAllMocks();
    mockTree = makeDefaultTree();
    vi.mocked(copyTextToClipboard).mockResolvedValue(true);
    resetStore();
  });

  it('copyPath("relative") formats vault-relative path, copies it, and updates statusMessage/statusMessageSeq', async () => {
    const ok = await useVaultStore.getState().copyPath(FILE_NESTED, 'relative');

    expect(ok).toBe(true);
    expect(copyTextToClipboard).toHaveBeenCalledTimes(1);
    expect(copyTextToClipboard).toHaveBeenCalledWith('notes/nested.md');
    expect(useVaultStore.getState().statusMessage).toBe('已复制相对路径');
    expect(useVaultStore.getState().statusMessageSeq).toBe(1);
  });

  it('copyPath("absolute") formats absolute path, copies it, and updates statusMessage/statusMessageSeq', async () => {
    const ok = await useVaultStore.getState().copyPath(FILE_NESTED, 'absolute');

    expect(ok).toBe(true);
    expect(copyTextToClipboard).toHaveBeenCalledTimes(1);
    expect(copyTextToClipboard).toHaveBeenCalledWith('/test-vault/notes/nested.md');
    expect(useVaultStore.getState().statusMessage).toBe('已复制绝对路径');
    expect(useVaultStore.getState().statusMessageSeq).toBe(1);
  });

  it('increments statusMessageSeq on repeated calls even with identical messages', async () => {
    await useVaultStore.getState().copyPath(FILE_A, 'relative');
    await useVaultStore.getState().copyPath(FILE_B, 'relative');
    useVaultStore.getState().notifyStatus('已复制相对路径');

    expect(useVaultStore.getState().statusMessage).toBe('已复制相对路径');
    expect(useVaultStore.getState().statusMessageSeq).toBe(3);
  });

  it('sets failure statusMessage and increments statusMessageSeq when clipboard write fails', async () => {
    vi.mocked(copyTextToClipboard).mockResolvedValueOnce(false);

    const ok = await useVaultStore.getState().copyPath(FILE_A, 'absolute');

    expect(ok).toBe(false);
    expect(copyTextToClipboard).toHaveBeenCalledWith('/test-vault/a.md');
    expect(useVaultStore.getState().statusMessage).toBe('复制路径失败，请重试');
    expect(useVaultStore.getState().statusMessageSeq).toBe(1);
  });

  it('sets invalid path statusMessage without calling clipboard when formatted path is empty', async () => {
    const ok = await useVaultStore.getState().copyPath('', 'relative');

    expect(ok).toBe(false);
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    expect(useVaultStore.getState().statusMessage).toBe('复制路径失败：无效路径');
    expect(useVaultStore.getState().statusMessageSeq).toBe(1);
  });

  it('resolves undownloaded iCloud placeholder tree nodes to their logical document paths', async () => {
    const icloudPath = '/test-vault/notes/.remote.md.icloud';
    useVaultStore.setState({
      tree: [
        {
          name: 'remote.md',
          path: icloudPath,
          isDir: false,
          isMarkdown: true,
          isIcloudPlaceholder: true,
        },
      ],
    });

    const relOk = await useVaultStore.getState().copyPath(icloudPath, 'relative');
    expect(relOk).toBe(true);
    expect(copyTextToClipboard).toHaveBeenLastCalledWith('notes/remote.md');

    const absOk = await useVaultStore.getState().copyPath(icloudPath, 'absolute');
    expect(absOk).toBe(true);
    expect(copyTextToClipboard).toHaveBeenLastCalledWith('/test-vault/notes/remote.md');
  });
});

describe('vaultStore moveEntry and entryPathChangedHook', () => {
  beforeEach(() => {
    ensureLocalStorage();
    flushPrefsForTest();
    ensureLocalStorage().clear();
    vi.clearAllMocks();
    shaCounter = 0;
    diskFiles = new Map<string, MockDiskFile>([
      [FILE_A, { content: '# Note A\nBody A\n', sha256: nextSha('a') }],
      [FILE_B, { content: '# Note B\nBody B\n', sha256: nextSha('b') }],
      [FILE_C, { content: '# Note C\nBody C\n', sha256: nextSha('c') }],
      [FILE_NESTED, { content: '# Nested\nBody N\n', sha256: nextSha('n') }],
    ]);
    mockTree = makeDefaultTree();

    vi.mocked(bridge.listVaultTree).mockImplementation(async () => mockTree);
    vi.mocked(bridge.gitStatus).mockResolvedValue({
      isRepo: false,
      branch: '',
      dirtyCount: 0,
      ahead: 0,
      behind: 0,
    });
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => {
      const entry = diskFiles.get(path);
      if (!entry) {
        throw new Error(`Not found: ${path}`);
      }
      return { path, content: entry.content, sha256: entry.sha256 };
    });
    vi.mocked(bridge.renameVaultEntry).mockImplementation(
      async (_fromPath: string, toPath: string) => toPath
    );

    resetStore();
  });

  it('moves a file into a subfolder, updates openTabs/activePath, and fires registerEntryPathChangedHook', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });

    const movedB = `${FOLDER_NOTES}/b.md`;
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      {
        name: 'notes',
        path: FOLDER_NOTES,
        isDir: true,
        children: [
          { name: 'nested.md', path: FILE_NESTED, isDir: false, isMarkdown: true },
          { name: 'b.md', path: movedB, isDir: false, isMarkdown: true },
        ],
      },
    ];

    const hook = vi.fn();
    const unregister = registerEntryPathChangedHook(hook);
    try {
      const result = await useVaultStore.getState().moveEntry(FILE_B, FOLDER_NOTES);

      expect(result).toBe(movedB);
      expect(bridge.renameVaultEntry).toHaveBeenCalledWith(FILE_B, movedB);
      const state = useVaultStore.getState();
      expect(state.activePath).toBe(movedB);
      expect(state.openTabs).toEqual([FILE_A, movedB]);
      expect(state.tabDocs[FILE_B]).toBeUndefined();
      expect(state.tabDocs[movedB]?.path).toBe(movedB);
      expect(hook).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledWith(FILE_B, movedB);
    } finally {
      unregister();
    }
  });

  it('moves a file to vault root via empty destDirPath and returns silently for no-op moves', async () => {
    await useVaultStore.getState().selectFile(FILE_NESTED);

    const movedToRoot = `${VAULT_ROOT}/nested.md`;
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      { name: 'nested.md', path: movedToRoot, isDir: false, isMarkdown: true },
      { name: 'notes', path: FOLDER_NOTES, isDir: true, children: [] },
    ];

    const result = await useVaultStore.getState().moveEntry(FILE_NESTED, '');
    expect(result).toBe(movedToRoot);
    expect(useVaultStore.getState().activePath).toBe(movedToRoot);
    expect(useVaultStore.getState().openTabs).toEqual([movedToRoot]);

    // No-op move (file already in vault root) returns path silently without invoking bridge
    vi.mocked(bridge.renameVaultEntry).mockClear();
    const noopResult = await useVaultStore.getState().moveEntry(FILE_A, VAULT_ROOT);
    expect(noopResult).toBe(FILE_A);
    expect(bridge.renameVaultEntry).not.toHaveBeenCalled();
  });

  it('moves a folder into another folder, remaps descendant openTabs/activePath, and fires hook', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_NESTED, { newTab: true });

    const archiveDir = `${VAULT_ROOT}/archive`;
    const movedNotes = `${archiveDir}/notes`;
    const movedNested = `${movedNotes}/nested.md`;
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      {
        name: 'archive',
        path: archiveDir,
        isDir: true,
        children: [
          {
            name: 'notes',
            path: movedNotes,
            isDir: true,
            children: [
              { name: 'nested.md', path: movedNested, isDir: false, isMarkdown: true },
            ],
          },
        ],
      },
    ];

    const hook = vi.fn();
    const unregister = registerEntryPathChangedHook(hook);
    try {
      const result = await useVaultStore.getState().moveEntry(FOLDER_NOTES, archiveDir);

      expect(result).toBe(movedNotes);
      expect(bridge.renameVaultEntry).toHaveBeenCalledWith(FOLDER_NOTES, movedNotes);
      const state = useVaultStore.getState();
      expect(state.activePath).toBe(movedNested);
      expect(state.openTabs).toEqual([FILE_A, movedNested]);
      expect(state.tabDocs[FILE_NESTED]).toBeUndefined();
      expect(state.tabDocs[movedNested]?.path).toBe(movedNested);
      expect(hook).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledWith(FOLDER_NOTES, movedNotes);
    } finally {
      unregister();
    }
  });

  it('blocks moving a folder into itself or a descendant subfolder', async () => {
    const hook = vi.fn();
    const unregister = registerEntryPathChangedHook(hook);
    try {
      const intoSelf = await useVaultStore
        .getState()
        .moveEntry(FOLDER_NOTES, FOLDER_NOTES);
      expect(intoSelf).toBeNull();
      expect(useVaultStore.getState().statusMessage).toBe(
        '不能将文件夹移动到自身或子文件夹中'
      );

      const intoDescendant = await useVaultStore
        .getState()
        .moveEntry(FOLDER_NOTES, `${FOLDER_NOTES}/sub`);
      expect(intoDescendant).toBeNull();
      expect(useVaultStore.getState().statusMessage).toBe(
        '不能将文件夹移动到自身或子文件夹中'
      );

      expect(bridge.renameVaultEntry).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('rejects undownloaded .icloud placeholder files without calling renameVaultEntry', async () => {
    const icloudPath = `${FOLDER_NOTES}/.remote.md.icloud`;
    const result = await useVaultStore.getState().moveEntry(icloudPath, VAULT_ROOT);

    expect(result).toBeNull();
    expect(bridge.renameVaultEntry).not.toHaveBeenCalled();
    expect(useVaultStore.getState().statusMessage).toContain('iCloud');
  });

  it('surfaces a Chinese status message and returns null on ALREADY_EXISTS collision', async () => {
    vi.mocked(bridge.renameVaultEntry).mockRejectedValueOnce({
      code: 'ALREADY_EXISTS',
      message: 'Destination already exists',
    });

    const hook = vi.fn();
    const unregister = registerEntryPathChangedHook(hook);
    try {
      const result = await useVaultStore.getState().moveEntry(FILE_A, FOLDER_NOTES);

      expect(result).toBeNull();
      expect(useVaultStore.getState().statusMessage).toContain('已存在');
      expect(useVaultStore.getState().statusMessage).toContain('a.md');
      expect(hook).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('flushes unsynced editor buffers and pending dirty saves before moving an open document', async () => {
    await useVaultStore.getState().selectFile(FILE_B);

    const callOrder: string[] = [];
    vi.mocked(bridge.patchDocumentBytes).mockImplementation(async (patch) => {
      callOrder.push(`save:${patch.filePath}`);
      const nextContent = '# Note B\nBody B + unsynced edit\n';
      const sha256 = nextSha('b-saved');
      diskFiles.set(patch.filePath, { content: nextContent, sha256 });
      return {
        path: patch.filePath,
        sha256,
      };
    });
    vi.mocked(bridge.renameVaultEntry).mockImplementationOnce(
      async (fromPath: string, toPath: string) => {
        callOrder.push(`rename:${fromPath}->${toPath}`);
        const existing = diskFiles.get(fromPath);
        if (existing) {
          diskFiles.delete(fromPath);
          diskFiles.set(toPath, existing);
        }
        return toPath;
      }
    );

    const movedB = `${FOLDER_NOTES}/b.md`;
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      {
        name: 'notes',
        path: FOLDER_NOTES,
        isDir: true,
        children: [
          { name: 'nested.md', path: FILE_NESTED, isDir: false, isMarkdown: true },
          { name: 'b.md', path: movedB, isDir: false, isMarkdown: true },
        ],
      },
    ];

    const unregisterBeforeRename = registerBeforeEntryRenameHook((matchesPath) => {
      if (matchesPath(FILE_B)) {
        callOrder.push('flush-editor');
        useVaultStore
          .getState()
          .updateContentFromEditor('# Note B\nBody B + unsynced edit\n');
      }
    });

    try {
      const moved = await useVaultStore.getState().moveEntry(FILE_B, FOLDER_NOTES);
      expect(moved).toBe(movedB);
      expect(callOrder).toEqual([
        'flush-editor',
        `save:${FILE_B}`,
        `rename:${FILE_B}->${movedB}`,
      ]);
      const state = useVaultStore.getState();
      expect(state.activePath).toBe(movedB);
      expect(state.content).toBe('# Note B\nBody B + unsynced edit\n');
      expect(state.savedContent).toBe('# Note B\nBody B + unsynced edit\n');
      expect(state.isDirty).toBe(false);
      expect(state.tabDocs[movedB]?.content).toBe('# Note B\nBody B + unsynced edit\n');
      expect(state.tabDocs[movedB]?.isDirty).toBe(false);
    } finally {
      unregisterBeforeRename();
    }
  });

  it('remaps agentStore turnDiffsByTurnId paths and relPaths when a file or folder moves', () => {
    useAgentStore.setState({
      loadedVaultPath: VAULT_ROOT,
      turnDiffsByTurnId: {
        'turn-1': [
          {
            path: FILE_B,
            relPath: 'b.md',
            diffs: [
              {
                blockId: 'blk-1',
                blockIndex: 0,
                kind: 'modified',
                blockType: 'markdown',
                oldText: 'Body B',
                newText: 'Body B AI',
                oldStartByte: 9,
                oldEndByte: 15,
                newStartByte: 9,
                newEndByte: 18,
              },
            ],
          },
          {
            path: FILE_NESTED,
            relPath: 'notes/nested.md',
            diffs: [
              {
                blockId: 'blk-2',
                blockIndex: 0,
                kind: 'added',
                blockType: 'markdown',
                oldText: '',
                newText: 'Extra',
                oldStartByte: 0,
                oldEndByte: 0,
                newStartByte: 0,
                newEndByte: 5,
              },
            ],
          },
        ],
      },
    });

    useAgentStore.getState().remapDocumentPaths(FILE_B, `${FOLDER_NOTES}/b.md`);
    useAgentStore
      .getState()
      .remapDocumentPaths(FOLDER_NOTES, `${VAULT_ROOT}/archive/notes`);

    const updated = useAgentStore.getState().turnDiffsByTurnId['turn-1'];
    expect(updated).toHaveLength(2);
    expect(updated[0]?.path).toBe(`${VAULT_ROOT}/archive/notes/b.md`);
    expect(updated[0]?.relPath).toBe('archive/notes/b.md');
    expect(updated[1]?.path).toBe(`${VAULT_ROOT}/archive/notes/nested.md`);
    expect(updated[1]?.relPath).toBe('archive/notes/nested.md');
  });
});

describe('vaultStore P0 and P1 actions', () => {
  beforeEach(() => {
    ensureLocalStorage();
    flushPrefsForTest();
    ensureLocalStorage().clear();
    vi.clearAllMocks();
    shaCounter = 0;

    diskFiles = new Map<string, MockDiskFile>([
      [FILE_A, { content: '# Note A\nBody A\n', sha256: nextSha('a') }],
      [FILE_B, { content: '# Note B\nBody B\n', sha256: nextSha('b') }],
      [FILE_C, { content: '# Note C\nBody C\n', sha256: nextSha('c') }],
      [FILE_NESTED, { content: '# Nested\nBody N\n', sha256: nextSha('n') }],
    ]);
    mockTree = makeDefaultTree();

    vi.mocked(bridge.listVaultTree).mockImplementation(async () => mockTree);
    vi.mocked(bridge.gitStatus).mockResolvedValue({
      isRepo: false,
      branch: '',
      dirtyCount: 0,
      ahead: 0,
      behind: 0,
    });
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => {
      const entry = diskFiles.get(path);
      if (!entry) {
        throw new Error(`Not found: ${path}`);
      }
      return { path, content: entry.content, sha256: entry.sha256 };
    });
    vi.mocked(bridge.writeDocumentAtomic).mockImplementation(
      async (path: string, content: string) => {
        const sha256 = nextSha('written');
        diskFiles.set(path, { content, sha256 });
        return { path, sha256 };
      }
    );
    vi.mocked(bridge.patchDocumentBytes).mockImplementation(async (patch) => {
      const sha256 = nextSha('patched');
      const existing = diskFiles.get(patch.filePath)?.content ?? '';
      diskFiles.set(patch.filePath, {
        content: existing.replace(patch.expectedOldUtf8, patch.newUtf8),
        sha256,
      });
      return { path: patch.filePath, sha256 };
    });
    vi.mocked(bridge.renameVaultEntry).mockImplementation(
      async (_fromPath: string, toPath: string) => toPath
    );
    vi.mocked(bridge.deleteVaultEntry).mockResolvedValue(undefined);
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(false);
    vi.mocked(bridge.registerExternalFiles).mockImplementation(
      async (paths: string[]) =>
        paths
          .filter((p) => /\.(md|markdown|mdx)$/i.test(p))
          .map((p) => {
            const idx = p.lastIndexOf('/');
            return {
              path: p,
              name: idx >= 0 ? p.slice(idx + 1) : p,
              parentDir: idx > 0 ? p.slice(0, idx) : '/',
              sizeBytes: (diskFiles.get(p)?.content ?? '').length,
              modifiedMs: 1000,
            };
          })
    );
    vi.mocked(bridge.unregisterExternalFile).mockResolvedValue(undefined);
    vi.mocked(bridge.watchExternalFiles).mockResolvedValue(undefined);
    vi.mocked(bridge.takePendingOpenedFiles).mockResolvedValue([]);
    vi.mocked(bridge.writeLooseAsset).mockResolvedValue('/loose-assets/file.png');
    vi.mocked(bridge.listVaultAssets).mockResolvedValue([]);

    resetStore();
  });

  it('duplicateEntry flushes dirty edits, invokes duplicateVaultFile, refreshes tree, and selects the duplicated file', async () => {
    await useVaultStore.getState().selectFile(FILE_B);
    const dirtyContent = '# Note B\nBody B + dirty edit\n';
    useVaultStore.getState().updateContentFromEditor(dirtyContent);

    const duplicatedPath = `${VAULT_ROOT}/b 副本.md`;
    const callOrder: string[] = [];

    vi.mocked(bridge.patchDocumentBytes).mockImplementation(async (patch) => {
      callOrder.push(`save:${patch.filePath}`);
      const sha256 = nextSha('b-saved');
      diskFiles.set(patch.filePath, { content: dirtyContent, sha256 });
      return { path: patch.filePath, sha256 };
    });
    vi.mocked(bridge.writeDocumentAtomic).mockImplementation(
      async (path: string, content: string) => {
        callOrder.push(`save:${path}`);
        const sha256 = nextSha('b-written');
        diskFiles.set(path, { content, sha256 });
        return { path, sha256 };
      }
    );
    vi.mocked(bridge.duplicateVaultFile).mockImplementationOnce(
      async (fromPath: string) => {
        callOrder.push(`duplicate:${fromPath}`);
        const copiedContent = diskFiles.get(fromPath)?.content ?? '';
        const sha256 = nextSha('dup');
        diskFiles.set(duplicatedPath, { content: copiedContent, sha256 });
        mockTree = [
          ...mockTree,
          {
            name: 'b 副本.md',
            path: duplicatedPath,
            isDir: false,
            isMarkdown: true,
          },
        ];
        return { path: duplicatedPath, sha256 };
      }
    );

    vi.mocked(bridge.listVaultTree).mockClear();

    const result = await useVaultStore.getState().duplicateEntry(FILE_B);

    expect(result).toBe(duplicatedPath);
    expect(callOrder).toEqual([`save:${FILE_B}`, `duplicate:${FILE_B}`]);
    expect(bridge.duplicateVaultFile).toHaveBeenCalledWith(FILE_B);
    expect(bridge.listVaultTree).toHaveBeenCalledWith(VAULT_ROOT);

    const state = useVaultStore.getState();
    expect(state.activePath).toBe(duplicatedPath);
    expect(state.content).toBe(dirtyContent);
    expect(state.openTabs).toContain(duplicatedPath);
    expect(state.statusMessage).toBe('已创建副本');
  });

  it('duplicateEntry rejects .icloud placeholder files with a Chinese status message', async () => {
    const icloudPath = `${FOLDER_NOTES}/.remote.md.icloud`;

    const result = await useVaultStore.getState().duplicateEntry(icloudPath);

    expect(result).toBeNull();
    expect(bridge.duplicateVaultFile).not.toHaveBeenCalled();
    expect(useVaultStore.getState().statusMessage).toContain('iCloud');
    expect(useVaultStore.getState().statusMessage).toContain('创建副本');
  });

  it('navHistory tracks selectFile navigation, moves back/forward without duplicates, and truncates forward branch on new navigation', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B);
    await useVaultStore.getState().selectFile(FILE_C);

    expect(useVaultStore.getState().navHistory).toEqual([FILE_A, FILE_B, FILE_C]);
    expect(useVaultStore.getState().navIndex).toBe(2);

    expect(await useVaultStore.getState().goBack()).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().navHistory).toEqual([FILE_A, FILE_B, FILE_C]);
    expect(useVaultStore.getState().navIndex).toBe(1);

    expect(await useVaultStore.getState().goBack()).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().navHistory).toEqual([FILE_A, FILE_B, FILE_C]);
    expect(useVaultStore.getState().navIndex).toBe(0);

    expect(await useVaultStore.getState().goBack()).toBe(false);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().navIndex).toBe(0);

    expect(await useVaultStore.getState().goForward()).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().navHistory).toEqual([FILE_A, FILE_B, FILE_C]);
    expect(useVaultStore.getState().navIndex).toBe(1);

    // Navigating to a new file from mid-history truncates the forward branch
    await useVaultStore.getState().selectFile(FILE_NESTED);
    expect(useVaultStore.getState().navHistory).toEqual([
      FILE_A,
      FILE_B,
      FILE_NESTED,
    ]);
    expect(useVaultStore.getState().navIndex).toBe(2);
    expect(await useVaultStore.getState().goForward()).toBe(false);
  });

  it('remaps navHistory on renameEntry and prunes navHistory on deleteEntry', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B);
    await useVaultStore.getState().selectFile(FILE_NESTED);

    const renamedFolder = `${VAULT_ROOT}/archive`;
    const renamedNested = `${renamedFolder}/nested.md`;
    diskFiles.set(renamedNested, diskFiles.get(FILE_NESTED)!);
    diskFiles.delete(FILE_NESTED);
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      {
        name: 'archive',
        path: renamedFolder,
        isDir: true,
        children: [
          {
            name: 'nested.md',
            path: renamedNested,
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    await useVaultStore.getState().renameEntry(FOLDER_NOTES, renamedFolder);
    expect(useVaultStore.getState().navHistory).toEqual([
      FILE_A,
      FILE_B,
      renamedNested,
    ]);
    expect(useVaultStore.getState().navIndex).toBe(2);

    const renamedB = `${VAULT_ROOT}/b-renamed.md`;
    diskFiles.set(renamedB, diskFiles.get(FILE_B)!);
    diskFiles.delete(FILE_B);
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'b-renamed.md', path: renamedB, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      {
        name: 'archive',
        path: renamedFolder,
        isDir: true,
        children: [
          {
            name: 'nested.md',
            path: renamedNested,
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    await useVaultStore.getState().renameEntry(FILE_B, renamedB);
    expect(useVaultStore.getState().navHistory).toEqual([
      FILE_A,
      renamedB,
      renamedNested,
    ]);

    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      {
        name: 'archive',
        path: renamedFolder,
        isDir: true,
        children: [
          {
            name: 'nested.md',
            path: renamedNested,
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    await useVaultStore.getState().deleteEntry(renamedB);
    expect(useVaultStore.getState().navHistory).toEqual([FILE_A, renamedNested]);
    expect(useVaultStore.getState().navIndex).toBe(1);

    expect(await useVaultStore.getState().goBack()).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().navIndex).toBe(0);
  });

  it('reorderTabs reorders within unpinned or pinned groups and ignores cross-group attempts', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_NESTED, { newTab: true });

    useVaultStore.getState().togglePinTab(FILE_A);
    useVaultStore.getState().togglePinTab(FILE_B);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_A, FILE_B]);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_A,
      FILE_B,
      FILE_C,
      FILE_NESTED,
    ]);

    // Reorder unpinned tabs among unpinned tabs
    useVaultStore.getState().reorderTabs(FILE_NESTED, FILE_C);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_A,
      FILE_B,
      FILE_NESTED,
      FILE_C,
    ]);
    useVaultStore.getState().reorderTabs(FILE_NESTED, FILE_C, true);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_A,
      FILE_B,
      FILE_C,
      FILE_NESTED,
    ]);

    // Reorder pinned tabs among pinned tabs
    useVaultStore.getState().reorderTabs(FILE_B, FILE_A);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B, FILE_A]);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_B,
      FILE_A,
      FILE_C,
      FILE_NESTED,
    ]);
    useVaultStore.getState().reorderTabs(FILE_B, FILE_A, true);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_A, FILE_B]);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_A,
      FILE_B,
      FILE_C,
      FILE_NESTED,
    ]);

    // Cross-group pinned/unpinned reorder attempts are ignored
    useVaultStore.getState().reorderTabs(FILE_A, FILE_C);
    useVaultStore.getState().reorderTabs(FILE_C, FILE_A);
    useVaultStore.getState().reorderTabs(FILE_C, FILE_B, true);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_A, FILE_B]);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_A,
      FILE_B,
      FILE_C,
      FILE_NESTED,
    ]);
  });

  it('toggleFocusMode and setFocusMode collapse leftSidebarOpen on enter and restore previous state on exit', () => {
    useVaultStore.setState({ leftSidebarOpen: true, focusMode: false });

    useVaultStore.getState().toggleFocusMode();
    expect(useVaultStore.getState().focusMode).toBe(true);
    expect(useVaultStore.getState().leftSidebarOpen).toBe(false);
    expect(useVaultStore.getState().preFocusLeftSidebarOpen).toBe(true);

    // Entering focus mode again is a no-op and preserves preFocusLeftSidebarOpen
    useVaultStore.getState().setFocusMode(true);
    expect(useVaultStore.getState().preFocusLeftSidebarOpen).toBe(true);

    useVaultStore.getState().toggleFocusMode();
    expect(useVaultStore.getState().focusMode).toBe(false);
    expect(useVaultStore.getState().leftSidebarOpen).toBe(true);
    expect(useVaultStore.getState().preFocusLeftSidebarOpen).toBeNull();

    // Preserves previously collapsed sidebar state across focus mode
    useVaultStore.setState({ leftSidebarOpen: false });
    useVaultStore.getState().setFocusMode(true);
    expect(useVaultStore.getState().focusMode).toBe(true);
    expect(useVaultStore.getState().leftSidebarOpen).toBe(false);
    expect(useVaultStore.getState().preFocusLeftSidebarOpen).toBe(false);

    useVaultStore.getState().setFocusMode(false);
    expect(useVaultStore.getState().focusMode).toBe(false);
    expect(useVaultStore.getState().leftSidebarOpen).toBe(false);
    expect(useVaultStore.getState().preFocusLeftSidebarOpen).toBeNull();
  });

  it('openFileAtTarget increments seq, preserves unsaved edits on active file, and clearPendingScrollTarget respects seq', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# Note A\nUnsaved edits\n');
    vi.mocked(bridge.readDocument).mockClear();

    await useVaultStore.getState().openFileAtTarget(FILE_A, {
      headingSlug: 'section-1',
      line: 5,
    });

    expect(bridge.readDocument).not.toHaveBeenCalled();
    expect(useVaultStore.getState().content).toBe('# Note A\nUnsaved edits\n');
    expect(useVaultStore.getState().isDirty).toBe(true);

    const firstTarget = useVaultStore.getState().pendingScrollTarget;
    expect(firstTarget).toMatchObject({
      path: FILE_A,
      headingSlug: 'section-1',
      line: 5,
    });
    expect(firstTarget!.seq).toBeGreaterThan(0);

    await useVaultStore.getState().openFileAtTarget(FILE_B, {
      line: 2,
      highlightQuery: 'Body',
    });

    const secondTarget = useVaultStore.getState().pendingScrollTarget;
    expect(secondTarget).toEqual({
      path: FILE_B,
      line: 2,
      highlightQuery: 'Body',
      seq: firstTarget!.seq + 1,
    });

    // Stale seq does not clear newer target
    useVaultStore.getState().clearPendingScrollTarget(firstTarget!.seq);
    expect(useVaultStore.getState().pendingScrollTarget).toEqual(secondTarget);

    // Matching seq clears target
    useVaultStore.getState().clearPendingScrollTarget(secondTarget!.seq);
    expect(useVaultStore.getState().pendingScrollTarget).toBeNull();
  });

  it('openInPageFind increments openSeq and closeInPageFind closes the find state', () => {
    useVaultStore.getState().openInPageFind({ seedQuery: 'needle' });
    expect(useVaultStore.getState().inPageFind).toEqual({
      open: true,
      showReplace: false,
      seedQuery: 'needle',
      openSeq: 1,
    });

    useVaultStore.getState().openInPageFind({ showReplace: true });
    expect(useVaultStore.getState().inPageFind).toEqual({
      open: true,
      showReplace: true,
      seedQuery: '',
      openSeq: 2,
    });

    useVaultStore.getState().closeInPageFind();
    expect(useVaultStore.getState().inPageFind).toEqual({
      open: false,
      showReplace: true,
      seedQuery: '',
      openSeq: 2,
    });
  });

  it('aborts moveEntry and duplicateEntry when beforeEntryRenameHook returns false or dirty save fails', async () => {
    await useVaultStore.getState().selectFile(FILE_A);

    const unregisterGuard = registerBeforeEntryRenameHook(() => false);
    try {
      const moved = await useVaultStore
        .getState()
        .moveEntry(FILE_A, FOLDER_NOTES);
      expect(moved).toBeNull();
      expect(bridge.renameVaultEntry).not.toHaveBeenCalled();

      const dupBlocked = await useVaultStore
        .getState()
        .duplicateEntry(FILE_A);
      expect(dupBlocked).toBeNull();
      expect(bridge.duplicateVaultFile).not.toHaveBeenCalled();
    } finally {
      unregisterGuard();
    }

    // Dirty save failure prevents duplicating stale disk content
    useVaultStore.getState().updateContentFromEditor('# Note A\nUnsaved edits\n');
    vi.mocked(bridge.patchDocumentBytes).mockRejectedValueOnce(
      new Error('DISK_FULL')
    );
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('DISK_FULL')
    );

    const dupFailed = await useVaultStore.getState().duplicateEntry(FILE_A);
    expect(dupFailed).toBeNull();
    expect(bridge.duplicateVaultFile).not.toHaveBeenCalled();
    expect(useVaultStore.getState().statusMessage).toContain('取消创建副本');
    vi.mocked(bridge.patchDocumentBytes).mockReset();
    vi.mocked(bridge.writeDocumentAtomic).mockReset();
  });

  it('handleExternalFileChange clears undoStack/redoStack for reloaded file and undo()/redo() drop stale mismatched entries instead of overwriting disk', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().applyBlockPatch({
      startByte: 0,
      endByte: 8,
      oldText: '# Note A',
      newText: '# Note A v2',
      label: 'Edit title',
    });

    expect(useVaultStore.getState().undoStack).toHaveLength(1);
    expect(useVaultStore.getState().content).toBe('# Note A v2\nBody A\n');

    // External/AI edit modifies FILE_A on disk while buffer is clean
    const aiContent = '# Note A v2\nBody A\nAI added paragraph\n';
    diskFiles.set(FILE_A, { content: aiContent, sha256: nextSha('ai-sha') });

    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'modified', path: FILE_A }]);

    expect(useVaultStore.getState().content).toBe(aiContent);
    expect(useVaultStore.getState().undoStack).toEqual([]);
    expect(useVaultStore.getState().redoStack).toEqual([]);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.undoStack).toEqual([]);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.redoStack).toEqual([]);

    // Even if a stale undo/redo entry survived in memory, undo()/redo() must drop it instead of overwriting disk
    const staleUndoTx: UndoTransaction = {
      id: 'stale-undo',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# Note A',
      newUtf8: '# Note A v2',
      beforeContent: '# Note A\nBody A\n',
      afterContent: '# Note A v2\nBody A\n',
      timestamp: Date.now(),
      label: 'Stale edit',
    };
    const staleRedoTx: UndoTransaction = {
      id: 'stale-redo',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# Note A',
      newUtf8: '# Note A v3',
      beforeContent: '# Note A\nBody A\n',
      afterContent: '# Note A v3\nBody A\n',
      timestamp: Date.now(),
      label: 'Stale redo',
    };
    useVaultStore.setState((s) => ({
      undoStack: [staleUndoTx],
      redoStack: [staleRedoTx],
      tabDocs: {
        ...s.tabDocs,
        [FILE_A]: {
          ...s.tabDocs[FILE_A],
          undoStack: [staleUndoTx],
          redoStack: [staleRedoTx],
        },
      },
    }));

    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    await useVaultStore.getState().undo();
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();
    expect(useVaultStore.getState().undoStack).toEqual([]);
    expect(useVaultStore.getState().content).toBe(aiContent);
    expect(diskFiles.get(FILE_A)?.content).toBe(aiContent);

    await useVaultStore.getState().redo();
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();
    expect(useVaultStore.getState().redoStack).toEqual([]);
    expect(useVaultStore.getState().content).toBe(aiContent);
    expect(diskFiles.get(FILE_A)?.content).toBe(aiContent);
  });

  it('resolveExternalConflict("reload") clears undoStack and redoStack for the reloaded file', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    const txA: UndoTransaction = {
      id: 'tx-conflict-a',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# A',
      newUtf8: '# A edited',
      beforeContent: '# A\nHello A',
      afterContent: '# A edited\nHello A',
      timestamp: Date.now(),
      label: 'Edit A',
    };
    useVaultStore.setState((s) => ({
      undoStack: [txA],
      redoStack: [txA],
      tabDocs: {
        ...s.tabDocs,
        [FILE_A]: {
          ...s.tabDocs[FILE_A],
          undoStack: [txA],
          redoStack: [txA],
        },
      },
    }));
    useVaultStore.getState().updateContentFromEditor('# A\nUnsaved local draft');

    const diskVersion = '# A\nDisk version from external editor';
    diskFiles.set(FILE_A, { content: diskVersion, sha256: nextSha('disk-v2') });

    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'modified', path: FILE_A }]);
    expect(useVaultStore.getState().externalConflict).toEqual({
      diskContent: diskVersion,
    });

    await useVaultStore.getState().resolveExternalConflict('reload');

    const state = useVaultStore.getState();
    expect(state.content).toBe(diskVersion);
    expect(state.isDirty).toBe(false);
    expect(state.externalConflict).toBeNull();
    expect(state.undoStack).toEqual([]);
    expect(state.redoStack).toEqual([]);
    expect(state.tabDocs[FILE_A]?.undoStack).toEqual([]);
    expect(state.tabDocs[FILE_A]?.redoStack).toEqual([]);
  });

  it('flushDirtyBeforeAiTurn awaits registered pre-AI flush callbacks and persists dirty active and background tabs', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nDirty background draft');

    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    expect(useVaultStore.getState().activePath).toBe(FILE_B);

    const calls: string[] = [];
    const unregister1 = useVaultStore
      .getState()
      .registerPreAiFlush('editor-active', async () => {
        calls.push('editor-active');
        useVaultStore
          .getState()
          .updateContentFromEditor('# B\nFlushed from editor');
      });
    const unregister2 = useVaultStore
      .getState()
      .registerPreAiFlush('editor-removed', () => {
        calls.push('editor-removed');
      });
    unregister2();

    try {
      vi.mocked(bridge.writeDocumentAtomic).mockClear();
      await useVaultStore.getState().flushDirtyBeforeAiTurn();

      expect(calls).toEqual(['editor-active']);
      expect(diskFiles.get(FILE_B)?.content).toBe('# B\nFlushed from editor');
      expect(diskFiles.get(FILE_A)?.content).toBe('# A\nDirty background draft');
      expect(useVaultStore.getState().isDirty).toBe(false);
      expect(useVaultStore.getState().tabDocs[FILE_A]?.isDirty).toBe(false);
      expect(useVaultStore.getState().tabDocs[FILE_B]?.isDirty).toBe(false);
    } finally {
      unregister1();
    }

    // Verify flush throws when saving a dirty buffer fails
    useVaultStore.getState().updateContentFromEditor('# B\nWill fail to save');
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('EACCES: read-only')
    );
    await expect(
      useVaultStore.getState().flushDirtyBeforeAiTurn()
    ).rejects.toThrow('EACCES: read-only');
  });

  it('stores delta-only surgical undo transactions without full document copies and restores exact bytes on undo and redo', async () => {
    const original = '# 标题\n第一行 🎉\n第二行\n';
    const edited1 = '# 标题\n第一行 🚀 已修改\n第二行\n';
    const edited2 = '# 标题\n第一行 🚀 已修改\n第二行 — 结束\n';

    diskFiles.set(FILE_A, { content: original, sha256: nextSha('delta-init') });
    await useVaultStore.getState().selectFile(FILE_A);

    // 1. Surgical save via saveDocumentSurgical
    useVaultStore.getState().updateContentFromEditor(edited1);
    const saved = await useVaultStore.getState().saveDocumentSurgical();
    expect(saved).toBe(true);
    expect(useVaultStore.getState().content).toBe(edited1);

    // 2. Surgical patch via applyBlockPatch
    const lineStartByte = new TextEncoder().encode('# 标题\n第一行 🚀 已修改\n').length;
    const oldLineText = '第二行';
    const newLineText = '第二行 — 结束';
    await useVaultStore.getState().applyBlockPatch({
      startByte: lineStartByte,
      endByte: lineStartByte + new TextEncoder().encode(oldLineText).length,
      oldText: oldLineText,
      newText: newLineText,
      label: 'patch-line-3',
    });
    expect(useVaultStore.getState().content).toBe(edited2);

    const stack = useVaultStore.getState().undoStack;
    expect(stack).toHaveLength(2);
    for (const tx of stack) {
      expect(tx.beforeContent).toBeUndefined();
      expect(tx.afterContent).toBeUndefined();
      expect(typeof tx.startByte).toBe('number');
      expect(typeof tx.oldUtf8).toBe('string');
      expect(typeof tx.newUtf8).toBe('string');
    }

    // Undo both surgical transactions -> exact byte-for-byte restoration
    await useVaultStore.getState().undo();
    expect(useVaultStore.getState().content).toBe(edited1);
    expect(diskFiles.get(FILE_A)?.content).toBe(edited1);

    await useVaultStore.getState().undo();
    expect(useVaultStore.getState().content).toBe(original);
    expect(diskFiles.get(FILE_A)?.content).toBe(original);

    // Redo both surgical transactions -> exact byte-for-byte restoration
    await useVaultStore.getState().redo();
    expect(useVaultStore.getState().content).toBe(edited1);
    expect(diskFiles.get(FILE_A)?.content).toBe(edited1);

    await useVaultStore.getState().redo();
    expect(useVaultStore.getState().content).toBe(edited2);
    expect(diskFiles.get(FILE_A)?.content).toBe(edited2);

    // Stale delta undo (after out-of-band content mismatch) is skipped cleanly
    useVaultStore.setState({ content: 'completely different content' });
    await useVaultStore.getState().undo();
    expect(useVaultStore.getState().content).toBe('completely different content');
    expect(useVaultStore.getState().undoStack).toHaveLength(1);
    expect(useVaultStore.getState().statusMessage).toBe(
      'Skipped stale undo entry after external change'
    );
  });

  it('refuses surgical delta undo when unsaved edits exist elsewhere or deletion offset shifted', async () => {
    const initial = '# Title\nPrefix line\nDeleteMe\nSuffix line\n';
    diskFiles.set(FILE_A, { content: initial, sha256: nextSha('del-init') });
    await useVaultStore.getState().selectFile(FILE_A);

    // Perform a surgical deletion (newUtf8 === '')
    const afterDelete = '# Title\nPrefix line\n\nSuffix line\n';
    useVaultStore.getState().updateContentFromEditor(afterDelete);
    expect(await useVaultStore.getState().saveDocumentSurgical()).toBe(true);
    expect(useVaultStore.getState().undoStack).toHaveLength(1);
    expect(useVaultStore.getState().undoStack[0].newUtf8).toBe('');

    // Case 1: user types unsaved edits elsewhere before undo -> must NOT write unsaved edits to disk
    const unsavedDraft = '# Title (unsaved!)\nPrefix line\n\nSuffix line\n';
    useVaultStore.getState().updateContentFromEditor(unsavedDraft);
    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    await useVaultStore.getState().undo();
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();
    expect(diskFiles.get(FILE_A)?.content).toBe(afterDelete);
    expect(useVaultStore.getState().content).toBe(unsavedDraft);

    // Case 2: even if content === savedContent, an offset-shifting full-doc change must block empty-patch splice
    const shiftedSaved = '# Longer Title Shifted\nPrefix line\n\nSuffix line\n';
    const deletionTx = {
      id: 'tx-del-shift',
      filePath: FILE_A,
      startByte: new TextEncoder().encode('# Title\nPrefix line\n').length,
      oldUtf8: 'DeleteMe',
      newUtf8: '',
      beforeHash: 'stale-before-hash',
      afterHash: 'stale-after-hash',
      timestamp: Date.now(),
      label: 'Delete text',
    };
    diskFiles.set(FILE_A, { content: shiftedSaved, sha256: nextSha('shifted') });
    useVaultStore.setState({
      content: shiftedSaved,
      savedContent: shiftedSaved,
      lastDiskContent: shiftedSaved,
      isDirty: false,
      undoStack: [deletionTx],
    });
    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    await useVaultStore.getState().undo();
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();
    expect(diskFiles.get(FILE_A)?.content).toBe(shiftedSaved);
    expect(useVaultStore.getState().content).toBe(shiftedSaved);
    expect(useVaultStore.getState().undoStack).toHaveLength(0);
  });

  it('evicts oldest clean background tabs beyond MAX_LOADED_CLEAN_BACKGROUND_TABS and clears unloaded tab strings', async () => {
    const total = MAX_LOADED_CLEAN_BACKGROUND_TABS + 4;
    const paths: string[] = [];
    const nodes: TreeNode[] = [];
    for (let i = 0; i < total; i += 1) {
      const p = `${VAULT_ROOT}/doc-${i}.md`;
      paths.push(p);
      nodes.push({
        name: `doc-${i}.md`,
        path: p,
        isDir: false,
        isMarkdown: true,
      });
      diskFiles.set(p, { content: `# Doc ${i}\nBody ${i}`, sha256: nextSha(`lru-${i}`) });
    }
    useVaultStore.setState({ tree: nodes });

    // Open doc-0 and make it dirty so it must NOT be evicted
    await useVaultStore.getState().selectFile(paths[0]);
    useVaultStore.getState().updateContentFromEditor('# Doc 0\nDirty draft');

    // Open remaining clean documents
    for (let i = 1; i < total; i += 1) {
      await useVaultStore.getState().selectFile(paths[i], { newTab: true });
    }

    const state = useVaultStore.getState();
    expect(state.activePath).toBe(paths[total - 1]);
    // Dirty tab doc-0 remains loaded
    expect(state.tabDocs[paths[0]]?.loaded).toBe(true);
    expect(state.tabDocs[paths[0]]?.isDirty).toBe(true);

    // Clean background loaded count is capped at MAX_LOADED_CLEAN_BACKGROUND_TABS
    const cleanLoadedBg = Object.entries(state.tabDocs).filter(
      ([p, tab]) =>
        p !== state.activePath && tab.loaded && !tab.isDirty && !tab.externalConflict
    );
    expect(cleanLoadedBg.length).toBeLessThanOrEqual(
      MAX_LOADED_CLEAN_BACKGROUND_TABS
    );

    // Oldest clean background tab (doc-1) was evicted and its full strings cleared
    expect(state.tabDocs[paths[1]]?.loaded).toBe(false);
    expect(state.tabDocs[paths[1]]?.content).toBe('');
    expect(state.tabDocs[paths[1]]?.savedContent).toBe('');
    expect(state.tabDocs[paths[1]]?.lastDiskContent).toBe('');

    // handleExternalFileChange on clean loaded background tab also clears retained strings
    const recentCleanBg = paths[total - 2];
    expect(state.tabDocs[recentCleanBg]?.loaded).toBe(true);
    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'modified', path: recentCleanBg }]);
    const afterExternal = useVaultStore.getState().tabDocs[recentCleanBg];
    expect(afterExternal?.loaded).toBe(false);
    expect(afterExternal?.content).toBe('');
    expect(afterExternal?.savedContent).toBe('');
    expect(afterExternal?.lastDiskContent).toBe('');
  });

  it('maintains stable dirtyTabPaths array reference and hasAnyDirtyTab across vaultStore updates', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().setViewMode('source');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().setViewMode('source');

    const initialDirtyPaths = useVaultStore.getState().dirtyTabPaths;
    expect(initialDirtyPaths).toEqual([]);
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(false);

    // Unrelated update keeps exact previous array reference
    useVaultStore.getState().notifyStatus('ping');
    expect(useVaultStore.getState().dirtyTabPaths).toBe(initialDirtyPaths);

    // Marking FILE_B dirty updates dirtyTabPaths & hasAnyDirtyTab
    useVaultStore.getState().updateContentFromEditor('# B\nFirst edit');
    const afterFirstEdit = useVaultStore.getState().dirtyTabPaths;
    expect(afterFirstEdit).toEqual([FILE_B]);
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);
    expect(afterFirstEdit).not.toBe(initialDirtyPaths);

    // Subsequent edits on already-dirty FILE_B preserve the exact same dirtyTabPaths reference
    useVaultStore.getState().updateContentFromEditor('# B\nSecond edit');
    expect(useVaultStore.getState().dirtyTabPaths).toBe(afterFirstEdit);
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);

    // Making FILE_A dirty too produces sorted [FILE_A, FILE_B]
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nDirty A');
    const bothDirty = useVaultStore.getState().dirtyTabPaths;
    expect(bothDirty).toEqual([FILE_A, FILE_B]);
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);

    // Direct helper test: unchanged sorted dirty set returns the exact previous reference
    const sameMeta = syncDirtyTabMeta(bothDirty, useVaultStore.getState().tabDocs);
    expect(sameMeta.dirtyTabPaths).toBe(bothDirty);
    expect(sameMeta.hasAnyDirtyTab).toBe(true);

    // Saving FILE_A leaves only [FILE_B]
    await useVaultStore.getState().saveActiveDocument();
    expect(useVaultStore.getState().dirtyTabPaths).toEqual([FILE_B]);
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);

    // Saving FILE_B clears dirtyTabPaths and hasAnyDirtyTab
    await useVaultStore.getState().selectFile(FILE_B);
    await useVaultStore.getState().saveActiveDocument();
    expect(useVaultStore.getState().dirtyTabPaths).toEqual([]);
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(false);
  });

  it('skips saveActiveDocument in read mode and flushes unsynced editor hooks before external conflict check', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.setState({ viewMode: 'read' });
    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    await useVaultStore.getState().saveActiveDocument();
    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();

    // Simulate an editor with unsynced typing inside its 150ms debounce window
    useVaultStore.setState({ viewMode: 'source' });
    let pendingTypedDraft: string | null = '# A\nTyped within 150ms';
    const unregister = useVaultStore.getState().registerBeforeFlushHook((targetPath) => {
      if ((!targetPath || targetPath === FILE_A) && pendingTypedDraft !== null) {
        const draft = pendingTypedDraft;
        pendingTypedDraft = null;
        useVaultStore.getState().updateTabContent(FILE_A, draft);
      }
    });

    try {
      diskFiles.set(FILE_A, {
        content: '# A\nExternal concurrent write',
        sha256: 'sha-ext-concurrent',
      });
      await useVaultStore.getState().handleExternalFileChange([
        {
          kind: 'modified',
          vaultRoot: VAULT_ROOT,
          path: FILE_A,
          relPath: 'a.md',
          sha256: 'sha-ext-concurrent',
        },
      ]);

      const state = useVaultStore.getState();
      expect(state.content).toBe('# A\nTyped within 150ms');
      expect(state.isDirty).toBe(true);
      expect(state.externalConflict).toEqual({
        diskContent: '# A\nExternal concurrent write',
      });
    } finally {
      unregister();
    }
  });

  it('skips redundant startup readDocument after watchVault binds when statVaultFile reports unchanged sha256, and re-reads when changed', async () => {
    vi.mocked(bridge.openVault).mockImplementation(async (path: string) => ({
      rootPath: path,
      name: path.split('/').pop() || 'vault',
      isIcloudDrive: false,
    }));
    vi.mocked(bridge.watchVault).mockResolvedValue(() => {});

    window.localStorage.setItem(
      'beread.prefs.v1',
      JSON.stringify({
        vaultPath: VAULT_ROOT,
        activePath: FILE_A,
        openTabs: [FILE_A],
        pinnedTabs: [],
      })
    );

    const shaInitial = nextSha('startup-same');
    diskFiles.set(FILE_A, { content: '# A\nInitial', sha256: shaInitial });
    vi.mocked(bridge.statVaultFile).mockResolvedValueOnce({
      path: FILE_A,
      relPath: 'a.md',
      sha256: shaInitial,
      byteLen: 12,
      modifiedMs: 1000,
      isIcloudPlaceholder: false,
    });
    vi.mocked(bridge.readDocument).mockClear();

    await useVaultStore.getState().initVault(VAULT_ROOT);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(bridge.readDocument).toHaveBeenCalledTimes(1);
    expect(bridge.statVaultFile).toHaveBeenCalledWith(FILE_A);

    // Now simulate an external edit happening between speculative read and watchVault binding
    const shaChanged = nextSha('startup-changed');
    let resolveWatch!: (unlisten: () => void) => void;
    vi.mocked(bridge.watchVault).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWatch = resolve;
        })
    );
    vi.mocked(bridge.statVaultFile).mockResolvedValueOnce({
      path: FILE_A,
      relPath: 'a.md',
      sha256: shaChanged,
      byteLen: 20,
      modifiedMs: 2000,
      isIcloudPlaceholder: false,
    });
    vi.mocked(bridge.readDocument).mockClear();

    await useVaultStore.getState().initVault(VAULT_ROOT);
    expect(bridge.readDocument).toHaveBeenCalledTimes(1);

    // External edit lands on disk before watcher binds
    diskFiles.set(FILE_A, { content: '# A\nChanged on disk', sha256: shaChanged });
    resolveWatch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(bridge.readDocument).toHaveBeenCalledTimes(2);
    expect(useVaultStore.getState().content).toBe('# A\nChanged on disk');
  });

  it('suppresses duplicate watcher listVaultTree reload within 800ms after local tree mutations already reflected in tree', async () => {
    vi.useFakeTimers();
    try {
      const createdPath = `${VAULT_ROOT}/created.md`;
      vi.mocked(bridge.createVaultFile).mockImplementationOnce(async () => {
        diskFiles.set(createdPath, { content: '', sha256: nextSha('created') });
        mockTree = [
          ...mockTree,
          { name: 'created.md', path: createdPath, isDir: false, isMarkdown: true },
        ];
        return { path: createdPath, sha256: diskFiles.get(createdPath)!.sha256 };
      });

      await useVaultStore.getState().createNote('created.md');
      vi.mocked(bridge.listVaultTree).mockClear();

      // Echoed watcher event for the just-created note is suppressed
      await useVaultStore.getState().handleExternalFileChange([
        { kind: 'created', path: createdPath, vaultRoot: VAULT_ROOT },
      ]);
      expect(bridge.listVaultTree).not.toHaveBeenCalled();

      // Mixed batch containing an external path still refreshes tree
      await useVaultStore.getState().handleExternalFileChange([
        { kind: 'created', path: createdPath, vaultRoot: VAULT_ROOT },
        { kind: 'created', path: `${VAULT_ROOT}/external.md`, vaultRoot: VAULT_ROOT },
      ]);
      expect(bridge.listVaultTree).toHaveBeenCalledTimes(1);

      // Delete mutation suppresses echoed deleted event when absent from tree
      vi.mocked(bridge.deleteVaultEntry).mockImplementationOnce(async (p: string) => {
        diskFiles.delete(p);
        mockTree = mockTree.filter((n) => n.path !== p);
      });
      await useVaultStore.getState().deleteEntry(createdPath);
      vi.mocked(bridge.listVaultTree).mockClear();

      await useVaultStore.getState().handleExternalFileChange([
        { kind: 'deleted', path: createdPath, vaultRoot: VAULT_ROOT },
      ]);
      expect(bridge.listVaultTree).not.toHaveBeenCalled();

      // After 800ms window expires, watcher event triggers listVaultTree again
      vi.advanceTimersByTime(850);
      await useVaultStore.getState().handleExternalFileChange([
        { kind: 'deleted', path: createdPath, vaultRoot: VAULT_ROOT },
      ]);
      expect(bridge.listVaultTree).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('updateTabContent on a background tab updates only that tab without overwriting active tab', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });

    useVaultStore.getState().updateContentFromEditor('# B\nActive draft B');
    useVaultStore.getState().updateTabContent(FILE_A, '# A\nFlushed bg edit A');

    const state = useVaultStore.getState();
    expect(state.activePath).toBe(FILE_B);
    expect(state.content).toBe('# B\nActive draft B');
    expect(state.isDirty).toBe(true);
    expect(state.tabDocs[FILE_A]?.content).toBe('# A\nFlushed bg edit A');
    expect(state.tabDocs[FILE_A]?.isDirty).toBe(true);

    // Reverting background tab back to savedContent clears only its isDirty flag
    const savedA = useVaultStore.getState().tabDocs[FILE_A]!.savedContent;
    useVaultStore.getState().updateTabContent(FILE_A, savedA);
    expect(useVaultStore.getState().tabDocs[FILE_A]?.isDirty).toBe(false);
    expect(useVaultStore.getState().content).toBe('# B\nActive draft B');
    expect(useVaultStore.getState().isDirty).toBe(true);
  });

  it('keeps pinned tabs loaded and preserves undoStack on evicted clean tabs during LRU eviction', async () => {
    const total = MAX_LOADED_CLEAN_BACKGROUND_TABS + 5;
    const paths: string[] = [];
    const nodes: TreeNode[] = [];
    for (let i = 0; i < total; i += 1) {
      const p = `${VAULT_ROOT}/lru-pin-${i}.md`;
      paths.push(p);
      nodes.push({
        name: `lru-pin-${i}.md`,
        path: p,
        isDir: false,
        isMarkdown: true,
      });
      diskFiles.set(p, {
        content: `# PinDoc ${i}\nBody ${i}`,
        sha256: nextSha(`lru-pin-${i}`),
      });
    }
    useVaultStore.setState({ tree: nodes });

    // Open doc-0 and pin it so it must never be evicted
    await useVaultStore.getState().selectFile(paths[0]);
    useVaultStore.getState().togglePinTab(paths[0]);

    // Open doc-1 (unpinned) and attach undoStack / redoStack / pageWidth so eviction preserves them
    await useVaultStore.getState().selectFile(paths[1]);
    const txDoc1: UndoTransaction = {
      id: 'tx-lru-doc-1',
      filePath: paths[1],
      startByte: 0,
      oldUtf8: '# PinDoc 1',
      newUtf8: '# PinDoc 1 v2',
      beforeContent: '# PinDoc 1\nBody 1',
      afterContent: '# PinDoc 1 v2\nBody 1',
      timestamp: 2000,
      label: 'Edit PinDoc 1',
    };
    useVaultStore.setState((state) => ({
      undoStack: [txDoc1],
      tabDocs: {
        ...state.tabDocs,
        [paths[1]]: {
          ...state.tabDocs[paths[1]],
          undoStack: [txDoc1],
          pageWidth: 'wide',
        },
      },
    }));

    // Open remaining clean tabs to trigger LRU eviction
    for (let i = 2; i < total; i += 1) {
      await useVaultStore.getState().selectFile(paths[i], { newTab: true });
    }

    const afterEvict = useVaultStore.getState();
    // Pinned tab doc-0 was NOT evicted
    expect(afterEvict.tabDocs[paths[0]]?.loaded).toBe(true);
    expect(afterEvict.tabDocs[paths[0]]?.content).toBe('# PinDoc 0\nBody 0');

    // Oldest unpinned clean tab doc-1 was evicted, but undoStack & pageWidth survived
    expect(afterEvict.tabDocs[paths[1]]?.loaded).toBe(false);
    expect(afterEvict.tabDocs[paths[1]]?.content).toBe('');
    expect(afterEvict.tabDocs[paths[1]]?.undoStack).toEqual([txDoc1]);
    expect(afterEvict.tabDocs[paths[1]]?.pageWidth).toBe('wide');

    // Re-selecting evicted doc-1 restores its preserved undoStack
    await useVaultStore.getState().selectFile(paths[1]);
    expect(useVaultStore.getState().undoStack).toEqual([txDoc1]);
  });

  it('openInPageFind without seedQuery clears stale seedQuery instead of reusing it', () => {
    useVaultStore.getState().openInPageFind({ seedQuery: 'stale-term' });
    expect(useVaultStore.getState().inPageFind.seedQuery).toBe('stale-term');

    useVaultStore.getState().openInPageFind();
    expect(useVaultStore.getState().inPageFind.open).toBe(true);
    expect(useVaultStore.getState().inPageFind.showReplace).toBe(false);
    expect(useVaultStore.getState().inPageFind.seedQuery).toBe('');

    useVaultStore.getState().openInPageFind({ seedQuery: 'another-term' });
    expect(useVaultStore.getState().inPageFind.seedQuery).toBe('another-term');

    useVaultStore.getState().openInPageFind({ showReplace: true });
    expect(useVaultStore.getState().inPageFind.showReplace).toBe(true);
    expect(useVaultStore.getState().inPageFind.seedQuery).toBe('');
  });

  it('preserves undoStack across replaced tabs, drops stale out-of-order selectFile, reuses unpinned slot from pinned tab, and forwards createNote newTab', async () => {
    // 1. Finding 1: Edit & auto-save A on replacement -> open B -> return to A -> undo works
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nEdited before switch');
    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_B]);

    await useVaultStore.getState().selectFile(FILE_A);
    expect(useVaultStore.getState().content).toBe('# A\nEdited before switch');
    expect(useVaultStore.getState().undoStack.length).toBe(1);
    await useVaultStore.getState().undo();
    expect(useVaultStore.getState().content).toBe('# Note A\nBody A\n');

    // 2. Finding 3: Pin A, open unpinned B, focus A, then open C -> reuses B slot ([A, C])
    useVaultStore.getState().togglePinTab(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B]);
    await useVaultStore.getState().selectFile(FILE_A);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    await useVaultStore.getState().selectFile(FILE_C);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_C]);
    expect(useVaultStore.getState().activePath).toBe(FILE_C);

    // 3. Finding 2: Out-of-order concurrent selectFile(B) finishing after selectFile(NESTED) is ignored
    useVaultStore.getState().togglePinTab(FILE_A); // unpin A
    await useVaultStore.getState().closeTab(FILE_A);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_C]);

    let resolveSlowB!: (doc: { path: string; content: string; sha256: string }) => void;
    const origRead = vi.mocked(bridge.readDocument).getMockImplementation()!;
    vi.mocked(bridge.readDocument).mockImplementation((targetPath: string) => {
      if (targetPath === FILE_B) {
        return new Promise((resolve) => {
          resolveSlowB = resolve;
        });
      }
      return origRead(targetPath);
    });

    const pSlowB = useVaultStore.getState().selectFile(FILE_B);
    await Promise.resolve();
    const pFastNested = useVaultStore.getState().selectFile(FILE_NESTED);
    await pFastNested;
    expect(useVaultStore.getState().activePath).toBe(FILE_NESTED);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_NESTED]);

    resolveSlowB({
      path: FILE_B,
      content: '# B\nHello B',
      sha256: diskFiles.get(FILE_B)!.sha256,
    });
    await pSlowB;
    expect(useVaultStore.getState().activePath).toBe(FILE_NESTED);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_NESTED]);
    vi.mocked(bridge.readDocument).mockImplementation(origRead);

    // 4. Finding 4: createNote('brand-new', { newTab: true }) appends a new tab without replacing active unpinned tab
    const brandNewPath = `${VAULT_ROOT}/brand-new.md`;
    vi.mocked(bridge.createVaultFile).mockImplementationOnce(async () => {
      const sha = nextSha('brand-new');
      diskFiles.set(brandNewPath, { content: '', sha256: sha });
      mockTree = [
        ...mockTree,
        { name: 'brand-new.md', path: brandNewPath, isDir: false, isMarkdown: true },
      ];
      return { path: brandNewPath, sha256: sha };
    });
    await useVaultStore.getState().createNote('brand-new', { newTab: true });
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_NESTED,
      brandNewPath,
    ]);
    expect(useVaultStore.getState().activePath).toBe(brandNewPath);
  });

  it('remembers per-page viewMode across tab switches, history navigation, initVault restore, rename, delete, and caps at 256 entries', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    expect(useVaultStore.getState().viewMode).toBe('read');

    useVaultStore.getState().setViewMode('edit');
    expect(useVaultStore.getState().viewMode).toBe('edit');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.viewMode).toBe('edit');
    expect(useVaultStore.getState().fileViewModes[FILE_A]).toBe('edit');

    // Opening unseen FILE_B defaults to 'read'
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    expect(useVaultStore.getState().viewMode).toBe('read');

    useVaultStore.getState().setViewMode('source');
    expect(useVaultStore.getState().viewMode).toBe('source');
    expect(useVaultStore.getState().fileViewModes[FILE_B]).toBe('source');

    // Switching back to FILE_A restores 'edit', and goForward restores FILE_B's 'source'
    await useVaultStore.getState().goBack();
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().viewMode).toBe('edit');

    await useVaultStore.getState().goForward();
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().viewMode).toBe('source');

    // Persists to beread.prefs.v1 and restores on initVault
    flushPrefsForTest();
    const savedPrefs = JSON.parse(
      window.localStorage.getItem('beread.prefs.v1') || '{}'
    );
    expect(savedPrefs.fileViewModes).toEqual({
      [FILE_A]: 'edit',
      [FILE_B]: 'source',
    });

    resetStore();
    await useVaultStore.getState().initVault();
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().viewMode).toBe('source');

    // Renaming FILE_B migrates fileViewModes entry
    const renamedB = `${VAULT_ROOT}/b-renamed.md`;
    diskFiles.set(renamedB, {
      content: diskFiles.get(FILE_B)!.content,
      sha256: nextSha('b-ren'),
    });
    mockTree = mockTree.map((n) =>
      n.path === FILE_B ? { ...n, name: 'b-renamed.md', path: renamedB } : n
    );
    await useVaultStore.getState().renameEntry(FILE_B, renamedB);
    expect(useVaultStore.getState().fileViewModes[FILE_B]).toBeUndefined();
    expect(useVaultStore.getState().fileViewModes[renamedB]).toBe('source');

    // Deleting renamedB prunes fileViewModes entry
    mockTree = mockTree.filter((n) => n.path !== renamedB);
    await useVaultStore.getState().deleteEntry(renamedB);
    expect(useVaultStore.getState().fileViewModes[renamedB]).toBeUndefined();
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().viewMode).toBe('edit');

    // Cap fileViewModes at 256 most-recent entries
    const overflowModes: Record<string, 'read' | 'edit' | 'source' | 'split'> = {};
    for (let i = 0; i < 260; i += 1) {
      overflowModes[`${VAULT_ROOT}/page-${i}.md`] = 'edit';
    }
    useVaultStore.setState({ fileViewModes: overflowModes });
    useVaultStore.getState().setViewMode('split');
    const keys = Object.keys(useVaultStore.getState().fileViewModes);
    expect(keys.length).toBe(256);
    expect(useVaultStore.getState().fileViewModes[FILE_A]).toBe('split');
    expect(useVaultStore.getState().fileViewModes[`${VAULT_ROOT}/page-0.md`]).toBeUndefined();
  });

  it('manages per-vault sync configs, addVaultFromPicker, and syncVaultGit', async () => {
    const OTHER_VAULT = '/other-vault';
    // Defaults to 'local' when not a known git repo
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 'local',
    });

    // Detects git repo from active gitStatus or vaultSummaries
    useVaultStore.setState({
      gitStatus: {
        isRepo: true,
        branch: 'main',
        dirtyCount: 0,
        ahead: 0,
        behind: 0,
      },
      vaultSummaries: {
        [OTHER_VAULT]: {
          path: OTHER_VAULT,
          rootPath: OTHER_VAULT,
          name: 'other-vault',
          exists: true,
          isIcloudDrive: false,
          gitStatus: {
            isRepo: true,
            branch: 'main',
            dirtyCount: 1,
            ahead: 0,
            behind: 0,
          },
        },
      },
    });
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 'git',
    });
    expect(useVaultStore.getState().getVaultSyncConfig(OTHER_VAULT)).toEqual({
      mode: 'git',
    });

    // Explicit override & ignoring 's3'
    useVaultStore.getState().setVaultSyncMode(`${VAULT_ROOT}/`, 'local');
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 'local',
    });
    useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 's3');
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 'local',
    });

    // Setting active vault to 'git' refreshes git status & persists
    vi.mocked(bridge.gitStatus).mockClear();
    useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 'git');
    expect(bridge.gitStatus).toHaveBeenCalled();
    flushPrefsForTest();
    const persisted = JSON.parse(
      window.localStorage.getItem('beread.prefs.v1') || '{}'
    );
    expect(persisted.vaultSyncConfigs[VAULT_ROOT]).toEqual({ mode: 'git' });

    // addVaultFromPicker with switchTo: false registers vault in recentPaths without switching
    vi.mocked(bridge.pickVaultFolder).mockResolvedValueOnce(OTHER_VAULT);
    const added = await useVaultStore
      .getState()
      .addVaultFromPicker({ switchTo: false });
    expect(added).toBe(OTHER_VAULT);
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);
    expect(useVaultStore.getState().recentPaths).toContain(OTHER_VAULT);
    expect(bridge.inspectVaults).toHaveBeenCalled();

    // syncVaultGit targets specific vaultPath and refreshes vaultSummaries
    vi.mocked(bridge.gitSync).mockClear();
    vi.mocked(bridge.inspectVaults).mockClear();
    const syncRes = await useVaultStore
      .getState()
      .syncVaultGit(OTHER_VAULT, 'sync other');
    expect(syncRes?.summary).toBe('ok');
    expect(bridge.gitSync).toHaveBeenCalledWith('sync other', OTHER_VAULT);
    expect(bridge.inspectVaults).toHaveBeenCalled();
  });

  it('manages scratchFiles (临时工作区), routes in-vault vs external paths, handles __scratch__ watcher events, and drains startup opened files', async () => {
    const EXT_FILE = '/Users/reader/Desktop/loose-note.md';
    const EXT_FILE_2 = '/Users/reader/Downloads/second.markdown';
    diskFiles.set(EXT_FILE, {
      content: '# Loose Note\nExternal body',
      sha256: nextSha('ext-1'),
    });
    diskFiles.set(EXT_FILE_2, {
      content: '# Second Loose\nBody 2',
      sha256: nextSha('ext-2'),
    });

    // In-vault path passed to addScratchFiles routes to selectFile without adding to scratchFiles
    const inVaultRes = await useVaultStore
      .getState()
      .addScratchFiles([FILE_A], { activateFirst: true });
    expect(inVaultRes).toEqual([FILE_A]);
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().scratchFiles).toEqual([]);
    expect(useVaultStore.getState().isScratchFile(FILE_A)).toBe(false);

    // External .md path registers into scratchFiles & activates
    const extRes = await useVaultStore
      .getState()
      .addScratchFiles([EXT_FILE, '/Users/reader/Desktop/ignore.png'], {
        activateFirst: true,
        openInTab: true,
      });
    expect(extRes).toEqual([EXT_FILE]);
    expect(useVaultStore.getState().isScratchFile(EXT_FILE)).toBe(true);
    expect(useVaultStore.getState().scratchFiles).toEqual([EXT_FILE]);
    expect(useVaultStore.getState().scratchFileEntries[EXT_FILE]?.name).toBe(
      'loose-note.md'
    );
    expect(useVaultStore.getState().activePath).toBe(EXT_FILE);
    expect(useVaultStore.getState().content).toBe('# Loose Note\nExternal body');
    expect(bridge.watchExternalFiles).toHaveBeenCalledWith([EXT_FILE]);

    // Selecting an unregistered external .md directly auto-registers it into scratchFiles
    await useVaultStore.getState().selectFile(EXT_FILE_2, { newTab: true });
    expect(useVaultStore.getState().isScratchFile(EXT_FILE_2)).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(EXT_FILE_2);

    // Watcher events with vaultRoot === '__scratch__' reload scratch file without refreshing vault tree
    let watchHandler: ((events: DiskChangeEvent[]) => void) | null = null;
    vi.mocked(bridge.watchVault).mockImplementationOnce(async (_root, cb) => {
      watchHandler = cb;
      return () => {};
    });
    vi.mocked(bridge.takePendingOpenedFiles).mockResolvedValueOnce([]);
    flushPrefsForTest();
    await useVaultStore.getState().initVault(VAULT_ROOT);
    await useVaultStore.getState().selectFile(EXT_FILE);
    vi.mocked(bridge.listVaultTree).mockClear();

    diskFiles.set(EXT_FILE, {
      content: '# Loose Note\nUpdated externally',
      sha256: nextSha('ext-1-v2'),
    });
    expect(watchHandler).not.toBeNull();
    watchHandler!([
      {
        kind: 'modified',
        path: EXT_FILE,
        vaultRoot: '__scratch__',
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useVaultStore.getState().content).toBe(
      '# Loose Note\nUpdated externally'
    );
    expect(bridge.listVaultTree).not.toHaveBeenCalled();

    // removeScratchFile closes tab, removes from scratchFiles, unregisters & updates watcher
    await useVaultStore.getState().removeScratchFile(EXT_FILE);
    expect(useVaultStore.getState().isScratchFile(EXT_FILE)).toBe(false);
    expect(useVaultStore.getState().openTabs).not.toContain(EXT_FILE);
    expect(bridge.unregisterExternalFile).toHaveBeenCalledWith(EXT_FILE);
    expect(bridge.watchExternalFiles).toHaveBeenLastCalledWith([EXT_FILE_2]);

    // Startup drains bridge.takePendingOpenedFiles() into scratchFiles
    const PENDING_EXT = '/Users/reader/Desktop/opened-from-finder.md';
    diskFiles.set(PENDING_EXT, {
      content: '# From Finder\nHello',
      sha256: nextSha('finder'),
    });
    resetStore();
    vi.mocked(bridge.takePendingOpenedFiles).mockResolvedValueOnce([
      PENDING_EXT,
    ]);
    await useVaultStore.getState().initVault(VAULT_ROOT);
    expect(useVaultStore.getState().isScratchFile(PENDING_EXT)).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(PENDING_EXT);
    expect(useVaultStore.getState().content).toBe('# From Finder\nHello');

    // If closing a dirty scratch tab fails to save, removeScratchFile aborts without unregistering or dropping watcher
    useVaultStore.getState().updateContentFromEditor('# From Finder\nUnsaved edit');
    expect(useVaultStore.getState().isDirty).toBe(true);
    vi.mocked(bridge.unregisterExternalFile).mockClear();
    vi.mocked(bridge.watchExternalFiles).mockClear();
    vi.mocked(bridge.patchDocumentBytes).mockRejectedValueOnce(
      new Error('DISK_FULL')
    );
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('DISK_FULL')
    );

    await useVaultStore.getState().removeScratchFile(PENDING_EXT);

    expect(useVaultStore.getState().openTabs).toContain(PENDING_EXT);
    expect(useVaultStore.getState().isScratchFile(PENDING_EXT)).toBe(true);
    expect(bridge.unregisterExternalFile).not.toHaveBeenCalled();
    expect(bridge.watchExternalFiles).not.toHaveBeenCalledWith([]);
  });

  it('tracks sidebarWorkspaceMode cleanly without mutating vaultPath, switches on picker only, resets on switchVault, and stops clearScratchFiles on dirty failure', async () => {
    const EXT_A = '/Users/reader/Desktop/draft-a.md';
    const EXT_B = '/Users/reader/Documents/draft-b.md';
    const OTHER_VAULT = '/Users/reader/other-vault';
    diskFiles.set(EXT_A, { content: '# Draft A\nBody A', sha256: nextSha('ext-a') });
    diskFiles.set(EXT_B, { content: '# Draft B\nBody B', sha256: nextSha('ext-b') });

    // Defaults to 'vault' and background addScratchFiles leaves mode untouched
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');
    await useVaultStore.getState().addScratchFiles([EXT_A], {
      activateFirst: true,
      openInTab: true,
    });
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);

    // openScratchFilesFromPicker switches sidebarWorkspaceMode to 'scratch' without changing vaultPath
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(true);
    vi.mocked(openDialog).mockResolvedValueOnce([EXT_B]);
    await useVaultStore.getState().openScratchFilesFromPicker();
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('scratch');
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);
    expect(useVaultStore.getState().scratchFiles).toEqual([EXT_A, EXT_B]);

    // Selecting an in-vault file keeps sidebarWorkspaceMode sticky on 'scratch'
    await useVaultStore.getState().selectFile(FILE_A, { newTab: true });
    expect(useVaultStore.getState().activePath).toBe(FILE_A);
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('scratch');

    // switchVault to the active Vault resets sidebarWorkspaceMode back to 'vault'
    await useVaultStore.getState().switchVault(VAULT_ROOT);
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');

    // Switching back to 'scratch' and then switchVault to another Vault resets mode to 'vault'
    useVaultStore.getState().setSidebarWorkspaceMode('scratch');
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('scratch');
    const OTHER_FILE = `${OTHER_VAULT}/other.md`;
    diskFiles.set(OTHER_FILE, { content: '# Other\nBody', sha256: nextSha('other-v1') });
    vi.mocked(bridge.listVaultTree).mockResolvedValueOnce([
      { name: 'other.md', path: OTHER_FILE, isDir: false, isMarkdown: true },
    ]);
    await useVaultStore.getState().switchVault(OTHER_VAULT);
    expect(useVaultStore.getState().vaultPath).toBe(OTHER_VAULT);
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');

    // clearScratchFiles removes clean files and stops on an unsaved dirty file that fails to save
    await useVaultStore.getState().selectFile(EXT_A, { newTab: true });
    useVaultStore.getState().setViewMode('source');
    useVaultStore.getState().updateContentFromEditor('# Draft A\nUnsaved dirty edit');
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(new Error('DISK_FULL'));

    await useVaultStore.getState().clearScratchFiles();
    expect(useVaultStore.getState().scratchFiles).toEqual([EXT_A, EXT_B]);

    // Once saved cleanly, clearScratchFiles removes all scratch files
    await useVaultStore.getState().saveActiveDocument();
    await useVaultStore.getState().clearScratchFiles();
    expect(useVaultStore.getState().scratchFiles).toEqual([]);
  });
});
