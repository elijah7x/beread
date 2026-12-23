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
  s3GetVaultConfig: vi.fn(),
  s3SaveVaultConfig: vi.fn(),
  s3DeleteVaultConfig: vi.fn(),
  s3TestConnection: vi.fn(),
  s3ListBuckets: vi.fn(),
  s3SyncVault: vi.fn(),
  s3GetVaultStatus: vi.fn(),
  s3ExportSyncKey: vi.fn(),
  s3ParseSmartPaste: vi.fn(),
  s3UnlockE2eeVault: vi.fn(),
  s3LockE2eeVault: vi.fn(),
  s3ChangeE2eePassphrase: vi.fn(),
  s3MigrateVaultToE2ee: vi.fn(),
  s3CleanupLegacyPlaintext: vi.fn(),
  pickVaultFolder: vi.fn(),
  pickLocalVaultOrFiles: vi.fn(),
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
import { resolveShortcut } from '../utils/shortcuts';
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
  S3_AUTO_SYNC_DEBOUNCE_MS,
  S3_INITIAL_SYNC_STALE_MS,
  setTabEditorViewState,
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
    s3Statuses: {},
    fileViewModes: {},
    scratchFiles: [],
    scratchFileEntries: {},
    sidebarWorkspaceMode: 'vault',
    isVaultSwitcherOpen: false,
    isSwitchingVault: false,
    needsOnboarding: false,
    vaultUnavailable: null,
    tree: mockTree,
    openTabs: [],
    pinnedTabs: [],
    tabDocs: {},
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
    shortcutOverrides: {},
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
    fileRevisionSeq: 0,
    fileRevisionByPath: {},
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
    vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
      configured: false,
      provider: null,
      bucket: '',
      prefix: '',
      autoSyncEnabled: false,
      lastSyncedAtMs: null,
      trackedFileCount: 0,
    });
    vi.mocked(bridge.s3SyncVault).mockResolvedValue({
      uploadedCount: 0,
      downloadedCount: 0,
      deletedLocalCount: 0,
      deletedRemoteCount: 0,
      conflictCount: 0,
      conflictPaths: [],
      modifiedLocalPaths: [],
      deletedLocalPaths: [],
      lastSyncedAtMs: 1700000000000,
      summary: 'S3 已是最新',
    });
    vi.mocked(bridge.s3DeleteVaultConfig).mockResolvedValue(undefined);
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

  it('normalizeTabOrder preserves in-place order, drops empty entries, and deduplicates', () => {
    expect(
      normalizeTabOrder([FILE_A, FILE_B, FILE_C, FILE_B], [FILE_C, FILE_A])
    ).toEqual([FILE_A, FILE_B, FILE_C]);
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

  it('togglePinTab toggles pinned membership in-place without reordering openTabs', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    useVaultStore.getState().togglePinTab(FILE_C);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_C]);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B, FILE_C]);

    useVaultStore.getState().togglePinTab(FILE_B);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B, FILE_C]);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B, FILE_C]);

    // Unpin C
    useVaultStore.getState().togglePinTab(FILE_C);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B]);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B, FILE_C]);

    // No-op on unopened tab
    useVaultStore.getState().togglePinTab(FILE_NESTED);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B]);
    expect(useVaultStore.getState().openTabs).toEqual([FILE_A, FILE_B, FILE_C]);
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

  describe('edits typed while an async tab operation is running', () => {
    // Stands in for a mounted editor whose debounced text has not reached the store yet.
    let pending: string | null = null;
    let unregister: () => void = () => {};
    beforeEach(() => {
      pending = null;
      unregister = useVaultStore.getState().registerBeforeFlushHook(() => {
        if (pending !== null && useVaultStore.getState().updateContentFromEditor(pending) !== false) pending = null;
      });
    });
    afterEach(() => unregister());

    const typeDuringNextWrite = (text: string) => {
      vi.mocked(bridge.writeDocumentAtomic).mockImplementationOnce(async (path: string, content: string) => {
        pending = text;
        const sha256 = nextSha('w');
        diskFiles.set(path, { content, sha256 });
        return { path, sha256 };
      });
    };

    it('closeTab keeps the tab open with text that only the editor holds', async () => {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().updateContentFromEditor('# A\nFirst');
      typeDuringNextWrite('# A\nFirst and more');
      await useVaultStore.getState().closeTab(FILE_A);
      expect(useVaultStore.getState().openTabs).toContain(FILE_A);
      expect(useVaultStore.getState().content).toBe('# A\nFirst and more');
    });

    it('closeOtherTabs keeps the active tab when it gains text during the save', async () => {
      await useVaultStore.getState().selectFile(FILE_B);
      await useVaultStore.getState().selectFile(FILE_A, { newTab: true });
      useVaultStore.getState().updateContentFromEditor('# A\nFirst');
      typeDuringNextWrite('# A\nFirst and more');
      await useVaultStore.getState().closeOtherTabs(FILE_B);
      expect(useVaultStore.getState().openTabs).toContain(FILE_A);
      expect(useVaultStore.getState().content).toBe('# A\nFirst and more');
    });

    it('conflict reload also backs up text typed after the first backup', async () => {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().updateContentFromEditor('# A\nLocal');
      diskFiles.set(FILE_A, { content: '# A\nDisk', sha256: nextSha('disk') });
      await useVaultStore.getState().handleExternalFileChange([{ kind: 'modified', path: FILE_A }]);
      vi.mocked(bridge.saveUnsavedBackup).mockClear();
      vi.mocked(bridge.saveUnsavedBackup).mockImplementationOnce(async () => {
        pending = '# A\nLocal and more';
        return 'backup-1';
      });
      await useVaultStore.getState().resolveExternalConflict('reload');
      expect(vi.mocked(bridge.saveUnsavedBackup).mock.calls.map((c) => c[1])).toEqual([
        '# A\nLocal',
        '# A\nLocal and more',
      ]);
      expect(useVaultStore.getState().content).toBe('# A\nDisk');
    });

    it('vault switch saves the last edits, then locks the editor until it finishes', async () => {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().updateContentFromEditor('# A\nFirst');
      typeDuringNextWrite('# A\nFirst and more');
      let lockedDuringOpen: boolean | undefined;
      vi.mocked(bridge.openVault).mockImplementationOnce(async () => {
        lockedDuringOpen = useVaultStore.getState().isVaultSwitchLocked;
        expect(useVaultStore.getState().updateContentFromEditor('too late')).toBe(false);
        throw new Error('cannot open');
      });
      await useVaultStore.getState().initVault('/broken-vault');
      expect(diskFiles.get(FILE_A)?.content).toBe('# A\nFirst and more');
      expect(lockedDuringOpen).toBe(true);
      expect(useVaultStore.getState().isVaultSwitchLocked).toBe(false);
      expect(useVaultStore.getState().updateContentFromEditor('# A\nstill editable')).toBe(true);
    });
  });

  it('undo/redo applies completion to originating tab if user switched tabs mid-write', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_A);

    useVaultStore.getState().updateContentFromEditor('# A\nEdited A');
    const saved = await useVaultStore.getState().saveDocumentSurgical();
    expect(saved).toBe(true);
    expect(useVaultStore.getState().undoStack).toHaveLength(1);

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
      expect(useVaultStore.getState().statusMessage).toContain('无法打开文件');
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
    // Active is FILE_C (pinned in-place), openTabs = [FILE_A, FILE_B, FILE_C]; switch active to FILE_B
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
        openTabs: [FILE_A, FILE_B, FILE_C],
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
    expect(stateA.openTabs).toEqual([FILE_B, FILE_C]);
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

  it('reorderTabs reorders tabs freely across pinned and unpinned tabs while preserving pinnedTabs membership', async () => {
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

    // Cross-pin reordering moves pinned/unpinned tabs freely and syncs pinnedTabs order
    useVaultStore.getState().reorderTabs(FILE_A, FILE_C, true);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_B,
      FILE_C,
      FILE_A,
      FILE_NESTED,
    ]);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B, FILE_A]);

    useVaultStore.getState().reorderTabs(FILE_C, FILE_B);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_C,
      FILE_B,
      FILE_A,
      FILE_NESTED,
    ]);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B, FILE_A]);

    useVaultStore.getState().reorderTabs(FILE_NESTED, FILE_B, true);
    expect(useVaultStore.getState().openTabs).toEqual([
      FILE_C,
      FILE_B,
      FILE_NESTED,
      FILE_A,
    ]);
    expect(useVaultStore.getState().pinnedTabs).toEqual([FILE_B, FILE_A]);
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
      beforeHash: 'stale-before',
      afterHash: 'stale-after',
      timestamp: Date.now(),
      label: 'Stale edit',
    };
    const staleRedoTx: UndoTransaction = {
      id: 'stale-redo',
      filePath: FILE_A,
      startByte: 0,
      oldUtf8: '# Note A',
      newUtf8: '# Note A v3',
      beforeHash: 'stale-before',
      afterHash: 'stale-after',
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
      expect('beforeContent' in tx).toBe(false);
      expect('afterContent' in tx).toBe(false);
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
      '外部变更后已跳过过期的撤销记录'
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

  it('tracks hasAnyDirtyTab accurately across active and background tab edits and saves', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().setViewMode('source');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().setViewMode('source');

    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(false);

    // Unrelated update keeps hasAnyDirtyTab false
    useVaultStore.getState().notifyStatus('ping');
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(false);

    // Marking FILE_B dirty flips hasAnyDirtyTab true
    useVaultStore.getState().updateContentFromEditor('# B\nFirst edit');
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);

    // Subsequent edits on already-dirty FILE_B keep hasAnyDirtyTab true
    useVaultStore.getState().updateContentFromEditor('# B\nSecond edit');
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);

    // Making FILE_A dirty too keeps hasAnyDirtyTab true
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nDirty A');
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);

    // Saving FILE_A leaves FILE_B dirty
    await useVaultStore.getState().saveActiveDocument();
    expect(useVaultStore.getState().hasAnyDirtyTab).toBe(true);

    // Saving FILE_B clears hasAnyDirtyTab
    await useVaultStore.getState().selectFile(FILE_B);
    await useVaultStore.getState().saveActiveDocument();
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

    // Explicit override including 's3' (which refreshes S3 status)
    useVaultStore.getState().setVaultSyncMode(`${VAULT_ROOT}/`, 'local');
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 'local',
    });
    vi.mocked(bridge.s3GetVaultStatus).mockClear();
    useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 's3');
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 's3',
    });
    expect(bridge.s3GetVaultStatus).toHaveBeenCalledWith(VAULT_ROOT);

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
    expect(bridge.watchExternalFiles).toHaveBeenCalledWith([EXT_FILE], expect.any(Function));

    // Selecting an unregistered external .md directly auto-registers it into scratchFiles
    await useVaultStore.getState().selectFile(EXT_FILE_2, { newTab: true });
    expect(useVaultStore.getState().isScratchFile(EXT_FILE_2)).toBe(true);
    expect(useVaultStore.getState().activePath).toBe(EXT_FILE_2);

    // Watcher events with vaultRoot === '__scratch__' reload scratch file without refreshing vault tree
    let watchHandler: ((events: DiskChangeEvent[]) => void) | null = null;
    vi.mocked(bridge.watchExternalFiles).mockImplementation(async (_paths, cb) => {
      watchHandler = cb;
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
    expect(bridge.watchExternalFiles).toHaveBeenLastCalledWith([EXT_FILE_2], expect.any(Function));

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
    // This external draft saves through the atomic path.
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

  // ── Step 1: Per-file revisions & conditional fileRevisionSeq ───────────────

  it('tracks fileRevisionByPath per absolute path and only bumps fileRevisionSeq when content actually changes', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().setViewMode('source');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().setViewMode('source');

    const startSeq = useVaultStore.getState().fileRevisionSeq;
    expect(useVaultStore.getState().fileRevisionByPath[FILE_A] ?? 0).toBe(0);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_B] ?? 0).toBe(0);

    // 1. Unchanged external event (same sha256/content as known) bumps NEITHER map nor seq
    await useVaultStore.getState().handleExternalFileChange([
      {
        kind: 'modified',
        path: FILE_B,
        relPath: 'b.md',
        sha256: useVaultStore.getState().sha256,
        vaultRoot: VAULT_ROOT,
      },
    ]);
    expect(useVaultStore.getState().fileRevisionSeq).toBe(startSeq);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_B] ?? 0).toBe(0);

    // 2. Own save on FILE_B bumps only FILE_B and fileRevisionSeq
    useVaultStore.getState().updateContentFromEditor('# B\nEdited locally');
    await useVaultStore.getState().saveActiveDocument();
    expect(useVaultStore.getState().fileRevisionByPath[FILE_B]).toBe(1);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_A] ?? 0).toBe(0);
    expect(useVaultStore.getState().fileRevisionSeq).toBe(startSeq + 1);

    // 3. Echo of own save (no sha256 in event, disk content matches saved) does NOT bump
    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'modified', path: FILE_B, vaultRoot: VAULT_ROOT }]);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_B]).toBe(1);
    expect(useVaultStore.getState().fileRevisionSeq).toBe(startSeq + 1);

    // 4. External reload on FILE_B bumps only FILE_B
    diskFiles.set(FILE_B, { content: '# B\nExternal v2', sha256: nextSha('b-v2') });
    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'modified', path: FILE_B, vaultRoot: VAULT_ROOT }]);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_B]).toBe(2);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_A] ?? 0).toBe(0);
    expect(useVaultStore.getState().fileRevisionSeq).toBe(startSeq + 2);

    // 5. HTML block patch on FILE_B bumps only FILE_B
    const htmlDoc = '<div>Hello</div>\n';
    diskFiles.set(FILE_B, { content: htmlDoc, sha256: nextSha('b-html') });
    await useVaultStore
      .getState()
      .handleExternalFileChange([{ kind: 'modified', path: FILE_B, vaultRoot: VAULT_ROOT }]);
    const seqBeforeHtml = useVaultStore.getState().fileRevisionSeq;
    const revBeforeHtml = useVaultStore.getState().fileRevisionByPath[FILE_B] ?? 0;

    await useVaultStore.getState().applyHtmlBlockPatch(
      {
        filePath: FILE_B,
        startByte: 5,
        endByte: 10,
        expectedOldUtf8: 'Hello',
        newUtf8: 'World',
      },
      'Edit div text'
    );
    expect(useVaultStore.getState().fileRevisionByPath[FILE_B]).toBe(revBeforeHtml + 1);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_A] ?? 0).toBe(0);
    expect(useVaultStore.getState().fileRevisionSeq).toBe(seqBeforeHtml + 1);

    // 6. AI write to a non-open file bumps only that file's revision
    await useVaultStore.getState().handleExternalFileChange([FILE_C]);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_C]).toBe(1);
    expect(useVaultStore.getState().fileRevisionByPath[FILE_A] ?? 0).toBe(0);
    expect(useVaultStore.getState().fileRevisionSeq).toBe(seqBeforeHtml + 2);
  });

  // ── Step 2: flushAllDirtyTabs ──────────────────────────────────────────────

  it('flushAllDirtyTabs runs beforeFlushHooks, saves active and background dirty tabs, never throws on failure, and is idempotent', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().setViewMode('source');
    useVaultStore.getState().updateContentFromEditor('# A\nDirty BG A');

    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().setViewMode('source');
    // Leave FILE_B's pending edit inside a beforeFlushHook
    let bufferedB: string | null = '# B\nBuffered active B';
    const unregister = useVaultStore.getState().registerBeforeFlushHook(() => {
      if (bufferedB !== null) {
        const next = bufferedB;
        bufferedB = null;
        useVaultStore.getState().updateTabContent(FILE_B, next);
      }
    });

    try {
      vi.mocked(bridge.writeDocumentAtomic).mockClear();
      await useVaultStore.getState().flushAllDirtyTabs();

      expect(diskFiles.get(FILE_A)?.content).toBe('# A\nDirty BG A');
      expect(diskFiles.get(FILE_B)?.content).toBe('# B\nBuffered active B');
      expect(useVaultStore.getState().isDirty).toBe(false);
      expect(useVaultStore.getState().tabDocs[FILE_A]?.isDirty).toBe(false);
      expect(useVaultStore.getState().hasAnyDirtyTab).toBe(false);

      // Calling repeatedly is a safe no-op
      vi.mocked(bridge.writeDocumentAtomic).mockClear();
      await useVaultStore.getState().flushAllDirtyTabs();
      expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();

      // Failures on one tab are logged, never thrown, and do not block saving other dirty tabs
      useVaultStore.getState().updateTabContent(FILE_A, '# A\nFail once');
      useVaultStore.getState().updateTabContent(FILE_B, '# B\nStill saves');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(bridge.writeDocumentAtomic).mockImplementation(async (p, content) => {
        if (p === FILE_A) {
          throw new Error('CONFLICT: external modification');
        }
        const sha256 = nextSha('flush-ok');
        diskFiles.set(p, { content, sha256 });
        return { path: p, sha256 };
      });
      try {
        await expect(
          useVaultStore.getState().flushAllDirtyTabs()
        ).resolves.toBeUndefined();
        expect(diskFiles.get(FILE_B)?.content).toBe('# B\nStill saves');
        expect(useVaultStore.getState().tabDocs[FILE_A]?.externalConflict).not.toBeNull();
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    } finally {
      unregister();
    }
  });

  // ── Step 3: Exact normalized path matching in handleExternalFileChange ─────

  it('handleExternalFileChange compares exact normalized paths so relPath does not match same-named files in other folders', async () => {
    const NESTED_SAME_NAME = `${FOLDER_NOTES}/a.md`;
    diskFiles.set(NESTED_SAME_NAME, {
      content: '# Nested A\nOriginal nested',
      sha256: nextSha('nested-a'),
    });
    mockTree = [
      ...makeDefaultTree(),
      { name: 'a.md', path: NESTED_SAME_NAME, isDir: false, isMarkdown: true },
    ];
    useVaultStore.setState({ tree: mockTree });

    await useVaultStore.getState().selectFile(NESTED_SAME_NAME);
    vi.mocked(bridge.readDocument).mockClear();

    // Root a.md changes with relPath 'a.md' — must NOT match /test-vault/notes/a.md
    diskFiles.set(FILE_A, {
      content: '# Root A\nChanged at root',
      sha256: nextSha('root-a-v2'),
    });
    await useVaultStore.getState().handleExternalFileChange([
      {
        kind: 'modified',
        path: FILE_A,
        relPath: 'a.md',
        vaultRoot: VAULT_ROOT,
      },
    ]);

    expect(bridge.readDocument).not.toHaveBeenCalledWith(NESTED_SAME_NAME);
    expect(useVaultStore.getState().activePath).toBe(NESTED_SAME_NAME);
    expect(useVaultStore.getState().content).toBe('# Nested A\nOriginal nested');

    // Exact path event for /test-vault/notes/a.md DOES reload it
    diskFiles.set(NESTED_SAME_NAME, {
      content: '# Nested A\nUpdated nested',
      sha256: nextSha('nested-a-v2'),
    });
    await useVaultStore.getState().handleExternalFileChange([
      {
        kind: 'modified',
        path: `${FOLDER_NOTES}//a.md`,
        relPath: 'notes/a.md',
        vaultRoot: VAULT_ROOT,
      },
    ]);
    expect(useVaultStore.getState().content).toBe('# Nested A\nUpdated nested');
  });

  // ── Step 4: No cross-tab writes across awaits ──────────────────────────────

  it('resolveExternalConflict applies reload and keep_local only to the captured target tab after switching tabs mid-await', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nLocal draft A');
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_A);

    diskFiles.set(FILE_A, { content: '# A\nDisk conflict A', sha256: nextSha('a-disk') });
    await useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT },
    ]);
    expect(useVaultStore.getState().externalConflict).toEqual({
      diskContent: '# A\nDisk conflict A',
    });

    // 1. reload: switch to FILE_B while readDocument(FILE_A) is in flight
    let resolveReloadRead!: (doc: { path: string; content: string; sha256: string }) => void;
    let markReloadReadStarted!: () => void;
    const reloadReadStarted = new Promise<void>((resolve) => {
      markReloadReadStarted = resolve;
    });
    vi.mocked(bridge.saveUnsavedBackup).mockResolvedValueOnce('/backup/a.md');
    vi.mocked(bridge.readDocument).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReloadRead = resolve;
          markReloadReadStarted();
        })
    );

    const reloadPromise = useVaultStore.getState().resolveExternalConflict('reload');
    await reloadReadStarted;
    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);

    resolveReloadRead({
      path: FILE_A,
      content: '# A\nDisk conflict A',
      sha256: nextSha('a-reloaded'),
    });
    await reloadPromise;

    // Active tab FILE_B must be untouched; FILE_A background tab received the reload
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().content).toBe('# Note B\nBody B\n');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.content).toBe('# A\nDisk conflict A');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.externalConflict).toBeNull();
    expect(useVaultStore.getState().tabDocs[FILE_A]?.isDirty).toBe(false);

    // 2. keep_local: switch to FILE_B while writeDocumentAtomic(FILE_A) is in flight
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nLocal keep A');
    diskFiles.set(FILE_A, { content: '# A\nDisk conflict A2', sha256: nextSha('a-disk2') });
    await useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT },
    ]);

    let resolveKeepWrite!: (res: { path: string; sha256: string }) => void;
    let markKeepWriteStarted!: () => void;
    const keepWriteStarted = new Promise<void>((resolve) => {
      markKeepWriteStarted = resolve;
    });
    vi.mocked(bridge.writeDocumentAtomic).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveKeepWrite = resolve;
          markKeepWriteStarted();
        })
    );
    const keepPromise = useVaultStore.getState().resolveExternalConflict('keep_local');
    await keepWriteStarted;
    await useVaultStore.getState().selectFile(FILE_B);

    resolveKeepWrite({ path: FILE_A, sha256: nextSha('a-kept') });
    await keepPromise;

    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().content).toBe('# Note B\nBody B\n');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.savedContent).toBe('# A\nLocal keep A');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.externalConflict).toBeNull();
    expect(useVaultStore.getState().tabDocs[FILE_A]?.isDirty).toBe(false);
  });

  it('syncVaultGit and syncGit apply reloaded content only to the captured tab and do not clobber a newly active tab', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_A);

    let resolveSyncRead!: (doc: { path: string; content: string; sha256: string }) => void;
    let markSyncReadStarted!: () => void;
    const syncReadStarted = new Promise<void>((resolve) => {
      markSyncReadStarted = resolve;
    });
    vi.mocked(bridge.readDocument).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSyncRead = resolve;
          markSyncReadStarted();
        })
    );

    const syncPromise = useVaultStore.getState().syncVaultGit(VAULT_ROOT, 'sync');
    await syncReadStarted;
    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);

    resolveSyncRead({
      path: FILE_A,
      content: '# A\nPulled via git',
      sha256: nextSha('a-git'),
    });
    await syncPromise;

    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().content).toBe('# Note B\nBody B\n');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.content).toBe('# A\nPulled via git');
  });

  it('applyHtmlBlockPatch applies result only to the originating tab if user switches tabs during await', async () => {
    const htmlA = '<div>Alpha</div>\n';
    diskFiles.set(FILE_A, { content: htmlA, sha256: nextSha('a-html') });
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_A);

    let resolvePatch!: (res: { path: string; sha256: string }) => void;
    let markPatchStarted!: () => void;
    const patchStarted = new Promise<void>((resolve) => {
      markPatchStarted = resolve;
    });
    vi.mocked(bridge.patchDocumentBytes).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
          markPatchStarted();
        })
    );

    const patchPromise = useVaultStore.getState().applyHtmlBlockPatch(
      {
        filePath: FILE_A,
        startByte: 5,
        endByte: 10,
        expectedOldUtf8: 'Alpha',
        newUtf8: 'Omega',
      },
      'Edit div'
    );
    await patchStarted;
    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);

    resolvePatch({ path: FILE_A, sha256: nextSha('a-patched') });
    await patchPromise;

    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().content).toBe('# Note B\nBody B\n');
    expect(useVaultStore.getState().tabDocs[FILE_A]?.content).toBe('<div>Omega</div>\n');
  });

  // ── Step 5: applyHtmlBlockPatch must not overwrite concurrent typing ───────

  it('applyHtmlBlockPatch rejects with conflict without writing when concurrent typing changed [start, end)', async () => {
    const htmlA = '<div>Hello</div>\n';
    diskFiles.set(FILE_A, { content: htmlA, sha256: nextSha('a-html-conc') });
    await useVaultStore.getState().selectFile(FILE_A);

    // Simulate concurrent typing modifying the targeted slice before patch executes
    useVaultStore.getState().updateContentFromEditor('<div>Typed</div>\n');
    vi.mocked(bridge.patchDocumentBytes).mockClear();

    await expect(
      useVaultStore.getState().applyHtmlBlockPatch(
        {
          filePath: FILE_A,
          startByte: 5,
          endByte: 10,
          expectedOldUtf8: 'Hello',
          newUtf8: 'World',
        },
        'Edit div'
      )
    ).rejects.toThrow(/CONFLICT/i);

    expect(bridge.patchDocumentBytes).not.toHaveBeenCalled();
    expect(useVaultStore.getState().content).toBe('<div>Typed</div>\n');
    expect(useVaultStore.getState().isDirty).toBe(true);
  });

  // ── Step 6: Per-path serialization & stale external event dropping ─────────

  it('serializes saves and external-change events per path and drops stale out-of-order external reads', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().setViewMode('source');
    useVaultStore.getState().updateContentFromEditor('# A\nOwn save text');

    // 1. Save in flight blocks subsequent external-change event on the same path
    let resolveSave!: (res: { path: string; sha256: string }) => void;
    const savedSha = nextSha('a-saved');
    vi.mocked(bridge.writeDocumentAtomic).mockImplementationOnce(
      async (p, content) =>
        new Promise((resolve) => {
          resolveSave = (res) => {
            diskFiles.set(p, { content, sha256: res.sha256 });
            resolve(res);
          };
        })
    );

    const savePromise = useVaultStore.getState().saveActiveDocument();
    await Promise.resolve();

    vi.mocked(bridge.readDocument).mockClear();
    const extPromise = useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT },
    ]);
    await Promise.resolve();
    // External read has NOT started yet because save is still holding FILE_A's queue
    expect(bridge.readDocument).not.toHaveBeenCalled();

    resolveSave({ path: FILE_A, sha256: savedSha });
    await Promise.all([savePromise, extPromise]);

    // After save completes, external event sees matching sha256 and does not flag conflict
    expect(useVaultStore.getState().content).toBe('# A\nOwn save text');
    expect(useVaultStore.getState().isDirty).toBe(false);
    expect(useVaultStore.getState().externalConflict).toBeNull();

    // 2. Stale earlier external read is dropped when a newer external event arrives for the same path
    let resolveRead1!: (doc: { path: string; content: string; sha256: string }) => void;
    const sha2 = nextSha('a-seq-2');
    vi.mocked(bridge.readDocument)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRead1 = resolve;
          })
      )
      .mockResolvedValueOnce({
        path: FILE_A,
        content: '# A\nLatest v2',
        sha256: sha2,
      });

    const p1 = useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT },
    ]);
    await Promise.resolve();
    const p2 = useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT },
    ]);

    // Event 1 finishes with stale content, but must be dropped because event 2 superseded its seq
    resolveRead1({
      path: FILE_A,
      content: '# A\nStale v1',
      sha256: nextSha('a-seq-1'),
    });
    await Promise.all([p1, p2]);

    expect(useVaultStore.getState().content).toBe('# A\nLatest v2');
    expect(useVaultStore.getState().sha256).toBe(sha2);
  });

  // ── Step 7: Dirty background tab becoming active mid-external-read ─────────

  it('preserves draft and surfaces externalConflict when a dirty background tab becomes active during handleExternalFileChange', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    useVaultStore.getState().updateContentFromEditor('# B\nLocal unsaved draft');
    await useVaultStore.getState().selectFile(FILE_A);
    // FILE_B is now a dirty background tab

    let resolveReadB!: (doc: { path: string; content: string; sha256: string }) => void;
    let markReadBStarted!: () => void;
    const readBStarted = new Promise<void>((resolve) => {
      markReadBStarted = resolve;
    });
    vi.mocked(bridge.readDocument).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReadB = resolve;
          markReadBStarted();
        })
    );

    const extPromise = useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_B, vaultRoot: VAULT_ROOT },
    ]);
    await readBStarted;

    // User switches to FILE_B while readDocument(FILE_B) is still in flight
    await useVaultStore.getState().selectFile(FILE_B);
    expect(useVaultStore.getState().activePath).toBe(FILE_B);
    expect(useVaultStore.getState().content).toBe('# B\nLocal unsaved draft');

    resolveReadB({
      path: FILE_B,
      content: '# B\nExternal disk edit',
      sha256: nextSha('b-ext-race'),
    });
    await extPromise;

    const state = useVaultStore.getState();
    expect(state.activePath).toBe(FILE_B);
    expect(state.content).toBe('# B\nLocal unsaved draft');
    expect(state.isDirty).toBe(true);
    expect(state.externalConflict).toEqual({
      diskContent: '# B\nExternal disk edit',
    });
    expect(state.tabDocs[FILE_B]?.externalConflict).toEqual({
      diskContent: '# B\nExternal disk edit',
    });
  });

  // ── Step 8: saveActiveDocument CONFLICT routing & empty sha256 guard ───────

  it('saveActiveDocument routes CONFLICT into externalConflict and enforces hash check when sha256 is empty except for brand-new files', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().setViewMode('source');
    useVaultStore.getState().updateContentFromEditor('# A\nUnsaved local draft');

    // 1. writeDocumentAtomic CONFLICT routes into externalConflict without losing draft
    diskFiles.set(FILE_A, {
      content: '# A\nExternal disk version',
      sha256: nextSha('a-conflict-disk'),
    });
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(
      new Error('CONFLICT: File changed on disk')
    );

    await useVaultStore.getState().saveActiveDocument();

    let state = useVaultStore.getState();
    expect(state.content).toBe('# A\nUnsaved local draft');
    expect(state.isDirty).toBe(true);
    expect(state.externalConflict).toEqual({
      diskContent: '# A\nExternal disk version',
    });

    // 2. Empty sha256 on an EXISTING file whose disk content differs must NOT call writeDocumentAtomic
    useVaultStore.setState({
      sha256: '',
      externalConflict: null,
      tabDocs: {
        ...useVaultStore.getState().tabDocs,
        [FILE_A]: {
          ...useVaultStore.getState().tabDocs[FILE_A],
          sha256: '',
          externalConflict: null,
        },
      },
    });
    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    await useVaultStore.getState().saveActiveDocument();

    expect(bridge.writeDocumentAtomic).not.toHaveBeenCalled();
    state = useVaultStore.getState();
    expect(state.content).toBe('# A\nUnsaved local draft');
    expect(state.externalConflict).toEqual({
      diskContent: '# A\nExternal disk version',
    });

    // 3. Empty sha256 on a BRAND-NEW file (readDocument throws Not found) is allowed to write
    const BRAND_NEW = `${VAULT_ROOT}/brand-new.md`;
    useVaultStore.setState({
      activePath: BRAND_NEW,
      openTabs: [BRAND_NEW],
      content: '# Brand New',
      savedContent: '',
      lastDiskContent: '',
      sha256: '',
      isDirty: true,
      externalConflict: null,
      viewMode: 'source',
      tabDocs: {
        [BRAND_NEW]: {
          path: BRAND_NEW,
          content: '# Brand New',
          savedContent: '',
          lastDiskContent: '',
          sha256: '',
          isDirty: true,
          externalConflict: null,
          undoStack: [],
          redoStack: [],
          loaded: true,
        },
      },
    });
    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    await useVaultStore.getState().saveActiveDocument();

    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      BRAND_NEW,
      '# Brand New',
      undefined
    );
    expect(useVaultStore.getState().isDirty).toBe(false);
  });

  // ── Step 9: initVault preserves restored outside-vault tabs ────────────────

  it('reloads loose files changed on disk while no vault is open, and keeps watching other outside tabs', async () => {
    const LOOSE = '/Users/reader/Desktop/loose-live.md';
    const RESTORED = '/Users/reader/Desktop/restored-tab.md';
    diskFiles.set(LOOSE, { content: '# Loose\nv1', sha256: nextSha('loose-v1') });
    diskFiles.set(RESTORED, { content: '# Restored', sha256: nextSha('restored-v1') });
    let onChanged: ((events: DiskChangeEvent[]) => void) | null = null;
    vi.mocked(bridge.watchExternalFiles).mockImplementation(async (_paths, cb) => {
      onChanged = cb;
    });
    useVaultStore.setState({ vaultPath: '', openTabs: [RESTORED], scratchFiles: [] });

    await useVaultStore.getState().addScratchFiles([LOOSE], { activateFirst: true, openInTab: true });
    expect(bridge.watchVault).not.toHaveBeenCalled();
    expect(vi.mocked(bridge.watchExternalFiles).mock.calls.at(-1)?.[0]).toEqual([LOOSE, RESTORED]);
    expect(useVaultStore.getState().content).toBe('# Loose\nv1');

    diskFiles.set(LOOSE, { content: '# Loose\nv2', sha256: nextSha('loose-v2') });
    onChanged!([{ kind: 'modified', path: LOOSE, vaultRoot: '__scratch__' }]);
    await vi.waitFor(() => expect(useVaultStore.getState().content).toBe('# Loose\nv2'));

    vi.mocked(bridge.readDocument).mockClear();
    onChanged!([{ kind: 'modified', path: '/Users/reader/Desktop/other.md', vaultRoot: '__scratch__' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.readDocument).not.toHaveBeenCalled();
  });

  it.each([
    { startup: 'no vault was ever opened', savedVault: '' },
    { startup: 'the saved vault cannot be opened', savedVault: '/Volumes/Offline/Notes' },
  ])('registers and watches saved loose files when $startup', async ({ savedVault }) => {
    const LOOSE = '/Users/reader/Desktop/saved-loose.md';
    diskFiles.set(LOOSE, { content: '# Saved\nv1', sha256: nextSha('saved-v1') });
    let onChanged: ((events: DiskChangeEvent[]) => void) | null = null;
    vi.mocked(bridge.watchExternalFiles).mockImplementation(async (_paths, cb) => {
      onChanged = cb;
    });
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(true);
    if (savedVault) vi.mocked(bridge.openVault).mockRejectedValueOnce(new Error('Disk not mounted'));
    window.localStorage.setItem(
      'beread.prefs.v1',
      JSON.stringify({ vaultPath: savedVault, scratchFiles: [LOOSE] })
    );
    useVaultStore.setState({
      vaultPath: savedVault,
      vaultName: '',
      openTabs: [],
      tabDocs: {},
      activePath: null,
      scratchFiles: [],
      scratchFileEntries: {},
    });

    expect(await useVaultStore.getState().initVault()).toBe(!savedVault);
    expect(bridge.registerExternalFiles).toHaveBeenCalledWith([LOOSE]);
    expect(bridge.watchExternalFiles).toHaveBeenCalledWith([LOOSE], expect.any(Function));
    expect(useVaultStore.getState().scratchFiles).toEqual([LOOSE]);

    await useVaultStore.getState().selectFile(LOOSE);
    expect(useVaultStore.getState().content).toBe('# Saved\nv1');
    diskFiles.set(LOOSE, { content: '# Saved\nv2', sha256: nextSha('saved-v2') });
    onChanged!([{ kind: 'modified', path: LOOSE, vaultRoot: '__scratch__' }]);
    await vi.waitFor(() => expect(useVaultStore.getState().content).toBe('# Saved\nv2'));
  });

  it('reads the restored tab on a no-vault restart, and drops tabs whose file is gone', async () => {
    const LOOSE = '/Users/reader/Desktop/restart.md';
    const GONE = '/Users/reader/Desktop/gone.md';
    diskFiles.set(LOOSE, { content: '# Restart', sha256: nextSha('restart-v1') });
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(true);
    const register = vi.mocked(bridge.registerExternalFiles).getMockImplementation()!;
    vi.mocked(bridge.registerExternalFiles).mockImplementation((paths) =>
      register(paths.filter((path) => path !== GONE))
    );
    window.localStorage.setItem(
      'beread.prefs.v1',
      JSON.stringify({ vaultPath: '', scratchFiles: [LOOSE, GONE] })
    );
    const restart = async (activePath: string, openTabs: string[]) => {
      useVaultStore.setState({
        vaultPath: '',
        vaultName: '',
        openTabs,
        pinnedTabs: [],
        tabDocs: {},
        activePath,
        content: '',
      });
      expect(await useVaultStore.getState().initVault()).toBe(true);
      return useVaultStore.getState();
    };

    let state = await restart(LOOSE, [LOOSE]);
    expect(state.content).toBe('# Restart');
    expect(state.tabDocs[LOOSE]?.loaded).toBe(true);

    state = await restart(GONE, [GONE, LOOSE]);
    expect(state.openTabs).toEqual([LOOSE]);
    expect(state.activePath).toBe(LOOSE);
    expect(state.content).toBe('# Restart');

    state = await restart(GONE, [GONE]);
    expect(state.openTabs).toEqual([]);
    expect(state.activePath).toBeNull();
    expect(state.scratchFiles).toEqual([LOOSE, GONE]);
  });

  it('initVault preserves restored outside-vault tabs even when not listed in scratchFiles', async () => {
    const OUTSIDE_TAB = '/Users/reader/Desktop/outside-restored.md';
    diskFiles.set(OUTSIDE_TAB, {
      content: '# Outside\nStill here',
      sha256: nextSha('ext-restored'),
    });
    window.localStorage.setItem(
      'beread.prefs.v1',
      JSON.stringify({
        vaultPath: VAULT_ROOT,
        activePath: OUTSIDE_TAB,
        openTabs: [FILE_A, OUTSIDE_TAB, `${VAULT_ROOT}/deleted.md`],
        pinnedTabs: [OUTSIDE_TAB],
        scratchFiles: [],
      })
    );

    await useVaultStore.getState().initVault(VAULT_ROOT);

    const state = useVaultStore.getState();
    expect(bridge.registerExternalFiles).toHaveBeenCalledWith(
      expect.arrayContaining([OUTSIDE_TAB])
    );
    expect(state.openTabs).toEqual([FILE_A, OUTSIDE_TAB]);
    expect(state.pinnedTabs).toEqual([OUTSIDE_TAB]);
    expect(state.activePath).toBe(OUTSIDE_TAB);
    expect(state.content).toBe('# Outside\nStill here');
  });

  // ── Step 10: Watcher-driven tree reload coalescing (~120ms trailing) ───────

  it('coalesces watcher-driven tree reloads over a trailing 120ms window and skips pure content modifications of known files', async () => {
    vi.useFakeTimers();
    try {
      let watchCb: ((events: DiskChangeEvent[]) => void) | null = null;
      vi.mocked(bridge.watchVault).mockImplementationOnce(async (_root, cb) => {
        watchCb = cb;
        return () => {};
      });

      await useVaultStore.getState().initVault(VAULT_ROOT);
      expect(watchCb).not.toBeNull();
      vi.mocked(bridge.listVaultTree).mockClear();

      // Pure content modification of known file triggers ZERO tree reloads
      watchCb!([{ kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT }]);
      vi.advanceTimersByTime(200);
      expect(bridge.listVaultTree).not.toHaveBeenCalled();

      // Burst of created/deleted events coalesces into ONE trailing listVaultTree call
      watchCb!([
        { kind: 'created', path: `${VAULT_ROOT}/burst-1.md`, vaultRoot: VAULT_ROOT },
      ]);
      vi.advanceTimersByTime(60);
      watchCb!([
        { kind: 'created', path: `${VAULT_ROOT}/burst-2.md`, vaultRoot: VAULT_ROOT },
      ]);
      vi.advanceTimersByTime(60);
      watchCb!([
        { kind: 'deleted', path: `${VAULT_ROOT}/burst-1.md`, vaultRoot: VAULT_ROOT },
      ]);
      // Still within 120ms of last event — not called yet
      expect(bridge.listVaultTree).not.toHaveBeenCalled();

      vi.advanceTimersByTime(120);
      expect(bridge.listVaultTree).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists and restores S3 sync mode, refreshes status on open, and triggers background silent sync only when stale', async () => {
    useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 's3');
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 's3',
    });
    flushPrefsForTest();
    const persisted = JSON.parse(
      window.localStorage.getItem('beread.prefs.v1') || '{}'
    );
    expect(persisted.vaultSyncConfigs[VAULT_ROOT]).toEqual({ mode: 's3' });

    // Opening S3 vault with stale lastSyncedAtMs (> 10 seconds old) triggers background silent sync
    const staleTs = Date.now() - (S3_INITIAL_SYNC_STALE_MS + 5_000);
    vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
      configured: true,
      provider: 'cloudflare-r2',
      bucket: 'notes-bucket',
      prefix: 'work/',
      autoSyncEnabled: true,
      lastSyncedAtMs: staleTs,
      trackedFileCount: 4,
    });
    vi.mocked(bridge.s3SyncVault).mockClear();

    resetStore();
    await useVaultStore.getState().initVault();
    // Wait for microtask chain after refreshS3VaultStatus
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 's3',
    });
    expect(bridge.s3GetVaultStatus).toHaveBeenCalledWith(VAULT_ROOT);
    expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
    expect(bridge.s3SyncVault).toHaveBeenCalledWith(VAULT_ROOT);
    expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]?.phase).toBe('synced');
    // Silent sync with 0 conflicts must not spam statusMessage
    expect(useVaultStore.getState().statusMessage).toBeNull();

    // Opening S3 vault with fresh lastSyncedAtMs (< 10 seconds old) does NOT auto-sync immediately
    vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
      configured: true,
      provider: 'cloudflare-r2',
      bucket: 'notes-bucket',
      prefix: 'work/',
      autoSyncEnabled: true,
      lastSyncedAtMs: Date.now() - 2_000,
      trackedFileCount: 4,
    });
    vi.mocked(bridge.s3SyncVault).mockClear();

    resetStore();
    await useVaultStore.getState().initVault();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.s3SyncVault).not.toHaveBeenCalled();
  });

  it('syncVaultS3 flushes dirty non-conflicted tabs, prevents overlap, reloads clean open tabs, preserves conflicted tabs, handles deletions, and surfaces conflict/error toasts', async () => {
    useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 's3');
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
    await useVaultStore.getState().selectFile(FILE_C, { newTab: true });

    // Make A dirty (non-conflicted) in background, B conflicted in background, C clean & active
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nLocal dirty before S3');
    await useVaultStore.getState().selectFile(FILE_B);
    useVaultStore.getState().updateContentFromEditor('# B\nLocal conflicted draft');
    useVaultStore.setState((state) => ({
      externalConflict: { diskContent: '# B\nOther disk version' },
      tabDocs: {
        ...state.tabDocs,
        [FILE_B]: {
          ...state.tabDocs[FILE_B],
          externalConflict: { diskContent: '# B\nOther disk version' },
        },
      },
    }));
    await useVaultStore.getState().selectFile(FILE_C);

    let resolveSync!: (res: Awaited<ReturnType<typeof bridge.s3SyncVault>>) => void;
    vi.mocked(bridge.s3SyncVault).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSync = resolve;
        })
    );
    vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
      configured: true,
      provider: 'aws-s3',
      bucket: 'sync-bucket',
      prefix: '',
      autoSyncEnabled: true,
      lastSyncedAtMs: 1700000100000,
      trackedFileCount: 3,
    });

    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    // Launch two concurrent syncVaultS3 calls -> only ONE backend sync must run
    const p1 = useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent: true });
    const p2 = useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent: true });

    // Wait for pre-sync flush
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Dirty non-conflicted FILE_A was flushed; conflicted FILE_B was NOT flushed
    expect(bridge.writeDocumentAtomic).toHaveBeenCalledTimes(1);
    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      FILE_A,
      '# A\nLocal dirty before S3',
      expect.any(String)
    );
    expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
    expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]?.phase).toBe('syncing');

    // Simulate S3 sync updating FILE_C and FILE_B on disk and deleting FILE_A
    diskFiles.set(FILE_C, {
      content: '# C\nDownloaded from S3',
      sha256: nextSha('c-s3'),
    });
    diskFiles.set(FILE_B, {
      content: '# B\nDownloaded from S3',
      sha256: nextSha('b-s3'),
    });
    diskFiles.delete(FILE_A);
    mockTree = [
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
    ];

    resolveSync({
      uploadedCount: 1,
      downloadedCount: 1,
      deletedLocalCount: 1,
      deletedRemoteCount: 0,
      conflictCount: 1,
      conflictPaths: ['b (conflict-20261208).md'],
      modifiedLocalPaths: ['c.md', 'b.md'],
      deletedLocalPaths: ['a.md'],
      lastSyncedAtMs: 1700000100000,
      summary: 'Uploaded 1, downloaded 1, 1 conflict',
    });

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1?.conflictCount).toBe(1);
    expect(res2).toEqual(res1);

    const stateAfter = useVaultStore.getState();
    // Clean active tab C reloaded from disk
    expect(stateAfter.activePath).toBe(FILE_C);
    expect(stateAfter.content).toBe('# C\nDownloaded from S3');
    // Conflicted background tab B was NOT overwritten
    expect(stateAfter.tabDocs[FILE_B]?.content).toBe('# B\nLocal conflicted draft');
    expect(stateAfter.tabDocs[FILE_B]?.externalConflict).not.toBeNull();
    // Clean background tab A removed gracefully after deletion
    expect(stateAfter.openTabs).not.toContain(FILE_A);
    expect(stateAfter.tabDocs[FILE_A]).toBeUndefined();
    // Runtime state updated & conflict toast shown even though silent: true
    expect(stateAfter.s3Statuses[VAULT_ROOT]?.phase).toBe('synced');
    expect(stateAfter.s3Statuses[VAULT_ROOT]?.lastSyncedAtMs).toBe(1700000100000);
    expect(stateAfter.statusMessage).toContain('冲突副本');
    expect(stateAfter.statusMessage).toContain('b (conflict-20261208).md');

    // Error handling sets phase 'error' with lastError and shows toast unless silent
    vi.mocked(bridge.s3SyncVault).mockRejectedValueOnce(new Error('Network timeout'));
    const failedRes = await useVaultStore.getState().syncVaultS3(VAULT_ROOT);
    expect(failedRes).toBeNull();
    expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]?.phase).toBe('error');
    expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]?.lastError).toContain(
      'Network timeout'
    );
    expect(useVaultStore.getState().statusMessage).toContain('Network timeout');
  });

  it('disconnectVaultS3 deletes config, resets s3Statuses to unconfigured, and falls back vault sync mode to local', async () => {
    useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 's3');
    useVaultStore.setState({
      s3Statuses: {
        [VAULT_ROOT]: {
          configured: true,
          provider: 'cloudflare-r2',
          bucket: 'notes-bucket',
          prefix: 'vault/',
          autoSyncEnabled: true,
          phase: 'synced',
          lastSyncedAtMs: 1700000000000,
          trackedFileCount: 5,
          lastSummary: 'Synced',
          lastError: null,
        },
      },
    });

    const ok = await useVaultStore.getState().disconnectVaultS3(VAULT_ROOT);
    expect(ok).toBe(true);
    expect(bridge.s3DeleteVaultConfig).toHaveBeenCalledWith(VAULT_ROOT);
    expect(useVaultStore.getState().getVaultSyncConfig(VAULT_ROOT)).toEqual({
      mode: 'local',
    });
    expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]).toEqual({
      configured: false,
      provider: null,
      bucket: '',
      prefix: '',
      autoSyncEnabled: false,
      phase: 'unconfigured',
      lastSyncedAtMs: null,
      trackedFileCount: 0,
      lastSummary: null,
      lastError: null,
    });

    flushPrefsForTest();
    const persisted = JSON.parse(
      window.localStorage.getItem('beread.prefs.v1') || '{}'
    );
    expect(persisted.vaultSyncConfigs[VAULT_ROOT]).toEqual({ mode: 'local' });
  });

  it('does not auto-sync local edits while an E2EE vault is locked', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().setViewMode('source');
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: { [VAULT_ROOT]: {
          configured: true, provider: 'cloudflare-r2', bucket: 'notes', prefix: '',
          autoSyncEnabled: true, encryptionMode: 'e2ee', e2eeUnlocked: false,
          phase: 'idle', lastSyncedAtMs: null, trackedFileCount: 1,
          lastSummary: null, lastError: null,
        } },
      });
      vi.mocked(bridge.s3SyncVault).mockClear();
      useVaultStore.getState().updateContentFromEditor('# A\nLocked edit');
      await useVaultStore.getState().saveActiveDocument();
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).not.toHaveBeenCalled();
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('handles a locked E2EE sync and clears queued edits (silent=%s)', async (silent) => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().setViewMode('source');
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        statusMessage: null,
        s3Statuses: { [VAULT_ROOT]: {
          configured: true, provider: 'cloudflare-r2', bucket: 'notes', prefix: '',
          autoSyncEnabled: true, encryptionMode: 'e2ee', e2eeUnlocked: true,
          phase: 'idle', lastSyncedAtMs: null, trackedFileCount: 1,
          lastSummary: null, lastError: null,
        } },
      });
      let rejectSync!: (reason: unknown) => void;
      vi.mocked(bridge.s3SyncVault).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSync = reject; }));
      const pending = useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent });
      await vi.advanceTimersByTimeAsync(0);
      useVaultStore.getState().updateContentFromEditor('# A\nQueued edit');
      await useVaultStore.getState().saveActiveDocument();
      useVaultStore.setState({ statusMessage: null });
      rejectSync({ code: 'E2EE_KEY_LOCKED', message: 'locked' });
      expect(await pending).toBeNull();
      expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]).toMatchObject({
        encryptionMode: 'e2ee', e2eeUnlocked: false, phase: 'idle',
      });
      if (silent) expect(useVaultStore.getState().statusMessage).toBeNull();
      else expect(useVaultStore.getState().statusMessage).toContain('解锁');
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
      expect(bridge.s3GetVaultStatus).toHaveBeenCalledWith(VAULT_ROOT);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('handles E2EE_MIGRATION_FOLLOWED_LOCKED even when silent, refreshes new prefix, stops auto-sync, and clears notice on dismiss or unlock', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().setViewMode('source');
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        statusMessage: null,
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes',
            prefix: 'beread/notes/',
            autoSyncEnabled: true,
            encryptionMode: 'standard',
            e2eeUnlocked: true,
            phase: 'synced',
            lastSyncedAtMs: 1700000000000,
            trackedFileCount: 3,
            lastSummary: '已同步',
            lastError: null,
          },
        },
      });

      vi.mocked(bridge.s3SyncVault).mockRejectedValueOnce({
        code: 'E2EE_MIGRATION_FOLLOWED_LOCKED',
        message: 'remote migrated to e2ee',
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValueOnce({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes',
        prefix: 'beread/notes-e2ee/',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000000000,
        trackedFileCount: 3,
        encryptionMode: 'e2ee',
        e2eeUnlocked: false,
      });

      const res = await useVaultStore
        .getState()
        .syncVaultS3(VAULT_ROOT, { silent: true });
      expect(res).toBeNull();
      expect(useVaultStore.getState().statusMessage).toBe(
        '该工作库已在其他设备升级为端到端加密，请输入加密密码完成解锁'
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.s3GetVaultStatus).toHaveBeenCalledWith(VAULT_ROOT);
      expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]).toMatchObject({
        encryptionMode: 'e2ee',
        e2eeUnlocked: false,
        phase: 'idle',
        lastError: null,
        prefix: 'beread/notes-e2ee/',
        migrationFollowedNotice: true,
      });

      // Local edits must not schedule S3 auto-sync while locked
      useVaultStore.getState().updateContentFromEditor('# A\nEdited while locked');
      await useVaultStore.getState().saveActiveDocument();
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      // User dismisses migration banner -> notice clears while vault stays locked
      useVaultStore.getState().dismissS3MigrationNotice(VAULT_ROOT);
      expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]).toMatchObject({
        encryptionMode: 'e2ee',
        e2eeUnlocked: false,
        migrationFollowedNotice: false,
      });

      // Re-arm notice and confirm unlocking via refreshed status clears migrationFollowedNotice
      useVaultStore.setState((state) => ({
        s3Statuses: {
          ...state.s3Statuses,
          [VAULT_ROOT]: {
            ...state.s3Statuses[VAULT_ROOT],
            migrationFollowedNotice: true,
          },
        },
      }));
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValueOnce({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes',
        prefix: 'beread/notes-e2ee/',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000000000,
        trackedFileCount: 3,
        encryptionMode: 'e2ee',
        e2eeUnlocked: true,
      });
      await useVaultStore.getState().refreshS3VaultStatus(VAULT_ROOT);
      expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]).toMatchObject({
        encryptionMode: 'e2ee',
        e2eeUnlocked: true,
        migrationFollowedNotice: false,
      });
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('debounces local-edit S3 auto-sync by 2.5s and never loops on syncVaultS3 reloads', async () => {
    vi.useFakeTimers();
    try {
      expect(S3_AUTO_SYNC_DEBOUNCE_MS).toBe(2_500);
      expect(S3_INITIAL_SYNC_STALE_MS).toBe(10_000);
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().setViewMode('source');
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes-bucket',
            prefix: '',
            autoSyncEnabled: true,
            phase: 'idle',
            lastSyncedAtMs: null,
            trackedFileCount: 1,
            lastSummary: null,
            lastError: null,
          },
        },
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000200000,
        trackedFileCount: 1,
      });
      vi.mocked(bridge.s3SyncVault).mockImplementation(async () => {
        diskFiles.set(FILE_A, {
          content: '# A\nMerged from S3 reload',
          sha256: nextSha('a-s3-reload'),
        });
        return {
          uploadedCount: 1,
          downloadedCount: 1,
          deletedLocalCount: 0,
          deletedRemoteCount: 0,
          conflictCount: 0,
          conflictPaths: [],
          modifiedLocalPaths: ['a.md'],
          deletedLocalPaths: [],
          lastSyncedAtMs: 1700000200000,
          summary: 'Synced 1 file',
        };
      });
      vi.mocked(bridge.s3SyncVault).mockClear();

      // First local save starts 2.5s debounce timer
      useVaultStore.getState().updateContentFromEditor('# A\nEdit 1');
      await useVaultStore.getState().saveActiveDocument();

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 1_000);
      expect(bridge.s3SyncVault).not.toHaveBeenCalled();

      // Second local save resets the 2.5s debounce timer
      useVaultStore.getState().updateContentFromEditor('# A\nEdit 2');
      await useVaultStore.getState().saveActiveDocument();

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 1_000);
      expect(bridge.s3SyncVault).not.toHaveBeenCalled();

      // Advancing past 2.5s after the last edit triggers exactly one silent S3 sync
      await vi.advanceTimersByTimeAsync(1_000);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
      expect(bridge.s3SyncVault).toHaveBeenCalledWith(VAULT_ROOT);
      expect(useVaultStore.getState().content).toBe('# A\nMerged from S3 reload');

      // Simulate watcher event from S3's own write; must NEVER re-trigger auto-sync loop
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'modified', path: FILE_A }]);
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('queues a follow-up S3 auto-sync when a local edit happens during an in-flight sync and fires 2.5s after it resolves', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().setViewMode('source');
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes-bucket',
            prefix: '',
            autoSyncEnabled: true,
            phase: 'idle',
            lastSyncedAtMs: null,
            trackedFileCount: 1,
            lastSummary: null,
            lastError: null,
          },
        },
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000300000,
        trackedFileCount: 1,
      });

      let resolveFirstSync!: (
        res: Awaited<ReturnType<typeof bridge.s3SyncVault>>
      ) => void;
      vi.mocked(bridge.s3SyncVault)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirstSync = resolve;
            })
        )
        .mockResolvedValue({
          uploadedCount: 1,
          downloadedCount: 0,
          deletedLocalCount: 0,
          deletedRemoteCount: 0,
          conflictCount: 0,
          conflictPaths: [],
          modifiedLocalPaths: [],
          deletedLocalPaths: [],
          lastSyncedAtMs: 1700000305000,
          summary: 'Follow-up synced',
        });
      vi.mocked(bridge.s3SyncVault).mockClear();

      // Start first sync and wait until backend s3SyncVault is in flight
      const firstSyncPromise = useVaultStore
        .getState()
        .syncVaultS3(VAULT_ROOT, { silent: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
      expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]?.phase).toBe(
        'syncing'
      );

      // Perform a local edit + save while the first sync is still in flight
      useVaultStore
        .getState()
        .updateContentFromEditor('# A\nEdited during in-flight sync');
      await useVaultStore.getState().saveActiveDocument();

      // While first sync is still running, no second sync starts even if time passes
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 2);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      // Resolve the first sync -> finally block schedules follow-up 2.5s later
      resolveFirstSync({
        uploadedCount: 0,
        downloadedCount: 0,
        deletedLocalCount: 0,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: [],
        deletedLocalPaths: [],
        lastSyncedAtMs: 1700000300000,
        summary: 'First sync done',
      });
      await firstSyncPromise;

      // Just before 2.5s, follow-up has not fired yet
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      // At 2.5s after first sync resolved, the queued follow-up fires once
      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);
      expect(bridge.s3SyncVault).toHaveBeenLastCalledWith(VAULT_ROOT);

      // No further self-loop after follow-up finishes
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('schedules S3 auto-sync on external watcher changes in an S3 vault without looping on syncVaultS3 completion', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes-bucket',
            prefix: '',
            autoSyncEnabled: true,
            phase: 'idle',
            lastSyncedAtMs: null,
            trackedFileCount: 3,
            lastSummary: null,
            lastError: null,
          },
        },
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000400000,
        trackedFileCount: 3,
      });
      vi.mocked(bridge.s3SyncVault).mockImplementation(async () => {
        diskFiles.set(FILE_A, {
          content: '# A\nDownloaded by S3',
          sha256: nextSha('a-s3-dl'),
        });
        diskFiles.delete(FILE_C);
        return {
          uploadedCount: 1,
          downloadedCount: 1,
          deletedLocalCount: 1,
          deletedRemoteCount: 0,
          conflictCount: 0,
          conflictPaths: [],
          modifiedLocalPaths: ['a.md', 'b.md'],
          deletedLocalPaths: ['c.md'],
          lastSyncedAtMs: 1700000400000,
          summary: 'Synced external change',
        };
      });
      vi.mocked(bridge.s3SyncVault).mockClear();

      // External CLI/AI edit on a non-scratch vault file triggers 2.5s debounced auto-sync
      diskFiles.set(FILE_B, {
        content: '# B\nModified by external CLI',
        sha256: nextSha('b-cli'),
      });
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'modified', path: FILE_B }]);

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
      expect(bridge.s3SyncVault).toHaveBeenCalledWith(VAULT_ROOT);
      expect(useVaultStore.getState().content).toBe('# A\nDownloaded by S3');

      // syncVaultS3's own reloads/tree refreshes and delayed watcher echoes for S3's own writes must NOT self-loop
      await useVaultStore.getState().handleExternalFileChange([
        { kind: 'modified', path: FILE_A },
        { kind: 'modified', path: FILE_B },
        { kind: 'deleted', path: FILE_C },
      ]);
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      // Scratch file watcher events outside the vault must NOT trigger S3 auto-sync
      await useVaultStore.getState().handleExternalFileChange([
        {
          kind: 'modified',
          path: '/tmp/outside-scratch.md',
          vaultRoot: '__scratch__',
        },
      ]);
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 2);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      // A genuine subsequent external created file in the vault triggers another auto-sync in 2.5s
      const externalCreated = `${VAULT_ROOT}/agent-note.md`;
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'created', path: externalCreated }]);
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('queues a follow-up S3 sync for external watcher edits during in-flight sync while suppressing flushed-tab write echoes', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
      useVaultStore
        .getState()
        .updateContentFromEditor('# B\nDirty background tab flushed by sync');
      await useVaultStore.getState().selectFile(FILE_A);

      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes-bucket',
            prefix: '',
            autoSyncEnabled: true,
            phase: 'idle',
            lastSyncedAtMs: null,
            trackedFileCount: 3,
            lastSummary: null,
            lastError: null,
          },
        },
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000500000,
        trackedFileCount: 3,
      });

      let resolveFirstSync!: (
        res: Awaited<ReturnType<typeof bridge.s3SyncVault>>
      ) => void;
      let resolveSecondSync!: (
        res: Awaited<ReturnType<typeof bridge.s3SyncVault>>
      ) => void;
      vi.mocked(bridge.s3SyncVault)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirstSync = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecondSync = resolve;
            })
        )
        .mockResolvedValue({
          uploadedCount: 1,
          downloadedCount: 0,
          deletedLocalCount: 0,
          deletedRemoteCount: 0,
          conflictCount: 0,
          conflictPaths: [],
          modifiedLocalPaths: [],
          deletedLocalPaths: [],
          lastSyncedAtMs: 1700000510000,
          summary: 'Follow-up synced',
        });
      vi.mocked(bridge.s3SyncVault).mockClear();

      // First sync flushes dirty background tab FILE_B before calling s3SyncVault
      const firstSyncPromise = useVaultStore
        .getState()
        .syncVaultS3(VAULT_ROOT, { silent: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
      expect(useVaultStore.getState().s3Statuses[VAULT_ROOT]?.phase).toBe(
        'syncing'
      );

      // Watcher echo for S3's own flushed-tab write during in-flight sync must NOT queue a follow-up
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'modified', path: FILE_B }]);

      resolveFirstSync({
        uploadedCount: 1,
        downloadedCount: 0,
        deletedLocalCount: 0,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: [],
        deletedLocalPaths: [],
        lastSyncedAtMs: 1700000500000,
        summary: 'First sync done',
      });
      await firstSyncPromise;

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      // Start second sync; genuine external watcher modification arriving while in flight queues follow-up
      const secondSyncPromise = useVaultStore
        .getState()
        .syncVaultS3(VAULT_ROOT, { silent: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);

      diskFiles.set(FILE_C, {
        content: '# C\nModified externally while sync in flight',
        sha256: nextSha('c-inflight-ext'),
      });
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'modified', path: FILE_C }]);

      // Must wait for in-flight sync to finish before firing follow-up
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 2);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);

      resolveSecondSync({
        uploadedCount: 0,
        downloadedCount: 0,
        deletedLocalCount: 0,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: [],
        deletedLocalPaths: [],
        lastSyncedAtMs: 1700000505000,
        summary: 'Second sync done',
      });
      await secondSyncPromise;

      // Follow-up fires 2.5s after second sync resolves
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(3);
      expect(bridge.s3SyncVault).toHaveBeenLastCalledWith(VAULT_ROOT);

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(3);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('triggers S3 auto-sync when a non-active file is genuinely edited externally within 2s of syncVaultS3 writing that path', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes-bucket',
            prefix: '',
            autoSyncEnabled: true,
            phase: 'idle',
            lastSyncedAtMs: null,
            trackedFileCount: 3,
            lastSummary: null,
            lastError: null,
          },
        },
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000600000,
        trackedFileCount: 3,
      });

      const s3ShaB1 = nextSha('b-s3-v1');
      const s3ShaB2 = nextSha('b-s3-v2');
      const s3ShaB3 = nextSha('b-s3-v3');
      vi.mocked(bridge.s3SyncVault)
        .mockImplementationOnce(async () => {
          diskFiles.set(FILE_B, {
            content: '# B\nDownloaded v1 by S3',
            sha256: s3ShaB1,
          });
          return {
            uploadedCount: 0,
            downloadedCount: 1,
            deletedLocalCount: 0,
            deletedRemoteCount: 0,
            conflictCount: 0,
            conflictPaths: [],
            modifiedLocalPaths: ['b.md'],
            modifiedLocalShas: { 'b.md': s3ShaB1 },
            deletedLocalPaths: [],
            lastSyncedAtMs: 1700000600000,
            summary: 'Downloaded v1',
          } as Awaited<ReturnType<typeof bridge.s3SyncVault>> & {
            modifiedLocalShas?: Record<string, string>;
          };
        })
        .mockImplementationOnce(async () => {
          diskFiles.set(FILE_B, {
            content: '# B\nDownloaded v2 by S3',
            sha256: s3ShaB2,
          });
          return {
            uploadedCount: 1,
            downloadedCount: 1,
            deletedLocalCount: 0,
            deletedRemoteCount: 0,
            conflictCount: 0,
            conflictPaths: [],
            modifiedLocalPaths: ['b.md'],
            modifiedLocalShas: { 'b.md': s3ShaB2 },
            deletedLocalPaths: [],
            lastSyncedAtMs: 1700000605000,
            summary: 'Downloaded v2',
          } as Awaited<ReturnType<typeof bridge.s3SyncVault>> & {
            modifiedLocalShas?: Record<string, string>;
          };
        })
        .mockImplementationOnce(async () => {
          diskFiles.set(FILE_B, {
            content: '# B\nDownloaded v3 by S3',
            sha256: s3ShaB3,
          });
          return {
            uploadedCount: 1,
            downloadedCount: 1,
            deletedLocalCount: 0,
            deletedRemoteCount: 0,
            conflictCount: 0,
            conflictPaths: [],
            modifiedLocalPaths: ['b.md'],
            modifiedLocalShas: { 'b.md': s3ShaB3 },
            deletedLocalPaths: [],
            lastSyncedAtMs: 1700000610000,
            summary: 'Downloaded v3',
          } as Awaited<ReturnType<typeof bridge.s3SyncVault>> & {
            modifiedLocalShas?: Record<string, string>;
          };
        });
      vi.mocked(bridge.s3SyncVault).mockClear();

      // 1) Initial sync writes FILE_B; genuine external edit within 2s (verified via readDocument) triggers auto-sync
      await useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent: true });
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(500);
      diskFiles.set(FILE_B, {
        content: '# B\nExternally edited within 2s',
        sha256: nextSha('b-ext-v1'),
      });
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'modified', path: FILE_B }]);

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);

      // 2) Second sync writes FILE_B; genuine external edit within 2s carrying mismatched ev.sha256 triggers auto-sync
      await vi.advanceTimersByTimeAsync(500);
      const extShaB2 = nextSha('b-ext-v2');
      diskFiles.set(FILE_B, {
        content: '# B\nExternally edited with sha256 within 2s',
        sha256: extShaB2,
      });
      await useVaultStore.getState().handleExternalFileChange([
        { kind: 'modified', path: FILE_B, sha256: extShaB2 },
      ]);

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(3);

      // 3) Matching S3 echo events within 2s (both with ev.sha256 and via disk read) are still suppressed
      await vi.advanceTimersByTimeAsync(500);
      await useVaultStore.getState().handleExternalFileChange([
        { kind: 'modified', path: FILE_B, sha256: s3ShaB3 },
        { kind: 'modified', path: FILE_B },
      ]);
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(3);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('triggers S3 auto-sync when a non-active file is genuinely deleted externally within 2s of syncVaultS3 writing that path', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes-bucket',
            prefix: '',
            autoSyncEnabled: true,
            phase: 'idle',
            lastSyncedAtMs: null,
            trackedFileCount: 3,
            lastSummary: null,
            lastError: null,
          },
        },
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000700000,
        trackedFileCount: 3,
      });
      vi.mocked(bridge.s3SyncVault)
        .mockImplementationOnce(async () => {
          diskFiles.set(FILE_B, {
            content: '# B\nWritten by S3 before external delete',
            sha256: nextSha('b-s3-write'),
          });
          return {
            uploadedCount: 0,
            downloadedCount: 1,
            deletedLocalCount: 0,
            deletedRemoteCount: 0,
            conflictCount: 0,
            conflictPaths: [],
            modifiedLocalPaths: ['b.md'],
            deletedLocalPaths: [],
            lastSyncedAtMs: 1700000700000,
            summary: 'Downloaded b.md',
          };
        })
        .mockResolvedValue({
          uploadedCount: 0,
          downloadedCount: 0,
          deletedLocalCount: 0,
          deletedRemoteCount: 1,
          conflictCount: 0,
          conflictPaths: [],
          modifiedLocalPaths: [],
          deletedLocalPaths: [],
          lastSyncedAtMs: 1700000705000,
          summary: 'Propagated delete',
        });
      vi.mocked(bridge.s3SyncVault).mockClear();

      await useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent: true });
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      // External deletion of FILE_B within 2s of S3 writing it must NOT be suppressed
      await vi.advanceTimersByTimeAsync(500);
      diskFiles.delete(FILE_B);
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'deleted', path: FILE_B }]);

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);
      expect(bridge.s3SyncVault).toHaveBeenLastCalledWith(VAULT_ROOT);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('triggers S3 auto-sync when a file is genuinely created or modified externally within 2s of syncVaultS3 deleting that path', async () => {
    vi.useFakeTimers();
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.setState({
        vaultSyncConfigs: { [VAULT_ROOT]: { mode: 's3' } },
        s3Statuses: {
          [VAULT_ROOT]: {
            configured: true,
            provider: 'cloudflare-r2',
            bucket: 'notes-bucket',
            prefix: '',
            autoSyncEnabled: true,
            phase: 'idle',
            lastSyncedAtMs: null,
            trackedFileCount: 3,
            lastSummary: null,
            lastError: null,
          },
        },
      });
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000800000,
        trackedFileCount: 2,
      });

      const makeDeleteResult = (ts: number) => ({
        uploadedCount: 0,
        downloadedCount: 0,
        deletedLocalCount: 1,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: [],
        deletedLocalPaths: ['c.md'],
        lastSyncedAtMs: ts,
        summary: 'Deleted c.md locally',
      });

      vi.mocked(bridge.s3SyncVault)
        .mockImplementationOnce(async () => {
          diskFiles.delete(FILE_C);
          return makeDeleteResult(1700000800000);
        })
        .mockImplementationOnce(async () => {
          diskFiles.delete(FILE_C);
          return makeDeleteResult(1700000805000);
        })
        .mockImplementationOnce(async () => {
          diskFiles.delete(FILE_C);
          return makeDeleteResult(1700000810000);
        });
      vi.mocked(bridge.s3SyncVault).mockClear();

      // 1) S3 deletes FILE_C; external creation within 2s must trigger auto-sync
      await useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent: true });
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(500);
      diskFiles.set(FILE_C, {
        content: '# C\nRecreated externally within 2s',
        sha256: nextSha('c-recreated'),
      });
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'created', path: FILE_C }]);

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);

      // 2) S3 deletes FILE_C again; external modification within 2s must also trigger auto-sync
      await vi.advanceTimersByTimeAsync(500);
      diskFiles.set(FILE_C, {
        content: '# C\nModified externally within 2s of delete',
        sha256: nextSha('c-remodified'),
      });
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'modified', path: FILE_C }]);

      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(3);

      // 3) Matching deleted echo within 2s of S3 deletion is still suppressed
      await vi.advanceTimersByTimeAsync(500);
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ kind: 'deleted', path: FILE_C }]);
      await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS * 3);
      expect(bridge.s3SyncVault).toHaveBeenCalledTimes(3);
    } finally {
      clearLocalTreeMutationsForTest();
      vi.useRealTimers();
    }
  });

  it('persists, clears, resets, and unbinds conflicting customizable shortcuts via vaultStore', async () => {
    const store = useVaultStore.getState();
    expect(store.shortcutOverrides).toEqual({});

    // Rebind quickSwitcher to Mod+KeyK and persist
    store.setShortcutBinding('quickSwitcher', 'Mod+KeyK');
    expect(useVaultStore.getState().shortcutOverrides).toEqual({
      quickSwitcher: 'Mod+KeyK',
    });
    expect(
      resolveShortcut(
        'quickSwitcher',
        useVaultStore.getState().shortcutOverrides
      )
    ).toBe('Mod+KeyK');

    // Explicit null unbinds the shortcut and is preserved in overrides & prefs
    useVaultStore.getState().setShortcutBinding('toggleFocusMode', null);
    expect(useVaultStore.getState().shortcutOverrides).toEqual({
      quickSwitcher: 'Mod+KeyK',
      toggleFocusMode: null,
    });
    expect(
      resolveShortcut(
        'toggleFocusMode',
        useVaultStore.getState().shortcutOverrides
      )
    ).toBeNull();

    // Unbind conflicts sets conflicting single shortcut IDs to null
    useVaultStore
      .getState()
      .setShortcutBinding('toggleSettings', 'Mod+KeyK', {
        unbindConflicts: true,
      });
    expect(useVaultStore.getState().shortcutOverrides).toEqual({
      quickSwitcher: null,
      toggleFocusMode: null,
      toggleSettings: 'Mod+KeyK',
    });

    // Setting back to default removes the key from overrides
    useVaultStore.getState().setShortcutBinding('toggleSettings', 'Mod+Comma');
    expect(useVaultStore.getState().shortcutOverrides).toEqual({
      quickSwitcher: null,
      toggleFocusMode: null,
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        useVaultStore.getState().shortcutOverrides,
        'toggleSettings'
      )
    ).toBe(false);

    // Flush prefs and verify localStorage persistence
    flushPrefsForTest();
    const persisted = JSON.parse(
      ensureLocalStorage().getItem('beread.prefs.v1') || '{}'
    ) as { shortcutOverrides?: Record<string, unknown> };
    expect(persisted.shortcutOverrides).toEqual({
      quickSwitcher: null,
      toggleFocusMode: null,
    });

    // Corrupt localStorage with invalid IDs & invalid binding strings alongside valid entries
    ensureLocalStorage().setItem(
      'beread.prefs.v1',
      JSON.stringify({
        vaultPath: VAULT_ROOT,
        shortcutOverrides: {
          quickSwitcher: 'Mod+Shift+KeyK',
          toggleFocusMode: null,
          saveDocument: 'not-a-valid-binding',
          unknownShortcutId: 'Mod+KeyZ',
          viewModeRead: 'Mod+Digit1', // matches default -> normalized away
        },
      })
    );
    useVaultStore.setState({ shortcutOverrides: {} });
    await useVaultStore.getState().initVault();
    expect(useVaultStore.getState().shortcutOverrides).toEqual({
      quickSwitcher: 'Mod+Shift+KeyK',
      toggleFocusMode: null,
    });

    // resetShortcutBinding resets only the target ID, and auto-unbinds any shortcut currently claiming its defaultBinding
    useVaultStore.getState().setShortcutBinding('viewModeRead', null);
    useVaultStore
      .getState()
      .setShortcutBinding('toggleAiAssistant', 'Mod+Digit1');
    useVaultStore.getState().resetShortcutBinding('viewModeRead');
    expect(useVaultStore.getState().shortcutOverrides).toEqual({
      quickSwitcher: 'Mod+Shift+KeyK',
      toggleFocusMode: null,
      toggleAiAssistant: null,
    });

    // setShortcutBinding with unbindConflicts also unbinds conflicting family shortcuts (e.g. Ctrl+Digit1 vs Ctrl+Digit1-9)
    useVaultStore
      .getState()
      .setShortcutBinding('toggleAiAssistant', 'Ctrl+Digit1', {
        unbindConflicts: true,
      });
    expect(useVaultStore.getState().shortcutOverrides.switchTabByIndex).toBeNull();
    expect(useVaultStore.getState().shortcutOverrides.toggleAiAssistant).toBe(
      'Ctrl+Digit1'
    );

    // Family shortcut can be rebound to another modifier combo and unbinds conflicting single shortcuts
    useVaultStore
      .getState()
      .setShortcutBinding('switchTabByIndex', 'Mod+Digit1-9', {
        unbindConflicts: true,
      });
    expect(useVaultStore.getState().shortcutOverrides.switchTabByIndex).toBe(
      'Mod+Digit1-9'
    );
    expect(useVaultStore.getState().shortcutOverrides.viewModeRead).toBeNull();
    expect(useVaultStore.getState().shortcutOverrides.viewModeEdit).toBeNull();
    expect(useVaultStore.getState().shortcutOverrides.viewModeSource).toBeNull();

    // resetShortcutBinding resets only the target ID
    useVaultStore.getState().resetShortcutBinding('quickSwitcher');
    expect(
      Object.prototype.hasOwnProperty.call(
        useVaultStore.getState().shortcutOverrides,
        'quickSwitcher'
      )
    ).toBe(false);

    // resetAllShortcuts clears all overrides
    useVaultStore.getState().resetAllShortcuts();
    expect(useVaultStore.getState().shortcutOverrides).toEqual({});
    flushPrefsForTest();
    const afterReset = JSON.parse(
      ensureLocalStorage().getItem('beread.prefs.v1') || '{}'
    ) as { shortcutOverrides?: Record<string, unknown> };
    expect(afterReset.shortcutOverrides).toEqual({});
  });

  it('openFolderPicker routes unified directory/file selection and treats cancel as no-op', async () => {
    const OTHER_VAULT = '/Users/reader/unified-vault';
    const OTHER_VAULT_DOC = `${OTHER_VAULT}/index.md`;
    const OTHER_VAULT_SUB = `${OTHER_VAULT}/guide.md`;
    const THIRD_VAULT = '/Users/reader/third-vault';
    const THIRD_VAULT_DOC = `${THIRD_VAULT}/home.md`;
    const FOURTH_VAULT = '/Users/reader/fourth-vault';
    const EXT_DOC_1 = '/Users/reader/Desktop/picked-one.md';
    const EXT_DOC_2 = '/Users/reader/Desktop/picked-two.md';
    const EXT_DOC_BG = '/Users/reader/Desktop/picked-bg.md';

    diskFiles.set(OTHER_VAULT_DOC, {
      content: '# Unified Vault\nHello',
      sha256: nextSha('uv-1'),
    });
    diskFiles.set(OTHER_VAULT_SUB, {
      content: '# Guide\nIn-vault guide',
      sha256: nextSha('uv-2'),
    });
    diskFiles.set(THIRD_VAULT_DOC, {
      content: '# Third Vault\nHello',
      sha256: nextSha('tv-1'),
    });
    diskFiles.set(EXT_DOC_1, {
      content: '# Picked One\nBody 1',
      sha256: nextSha('po-1'),
    });
    diskFiles.set(EXT_DOC_2, {
      content: '# Picked Two\nBody 2',
      sha256: nextSha('po-2'),
    });
    diskFiles.set(EXT_DOC_BG, {
      content: '# Picked BG\nBody BG',
      sha256: nextSha('pb-1'),
    });

    // (c) Cancelling (null or empty selection) is a no-op
    vi.mocked(bridge.openVault).mockClear();
    vi.mocked(bridge.registerExternalFiles).mockClear();
    vi.mocked(bridge.pickLocalVaultOrFiles).mockResolvedValueOnce(null);
    await useVaultStore.getState().openFolderPicker();
    expect(bridge.openVault).not.toHaveBeenCalled();
    expect(bridge.registerExternalFiles).not.toHaveBeenCalled();
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);
    expect(useVaultStore.getState().scratchFiles).toEqual([]);
    expect(useVaultStore.getState().activePath).toBeNull();
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');

    vi.mocked(bridge.pickLocalVaultOrFiles).mockResolvedValueOnce({
      directories: [],
      files: [],
    });
    await useVaultStore.getState().openFolderPicker();
    expect(bridge.openVault).not.toHaveBeenCalled();
    expect(bridge.registerExternalFiles).not.toHaveBeenCalled();
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');

    // (b) Picking external Markdown files adds them to scratchFiles, opens tabs, and switches to 'scratch'
    vi.mocked(bridge.pickLocalVaultOrFiles).mockResolvedValueOnce({
      directories: [],
      files: [EXT_DOC_1, EXT_DOC_2],
    });
    await useVaultStore.getState().openFolderPicker();
    expect(useVaultStore.getState().vaultPath).toBe(VAULT_ROOT);
    expect(useVaultStore.getState().scratchFiles).toEqual([EXT_DOC_1, EXT_DOC_2]);
    expect(useVaultStore.getState().activePath).toBe(EXT_DOC_1);
    expect(useVaultStore.getState().openTabs).toContain(EXT_DOC_1);
    expect(useVaultStore.getState().openTabs).toContain(EXT_DOC_2);
    expect(useVaultStore.getState().content).toBe('# Picked One\nBody 1');
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('scratch');

    // (a) Picking a directory calls switchVault and resets sidebarWorkspaceMode to 'vault'
    vi.mocked(bridge.listVaultTree).mockResolvedValueOnce([
      { name: 'index.md', path: OTHER_VAULT_DOC, isDir: false, isMarkdown: true },
      { name: 'guide.md', path: OTHER_VAULT_SUB, isDir: false, isMarkdown: true },
    ]);
    vi.mocked(bridge.pickLocalVaultOrFiles).mockResolvedValueOnce({
      directories: [OTHER_VAULT],
      files: [],
    });
    await useVaultStore.getState().openFolderPicker();
    expect(bridge.openVault).toHaveBeenCalledWith(OTHER_VAULT);
    expect(useVaultStore.getState().vaultPath).toBe(OTHER_VAULT);
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');

    // Picking an in-vault Markdown file when scratchFiles already exist keeps sidebarWorkspaceMode in 'vault'
    expect(useVaultStore.getState().scratchFiles.length).toBeGreaterThan(0);
    useVaultStore.setState({ sidebarWorkspaceMode: 'scratch' });
    vi.mocked(bridge.pickLocalVaultOrFiles).mockResolvedValueOnce({
      directories: [],
      files: [OTHER_VAULT_SUB],
    });
    await useVaultStore.getState().openFolderPicker();
    expect(useVaultStore.getState().activePath).toBe(OTHER_VAULT_SUB);
    expect(useVaultStore.getState().isScratchFile(OTHER_VAULT_SUB)).toBe(false);
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');

    // Picking multiple directories together with files switches to first directory, registers extra directories, and opens picked files in tabs
    vi.mocked(bridge.inspectVaults).mockClear();
    vi.mocked(bridge.listVaultTree).mockResolvedValueOnce([
      { name: 'home.md', path: THIRD_VAULT_DOC, isDir: false, isMarkdown: true },
    ]);
    vi.mocked(bridge.pickLocalVaultOrFiles).mockResolvedValueOnce({
      directories: [THIRD_VAULT, FOURTH_VAULT],
      files: [EXT_DOC_BG],
    });
    await useVaultStore.getState().openFolderPicker();
    expect(useVaultStore.getState().vaultPath).toBe(THIRD_VAULT);
    expect(useVaultStore.getState().recentPaths).toContain(THIRD_VAULT);
    expect(useVaultStore.getState().recentPaths).toContain(FOURTH_VAULT);
    expect(bridge.inspectVaults).toHaveBeenCalled();
    expect(useVaultStore.getState().sidebarWorkspaceMode).toBe('vault');
    expect(useVaultStore.getState().scratchFiles).toContain(EXT_DOC_BG);
    expect(useVaultStore.getState().openTabs).toContain(THIRD_VAULT_DOC);
    expect(useVaultStore.getState().openTabs).toContain(EXT_DOC_BG);
    expect(useVaultStore.getState().activePath).toBe(EXT_DOC_BG);
  });

  it('syncVaultS3 serializes modified-tab reload behind an in-flight per-path write, preserves concurrent dirty edits as conflict, and keeps live pageWidth without frontmatter', async () => {
    try {
      const htmlDoc = '<div>Hello</div>\n';
      diskFiles.set(FILE_A, { content: htmlDoc, sha256: nextSha('a-s3-init') });
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 's3');

      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: true,
        lastSyncedAtMs: 1700000900000,
        trackedFileCount: 3,
      });

      // Part 1: Serialize S3 reload behind an in-flight applyHtmlBlockPatch on FILE_A
      let resolveSync1!: (
        res: Awaited<ReturnType<typeof bridge.s3SyncVault>>
      ) => void;
      let markSync1Started!: () => void;
      const sync1Started = new Promise<void>((resolve) => {
        markSync1Started = resolve;
      });
      vi.mocked(bridge.s3SyncVault).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSync1 = resolve;
            markSync1Started();
          })
      );

      const sync1Promise = useVaultStore
        .getState()
        .syncVaultS3(VAULT_ROOT, { silent: true });
      await sync1Started;

      // Start an in-flight HTML block patch occupying FILE_A's per-path serial queue
      let resolvePatch!: (res: { path: string; sha256: string }) => void;
      let markPatchStarted!: () => void;
      const patchStarted = new Promise<void>((resolve) => {
        markPatchStarted = resolve;
      });
      vi.mocked(bridge.patchDocumentBytes).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePatch = resolve;
            markPatchStarted();
          })
      );

      const patchPromise = useVaultStore.getState().applyHtmlBlockPatch(
        {
          filePath: FILE_A,
          startByte: 5,
          endByte: 10,
          expectedOldUtf8: 'Hello',
          newUtf8: 'World',
        },
        'Edit div during S3 sync'
      );
      await patchStarted;

      // User also makes a concurrent dirty edit outside the patched slice while patch is in flight
      useVaultStore
        .getState()
        .updateContentFromEditor('<div>Hello</div>\nConcurrent local draft\n');

      // S3 finishes and reports FILE_A modified on disk with a remote revision
      const s3RemoteSha = nextSha('a-s3-remote');
      diskFiles.set(FILE_A, {
        content: '<div>Remote S3</div>\n',
        sha256: s3RemoteSha,
      });
      vi.mocked(bridge.readDocument).mockClear();

      resolveSync1({
        uploadedCount: 0,
        downloadedCount: 1,
        deletedLocalCount: 0,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: ['a.md'],
        modifiedLocalShas: { 'a.md': s3RemoteSha },
        deletedLocalPaths: [],
        lastSyncedAtMs: 1700000900000,
        summary: 'Downloaded a.md',
      });

      await new Promise((resolve) => setTimeout(resolve, 0));
      // Reload read MUST wait behind the in-flight applyHtmlBlockPatch on FILE_A
      expect(bridge.readDocument).not.toHaveBeenCalled();

      // Release the in-flight patch -> leaves FILE_A dirty with patched + concurrent draft
      resolvePatch({ path: FILE_A, sha256: nextSha('a-patched-inflight') });
      await Promise.all([patchPromise, sync1Promise]);

      expect(bridge.readDocument).toHaveBeenCalledWith(FILE_A);
      const afterPart1 = useVaultStore.getState();
      // Concurrent dirty edit was preserved and surfaced as externalConflict instead of clobbered
      expect(afterPart1.content).toBe('<div>World</div>\nConcurrent local draft\n');
      expect(afterPart1.isDirty).toBe(true);
      expect(afterPart1.hasAnyDirtyTab).toBe(true);
      expect(afterPart1.externalConflict).toEqual({
        diskContent: '<div>Remote S3</div>\n',
      });
      expect(afterPart1.tabDocs[FILE_A]?.externalConflict).toEqual({
        diskContent: '<div>Remote S3</div>\n',
      });

      // Part 2: Clean S3 reload preserves live state.pageWidth when synced doc has no frontmatter width
      await useVaultStore.getState().resolveExternalConflict('reload');
      expect(useVaultStore.getState().isDirty).toBe(false);
      expect(useVaultStore.getState().externalConflict).toBeNull();
      useVaultStore.getState().setPageWidth('standard');
      expect(useVaultStore.getState().pageWidth).toBe('standard');

      const s3CleanSha = nextSha('a-s3-clean');
      const syncedNoFrontmatter = '# A\nSynced without frontmatter width\n';
      diskFiles.set(FILE_A, { content: syncedNoFrontmatter, sha256: s3CleanSha });

      vi.mocked(bridge.s3SyncVault).mockResolvedValueOnce({
        uploadedCount: 0,
        downloadedCount: 1,
        deletedLocalCount: 0,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: ['a.md'],
        modifiedLocalShas: { 'a.md': s3CleanSha },
        deletedLocalPaths: [],
        lastSyncedAtMs: 1700000905000,
        summary: 'Downloaded clean a.md',
      });

      let resolveReloadRead!: (doc: {
        path: string;
        content: string;
        sha256: string;
      }) => void;
      let markReloadReadStarted!: () => void;
      const reloadReadStarted = new Promise<void>((resolve) => {
        markReloadReadStarted = resolve;
      });
      vi.mocked(bridge.readDocument).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReloadRead = resolve;
            markReloadReadStarted();
          })
      );

      const sync2Promise = useVaultStore
        .getState()
        .syncVaultS3(VAULT_ROOT, { silent: true });
      await reloadReadStarted;

      // User changes pageWidth to 'full' while S3 reload readDocument is in flight
      useVaultStore.getState().setPageWidth('full');
      expect(useVaultStore.getState().pageWidth).toBe('full');

      resolveReloadRead({
        path: FILE_A,
        content: syncedNoFrontmatter,
        sha256: s3CleanSha,
      });
      await sync2Promise;

      const afterPart2 = useVaultStore.getState();
      expect(afterPart2.content).toBe(syncedNoFrontmatter);
      expect(afterPart2.isDirty).toBe(false);
      expect(afterPart2.pageWidth).toBe('full');
      expect(afterPart2.tabDocs[FILE_A]?.pageWidth).toBe('full');
    } finally {
      clearLocalTreeMutationsForTest();
    }
  });

  it('syncVaultS3 prunes fileViewModes and per-path editor caches when clean open tabs are deleted locally by sync', async () => {
    try {
      await useVaultStore.getState().selectFile(FILE_A);
      useVaultStore.getState().setViewMode('edit');
      setTabEditorViewState(FILE_A, {
        scrollTop: 80,
        selectionAnchor: 2,
        selectionHead: 2,
      });

      await useVaultStore.getState().selectFile(FILE_B, { newTab: true });
      useVaultStore.getState().setViewMode('source');
      setTabEditorViewState(FILE_B, {
        scrollTop: 140,
        selectionAnchor: 5,
        selectionHead: 5,
      });

      await useVaultStore.getState().selectFile(FILE_C, { newTab: true });
      useVaultStore.getState().setViewMode('split');
      setTabEditorViewState(FILE_C, {
        scrollTop: 220,
        selectionAnchor: 8,
        selectionHead: 8,
      });

      useVaultStore.getState().setVaultSyncMode(VAULT_ROOT, 's3');
      vi.mocked(bridge.s3GetVaultStatus).mockResolvedValue({
        configured: true,
        provider: 'cloudflare-r2',
        bucket: 'notes-bucket',
        prefix: '',
        autoSyncEnabled: false,
        lastSyncedAtMs: 1700001000000,
        trackedFileCount: 2,
      });

      // 1. Delete clean background tab FILE_A (!activeWasRemoved branch)
      diskFiles.delete(FILE_A);
      mockTree = [
        { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
        { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
      ];
      vi.mocked(bridge.s3SyncVault).mockResolvedValueOnce({
        uploadedCount: 0,
        downloadedCount: 0,
        deletedLocalCount: 1,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: [],
        deletedLocalPaths: ['a.md'],
        lastSyncedAtMs: 1700001000000,
        summary: 'Deleted a.md',
      });

      await useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent: true });

      const afterBgDelete = useVaultStore.getState();
      expect(afterBgDelete.activePath).toBe(FILE_C);
      expect(afterBgDelete.openTabs).toEqual([FILE_B, FILE_C]);
      expect(afterBgDelete.tabDocs[FILE_A]).toBeUndefined();
      expect(afterBgDelete.fileViewModes[FILE_A]).toBeUndefined();
      expect(afterBgDelete.fileViewModes[FILE_B]).toBe('source');
      expect(afterBgDelete.fileViewModes[FILE_C]).toBe('split');
      expect(getTabEditorViewState(FILE_A)).toBeUndefined();
      expect(getTabEditorViewState(FILE_B)).toEqual({
        scrollTop: 140,
        selectionAnchor: 5,
        selectionHead: 5,
      });

      flushPrefsForTest();
      const persistedAfterBg = JSON.parse(
        ensureLocalStorage().getItem('beread.prefs.v1') || '{}'
      ) as { fileViewModes?: Record<string, string> };
      expect(persistedAfterBg.fileViewModes?.[FILE_A]).toBeUndefined();
      expect(persistedAfterBg.fileViewModes?.[FILE_B]).toBe('source');
      expect(persistedAfterBg.fileViewModes?.[FILE_C]).toBe('split');

      // 2. Delete clean active tab FILE_C (activeWasRemoved branch)
      diskFiles.delete(FILE_C);
      mockTree = [
        { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      ];
      vi.mocked(bridge.s3SyncVault).mockResolvedValueOnce({
        uploadedCount: 0,
        downloadedCount: 0,
        deletedLocalCount: 1,
        deletedRemoteCount: 0,
        conflictCount: 0,
        conflictPaths: [],
        modifiedLocalPaths: [],
        deletedLocalPaths: ['c.md'],
        lastSyncedAtMs: 1700001005000,
        summary: 'Deleted c.md',
      });

      await useVaultStore.getState().syncVaultS3(VAULT_ROOT, { silent: true });

      const afterActiveDelete = useVaultStore.getState();
      expect(afterActiveDelete.activePath).toBe(FILE_B);
      expect(afterActiveDelete.viewMode).toBe('source');
      expect(afterActiveDelete.openTabs).toEqual([FILE_B]);
      expect(afterActiveDelete.tabDocs[FILE_C]).toBeUndefined();
      expect(afterActiveDelete.fileViewModes[FILE_C]).toBeUndefined();
      expect(afterActiveDelete.fileViewModes[FILE_B]).toBe('source');
      expect(getTabEditorViewState(FILE_C)).toBeUndefined();
      expect(getTabEditorViewState(FILE_B)).toEqual({
        scrollTop: 140,
        selectionAnchor: 5,
        selectionHead: 5,
      });

      flushPrefsForTest();
      const persistedAfterActive = JSON.parse(
        ensureLocalStorage().getItem('beread.prefs.v1') || '{}'
      ) as { fileViewModes?: Record<string, string> };
      expect(persistedAfterActive.fileViewModes?.[FILE_C]).toBeUndefined();
      expect(persistedAfterActive.fileViewModes?.[FILE_B]).toBe('source');
    } finally {
      clearLocalTreeMutationsForTest();
    }
  });

  it('shows desktop first-run onboarding instead of silent DemoVault fallback on Tauri, and openDemoVault enters DemoVault explicitly', async () => {
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(true);
    ensureLocalStorage().clear();
    useVaultStore.setState({
      vaultPath: '',
      vaultName: '',
      tree: [],
      openTabs: [],
      pinnedTabs: [],
      tabDocs: {},
      activePath: null,
      needsOnboarding: false,
      vaultUnavailable: null,
    });

    const ok = await useVaultStore.getState().initVault();
    expect(ok).toBe(true);
    expect(bridge.openVault).not.toHaveBeenCalled();
    expect(useVaultStore.getState().needsOnboarding).toBe(true);
    expect(useVaultStore.getState().vaultUnavailable).toBeNull();
    expect(useVaultStore.getState().vaultPath).toBe('');

    vi.mocked(bridge.openVault).mockResolvedValueOnce({
      rootPath: '/DemoVault',
      name: 'DemoVault',
      isIcloudDrive: false,
    });
    const demoOk = await useVaultStore.getState().openDemoVault();
    expect(demoOk).toBe(true);
    expect(bridge.openVault).toHaveBeenCalledWith('/DemoVault');
    expect(useVaultStore.getState().vaultPath).toBe('/DemoVault');
    expect(useVaultStore.getState().needsOnboarding).toBe(false);
    expect(useVaultStore.getState().vaultUnavailable).toBeNull();
  });

  it('sets vaultUnavailable without overwriting saved prefs on Tauri cold-launch failure, and recovers via retryUnavailableVault', async () => {
    const missingVault = '/Volumes/OfflineDrive/MyNotes';
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(true);
    ensureLocalStorage().setItem(
      'beread.prefs.v1',
      JSON.stringify({
        vaultPath: missingVault,
        activePath: `${missingVault}/index.md`,
        openTabs: [`${missingVault}/index.md`],
      })
    );
    useVaultStore.setState({
      vaultPath: missingVault,
      vaultName: '',
      activePath: `${missingVault}/index.md`,
      openTabs: [`${missingVault}/index.md`],
      tree: [],
      needsOnboarding: false,
      vaultUnavailable: null,
    });

    vi.mocked(bridge.openVault).mockRejectedValueOnce(new Error('Disk not mounted'));
    const ok = await useVaultStore.getState().initVault();
    expect(ok).toBe(false);
    expect(bridge.openVault).toHaveBeenCalledTimes(1);
    expect(bridge.openVault).toHaveBeenCalledWith(missingVault);
    expect(useVaultStore.getState().vaultUnavailable).toEqual({
      path: missingVault,
      error: 'Disk not mounted',
    });
    expect(useVaultStore.getState().needsOnboarding).toBe(false);
    expect(useVaultStore.getState().activePath).toBeNull();

    // Persisted prefs must still hold the unavailable vaultPath (never overwritten with DemoVault)
    flushPrefsForTest();
    const savedPrefs = JSON.parse(ensureLocalStorage().getItem('beread.prefs.v1') || '{}');
    expect(savedPrefs.vaultPath).toBe(missingVault);

    // Retry succeeds once disk is back online
    vi.mocked(bridge.openVault).mockResolvedValueOnce({
      rootPath: missingVault,
      name: 'MyNotes',
      isIcloudDrive: false,
    });
    const recovered = await useVaultStore.getState().retryUnavailableVault();
    expect(recovered).toBe(true);
    expect(useVaultStore.getState().vaultUnavailable).toBeNull();
    expect(useVaultStore.getState().needsOnboarding).toBe(false);
    expect(useVaultStore.getState().vaultPath).toBe(missingVault);
    expect(useVaultStore.getState().vaultName).toBe('MyNotes');
  });

  it('rethrows errors from syncVaultGit after notifying status so callers never show sync success', async () => {
    vi.mocked(bridge.gitSync).mockRejectedValueOnce(new Error('non-fast-forward rejected'));

    await expect(
      useVaultStore.getState().syncVaultGit(VAULT_ROOT, 'auto sync')
    ).rejects.toThrow('non-fast-forward rejected');
    expect(useVaultStore.getState().statusMessage).toContain('Git 同步失败');
    expect(useVaultStore.getState().statusMessage).toContain('non-fast-forward rejected');
  });

  it('flushes or backs up affected dirty drafts before deleteEntry and aborts delete if backup/save fails', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    await useVaultStore.getState().selectFile(FILE_NESTED, { newTab: true });
    useVaultStore.getState().updateContentFromEditor('# Nested\nUnsaved folder draft');
    await useVaultStore.getState().selectFile(FILE_A);

    // 1. Deleting folder with dirty background tab flushes dirty draft before deleteVaultEntry
    const callOrder: string[] = [];
    vi.mocked(bridge.writeDocumentAtomic).mockImplementationOnce(async (p, content) => {
      callOrder.push(`write:${p}`);
      const sha256 = nextSha('flush-del');
      diskFiles.set(p, { content, sha256 });
      return { path: p, sha256 };
    });
    vi.mocked(bridge.deleteVaultEntry).mockImplementationOnce(async (p) => {
      callOrder.push(`delete:${p}`);
    });
    mockTree = [
      { name: 'a.md', path: FILE_A, isDir: false, isMarkdown: true },
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
    ];
    await useVaultStore.getState().deleteEntry(FOLDER_NOTES);
    expect(callOrder).toEqual([`write:${FILE_NESTED}`, `delete:${FOLDER_NOTES}`]);

    // 2. When save fails on dirty active file, falls back to saveUnsavedBackup; if backup also fails, aborts delete
    useVaultStore.getState().updateContentFromEditor('# A\nCritical unsaved edit');
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(new Error('EACCES'));
    vi.mocked(bridge.saveUnsavedBackup).mockRejectedValueOnce(new Error('Disk full'));
    vi.mocked(bridge.deleteVaultEntry).mockClear();

    await expect(useVaultStore.getState().deleteEntry(FILE_A)).rejects.toThrow('删除已取消');
    expect(bridge.saveUnsavedBackup).toHaveBeenCalledWith(FILE_A, '# A\nCritical unsaved edit');
    expect(bridge.deleteVaultEntry).not.toHaveBeenCalled();

    // 3. When save fails but saveUnsavedBackup succeeds, delete proceeds safely
    vi.mocked(bridge.writeDocumentAtomic).mockRejectedValueOnce(new Error('EACCES'));
    vi.mocked(bridge.saveUnsavedBackup).mockResolvedValueOnce('/backups/a.md');
    mockTree = [
      { name: 'b.md', path: FILE_B, isDir: false, isMarkdown: true },
      { name: 'c.md', path: FILE_C, isDir: false, isMarkdown: true },
    ];
    await useVaultStore.getState().deleteEntry(FILE_A);
    expect(bridge.saveUnsavedBackup).toHaveBeenCalledWith(FILE_A, '# A\nCritical unsaved edit');
    expect(bridge.deleteVaultEntry).toHaveBeenCalledWith(FILE_A);
  });

  it('backs up the changed disk version via saveUnsavedBackup before overwriting on resolveExternalConflict("keep_local")', async () => {
    await useVaultStore.getState().selectFile(FILE_A);
    useVaultStore.getState().updateContentFromEditor('# A\nLocal override');
    diskFiles.set(FILE_A, {
      content: '# A\nExternal AI update',
      sha256: nextSha('ext-ai'),
    });
    await useVaultStore.getState().handleExternalFileChange([
      { kind: 'modified', path: FILE_A, vaultRoot: VAULT_ROOT },
    ]);

    const order: string[] = [];
    vi.mocked(bridge.saveUnsavedBackup).mockImplementationOnce(async (p, content) => {
      order.push(`backup:${p}:${content}`);
      return '/backups/disk-a.md';
    });
    vi.mocked(bridge.writeDocumentAtomic).mockImplementationOnce(async (p, content) => {
      order.push(`write:${p}:${content}`);
      const sha256 = nextSha('kept');
      diskFiles.set(p, { content, sha256 });
      return { path: p, sha256 };
    });

    await useVaultStore.getState().resolveExternalConflict('keep_local');
    expect(order).toEqual([
      `backup:${FILE_A}:# A\nExternal AI update`,
      `write:${FILE_A}:# A\nLocal override`,
    ]);
    expect(useVaultStore.getState().externalConflict).toBeNull();
  });
});
