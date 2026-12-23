import { create } from 'zustand';
import { t } from '../i18n';
import type {
  ColorMode,
  CustomizableShortcutId,
  DiskChangeEvent,
  ExternalFileEntry,
  GitStatusInfo,
  GitSyncResult,
  InPageFindState,
  PageWidth,
  PendingScrollTarget,
  S3EncryptionMode,
  S3SyncPhase,
  S3SyncResult,
  S3VaultRuntimeState,
  S3VaultStatusInfo,
  ShortcutBinding,
  ShortcutOverrides,
  SurgicalPatchRequest,
  TabDocumentState,
  TreeNode,
  TreeSortOrder,
  UndoTransaction,
  VaultInfo,
  VaultSessionSnapshot,
  VaultSummary,
  VaultSyncConfig,
  VaultSyncMode,
  ViewMode,
} from '../types';
import { extractFrontmatterMeta } from '../editor/frontmatter';
import {
  charOffsetToByteOffset,
  computeMinimalBytePatch,
} from '../editor/livePreview/utf8Range';
import { applySurgicalPatchInMemory } from '../html_blocks/writeback';
import * as bridge from '../services/bridge';
import { DEMO_VAULT_ROOT } from '../services/demoVault';
import { copyTextToClipboard } from '../utils/clipboard';
import { setOpenVaultTree } from '../utils/markdownLink';
import {
  findConflictingShortcuts,
  getShortcutDefinition,
  isCustomizableShortcutId,
  isValidShortcutBinding,
} from '../utils/shortcuts';
import {
  formatDocumentPath,
  toLogicalIcloudPath,
  type CopyPathMode,
} from '../utils/vaultPath';

const PREFS_STORAGE_KEY = 'beread.prefs.v1';
const MAX_RECENT_PATHS = 16;
const MAX_PINNED_VAULTS = 9;
const MAX_VAULT_SESSIONS = 24;
const MAX_FILE_VIEW_MODES = 256;
const SCRATCH_VAULT_ROOT = '__scratch__';
export const MAX_UNDO_STACK_SIZE = 100;
export const MAX_LOADED_CLEAN_BACKGROUND_TABS = 12;
export const S3_AUTO_SYNC_DEBOUNCE_MS = 2_500;
export const S3_INITIAL_SYNC_STALE_MS = 10_000;

let hasDrainedPendingOpenedFiles = false;

let tabAccessSeq = 0;
const tabAccessOrder = new Map<string, number>();

export interface TabEditorViewState {
  scrollTop: number;
  selectionAnchor: number;
  selectionHead: number;
}

const tabEditorViewStateByPath = new Map<string, TabEditorViewState>();

export function getTabEditorViewState(
  path: string
): { scrollTop: number; selectionAnchor: number; selectionHead: number } | undefined {
  return path ? tabEditorViewStateByPath.get(path) : undefined;
}

export function setTabEditorViewState(
  path: string,
  viewState: { scrollTop: number; selectionAnchor: number; selectionHead: number }
): void {
  if (!path) return;
  tabEditorViewStateByPath.set(path, { ...viewState });
}

export function clearTabEditorViewState(path: string): void {
  if (path) tabEditorViewStateByPath.delete(path);
}

export interface ModeSwitchViewportAnchor {
  path: string;
  line: number;
  intraBlockRatio: number;
  atTop: boolean;
}

export type ViewportSamplerPane = 'reading' | 'live-preview' | 'source';

const viewportSamplersByPane = new Map<
  ViewportSamplerPane,
  () => ModeSwitchViewportAnchor | null
>();
let lastInteractedViewportPane: ViewportSamplerPane | null = null;
let modeSwitchViewportAnchor: ModeSwitchViewportAnchor | null = null;

export function registerActiveViewportSampler(
  sampler: (() => ModeSwitchViewportAnchor | null) | null,
  pane: ViewportSamplerPane = 'reading'
): () => void {
  if (sampler === null) {
    viewportSamplersByPane.delete(pane);
    return () => {};
  }
  viewportSamplersByPane.set(pane, sampler);
  return () => {
    if (viewportSamplersByPane.get(pane) === sampler) viewportSamplersByPane.delete(pane);
  };
}

export function markViewportPaneInteracted(pane: ViewportSamplerPane): void {
  lastInteractedViewportPane = pane;
}

function sampleActiveViewportForPath(activePath: string): ModeSwitchViewportAnchor | null {
  if (!activePath || viewportSamplersByPane.size === 0) return null;
  const tryPane = (pane: ViewportSamplerPane): ModeSwitchViewportAnchor | null => {
    const fn = viewportSamplersByPane.get(pane);
    if (!fn) return null;
    try {
      const sampled = fn();
      return sampled && sampled.path === activePath ? sampled : null;
    } catch {
      return null;
    }
  };
  if (viewportSamplersByPane.size === 1) {
    const onlyPane = viewportSamplersByPane.keys().next().value;
    return onlyPane ? tryPane(onlyPane) : null;
  }
  if (lastInteractedViewportPane && viewportSamplersByPane.has(lastInteractedViewportPane)) {
    const preferred = tryPane(lastInteractedViewportPane);
    if (preferred) return preferred;
  }
  let fallbackAtTop: ModeSwitchViewportAnchor | null = null;
  for (const pane of ['reading', 'live-preview', 'source'] as const) {
    const candidate = tryPane(pane);
    if (!candidate) continue;
    if (!candidate.atTop) return candidate;
    if (!fallbackAtTop) fallbackAtTop = candidate;
  }
  return fallbackAtTop;
}

export function peekModeSwitchViewportAnchor(path: string): ModeSwitchViewportAnchor | null {
  return path && modeSwitchViewportAnchor?.path === path ? modeSwitchViewportAnchor : null;
}

export function consumeModeSwitchViewportAnchor(path: string): ModeSwitchViewportAnchor | null {
  const anchor = peekModeSwitchViewportAnchor(path);
  if (anchor) modeSwitchViewportAnchor = null;
  return anchor;
}

function clearModeSwitchViewportAnchor(): void {
  modeSwitchViewportAnchor = null;
  lastInteractedViewportPane = null;
}

interface ReplacedTabHistorySnapshot {
  sha256: string;
  contentHash: string;
  undoStack: UndoTransaction[];
  redoStack: UndoTransaction[];
  pageWidth?: PageWidth;
  viewMode?: ViewMode;
}

const MAX_REPLACED_TAB_HISTORY = 32;
const replacedTabHistoryByPath = new Map<string, ReplacedTabHistorySnapshot>();

function storeReplacedTabHistory(path: string, snapshot: ReplacedTabHistorySnapshot): void {
  if (!path) return;
  if (
    snapshot.undoStack.length === 0 &&
    snapshot.redoStack.length === 0 &&
    snapshot.pageWidth === undefined &&
    snapshot.viewMode === undefined
  ) {
    replacedTabHistoryByPath.delete(path);
    return;
  }
  replacedTabHistoryByPath.delete(path);
  if (replacedTabHistoryByPath.size >= MAX_REPLACED_TAB_HISTORY) {
    const oldestKey = replacedTabHistoryByPath.keys().next().value;
    if (oldestKey !== undefined) replacedTabHistoryByPath.delete(oldestKey);
  }
  replacedTabHistoryByPath.set(path, snapshot);
}

function touchTabAccess(path: string | null | undefined): void {
  if (!path) return;
  tabAccessSeq += 1;
  tabAccessOrder.set(path, tabAccessSeq);
}

function unloadTabDoc(
  tab: TabDocumentState,
  clearHistoryForPath?: string
): TabDocumentState {
  return {
    ...tab,
    content: '',
    savedContent: '',
    lastDiskContent: '',
    sha256: '',
    loaded: false,
    ...(clearHistoryForPath
      ? {
          undoStack: tab.undoStack.filter((tx) => tx.filePath !== clearHistoryForPath),
          redoStack: tab.redoStack.filter((tx) => tx.filePath !== clearHistoryForPath),
        }
      : {}),
  };
}

function evictExcessCleanBackgroundTabs(
  tabDocs: Record<string, TabDocumentState>,
  activePath: string | null,
  pinnedTabs: readonly string[] = [],
  isProtectedPath?: (path: string) => boolean
): Record<string, TabDocumentState> {
  const pinnedSet = new Set(pinnedTabs);
  const cleanLoadedBg: Array<{ path: string; lastUsed: number }> = [];
  for (const [path, tab] of Object.entries(tabDocs)) {
    if (
      path === activePath ||
      pinnedSet.has(path) ||
      !tab.loaded ||
      tab.isDirty ||
      tab.externalConflict !== null ||
      Boolean(isProtectedPath?.(path))
    ) {
      continue;
    }
    cleanLoadedBg.push({ path, lastUsed: tabAccessOrder.get(path) ?? 0 });
  }
  if (cleanLoadedBg.length <= MAX_LOADED_CLEAN_BACKGROUND_TABS) return tabDocs;
  cleanLoadedBg.sort((a, b) => a.lastUsed - b.lastUsed);
  const evictCount = cleanLoadedBg.length - MAX_LOADED_CLEAN_BACKGROUND_TABS;
  const nextTabDocs: Record<string, TabDocumentState> = { ...tabDocs };
  for (let i = 0; i < evictCount; i += 1) {
    const evictPath = cleanLoadedBg[i].path;
    const prevTab = tabDocs[evictPath];
    nextTabDocs[evictPath] = prevTab ? unloadTabDoc(prevTab) : createUnloadedTabDoc(evictPath);
    tabAccessOrder.delete(evictPath);
  }
  return nextTabDocs;
}

function fingerprintContent(text: string): string {
  // Dual independent 32-bit FNV-1a / DJB2-xor passes + exact UTF-16 length.
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 = (Math.imul(h2, 33) ^ code) >>> 0;
  }
  return `${text.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function pushUndoEntry(stack: UndoTransaction[], tx: UndoTransaction): UndoTransaction[] {
  return stack.length >= MAX_UNDO_STACK_SIZE
    ? [...stack.slice(stack.length - MAX_UNDO_STACK_SIZE + 1), tx]
    : [...stack, tx];
}

function createUndoTransaction(
  prefix: string,
  filePath: string,
  startByte: number,
  oldUtf8: string,
  newUtf8: string,
  beforeContent: string,
  afterContent: string,
  label: string
): UndoTransaction {
  return {
    id: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    filePath,
    startByte,
    oldUtf8,
    newUtf8,
    beforeHash: fingerprintContent(beforeContent),
    afterHash: fingerprintContent(afterContent),
    timestamp: Date.now(),
    label,
  };
}

function matchesPathPrefix(target: string, prefix: string): boolean {
  return target === prefix || target.startsWith(`${prefix}/`);
}

function omitMapKey<V>(map: Record<string, V>, key: string): Record<string, V> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

function statusPatch(
  state: Pick<VaultState, 'statusMessageSeq'>,
  message: string
): Pick<VaultState, 'statusMessage' | 'statusMessageSeq'> {
  return { statusMessage: message, statusMessageSeq: state.statusMessageSeq + 1 };
}

export type BeforeVaultSwitchHook = (
  fromPath: string,
  toPath: string
) => Promise<void> | void;

export type BeforeVaultLeaveGuard = (
  fromPath: string,
  toPath: string
) => Promise<boolean> | boolean;

export type EntryPathChangedHook = (fromPath: string, toPath: string) => void;

export type BeforeEntryRenameHook = (
  matchesPath: (path: string) => boolean
) => Promise<boolean | void> | boolean | void;

export type BeforeFlushHook = (targetPath?: string) => void | Promise<void>;

const beforeVaultSwitchHooks = new Set<BeforeVaultSwitchHook>();
const beforeVaultLeaveGuards = new Set<BeforeVaultLeaveGuard>();
const entryPathChangedHooks = new Set<EntryPathChangedHook>();
const beforeEntryRenameHooks = new Set<BeforeEntryRenameHook>();
const beforeFlushHooks = new Set<BeforeFlushHook>();
const preAiFlushCallbacks = new Map<string, () => Promise<void> | void>();
let switchCommitLocked = false;

function addListener<T>(set: Set<T>, fn: T): () => void {
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

export const registerBeforeVaultSwitchHook = (fn: BeforeVaultSwitchHook) =>
  addListener(beforeVaultSwitchHooks, fn);

export const registerBeforeVaultLeaveGuard = (fn: BeforeVaultLeaveGuard) =>
  addListener(beforeVaultLeaveGuards, fn);

export const registerEntryPathChangedHook = (fn: EntryPathChangedHook) =>
  addListener(entryPathChangedHooks, fn);

export const registerBeforeEntryRenameHook = (fn: BeforeEntryRenameHook) =>
  addListener(beforeEntryRenameHooks, fn);

export const SIDEBAR_WIDTH_DEFAULT = 268;
export const SIDEBAR_WIDTH_MIN = 210;
export const SIDEBAR_WIDTH_MAX = 440;
export const SIDEBAR_COLLAPSE_THRESHOLD = 110;

export function clampSidebarWidth(width: number): number {
  return Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.round(width)));
}

export const PANEL_OPACITY_DEFAULT = 0.92;
export const PANEL_OPACITY_MIN = 0;
export const PANEL_OPACITY_MAX = 1;

export function clampPanelOpacity(v: number): number {
  if (!Number.isFinite(v)) return PANEL_OPACITY_DEFAULT;
  const clamped = Math.max(PANEL_OPACITY_MIN, Math.min(PANEL_OPACITY_MAX, v));
  return Math.round(clamped * 100) / 100;
}

interface PersistedPrefs {
  vaultPath?: string;
  activePath?: string | null;
  openTabs?: string[];
  pinnedTabs?: string[];
  colorMode?: ColorMode;
  pageWidth?: PageWidth;
  leftSidebarOpen?: boolean;
  sidebarWidth?: number;
  panelOpacity?: number;
  topBarAutoHide?: boolean;
  treeSortOrder?: TreeSortOrder;
  recentPaths?: string[];
  pinnedVaults?: string[];
  vaultSessions?: Record<string, VaultSessionSnapshot>;
  fileViewModes?: Record<string, ViewMode>;
  vaultSyncConfigs?: Record<string, VaultSyncConfig>;
  scratchFiles?: string[];
  shortcutOverrides?: ShortcutOverrides;
}

function pruneVaultSessions(
  sessions: Record<string, VaultSessionSnapshot>
): Record<string, VaultSessionSnapshot> {
  const entries = Object.entries(sessions);
  if (entries.length <= MAX_VAULT_SESSIONS) {
    return sessions;
  }
  entries.sort((a, b) => b[1].lastOpenedAt - a[1].lastOpenedAt);
  return Object.fromEntries(entries.slice(0, MAX_VAULT_SESSIONS));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseRecordMap<T>(
  value: unknown,
  parseEntry: (key: string, raw: unknown) => [string, T] | null,
  finalize?: (map: Record<string, T>) => Record<string, T>
): Record<string, T> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const result: Record<string, T> = {};
  for (const [key, raw] of Object.entries(value)) {
    const parsed = parseEntry(key, raw);
    if (parsed) {
      result[parsed[0]] = parsed[1];
    }
  }
  return finalize ? finalize(result) : result;
}

function parseVaultSessions(
  value: unknown
): Record<string, VaultSessionSnapshot> | undefined {
  return parseRecordMap<VaultSessionSnapshot>(
    value,
    (key, raw) => {
      if (!key || !isPlainRecord(raw)) return null;
      const openTabs = parseUniqueNonEmptyStrings(raw.openTabs) ?? [];
      const openSet = new Set(openTabs);
      const pinnedTabs = (
        parseUniqueNonEmptyStrings(raw.pinnedTabs) ?? []
      ).filter((p) => openSet.has(p));
      return [
        key,
        {
          activePath:
            typeof raw.activePath === 'string' && raw.activePath.length > 0
              ? raw.activePath
              : null,
          openTabs: normalizeTabOrder(openTabs, pinnedTabs),
          pinnedTabs,
          lastOpenedAt:
            typeof raw.lastOpenedAt === 'number' &&
            Number.isFinite(raw.lastOpenedAt)
              ? raw.lastOpenedAt
              : 0,
        },
      ];
    },
    pruneVaultSessions
  );
}

function parseUniqueNonEmptyStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export function normalizeTabOrder(
  openTabs: string[],
  _pinnedTabs?: string[]
): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const path of openTabs) {
    if (!path || seen.has(path)) continue;
    seen.add(path);
    normalized.push(path);
  }
  return normalized;
}

function emptyActiveDocFields() {
  return {
    activePath: null as string | null,
    content: '',
    savedContent: '',
    lastDiskContent: '',
    sha256: '',
    isDirty: false,
    externalConflict: null as { diskContent: string } | null,
    undoStack: [] as UndoTransaction[],
    redoStack: [] as UndoTransaction[],
  };
}

function createUnloadedTabDoc(path: string): TabDocumentState {
  return {
    path,
    content: '',
    savedContent: '',
    lastDiskContent: '',
    sha256: '',
    isDirty: false,
    externalConflict: null,
    undoStack: [],
    redoStack: [],
    loaded: false,
  };
}

function snapshotActiveTabDoc(state: VaultState): TabDocumentState | null {
  if (!state.activePath) return null;
  const existing = state.tabDocs[state.activePath];
  const resolvedViewMode =
    existing?.viewMode ?? state.fileViewModes[state.activePath];
  return {
    path: state.activePath,
    content: state.content,
    savedContent: state.savedContent,
    lastDiskContent: state.lastDiskContent,
    sha256: state.sha256,
    isDirty: state.isDirty,
    externalConflict: state.externalConflict,
    undoStack: state.undoStack,
    redoStack: state.redoStack,
    ...(existing?.pageWidth !== undefined
      ? { pageWidth: existing.pageWidth }
      : {}),
    ...(resolvedViewMode !== undefined ? { viewMode: resolvedViewMode } : {}),
    loaded: true,
  };
}

function withSyncedActiveTab(
  state: VaultState,
  overrides: Partial<Omit<TabDocumentState, 'path' | 'loaded'>>
): Record<string, TabDocumentState> {
  if (!state.activePath) return state.tabDocs;
  const currentTab = state.tabDocs[state.activePath];
  const nextPageWidth =
    'pageWidth' in overrides ? overrides.pageWidth : currentTab?.pageWidth;
  const nextViewMode =
    'viewMode' in overrides ? overrides.viewMode : currentTab?.viewMode;
  const nextTab: TabDocumentState = {
    path: state.activePath,
    content: overrides.content ?? state.content,
    savedContent: overrides.savedContent ?? state.savedContent,
    lastDiskContent: overrides.lastDiskContent ?? state.lastDiskContent,
    sha256: overrides.sha256 ?? state.sha256,
    isDirty: overrides.isDirty ?? state.isDirty,
    externalConflict:
      'externalConflict' in overrides
        ? (overrides.externalConflict ?? null)
        : state.externalConflict,
    undoStack: overrides.undoStack ?? state.undoStack,
    redoStack: overrides.redoStack ?? state.redoStack,
    ...(nextPageWidth !== undefined ? { pageWidth: nextPageWidth } : {}),
    ...(nextViewMode !== undefined ? { viewMode: nextViewMode } : {}),
    loaded: true,
  };
  return {
    ...state.tabDocs,
    [state.activePath]: nextTab,
  };
}

function buildLoadedTabDoc(
  path: string,
  doc: { content: string; sha256: string },
  extras?: Partial<Pick<TabDocumentState, 'undoStack' | 'redoStack' | 'pageWidth' | 'viewMode'>>
): TabDocumentState {
  return {
    path,
    content: doc.content,
    savedContent: doc.content,
    lastDiskContent: doc.content,
    sha256: doc.sha256,
    isDirty: false,
    externalConflict: null,
    undoStack: extras?.undoStack ?? [],
    redoStack: extras?.redoStack ?? [],
    ...(extras?.pageWidth !== undefined ? { pageWidth: extras.pageWidth } : {}),
    ...(extras?.viewMode !== undefined ? { viewMode: extras.viewMode } : {}),
    loaded: true,
  };
}

function getLiveTabDoc(state: VaultState, path: string): TabDocumentState | undefined {
  return state.activePath === path ? (snapshotActiveTabDoc(state) ?? undefined) : state.tabDocs[path];
}

function isTabCurrentlyDirty(state: VaultState, path: string): boolean {
  return state.activePath === path ? state.isDirty : Boolean(state.tabDocs[path]?.isDirty);
}

function isTabDirtyWithDiff(state: VaultState, path: string): boolean {
  const tab = getLiveTabDoc(state, path);
  return Boolean(tab?.isDirty && tab.content !== tab.savedContent);
}

function hasTabConflict(state: VaultState, path: string): boolean {
  return state.activePath === path
    ? state.externalConflict !== null
    : Boolean(state.tabDocs[path]?.externalConflict);
}

function extractDocPageWidth(content: string): PageWidth | undefined {
  const meta = extractFrontmatterMeta(content);
  return isPageWidth(meta?.width) ? meta.width : undefined;
}

function activateTabFields(
  tab: TabDocumentState,
  state: Pick<VaultState, 'pageWidth' | 'fileViewModes' | 'navHistory' | 'navIndex'>,
  skipNav: boolean,
  viewModeFallback?: ViewMode
) {
  return {
    activePath: tab.path,
    content: tab.content,
    savedContent: tab.savedContent,
    lastDiskContent: tab.lastDiskContent,
    sha256: tab.sha256,
    isDirty: tab.isDirty,
    externalConflict: tab.externalConflict,
    undoStack: tab.undoStack,
    redoStack: tab.redoStack,
    pageWidth: tab.pageWidth ?? state.pageWidth,
    viewMode: resolvePageViewMode(tab.path, tab, state.fileViewModes, viewModeFallback),
    ...pushNavHistory(state, tab.path, skipNav),
  };
}

function isColorMode(v: unknown): v is ColorMode {
  return v === 'light' || v === 'dark' || v === 'system';
}

function isPageWidth(v: unknown): v is PageWidth {
  return v === 'standard' || v === 'wide' || v === 'full';
}

function isViewMode(v: unknown): v is ViewMode {
  return v === 'read' || v === 'edit' || v === 'source' || v === 'split';
}

function isVaultSyncMode(v: unknown): v is VaultSyncMode {
  return v === 'local' || v === 'git' || v === 's3';
}

function normalizeFsPath(raw: string): string {
  const unified = raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
}

function normalizeVaultKey(path: string): string {
  return normalizeFsPath(path) || path.trim();
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path.trim());
}

function isPathInsideVault(path: string, vaultPath: string): boolean {
  const normVault = normalizeVaultKey(vaultPath);
  const normPath = normalizeFsPath(path);
  if (!normVault || !normPath) return false;
  return !normPath.startsWith('/') || matchesPathPrefix(normPath, normVault);
}

/** Loose files plus tabs restored from outside the vault: everything the vault watcher does not cover. */
function externalPathsToWatch(
  state: Pick<VaultState, 'scratchFiles' | 'openTabs' | 'vaultPath'>
): string[] {
  const outsideTabs = state.openTabs.filter(
    (path) => path.startsWith('/') && !isPathInsideVault(path, state.vaultPath ?? '')
  );
  return Array.from(new Set([...state.scratchFiles, ...outsideTabs]));
}

function resolveEventAbsolutePath(ev: DiskChangeEvent, vaultPath: string): string {
  const rawPath = ev.path ? normalizeFsPath(ev.path) : '';
  if (rawPath.startsWith('/') || ev.vaultRoot === SCRATCH_VAULT_ROOT) return rawPath;
  const root = ev.vaultRoot ? normalizeFsPath(ev.vaultRoot) : vaultPath ? normalizeFsPath(vaultPath) : '';
  const relCandidate = ev.relPath ? normalizeFsPath(ev.relPath) : rawPath;
  if (!relCandidate || relCandidate.startsWith('/')) return relCandidate;
  return root ? normalizeFsPath(`${root}/${relCandidate.replace(/^\/+/, '')}`) : relCandidate;
}

function pruneFileViewModes(
  map: Record<string, ViewMode>,
  shouldRemove?: (path: string) => boolean
): Record<string, ViewMode> {
  let entries = Object.entries(map);
  let removed = false;
  if (shouldRemove) {
    const filtered = entries.filter(([key]) => !shouldRemove(key));
    removed = filtered.length !== entries.length;
    entries = filtered;
  }
  if (!removed && entries.length <= MAX_FILE_VIEW_MODES) {
    return map;
  }
  return Object.fromEntries(
    entries.length <= MAX_FILE_VIEW_MODES
      ? entries
      : entries.slice(entries.length - MAX_FILE_VIEW_MODES)
  );
}

function setFileViewModeEntry(
  map: Record<string, ViewMode>,
  path: string,
  mode: ViewMode
): Record<string, ViewMode> {
  const next = omitMapKey(map, path);
  return pruneFileViewModes({ ...next, [path]: mode });
}

function parseFileViewModes(value: unknown): Record<string, ViewMode> | undefined {
  return parseRecordMap<ViewMode>(
    value,
    (key, raw) => (key && isViewMode(raw) ? [key, raw] : null),
    pruneFileViewModes
  );
}

function parseVaultSyncConfigs(value: unknown): Record<string, VaultSyncConfig> | undefined {
  return parseRecordMap<VaultSyncConfig>(value, (rawKey, rawVal) => {
    const key = normalizeVaultKey(rawKey);
    if (!key || !isPlainRecord(rawVal) || !isVaultSyncMode(rawVal.mode)) {
      return null;
    }
    return [
      key,
      {
        mode: rawVal.mode,
        ...(typeof rawVal.autoCommitMessage === 'string' && rawVal.autoCommitMessage.length > 0
          ? { autoCommitMessage: rawVal.autoCommitMessage }
          : {}),
      },
    ];
  });
}

function parseShortcutOverrides(value: unknown): ShortcutOverrides | undefined {
  if (!isPlainRecord(value)) return undefined;
  const result: ShortcutOverrides = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!isCustomizableShortcutId(key)) continue;
    if (raw === null) {
      result[key] = null;
    } else if (typeof raw === 'string') {
      const def = getShortcutDefinition(key);
      if (isValidShortcutBinding(raw, def.kind) && raw !== def.defaultBinding) {
        result[key] = raw;
      }
    }
  }
  return result;
}

function resolvePageViewMode(
  targetPath: string | null,
  tab: TabDocumentState | undefined,
  fileViewModes: Record<string, ViewMode>,
  fallback?: ViewMode
): ViewMode {
  return targetPath ? (tab?.viewMode ?? fileViewModes[targetPath] ?? fallback ?? 'read') : 'read';
}

function isTreeSortOrder(v: unknown): v is TreeSortOrder {
  return v === 'name-asc' || v === 'name-desc' || v === 'modified-desc';
}

interface PrefsStateSnapshot {
  vaultPath: string;
  activePath: string | null;
  openTabs: string[];
  pinnedTabs: string[];
  colorMode: ColorMode;
  pageWidth: PageWidth;
  leftSidebarOpen: boolean;
  sidebarWidth: number;
  panelOpacity: number;
  topBarAutoHide: boolean;
  treeSortOrder: TreeSortOrder;
  recentPaths: string[];
  pinnedVaults: string[];
  vaultSessions: Record<string, VaultSessionSnapshot>;
  fileViewModes: Record<string, ViewMode>;
  vaultSyncConfigs: Record<string, VaultSyncConfig>;
  scratchFiles: string[];
  shortcutOverrides: ShortcutOverrides;
}

type PrefsFieldSpec<K extends keyof PrefsStateSnapshot> = {
  parse: (raw: unknown) => PrefsStateSnapshot[K] | undefined;
  serialize?: (state: PrefsStateSnapshot) => PrefsStateSnapshot[K];
};

const parseBool = (v: unknown): boolean | undefined =>
  typeof v === 'boolean' ? v : undefined;
const parseClampedNumber =
  (clamp: (n: number) => number) =>
  (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? clamp(v) : undefined;
const parseGuard =
  <T>(guard: (v: unknown) => v is T) =>
  (v: unknown): T | undefined =>
    guard(v) ? v : undefined;
const parseLimitedStrings =
  (max: number) =>
  (v: unknown): string[] | undefined =>
    parseUniqueNonEmptyStrings(v)?.slice(0, max);

// Legacy themePreset and rightSidebarOpen fields are intentionally ignored.
const PREFS_FIELD_TABLE: {
  [K in keyof PrefsStateSnapshot]: PrefsFieldSpec<K>;
} = {
  vaultPath: { parse: (v) => (typeof v === 'string' ? v : undefined) },
  activePath: {
    parse: (v) => (typeof v === 'string' || v === null ? v : undefined),
  },
  openTabs: { parse: parseUniqueNonEmptyStrings },
  pinnedTabs: { parse: parseUniqueNonEmptyStrings },
  colorMode: { parse: parseGuard(isColorMode) },
  pageWidth: { parse: parseGuard(isPageWidth) },
  leftSidebarOpen: { parse: parseBool },
  sidebarWidth: { parse: parseClampedNumber(clampSidebarWidth) },
  panelOpacity: { parse: parseClampedNumber(clampPanelOpacity) },
  topBarAutoHide: { parse: parseBool },
  treeSortOrder: { parse: parseGuard(isTreeSortOrder) },
  recentPaths: { parse: parseLimitedStrings(MAX_RECENT_PATHS) },
  pinnedVaults: { parse: parseLimitedStrings(MAX_PINNED_VAULTS) },
  vaultSessions: {
    parse: parseVaultSessions,
    serialize: (state) =>
      pruneVaultSessions(
        state.vaultPath
          ? {
              ...state.vaultSessions,
              [state.vaultPath]: {
                activePath: state.activePath,
                openTabs: state.openTabs,
                pinnedTabs: state.pinnedTabs,
                lastOpenedAt:
                  state.vaultSessions[state.vaultPath]?.lastOpenedAt ??
                  Date.now(),
              },
            }
          : state.vaultSessions
      ),
  },
  fileViewModes: {
    parse: parseFileViewModes,
    serialize: (state) => pruneFileViewModes(state.fileViewModes),
  },
  vaultSyncConfigs: { parse: parseVaultSyncConfigs },
  scratchFiles: {
    parse: (v) =>
      parseUniqueNonEmptyStrings(v)?.filter((p) => isMarkdownPath(p)),
  },
  shortcutOverrides: { parse: parseShortcutOverrides },
};

const PREFS_FIELD_KEYS = Object.keys(PREFS_FIELD_TABLE) as Array<
  keyof PrefsStateSnapshot
>;

function loadPrefs(): PersistedPrefs {
  if (typeof window === 'undefined' || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return {};
    const prefs: PersistedPrefs = {};
    for (const key of PREFS_FIELD_KEYS) {
      const value = PREFS_FIELD_TABLE[key].parse(parsed[key]);
      if (value !== undefined) {
        (prefs as Record<string, unknown>)[key] = value;
      }
    }
    return prefs;
  } catch {
    return {};
  }
}

const PREFS_SAVE_DEBOUNCE_MS = 150;
let prefsSaveTimer: ReturnType<typeof setTimeout> | null = null;
let prefsSavePending = false;
let prefsFlushListenersRegistered = false;

function writePrefsNow(state: PrefsStateSnapshot): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    const payload: Record<string, unknown> = {};
    for (const key of PREFS_FIELD_KEYS) {
      const serialize = PREFS_FIELD_TABLE[key].serialize;
      payload[key] = serialize ? serialize(state) : state[key];
    }
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function flushPrefs(): void {
  if (prefsSaveTimer !== null) {
    clearTimeout(prefsSaveTimer);
    prefsSaveTimer = null;
  }
  if (!prefsSavePending) {
    return;
  }
  prefsSavePending = false;
  writePrefsNow(useVaultStore.getState());
}

export function flushPrefsForTest(): void {
  flushPrefs();
}

function ensurePrefsFlushListeners(): void {
  if (prefsFlushListenersRegistered || typeof window === 'undefined') {
    return;
  }
  prefsFlushListenersRegistered = true;
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', flushPrefs);
    window.addEventListener('pagehide', flushPrefs);
  }
}

ensurePrefsFlushListeners();

function savePrefs(_state?: PrefsStateSnapshot): void {
  ensurePrefsFlushListeners();
  prefsSavePending = true;
  if (prefsSaveTimer !== null) {
    clearTimeout(prefsSaveTimer);
  }
  prefsSaveTimer = setTimeout(flushPrefs, PREFS_SAVE_DEBOUNCE_MS);
}

const TREE_REFRESH_KINDS = new Set<string>([
  'created',
  'deleted',
  'renamed',
  'icloud_placeholder',
]);

const LOCAL_TREE_MUTATION_SUPPRESS_MS = 800;
type LocalTreeMutationKind = 'present' | 'absent';
const recentLocalTreeMutations = new Map<
  string,
  { kind: LocalTreeMutationKind; expiresAt: number }
>();

function normalizeMutationPath(
  path: string,
  vaultPath?: string | null
): string {
  const trimmed = path.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  const normalizedRoot = vaultPath ? vaultPath.replace(/\/+$/, '') : '';
  if (normalizedRoot) {
    return `${normalizedRoot}/${trimmed.replace(/^\/+/, '')}`.replace(/\/+$/, '');
  }
  return trimmed;
}

function recordLocalTreeMutation(
  rawPath: string | null | undefined,
  kind: LocalTreeMutationKind,
  vaultPath?: string | null
): void {
  if (!rawPath) return;
  const normalized = normalizeMutationPath(rawPath, vaultPath);
  if (!normalized) return;
  const now = Date.now();
  if (recentLocalTreeMutations.size >= 32) {
    for (const [k, entry] of recentLocalTreeMutations.entries()) {
      if (entry.expiresAt <= now) {
        recentLocalTreeMutations.delete(k);
      }
    }
  }
  recentLocalTreeMutations.set(normalized, {
    kind,
    expiresAt: now + LOCAL_TREE_MUTATION_SUPPRESS_MS,
  });
}

const s3AutoSyncTimersByVault = new Map<string, ReturnType<typeof setTimeout>>();
const s3SyncInFlightByVault = new Map<string, Promise<S3SyncResult | null>>();
const s3PendingFollowUpByVault = new Set<string>();

interface RecentS3SyncMutationEntry {
  op: 'write' | 'delete';
  expectedSha256?: string;
  expectedContent?: string;
  expiresAt: number;
}

type S3SyncMutationSpec = Omit<RecentS3SyncMutationEntry, 'expiresAt'>;

const S3_SYNC_ECHO_SUPPRESS_MS = 2_000;
const recentS3SyncMutationsByPath = new Map<string, RecentS3SyncMutationEntry>();

function toAbsVaultPath(vaultRoot: string, relOrAbs: string): string {
  const cleaned = relOrAbs.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  const normRoot = vaultRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normRoot) return cleaned;
  return cleaned === normRoot || cleaned.startsWith(`${normRoot}/`)
    ? cleaned
    : `${normRoot}/${cleaned.replace(/^\/+/, '')}`;
}

function pruneExpiredS3SyncMutations(now: number): void {
  if (recentS3SyncMutationsByPath.size < 64) return;
  for (const [k, entry] of recentS3SyncMutationsByPath.entries()) {
    if (entry.expiresAt <= now) recentS3SyncMutationsByPath.delete(k);
  }
}

function recordRecentS3SyncMutations(
  vaultRoot: string,
  entries: Iterable<[string, S3SyncMutationSpec]>
): void {
  const now = Date.now();
  pruneExpiredS3SyncMutations(now);
  const expiresAt = now + S3_SYNC_ECHO_SUPPRESS_MS;
  for (const [rawPath, spec] of entries) {
    const abs = toAbsVaultPath(vaultRoot, rawPath);
    if (!abs) continue;
    recentS3SyncMutationsByPath.set(abs, {
      op: spec.op,
      ...(spec.expectedSha256 ? { expectedSha256: spec.expectedSha256 } : {}),
      ...(spec.expectedContent !== undefined ? { expectedContent: spec.expectedContent } : {}),
      expiresAt,
    });
  }
}

function recordRecentS3SyncMutation(
  vaultRoot: string,
  rawPath: string,
  spec: S3SyncMutationSpec
): void {
  recordRecentS3SyncMutations(vaultRoot, [[rawPath, spec]]);
}

function getRecentS3SyncMutation(absPath: string, now: number): RecentS3SyncMutationEntry | null {
  if (!absPath || recentS3SyncMutationsByPath.size === 0) return null;
  const entry = recentS3SyncMutationsByPath.get(absPath);
  if (!entry) return null;
  if (entry.expiresAt > now) return entry;
  recentS3SyncMutationsByPath.delete(absPath);
  return null;
}

function clearS3AutoSyncTimer(vaultPath: string): void {
  const norm = normalizeVaultKey(vaultPath);
  if (!norm) return;
  const existing = s3AutoSyncTimersByVault.get(norm);
  if (existing !== undefined) {
    clearTimeout(existing);
    s3AutoSyncTimersByVault.delete(norm);
  }
}

function clearAllS3AutoSyncTimers(): void {
  for (const timer of s3AutoSyncTimersByVault.values()) clearTimeout(timer);
  s3AutoSyncTimersByVault.clear();
}

function makeUnconfiguredS3RuntimeState(): S3VaultRuntimeState {
  return {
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
  };
}

function normalizeS3EncryptionFields(
  source?: { encryptionMode?: S3EncryptionMode | null; e2eeUnlocked?: boolean | null } | null,
  fallback?: { encryptionMode?: S3EncryptionMode | null; e2eeUnlocked?: boolean | null } | null
): { encryptionMode: S3EncryptionMode; e2eeUnlocked: boolean } {
  const encryptionMode: S3EncryptionMode =
    (source?.encryptionMode ?? fallback?.encryptionMode) === 'e2ee' ? 'e2ee' : 'standard';
  const e2eeUnlocked =
    encryptionMode === 'e2ee'
      ? typeof source?.e2eeUnlocked === 'boolean'
        ? source.e2eeUnlocked
        : typeof fallback?.e2eeUnlocked === 'boolean'
          ? fallback.e2eeUnlocked
          : false
      : true;
  return { encryptionMode, e2eeUnlocked };
}

function isS3RuntimeLockedE2ee(
  state?: Pick<S3VaultRuntimeState, 'encryptionMode' | 'e2eeUnlocked'> | null
): boolean {
  return Boolean(state && state.encryptionMode === 'e2ee' && state.e2eeUnlocked === false);
}

function buildS3RuntimeState(
  status: S3VaultStatusInfo,
  prev: S3VaultRuntimeState | undefined,
  isSyncing: boolean
): S3VaultRuntimeState {
  if (!status.configured) return makeUnconfiguredS3RuntimeState();
  const { encryptionMode, e2eeUnlocked } = normalizeS3EncryptionFields(status, prev);
  const isLockedE2ee = encryptionMode === 'e2ee' && e2eeUnlocked === false;
  const phase: S3SyncPhase = isSyncing
    ? 'syncing'
    : isLockedE2ee || status.lastSyncedAtMs === null
      ? 'idle'
      : 'synced';
  return {
    configured: true,
    provider: status.provider,
    bucket: status.bucket,
    prefix: status.prefix,
    autoSyncEnabled: status.autoSyncEnabled,
    encryptionMode,
    e2eeUnlocked,
    phase,
    lastSyncedAtMs: status.lastSyncedAtMs,
    trackedFileCount: status.trackedFileCount,
    lastSummary: prev?.lastSummary ?? null,
    lastError: isLockedE2ee ? (prev?.lastError ?? null) : null,
    migrationFollowedNotice: isLockedE2ee ? Boolean(prev?.migrationFollowedNotice) : false,
  };
}

let clearRuntimeCachesForTest: (() => void) | null = null;

export function clearLocalTreeMutationsForTest(): void {
  recentLocalTreeMutations.clear();
  replacedTabHistoryByPath.clear();
  clearModeSwitchViewportAnchor();
  clearAllS3AutoSyncTimers();
  s3SyncInFlightByVault.clear();
  s3PendingFollowUpByVault.clear();
  recentS3SyncMutationsByPath.clear();
  hasDrainedPendingOpenedFiles = false;
  clearRuntimeCachesForTest?.();
}

function findRecentLocalTreeMutation(
  candidatePath: string,
  now: number
): LocalTreeMutationKind | null {
  if (!candidatePath) return null;
  const direct = recentLocalTreeMutations.get(candidatePath);
  if (direct) {
    if (direct.expiresAt > now) {
      return direct.kind;
    }
    recentLocalTreeMutations.delete(candidatePath);
  }
  for (const [mutatedPath, entry] of recentLocalTreeMutations.entries()) {
    if (entry.expiresAt <= now) {
      recentLocalTreeMutations.delete(mutatedPath);
      continue;
    }
    if (candidatePath.startsWith(`${mutatedPath}/`)) {
      return entry.kind;
    }
  }
  return null;
}

function isSuppressedByRecentLocalTreeMutation(
  ev: DiskChangeEvent,
  treeIndex: Map<string, TreeNode>,
  normalizedRoot: string,
  now: number
): boolean {
  if (recentLocalTreeMutations.size === 0 || ev.kind === 'icloud_placeholder') {
    return false;
  }
  const resolvedAbs = resolveEventAbsolutePath(ev, normalizedRoot);
  const mutationKind = findRecentLocalTreeMutation(resolvedAbs, now);
  if (!mutationKind) {
    return false;
  }
  const inTree = isPathInTreeIndex(treeIndex, normalizedRoot, ev);
  if (ev.kind === 'created') {
    return mutationKind === 'present' && inTree;
  }
  if (ev.kind === 'deleted') {
    return mutationKind === 'absent' && !inTree;
  }
  return (
    (mutationKind === 'present' && inTree) ||
    (mutationKind === 'absent' && !inTree)
  );
}

function computeHasAnyDirtyTab(
  tabDocs: Record<string, TabDocumentState>
): boolean {
  for (const tab of Object.values(tabDocs)) {
    if (tab?.isDirty) {
      return true;
    }
  }
  return false;
}

function bumpFileRevisions(
  state: Pick<VaultState, 'fileRevisionByPath' | 'fileRevisionSeq'>,
  paths: Iterable<string>
): Partial<Pick<VaultState, 'fileRevisionByPath' | 'fileRevisionSeq'>> {
  const unique = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeFsPath(raw);
    if (norm) unique.add(norm);
  }
  if (unique.size === 0) {
    return {};
  }
  const nextByPath: Record<string, number> = { ...state.fileRevisionByPath };
  for (const p of unique) {
    nextByPath[p] = (nextByPath[p] ?? 0) + 1;
  }
  return {
    fileRevisionByPath: nextByPath,
    fileRevisionSeq: state.fileRevisionSeq + 1,
  };
}

const treeNodeIndexCache = new WeakMap<TreeNode[], Map<string, TreeNode>>();

function getTreeNodeIndex(nodes: TreeNode[]): Map<string, TreeNode> {
  const cached = treeNodeIndexCache.get(nodes);
  if (cached) {
    return cached;
  }
  const index = new Map<string, TreeNode>();
  const visit = (list: TreeNode[]) => {
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i];
      if (!index.has(node.path)) {
        index.set(node.path, node);
      }
      const normPath = normalizeFsPath(node.path);
      if (normPath && !index.has(normPath)) {
        index.set(normPath, node);
      }
      if (node.isDir && node.children && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  treeNodeIndexCache.set(nodes, index);
  return index;
}

function isPathInTreeIndex(
  treeIndex: Map<string, TreeNode>,
  normalizedRoot: string,
  ev: DiskChangeEvent
): boolean {
  const resolved = resolveEventAbsolutePath(ev, normalizedRoot);
  if (resolved && treeIndex.has(resolved)) {
    return true;
  }
  if (ev.path && treeIndex.has(ev.path)) {
    return true;
  }
  return false;
}

function shouldRefreshTreeForEvents(
  events: DiskChangeEvent[],
  tree: TreeNode[],
  vaultPath: string
): boolean {
  const treeIndex = getTreeNodeIndex(tree);
  const normalizedRoot = normalizeFsPath(vaultPath);
  const now = Date.now();
  return events.some((ev) => {
    if (ev.vaultRoot === SCRATCH_VAULT_ROOT) {
      return false;
    }
    const resolvedPath = resolveEventAbsolutePath(ev, normalizedRoot);
    if (
      resolvedPath &&
      normalizedRoot &&
      resolvedPath.startsWith('/') &&
      !isPathInsideVault(resolvedPath, normalizedRoot)
    ) {
      return false;
    }
    const needsRefresh =
      TREE_REFRESH_KINDS.has(ev.kind) ||
      ev.kind !== 'modified' ||
      !isPathInTreeIndex(treeIndex, normalizedRoot, ev);
    if (!needsRefresh) {
      return false;
    }
    if (
      isSuppressedByRecentLocalTreeMutation(ev, treeIndex, normalizedRoot, now)
    ) {
      return false;
    }
    return true;
  });
}

function findFirstMarkdownFile(nodes: TreeNode[]): string | null {
  for (const node of nodes) {
    if (!node.isDir && (node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name))) {
      return node.path;
    }
    if (node.isDir && node.children) {
      const nested = findFirstMarkdownFile(node.children);
      if (nested) return nested;
    }
  }
  return null;
}

function findTreeNode(nodes: TreeNode[], targetPath: string): TreeNode | null {
  if (nodes.length === 0) return null;
  return getTreeNodeIndex(nodes).get(targetPath) ?? null;
}

let activeWatchUnlisten: (() => void) | null = null;

export interface BlockPatchInput {
  startByte: number;
  endByte: number;
  oldText: string;
  newText: string;
  label?: string;
}

export interface SelectFileOptions {
  newTab?: boolean;
}

function extractErrorCodeAndMessage(err: unknown): {
  code: string;
  message: string;
  combined: string;
} {
  if (err instanceof Error) {
    const code =
      typeof (err as Error & { code?: unknown }).code === 'string'
        ? (err as Error & { code: string }).code
        : '';
    const message = err.message || '';
    const combined = code ? `${code}: ${message}` : message;
    return { code, message, combined };
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as { code?: unknown; message?: unknown; error?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : '';
    const message =
      typeof rec.message === 'string'
        ? rec.message
        : typeof rec.error === 'string'
          ? rec.error
          : '';
    if (code || message) {
      const combined = code && message ? `${code}: ${message}` : code || message;
      return { code, message: message || code, combined };
    }
    try {
      const serialized = JSON.stringify(err);
      return { code: '', message: serialized, combined: serialized };
    } catch {
      // Fall through to String(err)
    }
  }
  const str = String(err);
  return { code: '', message: str, combined: str };
}

function createConflictError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'CONFLICT';
  return err;
}

function isConflictError(err: unknown): boolean {
  const { code, combined } = extractErrorCodeAndMessage(err);
  return /CONFLICT/i.test(code) || /CONFLICT/i.test(combined);
}

function isNotFoundError(err: unknown): boolean {
  const { code, combined } = extractErrorCodeAndMessage(err);
  return (
    /NOT_FOUND|ENOENT/i.test(code) ||
    /NOT_FOUND|not found|ENOENT|no such file/i.test(combined)
  );
}

function isStaleOrMismatchPatchError(err: unknown): boolean {
  const { code, combined } = extractErrorCodeAndMessage(err);
  return (
    /STALE_OFFSET|PATCH_MISMATCH/i.test(code) ||
    /STALE_OFFSET|PATCH_MISMATCH|Invalid byte range|Optimistic lock mismatch/i.test(combined)
  );
}

export function formatSurgicalPatchError(err: unknown): string {
  const { code, message, combined } = extractErrorCodeAndMessage(err);
  if (/CONFLICT/i.test(code) || /CONFLICT/i.test(combined)) {
    return t(
      '保存失败：文件已在外部被修改（CONFLICT），已保留你的输入以便重试',
      'Save failed: file was modified externally (CONFLICT); your edits were preserved for retry'
    );
  }
  if (/PATCH_MISMATCH/i.test(code) || /PATCH_MISMATCH|Optimistic lock mismatch/i.test(combined)) {
    return t(
      '保存失败：块内容与磁盘不一致（PATCH_MISMATCH），已保留你的输入以便重试',
      'Save failed: block content does not match disk (PATCH_MISMATCH); your edits were preserved for retry'
    );
  }
  if (/STALE_OFFSET/i.test(code) || /STALE_OFFSET|Invalid byte range/i.test(combined)) {
    return t(
      '保存失败：块位置已过期（STALE_OFFSET），已保留你的输入以便重试',
      'Save failed: block offset is stale (STALE_OFFSET); your edits were preserved for retry'
    );
  }
  return t('保存失败：{detail}', 'Save failed: {detail}', { detail: message || combined });
}

export interface VaultState {
  vaultPath: string;
  vaultName: string;
  isIcloudDrive: boolean;
  gitStatus: GitStatusInfo | null;
  recentPaths: string[];
  pinnedVaults: string[];
  vaultSessions: Record<string, VaultSessionSnapshot>;
  vaultSummaries: Record<string, VaultSummary>;
  vaultSyncConfigs: Record<string, VaultSyncConfig>;
  s3Statuses: Record<string, S3VaultRuntimeState>;
  fileViewModes: Record<string, ViewMode>;
  scratchFiles: string[];
  scratchFileEntries: Record<string, ExternalFileEntry>;
  sidebarWorkspaceMode: 'vault' | 'scratch';
  isVaultSwitcherOpen: boolean;
  isSwitchingVault: boolean;
  /** Document edits are rejected while true; the editor area must not accept input. */
  isVaultSwitchLocked: boolean;
  needsOnboarding: boolean;
  vaultUnavailable: { path: string; error: string } | null;
  tree: TreeNode[];
  openTabs: string[];
  pinnedTabs: string[];
  tabDocs: Record<string, TabDocumentState>;
  hasAnyDirtyTab: boolean;
  activePath: string | null;
  content: string;
  savedContent: string;
  lastDiskContent: string;
  sha256: string;
  isDirty: boolean;
  externalConflict: { diskContent: string } | null;
  undoStack: UndoTransaction[];
  redoStack: UndoTransaction[];
  colorMode: ColorMode;
  pageWidth: PageWidth;
  viewMode: ViewMode;
  leftSidebarOpen: boolean;
  sidebarWidth: number;
  panelOpacity: number;
  topBarAutoHide: boolean;
  treeSortOrder: TreeSortOrder;
  shortcutOverrides: ShortcutOverrides;
  navHistory: string[];
  navIndex: number;
  focusMode: boolean;
  preFocusLeftSidebarOpen: boolean | null;
  pendingScrollTarget: PendingScrollTarget | null;
  inPageFind: InPageFindState;
  statusMessage: string | null;
  statusMessageSeq: number;
  fileRevisionSeq: number;
  fileRevisionByPath: Record<string, number>;

  initVault: (path?: string) => Promise<boolean>;
  openDemoVault: () => Promise<boolean>;
  retryUnavailableVault: () => Promise<boolean>;
  setVaultSwitcherOpen: (open: boolean) => void;
  toggleVaultSwitcher: () => void;
  switchVault: (path: string) => Promise<boolean>;
  togglePinVault: (path: string) => void;
  removeRecentVault: (path: string) => void;
  refreshVaultSummaries: () => Promise<void>;
  getVaultSyncConfig: (targetVaultPath?: string) => VaultSyncConfig;
  setVaultSyncMode: (targetVaultPath: string, mode: VaultSyncMode) => void;
  addVaultFromPicker: (options?: { switchTo?: boolean }) => Promise<string | null>;
  syncVaultGit: (
    targetVaultPath?: string,
    message?: string
  ) => Promise<GitSyncResult | null>;
  refreshS3VaultStatus: (vaultPath?: string) => Promise<S3VaultRuntimeState | null>;
  syncVaultS3: (vaultPath?: string, options?: { silent?: boolean }) => Promise<S3SyncResult | null>;
  disconnectVaultS3: (vaultPath: string) => Promise<boolean>;
  dismissS3MigrationNotice: (vaultPath?: string) => void;
  setSidebarWorkspaceMode: (mode: 'vault' | 'scratch') => void;
  isScratchFile: (path: string | null | undefined) => boolean;
  addScratchFiles: (
    paths: string[],
    options?: { activateFirst?: boolean; openInTab?: boolean }
  ) => Promise<string[]>;
  openScratchFilesFromPicker: () => Promise<void>;
  removeScratchFile: (path: string) => Promise<void>;
  clearScratchFiles: () => Promise<void>;
  openFolderPicker: () => Promise<void>;
  selectFile: (path: string, options?: SelectFileOptions) => Promise<void>;
  goBack: () => Promise<boolean>;
  goForward: () => Promise<boolean>;
  closeTab: (path: string) => Promise<void>;
  closeOtherTabs: (keepPath: string) => Promise<void>;
  togglePinTab: (path: string) => void;
  reorderTabs: (fromPath: string, toPath: string, placeAfter?: boolean) => void;
  activateTabByIndex: (index: number) => Promise<void>;
  cycleTab: (direction: 1 | -1) => Promise<void>;
  /** Returns false when the edit was rejected and the editor must keep it as unsynced. */
  updateContentFromEditor: (nextContent: string) => boolean;
  updateTabContent: (targetPath: string, nextContent: string) => boolean;
  registerBeforeFlushHook: (
    hook: (targetPath?: string) => void | Promise<void>
  ) => () => void;
  runBeforeFlushHooks: (targetPath?: string) => Promise<void>;
  applyHtmlBlockPatch: (
    patch: SurgicalPatchRequest,
    label: string
  ) => Promise<void>;
  applyBlockPatch: (patch: BlockPatchInput) => Promise<void>;
  saveDocumentSurgical: (
    targetPath?: string,
    options?: { recordUndo?: boolean }
  ) => Promise<boolean>;
  saveActiveDocumentSurgical: () => Promise<boolean>;
  saveActiveDocument: () => Promise<void>;
  flushAllDirtyTabs: () => Promise<void>;
  registerPreAiFlush: (id: string, fn: () => Promise<void> | void) => () => void;
  flushDirtyBeforeAiTurn: () => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  handleExternalFileChange: (
    changes: DiskChangeEvent[] | string[]
  ) => Promise<void>;
  resolveExternalConflict: (
    resolution: 'reload' | 'keep_local'
  ) => Promise<void>;
  createNote: (relPath: string, options?: SelectFileOptions) => Promise<void>;
  createFolder: (relPath: string) => Promise<void>;
  renameEntry: (fromPath: string, toPath: string) => Promise<void>;
  moveEntry: (sourcePath: string, destDirPath: string) => Promise<string | null>;
  duplicateEntry: (path: string) => Promise<string | null>;
  deleteEntry: (path: string) => Promise<void>;
  revealInFinder: (path: string) => Promise<void>;
  notifyStatus: (message: string) => void;
  copyPath: (path: string, mode: CopyPathMode) => Promise<boolean>;
  refreshGitStatus: () => Promise<void>;
  syncGit: (message?: string) => Promise<GitSyncResult | null>;
  setColorMode: (mode: ColorMode) => void;
  setPageWidth: (width: PageWidth) => void;
  setViewMode: (mode: ViewMode) => void;
  toggleLeftSidebar: () => void;
  setLeftSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setPanelOpacity: (opacity: number) => void;
  setTopBarAutoHide: (enabled: boolean) => void;
  setTreeSortOrder: (order: TreeSortOrder) => void;
  setShortcutBinding: (
    id: CustomizableShortcutId,
    binding: ShortcutBinding,
    options?: { unbindConflicts?: boolean }
  ) => void;
  resetShortcutBinding: (id: CustomizableShortcutId) => void;
  resetAllShortcuts: () => void;
  setFocusMode: (enabled: boolean) => void;
  toggleFocusMode: () => void;
  requestScrollTarget: (target: Omit<PendingScrollTarget, 'seq'>) => void;
  clearPendingScrollTarget: (seq?: number) => void;
  openFileAtTarget: (
    path: string,
    opts?: {
      line?: number;
      headingSlug?: string;
      highlightQuery?: string;
      newTab?: boolean;
    }
  ) => Promise<void>;
  openInPageFind: (opts?: { showReplace?: boolean; seedQuery?: string }) => void;
  setInPageFindReplace: (showReplace: boolean) => void;
  closeInPageFind: () => void;
}

const initialPrefs = loadPrefs();
const initialOpenTabs = normalizeTabOrder(
  initialPrefs.openTabs ?? [],
  initialPrefs.pinnedTabs ?? []
);
const initialOpenTabSet = new Set(initialOpenTabs);
const initialPinnedTabs = (initialPrefs.pinnedTabs ?? []).filter((p) =>
  initialOpenTabSet.has(p)
);

const MAX_NAV_HISTORY = 80;

function pushNavHistory(
  state: Pick<VaultState, 'navHistory' | 'navIndex'>,
  nextPath: string | null,
  skip = false
): { navHistory: string[]; navIndex: number } {
  if (skip || !nextPath) {
    return { navHistory: state.navHistory, navIndex: state.navIndex };
  }
  const currentIdx =
    state.navIndex >= 0 && state.navIndex < state.navHistory.length
      ? state.navIndex
      : state.navHistory.length - 1;
  if (currentIdx >= 0 && state.navHistory[currentIdx] === nextPath) {
    return { navHistory: state.navHistory, navIndex: currentIdx };
  }
  const base =
    currentIdx >= 0 ? state.navHistory.slice(0, currentIdx + 1) : [];
  const appended = [...base, nextPath];
  const capped =
    appended.length > MAX_NAV_HISTORY
      ? appended.slice(appended.length - MAX_NAV_HISTORY)
      : appended;
  return {
    navHistory: capped,
    navIndex: capped.length - 1,
  };
}

function pruneNavHistory(
  navHistory: string[],
  navIndex: number,
  shouldRemove: (path: string) => boolean
): { navHistory: string[]; navIndex: number } {
  if (navHistory.length === 0) {
    return { navHistory, navIndex: -1 };
  }
  const nextHistory: string[] = [];
  let nextIndex = -1;
  for (let i = 0; i < navHistory.length; i += 1) {
    const entry = navHistory[i];
    if (shouldRemove(entry)) continue;
    if (
      nextHistory.length === 0 ||
      nextHistory[nextHistory.length - 1] !== entry
    ) {
      nextHistory.push(entry);
    }
    if (i <= navIndex) {
      nextIndex = nextHistory.length - 1;
    }
  }
  if (nextHistory.length === 0) {
    return { navHistory: [], navIndex: -1 };
  }
  if (nextIndex < 0) {
    nextIndex = 0;
  } else if (nextIndex >= nextHistory.length) {
    nextIndex = nextHistory.length - 1;
  }
  return { navHistory: nextHistory, navIndex: nextIndex };
}

export const useVaultStore = create<VaultState>((rawSet, get, store) => {
  const applyDirtyTabMeta = (
    state: VaultState,
    patch: VaultState | Partial<VaultState>
  ): VaultState | Partial<VaultState> => {
    if (
      patch &&
      typeof patch === 'object' &&
      'tabDocs' in patch &&
      patch.tabDocs !== undefined &&
      patch.tabDocs !== state.tabDocs &&
      !('hasAnyDirtyTab' in patch)
    ) {
      const nextHasAnyDirtyTab = computeHasAnyDirtyTab(patch.tabDocs);
      return nextHasAnyDirtyTab === state.hasAnyDirtyTab
        ? patch
        : { ...patch, hasAnyDirtyTab: nextHasAnyDirtyTab };
    }
    return patch;
  };

  const set: typeof rawSet = ((
    partial:
      | VaultState
      | Partial<VaultState>
      | ((state: VaultState) => VaultState | Partial<VaultState>),
    replace?: boolean
  ) => {
    const needsWrap =
      typeof partial === 'function' ||
      (Boolean(partial) &&
        typeof partial === 'object' &&
        'tabDocs' in partial &&
        partial.tabDocs !== undefined &&
        !('hasAnyDirtyTab' in partial));
    if (needsWrap) {
      const updater = (state: VaultState) =>
        applyDirtyTabMeta(
          state,
          typeof partial === 'function' ? partial(state) : partial
        );
      return replace
        ? rawSet((state) => updater(state) as VaultState, true)
        : rawSet(updater);
    }
    return replace ? rawSet(partial as VaultState, true) : rawSet(partial);
  }) as typeof rawSet;

  store.setState = set;

  let vaultInitSeq = 0;
  let selectFileSeq = 0;
  let navHistoryDepth = 0;
  let scrollTargetSeq = 0;
  let externalEventSeq = 0;
  let externalTreeRefreshInFlight: Promise<void> | null = null;
  let externalTreeRefreshPendingVault: string | null = null;
  const EXTERNAL_TREE_REFRESH_DEBOUNCE_MS = 120;
  let externalTreeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let externalTreeRefreshTimerVault: string | null = null;

  const pathQueueByPath = new Map<string, Promise<boolean>>();
  const latestExternalEventSeqByPath = new Map<string, number>();
  const lastKnownDiskShaByPath = new Map<string, string>();

  const hasInFlightPathTask = (path: string): boolean =>
    pathQueueByPath.has(normalizeFsPath(path) || path);

  const recordDiskSha = (path: string, sha256?: string | null): void => {
    if (sha256) lastKnownDiskShaByPath.set(normalizeFsPath(path), sha256);
  };

  const clearPerPathTabCaches = (path: string): void => {
    if (!path) return;
    tabAccessOrder.delete(path);
    clearTabEditorViewState(path);
    replacedTabHistoryByPath.delete(path);
    lastKnownDiskShaByPath.delete(normalizeFsPath(path));
  };

  const setStatus = (message: string): void => {
    set((state) => statusPatch(state, message));
  };

  const setAndPersist = (
    partial: Partial<VaultState> | ((state: VaultState) => Partial<VaultState>)
  ): void => {
    set(partial);
    savePrefs(get());
  };

  const collectDirtyTabPaths = (
    state: VaultState,
    includeAllTabDocs = true
  ): Set<string> => {
    const dirtyPaths = new Set<string>();
    if (state.activePath && state.isDirty) dirtyPaths.add(state.activePath);
    if (includeAllTabDocs) {
      for (const [tabPath, tab] of Object.entries(state.tabDocs)) {
        if (tab?.isDirty) dirtyPaths.add(tabPath);
      }
    } else {
      for (const tabPath of state.openTabs) {
        if (state.tabDocs[tabPath]?.isDirty) dirtyPaths.add(tabPath);
      }
    }
    return dirtyPaths;
  };

  const cancelScheduledExternalTreeRefresh = () => {
    if (externalTreeRefreshTimer !== null) {
      clearTimeout(externalTreeRefreshTimer);
      externalTreeRefreshTimer = null;
    }
    externalTreeRefreshTimerVault = null;
  };

  clearRuntimeCachesForTest = () => {
    cancelScheduledExternalTreeRefresh();
    latestExternalEventSeqByPath.clear();
    lastKnownDiskShaByPath.clear();
  };

  const enqueuePathTask = async <T>(
    path: string,
    task: () => Promise<T>
  ): Promise<T> => {
    const queueKey = normalizeFsPath(path) || path;
    const prevInFlight = pathQueueByPath.get(queueKey);
    let result!: T;
    let caughtError: unknown;
    let hasError = false;

    const runTask = async (): Promise<boolean> => {
      try {
        result = await task();
        return result === false ? false : true;
      } catch (err) {
        caughtError = err;
        hasError = true;
        return false;
      }
    };

    const tail = prevInFlight
      ? prevInFlight.catch(() => false).then(runTask)
      : runTask();

    pathQueueByPath.set(queueKey, tail);
    try {
      await tail;
      if (hasError) throw caughtError;
      return result;
    } finally {
      if (pathQueueByPath.get(queueKey) === tail) {
        pathQueueByPath.delete(queueKey);
      }
    }
  };

  const drainQueuedFileWrites = async (
    matches: (path: string) => boolean
  ): Promise<void> => {
    const awaited = new Set<Promise<boolean>>();
    for (;;) {
      const pending: Promise<boolean>[] = [];
      for (const [key, promise] of pathQueueByPath.entries()) {
        if (matches(key) && !awaited.has(promise)) {
          awaited.add(promise);
          pending.push(promise);
        }
      }
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  };

  const refreshExternalTree = async (targetVaultPath: string): Promise<void> => {
    if (!targetVaultPath) return;
    if (externalTreeRefreshInFlight) {
      externalTreeRefreshPendingVault = targetVaultPath;
      await externalTreeRefreshInFlight;
      return;
    }
    const run = async () => {
      let nextVaultPath: string | null = targetVaultPath;
      try {
        while (nextVaultPath) {
          const currentTarget = nextVaultPath;
          externalTreeRefreshPendingVault = null;
          if (get().vaultPath !== currentTarget) break;
          try {
            const nextTree = await bridge.listVaultTree(currentTarget);
            if (get().vaultPath === currentTarget) set({ tree: nextTree });
          } catch {
            // Ignore transient tree refresh errors during concurrent writes.
          }
          nextVaultPath = externalTreeRefreshPendingVault;
        }
      } finally {
        externalTreeRefreshInFlight = null;
        externalTreeRefreshPendingVault = null;
      }
    };
    externalTreeRefreshInFlight = run();
    await externalTreeRefreshInFlight;
  };

  const scheduleExternalTreeRefresh = (targetVaultPath: string): void => {
    if (!targetVaultPath) return;
    externalTreeRefreshTimerVault = targetVaultPath;
    if (externalTreeRefreshTimer !== null) clearTimeout(externalTreeRefreshTimer);
    externalTreeRefreshTimer = setTimeout(() => {
      externalTreeRefreshTimer = null;
      const vaultToRefresh = externalTreeRefreshTimerVault;
      externalTreeRefreshTimerVault = null;
      if (vaultToRefresh && get().vaultPath === vaultToRefresh) {
        void refreshExternalTree(vaultToRefresh);
      }
    }, EXTERNAL_TREE_REFRESH_DEBOUNCE_MS);
  };

  const refreshTreeAfterMutation = async (
    originVaultPath: string,
    revisionPaths: string[],
    mutations: Array<[string, LocalTreeMutationKind]>,
    extraPatch?: Partial<VaultState>
  ): Promise<TreeNode[]> => {
    if (originVaultPath && get().vaultPath === originVaultPath) {
      cancelScheduledExternalTreeRefresh();
      const nextTree = await bridge.listVaultTree(originVaultPath);
      if (get().vaultPath !== originVaultPath) return get().tree;
      set((state) => ({
        tree: nextTree,
        ...bumpFileRevisions(state, revisionPaths),
        ...(extraPatch ?? {}),
      }));
      for (const [mutPath, kind] of mutations) {
        recordLocalTreeMutation(mutPath, kind, originVaultPath);
      }
      return nextTree;
    }
    set((state) => ({
      ...bumpFileRevisions(state, revisionPaths),
      ...(extraPatch ?? {}),
    }));
    return get().tree;
  };

  type TabFieldPatch = Partial<Omit<TabDocumentState, 'path'>>;

  const updateTabByPath = (
    originPath: string,
    originVaultPath: string | null,
    opts: { bumpRevision?: boolean; allowUnloadedBg?: boolean },
    compute: (
      tab: TabDocumentState,
      isActive: boolean,
      state: VaultState
    ) => { tabPatch: TabFieldPatch; activeExtra?: Partial<VaultState> } | null
  ): void => {
    set((state) => {
      if (originVaultPath !== null && state.vaultPath !== originVaultPath) return {};
      const revPatch = opts.bumpRevision ? bumpFileRevisions(state, [originPath]) : {};
      if (state.activePath === originPath) {
        const activeTab = snapshotActiveTabDoc(state);
        if (!activeTab) return revPatch;
        const computed = compute(activeTab, true, state);
        if (!computed) return revPatch;
        const { tabPatch, activeExtra } = computed;
        const activeFields: Partial<VaultState> = {};
        if (tabPatch.content !== undefined) activeFields.content = tabPatch.content;
        if (tabPatch.savedContent !== undefined) activeFields.savedContent = tabPatch.savedContent;
        if (tabPatch.lastDiskContent !== undefined) activeFields.lastDiskContent = tabPatch.lastDiskContent;
        if (tabPatch.sha256 !== undefined) activeFields.sha256 = tabPatch.sha256;
        if (tabPatch.isDirty !== undefined) activeFields.isDirty = tabPatch.isDirty;
        if ('externalConflict' in tabPatch) activeFields.externalConflict = tabPatch.externalConflict ?? null;
        if (tabPatch.undoStack !== undefined) activeFields.undoStack = tabPatch.undoStack;
        if (tabPatch.redoStack !== undefined) activeFields.redoStack = tabPatch.redoStack;
        if (tabPatch.pageWidth !== undefined) activeFields.pageWidth = tabPatch.pageWidth;
        return {
          ...revPatch,
          ...activeFields,
          tabDocs: withSyncedActiveTab(state, tabPatch),
          ...(activeExtra ?? {}),
        };
      }
      const bgTab = state.tabDocs[originPath];
      if (!bgTab) return revPatch;
      const computed = compute(bgTab, false, state);
      if (!computed) return revPatch;
      const { tabPatch } = computed;
      if (!bgTab.loaded && !opts.allowUnloadedBg) {
        return {
          ...revPatch,
          tabDocs: {
            ...state.tabDocs,
            [originPath]: {
              ...unloadTabDoc(bgTab),
              isDirty: false,
              externalConflict: null,
              ...(tabPatch.undoStack !== undefined ? { undoStack: tabPatch.undoStack } : {}),
              ...(tabPatch.redoStack !== undefined ? { redoStack: tabPatch.redoStack } : {}),
              ...(tabPatch.pageWidth !== undefined ? { pageWidth: tabPatch.pageWidth } : {}),
              ...(tabPatch.viewMode !== undefined ? { viewMode: tabPatch.viewMode } : {}),
            },
          },
        };
      }
      return {
        ...revPatch,
        tabDocs: { ...state.tabDocs, [originPath]: { ...bgTab, ...tabPatch } },
      };
    });
  };

  const applyConflictForPath = (
    originPath: string,
    diskContent: string | null,
    message?: string,
    originVaultPath: string | null = null
  ): void => {
    updateTabByPath(
      originPath,
      originVaultPath,
      { allowUnloadedBg: true },
      (tab, isActive, state) => {
        const conflictContent = diskContent ?? tab.lastDiskContent;
        return {
          tabPatch: {
            lastDiskContent: conflictContent,
            externalConflict: { diskContent: conflictContent },
          },
          activeExtra:
            isActive && message !== undefined ? statusPatch(state, message) : undefined,
        };
      }
    );
  };

  const reportConflictWithDiskRead = async (
    originPath: string,
    err: unknown,
    originVaultPath: string | null = null
  ): Promise<void> => {
    let diskContent: string | null = null;
    try {
      diskContent = (await bridge.readDocument(originPath)).content;
    } catch {
      // Fall back to last known disk content if re-read fails.
    }
    applyConflictForPath(originPath, diskContent, formatSurgicalPatchError(err), originVaultPath);
  };

  type ExpectedShaResolution =
    | { kind: 'sha'; sha256: string }
    | { kind: 'brand_new' }
    | { kind: 'conflict'; diskContent: string }
    | { kind: 'error'; error: unknown };

  const resolveExpectedSha256ForSave = async (
    targetPath: string,
    baseSha256: string,
    baseSavedContent: string
  ): Promise<ExpectedShaResolution> => {
    const trimmedSha = baseSha256.trim();
    if (trimmedSha.length > 0) return { kind: 'sha', sha256: trimmedSha };
    try {
      const diskDoc = await bridge.readDocument(targetPath);
      if (diskDoc.content === baseSavedContent && diskDoc.sha256.trim().length > 0) {
        return { kind: 'sha', sha256: diskDoc.sha256.trim() };
      }
      return { kind: 'conflict', diskContent: diskDoc.content };
    } catch (err) {
      return isNotFoundError(err) ? { kind: 'brand_new' } : { kind: 'error', error: err };
    }
  };

  const resolveShaOrReportConflict = async (
    originPath: string,
    baseSha256: string,
    baseSavedContent: string,
    conflictReason: string,
    originVaultPath: string | null = null
  ): Promise<
    | { ok: true; expectedSha?: string }
    | { ok: false; conflict: true; error: Error & { code: string } }
    | { ok: false; conflict: false; error: unknown }
  > => {
    const res = await resolveExpectedSha256ForSave(originPath, baseSha256, baseSavedContent);
    if (res.kind === 'conflict') {
      const conflictErr = createConflictError(conflictReason);
      applyConflictForPath(originPath, res.diskContent, formatSurgicalPatchError(conflictErr), originVaultPath);
      return { ok: false, conflict: true, error: conflictErr };
    }
    if (res.kind === 'error') return { ok: false, conflict: false, error: res.error };
    return { ok: true, expectedSha: res.kind === 'sha' ? res.sha256 : undefined };
  };

  const scheduleS3AutoSync = (targetVaultPath?: string, mutatedFilePath?: string): void => {
    const state = get();
    const rawVault = targetVaultPath ?? state.vaultPath;
    if (!rawVault || rawVault === SCRATCH_VAULT_ROOT) return;
    const normVault = normalizeVaultKey(rawVault);
    if (!normVault || normVault === SCRATCH_VAULT_ROOT) return;
    if (
      mutatedFilePath &&
      (state.isScratchFile(mutatedFilePath) || !isPathInsideVault(mutatedFilePath, normVault))
    ) {
      return;
    }
    const canAutoSync = (st: VaultState): boolean => {
      if (st.getVaultSyncConfig(normVault).mode !== 's3') return false;
      const s3 = st.s3Statuses[normVault];
      return Boolean(s3?.configured && s3.autoSyncEnabled && !isS3RuntimeLockedE2ee(s3));
    };
    if (!canAutoSync(state)) {
      clearS3AutoSyncTimer(normVault);
      s3PendingFollowUpByVault.delete(normVault);
      return;
    }
    if (s3SyncInFlightByVault.has(normVault)) {
      s3PendingFollowUpByVault.add(normVault);
      return;
    }
    clearS3AutoSyncTimer(normVault);
    const timer = setTimeout(() => {
      s3AutoSyncTimersByVault.delete(normVault);
      const latest = get();
      if (!canAutoSync(latest)) {
        s3PendingFollowUpByVault.delete(normVault);
        return;
      }
      if (s3SyncInFlightByVault.has(normVault)) {
        s3PendingFollowUpByVault.add(normVault);
        return;
      }
      void latest.syncVaultS3(normVault, { silent: true });
    }, S3_AUTO_SYNC_DEBOUNCE_MS);
    s3AutoSyncTimersByVault.set(normVault, timer);
  };

  const saveTabIfDirty = async (
    path: string,
    options?: {
      recordUndo?: boolean;
      skipBeforeFlushHooks?: boolean;
      skipAutoSyncTrigger?: boolean;
    }
  ): Promise<string | null> => {
    const recordUndo = Boolean(options?.recordUndo);
    const originVaultPath = get().vaultPath;
    if (!options?.skipBeforeFlushHooks) {
      await get().runBeforeFlushHooks(path);
    }
    return enqueuePathTask(path, async () => {
      const MAX_FLUSH_PASSES = 5;
      for (let pass = 0; pass < MAX_FLUSH_PASSES; pass += 1) {
        const state = get();
        if (state.vaultPath !== originVaultPath) return null;
        const liveTab = getLiveTabDoc(state, path);
        if (!liveTab?.isDirty) return null;
        if (liveTab.externalConflict) {
          return t(
            'CONFLICT: 文件存在未解决的外部冲突',
            'CONFLICT: File has unresolved external conflict'
          );
        }
        const baseSavedContent = liveTab.savedContent;
        const contentToWrite = liveTab.content;
        const patch =
          recordUndo && baseSavedContent !== contentToWrite
            ? computeMinimalBytePatch(baseSavedContent, contentToWrite)
            : null;
        try {
          const shaRes = await resolveShaOrReportConflict(
            path,
            liveTab.sha256,
            baseSavedContent,
            'CONFLICT: File changed on disk before save',
            originVaultPath
          );
          if (!shaRes.ok) return extractErrorCodeAndMessage(shaRes.error).combined;

          const result = await bridge.writeDocumentAtomic(path, contentToWrite, shaRes.expectedSha);
          recordDiskSha(path, result.sha256);
          const tx = patch
            ? createUndoTransaction(
                'tx-autosave',
                path,
                patch.startByte,
                patch.oldText,
                patch.newText,
                baseSavedContent,
                contentToWrite,
                t('自动保存', 'Auto-save')
              )
            : null;
          updateTabByPath(path, originVaultPath, { bumpRevision: true }, (tab) => ({
            tabPatch: {
              savedContent: contentToWrite,
              lastDiskContent: contentToWrite,
              sha256: result.sha256,
              isDirty: tab.content !== contentToWrite,
              externalConflict: null,
              undoStack: tx ? pushUndoEntry(tab.undoStack, tx) : tab.undoStack,
              redoStack: tx ? [] : tab.redoStack,
            },
          }));
          if (!options?.skipAutoSyncTrigger) {
            scheduleS3AutoSync(originVaultPath || undefined, path);
          }
          if (!isTabCurrentlyDirty(get(), path)) return null;
        } catch (err) {
          if (isConflictError(err)) {
            await reportConflictWithDiskRead(path, err, originVaultPath);
          }
          return extractErrorCodeAndMessage(err).combined;
        }
      }
      return isTabCurrentlyDirty(get(), path)
        ? t('保存期间标签页持续被修改', 'Tab was modified continuously while saving')
        : null;
    });
  };

  const runSaveDocumentSurgicalLocked = async (
    originPath: string,
    options?: { recordUndo?: boolean }
  ): Promise<boolean> => {
    const recordUndo = options?.recordUndo ?? true;
    const originVaultPath = get().vaultPath;
    const MAX_PASSES = 6;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const stateNow = get();
      if (stateNow.vaultPath !== originVaultPath) return false;
      const tabDoc = getLiveTabDoc(stateNow, originPath);
      if (!tabDoc) return true;
      if (tabDoc.externalConflict) return false;

      if (!tabDoc.isDirty || tabDoc.content === tabDoc.savedContent) {
        if (tabDoc.isDirty) {
          updateTabByPath(originPath, originVaultPath, {}, () => ({
            tabPatch: { isDirty: false },
          }));
        }
        return true;
      }

      const baseSavedContent = tabDoc.savedContent;
      const contentSnapshot = tabDoc.content;
      const baseSha256 = tabDoc.sha256;
      const patch = computeMinimalBytePatch(baseSavedContent, contentSnapshot);
      if (!patch) {
        updateTabByPath(originPath, originVaultPath, {}, () => ({
          tabPatch: { isDirty: false },
        }));
        return true;
      }

      const applySuccessState = (nextSha256: string, clearConflict = false) => {
        recordDiskSha(originPath, nextSha256);
        const docPageWidth =
          patch.startByte <= 3 || contentSnapshot.startsWith('---')
            ? extractDocPageWidth(contentSnapshot)
            : undefined;
        const tx = recordUndo
          ? createUndoTransaction(
              'tx-lp',
              originPath,
              patch.startByte,
              patch.oldText,
              patch.newText,
              baseSavedContent,
              contentSnapshot,
              t('可视化编辑', 'Visual edit')
            )
          : null;
        updateTabByPath(originPath, originVaultPath, { bumpRevision: true }, (tab) => ({
          tabPatch: {
            savedContent: contentSnapshot,
            lastDiskContent: contentSnapshot,
            sha256: nextSha256,
            isDirty: tab.content !== contentSnapshot,
            undoStack: tx ? pushUndoEntry(tab.undoStack, tx) : tab.undoStack,
            redoStack: tx ? [] : tab.redoStack,
            ...(clearConflict ? { externalConflict: null } : {}),
            ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
          },
        }));
        scheduleS3AutoSync(originVaultPath || undefined, originPath);
      };

      const shaRes = await resolveShaOrReportConflict(
        originPath,
        baseSha256,
        baseSavedContent,
        'CONFLICT: File changed on disk before surgical save',
        originVaultPath
      );
      if (!shaRes.ok) {
        if (!shaRes.conflict && get().vaultPath === originVaultPath) {
          setStatus(formatSurgicalPatchError(shaRes.error));
        }
        return false;
      }

      try {
        const result = await bridge.patchDocumentBytes(
          {
            filePath: originPath,
            startByte: patch.startByte,
            endByte: patch.endByte,
            expectedOldUtf8: patch.oldText,
            newUtf8: patch.newText,
          },
          shaRes.expectedSha
        );
        applySuccessState(result.sha256, false);
        if (!isTabDirtyWithDiff(get(), originPath)) return true;
      } catch (err) {
        if (isConflictError(err)) {
          await reportConflictWithDiskRead(originPath, err, originVaultPath);
          return false;
        }
        if (isStaleOrMismatchPatchError(err)) {
          const current = get();
          const curTab =
            current.vaultPath === originVaultPath ? getLiveTabDoc(current, originPath) : undefined;
          if (curTab && curTab.sha256 === baseSha256 && !curTab.externalConflict) {
            try {
              const atomicResult = await bridge.writeDocumentAtomic(
                originPath,
                contentSnapshot,
                shaRes.expectedSha
              );
              applySuccessState(atomicResult.sha256, true);
              if (!isTabDirtyWithDiff(get(), originPath)) return true;
              continue;
            } catch (fallbackErr) {
              if (isConflictError(fallbackErr)) {
                await reportConflictWithDiskRead(originPath, fallbackErr, originVaultPath);
              } else if (get().vaultPath === originVaultPath) {
                setStatus(formatSurgicalPatchError(fallbackErr));
              }
              return false;
            }
          }
          return false;
        }
        if (get().vaultPath === originVaultPath) {
          setStatus(formatSurgicalPatchError(err));
        }
        return false;
      }
    }
    return !isTabCurrentlyDirty(get(), originPath);
  };

  const buildCleanReloadTabPatch = (
    targetPath: string,
    diskDoc: Pick<bridge.DocumentReadResult, 'content' | 'sha256'>,
    undoStack: UndoTransaction[],
    redoStack: UndoTransaction[],
    docPageWidth: PageWidth | undefined
  ): {
    content: string;
    savedContent: string;
    lastDiskContent: string;
    sha256: string;
    isDirty: boolean;
    externalConflict: { diskContent: string } | null;
    undoStack: UndoTransaction[];
    redoStack: UndoTransaction[];
    pageWidth?: PageWidth;
  } => ({
    content: diskDoc.content,
    savedContent: diskDoc.content,
    lastDiskContent: diskDoc.content,
    sha256: diskDoc.sha256,
    isDirty: false,
    externalConflict: null,
    undoStack: undoStack.filter((tx) => tx.filePath !== targetPath),
    redoStack: redoStack.filter((tx) => tx.filePath !== targetPath),
    ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
  });

  const reloadOpenTabFromDiskLocked = async (
    targetPath: string,
    originVaultPath: string,
    options?: {
      unloadCleanBackground?: boolean;
      activeStatusMessage?: string;
    }
  ): Promise<boolean> => {
    let applied = false;
    await enqueuePathTask(targetPath, async () => {
      if (get().vaultPath !== originVaultPath) return;
      const preTab = getLiveTabDoc(get(), targetPath);
      if (!preTab || preTab.externalConflict) return;

      let diskDoc: bridge.DocumentReadResult;
      try {
        diskDoc = await bridge.readDocument(targetPath);
      } catch {
        return;
      }
      if (get().vaultPath !== originVaultPath) return;
      recordDiskSha(targetPath, diskDoc.sha256);

      set((state) => {
        if (state.vaultPath !== originVaultPath) return {};
        const liveTab = getLiveTabDoc(state, targetPath);
        if (!liveTab || liveTab.externalConflict) return {};

        const diskChanged =
          (Boolean(diskDoc.sha256) && diskDoc.sha256 !== liveTab.sha256) ||
          diskDoc.content !== liveTab.lastDiskContent;
        const revPatch = diskChanged ? bumpFileRevisions(state, [targetPath]) : {};
        const isActive = state.activePath === targetPath;

        if (liveTab.isDirty) {
          if (!diskChanged) return {};
          applied = true;
          const conflictPatch = {
            lastDiskContent: diskDoc.content,
            externalConflict: { diskContent: diskDoc.content },
          };
          return isActive
            ? {
                ...revPatch,
                ...conflictPatch,
                tabDocs: withSyncedActiveTab(state, conflictPatch),
              }
            : {
                ...revPatch,
                tabDocs: {
                  ...state.tabDocs,
                  [targetPath]: { ...liveTab, ...conflictPatch },
                },
              };
        }

        const docPageWidth = extractDocPageWidth(diskDoc.content);
        if (isActive) {
          applied = true;
          const reloadPatch = buildCleanReloadTabPatch(
            targetPath,
            diskDoc,
            state.undoStack,
            state.redoStack,
            docPageWidth
          );
          return {
            ...revPatch,
            ...reloadPatch,
            pageWidth: docPageWidth ?? state.pageWidth,
            tabDocs: withSyncedActiveTab(state, reloadPatch),
            ...(options?.activeStatusMessage !== undefined
              ? { statusMessage: options.activeStatusMessage }
              : {}),
          };
        }

        if (options?.unloadCleanBackground) {
          if (!liveTab.loaded && !diskChanged) return {};
          applied = true;
          tabAccessOrder.delete(targetPath);
          return {
            ...revPatch,
            tabDocs: {
              ...state.tabDocs,
              [targetPath]: {
                ...unloadTabDoc(liveTab, diskChanged ? targetPath : undefined),
                externalConflict: null,
              },
            },
          };
        }

        if (!liveTab.loaded) return {};
        applied = true;
        const reloadPatch = buildCleanReloadTabPatch(
          targetPath,
          diskDoc,
          liveTab.undoStack,
          liveTab.redoStack,
          docPageWidth
        );
        return {
          ...revPatch,
          tabDocs: {
            ...state.tabDocs,
            [targetPath]: {
              ...liveTab,
              ...reloadPatch,
              loaded: true,
            },
          },
        };
      });
    });
    return applied;
  };

  const refreshActiveVaultAfterGitSync = async (
    originVaultPath: string,
    _pulled: boolean
  ): Promise<void> => {
    if (!originVaultPath || get().vaultPath !== originVaultPath) return;
    cancelScheduledExternalTreeRefresh();
    try {
      const nextTree = await bridge.listVaultTree(originVaultPath);
      if (get().vaultPath !== originVaultPath) return;
      set({ tree: nextTree });
    } catch {
      // Ignore transient tree refresh failures
    }

    if (get().vaultPath !== originVaultPath) return;
    const targetPath = get().activePath;
    if (targetPath && !get().isDirty && !get().externalConflict) {
      await reloadOpenTabFromDiskLocked(targetPath, originVaultPath);
    }

    const afterActive = get();
    if (afterActive.vaultPath !== originVaultPath) return;
    const bgPathsToReload = afterActive.openTabs.filter((tabPath) => {
      if (tabPath === afterActive.activePath || tabPath === targetPath) return false;
      const tab = afterActive.tabDocs[tabPath];
      return Boolean(tab && !tab.isDirty && tab.loaded && tab.externalConflict === null);
    });
    if (bgPathsToReload.length > 0) {
      await Promise.all(
        bgPathsToReload.map((tabPath) =>
          reloadOpenTabFromDiskLocked(tabPath, originVaultPath, {
            unloadCleanBackground: true,
          })
        )
      );
    }
  };

  const onExternalFilesChanged = (events: DiskChangeEvent[]): void => {
    const { scratchFiles, openTabs, activePath } = get();
    const known = new Set([...scratchFiles, ...openTabs, activePath]);
    const relevant = events.filter((ev) => known.has(ev.path));
    if (relevant.length > 0) void handleExternalFileChangeInternal(relevant, { skipTreeRefresh: true });
  };

  /** Saved loose files and tabs need registering and watching again when startup ends without an open vault. */
  const restoreLooseFilesWithoutVault = async (): Promise<void> => {
    const saved = externalPathsToWatch(get());
    if (saved.length === 0) return;
    try {
      const entries = await bridge.registerExternalFiles(saved);
      if (!Array.isArray(entries)) return;
      const byPath = new Map(entries.filter((e) => Boolean(e?.path)).map((e) => [e.path, e]));
      set((state) => {
        // A tab whose file is gone has nothing to show; the saved loose-file list is kept as is.
        const openTabs = state.openTabs.filter((path) => byPath.has(path));
        const scratchFileEntries = { ...state.scratchFileEntries };
        for (const path of state.scratchFiles) {
          const entry = byPath.get(path);
          if (entry) scratchFileEntries[path] = entry;
        }
        return {
          scratchFileEntries,
          openTabs,
          pinnedTabs: state.pinnedTabs.filter((path) => byPath.has(path)),
          ...(state.activePath && !byPath.has(state.activePath)
            ? { ...emptyActiveDocFields(), activePath: openTabs[0] ?? null }
            : {}),
        };
      });
      if (byPath.size > 0) {
        await bridge.watchExternalFiles(Array.from(byPath.keys()), onExternalFilesChanged);
      }
    } catch {
      // Non-fatal: the files stay listed and can still be added again.
    }
  };

  const handleExternalFileChangeInternal = async (
    changes: DiskChangeEvent[] | string[],
    options?: { skipTreeRefresh?: boolean }
  ): Promise<void> => {
    if (changes.length === 0) return;

    const events: DiskChangeEvent[] = (
      changes as Array<DiskChangeEvent | string>
    ).map((item) =>
      typeof item === 'string'
        ? ({ kind: 'modified', path: item, relPath: item } as unknown as DiskChangeEvent)
        : item
    );

    const originVaultSeq = vaultInitSeq;
    const { vaultPath, tree } = get();

    // Assign monotonic per-path sequence numbers synchronously BEFORE any await
    // so concurrent tree refreshes cannot invert event ordering.
    const eventByPath = new Map<string, DiskChangeEvent>();
    for (const ev of events) {
      const resolvedPath = resolveEventAbsolutePath(ev, vaultPath);
      if (resolvedPath) eventByPath.set(resolvedPath, ev);
    }
    const seqByPath = new Map<string, number>();
    for (const resolvedPath of eventByPath.keys()) {
      externalEventSeq += 1;
      latestExternalEventSeqByPath.set(resolvedPath, externalEventSeq);
      seqByPath.set(resolvedPath, externalEventSeq);
    }

    if (
      !options?.skipTreeRefresh &&
      vaultPath &&
      shouldRefreshTreeForEvents(events, tree, vaultPath)
    ) {
      await refreshExternalTree(vaultPath);
    }
    if (eventByPath.size === 0) return;

    let tabsRemoved = false;
    const verifiedUnchangedPaths = new Set<string>();
    const verifiedChangedPaths = new Set<string>();

    await Promise.all(
      Array.from(eventByPath.entries()).map(([resolvedPath, ev]) => {
        const mySeq = seqByPath.get(resolvedPath)!;
        return enqueuePathTask(resolvedPath, async () => {
          const isStale = () =>
            latestExternalEventSeqByPath.get(resolvedPath) !== mySeq ||
            vaultInitSeq !== originVaultSeq ||
            (Boolean(vaultPath) && get().vaultPath !== vaultPath);

          if (isStale()) return;

          const findTabKey = (st: VaultState): string | null => {
            if (st.activePath && normalizeFsPath(st.activePath) === resolvedPath) return st.activePath;
            if (st.tabDocs[resolvedPath]) return resolvedPath;
            for (const p of st.openTabs) {
              if (normalizeFsPath(p) === resolvedPath) return p;
            }
            for (const p of Object.keys(st.tabDocs)) {
              if (normalizeFsPath(p) === resolvedPath) return p;
            }
            return null;
          };

          const initialTabKey = findTabKey(get());

          // Non-open file (e.g. embedded note or background vault file)
          if (!initialTabKey) {
            if (ev.kind === 'deleted' || ev.kind === 'icloud_placeholder') {
              lastKnownDiskShaByPath.delete(resolvedPath);
              set((state) => bumpFileRevisions(state, [resolvedPath]));
              return;
            }
            if (ev.sha256) {
              if (lastKnownDiskShaByPath.get(resolvedPath) === ev.sha256) return;
              lastKnownDiskShaByPath.set(resolvedPath, ev.sha256);
            }
            set((state) => bumpFileRevisions(state, [resolvedPath]));
            return;
          }

          if (ev.kind === 'deleted') {
            if (beforeFlushHooks.size > 0) {
              await get().runBeforeFlushHooks(initialTabKey);
              if (isStale()) return;
            }
            lastKnownDiskShaByPath.delete(resolvedPath);
            set((state) => {
              const revPatch = bumpFileRevisions(state, [resolvedPath]);
              if (state.activePath === initialTabKey) {
                return {
                  ...revPatch,
                  statusMessage: state.isDirty
                    ? t(
                        '当前文件已在磁盘上被删除（编辑器中保留了未保存更改）',
                        'Active file was deleted on disk (unsaved edits preserved in editor)'
                      )
                    : t('当前文件已在磁盘上被删除', 'Active file was deleted on disk'),
                };
              }
              const bg = state.tabDocs[initialTabKey];
              if (bg?.isDirty) return revPatch;
              tabAccessOrder.delete(initialTabKey);
              tabsRemoved = true;
              return {
                ...revPatch,
                openTabs: state.openTabs.filter((p) => p !== initialTabKey),
                pinnedTabs: state.pinnedTabs.filter((p) => p !== initialTabKey),
                tabDocs: omitMapKey(state.tabDocs, initialTabKey),
              };
            });
            return;
          }

          if (ev.kind === 'icloud_placeholder') {
            lastKnownDiskShaByPath.delete(resolvedPath);
            set((state) => {
              const revPatch = bumpFileRevisions(state, [resolvedPath]);
              if (state.activePath === initialTabKey) {
                return {
                  ...revPatch,
                  statusMessage: t(
                    '当前文件已被逐出至 iCloud，重新选择即可下载',
                    'Active file was evicted to iCloud; select to re-download'
                  ),
                };
              }
              const bg = state.tabDocs[initialTabKey];
              if (!bg || bg.isDirty || !bg.loaded) return revPatch;
              tabAccessOrder.delete(initialTabKey);
              return {
                ...revPatch,
                tabDocs: { ...state.tabDocs, [initialTabKey]: unloadTabDoc(bg) },
              };
            });
            return;
          }

          let stateNow = get();
          let isActiveNow = stateNow.activePath === initialTabKey;
          let tabNow = getLiveTabDoc(stateNow, initialTabKey);

          const isExactShaEcho = (tab: TabDocumentState | undefined): boolean =>
            Boolean(ev.sha256) &&
            Boolean(tab?.loaded) &&
            Boolean(tab?.sha256) &&
            !tab?.externalConflict &&
            ev.sha256 === tab!.sha256;

          // Short-circuit exact sha256 echo for already-loaded conflict-free tabs
          if (isExactShaEcho(tabNow)) {
            verifiedUnchangedPaths.add(resolvedPath);
            return;
          }

          // Clean background tab: mark unloaded for lazy reload without reading disk
          if (!isActiveNow && !tabNow?.isDirty) {
            if (beforeFlushHooks.size > 0) {
              await get().runBeforeFlushHooks(initialTabKey);
              if (isStale()) return;
              stateNow = get();
              isActiveNow = stateNow.activePath === initialTabKey;
              tabNow = getLiveTabDoc(stateNow, initialTabKey);
            }
            if (!isActiveNow && !tabNow?.isDirty) {
              if (isExactShaEcho(tabNow)) {
                verifiedUnchangedPaths.add(resolvedPath);
                return;
              }
              if (ev.sha256) lastKnownDiskShaByPath.set(resolvedPath, ev.sha256);
              set((state) => {
                const revPatch = bumpFileRevisions(state, [resolvedPath]);
                if (state.activePath === initialTabKey) return revPatch;
                const bg = state.tabDocs[initialTabKey];
                if (!bg || bg.isDirty) return revPatch;
                tabAccessOrder.delete(initialTabKey);
                return {
                  ...revPatch,
                  tabDocs: {
                    ...state.tabDocs,
                    [initialTabKey]: { ...unloadTabDoc(bg, initialTabKey), externalConflict: null },
                  },
                };
              });
              return;
            }
          }

          // Active tab or dirty background tab: read disk to compare / reload / flag conflict
          let diskDoc: bridge.DocumentReadResult | null = null;
          try {
            diskDoc = await bridge.readDocument(initialTabKey);
          } catch (err) {
            if (!isStale() && get().activePath === initialTabKey) {
              const msg = err instanceof Error ? err.message : String(err);
              set({
                statusMessage: t('读取外部变更失败：{msg}', 'External change read error: {msg}', {
                  msg,
                }),
              });
            }
            return;
          }
          if (!diskDoc || isStale()) return;

          const loadedDiskDoc = diskDoc;
          recordDiskSha(resolvedPath, loadedDiskDoc.sha256);

          const preTab = getLiveTabDoc(get(), initialTabKey);
          const isSameAsTab = (tab: TabDocumentState): boolean =>
            (Boolean(loadedDiskDoc.sha256) && loadedDiskDoc.sha256 === tab.sha256) ||
            (tab.loaded && loadedDiskDoc.content === tab.lastDiskContent);

          if ((!preTab || !isSameAsTab(preTab) || preTab.externalConflict !== null) && beforeFlushHooks.size > 0) {
            await get().runBeforeFlushHooks(initialTabKey);
            if (isStale()) return;
          }

          set((state) => {
            if (isStale()) return {};
            const isActive = state.activePath === initialTabKey;
            const liveTab = getLiveTabDoc(state, initialTabKey);
            if (!liveTab) return bumpFileRevisions(state, [resolvedPath]);

            const sameAsKnown = isSameAsTab(liveTab);
            if (sameAsKnown) {
              verifiedUnchangedPaths.add(resolvedPath);
              // If disk reverted back to the tab's saved sha256 while a conflict banner
              // was open, clear the stale conflict instead of leaving it stuck.
              const revertedToBase =
                liveTab.externalConflict !== null &&
                ((Boolean(loadedDiskDoc.sha256) && loadedDiskDoc.sha256 === liveTab.sha256) ||
                  loadedDiskDoc.content === liveTab.savedContent);
              if (!revertedToBase) return {};
              const clearPatch = { lastDiskContent: loadedDiskDoc.content, externalConflict: null };
              const revPatch = bumpFileRevisions(state, [resolvedPath]);
              return isActive
                ? { ...revPatch, ...clearPatch, tabDocs: withSyncedActiveTab(state, clearPatch) }
                : { ...revPatch, tabDocs: { ...state.tabDocs, [initialTabKey]: { ...liveTab, ...clearPatch } } };
            }

            verifiedChangedPaths.add(resolvedPath);
            const revPatch = bumpFileRevisions(state, [resolvedPath]);
            if (liveTab.isDirty) {
              // Dirty active or background tab: never overwrite unsaved buffer; surface conflict.
              const conflictPatch = {
                lastDiskContent: loadedDiskDoc.content,
                externalConflict: { diskContent: loadedDiskDoc.content },
              };
              return isActive
                ? {
                    ...revPatch,
                    ...conflictPatch,
                    tabDocs: withSyncedActiveTab(state, conflictPatch),
                    statusMessage: t(
                      '外部修改与未保存更改冲突',
                      'External change conflicts with unsaved edits'
                    ),
                  }
                : {
                    ...revPatch,
                    tabDocs: { ...state.tabDocs, [initialTabKey]: { ...liveTab, ...conflictPatch } },
                  };
            }

            if (isActive) {
              const docPageWidth = extractDocPageWidth(loadedDiskDoc.content);
              const reloadPatch = buildCleanReloadTabPatch(
                initialTabKey,
                loadedDiskDoc,
                state.undoStack,
                state.redoStack,
                docPageWidth
              );
              return {
                ...revPatch,
                ...reloadPatch,
                pageWidth: docPageWidth ?? state.pageWidth,
                tabDocs: withSyncedActiveTab(state, reloadPatch),
                statusMessage: t('已重新加载外部更改', 'Reloaded external change'),
              };
            }

            tabAccessOrder.delete(initialTabKey);
            return {
              ...revPatch,
              tabDocs: {
                ...state.tabDocs,
                [initialTabKey]: { ...unloadTabDoc(liveTab, initialTabKey), externalConflict: null },
              },
            };
          });
        });
      })
    );

    if (tabsRemoved) savePrefs(get());

    const latestAfterChange = get();
    const activeVaultPath = latestAfterChange.vaultPath;
    const normActiveVault = activeVaultPath ? normalizeVaultKey(activeVaultPath) : '';
    if (
      activeVaultPath &&
      normActiveVault &&
      latestAfterChange.getVaultSyncConfig(normActiveVault).mode === 's3'
    ) {
      const now = Date.now();
      let hasSyncableExternalVaultChange = false;
      for (const ev of events) {
        if (ev.kind !== 'modified' && ev.kind !== 'created' && ev.kind !== 'deleted') continue;
        if (ev.vaultRoot === SCRATCH_VAULT_ROOT) continue;
        if (ev.vaultRoot !== undefined && normalizeVaultKey(ev.vaultRoot) !== normActiveVault) {
          continue;
        }
        const resolvedEvPath = ev.path
          ? toAbsVaultPath(activeVaultPath, ev.path)
          : ev.relPath
            ? toAbsVaultPath(activeVaultPath, ev.relPath)
            : '';
        if (
          !resolvedEvPath ||
          latestAfterChange.isScratchFile(resolvedEvPath) ||
          !isPathInsideVault(resolvedEvPath, normActiveVault) ||
          verifiedUnchangedPaths.has(resolvedEvPath)
        ) {
          continue;
        }
        if (verifiedChangedPaths.has(resolvedEvPath)) {
          recentS3SyncMutationsByPath.delete(resolvedEvPath);
        } else {
          const recentS3Entry = getRecentS3SyncMutation(resolvedEvPath, now);
          if (recentS3Entry) {
            if (recentS3Entry.op === 'delete') {
              if (ev.kind === 'deleted') continue;
              recentS3SyncMutationsByPath.delete(resolvedEvPath);
            } else if (ev.kind === 'deleted') {
              recentS3SyncMutationsByPath.delete(resolvedEvPath);
            } else if (ev.sha256 && recentS3Entry.expectedSha256) {
              if (ev.sha256 === recentS3Entry.expectedSha256) continue;
              recentS3SyncMutationsByPath.delete(resolvedEvPath);
            } else if (recentS3Entry.expectedSha256 || recentS3Entry.expectedContent !== undefined) {
              let matchesS3Write = false;
              try {
                const diskDoc = await bridge.readDocument(resolvedEvPath);
                matchesS3Write = Boolean(
                  (recentS3Entry.expectedSha256 && diskDoc.sha256 === recentS3Entry.expectedSha256) ||
                    (!recentS3Entry.expectedSha256 &&
                      recentS3Entry.expectedContent !== undefined &&
                      diskDoc.content === recentS3Entry.expectedContent)
                );
              } catch {
                matchesS3Write = false;
              }
              if (matchesS3Write) continue;
              recentS3SyncMutationsByPath.delete(resolvedEvPath);
            } else {
              recentS3SyncMutationsByPath.delete(resolvedEvPath);
            }
          }
        }
        hasSyncableExternalVaultChange = true;
        break;
      }
      if (hasSyncableExternalVaultChange) {
        scheduleS3AutoSync(activeVaultPath);
      }
    }
  };

  const activateAfterTabRemoval = async (
    nextOpenTabs: string[],
    nextPinnedTabs: string[],
    nextTabDocs: Record<string, TabDocumentState>,
    targetPath: string | null,
    statusMessage?: string | null
  ): Promise<void> => {
    clearModeSwitchViewportAnchor();
    if (!targetPath) {
      setAndPersist({
        openTabs: nextOpenTabs,
        pinnedTabs: nextPinnedTabs,
        tabDocs: nextTabDocs,
        ...emptyActiveDocFields(),
        ...(statusMessage !== undefined ? { statusMessage } : {}),
      });
      return;
    }

    const targetTab = nextTabDocs[targetPath];
    if (targetTab?.loaded) {
      setAndPersist((state) => ({
        openTabs: nextOpenTabs,
        pinnedTabs: nextPinnedTabs,
        tabDocs: nextTabDocs,
        ...activateTabFields(targetTab, state, navHistoryDepth > 0),
        statusMessage: statusMessage !== undefined ? statusMessage : null,
      }));
      return;
    }

    setAndPersist({
      openTabs: nextOpenTabs,
      pinnedTabs: nextPinnedTabs,
      tabDocs: nextTabDocs,
      ...emptyActiveDocFields(),
    });
    await get().selectFile(targetPath);
    if (statusMessage && !get().statusMessage) set({ statusMessage });
  };

  const navigateHistory = async (delta: -1 | 1): Promise<boolean> => {
    const state = get();
    const { navHistory, navIndex, tree } = state;
    if (navHistory.length === 0) return false;
    const hasTree = tree.length > 0;
    const isExistingTarget = (candidate: string): boolean => {
      if (!candidate) return false;
      if (state.scratchFiles.includes(candidate) || !hasTree) return true;
      const node = findTreeNode(tree, candidate);
      return Boolean(node && !node.isDir);
    };

    for (
      let idx = navIndex + delta;
      delta < 0 ? idx >= 0 : idx < navHistory.length;
      idx += delta
    ) {
      const candidate = navHistory[idx];
      if (isExistingTarget(candidate) && candidate !== state.activePath) {
        const prevNavIndex = state.navIndex;
        navHistoryDepth += 1;
        try {
          set({ navIndex: idx });
          await get().selectFile(candidate);
        } finally {
          navHistoryDepth -= 1;
        }
        if (get().activePath !== candidate) {
          if (get().vaultPath === state.vaultPath) set({ navIndex: prevNavIndex });
          return false;
        }
        return true;
      }
    }
    return false;
  };

  const applyHistoryStep = async (direction: 'undo' | 'redo'): Promise<void> => {
    const originPath = get().activePath;
    if (!originPath) return;
    const originVaultPath = get().vaultPath;

    await enqueuePathTask(originPath, async () => {
      const preState = get();
      if (preState.vaultPath !== originVaultPath) return;
      const liveTab = getLiveTabDoc(preState, originPath);
      const isUndo = direction === 'undo';
      const sourceStack = isUndo ? liveTab?.undoStack : liveTab?.redoStack;
      if (!liveTab || !sourceStack || sourceStack.length === 0) return;

      const {
        undoStack,
        redoStack,
        content: originContent,
        savedContent: originSavedContent,
        isDirty: originIsDirty,
        sha256,
      } = liveTab;

      const tx = sourceStack[sourceStack.length - 1];
      if (tx.filePath !== originPath) return;

      const skipStale = () => {
        const trimmedStack = sourceStack.slice(0, -1);
        const stackPatch = isUndo ? { undoStack: trimmedStack } : { redoStack: trimmedStack };
        updateTabByPath(originPath, originVaultPath, {}, (_tab, isActive) => ({
          tabPatch: stackPatch,
          activeExtra: isActive
            ? {
                statusMessage: isUndo
                  ? t(
                      '外部变更后已跳过过期的撤销记录',
                      'Skipped stale undo entry after external change'
                    )
                  : t(
                      '外部变更后已跳过过期的重做记录',
                      'Skipped stale redo entry after external change'
                    ),
              }
            : undefined,
        }));
      };

      const expectedCurrentHash = isUndo ? tx.afterHash : tx.beforeHash;
      const expectedTargetHash = isUndo ? tx.beforeHash : tx.afterHash;
      if (
        originIsDirty ||
        originContent !== originSavedContent ||
        !expectedCurrentHash ||
        !expectedTargetHash ||
        fingerprintContent(originSavedContent) !== expectedCurrentHash
      ) {
        skipStale();
        return;
      }

      const oldSeg = isUndo ? tx.newUtf8 : tx.oldUtf8;
      const newSeg = isUndo ? tx.oldUtf8 : tx.newUtf8;
      let targetContent: string;
      try {
        const oldByteLen = charOffsetToByteOffset(oldSeg, oldSeg.length);
        targetContent = applySurgicalPatchInMemory(originSavedContent, {
          filePath: tx.filePath,
          startByte: tx.startByte,
          endByte: tx.startByte + oldByteLen,
          expectedOldUtf8: oldSeg,
          newUtf8: newSeg,
        }).nextSource;
        if (fingerprintContent(targetContent) !== expectedTargetHash) {
          skipStale();
          return;
        }
      } catch {
        skipStale();
        return;
      }

      const shaRes = await resolveShaOrReportConflict(
        originPath,
        sha256,
        originSavedContent,
        `CONFLICT: File changed on disk before ${direction}`,
        originVaultPath
      );
      if (!shaRes.ok) {
        if (!shaRes.conflict && get().vaultPath === originVaultPath) {
          setStatus(formatSurgicalPatchError(shaRes.error));
        }
        return;
      }

      let writeResult: { sha256: string };
      try {
        writeResult = await bridge.writeDocumentAtomic(originPath, targetContent, shaRes.expectedSha);
      } catch (err) {
        if (isConflictError(err)) {
          await reportConflictWithDiskRead(originPath, err, originVaultPath);
          return;
        }
        const message = formatSurgicalPatchError(err);
        set((state) =>
          state.vaultPath === originVaultPath && state.activePath === originPath
            ? statusPatch(state, message)
            : {}
        );
        return;
      }

      recordDiskSha(originPath, writeResult.sha256);
      const nextUndoStack = isUndo ? undoStack.slice(0, -1) : pushUndoEntry(undoStack, tx);
      const nextRedoStack = isUndo ? pushUndoEntry(redoStack, tx) : redoStack.slice(0, -1);

      updateTabByPath(originPath, originVaultPath, { bumpRevision: true }, (tab, isActive) => {
        const nextContent = tab.content === originContent ? targetContent : tab.content;
        return {
          tabPatch: {
            content: nextContent,
            savedContent: targetContent,
            lastDiskContent: targetContent,
            sha256: writeResult.sha256,
            isDirty: nextContent !== targetContent,
            externalConflict: null,
            undoStack: nextUndoStack,
            redoStack: nextRedoStack,
            loaded: true,
          },
          activeExtra: isActive
            ? {
                statusMessage: isUndo
                  ? t('已撤销：{label}', 'Undid: {label}', { label: tx.label })
                  : t('已重做：{label}', 'Redid: {label}', { label: tx.label }),
              }
            : undefined,
        };
      });
      scheduleS3AutoSync(originVaultPath || undefined, originPath);
    });
  };

  const runSurgicalBlockPatch = async (
    originPath: string,
    normalizedPatch: SurgicalPatchRequest,
    label: string,
    opts: {
      throwOnPostWriteConflict: boolean;
      updatePageWidth: boolean;
      kindLabel: string;
    }
  ): Promise<void> => {
    if (switchCommitLocked) {
      throw new Error(t('正在切换仓库，请稍后再编辑', 'Switching vault, please wait before editing'));
    }
    const originVaultPath = get().vaultPath;
    if (beforeFlushHooks.size > 0) await get().runBeforeFlushHooks(originPath);

    await enqueuePathTask(originPath, async () => {
      if (switchCommitLocked) {
        throw new Error(t('正在切换仓库，请稍后再编辑', 'Switching vault, please wait before editing'));
      }
      const preState = get();
      if (preState.vaultPath !== originVaultPath) return;
      const liveTab = getLiveTabDoc(preState, originPath);
      if (!liveTab) return;
      const { content, savedContent, isDirty, sha256, externalConflict } = liveTab;

      if (externalConflict) {
        const conflictErr = createConflictError(
          `CONFLICT: File has unresolved external conflict; refusing ${opts.kindLabel}`
        );
        set((state) =>
          state.vaultPath === originVaultPath && state.activePath === originPath
            ? { statusMessage: formatSurgicalPatchError(conflictErr) }
            : {}
        );
        throw conflictErr;
      }

      let isLocalSliceConflict = false;
      try {
        const beforeContent = content;
        let nextContent: string;
        try {
          nextContent = applySurgicalPatchInMemory(beforeContent, normalizedPatch).nextSource;
        } catch {
          isLocalSliceConflict = true;
          throw createConflictError(
            `CONFLICT: Document content changed concurrently in target range before ${opts.kindLabel}`
          );
        }

        let nextDiskContent = nextContent;
        if (isDirty && savedContent !== beforeContent) {
          try {
            nextDiskContent = applySurgicalPatchInMemory(savedContent, normalizedPatch).nextSource;
          } catch {
            isLocalSliceConflict = true;
            throw createConflictError(
              `CONFLICT: Concurrent edits shifted or modified target range before ${opts.kindLabel}`
            );
          }
        }

        const shaRes = await resolveShaOrReportConflict(
          originPath,
          sha256,
          savedContent,
          `CONFLICT: File changed on disk before ${opts.kindLabel}`,
          originVaultPath
        );
        if (!shaRes.ok) throw shaRes.error;

        const writeResult = await bridge.patchDocumentBytes(normalizedPatch, shaRes.expectedSha);
        recordDiskSha(originPath, writeResult.sha256);

        const tx = createUndoTransaction(
          'tx',
          normalizedPatch.filePath,
          normalizedPatch.startByte,
          normalizedPatch.expectedOldUtf8,
          normalizedPatch.newUtf8,
          beforeContent,
          nextContent,
          label
        );
        const docPageWidth =
          opts.updatePageWidth && normalizedPatch.startByte <= 3
            ? extractDocPageWidth(nextContent)
            : undefined;

        let postWriteConflict = false;
        updateTabByPath(originPath, originVaultPath, { bumpRevision: true }, (tab, isActive) => {
          if (!isActive && !tab.loaded) {
            return {
              tabPatch: {
                undoStack: pushUndoEntry(tab.undoStack, tx),
                redoStack: [],
                ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
              },
            };
          }
          const untouched = tab.content === beforeContent;
          let finalContent = tab.content;
          if (untouched) {
            finalContent = nextContent;
          } else {
            try {
              finalContent = applySurgicalPatchInMemory(tab.content, normalizedPatch).nextSource;
            } catch {
              if (opts.throwOnPostWriteConflict) postWriteConflict = true;
            }
          }
          const nextConflict = postWriteConflict
            ? { diskContent: nextDiskContent }
            : tab.externalConflict;
          return {
            tabPatch: {
              content: finalContent,
              savedContent: nextDiskContent,
              lastDiskContent: nextDiskContent,
              sha256: writeResult.sha256,
              isDirty: finalContent !== nextDiskContent,
              externalConflict: nextConflict,
              undoStack: untouched ? pushUndoEntry(tab.undoStack, tx) : tab.undoStack,
              redoStack: untouched ? [] : tab.redoStack,
              ...(docPageWidth !== undefined && untouched ? { pageWidth: docPageWidth } : {}),
              loaded: true,
            },
            activeExtra: isActive
              ? {
                  statusMessage: postWriteConflict
                    ? formatSurgicalPatchError(
                        createConflictError(
                          `CONFLICT: Concurrent typing conflicted with ${opts.kindLabel}`
                        )
                      )
                    : label,
                }
              : undefined,
          };
        });

        if (!postWriteConflict) {
          scheduleS3AutoSync(originVaultPath || undefined, originPath);
        }

        if (postWriteConflict) {
          isLocalSliceConflict = true;
          throw createConflictError(
            `CONFLICT: Concurrent typing conflicted with ${opts.kindLabel}`
          );
        }
      } catch (err) {
        const message = formatSurgicalPatchError(err);
        if (isConflictError(err)) {
          const cur = get();
          const curTab =
            cur.vaultPath === originVaultPath ? getLiveTabDoc(cur, originPath) : undefined;
          set((state) =>
            state.vaultPath === originVaultPath && state.activePath === originPath
              ? { statusMessage: message }
              : {}
          );
          if (curTab && !curTab.externalConflict && !isLocalSliceConflict) {
            await reportConflictWithDiskRead(originPath, err, originVaultPath);
          }
          throw err;
        }
        set((state) =>
          state.vaultPath === originVaultPath && state.activePath === originPath
            ? { statusMessage: message }
            : {}
        );
        throw err;
      }
    });
  };

  return {
    vaultPath: initialPrefs.vaultPath ?? '',
    vaultName: '',
    isIcloudDrive: false,
    gitStatus: null,
    recentPaths: initialPrefs.recentPaths ?? [],
    pinnedVaults: initialPrefs.pinnedVaults ?? [],
    vaultSessions: initialPrefs.vaultSessions ?? {},
    vaultSummaries: {},
    vaultSyncConfigs: initialPrefs.vaultSyncConfigs ?? {},
    s3Statuses: {},
    fileViewModes: initialPrefs.fileViewModes ?? {},
    scratchFiles: initialPrefs.scratchFiles ?? [],
    scratchFileEntries: {},
    sidebarWorkspaceMode: 'vault',
    isVaultSwitcherOpen: false,
    isSwitchingVault: false,
    isVaultSwitchLocked: false,
    needsOnboarding: false,
    vaultUnavailable: null,
    tree: [],
    openTabs: initialOpenTabs,
    pinnedTabs: initialPinnedTabs,
    tabDocs: {},
    hasAnyDirtyTab: false,
    activePath: initialPrefs.activePath ?? null,
    content: '',
    savedContent: '',
    lastDiskContent: '',
    sha256: '',
    isDirty: false,
    externalConflict: null,
    undoStack: [],
    redoStack: [],
    colorMode: initialPrefs.colorMode ?? 'light',
    pageWidth: initialPrefs.pageWidth ?? 'standard',
    viewMode: 'read',
    leftSidebarOpen: initialPrefs.leftSidebarOpen ?? true,
    sidebarWidth: initialPrefs.sidebarWidth ?? SIDEBAR_WIDTH_DEFAULT,
    panelOpacity: initialPrefs.panelOpacity ?? PANEL_OPACITY_DEFAULT,
    topBarAutoHide: initialPrefs.topBarAutoHide ?? true,
    treeSortOrder: initialPrefs.treeSortOrder ?? 'name-asc',
    shortcutOverrides: initialPrefs.shortcutOverrides ?? {},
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

    initVault: async (path?: string) => {
      if (get().isSwitchingVault) return false;
      set({ isSwitchingVault: true });
      try {
        if (beforeFlushHooks.size > 0) await get().runBeforeFlushHooks();
        flushPrefs();
        const prefs = loadPrefs();
        if (path === undefined) {
          set((state) => ({
            colorMode: prefs.colorMode ?? state.colorMode,
            pageWidth: prefs.pageWidth ?? state.pageWidth,
            leftSidebarOpen: prefs.leftSidebarOpen ?? state.leftSidebarOpen,
            sidebarWidth: prefs.sidebarWidth ?? state.sidebarWidth,
            panelOpacity: prefs.panelOpacity ?? state.panelOpacity,
            topBarAutoHide: prefs.topBarAutoHide ?? state.topBarAutoHide,
            treeSortOrder: prefs.treeSortOrder ?? state.treeSortOrder,
            recentPaths: prefs.recentPaths ?? state.recentPaths,
            pinnedVaults: prefs.pinnedVaults ?? state.pinnedVaults,
            vaultSessions: prefs.vaultSessions ?? state.vaultSessions,
            fileViewModes: prefs.fileViewModes ?? state.fileViewModes,
            vaultSyncConfigs: prefs.vaultSyncConfigs ?? state.vaultSyncConfigs,
            scratchFiles: prefs.scratchFiles ?? state.scratchFiles,
            shortcutOverrides: prefs.shortcutOverrides ?? state.shortcutOverrides,
          }));
        }

        const prevState = get();
        const prevVaultPath = prevState.vaultPath;
        if (bridge.isTauriRuntime() && path === undefined && !prefs.vaultPath && !prevVaultPath) {
          set({
            needsOnboarding: true,
            vaultUnavailable: null,
          });
          await restoreLooseFilesWithoutVault();
          if (
            !hasDrainedPendingOpenedFiles &&
            typeof bridge.takePendingOpenedFiles === 'function'
          ) {
            hasDrainedPendingOpenedFiles = true;
            try {
              const pendingOpened = await bridge.takePendingOpenedFiles();
              if (Array.isArray(pendingOpened) && pendingOpened.length > 0) {
                await get().addScratchFiles(pendingOpened, {
                  activateFirst: true,
                  openInTab: true,
                });
              }
            } catch {
              // Non-fatal startup drain error.
            }
          }
          // The restored tab is only a path until its file is read.
          const { activePath, tabDocs } = get();
          if (activePath && tabDocs[activePath]?.loaded !== true) {
            await get().selectFile(activePath);
          }
          return true;
        }

        const targetPath = path ?? (prefs.vaultPath || prevVaultPath || DEMO_VAULT_ROOT);
        const isColdLaunch = !prevVaultPath || (path === undefined && !prevState.vaultName);
        const hasLoadedPrevVault =
          Boolean(prevVaultPath) && Boolean(prevState.vaultName) && !prevState.vaultUnavailable;
        const isSwitchingToDifferentVault = hasLoadedPrevVault && targetPath !== prevVaultPath;

        // Run pre-leave guards (e.g., commit visual block editor drafts) before flushing store tabs.
        if (isSwitchingToDifferentVault) {
          for (const guard of Array.from(beforeVaultLeaveGuards)) {
            let canLeave = true;
            try {
              canLeave = await guard(prevVaultPath, targetPath);
            } catch {
              canLeave = false;
            }
            if (!canLeave) return false;
          }
          replacedTabHistoryByPath.clear();
        }

        const flushDirtyTabsForVaultSwitch = async (): Promise<number | null> => {
          const dirtyPaths = collectDirtyTabPaths(get(), false);
          if (dirtyPaths.size === 0) return 0;
          let count = 0;
          const flushErrors: string[] = [];
          for (const dirtyPath of dirtyPaths) {
            const err = await saveTabIfDirty(dirtyPath);
            if (err) flushErrors.push(`${dirtyPath}: ${err}`);
            else count += 1;
          }
          if (flushErrors.length > 0) {
            set({
              statusMessage: t(
                '切换前自动保存失败：{errors}',
                'Auto-save failed before switching vault: {errors}',
                { errors: flushErrors.join('; ') }
              ),
            });
            return null;
          }
          return count;
        };

        // Flush every dirty tab (active and background) before locking mutations and switching.
        let savedDirtyCount = 0;
        if (collectDirtyTabPaths(get(), false).size > 0) {
          const firstFlush = await flushDirtyTabsForVaultSwitch();
          if (firstFlush === null) return false;
          savedDirtyCount += firstFlush;
        }

        if (isSwitchingToDifferentVault) {
          // Collect the last edits before locking: the lock rejects every later one.
          if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
            const el = document.activeElement;
            if (
              el.isContentEditable ||
              el.tagName === 'TEXTAREA' ||
              el.tagName === 'INPUT' ||
              el.closest('.cm-editor')
            ) {
              el.blur();
            }
          }
          await get().runBeforeFlushHooks();
          switchCommitLocked = true;
          set({ isVaultSwitchLocked: true });
          if (collectDirtyTabPaths(get(), false).size > 0) {
            const finalFlush = await flushDirtyTabsForVaultSwitch();
            if (finalFlush === null) return false;
            savedDirtyCount += finalFlush;
          }
          if (pathQueueByPath.size > 0) {
            await drainQueuedFileWrites(() => true);
          }
        }

        const latestBeforeSwitch = get();
        let workingSessions: Record<string, VaultSessionSnapshot> = {
          ...(prefs.vaultSessions ?? {}),
          ...latestBeforeSwitch.vaultSessions,
        };
        if (isSwitchingToDifferentVault) {
          workingSessions = pruneVaultSessions({
            ...workingSessions,
            [prevVaultPath]: {
              activePath: latestBeforeSwitch.activePath,
              openTabs: [...latestBeforeSwitch.openTabs],
              pinnedTabs: [...latestBeforeSwitch.pinnedTabs],
              lastOpenedAt: Date.now(),
            },
          });
        }

        let fallbackMessage: string | null = null;
        let vaultInfo: VaultInfo;
        try {
          vaultInfo = await bridge.openVault(targetPath);
        } catch (err) {
          const { message: msg } = extractErrorCodeAndMessage(err);
          if (
            bridge.isTauriRuntime() &&
            (isColdLaunch || get().vaultUnavailable?.path === targetPath)
          ) {
            set({
              ...emptyActiveDocFields(),
              vaultName: '',
              tree: [],
              openTabs: [],
              pinnedTabs: [],
              tabDocs: {},
              hasAnyDirtyTab: false,
              vaultUnavailable: { path: targetPath, error: msg },
              needsOnboarding: false,
              statusMessage: t('无法打开工作库：{msg}', 'Cannot open vault: {msg}', { msg }),
            });
            await restoreLooseFilesWithoutVault();
            return false;
          }
          if (!isColdLaunch) {
            const trimmed = targetPath.replace(/\/+$/, '') || targetPath;
            const fallbackName = trimmed.split('/').filter(Boolean).pop() || trimmed;
            const existingSummary = get().vaultSummaries[targetPath];
            const failedSummary: VaultSummary = {
              path: targetPath,
              rootPath: existingSummary?.rootPath ?? targetPath,
              name: existingSummary?.name ?? fallbackName,
              exists: false,
              isIcloudDrive:
                existingSummary?.isIcloudDrive ?? targetPath.includes('com~apple~CloudDocs'),
              gitStatus: existingSummary?.gitStatus ?? null,
            };
            set((state) => ({
              vaultSummaries: { ...state.vaultSummaries, [targetPath]: failedSummary },
              statusMessage: t('无法打开仓库「{name}」：{msg}', 'Cannot open vault "{name}": {msg}', {
                name: failedSummary.name,
                msg,
              }),
            }));
            return false;
          }
          if (targetPath === DEMO_VAULT_ROOT) throw err;
          fallbackMessage = t(
            '无法打开已保存的工作库（{msg}），已打开示例库',
            'Could not open saved vault ({msg}); opened DemoVault',
            { msg }
          );
          vaultInfo = await bridge.openVault(DEMO_VAULT_ROOT);
        }

        const requestSeq = ++vaultInitSeq;
        const isStaleVaultRequest = () => requestSeq !== vaultInitSeq;

        if (activeWatchUnlisten) {
          activeWatchUnlisten();
          activeWatchUnlisten = null;
        }
        cancelScheduledExternalTreeRefresh();

        const sessionSnapshot = workingSessions[vaultInfo.rootPath];
        const useLegacyPrefs =
          !sessionSnapshot && Boolean(prefs.vaultPath) && vaultInfo.rootPath === prefs.vaultPath;

        const sourceOpenTabs = sessionSnapshot
          ? sessionSnapshot.openTabs
          : useLegacyPrefs
            ? (prefs.openTabs ?? [])
            : [];
        const sourcePinnedTabs = sessionSnapshot
          ? sessionSnapshot.pinnedTabs
          : useLegacyPrefs
            ? (prefs.pinnedTabs ?? [])
            : [];
        const sourceActivePath = sessionSnapshot
          ? sessionSnapshot.activePath
          : useLegacyPrefs
            ? (prefs.activePath ?? null)
            : null;

        // Re-register persisted scratch files AND any restored outside-vault tabs
        // before reading documents so outside-vault tabs remain authorized and are never dropped.
        const currentScratchFiles = get().scratchFiles;
        const persistedScratchPaths =
          currentScratchFiles.length > 0 ? currentScratchFiles : (prefs.scratchFiles ?? []);
        const persistedScratchSet = new Set(persistedScratchPaths);
        const restoredOutsideVaultPaths: string[] = [];
        for (const candidate of [
          ...sourceOpenTabs,
          ...(sourceActivePath ? [sourceActivePath] : []),
        ]) {
          if (
            candidate &&
            candidate.startsWith('/') &&
            !isPathInsideVault(candidate, vaultInfo.rootPath) &&
            !restoredOutsideVaultPaths.includes(candidate)
          ) {
            restoredOutsideVaultPaths.push(candidate);
          }
        }
        const restoredExternalOnlySet = new Set(
          restoredOutsideVaultPaths.filter((p) => !persistedScratchSet.has(p))
        );
        const allExternalPathsToRegister = Array.from(
          new Set([...persistedScratchPaths, ...restoredOutsideVaultPaths])
        );

        const mergedFileViewModes: Record<string, ViewMode> = pruneFileViewModes({
          ...(prefs.fileViewModes ?? {}),
          ...get().fileViewModes,
        });
        const mergedVaultSyncConfigs: Record<string, VaultSyncConfig> = {
          ...(prefs.vaultSyncConfigs ?? {}),
          ...get().vaultSyncConfigs,
        };
        let registeredScratchPaths: string[] = [...persistedScratchPaths];
        let registeredScratchEntries: Record<string, ExternalFileEntry> = {
          ...get().scratchFileEntries,
        };
        const registeredExternalSet = new Set<string>(allExternalPathsToRegister);
        if (
          allExternalPathsToRegister.length > 0 &&
          typeof bridge.registerExternalFiles === 'function'
        ) {
          try {
            const entries = await bridge.registerExternalFiles(allExternalPathsToRegister);
            if (Array.isArray(entries)) {
              registeredScratchPaths = [];
              registeredScratchEntries = {};
              registeredExternalSet.clear();
              for (const entry of entries) {
                if (!entry?.path) continue;
                registeredExternalSet.add(entry.path);
                if (!restoredExternalOnlySet.has(entry.path) && !registeredScratchEntries[entry.path]) {
                  registeredScratchPaths.push(entry.path);
                  registeredScratchEntries[entry.path] = entry;
                }
              }
            }
          } catch {
            // Keep persisted fallback lists on registration error.
          }
          const pathsToWatch = Array.from(registeredExternalSet);
          if (pathsToWatch.length > 0 && typeof bridge.watchExternalFiles === 'function') {
            void bridge.watchExternalFiles(pathsToWatch, onExternalFilesChanged).catch(() => {});
          }
        }

        const normalizedSourceTabs = normalizeTabOrder(sourceOpenTabs, sourcePinnedTabs);
        const speculativeInitialFile = sourceActivePath || normalizedSourceTabs[0] || null;
        const canSpeculateRead =
          Boolean(speculativeInitialFile) && !/\.icloud$/i.test(speculativeInitialFile!);

        type SpeculativeReadResult =
          | { status: 'skipped' }
          | { status: 'ok'; doc: bridge.DocumentReadResult }
          | { status: 'error'; error: unknown };

        const [tree, speculativeResult] = await Promise.all([
          bridge.listVaultTree(vaultInfo.rootPath),
          canSpeculateRead
            ? bridge
                .readDocument(speculativeInitialFile!)
                .then((doc): SpeculativeReadResult => ({ status: 'ok', doc }))
                .catch((error): SpeculativeReadResult => ({ status: 'error', error }))
            : Promise.resolve<SpeculativeReadResult>({ status: 'skipped' }),
        ]);

        if (isStaleVaultRequest()) return false;

        // Run vault-switch hooks (e.g., reset AI chat) only after the target vault is confirmed open.
        if (isSwitchingToDifferentVault && vaultInfo.rootPath !== prevVaultPath) {
          for (const hook of Array.from(beforeVaultSwitchHooks)) {
            try {
              await hook(prevVaultPath, vaultInfo.rootPath);
            } catch {
              // Hook errors must not abort or wedge vault switching.
            }
          }
          if (isStaleVaultRequest()) return false;
        }

        const existingRecent = prefs.recentPaths ?? get().recentPaths;
        const nextRecent =
          vaultInfo.rootPath !== DEMO_VAULT_ROOT || existingRecent.length === 0
            ? [
                vaultInfo.rootPath,
                ...existingRecent.filter((p) => p !== vaultInfo.rootPath),
              ].slice(0, MAX_RECENT_PATHS)
            : existingRecent;

        const treeIndex = getTreeNodeIndex(tree);
        const resolveRegisteredExternalPath = (tabPath: string): string | null => {
          if (registeredExternalSet.has(tabPath)) return tabPath;
          const norm = normalizeFsPath(tabPath);
          if (registeredExternalSet.has(norm)) return norm;
          const macPrivate = `/private${norm}`;
          return registeredExternalSet.has(macPrivate) ? macPrivate : null;
        };
        const validOpenTabs: string[] = [];
        const remappedTabPaths = new Map<string, string>();
        for (const tabPath of sourceOpenTabs) {
          const extPath = resolveRegisteredExternalPath(tabPath);
          if (extPath) {
            validOpenTabs.push(extPath);
            remappedTabPaths.set(tabPath, extPath);
            continue;
          }
          const node = treeIndex.get(tabPath);
          if (node && !node.isDir) validOpenTabs.push(tabPath);
        }
        const validOpenSet = new Set(validOpenTabs);
        const restoredPinnedTabs = sourcePinnedTabs
          .map((tabPath) => remappedTabPaths.get(tabPath) ?? tabPath)
          .filter((tabPath) => validOpenSet.has(tabPath));
        const restoredOpenTabs = normalizeTabOrder(validOpenTabs, restoredPinnedTabs);
        const restoredTabDocs: Record<string, TabDocumentState> = {};
        for (const tabPath of restoredOpenTabs) {
          restoredTabDocs[tabPath] = createUnloadedTabDoc(tabPath);
        }

        const resolvedSourceActiveExternal = sourceActivePath
          ? resolveRegisteredExternalPath(sourceActivePath)
          : null;
        const savedNode = sourceActivePath ? (treeIndex.get(sourceActivePath) ?? null) : null;
        const initialFile = resolvedSourceActiveExternal
          ? resolvedSourceActiveExternal
          : savedNode && !savedNode.isDir
            ? savedNode.path
            : (restoredOpenTabs[0] ?? findFirstMarkdownFile(tree));
        const initialNode = initialFile ? (treeIndex.get(initialFile) ?? null) : null;

        const cachedSummary =
          get().vaultSummaries[vaultInfo.rootPath] ??
          (!fallbackMessage ? get().vaultSummaries[targetPath] : undefined);
        const cachedGitStatus = cachedSummary?.gitStatus ?? null;
        const nextSummary: VaultSummary = {
          path: vaultInfo.rootPath,
          rootPath: vaultInfo.rootPath,
          name: vaultInfo.name,
          exists: true,
          isIcloudDrive: vaultInfo.isIcloudDrive,
          gitStatus: cachedGitStatus,
        };

        const nextStatusMessage =
          fallbackMessage ??
          (isSwitchingToDifferentVault && savedDirtyCount > 0
            ? t(
                '已自动保存 {count} 篇更改并切换至 {name}',
                'Auto-saved {count} changed note(s) and switched to {name}',
                { count: savedDirtyCount, name: vaultInfo.name }
              )
            : null);

        const matchedSpeculativeRead =
          Boolean(initialFile) &&
          canSpeculateRead &&
          initialFile === speculativeInitialFile &&
          !initialNode?.isIcloudPlaceholder;

        const commitPrefetchedDoc =
          matchedSpeculativeRead && speculativeResult.status === 'ok'
            ? speculativeResult.doc
            : null;

        let committedOpenTabs = restoredOpenTabs;
        let committedPinnedTabs = restoredPinnedTabs;
        let committedTabDocs = restoredTabDocs;
        let committedActivePath: string | null = null;
        let committedDocPageWidth: PageWidth | undefined;
        let committedViewMode: ViewMode = 'read';
        let committedStatusMessage = nextStatusMessage;

        if (commitPrefetchedDoc && initialFile) {
          const finalPath = commitPrefetchedDoc.path || initialFile;
          recordDiskSha(finalPath, commitPrefetchedDoc.sha256);
          committedDocPageWidth = extractDocPageWidth(commitPrefetchedDoc.content);
          committedViewMode = resolvePageViewMode(
            finalPath,
            restoredTabDocs[finalPath],
            mergedFileViewModes
          );

          let rawOpenTabs = [...restoredOpenTabs];
          let nextPinnedTabs = [...restoredPinnedTabs];
          const nextTabDocs: Record<string, TabDocumentState> = { ...restoredTabDocs };

          if (initialFile !== finalPath) {
            rawOpenTabs = rawOpenTabs.map((p) => (p === initialFile ? finalPath : p));
            nextPinnedTabs = Array.from(
              new Set(nextPinnedTabs.map((p) => (p === initialFile ? finalPath : p)))
            );
            delete nextTabDocs[initialFile];
          }
          if (!rawOpenTabs.includes(finalPath)) rawOpenTabs.push(finalPath);

          committedOpenTabs = normalizeTabOrder(rawOpenTabs, nextPinnedTabs);
          committedPinnedTabs = nextPinnedTabs;
          nextTabDocs[finalPath] = buildLoadedTabDoc(finalPath, commitPrefetchedDoc, {
            pageWidth: committedDocPageWidth,
            viewMode: committedViewMode,
          });
          committedTabDocs = nextTabDocs;
          committedActivePath = finalPath;
        } else if (matchedSpeculativeRead && speculativeResult.status === 'error') {
          const { message: msg } = extractErrorCodeAndMessage(speculativeResult.error);
          committedStatusMessage = t('无法打开文件：{msg}', 'Cannot open file: {msg}', { msg });
        }

        const nextSessions = pruneVaultSessions({
          ...workingSessions,
          [vaultInfo.rootPath]: {
            activePath: committedActivePath ?? initialFile ?? null,
            openTabs: committedOpenTabs,
            pinnedTabs: committedPinnedTabs,
            lastOpenedAt: Date.now(),
          },
        });

        tabAccessOrder.clear();
        tabEditorViewStateByPath.clear();
        clearModeSwitchViewportAnchor();
        recentLocalTreeMutations.clear();
        if (commitPrefetchedDoc && committedActivePath) touchTabAccess(committedActivePath);

        setAndPersist((state) => ({
          vaultPath: vaultInfo.rootPath,
          vaultName: vaultInfo.name,
          isIcloudDrive: vaultInfo.isIcloudDrive,
          needsOnboarding: false,
          vaultUnavailable: null,
          gitStatus: cachedGitStatus,
          recentPaths: nextRecent,
          vaultSessions: nextSessions,
          fileViewModes: mergedFileViewModes,
          vaultSyncConfigs: mergedVaultSyncConfigs,
          scratchFiles: registeredScratchPaths,
          scratchFileEntries: registeredScratchEntries,
          vaultSummaries: {
            ...state.vaultSummaries,
            [vaultInfo.rootPath]: nextSummary,
            ...(!fallbackMessage && targetPath !== vaultInfo.rootPath
              ? { [targetPath]: nextSummary }
              : {}),
          },
          isVaultSwitcherOpen: false,
          sidebarWorkspaceMode: 'vault',
          tree,
          openTabs: committedOpenTabs,
          pinnedTabs: committedPinnedTabs,
          tabDocs: committedTabDocs,
          navHistory: committedActivePath ? [committedActivePath] : [],
          navIndex: committedActivePath ? 0 : -1,
          ...(commitPrefetchedDoc && committedActivePath
            ? {
                activePath: committedActivePath,
                content: commitPrefetchedDoc.content,
                savedContent: commitPrefetchedDoc.content,
                lastDiskContent: commitPrefetchedDoc.content,
                sha256: commitPrefetchedDoc.sha256,
                isDirty: false,
                externalConflict: null,
                undoStack: [],
                redoStack: [],
                pageWidth: committedDocPageWidth ?? state.pageWidth,
                viewMode: committedViewMode,
              }
            : { ...emptyActiveDocFields(), viewMode: 'read' as ViewMode }),
          statusMessage: committedStatusMessage,
        }));

        // Start file watcher without blocking initial document display.
        void bridge
          .watchVault(vaultInfo.rootPath, (events) => {
            if (isStaleVaultRequest()) return;
            const currentState = get();
            const activeVaultPath = currentState.vaultPath;
            if (!activeVaultPath || activeVaultPath !== vaultInfo.rootPath) return;
            const normalizedPrefix = activeVaultPath.endsWith('/')
              ? activeVaultPath
              : `${activeVaultPath}/`;
            const filtered = events.filter((ev) => {
              if (ev.vaultRoot !== undefined && ev.vaultRoot !== activeVaultPath) return false;
              return ev.path === activeVaultPath || ev.path.startsWith(normalizedPrefix);
            });
            if (filtered.length > 0) {
              if (shouldRefreshTreeForEvents(filtered, currentState.tree, activeVaultPath)) {
                scheduleExternalTreeRefresh(activeVaultPath);
              }
              void handleExternalFileChangeInternal(filtered, { skipTreeRefresh: true });
            }
          })
          .then((unlisten) => {
            if (isStaleVaultRequest() || get().vaultPath !== vaultInfo.rootPath) {
              unlisten();
              return;
            }
            if (activeWatchUnlisten) activeWatchUnlisten();
            activeWatchUnlisten = unlisten;
            // Revalidate speculative read via lightweight stat metadata now that watcher is active.
            const revalidatePath = get().activePath;
            if (
              commitPrefetchedDoc &&
              revalidatePath &&
              typeof bridge.statVaultFile === 'function'
            ) {
              void Promise.resolve()
                .then(() => bridge.statVaultFile(revalidatePath))
                .then((stat) => {
                  if (
                    stat === undefined ||
                    isStaleVaultRequest() ||
                    get().vaultPath !== vaultInfo.rootPath ||
                    get().activePath !== revalidatePath
                  ) {
                    return;
                  }
                  if (stat === null || stat.isIcloudPlaceholder) {
                    void get().handleExternalFileChange([
                      {
                        kind: stat === null ? 'deleted' : 'icloud_placeholder',
                        path: revalidatePath,
                        vaultRoot: vaultInfo.rootPath,
                      },
                    ]);
                    return;
                  }
                  const knownSha = get().sha256 || commitPrefetchedDoc.sha256;
                  const shaChanged =
                    Boolean(stat.sha256) && Boolean(knownSha) && stat.sha256 !== knownSha;
                  const mtimeChanged =
                    !stat.sha256 &&
                    stat.modifiedMs != null &&
                    commitPrefetchedDoc.modifiedMs != null &&
                    stat.modifiedMs !== commitPrefetchedDoc.modifiedMs;
                  if (shaChanged || mtimeChanged) {
                    void get().handleExternalFileChange([
                      { kind: 'modified', path: revalidatePath, vaultRoot: vaultInfo.rootPath },
                    ]);
                  }
                })
                .catch(() => {});
            }
          })
          .catch((err) => {
            console.error('[vaultStore] watchVault failed:', err);
            if (isStaleVaultRequest() || get().vaultPath !== vaultInfo.rootPath) return;
            const { message: msg } = extractErrorCodeAndMessage(err);
            set((state) =>
              state.statusMessage
                ? {}
                : {
                    statusMessage: t(
                      '文件监听启动失败：{msg}',
                      'Failed to start file watcher: {msg}',
                      { msg }
                    ),
                  }
            );
          });

        void get().refreshGitStatus();

        const openedVaultKey = normalizeVaultKey(vaultInfo.rootPath);
        if (openedVaultKey && get().getVaultSyncConfig(openedVaultKey).mode === 's3') {
          void get()
            .refreshS3VaultStatus(openedVaultKey)
            .then((runtime) => {
              if (
                isStaleVaultRequest() ||
                !runtime?.configured ||
                !runtime.autoSyncEnabled ||
                isS3RuntimeLockedE2ee(runtime) ||
                get().getVaultSyncConfig(openedVaultKey).mode !== 's3'
              ) {
                return;
              }
              const isStale =
                runtime.lastSyncedAtMs === null ||
                Date.now() - runtime.lastSyncedAtMs > S3_INITIAL_SYNC_STALE_MS;
              if (isStale) {
                void get().syncVaultS3(openedVaultKey, { silent: true });
              }
            });
        }

        if (initialFile && !matchedSpeculativeRead) {
          await get().selectFile(initialFile);
          if (
            !isStaleVaultRequest() &&
            get().vaultPath === vaultInfo.rootPath &&
            nextStatusMessage &&
            !get().statusMessage
          ) {
            set({ statusMessage: nextStatusMessage });
          }
        }

        if (
          !hasDrainedPendingOpenedFiles &&
          typeof bridge.takePendingOpenedFiles === 'function'
        ) {
          hasDrainedPendingOpenedFiles = true;
          try {
            const pendingOpened = await bridge.takePendingOpenedFiles();
            if (!isStaleVaultRequest() && Array.isArray(pendingOpened) && pendingOpened.length > 0) {
              await get().addScratchFiles(pendingOpened, { activateFirst: true, openInTab: true });
            }
          } catch {
            // Non-fatal startup drain error.
          }
        }

        return true;
      } finally {
        switchCommitLocked = false;
        set({ isSwitchingVault: false, isVaultSwitchLocked: false });
      }
    },

    openDemoVault: async () => get().initVault(DEMO_VAULT_ROOT),

    retryUnavailableVault: async () => {
      const targetPath = get().vaultUnavailable?.path || get().vaultPath;
      if (!targetPath) return false;
      return get().initVault(targetPath);
    },

    setVaultSwitcherOpen: (isVaultSwitcherOpen: boolean) => set({ isVaultSwitcherOpen }),

    toggleVaultSwitcher: () =>
      set((state) => ({ isVaultSwitcherOpen: !state.isVaultSwitcherOpen })),

    switchVault: async (path: string) => {
      if (!path) return false;
      const current = get();
      if (path === current.vaultPath) {
        if (current.isVaultSwitcherOpen || current.sidebarWorkspaceMode !== 'vault') {
          set({ isVaultSwitcherOpen: false, sidebarWorkspaceMode: 'vault' });
        }
        return true;
      }
      if (!(await get().initVault(path))) return false;
      if (get().sidebarWorkspaceMode !== 'vault') set({ sidebarWorkspaceMode: 'vault' });
      const after = get();
      return after.vaultPath === path || after.vaultSummaries[path]?.rootPath === after.vaultPath;
    },

    togglePinVault: (path: string) => {
      if (!path) return;
      const { pinnedVaults, recentPaths } = get();
      const isPinned = pinnedVaults.includes(path);
      if (!isPinned && pinnedVaults.length >= MAX_PINNED_VAULTS) return;
      setAndPersist({
        pinnedVaults: isPinned
          ? pinnedVaults.filter((p) => p !== path)
          : [...pinnedVaults, path],
        recentPaths: recentPaths.includes(path)
          ? recentPaths
          : [path, ...recentPaths].slice(0, MAX_RECENT_PATHS),
      });
    },

    removeRecentVault: (path: string) => {
      const state = get();
      if (!path || path === state.vaultPath) return;
      const normKey = normalizeVaultKey(path);
      clearS3AutoSyncTimer(path);
      s3PendingFollowUpByVault.delete(normKey);
      const nextVaultSummaries = { ...state.vaultSummaries };
      for (const [k, summary] of Object.entries(nextVaultSummaries)) {
        if (k === path || summary.path === path || summary.rootPath === path) {
          delete nextVaultSummaries[k];
        }
      }
      setAndPersist({
        recentPaths: state.recentPaths.filter((p) => p !== path),
        pinnedVaults: state.pinnedVaults.filter((p) => p !== path),
        vaultSessions: omitMapKey(state.vaultSessions, path),
        vaultSummaries: nextVaultSummaries,
        vaultSyncConfigs: omitMapKey(omitMapKey(state.vaultSyncConfigs, path), normKey),
        s3Statuses: omitMapKey(omitMapKey(state.s3Statuses, path), normKey),
      });
    },

    refreshVaultSummaries: async () => {
      const { vaultPath, pinnedVaults, recentPaths } = get();
      const targets = Array.from(
        new Set([vaultPath, ...pinnedVaults, ...recentPaths].filter(Boolean))
      );
      if (targets.length === 0) return;

      try {
        const summaries = await bridge.inspectVaults(targets);
        set((state) => {
          const nextSummaries: Record<string, VaultSummary> = { ...state.vaultSummaries };
          let matchedActiveGitStatus: GitStatusInfo | null | undefined;
          for (const summary of summaries) {
            if (summary.path) nextSummaries[summary.path] = summary;
            if (summary.rootPath) nextSummaries[summary.rootPath] = summary;
            if (
              state.vaultPath &&
              (summary.path === state.vaultPath || summary.rootPath === state.vaultPath)
            ) {
              matchedActiveGitStatus = summary.gitStatus;
            }
          }
          return {
            vaultSummaries: nextSummaries,
            ...(matchedActiveGitStatus !== undefined ? { gitStatus: matchedActiveGitStatus } : {}),
          };
        });
      } catch {
        // Ignore transient inspection errors.
      }
    },

    openFolderPicker: async () => {
      const picked = await bridge.pickLocalVaultOrFiles();
      if (!picked || (picked.directories.length === 0 && picked.files.length === 0)) return;

      const enqueueExtraTabs = (addedPaths: string[]) => {
        if (addedPaths.length <= 1) return;
        set((state) => {
          const rawOpenTabs = [...state.openTabs];
          const nextTabDocs = { ...state.tabDocs };
          let changed = false;
          for (const p of addedPaths.slice(1)) {
            if (!rawOpenTabs.includes(p)) {
              rawOpenTabs.push(p);
              changed = true;
            }
            if (!nextTabDocs[p]) {
              nextTabDocs[p] = createUnloadedTabDoc(p);
              changed = true;
            }
          }
          if (!changed) return {};
          return {
            openTabs: normalizeTabOrder(rawOpenTabs, state.pinnedTabs),
            tabDocs: nextTabDocs,
          };
        });
        savePrefs(get());
      };

      if (picked.directories.length > 0) {
        if (!(await get().switchVault(picked.directories[0]))) return;
        const extraDirs = picked.directories.slice(1);
        if (extraDirs.length > 0) {
          setAndPersist((state) => {
            const seen = new Set<string>();
            const ordered: string[] = [];
            const pushUnique = (candidate: string) => {
              const trimmed = candidate.trim();
              if (!trimmed) return;
              const key = normalizeVaultKey(trimmed) || trimmed;
              if (!seen.has(key)) {
                seen.add(key);
                ordered.push(key);
              }
            };
            if (state.vaultPath && state.vaultPath !== DEMO_VAULT_ROOT) pushUnique(state.vaultPath);
            for (const dir of extraDirs) pushUnique(dir);
            for (const existing of state.recentPaths) pushUnique(existing);
            return { recentPaths: ordered.slice(0, MAX_RECENT_PATHS) };
          });
          await get().refreshVaultSummaries();
        }
        if (picked.files.length > 0) {
          enqueueExtraTabs(
            await get().addScratchFiles(picked.files, { activateFirst: true, openInTab: true })
          );
        }
        return;
      }

      if (picked.files.length > 0) {
        const added = await get().addScratchFiles(picked.files, {
          activateFirst: true,
          openInTab: true,
        });
        enqueueExtraTabs(added);
        if (added.length > 0) {
          const stateAfter = get();
          set({
            sidebarWorkspaceMode: added.some((p) => stateAfter.isScratchFile(p))
              ? 'scratch'
              : 'vault',
          });
        }
      }
    },

    getVaultSyncConfig: (targetVaultPath?: string): VaultSyncConfig => {
      const state = get();
      const rawTarget = targetVaultPath ?? state.vaultPath;
      const normTarget = rawTarget ? normalizeVaultKey(rawTarget) : '';
      const configured =
        (normTarget ? state.vaultSyncConfigs[normTarget] : undefined) ??
        (rawTarget ? state.vaultSyncConfigs[rawTarget] : undefined);
      if (configured) return configured;

      const isKnownGitRepo = Boolean(
        normTarget &&
          ((state.vaultPath &&
            normalizeVaultKey(state.vaultPath) === normTarget &&
            state.gitStatus?.isRepo) ||
            (state.vaultSummaries[rawTarget] ?? state.vaultSummaries[normTarget])?.gitStatus
              ?.isRepo ||
            Object.values(state.vaultSummaries).some(
              (s) =>
                (normalizeVaultKey(s.path) === normTarget ||
                  normalizeVaultKey(s.rootPath) === normTarget) &&
                Boolean(s.gitStatus?.isRepo)
            ))
      );
      return { mode: isKnownGitRepo ? 'git' : 'local' };
    },

    setVaultSyncMode: (targetVaultPath: string, mode: VaultSyncMode) => {
      const normTarget = normalizeVaultKey(targetVaultPath);
      if (!normTarget) return;
      if (mode !== 's3') {
        clearS3AutoSyncTimer(normTarget);
        s3PendingFollowUpByVault.delete(normTarget);
      }
      setAndPersist((state) => ({
        vaultSyncConfigs: {
          ...state.vaultSyncConfigs,
          [normTarget]: { ...(state.vaultSyncConfigs[normTarget] ?? {}), mode },
        },
      }));
      if (mode === 'git' && get().vaultPath && normalizeVaultKey(get().vaultPath) === normTarget) {
        void get().refreshGitStatus();
      } else if (mode === 's3') {
        void get().refreshS3VaultStatus(normTarget);
      }
    },

    addVaultFromPicker: async (options?: { switchTo?: boolean }): Promise<string | null> => {
      const picked = await bridge.pickVaultFolder();
      if (!picked) return null;
      if (options?.switchTo === false) {
        setAndPersist((state) => ({
          recentPaths: [picked, ...state.recentPaths.filter((p) => p !== picked)].slice(
            0,
            MAX_RECENT_PATHS
          ),
        }));
        await get().refreshVaultSummaries();
        return picked;
      }
      return (await get().initVault(picked)) ? get().vaultPath || picked : null;
    },

    syncVaultGit: async (
      targetVaultPath?: string,
      message?: string
    ): Promise<GitSyncResult | null> => {
      const originVaultPath = get().vaultPath;
      const resolvedVault = targetVaultPath ?? (originVaultPath || undefined);
      const normResolved = resolvedVault ? normalizeVaultKey(resolvedVault) : '';
      const isActiveVault =
        !resolvedVault ||
        (Boolean(originVaultPath) && normalizeVaultKey(originVaultPath) === normResolved);

      try {
        const result = await bridge.gitSync(message, resolvedVault);
        if (isActiveVault && originVaultPath && get().vaultPath === originVaultPath) {
          await get().refreshGitStatus();
          await refreshActiveVaultAfterGitSync(originVaultPath, Boolean(result.pulled));
        }
        await get().refreshVaultSummaries();
        set({
          statusMessage:
            result.summary ||
            (result as { message?: string } | undefined)?.message ||
            t('Git 同步完成', 'Git sync complete'),
        });
        return result;
      } catch (err) {
        const { message: errMsg, combined } = extractErrorCodeAndMessage(err);
        get().notifyStatus(
          t('Git 同步失败：{detail}', 'Git sync failed: {detail}', {
            detail: errMsg || combined,
          })
        );
        throw err;
      }
    },

    refreshS3VaultStatus: async (vaultPath?: string): Promise<S3VaultRuntimeState | null> => {
      const rawTarget = vaultPath ?? get().vaultPath;
      const normTarget = rawTarget ? normalizeVaultKey(rawTarget) : '';
      if (!normTarget || typeof bridge.s3GetVaultStatus !== 'function') return null;
      try {
        const status = await bridge.s3GetVaultStatus(normTarget);
        if (!status || typeof status !== 'object' || !('configured' in status)) {
          return get().s3Statuses[normTarget] ?? null;
        }
        const runtime = buildS3RuntimeState(
          status,
          get().s3Statuses[normTarget],
          s3SyncInFlightByVault.has(normTarget)
        );
        set((state) => ({ s3Statuses: { ...state.s3Statuses, [normTarget]: runtime } }));
        return runtime;
      } catch {
        return get().s3Statuses[normTarget] ?? null;
      }
    },

    syncVaultS3: async (
      vaultPath?: string,
      options?: { silent?: boolean }
    ): Promise<S3SyncResult | null> => {
      const rawTarget = vaultPath ?? get().vaultPath;
      const resolvedVaultPath = rawTarget ? normalizeVaultKey(rawTarget) : '';
      if (!resolvedVaultPath) return null;

      const existingInFlight = s3SyncInFlightByVault.get(resolvedVaultPath);
      if (existingInFlight) return existingInFlight;

      clearS3AutoSyncTimer(resolvedVaultPath);
      s3PendingFollowUpByVault.delete(resolvedVaultPath);
      const silent = Boolean(options?.silent);

      let run: Promise<S3SyncResult | null> | undefined;
      run = (async (): Promise<S3SyncResult | null> => {
        const s3SyncedMutations = new Map<string, S3SyncMutationSpec>();
        let syncSucceeded = false;
        try {
          // 1. Flush dirty, non-conflicted tabs belonging to this vault before syncing
          const preState = get();
          const isTargetActivePre =
            Boolean(preState.vaultPath) &&
            normalizeVaultKey(preState.vaultPath) === resolvedVaultPath;

          if (isTargetActivePre) {
            if (
              beforeFlushHooks.size > 0 &&
              preState.activePath &&
              isPathInsideVault(preState.activePath, resolvedVaultPath) &&
              !preState.isScratchFile(preState.activePath)
            ) {
              await get().runBeforeFlushHooks(preState.activePath);
            }

            const afterHooks = get();
            const dirtyPathsToFlush = new Set<string>();
            if (
              afterHooks.activePath &&
              afterHooks.isDirty &&
              !afterHooks.externalConflict &&
              isPathInsideVault(afterHooks.activePath, resolvedVaultPath) &&
              !afterHooks.isScratchFile(afterHooks.activePath)
            ) {
              dirtyPathsToFlush.add(afterHooks.activePath);
            }
            for (const [tabPath, tab] of Object.entries(afterHooks.tabDocs)) {
              if (
                tab.loaded &&
                tab.isDirty &&
                !tab.externalConflict &&
                isPathInsideVault(tabPath, resolvedVaultPath) &&
                !afterHooks.isScratchFile(tabPath)
              ) {
                dirtyPathsToFlush.add(tabPath);
              }
            }

            for (const dirtyPath of dirtyPathsToFlush) {
              const saveErr = await saveTabIfDirty(dirtyPath, { skipAutoSyncTrigger: true });
              if (saveErr === null) {
                const st = get();
                const captured =
                  st.activePath === dirtyPath
                    ? { sha256: st.sha256, content: st.savedContent }
                    : {
                        sha256: st.tabDocs[dirtyPath]?.sha256,
                        content: st.tabDocs[dirtyPath]?.savedContent,
                      };
                const absPath = toAbsVaultPath(resolvedVaultPath, dirtyPath);
                if (absPath && (captured.sha256 || captured.content !== undefined)) {
                  const spec: S3SyncMutationSpec = {
                    op: 'write',
                    ...(captured.sha256 ? { expectedSha256: captured.sha256 } : {}),
                    ...(captured.content !== undefined ? { expectedContent: captured.content } : {}),
                  };
                  s3SyncedMutations.set(absPath, spec);
                  recordRecentS3SyncMutation(resolvedVaultPath, absPath, spec);
                }
              }
            }
            await drainQueuedFileWrites((p) => isPathInsideVault(p, resolvedVaultPath));
          }

          // 2. Mark phase as 'syncing'
          set((state) => {
            const prev = state.s3Statuses[resolvedVaultPath];
            const enc = normalizeS3EncryptionFields(prev);
            return {
              s3Statuses: {
                ...state.s3Statuses,
                [resolvedVaultPath]: {
                  configured: prev?.configured ?? true,
                  provider: prev?.provider ?? null,
                  bucket: prev?.bucket ?? '',
                  prefix: prev?.prefix ?? '',
                  autoSyncEnabled: prev?.autoSyncEnabled ?? true,
                  encryptionMode: enc.encryptionMode,
                  e2eeUnlocked: enc.e2eeUnlocked,
                  phase: 'syncing',
                  lastSyncedAtMs: prev?.lastSyncedAtMs ?? null,
                  trackedFileCount: prev?.trackedFileCount ?? 0,
                  lastSummary: prev?.lastSummary ?? null,
                  lastError: null,
                  migrationFollowedNotice: Boolean(prev?.migrationFollowedNotice),
                },
              },
            };
          });

          // 3. Execute S3 sync via Rust engine
          const result = await bridge.s3SyncVault(resolvedVaultPath);
          syncSucceeded = true;
          const deletedAbsPaths = new Set<string>();
          for (const p of result.deletedLocalPaths ?? []) {
            const absPath = toAbsVaultPath(resolvedVaultPath, p);
            if (!absPath) continue;
            deletedAbsPaths.add(absPath);
            const spec: S3SyncMutationSpec = { op: 'delete' };
            s3SyncedMutations.set(absPath, spec);
            recordRecentS3SyncMutation(resolvedVaultPath, absPath, spec);
          }

          const modifiedLocalShas = result.modifiedLocalShas;
          const modifiedPathsNeedingSnapshot: string[] = [];
          for (const p of result.modifiedLocalPaths ?? []) {
            const absPath = toAbsVaultPath(resolvedVaultPath, p);
            if (!absPath || deletedAbsPaths.has(absPath)) continue;
            const normalizedRel = p.trim().replace(/\\/g, '/').replace(/^\/+/, '');
            const relFromAbs = absPath.startsWith(`${resolvedVaultPath}/`)
              ? absPath.slice(resolvedVaultPath.length + 1)
              : normalizedRel;
            const rawSha =
              modifiedLocalShas?.[p] ??
              modifiedLocalShas?.[normalizedRel] ??
              modifiedLocalShas?.[relFromAbs];
            const expectedSha256 =
              typeof rawSha === 'string' && rawSha.trim() ? rawSha.trim() : undefined;
            if (expectedSha256) {
              const spec: S3SyncMutationSpec = { op: 'write', expectedSha256 };
              s3SyncedMutations.set(absPath, spec);
              recordRecentS3SyncMutation(resolvedVaultPath, absPath, spec);
            } else {
              modifiedPathsNeedingSnapshot.push(absPath);
            }
          }

          if (modifiedPathsNeedingSnapshot.length > 0) {
            const snapshots = await Promise.all(
              Array.from(new Set(modifiedPathsNeedingSnapshot)).map(async (absPath) => {
                try {
                  const diskDoc = await bridge.readDocument(absPath);
                  return {
                    absPath,
                    expectedSha256: diskDoc.sha256 || undefined,
                    expectedContent: diskDoc.content,
                  };
                } catch {
                  return { absPath, expectedSha256: undefined, expectedContent: undefined };
                }
              })
            );
            for (const snap of snapshots) {
              const spec: S3SyncMutationSpec = {
                op: 'write',
                ...(snap.expectedSha256 ? { expectedSha256: snap.expectedSha256 } : {}),
                ...(snap.expectedContent !== undefined
                  ? { expectedContent: snap.expectedContent }
                  : {}),
              };
              s3SyncedMutations.set(snap.absPath, spec);
              recordRecentS3SyncMutation(resolvedVaultPath, snap.absPath, spec);
            }
          }

          let refreshedStatus: S3VaultStatusInfo | null = null;
          if (typeof bridge.s3GetVaultStatus === 'function') {
            try {
              const maybeStatus = await bridge.s3GetVaultStatus(resolvedVaultPath);
              if (maybeStatus && typeof maybeStatus === 'object' && 'configured' in maybeStatus) {
                refreshedStatus = maybeStatus;
              }
            } catch {
              // Non-fatal metadata refresh error.
            }
          }

          set((state) => {
            const prev = state.s3Statuses[resolvedVaultPath];
            const enc = normalizeS3EncryptionFields(refreshedStatus, prev);
            const effectiveUnlocked =
              enc.encryptionMode === 'e2ee'
                ? typeof refreshedStatus?.e2eeUnlocked === 'boolean'
                  ? refreshedStatus.e2eeUnlocked
                  : true
                : true;
            return {
              s3Statuses: {
                ...state.s3Statuses,
                [resolvedVaultPath]: {
                  configured: refreshedStatus?.configured ?? prev?.configured ?? true,
                  provider: refreshedStatus?.provider ?? prev?.provider ?? null,
                  bucket: refreshedStatus?.bucket ?? prev?.bucket ?? '',
                  prefix: refreshedStatus?.prefix ?? prev?.prefix ?? '',
                  autoSyncEnabled: refreshedStatus?.autoSyncEnabled ?? prev?.autoSyncEnabled ?? true,
                  encryptionMode: enc.encryptionMode,
                  e2eeUnlocked: effectiveUnlocked,
                  phase: 'synced',
                  lastSyncedAtMs:
                    result.lastSyncedAtMs ?? refreshedStatus?.lastSyncedAtMs ?? Date.now(),
                  trackedFileCount: refreshedStatus?.trackedFileCount ?? prev?.trackedFileCount ?? 0,
                  lastSummary: result.summary || null,
                  lastError: null,
                  migrationFollowedNotice: effectiveUnlocked
                    ? false
                    : Boolean(prev?.migrationFollowedNotice),
                },
              },
            };
          });

          // 4. Refresh active vault tree, reload clean modified tabs, and handle deleted tabs
          const curActiveVault = get().vaultPath;
          const isTargetActivePost =
            Boolean(curActiveVault) && normalizeVaultKey(curActiveVault) === resolvedVaultPath;

          if (isTargetActivePost) {
            cancelScheduledExternalTreeRefresh();
            let nextTree = get().tree;
            try {
              nextTree = await bridge.listVaultTree(curActiveVault);
              if (get().vaultPath === curActiveVault) set({ tree: nextTree });
            } catch {
              // Ignore transient tree refresh failures.
            }

            const modifiedAbsSet = new Set(
              (result.modifiedLocalPaths ?? [])
                .map((p) => toAbsVaultPath(curActiveVault, p))
                .filter(Boolean)
            );
            const deletedAbsSet = new Set(
              (result.deletedLocalPaths ?? [])
                .map((p) => toAbsVaultPath(curActiveVault, p))
                .filter(Boolean)
            );
            const touchedRevisionPaths = new Set<string>([...modifiedAbsSet, ...deletedAbsSet]);

            // Reload active + loaded background open tabs whose paths were modified by sync,
            // serialized per-path via enqueuePathTask inside reloadOpenTabFromDiskLocked.
            const stateForReload = get();
            const pathsToReload: string[] = [];
            const seenReloadPaths = new Set<string>();
            const activePathNow = stateForReload.activePath;
            if (
              activePathNow &&
              modifiedAbsSet.has(activePathNow) &&
              !deletedAbsSet.has(activePathNow) &&
              !stateForReload.externalConflict
            ) {
              pathsToReload.push(activePathNow);
              seenReloadPaths.add(activePathNow);
            }
            for (const tabPath of stateForReload.openTabs) {
              if (seenReloadPaths.has(tabPath)) continue;
              if (!modifiedAbsSet.has(tabPath) || deletedAbsSet.has(tabPath)) continue;
              const bgTab = stateForReload.tabDocs[tabPath];
              if (bgTab?.loaded && !bgTab.externalConflict) {
                pathsToReload.push(tabPath);
                seenReloadPaths.add(tabPath);
              }
            }

            if (pathsToReload.length > 0) {
              await Promise.all(
                pathsToReload.map(async (tabPath) => {
                  const updated = await reloadOpenTabFromDiskLocked(tabPath, curActiveVault);
                  if (updated) {
                    touchedRevisionPaths.delete(tabPath);
                  }
                })
              );
            }

            // Gracefully prune clean open tabs whose files were deleted locally by sync
            if (deletedAbsSet.size > 0) await get().runBeforeFlushHooks();
            if (deletedAbsSet.size > 0 && get().vaultPath === curActiveVault) {
              const latestDel = get();
              const removablePaths = new Set<string>();
              for (const tabPath of new Set([...latestDel.openTabs, ...Object.keys(latestDel.tabDocs)])) {
                if (!deletedAbsSet.has(tabPath)) continue;
                if (!isTabCurrentlyDirty(latestDel, tabPath) && !hasTabConflict(latestDel, tabPath)) {
                  removablePaths.add(tabPath);
                }
              }

              if (removablePaths.size > 0) {
                for (const p of removablePaths) {
                  touchedRevisionPaths.add(p);
                  clearPerPathTabCaches(p);
                }
                const matchesRemoved = (p: string) => removablePaths.has(p);
                const activeWasRemoved = Boolean(
                  latestDel.activePath && removablePaths.has(latestDel.activePath)
                );
                const prevActiveIndex = latestDel.activePath
                  ? latestDel.openTabs.indexOf(latestDel.activePath)
                  : -1;
                const nextOpenTabs = latestDel.openTabs.filter((p) => !removablePaths.has(p));
                const nextPinnedTabs = latestDel.pinnedTabs.filter((p) => !removablePaths.has(p));
                const nextTabDocs: Record<string, TabDocumentState> = {};
                for (const [k, v] of Object.entries(latestDel.tabDocs)) {
                  if (!removablePaths.has(k)) nextTabDocs[k] = v;
                }
                const nextFileViewModes = pruneFileViewModes(
                  latestDel.fileViewModes,
                  matchesRemoved
                );
                const nextNav = pruneNavHistory(
                  latestDel.navHistory,
                  latestDel.navIndex,
                  matchesRemoved
                );

                if (!activeWasRemoved) {
                  setAndPersist({
                    openTabs: nextOpenTabs,
                    pinnedTabs: nextPinnedTabs,
                    tabDocs: nextTabDocs,
                    fileViewModes: nextFileViewModes,
                    navHistory: nextNav.navHistory,
                    navIndex: nextNav.navIndex,
                  });
                } else {
                  selectFileSeq += 1;
                  set({
                    fileViewModes: nextFileViewModes,
                    navHistory: nextNav.navHistory,
                    navIndex: nextNav.navIndex,
                  });
                  let nextTarget: string | null = null;
                  if (nextOpenTabs.length > 0) {
                    const survivorsBefore =
                      prevActiveIndex > 0
                        ? latestDel.openTabs
                            .slice(0, prevActiveIndex)
                            .filter((p) => !removablePaths.has(p)).length
                        : 0;
                    nextTarget =
                      survivorsBefore < nextOpenTabs.length
                        ? nextOpenTabs[survivorsBefore]
                        : nextOpenTabs[nextOpenTabs.length - 1];
                  } else {
                    nextTarget = findFirstMarkdownFile(nextTree);
                  }
                  await activateAfterTabRemoval(
                    nextOpenTabs,
                    nextPinnedTabs,
                    nextTabDocs,
                    nextTarget,
                    null
                  );
                }
              }
            }

            if (touchedRevisionPaths.size > 0) {
              set((state) => bumpFileRevisions(state, touchedRevisionPaths));
            }
          }

          // 5. Calm toast feedback (always surface conflicts; otherwise respect silent)
          if (result.conflictCount > 0) {
            const detail =
              result.conflictPaths.length === 1
                ? t('（{path}）', ' ({path})', { path: result.conflictPaths[0] })
                : '';
            get().notifyStatus(
              t(
                'S3 同步完成，检测到 {count} 个冲突并已保留冲突副本{detail}',
                'S3 sync complete: {count} conflict(s) detected and saved as conflict copies{detail}',
                { count: result.conflictCount, detail }
              )
            );
          } else if (!silent) {
            get().notifyStatus(result.summary || t('S3 同步完成', 'S3 sync complete'));
          }

          return result;
        } catch (err) {
          const { code, message: errMsg, combined } = extractErrorCodeAndMessage(err);
          const isE2eeMigrationFollowedLocked =
            code === 'E2EE_MIGRATION_FOLLOWED_LOCKED' ||
            errMsg.includes('E2EE_MIGRATION_FOLLOWED_LOCKED') ||
            combined.includes('E2EE_MIGRATION_FOLLOWED_LOCKED');
          const isE2eeKeyLocked =
            code === 'E2EE_KEY_LOCKED' ||
            errMsg.includes('E2EE_KEY_LOCKED') ||
            combined.includes('E2EE_KEY_LOCKED');

          if (isE2eeMigrationFollowedLocked || isE2eeKeyLocked) {
            const prevStatus = get().s3Statuses[resolvedVaultPath];
            const transitionedFromStandard = prevStatus?.encryptionMode === 'standard';
            const shouldShowMigrationNotice =
              isE2eeMigrationFollowedLocked || transitionedFromStandard;
            const migrationFollowedMessage = t(
              '该工作库已在其他设备升级为端到端加密，请输入加密密码完成解锁',
              'This vault was upgraded to end-to-end encryption on another device. Enter the encryption passphrase to unlock.'
            );
            const lockedMessage = t(
              '端到端加密密钥已锁定，请在同步设置中输入密码解锁',
              'End-to-end encryption key is locked. Enter your passphrase in Sync Settings to unlock.'
            );
            clearS3AutoSyncTimer(resolvedVaultPath);
            s3PendingFollowUpByVault.delete(resolvedVaultPath);
            set((state) => {
              const prev = state.s3Statuses[resolvedVaultPath];
              return {
                s3Statuses: {
                  ...state.s3Statuses,
                  [resolvedVaultPath]: {
                    configured: prev?.configured ?? true,
                    provider: prev?.provider ?? null,
                    bucket: prev?.bucket ?? '',
                    prefix: prev?.prefix ?? '',
                    autoSyncEnabled: prev?.autoSyncEnabled ?? true,
                    encryptionMode: 'e2ee',
                    e2eeUnlocked: false,
                    phase: 'idle',
                    lastSyncedAtMs: prev?.lastSyncedAtMs ?? null,
                    trackedFileCount: prev?.trackedFileCount ?? 0,
                    lastSummary: prev?.lastSummary ?? null,
                    lastError: isE2eeMigrationFollowedLocked ? null : lockedMessage,
                    migrationFollowedNotice: shouldShowMigrationNotice
                      ? true
                      : Boolean(prev?.migrationFollowedNotice),
                  },
                },
              };
            });
            void get().refreshS3VaultStatus(resolvedVaultPath);
            if (shouldShowMigrationNotice) {
              get().notifyStatus(migrationFollowedMessage);
            } else if (!silent) {
              get().notifyStatus(lockedMessage);
            }
            return null;
          }

          const errorText = errMsg || combined || t('未知错误', 'Unknown error');
          set((state) => {
            const prev = state.s3Statuses[resolvedVaultPath];
            const enc = normalizeS3EncryptionFields(prev);
            return {
              s3Statuses: {
                ...state.s3Statuses,
                [resolvedVaultPath]: {
                  configured: prev?.configured ?? true,
                  provider: prev?.provider ?? null,
                  bucket: prev?.bucket ?? '',
                  prefix: prev?.prefix ?? '',
                  autoSyncEnabled: prev?.autoSyncEnabled ?? true,
                  encryptionMode: enc.encryptionMode,
                  e2eeUnlocked: enc.e2eeUnlocked,
                  phase: 'error',
                  lastSyncedAtMs: prev?.lastSyncedAtMs ?? null,
                  trackedFileCount: prev?.trackedFileCount ?? 0,
                  lastSummary: prev?.lastSummary ?? null,
                  lastError: errorText,
                  migrationFollowedNotice: Boolean(prev?.migrationFollowedNotice),
                },
              },
            };
          });
          if (!silent) {
            get().notifyStatus(
              t('S3 同步失败：{detail}', 'S3 sync failed: {detail}', { detail: errorText })
            );
          }
          return null;
        } finally {
          if (syncSucceeded && s3SyncedMutations.size > 0) {
            recordRecentS3SyncMutations(resolvedVaultPath, s3SyncedMutations.entries());
          }
          if (s3SyncInFlightByVault.get(resolvedVaultPath) === run) {
            s3SyncInFlightByVault.delete(resolvedVaultPath);
            if (
              s3PendingFollowUpByVault.delete(resolvedVaultPath) &&
              !isS3RuntimeLockedE2ee(get().s3Statuses[resolvedVaultPath])
            ) {
              scheduleS3AutoSync(resolvedVaultPath);
            }
          }
        }
      })();

      s3SyncInFlightByVault.set(resolvedVaultPath, run);
      return run;
    },

    disconnectVaultS3: async (vaultPath: string): Promise<boolean> => {
      const normTarget = normalizeVaultKey(vaultPath);
      if (!normTarget) return false;
      clearS3AutoSyncTimer(normTarget);
      s3PendingFollowUpByVault.delete(normTarget);
      try {
        await bridge.s3DeleteVaultConfig(normTarget);
        setAndPersist((state) => ({
          vaultSyncConfigs: {
            ...state.vaultSyncConfigs,
            [normTarget]: { ...(state.vaultSyncConfigs[normTarget] ?? {}), mode: 'local' },
          },
          s3Statuses: {
            ...state.s3Statuses,
            [normTarget]: makeUnconfiguredS3RuntimeState(),
          },
        }));
        return true;
      } catch (err) {
        const { message: errMsg, combined } = extractErrorCodeAndMessage(err);
        get().notifyStatus(
          t('断开 S3 同步失败：{detail}', 'Failed to disconnect S3 sync: {detail}', {
            detail: errMsg || combined,
          })
        );
        return false;
      }
    },

    dismissS3MigrationNotice: (vaultPath?: string) => {
      const rawTarget = vaultPath ?? get().vaultPath;
      const normTarget = rawTarget ? normalizeVaultKey(rawTarget) : '';
      if (!normTarget) return;
      set((state) => {
        const key = state.s3Statuses[normTarget]
          ? normTarget
          : rawTarget && state.s3Statuses[rawTarget]
            ? rawTarget
            : null;
        if (!key) return {};
        const existing = state.s3Statuses[key];
        if (!existing?.migrationFollowedNotice) return {};
        return {
          s3Statuses: {
            ...state.s3Statuses,
            [key]: {
              ...existing,
              migrationFollowedNotice: false,
            },
          },
        };
      });
    },

    setSidebarWorkspaceMode: (sidebarWorkspaceMode: 'vault' | 'scratch') =>
      set({ sidebarWorkspaceMode }),

    isScratchFile: (path: string | null | undefined): boolean => {
      if (!path) return false;
      const state = get();
      return state.scratchFiles.includes(path) || Boolean(state.scratchFileEntries[path]);
    },

    addScratchFiles: async (
      paths: string[],
      options?: { activateFirst?: boolean; openInTab?: boolean }
    ): Promise<string[]> => {
      const cleaned = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
      if (cleaned.length === 0) return [];

      const { vaultPath } = get();
      const inVaultPaths: string[] = [];
      const externalCandidates: string[] = [];
      for (const candidate of cleaned) {
        if (vaultPath && isPathInsideVault(candidate, vaultPath)) inVaultPaths.push(candidate);
        else if (isMarkdownPath(candidate)) externalCandidates.push(candidate);
      }

      const addedPaths: string[] = [];
      if (externalCandidates.length > 0) {
        const registered =
          typeof bridge.registerExternalFiles === 'function'
            ? await bridge.registerExternalFiles(externalCandidates)
            : [];
        if (registered.length > 0) {
          setAndPersist((state) => {
            const nextScratchFiles = [...state.scratchFiles];
            const existingSet = new Set(nextScratchFiles);
            const nextEntries = { ...state.scratchFileEntries };
            for (const entry of registered) {
              if (!entry?.path) continue;
              nextEntries[entry.path] = entry;
              if (!existingSet.has(entry.path)) {
                existingSet.add(entry.path);
                nextScratchFiles.push(entry.path);
              }
            }
            return { scratchFiles: nextScratchFiles, scratchFileEntries: nextEntries };
          });
          if (typeof bridge.watchExternalFiles === 'function') {
            try {
              await bridge.watchExternalFiles(externalPathsToWatch(get()), onExternalFilesChanged);
            } catch {
              // Non-fatal external watch failure.
            }
          }
          for (const entry of registered) {
            if (entry?.path) addedPaths.push(entry.path);
          }
        }
      }

      addedPaths.push(...inVaultPaths);
      if (options?.activateFirst !== false && addedPaths.length > 0) {
        await get().selectFile(addedPaths[0], options?.openInTab ? { newTab: true } : undefined);
      }
      return addedPaths;
    },

    openScratchFilesFromPicker: async () => {
      if (!bridge.isTauriRuntime()) {
        get().notifyStatus(
          t(
            '打开外部 Markdown 文件仅支持桌面端',
            'Opening external Markdown files is only available in the desktop app'
          )
        );
        return;
      }
      try {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const picked = await open({
          multiple: true,
          directory: false,
          filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdx'] }],
        });
        if (!picked) return;
        const validPaths = (Array.isArray(picked) ? picked : [picked]).filter(
          (item): item is string => typeof item === 'string' && item.length > 0
        );
        if (validPaths.length > 0) {
          const added = await get().addScratchFiles(validPaths, {
            activateFirst: true,
            openInTab: true,
          });
          if (added.some((p) => get().isScratchFile(p))) set({ sidebarWorkspaceMode: 'scratch' });
        }
      } catch (err) {
        const { message, combined } = extractErrorCodeAndMessage(err);
        get().notifyStatus(
          t('打开外部文件失败：{detail}', 'Failed to open external files: {detail}', {
            detail: message || combined,
          })
        );
      }
    },

    removeScratchFile: async (path: string) => {
      if (!path) return;
      if (get().openTabs.includes(path)) {
        await get().closeTab(path);
        if (get().openTabs.includes(path)) return;
      }
      setAndPersist((state) => ({
        scratchFiles: state.scratchFiles.filter((p) => p !== path),
        scratchFileEntries: omitMapKey(state.scratchFileEntries, path),
        fileViewModes: omitMapKey(state.fileViewModes, path),
      }));
      if (typeof bridge.unregisterExternalFile === 'function') {
        try {
          await bridge.unregisterExternalFile(path);
        } catch {
          // Non-fatal unregister failure.
        }
      }
      if (typeof bridge.watchExternalFiles === 'function') {
        try {
          await bridge.watchExternalFiles(externalPathsToWatch(get()), onExternalFilesChanged);
        } catch {
          // Non-fatal watch update failure.
        }
      }
    },

    clearScratchFiles: async () => {
      for (const path of [...get().scratchFiles]) {
        await get().removeScratchFile(path);
        if (get().scratchFiles.includes(path)) break;
      }
    },

    selectFile: async (path: string, options?: SelectFileOptions) => {
      clearModeSwitchViewportAnchor();
      const requestSeq = ++selectFileSeq;
      const originVaultSeq = vaultInitSeq;
      const originVaultPath = get().vaultPath;
      const isStaleSelect = () =>
        selectFileSeq !== requestSeq ||
        vaultInitSeq !== originVaultSeq ||
        get().vaultPath !== originVaultPath;

      const preSwitchActivePath = get().activePath;
      if (preSwitchActivePath !== null && path !== preSwitchActivePath) {
        await get().runBeforeFlushHooks(preSwitchActivePath);
        if (isStaleSelect()) return;
      }

      let initial = get();
      const { activePath, openTabs, tabDocs } = initial;

      // Clicking the already-active loaded file (non-iCloud placeholder) must not
      // re-read from disk or wipe unsaved edits / undo/redo history.
      if (
        activePath !== null &&
        path === activePath &&
        tabDocs[path]?.loaded === true &&
        !findTreeNode(initial.tree, path)?.isIcloudPlaceholder
      ) {
        touchTabAccess(path);
        if (initial.statusMessage !== null) set({ statusMessage: null });
        return;
      }

      // Instant switch to an already-open & loaded different tab (no forced auto-save)
      if (
        activePath !== null &&
        path !== activePath &&
        openTabs.includes(path) &&
        tabDocs[path]?.loaded === true
      ) {
        const snapshotA = snapshotActiveTabDoc(initial);
        const targetTab = tabDocs[path];
        touchTabAccess(activePath);
        touchTabAccess(targetTab.path);
        const mergedTabDocs = evictExcessCleanBackgroundTabs(
          { ...tabDocs, ...(snapshotA ? { [activePath]: snapshotA } : {}) },
          targetTab.path,
          initial.pinnedTabs,
          hasInFlightPathTask
        );
        clearModeSwitchViewportAnchor();
        setAndPersist({
          tabDocs: mergedTabDocs,
          ...activateTabFields(targetTab, initial, navHistoryDepth > 0),
          statusMessage: null,
        });
        return;
      }

      // Obsidian-style replace-tab semantics
      const openInNewTab = Boolean(options?.newTab);
      const isAlreadyOpen = openTabs.includes(path);
      let replaceTargetPath: string | null = null;
      if (!openInNewTab && !isAlreadyOpen) {
        if (
          preSwitchActivePath !== null &&
          openTabs.includes(preSwitchActivePath) &&
          !initial.pinnedTabs.includes(preSwitchActivePath) &&
          !hasInFlightPathTask(preSwitchActivePath)
        ) {
          replaceTargetPath = preSwitchActivePath;
        } else {
          replaceTargetPath =
            openTabs.find(
              (p) =>
                !initial.pinnedTabs.includes(p) &&
                !hasTabConflict(initial, p) &&
                !hasInFlightPathTask(p)
            ) ?? null;
        }
      }

      if (replaceTargetPath !== null) {
        if (replaceTargetPath !== preSwitchActivePath) {
          await get().runBeforeFlushHooks(replaceTargetPath);
          if (isStaleSelect()) return;
          initial = get();
        }
        if (
          !initial.openTabs.includes(replaceTargetPath) ||
          initial.pinnedTabs.includes(replaceTargetPath) ||
          hasTabConflict(initial, replaceTargetPath) ||
          hasInFlightPathTask(replaceTargetPath)
        ) {
          replaceTargetPath = null;
        } else if (isTabCurrentlyDirty(initial, replaceTargetPath)) {
          const saveErr = await saveTabIfDirty(replaceTargetPath, { recordUndo: true });
          if (isStaleSelect()) return;
          if (saveErr !== null) {
            set({
              statusMessage: t(
                '无法自动保存当前文档: {err}',
                'Failed to auto-save current document: {err}',
                { err: saveErr }
              ),
            });
            return;
          }
          initial = get();
          if (
            hasTabConflict(initial, replaceTargetPath) ||
            isTabCurrentlyDirty(initial, replaceTargetPath) ||
            hasInFlightPathTask(replaceTargetPath) ||
            initial.pinnedTabs.includes(replaceTargetPath) ||
            !initial.openTabs.includes(replaceTargetPath) ||
            initial.openTabs.includes(path)
          ) {
            replaceTargetPath = null;
          }
        }
      }

      // Defer snapshotting current active tab A so cold switch commits in a single set()
      const currentActivePath = initial.activePath;
      const pendingPrevSnapshot =
        currentActivePath !== null && path !== currentActivePath
          ? snapshotActiveTabDoc(initial)
          : null;

      const mergePendingSnapshotOnFailure = (state: VaultState): Partial<VaultState> => {
        if (!pendingPrevSnapshot) return {};
        if (state.activePath === pendingPrevSnapshot.path) {
          return {
            tabDocs: {
              ...state.tabDocs,
              [pendingPrevSnapshot.path]: snapshotActiveTabDoc(state) ?? pendingPrevSnapshot,
            },
          };
        }
        if (
          !state.tabDocs[pendingPrevSnapshot.path] &&
          state.openTabs.includes(pendingPrevSnapshot.path)
        ) {
          return { tabDocs: { ...state.tabDocs, [pendingPrevSnapshot.path]: pendingPrevSnapshot } };
        }
        return {};
      };

      let readTarget = path;
      const node = findTreeNode(get().tree, path);
      if (node?.isIcloudPlaceholder) {
        set({
          statusMessage: t(
            '正在从 iCloud 下载 {name}…',
            'Downloading {name} from iCloud…',
            { name: node.name }
          ),
        });
        try {
          await bridge.downloadIcloudFile(path);
          if (isStaleSelect()) return;
          const logicalPath = toLogicalIcloudPath(path);
          const currentVaultPath = get().vaultPath;
          if (currentVaultPath) {
            const nextTree = await bridge.listVaultTree(currentVaultPath);
            if (isStaleSelect()) return;
            set({ tree: nextTree });
            readTarget = findTreeNode(nextTree, logicalPath)?.path ?? logicalPath;
          } else {
            readTarget = logicalPath;
          }
        } catch (err) {
          if (isStaleSelect()) return;
          const { message: msg } = extractErrorCodeAndMessage(err);
          set((state) => ({
            ...mergePendingSnapshotOnFailure(state),
            statusMessage: t(
              '下载 iCloud 文件失败：{msg}',
              'Failed to download iCloud file: {msg}',
              { msg }
            ),
          }));
          return;
        }
      }

      try {
        const currentVaultPath = get().vaultPath;
        const isExternalMarkdownTarget =
          readTarget.startsWith('/') &&
          isMarkdownPath(readTarget) &&
          readTarget !== DEMO_VAULT_ROOT &&
          !readTarget.startsWith(`${DEMO_VAULT_ROOT}/`) &&
          (!currentVaultPath || !isPathInsideVault(readTarget, currentVaultPath));
        if (isExternalMarkdownTarget && !get().isScratchFile(readTarget)) {
          const added = await get().addScratchFiles([readTarget], { activateFirst: false });
          if (isStaleSelect()) return;
          if (added.length > 0) readTarget = added[0];
        }

        const normReadTarget = normalizeFsPath(readTarget);
        const seqBeforeRead = latestExternalEventSeqByPath.get(normReadTarget) ?? 0;
        let doc = await bridge.readDocument(readTarget);
        if (isStaleSelect()) return;
        if ((latestExternalEventSeqByPath.get(normReadTarget) ?? 0) !== seqBeforeRead) {
          doc = await bridge.readDocument(readTarget);
          if (isStaleSelect()) return;
        }
        const finalPath = doc.path || readTarget;
        recordDiskSha(finalPath, doc.sha256);
        const docPageWidth = extractDocPageWidth(doc.content);

        set((state) => {
          if (isStaleSelect()) return {};
          const existingUnloadedTab =
            state.tabDocs[finalPath]?.loaded === false ? state.tabDocs[finalPath] : undefined;
          const cachedReplaced = !existingUnloadedTab
            ? replacedTabHistoryByPath.get(finalPath)
            : undefined;
          const validReplaced =
            cachedReplaced &&
            ((Boolean(doc.sha256) && cachedReplaced.sha256 === doc.sha256) ||
              cachedReplaced.contentHash === fingerprintContent(doc.content))
              ? cachedReplaced
              : undefined;
          if (cachedReplaced) replacedTabHistoryByPath.delete(finalPath);
          const preservedUndoStack = existingUnloadedTab?.undoStack ?? validReplaced?.undoStack ?? [];
          const preservedRedoStack = existingUnloadedTab?.redoStack ?? validReplaced?.redoStack ?? [];
          const resolvedPageWidth =
            docPageWidth ?? existingUnloadedTab?.pageWidth ?? validReplaced?.pageWidth;
          const resolvedViewMode = resolvePageViewMode(
            finalPath,
            existingUnloadedTab,
            state.fileViewModes,
            validReplaced?.viewMode
          );
          const nextTabDocs: Record<string, TabDocumentState> = { ...state.tabDocs };
          let rawOpenTabs = [...state.openTabs];
          let nextPinnedTabs = [...state.pinnedTabs];

          if (path !== finalPath) {
            rawOpenTabs = rawOpenTabs.map((p) => (p === path ? finalPath : p));
            nextPinnedTabs = Array.from(
              new Set(nextPinnedTabs.map((p) => (p === path ? finalPath : p)))
            );
            delete nextTabDocs[path];
            tabAccessOrder.delete(path);
            const prevViewState = tabEditorViewStateByPath.get(path);
            if (prevViewState) {
              tabEditorViewStateByPath.delete(path);
              tabEditorViewStateByPath.set(finalPath, prevViewState);
            }
          }

          const willReplaceSlot =
            replaceTargetPath !== null &&
            !state.pinnedTabs.includes(replaceTargetPath) &&
            !nextPinnedTabs.includes(replaceTargetPath) &&
            !isTabCurrentlyDirty(state, replaceTargetPath) &&
            !hasTabConflict(state, replaceTargetPath) &&
            !hasInFlightPathTask(replaceTargetPath) &&
            rawOpenTabs.includes(replaceTargetPath) &&
            !rawOpenTabs.includes(finalPath);

          if (willReplaceSlot && replaceTargetPath !== null) {
            if (
              state.activePath &&
              state.activePath !== finalPath &&
              state.activePath !== replaceTargetPath
            ) {
              const freshSnapshot = snapshotActiveTabDoc(state);
              if (freshSnapshot) nextTabDocs[state.activePath] = freshSnapshot;
              touchTabAccess(state.activePath);
            }
            const evictedTab =
              state.activePath === replaceTargetPath
                ? snapshotActiveTabDoc(state)
                : nextTabDocs[replaceTargetPath];
            if (evictedTab) {
              storeReplacedTabHistory(replaceTargetPath, {
                sha256: evictedTab.sha256,
                contentHash: fingerprintContent(evictedTab.content),
                undoStack: evictedTab.undoStack,
                redoStack: evictedTab.redoStack,
                pageWidth: evictedTab.pageWidth,
                viewMode: evictedTab.viewMode,
              });
            }
            rawOpenTabs = rawOpenTabs.map((p) => (p === replaceTargetPath ? finalPath : p));
            delete nextTabDocs[replaceTargetPath];
            tabAccessOrder.delete(replaceTargetPath);
            tabEditorViewStateByPath.delete(replaceTargetPath);
          } else {
            if (state.activePath && state.activePath !== finalPath) {
              const freshSnapshot = snapshotActiveTabDoc(state);
              if (freshSnapshot) nextTabDocs[state.activePath] = freshSnapshot;
              touchTabAccess(state.activePath);
            }
            if (
              pendingPrevSnapshot &&
              pendingPrevSnapshot.path !== finalPath &&
              pendingPrevSnapshot.path !== state.activePath &&
              !nextTabDocs[pendingPrevSnapshot.path] &&
              rawOpenTabs.includes(pendingPrevSnapshot.path)
            ) {
              nextTabDocs[pendingPrevSnapshot.path] = pendingPrevSnapshot;
              touchTabAccess(pendingPrevSnapshot.path);
            }
            if (!rawOpenTabs.includes(finalPath)) rawOpenTabs.push(finalPath);
          }

          const nextOpenTabs = normalizeTabOrder(rawOpenTabs, nextPinnedTabs);
          touchTabAccess(finalPath);
          const loadedTab = buildLoadedTabDoc(finalPath, doc, {
            undoStack: preservedUndoStack,
            redoStack: preservedRedoStack,
            pageWidth: resolvedPageWidth,
            viewMode: resolvedViewMode,
          });
          nextTabDocs[finalPath] = loadedTab;

          const prunedTabDocs = evictExcessCleanBackgroundTabs(
            nextTabDocs,
            finalPath,
            nextPinnedTabs,
            hasInFlightPathTask
          );

          clearModeSwitchViewportAnchor();
          return {
            openTabs: nextOpenTabs,
            pinnedTabs: nextPinnedTabs,
            tabDocs: prunedTabDocs,
            ...activateTabFields(loadedTab, state, navHistoryDepth > 0, validReplaced?.viewMode),
            statusMessage: null,
          };
        });
        savePrefs(get());
      } catch (err) {
        if (isStaleSelect()) return;
        const { message: msg } = extractErrorCodeAndMessage(err);
        set((state) => ({
          ...mergePendingSnapshotOnFailure(state),
          statusMessage: t('无法打开文件：{msg}', 'Cannot open file: {msg}', { msg }),
        }));
      }
    },

    closeTab: async (path: string) => {
      if (!get().openTabs.includes(path)) return;
      await get().runBeforeFlushHooks(path);
      if (!get().openTabs.includes(path)) return;

      const saveError = await saveTabIfDirty(path);
      if (saveError) {
        set({
          statusMessage: t(
            '关闭前自动保存失败：{err}',
            'Auto-save failed before closing: {err}',
            { err: saveError }
          ),
        });
        return;
      }

      // Edits typed during the save may still sit in the editor only.
      await get().runBeforeFlushHooks(path);
      const latest = get();
      const closedIndex = latest.openTabs.indexOf(path);
      if (closedIndex === -1) return;
      if (isTabCurrentlyDirty(latest, path) || hasTabConflict(latest, path)) {
        set({
          statusMessage: hasTabConflict(latest, path)
            ? t(
                '关闭前自动保存失败：CONFLICT: 文件存在未解决的外部冲突',
                'Auto-save failed before closing: CONFLICT: File has unresolved external conflict'
              )
            : t(
                '保存期间标签页有新修改，已保持打开并保留最新内容',
                'Tab was modified while saving; kept open with your latest edits'
              ),
        });
        return;
      }

      const nextOpenTabs = latest.openTabs.filter((p) => p !== path);
      const nextPinnedTabs = latest.pinnedTabs.filter((p) => p !== path);
      const nextTabDocs = omitMapKey(latest.tabDocs, path);
      tabAccessOrder.delete(path);
      clearTabEditorViewState(path);
      replacedTabHistoryByPath.delete(path);

      if (latest.activePath !== path) {
        setAndPersist({
          openTabs: nextOpenTabs,
          pinnedTabs: nextPinnedTabs,
          tabDocs: nextTabDocs,
        });
        return;
      }

      selectFileSeq += 1;
      const nextTarget =
        nextOpenTabs.length === 0
          ? null
          : nextOpenTabs[
              closedIndex < nextOpenTabs.length ? closedIndex : nextOpenTabs.length - 1
            ];
      await activateAfterTabRemoval(nextOpenTabs, nextPinnedTabs, nextTabDocs, nextTarget, null);
    },

    closeOtherTabs: async (keepPath: string) => {
      if (!get().openTabs.includes(keepPath)) return;
      await get().runBeforeFlushHooks();
      const state = get();
      if (!state.openTabs.includes(keepPath)) return;
      const pinnedSet = new Set(state.pinnedTabs);
      const targets = state.openTabs.filter((p) => p !== keepPath && !pinnedSet.has(p));
      if (targets.length === 0) return;

      const closable = new Set<string>();
      const saveErrors: string[] = [];
      for (const tabPath of targets) {
        const err = await saveTabIfDirty(tabPath);
        if (err) saveErrors.push(`${tabPath}: ${err}`);
        else closable.add(tabPath);
      }

      const errorStatus =
        saveErrors.length > 0
          ? t('关闭前自动保存失败：{errors}', 'Auto-save failed before closing: {errors}', {
              errors: saveErrors.join('; '),
            })
          : undefined;

      // Edits typed during the saves may still sit in the editor only.
      await get().runBeforeFlushHooks();
      const latest = get();
      const latestPinned = new Set(latest.pinnedTabs);
      for (const p of Array.from(closable)) {
        if (latestPinned.has(p) || isTabCurrentlyDirty(latest, p) || hasTabConflict(latest, p)) {
          closable.delete(p);
        }
      }
      if (closable.size === 0) {
        if (errorStatus) set({ statusMessage: errorStatus });
        return;
      }

      const nextOpenTabs = latest.openTabs.filter((p) => !closable.has(p));
      const nextPinnedTabs = latest.pinnedTabs.filter((p) => !closable.has(p));
      const nextTabDocs = { ...latest.tabDocs };
      for (const p of closable) {
        delete nextTabDocs[p];
        tabAccessOrder.delete(p);
        clearTabEditorViewState(p);
        replacedTabHistoryByPath.delete(p);
      }

      if (!latest.activePath || !closable.has(latest.activePath)) {
        setAndPersist({
          openTabs: nextOpenTabs,
          pinnedTabs: nextPinnedTabs,
          tabDocs: nextTabDocs,
          ...(errorStatus !== undefined ? { statusMessage: errorStatus } : {}),
        });
        return;
      }

      selectFileSeq += 1;
      const nextTarget = nextOpenTabs.includes(keepPath)
        ? keepPath
        : (nextOpenTabs[nextOpenTabs.length - 1] ?? null);
      await activateAfterTabRemoval(
        nextOpenTabs,
        nextPinnedTabs,
        nextTabDocs,
        nextTarget,
        errorStatus ?? null
      );
    },

    togglePinTab: (path: string) => {
      const { openTabs, pinnedTabs } = get();
      if (!openTabs.includes(path)) return;
      const nextPinnedSet = new Set(pinnedTabs);
      if (nextPinnedSet.has(path)) nextPinnedSet.delete(path);
      else nextPinnedSet.add(path);
      const openTabSet = new Set(openTabs);
      const nextPinnedTabs = [
        ...openTabs.filter((p) => nextPinnedSet.has(p)),
        ...Array.from(nextPinnedSet).filter((p) => !openTabSet.has(p)),
      ];
      setAndPersist({ pinnedTabs: nextPinnedTabs });
    },

    reorderTabs: (fromPath: string, toPath: string, placeAfter = false) => {
      if (!fromPath || !toPath || fromPath === toPath) return;
      const { openTabs, pinnedTabs } = get();
      if (!openTabs.includes(fromPath) || !openTabs.includes(toPath)) return;

      const withoutFrom = openTabs.filter((p) => p !== fromPath);
      const targetIdx = withoutFrom.indexOf(toPath);
      if (targetIdx === -1) return;
      const movedOpenTabs = [...withoutFrom];
      movedOpenTabs.splice(placeAfter ? targetIdx + 1 : targetIdx, 0, fromPath);

      const nextOpenTabs = normalizeTabOrder(movedOpenTabs);
      const pinnedSet = new Set(pinnedTabs);
      const nextOpenSet = new Set(nextOpenTabs);
      const nextPinnedTabs = [
        ...nextOpenTabs.filter((p) => pinnedSet.has(p)),
        ...Array.from(pinnedSet).filter((p) => !nextOpenSet.has(p)),
      ];
      setAndPersist({ openTabs: nextOpenTabs, pinnedTabs: nextPinnedTabs });
    },

    goBack: () => navigateHistory(-1),

    goForward: () => navigateHistory(1),

    activateTabByIndex: async (index: number) => {
      const { openTabs, activePath } = get();
      if (openTabs.length === 0) return;
      const target = index === 8 && openTabs.length > 9 ? openTabs.length - 1 : index;
      if (target < 0 || target >= openTabs.length || openTabs[target] === activePath) return;
      await get().selectFile(openTabs[target]);
    },

    cycleTab: async (direction: 1 | -1) => {
      const { openTabs, activePath } = get();
      if (openTabs.length < 2) return;
      const currentIdx = activePath ? openTabs.indexOf(activePath) : -1;
      const nextIdx =
        currentIdx === -1
          ? direction === 1
            ? 0
            : openTabs.length - 1
          : (currentIdx + direction + openTabs.length) % openTabs.length;
      await get().selectFile(openTabs[nextIdx]);
    },

    updateContentFromEditor: (nextContent: string) => {
      if (switchCommitLocked) return false;
      const { content, savedContent } = get();
      if (nextContent === content) return true;
      const nextIsDirty = nextContent !== savedContent;
      set((state) => ({
        content: nextContent,
        isDirty: nextIsDirty,
        tabDocs: withSyncedActiveTab(state, { content: nextContent, isDirty: nextIsDirty }),
      }));
      return true;
    },

    updateTabContent: (targetPath: string, nextContent: string) => {
      if (switchCommitLocked) return false;
      if (!targetPath) return true;
      const current = get();
      if (current.activePath === targetPath) return current.updateContentFromEditor(nextContent);
      const bgTab = current.tabDocs[targetPath];
      if (!bgTab || bgTab.content === nextContent) return true;
      updateTabByPath(targetPath, current.vaultPath, {}, (tab) =>
        tab.content === nextContent
          ? null
          : { tabPatch: { content: nextContent, isDirty: nextContent !== tab.savedContent } }
      );
      return true;
    },

    registerBeforeFlushHook: (hook: (targetPath?: string) => void | Promise<void>) =>
      addListener(beforeFlushHooks, hook),

    runBeforeFlushHooks: async (targetPath?: string) => {
      for (const hook of Array.from(beforeFlushHooks)) {
        try {
          await hook(targetPath);
        } catch {
          // Best-effort editor flush; never block save/tab lifecycle on hook errors.
        }
      }
    },

    applyHtmlBlockPatch: async (patch: SurgicalPatchRequest, label: string) => {
      const originPath = patch.filePath || get().activePath;
      if (!originPath) return;
      await runSurgicalBlockPatch(originPath, { ...patch, filePath: originPath }, label, {
        throwOnPostWriteConflict: true,
        updatePageWidth: false,
        kindLabel: 'HTML block patch',
      });
    },

    applyBlockPatch: async (patch: BlockPatchInput) => {
      const originPath = get().activePath;
      if (!originPath || patch.oldText === patch.newText) return;
      await runSurgicalBlockPatch(
        originPath,
        {
          filePath: originPath,
          startByte: patch.startByte,
          endByte: patch.endByte,
          expectedOldUtf8: patch.oldText,
          newUtf8: patch.newText,
        },
        patch.label ?? t('已保存块修改', 'Saved block edit'),
        {
          throwOnPostWriteConflict: false,
          updatePageWidth: true,
          kindLabel: 'block patch',
        }
      );
    },

    saveActiveDocumentSurgical: async (): Promise<boolean> => get().saveDocumentSurgical(),

    saveDocumentSurgical: async (
      targetPath?: string,
      options?: { recordUndo?: boolean }
    ): Promise<boolean> => {
      const originPath = targetPath ?? get().activePath;
      if (!originPath) return true;
      if (switchCommitLocked && targetPath === undefined) return false;
      return enqueuePathTask(originPath, () => runSaveDocumentSurgicalLocked(originPath, options));
    },

    saveActiveDocument: async () => {
      if (get().viewMode === 'read') return;
      const prePath = get().activePath;
      if (!prePath) return;
      const originVaultPath = get().vaultPath;
      if (beforeFlushHooks.size > 0) {
        await get().runBeforeFlushHooks(prePath);
      }

      const { activePath, viewMode: postFlushViewMode, vaultPath: postFlushVault } = get();
      if (!activePath || postFlushViewMode === 'read' || postFlushVault !== originVaultPath) return;

      await enqueuePathTask(activePath, async () => {
        const pre = get();
        if (
          pre.vaultPath !== originVaultPath ||
          pre.activePath !== activePath ||
          pre.viewMode === 'read'
        ) {
          return;
        }
        if (pre.externalConflict) {
          setStatus(
            formatSurgicalPatchError(createConflictError('CONFLICT: Unresolved external conflict'))
          );
          return;
        }

        if (pre.viewMode === 'edit' && pre.savedContent !== pre.content) {
          const ok = await runSaveDocumentSurgicalLocked(activePath, { recordUndo: true });
          if (ok) {
            if (get().vaultPath === originVaultPath && get().activePath === activePath) {
              setStatus(t('已保存', 'Saved'));
            }
            return;
          }
          if (
            get().externalConflict ||
            get().activePath !== activePath ||
            get().vaultPath !== originVaultPath ||
            switchCommitLocked
          ) {
            return;
          }
        }

        const fresh = get();
        if (
          fresh.vaultPath !== originVaultPath ||
          fresh.activePath !== activePath ||
          fresh.viewMode === 'read' ||
          fresh.externalConflict
        ) {
          return;
        }
        const baseSavedContent = fresh.savedContent;
        const contentToWrite = fresh.content;
        const baseSha256 = fresh.sha256;
        const patch =
          baseSavedContent !== contentToWrite
            ? computeMinimalBytePatch(baseSavedContent, contentToWrite)
            : null;

        let expectedSha: string | undefined = baseSha256.trim() || undefined;
        if (!expectedSha) {
          const shaRes = await resolveShaOrReportConflict(
            activePath,
            baseSha256,
            baseSavedContent,
            'CONFLICT: File changed on disk before save',
            originVaultPath
          );
          if (!shaRes.ok) {
            if (!shaRes.conflict && get().vaultPath === originVaultPath) {
              setStatus(formatSurgicalPatchError(shaRes.error));
            }
            return;
          }
          expectedSha = shaRes.expectedSha;
        }

        let result: bridge.DocumentWriteResult;
        try {
          result = await bridge.writeDocumentAtomic(activePath, contentToWrite, expectedSha);
        } catch (err) {
          if (isConflictError(err)) {
            await reportConflictWithDiskRead(activePath, err, originVaultPath);
            return;
          }
          if (get().vaultPath === originVaultPath) setStatus(formatSurgicalPatchError(err));
          return;
        }

        recordDiskSha(activePath, result.sha256);
        const tx = patch
          ? createUndoTransaction(
              'tx-save',
              activePath,
              patch.startByte,
              patch.oldText,
              patch.newText,
              baseSavedContent,
              contentToWrite,
              t('保存文档', 'Save document')
            )
          : null;
        const contentOrHashChanged =
          baseSavedContent !== contentToWrite ||
          (Boolean(result.sha256) && result.sha256 !== baseSha256);

        updateTabByPath(
          activePath,
          originVaultPath,
          { bumpRevision: contentOrHashChanged },
          (tab, isActive, state) => ({
            tabPatch: {
              savedContent: contentToWrite,
              lastDiskContent: contentToWrite,
              sha256: result.sha256,
              isDirty: tab.content !== contentToWrite,
              externalConflict: null,
              undoStack: tx ? pushUndoEntry(tab.undoStack, tx) : tab.undoStack,
              redoStack: tx ? [] : tab.redoStack,
            },
            activeExtra: isActive ? statusPatch(state, t('已保存', 'Saved')) : undefined,
          })
        );
        scheduleS3AutoSync(originVaultPath || undefined, activePath);
      });
    },

    flushAllDirtyTabs: async (): Promise<void> => {
      try {
        await get().runBeforeFlushHooks();
      } catch (err) {
        console.error('[vaultStore] flushAllDirtyTabs beforeFlushHooks failed:', err);
      }

      for (const dirtyPath of collectDirtyTabPaths(get(), true)) {
        try {
          const liveTab = getLiveTabDoc(get(), dirtyPath);
          if (!liveTab?.isDirty) continue;
          if (liveTab.externalConflict) {
            console.warn(`[vaultStore] flushAllDirtyTabs skipped conflicted tab: ${dirtyPath}`);
            continue;
          }
          const err = await saveTabIfDirty(dirtyPath, { skipBeforeFlushHooks: true });
          if (err) console.error(`[vaultStore] flushAllDirtyTabs failed for ${dirtyPath}:`, err);
        } catch (err) {
          console.error(`[vaultStore] flushAllDirtyTabs unexpected error for ${dirtyPath}:`, err);
        }
      }

      try {
        await drainQueuedFileWrites(() => true);
      } catch (err) {
        console.error('[vaultStore] flushAllDirtyTabs drain failed:', err);
      }
      try {
        flushPrefs();
      } catch (err) {
        console.error('[vaultStore] flushAllDirtyTabs flushPrefs failed:', err);
      }
    },

    registerPreAiFlush: (id: string, fn: () => Promise<void> | void) => {
      preAiFlushCallbacks.set(id, fn);
      return () => {
        if (preAiFlushCallbacks.get(id) === fn) preAiFlushCallbacks.delete(id);
      };
    },

    flushDirtyBeforeAiTurn: async () => {
      for (const fn of Array.from(preAiFlushCallbacks.values())) {
        await fn();
      }

      if (pathQueueByPath.size > 0) {
        const queued = Array.from(pathQueueByPath.entries());
        const results = await Promise.allSettled(queued.map(([, p]) => p));
        for (let i = 0; i < results.length; i += 1) {
          const result = results[i];
          const [failedPath] = queued[i];
          if (result.status === 'rejected') {
            throw result.reason instanceof Error
              ? result.reason
              : new Error(
                  t(
                    '保存未提交修改失败（{path}）：{reason}',
                    'Failed to save pending edits ({path}): {reason}',
                    { path: failedPath, reason: String(result.reason) }
                  )
                );
          }
          if (result.value === false) {
            throw new Error(
              get().statusMessage ||
                t(
                  '保存未提交修改失败（{path}），请先解决冲突或重试保存后再发送给 AI',
                  'Failed to save pending edits ({path}). Resolve conflicts or retry saving before sending to AI.',
                  { path: failedPath }
                )
            );
          }
        }
      }

      const activeState = get();
      if (activeState.activePath && activeState.isDirty) {
        if (activeState.externalConflict) {
          throw new Error(
            t(
              '当前文档存在外部冲突，请先解决冲突后再发送给 AI',
              'Current document has an external conflict. Resolve the conflict before sending to AI.'
            )
          );
        }
        const targetActivePath = activeState.activePath;
        if (activeState.viewMode === 'read') {
          const err = await saveTabIfDirty(targetActivePath);
          if (err) throw new Error(err);
        } else {
          await get().saveActiveDocument();
        }
        const postActive = get();
        if (
          postActive.activePath === targetActivePath &&
          (postActive.isDirty || postActive.externalConflict)
        ) {
          throw new Error(
            postActive.statusMessage ||
              t(
                '保存当前文档失败，请先解决冲突或重试保存后再发送给 AI',
                'Failed to save current document. Resolve conflicts or retry saving before sending to AI.'
              )
          );
        }
      }

      const bgState = get();
      const dirtyBgPaths = Object.entries(bgState.tabDocs)
        .filter(([path, tab]) => path !== bgState.activePath && tab.loaded && tab.isDirty)
        .map(([path]) => path);
      for (const bgPath of dirtyBgPaths) {
        const bgTab = get().tabDocs[bgPath];
        if (!bgTab?.isDirty) continue;
        if (bgTab.externalConflict) {
          throw new Error(
            t(
              '后台标签页存在外部冲突（{path}），请先解决冲突后再发送给 AI',
              'A background tab has an external conflict ({path}). Resolve the conflict before sending to AI.',
              { path: bgPath }
            )
          );
        }
        const err = await saveTabIfDirty(bgPath);
        if (err) throw new Error(err);
      }
    },

    undo: () => applyHistoryStep('undo'),

    redo: () => applyHistoryStep('redo'),

    handleExternalFileChange: async (changes: DiskChangeEvent[] | string[]) => {
      await handleExternalFileChangeInternal(changes, { skipTreeRefresh: false });
    },

    resolveExternalConflict: async (resolution: 'reload' | 'keep_local') => {
      const { activePath: targetPath, externalConflict, vaultPath: originVaultPath } = get();
      if (!targetPath || !externalConflict) return;
      if (beforeFlushHooks.size > 0) await get().runBeforeFlushHooks(targetPath);

      await enqueuePathTask(targetPath, async () => {
        const latest = get();
        if (latest.vaultPath !== originVaultPath) return;
        const targetTab = getLiveTabDoc(latest, targetPath);
        if (!targetTab || !targetTab.externalConflict) return;

        if (resolution === 'reload') {
          let backupSaved = false;
          try {
            await bridge.saveUnsavedBackup(targetPath, targetTab.content);
            backupSaved = true;
          } catch {
            // Proceed with reload even if backup fails.
          }
          let diskDoc: bridge.DocumentReadResult;
          try {
            diskDoc = await bridge.readDocument(targetPath);
          } catch (err) {
            const { message, combined } = extractErrorCodeAndMessage(err);
            set((state) =>
              state.vaultPath === originVaultPath && state.activePath === targetPath
                ? statusPatch(
                    state,
                    t('重新加载磁盘版本失败：{detail}', 'Failed to reload disk version: {detail}', {
                      detail: message || combined,
                    })
                  )
                : {}
            );
            return;
          }
          // Edits typed since the first backup would be replaced too: back up the latest text as well.
          let coveredContent = targetTab.content;
          for (;;) {
            await get().runBeforeFlushHooks(targetPath);
            const liveContent = getLiveTabDoc(get(), targetPath)?.content;
            if (liveContent === undefined || liveContent === coveredContent) break;
            try {
              await bridge.saveUnsavedBackup(targetPath, liveContent);
            } catch {
              set({
                statusMessage: t(
                  '重新加载期间有新修改且备份失败，已保留您的内容',
                  'New edits made during reload could not be backed up; kept your version'
                ),
              });
              return;
            }
            coveredContent = liveContent;
            backupSaved = true;
          }
          recordDiskSha(targetPath, diskDoc.sha256);
          const docPageWidth = extractDocPageWidth(diskDoc.content);
          const statusMsg = backupSaved
            ? t('已重新加载磁盘版本（未保存更改已备份）', 'Reloaded disk version (unsaved backup saved)')
            : t('已重新加载磁盘版本', 'Reloaded disk version');

          updateTabByPath(targetPath, originVaultPath, { bumpRevision: true }, (tab, isActive) => ({
            tabPatch: {
              ...buildCleanReloadTabPatch(
                targetPath,
                diskDoc,
                tab.undoStack,
                tab.redoStack,
                docPageWidth
              ),
              loaded: true,
            },
            activeExtra: isActive ? { statusMessage: statusMsg } : undefined,
          }));
        } else {
          const content = targetTab.content;
          let diskContentToBackup = targetTab.externalConflict.diskContent;
          try {
            const latestDiskDoc = await bridge.readDocument(targetPath);
            if (typeof latestDiskDoc?.content === 'string') {
              diskContentToBackup = latestDiskDoc.content;
            }
          } catch {
            // Fall back to the captured conflict snapshot if disk cannot be re-read.
          }
          let diskBackupSaved = false;
          if (typeof diskContentToBackup === 'string') {
            try {
              await bridge.saveUnsavedBackup(targetPath, diskContentToBackup);
              diskBackupSaved = true;
            } catch {
              // Proceed with keep_local even if backup fails.
            }
          }
          let result: bridge.DocumentWriteResult;
          try {
            result = await bridge.writeDocumentAtomic(targetPath, content);
          } catch (err) {
            const { message, combined } = extractErrorCodeAndMessage(err);
            set((state) =>
              state.vaultPath === originVaultPath && state.activePath === targetPath
                ? statusPatch(
                    state,
                    t('保留本地更改保存失败：{detail}', 'Failed to save local changes: {detail}', {
                      detail: message || combined,
                    })
                  )
                : {}
            );
            return;
          }
          recordDiskSha(targetPath, result.sha256);
          const statusMsg = diskBackupSaved
            ? t('已保留本地更改（磁盘版本已备份）', 'Kept local changes (disk version backed up)')
            : t('已保留本地更改', 'Kept local changes');
          updateTabByPath(targetPath, originVaultPath, { bumpRevision: true }, (tab, isActive) => ({
            tabPatch: {
              savedContent: content,
              lastDiskContent: content,
              sha256: result.sha256,
              isDirty: tab.content !== content,
              externalConflict: null,
            },
            activeExtra: isActive ? { statusMessage: statusMsg } : undefined,
          }));
          scheduleS3AutoSync(originVaultPath || undefined, targetPath);
        }
      });
    },

    createNote: async (relPath: string, options?: SelectFileOptions) => {
      const trimmed = relPath.trim();
      if (!trimmed) return;
      const originVaultPath = get().vaultPath;
      const normalized = /\.[a-z0-9]+$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
      const created = await bridge.createVaultFile(normalized, '');
      await refreshTreeAfterMutation(originVaultPath, [created.path], [[created.path, 'present']]);
      if (get().vaultPath !== originVaultPath) return;
      await get().selectFile(created.path, options);
      void get().refreshGitStatus();
      scheduleS3AutoSync(originVaultPath, created.path);
    },

    createFolder: async (relPath: string) => {
      const trimmed = relPath.trim();
      if (!trimmed) return;
      const originVaultPath = get().vaultPath;
      await bridge.createVaultFolder(trimmed);
      if (originVaultPath) {
        await refreshTreeAfterMutation(
          originVaultPath,
          [],
          [[trimmed, 'present']],
          {
            statusMessage: t('已创建文件夹：{path}', 'Created folder: {path}', {
              path: trimmed,
            }),
          }
        );
      }
      scheduleS3AutoSync(originVaultPath);
    },

    renameEntry: async (fromPath: string, toPath: string) => {
      const normalizedFrom = fromPath.replace(/\/+$/, '') || fromPath;
      const originVaultPath = get().vaultPath;
      const matchesEntry = (target: string): boolean => matchesPathPrefix(target, normalizedFrom);

      // Flush any unsynced editor buffers and persist dirty edits before moving/renaming.
      for (const hook of Array.from(beforeEntryRenameHooks)) {
        if ((await hook(matchesEntry)) === false) {
          throw new Error(
            t(
              'DRAFT_COMMIT_PENDING: 当前文档存在未提交或保存失败的编辑，请先处理后再移动或重命名',
              'DRAFT_COMMIT_PENDING: Current document has uncommitted or failed edits. Please resolve them before moving or renaming.'
            )
          );
        }
      }

      const preRenameState = get();
      const dirtyPathsToFlush = new Set<string>();
      for (const candidate of collectDirtyTabPaths(preRenameState, true)) {
        if (matchesEntry(candidate) && isTabDirtyWithDiff(preRenameState, candidate)) {
          dirtyPathsToFlush.add(candidate);
        }
      }
      for (const dirtyPath of dirtyPathsToFlush) {
        if (!(await get().saveDocumentSurgical(dirtyPath))) {
          throw new Error(
            t(
              'SAVE_FAILED: 当前文档保存失败或存在外部冲突，已取消移动或重命名',
              'SAVE_FAILED: Failed to save current document or unresolved external conflict; move/rename cancelled.'
            )
          );
        }
      }

      // Drain any in-flight surgical saves on the target file or folder subtree before renaming.
      await drainQueuedFileWrites(matchesEntry);

      const rawCanonicalTo = await bridge.renameVaultEntry(fromPath, toPath);
      const vaultPath = get().vaultPath;
      const fallbackTo =
        toPath.startsWith('/') || !vaultPath
          ? toPath.replace(/\/+$/, '') || toPath
          : `${vaultPath.replace(/\/+$/, '')}/${toPath.replace(/^\/+/, '')}`.replace(/\/+$/, '');
      const canonicalTo =
        typeof rawCanonicalTo === 'string' && rawCanonicalTo.trim()
          ? rawCanonicalTo.replace(/\/+$/, '') || rawCanonicalTo
          : fallbackTo;

      const nextTree = await refreshTreeAfterMutation(
        originVaultPath,
        [normalizedFrom, canonicalTo],
        [
          [normalizedFrom, 'absent'],
          [canonicalTo, 'present'],
        ]
      );
      if (get().vaultPath !== originVaultPath) return;

      const nextTreeIndex = getTreeNodeIndex(nextTree);
      const remapPath = (target: string): string => {
        if (!matchesEntry(target)) return target;
        const candidate = `${canonicalTo}${target.slice(normalizedFrom.length)}`;
        return nextTreeIndex.get(candidate)?.path ?? candidate;
      };
      const remapTransactions = (txs: UndoTransaction[]): UndoTransaction[] =>
        txs.map((tx) => (matchesEntry(tx.filePath) ? { ...tx, filePath: remapPath(tx.filePath) } : tx));

      const state = get();
      const hasMatch =
        Boolean(state.activePath && matchesEntry(state.activePath)) ||
        state.openTabs.some(matchesEntry) ||
        state.pinnedTabs.some(matchesEntry) ||
        Object.keys(state.tabDocs).some(matchesEntry) ||
        Object.keys(state.fileViewModes).some(matchesEntry) ||
        state.navHistory.some(matchesEntry);

      if (hasMatch) {
        const nextPinnedTabs = Array.from(new Set(state.pinnedTabs.map(remapPath)));
        const nextOpenTabs = normalizeTabOrder(state.openTabs.map(remapPath), nextPinnedTabs);
        const nextTabDocs: Record<string, TabDocumentState> = {};
        for (const [key, tab] of Object.entries(state.tabDocs)) {
          const nextKey = remapPath(key);
          if (nextKey !== key) {
            const accessSeq = tabAccessOrder.get(key);
            if (accessSeq !== undefined) {
              tabAccessOrder.delete(key);
              tabAccessOrder.set(nextKey, accessSeq);
            }
          }
          nextTabDocs[nextKey] = {
            ...tab,
            path: nextKey,
            undoStack: remapTransactions(tab.undoStack),
            redoStack: remapTransactions(tab.redoStack),
          };
        }
        const nextFileViewModes: Record<string, ViewMode> = {};
        for (const [key, mode] of Object.entries(state.fileViewModes)) {
          nextFileViewModes[remapPath(key)] = mode;
        }
        const activeMatched = Boolean(state.activePath && matchesEntry(state.activePath));
        setAndPersist({
          openTabs: nextOpenTabs,
          pinnedTabs: nextPinnedTabs,
          tabDocs: nextTabDocs,
          fileViewModes: pruneFileViewModes(nextFileViewModes),
          activePath: state.activePath ? remapPath(state.activePath) : null,
          navHistory: state.navHistory.map(remapPath),
          undoStack: activeMatched ? remapTransactions(state.undoStack) : state.undoStack,
          redoStack: activeMatched ? remapTransactions(state.redoStack) : state.redoStack,
        });
      }

      clearModeSwitchViewportAnchor();
      for (const [key, val] of Array.from(tabEditorViewStateByPath.entries())) {
        if (matchesEntry(key)) {
          tabEditorViewStateByPath.delete(key);
          tabEditorViewStateByPath.set(remapPath(key), val);
        }
      }
      for (const [key, sha] of Array.from(lastKnownDiskShaByPath.entries())) {
        if (matchesEntry(key)) {
          lastKnownDiskShaByPath.delete(key);
          lastKnownDiskShaByPath.set(normalizeFsPath(remapPath(key)), sha);
        }
      }
      for (const [key, hist] of Array.from(replacedTabHistoryByPath.entries())) {
        if (matchesEntry(key)) {
          replacedTabHistoryByPath.delete(key);
          replacedTabHistoryByPath.set(remapPath(key), {
            ...hist,
            undoStack: remapTransactions(hist.undoStack),
            redoStack: remapTransactions(hist.redoStack),
          });
        }
      }

      for (const hook of Array.from(entryPathChangedHooks)) {
        try {
          hook(normalizedFrom, canonicalTo);
        } catch (err) {
          console.error('[BeRead] entryPathChangedHook failed:', err);
        }
      }
      void get().refreshGitStatus();
      scheduleS3AutoSync(originVaultPath);
    },

    moveEntry: async (sourcePath: string, destDirPath: string) => {
      const normalizedSource = sourcePath.trim().replace(/\/+$/, '');
      if (!normalizedSource) return null;

      const sourceNode = findTreeNode(get().tree, normalizedSource);
      if (normalizedSource.endsWith('.icloud') || Boolean(sourceNode?.isIcloudPlaceholder)) {
        get().notifyStatus(
          t(
            '该文件尚未从 iCloud 下载，请先下载后再移动',
            'This file has not been downloaded from iCloud yet. Download it before moving.'
          )
        );
        return null;
      }

      const lastSlash = normalizedSource.lastIndexOf('/');
      const basename = lastSlash >= 0 ? normalizedSource.slice(lastSlash + 1) : normalizedSource;
      if (!basename) return null;

      const normalizedVault = get().vaultPath.replace(/\/+$/, '');
      const trimmedDest = destDirPath.trim().replace(/\/+$/, '');
      const resolvedDestDir =
        trimmedDest === '' || trimmedDest === normalizedVault ? normalizedVault : trimmedDest;

      if (matchesPathPrefix(resolvedDestDir, normalizedSource)) {
        get().notifyStatus(
          t(
            '不能将文件夹移动到自身或子文件夹中',
            'Cannot move a folder into itself or one of its subfolders'
          )
        );
        return null;
      }

      const toPath = resolvedDestDir ? `${resolvedDestDir}/${basename}` : basename;
      if (toPath === normalizedSource) return normalizedSource;

      let movedCanonicalPath: string | null = null;
      const captureMovedPath: EntryPathChangedHook = (from, to) => {
        if (from === normalizedSource) movedCanonicalPath = to;
      };
      entryPathChangedHooks.add(captureMovedPath);
      try {
        await get().renameEntry(normalizedSource, toPath);
        return movedCanonicalPath ?? toPath;
      } catch (err) {
        const { code: rawCode, message, combined } = extractErrorCodeAndMessage(err);
        const code =
          rawCode.toUpperCase() ||
          combined
            .match(/\b(ALREADY_EXISTS|INVALID_MOVE|NOT_A_DIRECTORY|NOT_FOUND|INVALID_PATH)\b/i)?.[1]
            ?.toUpperCase() ||
          '';
        if (code === 'ALREADY_EXISTS') {
          get().notifyStatus(
            t(
              '目标文件夹中已存在同名项「{name}」',
              'An item named "{name}" already exists in the destination folder',
              { name: basename }
            )
          );
        } else if (code === 'INVALID_MOVE') {
          get().notifyStatus(
            t(
              '不能将文件夹移动到自身或子文件夹中',
              'Cannot move a folder into itself or one of its subfolders'
            )
          );
        } else if (code === 'NOT_A_DIRECTORY') {
          get().notifyStatus(
            t('目标路径不是有效的文件夹', 'Destination path is not a valid folder')
          );
        } else {
          get().notifyStatus(
            t('移动失败：{detail}', 'Move failed: {detail}', { detail: message || combined })
          );
        }
        return null;
      } finally {
        entryPathChangedHooks.delete(captureMovedPath);
      }
    },

    duplicateEntry: async (path: string): Promise<string | null> => {
      const normalizedPath = path.trim().replace(/\/+$/, '');
      if (!normalizedPath) return null;
      const originVaultPath = get().vaultPath;

      const node = findTreeNode(get().tree, normalizedPath);
      if (normalizedPath.endsWith('.icloud') || Boolean(node?.isIcloudPlaceholder)) {
        get().notifyStatus(
          t(
            '该文件尚未从 iCloud 下载，请先下载后再创建副本',
            'This file has not been downloaded from iCloud yet. Download it before duplicating.'
          )
        );
        return null;
      }

      const matchesPath = (target: string): boolean => target === normalizedPath;
      for (const hook of Array.from(beforeEntryRenameHooks)) {
        try {
          if ((await hook(matchesPath)) === false) {
            get().notifyStatus(
              t(
                '当前文档存在未完成或保存失败的编辑，已取消创建副本',
                'Current document has unfinished or failed edits; duplicate cancelled'
              )
            );
            return null;
          }
        } catch (err) {
          console.error('[BeRead] beforeEntryRenameHook failed:', err);
          get().notifyStatus(
            t(
              '当前文档存在未完成或保存失败的编辑，已取消创建副本',
              'Current document has unfinished or failed edits; duplicate cancelled'
            )
          );
          return null;
        }
      }

      const preDupState = get();
      if (hasTabConflict(preDupState, normalizedPath)) {
        get().notifyStatus(
          t(
            '当前文件存在外部修改冲突，请先解决冲突后再创建副本',
            'Current file has an external conflict. Resolve the conflict before duplicating.'
          )
        );
        return null;
      }

      if (isTabDirtyWithDiff(preDupState, normalizedPath)) {
        if (!(await get().saveDocumentSurgical(normalizedPath))) {
          get().notifyStatus(
            t('保存当前修改失败，已取消创建副本', 'Failed to save current changes; duplicate cancelled')
          );
          return null;
        }
      } else {
        const pendingSave = pathQueueByPath.get(normalizeFsPath(normalizedPath));
        if (pendingSave) {
          const saved = await pendingSave.catch(() => false);
          if (!saved || isTabCurrentlyDirty(get(), normalizedPath)) {
            get().notifyStatus(
              t('保存当前修改失败，已取消创建副本', 'Failed to save current changes; duplicate cancelled')
            );
            return null;
          }
        }
      }

      try {
        const res = await bridge.duplicateVaultFile(normalizedPath);
        await refreshTreeAfterMutation(originVaultPath, [res.path], [[res.path, 'present']]);
        if (get().vaultPath !== originVaultPath) return res.path;
        await get().selectFile(res.path);
        get().notifyStatus(t('已创建副本', 'Duplicated note'));
        void get().refreshGitStatus();
        scheduleS3AutoSync(originVaultPath, res.path);
        return res.path;
      } catch (err) {
        const { message, combined } = extractErrorCodeAndMessage(err);
        get().notifyStatus(
          t('创建副本失败：{detail}', 'Failed to duplicate note: {detail}', {
            detail: message || combined,
          })
        );
        return null;
      }
    },

    deleteEntry: async (path: string) => {
      const normalizedPath = path.replace(/\/+$/, '') || path;
      const originVaultPath = get().vaultPath;
      const matchesEntry = (target: string): boolean => matchesPathPrefix(target, normalizedPath);

      const preHookState = get();
      if (preHookState.activePath && matchesEntry(preHookState.activePath)) {
        await get().runBeforeFlushHooks(preHookState.activePath);
      } else {
        await get().runBeforeFlushHooks(normalizedPath);
      }
      await drainQueuedFileWrites(matchesEntry);

      // Flush-save or back up all affected dirty drafts before deleting so unsaved edits are never silently lost.
      const preDeleteState = get();
      const affectedDirtyPaths = Array.from(collectDirtyTabPaths(preDeleteState, true)).filter(
        (candidate) => matchesEntry(candidate) && isTabDirtyWithDiff(preDeleteState, candidate)
      );
      for (const dirtyPath of affectedDirtyPaths) {
        const liveTab = getLiveTabDoc(get(), dirtyPath);
        if (!liveTab || !liveTab.isDirty || liveTab.content === liveTab.savedContent) continue;
        let protectedOk = false;
        let lastErr = '';
        if (!liveTab.externalConflict) {
          const saveErr = await saveTabIfDirty(dirtyPath, {
            skipBeforeFlushHooks: true,
            skipAutoSyncTrigger: true,
          });
          if (!saveErr) {
            protectedOk = true;
          } else {
            lastErr = saveErr;
          }
        }
        if (!protectedOk) {
          const latestTab = getLiveTabDoc(get(), dirtyPath) ?? liveTab;
          try {
            await bridge.saveUnsavedBackup(dirtyPath, latestTab.content);
            protectedOk = true;
          } catch (backupErr) {
            const { message, combined } = extractErrorCodeAndMessage(backupErr);
            lastErr = message || combined || lastErr;
          }
        }
        if (!protectedOk) {
          const errMsg = t(
            '删除已取消：未能保存或备份未保存草稿（{detail}）',
            'Delete cancelled: failed to save or back up unsaved draft ({detail})',
            { detail: lastErr || t('未知错误', 'Unknown error') }
          );
          get().notifyStatus(errMsg);
          throw new Error(errMsg);
        }
      }
      if (affectedDirtyPaths.length > 0) {
        await drainQueuedFileWrites(matchesEntry);
      }

      await bridge.deleteVaultEntry(path);
      const cachedPathsToClear = new Set<string>([normalizedPath]);
      for (const map of [
        tabAccessOrder,
        tabEditorViewStateByPath,
        replacedTabHistoryByPath,
        lastKnownDiskShaByPath,
      ]) {
        for (const key of map.keys()) {
          if (matchesEntry(key)) cachedPathsToClear.add(key);
        }
      }
      for (const cachedPath of cachedPathsToClear) {
        clearPerPathTabCaches(cachedPath);
      }

      const nextTree = await refreshTreeAfterMutation(
        originVaultPath,
        [normalizedPath],
        [[path, 'absent']]
      );
      if (get().vaultPath !== originVaultPath) return;

      const latest = get();
      const activeWasPruned = Boolean(latest.activePath && matchesEntry(latest.activePath));
      const prevActiveIndex = latest.activePath ? latest.openTabs.indexOf(latest.activePath) : -1;

      const nextOpenTabs = latest.openTabs.filter((p) => !matchesEntry(p));
      const nextPinnedTabs = latest.pinnedTabs.filter((p) => !matchesEntry(p));
      const nextTabDocs: Record<string, TabDocumentState> = {};
      for (const [key, tab] of Object.entries(latest.tabDocs)) {
        if (!matchesEntry(key)) nextTabDocs[key] = tab;
      }
      const nextFileViewModes = pruneFileViewModes(latest.fileViewModes, matchesEntry);
      const fileViewModesPruned = nextFileViewModes !== latest.fileViewModes;
      const nextNav = pruneNavHistory(latest.navHistory, latest.navIndex, matchesEntry);
      const navChanged =
        nextNav.navHistory.length !== latest.navHistory.length ||
        nextNav.navIndex !== latest.navIndex;

      if (!activeWasPruned) {
        const prunedAny =
          nextOpenTabs.length !== latest.openTabs.length ||
          nextPinnedTabs.length !== latest.pinnedTabs.length ||
          Object.keys(nextTabDocs).length !== Object.keys(latest.tabDocs).length ||
          fileViewModesPruned;
        if (prunedAny || navChanged) {
          set({
            openTabs: nextOpenTabs,
            pinnedTabs: nextPinnedTabs,
            tabDocs: nextTabDocs,
            ...(fileViewModesPruned ? { fileViewModes: nextFileViewModes } : {}),
            navHistory: nextNav.navHistory,
            navIndex: nextNav.navIndex,
          });
          if (prunedAny) savePrefs(get());
        }
      } else {
        selectFileSeq += 1;
        if (navChanged || fileViewModesPruned) {
          set({
            ...(fileViewModesPruned ? { fileViewModes: nextFileViewModes } : {}),
            navHistory: nextNav.navHistory,
            navIndex: nextNav.navIndex,
          });
        }
        let nextTarget: string | null = null;
        if (nextOpenTabs.length > 0) {
          const survivorsBefore =
            prevActiveIndex > 0
              ? latest.openTabs.slice(0, prevActiveIndex).filter((p) => !matchesEntry(p)).length
              : 0;
          nextTarget =
            survivorsBefore < nextOpenTabs.length
              ? nextOpenTabs[survivorsBefore]
              : nextOpenTabs[nextOpenTabs.length - 1];
        } else {
          nextTarget = findFirstMarkdownFile(nextTree);
        }

        await activateAfterTabRemoval(
          nextOpenTabs,
          nextPinnedTabs,
          nextTabDocs,
          nextTarget,
          nextTarget ? null : t('已删除当前文档', 'Deleted active entry')
        );
      }
      void get().refreshGitStatus();
      scheduleS3AutoSync(originVaultPath);
    },

    revealInFinder: async (path: string) => {
      await bridge.revealInFinder(path);
    },

    notifyStatus: (message: string) => setStatus(message),

    copyPath: async (path: string, mode: CopyPathMode) => {
      const node = findTreeNode(get().tree, path);
      const targetPath = node?.isIcloudPlaceholder ? toLogicalIcloudPath(path) : path;
      const formatted = formatDocumentPath(targetPath, get().vaultPath, mode);
      if (!formatted) {
        setStatus(t('复制路径失败：无效路径', 'Failed to copy path: invalid path'));
        return false;
      }
      const copied = await copyTextToClipboard(formatted);
      setStatus(
        copied
          ? mode === 'relative'
            ? t('已复制相对路径', 'Copied relative path')
            : t('已复制绝对路径', 'Copied absolute path')
          : t('复制路径失败，请重试', 'Failed to copy path, please try again')
      );
      return copied;
    },

    refreshGitStatus: async () => {
      const targetVaultPath = get().vaultPath;
      if (!targetVaultPath) {
        set({ gitStatus: null });
        return;
      }
      try {
        const status = await bridge.gitStatus();
        if (get().vaultPath !== targetVaultPath) return;
        set((state) => {
          const existing = state.vaultSummaries[targetVaultPath];
          return {
            gitStatus: status,
            ...(existing
              ? {
                  vaultSummaries: {
                    ...state.vaultSummaries,
                    [targetVaultPath]: { ...existing, gitStatus: status },
                  },
                }
              : {}),
          };
        });
      } catch {
        if (get().vaultPath === targetVaultPath) set({ gitStatus: null });
      }
    },

    syncGit: (message?: string) => get().syncVaultGit(undefined, message),

    setColorMode: (colorMode: ColorMode) => setAndPersist({ colorMode }),

    setPageWidth: (pageWidth: PageWidth) =>
      setAndPersist((state) => ({
        pageWidth,
        tabDocs: state.activePath ? withSyncedActiveTab(state, { pageWidth }) : state.tabDocs,
      })),

    setViewMode: (nextMode: ViewMode) => {
      const state = get();
      const activePath = state.activePath;
      const modeChanged = nextMode !== state.viewMode;
      const tabNeedsSync = Boolean(
        activePath &&
          (state.tabDocs[activePath]?.viewMode !== nextMode ||
            state.fileViewModes[activePath] !== nextMode)
      );
      if (!modeChanged && !tabNeedsSync) return;
      if (modeChanged) {
        const sampled = activePath ? sampleActiveViewportForPath(activePath) : null;
        clearModeSwitchViewportAnchor();
        if (sampled) modeSwitchViewportAnchor = sampled;
      }
      if (activePath) {
        setAndPersist((cur) => ({
          viewMode: nextMode,
          tabDocs: withSyncedActiveTab(cur, { viewMode: nextMode }),
          fileViewModes: setFileViewModeEntry(cur.fileViewModes, activePath, nextMode),
        }));
      } else {
        set({ viewMode: nextMode });
      }
    },

    toggleLeftSidebar: () => setAndPersist((state) => ({ leftSidebarOpen: !state.leftSidebarOpen })),

    setLeftSidebarOpen: (leftSidebarOpen: boolean) => setAndPersist({ leftSidebarOpen }),

    setSidebarWidth: (width: number) => setAndPersist({ sidebarWidth: clampSidebarWidth(width) }),

    setPanelOpacity: (opacity: number) => setAndPersist({ panelOpacity: clampPanelOpacity(opacity) }),

    setTopBarAutoHide: (topBarAutoHide: boolean) => setAndPersist({ topBarAutoHide }),

    setTreeSortOrder: (treeSortOrder: TreeSortOrder) => setAndPersist({ treeSortOrder }),

    setShortcutBinding: (
      id: CustomizableShortcutId,
      binding: ShortcutBinding,
      options?: { unbindConflicts?: boolean }
    ) => {
      const def = getShortcutDefinition(id);
      if (binding !== null && !isValidShortcutBinding(binding, def.kind)) return;
      setAndPersist((state) => {
        const next: ShortcutOverrides = { ...state.shortcutOverrides };
        if (options?.unbindConflicts && typeof binding === 'string') {
          for (const conflict of findConflictingShortcuts(id, binding, state.shortcutOverrides)) {
            next[conflict.id] = null;
          }
        }
        if (binding === def.defaultBinding) delete next[id];
        else next[id] = binding;
        return { shortcutOverrides: next };
      });
    },

    resetShortcutBinding: (id: CustomizableShortcutId) => {
      const def = getShortcutDefinition(id);
      setAndPersist((state) => {
        if (!Object.prototype.hasOwnProperty.call(state.shortcutOverrides, id)) return {};
        const next: ShortcutOverrides = { ...state.shortcutOverrides };
        for (const conflict of findConflictingShortcuts(
          id,
          def.defaultBinding,
          state.shortcutOverrides
        )) {
          next[conflict.id] = null;
        }
        delete next[id];
        return { shortcutOverrides: next };
      });
    },

    resetAllShortcuts: () => setAndPersist({ shortcutOverrides: {} }),

    setFocusMode: (enabled: boolean) => {
      const state = get();
      if (enabled === state.focusMode) return;
      set(
        enabled
          ? {
              focusMode: true,
              preFocusLeftSidebarOpen: state.leftSidebarOpen,
              leftSidebarOpen: false,
            }
          : {
              focusMode: false,
              preFocusLeftSidebarOpen: null,
              leftSidebarOpen: state.preFocusLeftSidebarOpen ?? true,
            }
      );
    },

    toggleFocusMode: () => get().setFocusMode(!get().focusMode),

    requestScrollTarget: (target: Omit<PendingScrollTarget, 'seq'>) => {
      clearModeSwitchViewportAnchor();
      scrollTargetSeq += 1;
      set({ pendingScrollTarget: { ...target, seq: scrollTargetSeq } });
    },

    clearPendingScrollTarget: (seq?: number) => {
      set((state) => {
        if (!state.pendingScrollTarget) return {};
        if (seq !== undefined && state.pendingScrollTarget.seq !== seq) return {};
        return { pendingScrollTarget: null };
      });
    },

    openFileAtTarget: async (
      path: string,
      opts?: {
        line?: number;
        headingSlug?: string;
        highlightQuery?: string;
        newTab?: boolean;
      }
    ) => {
      const current = get();
      if (current.activePath !== path || !current.tabDocs[path]?.loaded) {
        await get().selectFile(path, { newTab: opts?.newTab });
      }
      const activePath = get().activePath;
      if (activePath) {
        clearModeSwitchViewportAnchor();
        scrollTargetSeq += 1;
        set({
          pendingScrollTarget: {
            path: activePath,
            ...(opts?.line !== undefined ? { line: opts.line } : {}),
            ...(opts?.headingSlug !== undefined ? { headingSlug: opts.headingSlug } : {}),
            ...(opts?.highlightQuery !== undefined ? { highlightQuery: opts.highlightQuery } : {}),
            seq: scrollTargetSeq,
          },
        });
      }
    },

    openInPageFind: (opts?: { showReplace?: boolean; seedQuery?: string }) =>
      set((state) => ({
        inPageFind: {
          open: true,
          showReplace: Boolean(opts?.showReplace),
          seedQuery: opts?.seedQuery ?? '',
          openSeq: state.inPageFind.openSeq + 1,
        },
      })),

    setInPageFindReplace: (showReplace: boolean) =>
      set((state) => ({ inPageFind: { ...state.inPageFind, showReplace } })),

    closeInPageFind: () =>
      set((state) => ({ inPageFind: { ...state.inPageFind, open: false } })),
  };
});

// Links and images starting with "/" are checked against the open vault's files.
useVaultStore.subscribe((state, prev) => {
  if (state.tree !== prev.tree || state.vaultPath !== prev.vaultPath) {
    setOpenVaultTree(state.vaultPath, state.tree);
  }
});
